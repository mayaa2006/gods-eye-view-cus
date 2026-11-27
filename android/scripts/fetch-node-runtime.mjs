#!/usr/bin/env node
/**
 * Fetch an Android (arm64-v8a) Node.js runtime for the APK.
 *
 * Downloads Termux's `nodejs-lts` package and its shared-library
 * dependencies, then lays them out as `jniLibs/arm64-v8a/lib*.so` so Android
 * extracts them to the app's native library directory, the one place an app
 * may execute files from. The `node` executable becomes `libgevnode.so`.
 *
 * Android only packages files named `lib*.so`, so versioned sonames such as
 * `libssl.so.3` are renamed (`libssl3.so`) and every reference to them in the
 * ELF dynamic string tables is rewritten in place (each new name is never
 * longer than the old one). A CA bundle is written to the app assets.
 *
 * Usage: node android/scripts/fetch-node-runtime.mjs [--version 24.22.3]
 * Needs `tar` with xz support (GNU tar + xz, or the bsdtar shipped with
 * Windows 10+ and macOS).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ANDROID = path.resolve(HERE, '..');
const JNI_DIR = path.join(ANDROID, 'app/src/main/jniLibs/arm64-v8a');
const ASSET_DIR = path.join(ANDROID, 'app/src/main/assets/runtime');
const MIRROR = 'https://packages.termux.dev/apt/termux-main';
const ARCH = 'aarch64';
const PREFIX = 'data/data/com.termux/files/usr';
const ROOT_PACKAGE = 'nodejs-lts';

const wantVersion = (() => {
  const i = process.argv.indexOf('--version');
  return i > 0 ? process.argv[i + 1] : null;
})();

/** Library files to ship, by their file name in the package. */
const KEEP = [
  /^libc\+\+_shared\.so$/,
  /^libcares\.so$/,
  /^libcrypto\.so\.\d+$/,
  /^libssl\.so\.\d+$/,
  /^libz\.so\.\d+\.\d+$/,
  /^libsqlite3\.so\.\d+\.\d+\.\d+$/,
  /^libicu(uc|i18n|data)\.so\.\d+\.\d+$/,
];

/** `libfoo.so.3` → `libfoo3.so`; names already ending in `.so` stay. */
export function androidName(soname) {
  const m = /^(lib.+?)\.so\.(\d+)(?:\.\d+)*$/.exec(soname);
  return m ? `${m[1]}${m[2]}.so` : soname;
}

async function fetchBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

function parsePackages(text) {
  const out = new Map();
  for (const block of text.split(/\n\n+/)) {
    const entry = {};
    for (const line of block.split('\n')) {
      const m = /^([\w-]+):\s*(.*)$/.exec(line);
      if (m) entry[m[1]] = m[2];
    }
    if (entry.Package) out.set(entry.Package, entry);
  }
  return out;
}

function resolveDeps(index, root) {
  const order = [];
  const visit = (name) => {
    if (order.includes(name)) return;
    const entry = index.get(name);
    if (!entry) throw new Error(`package ${name} not in index`);
    order.push(name);
    for (const dep of (entry.Depends || '').split(',')) {
      const depName = dep
        .split('|')[0]
        .replace(/\(.*?\)/g, '')
        .trim();
      if (depName) visit(depName);
    }
  };
  visit(root);
  return order.map((name) => index.get(name));
}

/** Members of an `ar` archive (the .deb container). */
function readAr(buf) {
  if (buf.toString('latin1', 0, 8) !== '!<arch>\n')
    throw new Error('not an ar archive');
  const members = {};
  let off = 8;
  while (off + 60 <= buf.length) {
    const name = buf
      .toString('latin1', off, off + 16)
      .trim()
      .replace(/\/$/, '');
    const size = parseInt(
      buf.toString('latin1', off + 48, off + 58).trim(),
      10,
    );
    members[name] = buf.subarray(off + 60, off + 60 + size);
    off += 60 + size + (size % 2);
  }
  return members;
}

function extractDeb(buf, dest) {
  const members = readAr(buf);
  const dataName = Object.keys(members).find((n) => n.startsWith('data.tar'));
  if (!dataName) throw new Error('deb has no data.tar');
  const tmp = path.join(dest, dataName);
  fs.writeFileSync(tmp, members[dataName]);
  execFileSync('tar', ['-xf', tmp, '-C', dest], { stdio: 'inherit' });
  fs.rmSync(tmp);
}

/**
 * Rewrite NEEDED/SONAME strings in an ELF64 little-endian file's dynamic
 * string table. Each replacement must not be longer than the original.
 */
export function patchDynstr(buf, renames) {
  if (buf.readUInt32BE(0) !== 0x7f454c46 || buf[4] !== 2 || buf[5] !== 1)
    throw new Error('expected a 64-bit little-endian ELF');
  const shoff = Number(buf.readBigUInt64LE(0x28));
  const shentsize = buf.readUInt16LE(0x3a);
  const shnum = buf.readUInt16LE(0x3c);
  const shstrndx = buf.readUInt16LE(0x3e);
  const section = (i) => {
    const base = shoff + i * shentsize;
    return {
      name: buf.readUInt32LE(base),
      type: buf.readUInt32LE(base + 4),
      offset: Number(buf.readBigUInt64LE(base + 0x18)),
      size: Number(buf.readBigUInt64LE(base + 0x20)),
    };
  };
  const names = section(shstrndx);
  const nameOf = (s) => {
    const start = names.offset + s.name;
    return buf.toString('latin1', start, buf.indexOf(0, start));
  };
  let dynstr = null;
  for (let i = 0; i < shnum; i++) {
    const s = section(i);
    if (nameOf(s) === '.dynstr') dynstr = s;
  }
  if (!dynstr) throw new Error('no .dynstr section');
  let changed = 0;
  for (const [from, to] of Object.entries(renames)) {
    if (from === to) continue;
    if (to.length > from.length)
      throw new Error(`${to} is longer than ${from}`);
    // Whole strings only: preceded by NUL (or table start) and NUL-terminated.
    const needle = Buffer.from(`${from}\0`, 'latin1');
    let at = buf.indexOf(needle, dynstr.offset);
    while (at !== -1 && at < dynstr.offset + dynstr.size) {
      if (at === dynstr.offset || buf[at - 1] === 0) {
        buf.fill(0, at, at + from.length);
        buf.write(to, at, 'latin1');
        changed++;
      }
      at = buf.indexOf(needle, at + 1);
    }
  }
  return changed;
}

