#!/usr/bin/env node
/**
 * Package the app the phone runs: the standalone build (`dist/`), the server
 * and the source it imports, and the few npm packages the server needs at
 * runtime. Writes `android/app/src/main/assets/gev-bundle.zip`, which the app
 * extracts to its private storage on first launch (and after an update).
 *
 * Usage: node android/scripts/build-bundle.mjs [--skip-build] [--out-dir DIR]
 *   --skip-build  reuse an existing `npm run build:standalone` output
 *   --out-dir     also leave the unzipped bundle in DIR (for testing it with
 *                 `node DIR/server/runtime/serve.mjs`)
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const ZIP_OUT = path.join(ROOT, 'android/app/src/main/assets/gev-bundle.zip');
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
};

/** npm packages the server imports (traced from server/runtime/serve.mjs) plus `ws`, which it requires lazily. */
const RUNTIME_PACKAGES = [
  'pbf',
  'h3-js',
  '@meri-imperiumi/eccodes-wasm',
  'hyparquet',
  'fzstd',
  'satellite.js',
  '@mapbox/point-geometry',
  '@mapbox/vector-tile',
  'ws',
];

/** Top-level paths copied from the checkout. */
const INCLUDE = [
  'package.json',
  'dist',
  'server',
  'build',
  'src',
  'scripts/pinokio-environment.mjs',
  'scripts/google-server-key.mjs',
];

const EXCLUDE = [
  /\.test\.(m?js|ts)$/,
  /\.perf\.test\./,
  /(^|\/)\.DS_Store$/,
  /^dist\/panel\//,
  /^src\/testSupport\//,
  /^src\/render\/conformance\/goldens\//,
];

function runtimePackageClosure() {
  const seen = new Set();
  const visit = (name) => {
    if (seen.has(name)) return;
    const pkgJson = path.join(ROOT, 'node_modules', name, 'package.json');
    if (!fs.existsSync(pkgJson))
      throw new Error(`missing node_modules/${name}; run npm ci`);
    seen.add(name);
    const meta = JSON.parse(fs.readFileSync(pkgJson, 'utf8'));
    for (const dep of Object.keys(meta.dependencies || {})) visit(dep);
  };
  RUNTIME_PACKAGES.forEach(visit);
  return [...seen].sort();
}

function* walk(rel) {
  const abs = path.join(ROOT, rel);
  const stat = fs.statSync(abs);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(abs).sort())
      yield* walk(path.posix.join(rel, entry));
  } else if (stat.isFile()) {
    yield rel;
  }
}

// ------------------------------------------------------------- zip writer

class ZipWriter {
  constructor(file) {
    this.fd = fs.openSync(file, 'w');
    this.offset = 0;
    this.entries = [];
  }
  write(buf) {
    fs.writeSync(this.fd, buf);
    this.offset += buf.length;
  }
  add(name, data) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data);
    // Already-compressed formats are stored; everything else is deflated.
    const store =
      /\.(png|jpe?g|webp|gif|glb|ktx2|woff2?|mp4|webm|mp3|zip|gz|br|zst|parquet|wasm)$/i.test(
        name,
      );
    let body = store ? data : zlib.deflateRawSync(data, { level: 9 });
    let method = store ? 0 : 8;
    if (!store && body.length >= data.length) {
      body = data;
      method = 0;
    }
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6); // UTF-8 names
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(0x00210000, 10); // fixed time: 1980-01-01, reproducible
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(body.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(0, 28);
    this.entries.push({
      nameBuf,
      crc,
      method,
      size: data.length,
      csize: body.length,
      offset: this.offset,
    });
    this.write(header);
    this.write(nameBuf);
    this.write(body);
  }
  close() {
    const start = this.offset;
    for (const e of this.entries) {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0);
      h.writeUInt16LE(20, 4);
      h.writeUInt16LE(20, 6);
      h.writeUInt16LE(0x0800, 8);
      h.writeUInt16LE(e.method, 10);
      h.writeUInt32LE(0x00210000, 12);
      h.writeUInt32LE(e.crc, 16);
      h.writeUInt32LE(e.csize, 20);
      h.writeUInt32LE(e.size, 24);
      h.writeUInt16LE(e.nameBuf.length, 28);
      h.writeUInt32LE(e.offset, 42);
      this.write(h);
      this.write(e.nameBuf);
    }
    if (this.offset > 0xffffffff || this.entries.length > 0xffff)
      throw new Error('bundle too large for a non-zip64 archive');
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.entries.length, 8);
    end.writeUInt16LE(this.entries.length, 10);
    end.writeUInt32LE(this.offset - start, 12);
    end.writeUInt32LE(start, 16);
    this.write(end);
    fs.closeSync(this.fd);
  }
}

// ------------------------------------------------------------------- main

function main() {
  if (!process.argv.includes('--skip-build')) {
    console.log('[bundle] npm run build:standalone');
    execFileSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['run', 'build:standalone'],
      {
        cwd: ROOT,
        stdio: 'inherit',
        shell: process.platform === 'win32',
      },
    );
  }
  const indexHtml = path.join(ROOT, 'dist/index.html');
  if (!fs.existsSync(indexHtml))
    throw new Error('dist/ is missing; run npm run build:standalone');
  const sentinel = fs
    .readdirSync(path.join(ROOT, 'dist/assets'))
    .some(
      (f) =>
        f.endsWith('.js') &&
        fs
          .readFileSync(path.join(ROOT, 'dist/assets', f), 'utf8')
          .includes('__GEV_RUNTIME_'),
    );
  if (!sentinel)
    console.warn(
      '[bundle] warning: dist/ was not built with build:standalone; keys saved on the phone will not reach the globe',
    );

  const files = [];
  for (const top of INCLUDE)
    for (const rel of walk(top))
      if (!EXCLUDE.some((re) => re.test(rel))) files.push(rel);
  const packages = runtimePackageClosure();
  for (const name of packages)
    for (const rel of walk(`node_modules/${name}`)) files.push(rel);

  let version = 'dev';
  try {
    version = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: ROOT,
    })
      .toString()
      .trim();
  } catch {
    /* not a git checkout */
  }
  const stamp = `${version}-${Date.now()}`;

  fs.mkdirSync(path.dirname(ZIP_OUT), { recursive: true });
  const zip = new ZipWriter(ZIP_OUT);
  const outDir = arg('--out-dir');
  if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  let bytes = 0;
  for (const rel of files) {
    const data = fs.readFileSync(path.join(ROOT, rel));
    bytes += data.length;
    zip.add(rel, data);
    if (outDir) {
      const dest = path.join(outDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data);
    }
  }
  zip.add('BUNDLE_VERSION', Buffer.from(stamp));
  if (outDir) fs.writeFileSync(path.join(outDir, 'BUNDLE_VERSION'), stamp);
  zip.close();
  const zipped = fs.statSync(ZIP_OUT).size;
  console.log(
    `[bundle] ${files.length} files, ${(bytes / 1048576).toFixed(0)} MB → ${path.relative(ROOT, ZIP_OUT)} ` +
      `(${(zipped / 1048576).toFixed(0)} MB), packages: ${packages.join(', ')}, version ${stamp}`,
  );
}

main();
