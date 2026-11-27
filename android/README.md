# Android app

A fully standalone Android build: the phone runs the app's own local server
(Node.js 24) and shows the globe in a full-screen WebView. No PC or hosted
server is needed; the phone talks to the data providers directly.

## Install

1. Get an APK, either from GitHub (**Actions** tab → **Android APK** → latest run →
   **Artifacts** → `android-apk`; on a fork, enable Actions first) or by building
   it yourself (below).
2. Copy it to the phone and open it. Android asks you to allow installs from
   that app (Files, Chrome, …) the first time.
3. Launch **Globe View**. The first launch unpacks the app (about 210 MB, typically
   10–30 seconds); later launches start in a few seconds.

Requirements: a 64-bit ARM phone (practically every phone since 2017) on
Android 8.0 or later, with OpenGL ES 3 / WebGL 2. About 500 MB of free storage.
x86 emulators are not supported, because the bundled Node runtime is arm64-only.

Keys: open **POWER UP** (bottom right) and paste them as on desktop. They're
stored in the app's private storage, and the app restarts its server and
reloads itself. Voice needs microphone permission, which Android asks for the first time
you press the mic.

## Build

Needs Node 24, a JDK 17+ and the Android SDK (`ANDROID_HOME`, or
`android/local.properties` with `sdk.dir=...`; Android Studio installs both).

```bash
npm ci
npm run android:apk
# → android/app/build/outputs/apk/debug/app-debug.apk
```

`npm run android:apk -- --release` builds a release APK, signed if
`android/keystore.properties` exists:

```properties
storeFile=../my-release.jks
storePassword=...
keyAlias=...
keyPassword=...
```

The steps it runs, individually:

| Command                                 | Does                                                                                                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm run android:runtime`               | Downloads Termux's `nodejs-lts` (arm64) and its libraries into `android/app/src/main/jniLibs/arm64-v8a/`. Needs `tar` with xz support. Only needed once per Node update. |
| `npm run android:bundle`                | `npm run build:standalone`, then zips `dist/`, the server and its runtime packages into `android/app/src/main/assets/gev-bundle.zip`.                                    |
| `cd android && ./gradlew assembleDebug` | Builds the APK.                                                                                                                                                          |

Both generated folders are git-ignored.

## How it works

```
APK
├── lib/arm64-v8a/libgevnode.so + 9 libraries   Node 24 (Termux build)
└── assets/gev-bundle.zip                        dist/ + server/ + src/ + runtime npm packages

first launch / after an update
  unzip gev-bundle.zip → /data/data/<app>/files/app/   (.env, .gev-cache, .gev-logs are kept)

every launch
  libgevnode.so server/runtime/serve.mjs   HOST=127.0.0.1 PORT=4173 GEV_ACCESS_TOKEN=<random>
  WebView ── cookie gev_access=<token> ──▶ http://127.0.0.1:4173/
```

- **Why Termux's Node.** The server needs Node 22.5+ (`node:sqlite`,
  `AbortSignal.any`), and nodejs-mobile stops at Node 18. Termux maintains
  current Node builds for Android's C library. Android only installs
  libraries named `lib*.so`, so `fetch-node-runtime.mjs` renames versioned ones
  (`libssl.so.3` → `libssl3.so`) and rewrites the references inside the ELF
  files in place. Android allows apps to execute files only from their native
  library directory, which is why `node` ships as `libgevnode.so` with
  `extractNativeLibs` on.
- **The server** is `server/runtime/serve.mjs`: the same provider plugins the
  dev server installs, on a small connect-style stack, plus static `dist/`.
  The Google Maps and Cesium ion browser keys are filled into the served
  script at request time (`build:standalone` leaves placeholders), so a key
  saved in Provider Settings needs no rebuild.
- **Other apps can't use it.** Anything on the phone can connect to
  127.0.0.1, so the server answers only requests carrying the per-launch
  access cookie that the app gives its WebView.
- **Restarts.** Saving keys exits the server with code 75; the app starts it
  again on the same port and token, and the page reloads itself.
- **Logs.** `files/app/.gev-logs/android-server.log`, and Logcat tag
  `GlobeServer`. Debug builds allow `chrome://inspect` on the WebView. If the
  server fails to start, the app shows the last lines of its output with a
  Retry button.

## Known limitations

- **Battery and data.** Live layers poll their providers while the app is open. The
  server stops when you back out of the app; when the app is in the background,
  Android may pause it.
- **Size.** The APK is about 150 MB, and about 400 MB once unpacked. `src/` ships
  next to `dist/` because the server reads bundled data from it, so there is room
  to slim this down.
- **Downloads.** Exports that the page saves as a browser download (scene
  files, snapshots) are not wired to Android's Downloads yet.
- **Not available on the phone:** the local MCP server for desktop agents,
  ChatGPT/Codex OAuth voice (use an OpenAI API key), and SDR hardware.
- **First test on hardware.** The runtime and server were verified on Android 14's
  own C library and dynamic linker (from the official arm64 system image, under
  QEMU), and the APK builds, but please report how it does on a real phone.
