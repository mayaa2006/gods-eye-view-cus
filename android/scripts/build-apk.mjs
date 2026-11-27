#!/usr/bin/env node
/**
 * One command for the Android APK: fetch the Node runtime (once), build and
 * bundle the app, then run Gradle.
 *
 *   npm run android:apk              # debug APK (installable, debug-signed)
 *   npm run android:apk -- --release # release APK (signed if android/keystore.properties exists)
 *
 * Needs the Android SDK (ANDROID_HOME or android/local.properties) and JDK 17+.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ANDROID = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const win = process.platform === 'win32';
const release = process.argv.includes('--release');
const run = (cmd, args, cwd = ANDROID) =>
  execFileSync(cmd, args, { cwd, stdio: 'inherit', shell: win });

const node = process.execPath;
if (
  process.argv.includes('--refresh-runtime') ||
  !fs.existsSync(
    path.join(ANDROID, 'app/src/main/jniLibs/arm64-v8a/libgevnode.so'),
  )
)
  run(node, [path.join(ANDROID, 'scripts/fetch-node-runtime.mjs')]);
run(node, [
  path.join(ANDROID, 'scripts/build-bundle.mjs'),
  ...(process.argv.includes('--skip-build') ? ['--skip-build'] : []),
]);
const task = release ? 'assembleRelease' : 'assembleDebug';
// clean: Gradle's in-place APK updates otherwise leave the 100+ MB file padded.
run(win ? 'gradlew.bat' : './gradlew', ['clean', task, '--console=plain']);
const outDir = path.join(
  ANDROID,
  'app/build/outputs/apk',
  release ? 'release' : 'debug',
);
for (const file of fs.readdirSync(outDir).filter((f) => f.endsWith('.apk')))
  console.log(
    `\nAPK: ${path.join(outDir, file)} (${(fs.statSync(path.join(outDir, file)).size / 1048576).toFixed(0)} MB)`,
  );