async function main() {
  console.log(`[runtime] reading ${MIRROR} (${ARCH})`);
  const index = parsePackages(
    (
      await fetchBuffer(`${MIRROR}/dists/stable/main/binary-${ARCH}/Packages`)
    ).toString(),
  );
  const pkgs = resolveDeps(index, ROOT_PACKAGE);
  const node = pkgs[0];
  if (wantVersion && node.Version !== wantVersion)
    throw new Error(
      `${ROOT_PACKAGE} is ${node.Version} on the mirror, not ${wantVersion}`,
    );
  if (!/^24\./.test(node.Version))
    console.warn(
      `[runtime] warning: ${ROOT_PACKAGE} is ${node.Version}; the app is tested on Node 24`,
    );

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-node-android-'));
  try {
    for (const pkg of pkgs) {
      console.log(`[runtime] ${pkg.Package} ${pkg.Version}`);
      extractDeb(await fetchBuffer(`${MIRROR}/${pkg.Filename}`), work);
    }
    const usr = path.join(work, PREFIX);
    const libDir = path.join(usr, 'lib');

    // Real files only (symlinks resolve to these), keyed by their soname.
    const libs = {};
    for (const file of fs.readdirSync(libDir)) {
      const full = path.join(libDir, file);
      if (fs.lstatSync(full).isSymbolicLink()) continue;
      if (!KEEP.some((re) => re.test(file))) continue;
      // node links plain libsqlite3.so; Termux's file has no SONAME.
      const soname = file.startsWith('libsqlite3.')
        ? 'libsqlite3.so'
        : (sonameOf(fs.readFileSync(full)) ?? file);
      libs[soname] = full;
    }
    // Names the binaries ask for that are symlinks (libz.so.1 → libz.so.1.4).
    const renames = {};
    for (const soname of Object.keys(libs))
      renames[soname] = androidName(soname);

    fs.rmSync(JNI_DIR, { recursive: true, force: true });
    fs.mkdirSync(JNI_DIR, { recursive: true });
    const write = (src, name) => {
      const buf = fs.readFileSync(src);
      const n = patchDynstr(buf, renames);
      fs.writeFileSync(path.join(JNI_DIR, name), buf, { mode: 0o755 });
      console.log(
        `[runtime]   ${name} (${(buf.length / 1048576).toFixed(1)} MB, ${n} names patched)`,
      );
    };
    for (const [soname, file] of Object.entries(libs))
      write(file, renames[soname]);
    write(path.join(usr, 'bin/node'), 'libgevnode.so');

    fs.mkdirSync(ASSET_DIR, { recursive: true });
    fs.copyFileSync(
      path.join(usr, 'etc/tls/cert.pem'),
      path.join(ASSET_DIR, 'cacert.pem'),
    );
    fs.writeFileSync(
      path.join(ASSET_DIR, 'node-version.txt'),
      `${ROOT_PACKAGE} ${node.Version} (Termux, ${ARCH})\n` +
        pkgs.map((p) => `${p.Package} ${p.Version}`).join('\n') +
        '\n',
    );
    console.log(`[runtime] done: ${JNI_DIR}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** DT_SONAME of an ELF64 LE shared object, or null. */
function sonameOf(buf) {
  if (buf.readUInt32BE(0) !== 0x7f454c46) return null;
  const shoff = Number(buf.readBigUInt64LE(0x28));
  const shentsize = buf.readUInt16LE(0x3a);
  const shnum = buf.readUInt16LE(0x3c);
  let dynamic = null;
  let dynstrOff = null;
  for (let i = 0; i < shnum; i++) {
    const base = shoff + i * shentsize;
    const type = buf.readUInt32LE(base + 4);
    if (type === 6) {
      dynamic = {
        offset: Number(buf.readBigUInt64LE(base + 0x18)),
        size: Number(buf.readBigUInt64LE(base + 0x20)),
        link: buf.readUInt32LE(base + 0x28),
      };
    }
  }
  if (!dynamic) return null;
  const linkBase = shoff + dynamic.link * shentsize;
  dynstrOff = Number(buf.readBigUInt64LE(linkBase + 0x18));
  for (
    let off = dynamic.offset;
    off < dynamic.offset + dynamic.size;
    off += 16
  ) {
    const tag = buf.readBigInt64LE(off);
    if (tag === 0n) break;
    if (tag === 14n) {
      const start = dynstrOff + Number(buf.readBigUInt64LE(off + 8));
      return buf.toString('latin1', start, buf.indexOf(0, start));
    }
  }
  return null;
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error('[runtime] failed:', error?.message || error);
    process.exit(1);
  });
