package io.github.mayaa2006.globe;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.method.ScrollingMovementMethod;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

public class MainActivity extends Activity {
    private static final int REQ_AUDIO = 1;
    private static final int REQ_LOCATION = 2;
    private static final int REQ_FILE = 3;
    private static final int BG = Color.rgb(10, 10, 15);
    private static final int ACCENT = Color.rgb(79, 227, 255);

    /** One server per app process; it survives activity recreation. */
    private static NodeServer server;

    private FrameLayout root;
    private WebView webView;
    private LinearLayout splash;
    private TextView status;
    private ProgressBar progress;
    /** The running server's address, kept with it across activity recreation. */
    private static String serverUrl;

    private PermissionRequest pendingPermission;
    private GeolocationPermissions.Callback pendingGeoCallback;
    private String pendingGeoOrigin;
    private ValueCallback<Uri[]> pendingFiles;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(BG);
        getWindow().setNavigationBarColor(BG);
        root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        // Keep content clear of the system bars, display cutouts and the keyboard.
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                Insets ime = insets.getInsets(WindowInsets.Type.ime());
                v.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, ime.bottom));
                return WindowInsets.CONSUMED;
            }
            return v.onApplyWindowInsets(insets);
        });
        setContentView(root);
        showSplash();

        if (server == null) server = new NodeServer(this);
        if (server.isRunning() && serverUrl != null) {
            openWebView(serverUrl, null);
        } else {
            startServer();
        }
    }

    // ------------------------------------------------------------- server

    private void startServer() {
        server.stop();
        showSplash();
        server.start(new NodeServer.Listener() {
            @Override
            public void onProgress(String message, int percent) {
                runOnUiThread(() -> {
                    status.setText(message);
                    progress.setIndeterminate(percent <= 0 || percent >= 100);
                    progress.setProgress(percent);
                });
            }

            @Override
            public void onReady(String url, String token) {
                runOnUiThread(() -> openWebView(url, token));
            }

            @Override
            public void onFailed(String message, String log) {
                runOnUiThread(() -> showError(message, log));
            }
        });
    }

    // ----------------------------------------------------------------- UI

    private int dp(float value) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics());
    }

    private void showSplash() {
        if (splash != null) root.removeView(splash);
        splash = new LinearLayout(this);
        splash.setOrientation(LinearLayout.VERTICAL);
        splash.setGravity(Gravity.CENTER);
        splash.setPadding(dp(32), dp(32), dp(32), dp(32));
        splash.setBackgroundColor(BG);

        TextView title = new TextView(this);
        title.setText(R.string.app_name);
        title.setTextColor(ACCENT);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 24);
        title.setLetterSpacing(0.15f);
        title.setGravity(Gravity.CENTER);
        splash.addView(title);

        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setIndeterminate(true);
        progress.setMax(100);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(dp(240), ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(24);
        splash.addView(progress, lp);

        status = new TextView(this);
        status.setText(R.string.starting);
        status.setTextColor(Color.rgb(160, 170, 185));
        status.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        slp.topMargin = dp(12);
        splash.addView(status, slp);

        root.addView(splash, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void showError(String message, String log) {
        if (webView != null) {
            root.removeView(webView);
            webView.destroy();
            webView = null;
        }
        showSplash();
        progress.setVisibility(View.GONE);
        status.setText(message);
        status.setTextColor(Color.rgb(255, 120, 120));

        TextView details = new TextView(this);
        details.setText(log == null || log.isEmpty() ? "(no server output)" : log);
        details.setTextColor(Color.rgb(140, 150, 165));
        details.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        details.setTypeface(android.graphics.Typeface.MONOSPACE);
        details.setMovementMethod(new ScrollingMovementMethod());
        details.setTextIsSelectable(true);
        LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f);
        dlp.topMargin = dp(16);
        splash.addView(details, dlp);

        Button retry = new Button(this);
        retry.setText(R.string.retry);
        retry.setOnClickListener(v -> startServer());
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        blp.topMargin = dp(16);
        splash.addView(retry, blp);
    }

    private void openWebView(String url, String token) {
        boolean reload = webView != null && url.equals(serverUrl);
        serverUrl = url;
        if (token != null) {
            CookieManager cookies = CookieManager.getInstance();
            cookies.setAcceptCookie(true);
            cookies.setCookie(url, NodeServer.ACCESS_COOKIE + "=" + token + "; Path=/; HttpOnly; SameSite=Strict");
            cookies.flush();
        }
        if (reload) {
            // The server restarted itself (a key was saved); the page reloads on its own.
            return;
        }
        if (webView == null) {
            webView = createWebView();
            root.addView(webView, 0, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        }
        webView.loadUrl(url);
    }

    private WebView createWebView() {
        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        WebView view = new WebView(this);
        view.setBackgroundColor(BG);
        WebSettings s = view.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setGeolocationEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setOffscreenPreRaster(true);

        view.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (serverUrl != null && uri.toString().startsWith(serverUrl)) return false;
                // Anything else (provider sites, sources, key sign-up pages) opens in the browser.
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (ActivityNotFoundException ignored) {
                    // nothing can open it
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView v, String url) {
                if (splash != null && serverUrl != null && url.startsWith(serverUrl)) {
                    root.removeView(splash);
                    splash = null;
                }
            }
        });

        view.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                runOnUiThread(() -> handleMediaPermission(request));
            }

            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                if (hasLocation()) {
                    callback.invoke(origin, true, false);
                    return;
                }
                pendingGeoOrigin = origin;
                pendingGeoCallback = callback;
                requestPermissions(new String[]{
                        Manifest.permission.ACCESS_FINE_LOCATION,
                        Manifest.permission.ACCESS_COARSE_LOCATION}, REQ_LOCATION);
            }

            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (pendingFiles != null) pendingFiles.onReceiveValue(null);
                pendingFiles = callback;
                try {
                    startActivityForResult(params.createIntent(), REQ_FILE);
                } catch (ActivityNotFoundException e) {
                    pendingFiles = null;
                    return false;
                }
                return true;
            }
        });
        return view;
    }

    // -------------------------------------------------------- permissions

    private void handleMediaPermission(PermissionRequest request) {
        boolean wantsAudio = false;
        for (String r : request.getResources()) {
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) wantsAudio = true;
        }
        if (!wantsAudio) {
            request.deny();
            return;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        } else {
            pendingPermission = request;
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_AUDIO);
        }
    }

    private boolean hasLocation() {
        return checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        boolean granted = false;
        for (int r : results) if (r == PackageManager.PERMISSION_GRANTED) granted = true;
        if (requestCode == REQ_AUDIO && pendingPermission != null) {
            if (granted) pendingPermission.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            else pendingPermission.deny();
            pendingPermission = null;
        } else if (requestCode == REQ_LOCATION && pendingGeoCallback != null) {
            pendingGeoCallback.invoke(pendingGeoOrigin, granted, false);
            pendingGeoCallback = null;
            pendingGeoOrigin = null;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_FILE && pendingFiles != null) {
            pendingFiles.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
            pendingFiles = null;
        }
    }

    // ---------------------------------------------------------- lifecycle

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
    }

    @Override
    protected void onPause() {
        if (webView != null) webView.onPause();
        super.onPause();
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            root.removeView(webView);
            webView.destroy();
            webView = null;
        }
        // Leaving the app stops the server; a rotation never gets here
        // (the manifest handles configuration changes in place).
        if (isFinishing() && server != null) server.stop();
        super.onDestroy();
    }
}
