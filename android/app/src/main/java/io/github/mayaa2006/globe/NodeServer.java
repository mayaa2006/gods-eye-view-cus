package io.github.mayaa2006.globe;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Runs the app's local server: extracts the bundled app (assets/gev-bundle.zip)
 * to private storage when the APK changes, then starts the bundled Node
 * runtime on server/runtime/serve.mjs, bound to 127.0.0.1 and gated by a
 * random per-launch access token.
 */
final class NodeServer {
    interface Listener {
        void onProgress(String message, int percent);
        void onReady(String url, String token);
        void onFailed(String message, String log);
    }

    private static final String TAG = "GlobeServer";
    static final String ACCESS_COOKIE = "gev_access";
    /** Fixed so the page's origin, and with it saved settings, stays the same. */
    private static final int[] PORTS = {4173, 4174, 4175, 4176};
    /** User data kept across app updates. */
    private static final Set<String> KEEP = new HashSet<>(Arrays.asList(".env", ".gev-cache", ".gev-logs"));
    private static final int RESTART_CODE = 75;

    private final Context context;
    private final File appDir;
    private final ArrayDeque<String> logTail = new ArrayDeque<>();
    private volatile Process process;
    private volatile boolean stopping;
    private String token;

    NodeServer(Context context) {
        this.context = context.getApplicationContext();
        // The real path: getFilesDir() is usually /data/user/0/<app>, a link.
        File files = this.context.getFilesDir();
        try {
            files = files.getCanonicalFile();
        } catch (IOException ignored) {
            // keep the path as given
        }
        this.appDir = new File(files, "app");
    }

    boolean isRunning() {
        Process p = process;
        if (p == null) return false;
        try {
            p.exitValue();
            return false;
        } catch (IllegalThreadStateException stillRunning) {
            return true;
        }
    }

    /** Start on a background thread; callbacks arrive on that thread. */
    void start(Listener listener) {
        stopping = false;
        new Thread(() -> {
            try {
                prepare(listener);
                launch(listener);
            } catch (Exception e) {
                Log.e(TAG, "start failed", e);
                listener.onFailed(String.valueOf(e.getMessage()), logText());
            }
        }, "globe-server").start();
    }

    void stop() {
        stopping = true;
        Process p = process;
        if (p != null) p.destroy();
        process = null;
    }

    // ------------------------------------------------------------- extract

    private void prepare(Listener listener) throws Exception {
        PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
        String stamp = info.versionCode + "-" + info.lastUpdateTime;
        File stampFile = new File(appDir, ".installed-bundle");
        if (stampFile.exists() && stamp.equals(readText(stampFile).trim())
                && new File(appDir, "server/runtime/serve.mjs").exists()) {
            return;
        }
        listener.onProgress("Unpacking the app (first launch or update)…", 0);
        if (appDir.exists()) {
            File[] children = appDir.listFiles();
            if (children != null) for (File child : children) if (!KEEP.contains(child.getName())) deleteTree(child);
        }
        appDir.mkdirs();
        long total;
        try (android.content.res.AssetFileDescriptor fd = context.getAssets().openFd("gev-bundle.zip")) {
            total = fd.getLength();
        } catch (IOException compressed) {
            total = -1; // stored compressed: no length, no percentage
        }
        String root = appDir.getCanonicalPath() + File.separator;
        byte[] buffer = new byte[1 << 16];
        long read = 0;
        int lastPercent = -1;
        try (CountingStream counting = new CountingStream(context.getAssets().open("gev-bundle.zip"));
             ZipInputStream zip = new ZipInputStream(counting)) {
            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                File out = new File(appDir, entry.getName());
                if (!out.getCanonicalPath().startsWith(root)) throw new IOException("bad zip entry " + entry.getName());
                if (entry.isDirectory()) {
                    out.mkdirs();
                    continue;
                }
                File parent = out.getParentFile();
                if (parent != null) parent.mkdirs();
                try (OutputStream os = new FileOutputStream(out)) {
                    int n;
                    while ((n = zip.read(buffer)) > 0) os.write(buffer, 0, n);
                }
                if (total > 0) {
                    int percent = (int) Math.min(99, counting.count * 100 / total);
                    if (percent != lastPercent) {
                        lastPercent = percent;
                        listener.onProgress("Unpacking the app (first launch or update)…", percent);
                    }
                }
            }
        }
        // CA bundle for Node's TLS (Termux's, shipped next to the runtime).
        copyAsset("runtime/cacert.pem", new File(appDir, ".runtime/cacert.pem"));
        writeText(stampFile, stamp);
    }

    // -------------------------------------------------------------- launch

    private void launch(Listener listener) throws Exception {
        listener.onProgress("Starting the local server…", 100);
        String nativeDir = context.getApplicationInfo().nativeLibraryDir;
        File node = new File(nativeDir, "libgevnode.so");
        if (!node.exists()) throw new IOException("Node runtime missing from the APK (" + node + ")");
        int port = freePort();
        byte[] raw = new byte[24];
        new SecureRandom().nextBytes(raw);
        StringBuilder hex = new StringBuilder();
        for (byte b : raw) hex.append(String.format("%02x", b));
        token = hex.toString();

        File tmp = new File(context.getCacheDir(), "node-tmp");
        tmp.mkdirs();
        File logs = new File(appDir, ".gev-logs");
        logs.mkdirs();
        //noinspection ResultOfMethodCallIgnored
        new File(logs, "android-server.log").delete();

        ProcessBuilder pb = new ProcessBuilder(
                node.getAbsolutePath(),
                new File(appDir, "server/runtime/serve.mjs").getAbsolutePath());
        pb.directory(appDir);
        pb.redirectErrorStream(true);
        Map<String, String> env = pb.environment();
        env.put("LD_LIBRARY_PATH", nativeDir);
        env.put("HOME", context.getFilesDir().getAbsolutePath());
        env.put("TMPDIR", tmp.getAbsolutePath());
        env.put("HOST", "127.0.0.1");
        env.put("PORT", Integer.toString(port));
        env.put("GEV_ACCESS_TOKEN", token);
        env.put("GEV_LAUNCHER", "android");
        env.put("NODE_ENV", "production");
        String ca = new File(appDir, ".runtime/cacert.pem").getAbsolutePath();
        env.put("SSL_CERT_FILE", ca);
        env.put("NODE_EXTRA_CA_CERTS", ca);
        // Termux's OpenSSL looks for its config under the Termux prefix.
        env.put("OPENSSL_CONF", "/dev/null");

        env.put("GEV_NO_SUPERVISOR", "1");
        final String url = "http://127.0.0.1:" + port + "/";
        File logFile = new File(logs, "android-server.log");
        // Saving a key in Provider Settings exits the server with RESTART_CODE
        // so it re-reads .env; start it again on the same port and token.
        while (true) {
            Process p = pb.start();
            process = p;
            boolean ready = false;
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8));
                 OutputStream log = new FileOutputStream(logFile, true)) {
                String line;
                while ((line = reader.readLine()) != null) {
                    Log.i(TAG, line);
                    remember(line);
                    log.write((line + "\n").getBytes(StandardCharsets.UTF_8));
                    log.flush();
                    if (!ready && line.startsWith("GEV_READY ")) {
                        ready = true;
                        listener.onReady(url, token);
                    }
                }
            }
            int code = p.waitFor();
            if (stopping) return;
            if (ready && code == RESTART_CODE) {
                listener.onProgress("Applying new settings…", 100);
                continue;
            }
            String why = ready ? "The local server stopped (exit " + code + ")."
                    : "The local server could not start (exit " + code + ").";
            if (!ready && logText().isEmpty()) why += " Node ran but printed nothing.";
            listener.onFailed(why, logText());
            return;
        }
    }

    private static int freePort() throws IOException {
        for (int port : PORTS) {
            try (ServerSocket s = new ServerSocket()) {
                s.setReuseAddress(true);
                s.bind(new InetSocketAddress("127.0.0.1", port));
                return port;
            } catch (IOException taken) {
                // try the next one
            }
        }
        throw new IOException("ports 4173-4176 are all in use");
    }

    // ------------------------------------------------------------- helpers

    private synchronized void remember(String line) {
        logTail.addLast(line);
        while (logTail.size() > 40) logTail.removeFirst();
    }

    synchronized String logText() {
        return String.join("\n", logTail);
    }

    private void copyAsset(String asset, File dest) throws IOException {
        File parent = dest.getParentFile();
        if (parent != null) parent.mkdirs();
        try (InputStream in = context.getAssets().open(asset); OutputStream out = new FileOutputStream(dest)) {
            byte[] buf = new byte[1 << 14];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        }
    }

    private static String readText(File f) throws IOException {
        try (InputStream in = new java.io.FileInputStream(f)) {
            byte[] all = new byte[(int) f.length()];
            int off = 0;
            while (off < all.length) {
                int n = in.read(all, off, all.length - off);
                if (n < 0) break;
                off += n;
            }
            return new String(all, 0, off, StandardCharsets.UTF_8);
        }
    }

    private static void writeText(File f, String text) throws IOException {
        try (OutputStream out = new FileOutputStream(f)) {
            out.write(text.getBytes(StandardCharsets.UTF_8));
        }
    }

    private static void deleteTree(File f) {
        File[] children = f.listFiles();
        if (children != null) for (File c : children) deleteTree(c);
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }

    /** Counts compressed bytes read, for extraction progress. */
    private static final class CountingStream extends java.io.FilterInputStream {
        long count;

        CountingStream(InputStream in) {
            super(in);
        }

        @Override
        public int read() throws IOException {
            int b = super.read();
            if (b >= 0) count++;
            return b;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            int n = super.read(b, off, len);
            if (n > 0) count += n;
            return n;
        }
    }
}
