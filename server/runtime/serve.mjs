#!/usr/bin/env node
/**
 * Standalone production server: the built app (`dist/`) plus every local
 * provider route, with no Vite at runtime. This is what the desktop and
 * Android packages run; `npm run dev` is unchanged.
 *
 *   npm run build:standalone   # dist/ with runtime-injected browser keys
 *   npm run serve              # http://127.0.0.1:4173
 *
 * The provider plugins are the same objects the dev server installs: each
 * one's `configureServer` hook receives a small connect-compatible
 * middleware stack. Provider Settings saves call `server.restart()`, which
 * here exits the worker with RESTART_CODE; the supervisor (this same file,
 * without --worker) starts a fresh worker that re-reads `.env`.
 *
 * Environment: HOST (127.0.0.1), PORT (4173), GEV_DIST_DIR (<root>/dist),
 * GEV_ALLOWED_HOSTS. The working directory is set to the source root, where
 * `.env`, `.gev-cache/` and `.gev-logs/` live, so it must be writable.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { RUNTIME_CLIENT_KEYS } from './clientKeys.js';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
export const RESTART_CODE = 75;

export { RUNTIME_CLIENT_KEYS };

// ---------------------------------------------------------------- supervisor

function supervise() {
  let stopping = false;
  let child = null;
  const start = () => {
    child = spawn(
      process.execPath,
      [...process.execArgv, fileURLToPath(import.meta.url), '--worker'],
      { stdio: 'inherit', env: process.env },
    );
    child.on('exit', (code, signal) => {
      if (stopping) return process.exit(code ?? 0);
      if (code === RESTART_CODE) {
        console.log('[serve] restarting with the new configuration');
        return start();
      }
      console.error(`[serve] worker exited (${signal || code})`);
      process.exit(code ?? 1);
    });
  };
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      stopping = true;
      child?.kill(sig);
    });
  }
  start();
}

// -------------------------------------------------------------------- worker

/** Apply the root `.env` without overriding values already in the environment. */
function applyEnvFile(root, env = process.env) {
  let text;
  try {
    text = fs.readFileSync(path.join(root, '.env'), 'utf8');
  } catch {
    return;
  }
  for (const [key, value] of Object.entries(parseEnv(text)))
    if (env[key] === undefined) env[key] = value;
}

/** A connect-compatible middleware stack (the subset the providers use). */
export function createMiddlewareStack() {
  const stack = [];
  const use = (route, fn) => {
    if (typeof route === 'function') [fn, route] = [route, '/'];
    let prefix = String(route || '/');
    if (prefix.length > 1 && prefix.endsWith('/')) prefix = prefix.slice(0, -1);
    stack.push({ prefix, fn });
    return middlewares;
  };
  const handle = (req, res, done) => {
    const originalUrl = req.url;
    req.originalUrl ??= originalUrl;
    let index = 0;
    let removed = '';
    const next = (err) => {
      if (removed) {
        req.url = removed + req.url;
        removed = '';
      }
      if (res.writableEnded) return;
      const layer = stack[index++];
      if (!layer) return done(err, req, res);
      const pathname = (req.url || '/').split('?')[0];
      if (layer.prefix !== '/') {
        const head = pathname.slice(0, layer.prefix.length);
        const after = pathname[layer.prefix.length];
        if (
          head.toLowerCase() !== layer.prefix.toLowerCase() ||
          (after !== undefined && after !== '/' && after !== '.')
        )
          return next(err);
        removed = layer.prefix;
        req.url = req.url.slice(layer.prefix.length) || '/';
        if (!req.url.startsWith('/')) req.url = `/${req.url}`;
      }
      const arity = layer.fn.length;
      try {
        if (err && arity === 4) layer.fn(err, req, res, next);
        else if (!err && arity < 4) layer.fn(req, res, next);
        else next(err);
      } catch (error) {
        next(error);
      }
    };
    next();
  };
  const middlewares = { use, handle, stack };
  return middlewares;
}

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.ktx2': 'image/ktx2',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.geojson': 'application/geo+json',
  '.pbf': 'application/x-protobuf',
  '.bin': 'application/octet-stream',
  '.parquet': 'application/octet-stream',
};

/** Replace the build's key sentinels with the live values (or undefined). */
export function injectRuntimeKeys(source, env = process.env) {
  let out = source;
  for (const [name, sentinel] of Object.entries(RUNTIME_CLIENT_KEYS)) {
    if (!out.includes(sentinel)) continue;
    const value = String(env[name] ?? '').trim();
    const literal = value ? JSON.stringify(value) : 'void 0';
    out = out.replace(new RegExp(`(["'\`])${sentinel}\\1`, 'g'), literal);
  }
  return out;
}

/** Serve `dist/` with the dev server's browser headers and an SPA fallback. */
function staticHandler(distDir, headers) {
  const root = path.resolve(distDir);
  const injected = new Map();
  const send = (req, res, file, stat) => {
    const ext = path.extname(file).toLowerCase();
    res.setHeader(
      'Content-Type',
      CONTENT_TYPES[ext] || 'application/octet-stream',
    );
    for (const [name, value] of Object.entries(headers))
      res.setHeader(name, value);
    const hashed = /[\\/]assets[\\/]/.test(file);
    res.setHeader(
      'Cache-Control',
      ext === '.html'
        ? 'no-cache'
        : hashed
          ? 'no-cache'
          : 'public, max-age=3600',
    );
    if (ext === '.js') {
      const keyState = Object.keys(RUNTIME_CLIENT_KEYS)
        .map((name) => process.env[name] ?? '')
        .join('\0');
      const cacheKey = `${file}\0${stat.mtimeMs}\0${keyState}`;
      let body = injected.get(file);
      if (!body || body.key !== cacheKey) {
        const text = fs.readFileSync(file, 'utf8');
        body = { key: cacheKey, data: Buffer.from(injectRuntimeKeys(text)) };
        injected.set(file, body);
      }
      res.setHeader('Content-Length', body.data.length);
      return req.method === 'HEAD' ? res.end() : res.end(body.data);
    }
    // Byte ranges, for media and large binary assets.
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    let start = 0;
    let end = stat.size - 1;
    if (range && (range[1] || range[2])) {
      start = range[1] ? Number(range[1]) : stat.size - Number(range[2]);
      end = range[1] && range[2] ? Math.min(Number(range[2]), end) : end;
      if (start > end || start < 0) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        return res.end();
      }
      res.statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    }
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Length', end - start + 1);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file, { start, end }).pipe(res);
  };
  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch {
      return next();
    }
    if (/^\/api(?:$|[/.])/i.test(pathname)) return next();
    const file = path.resolve(root, `.${pathname}`);
    if (file !== root && !file.startsWith(root + path.sep)) return next();
    let stat;
    try {
      stat = fs.statSync(file);
      if (stat.isDirectory()) {
        const index = path.join(file, 'index.html');
        stat = fs.statSync(index);
        return send(req, res, index, stat);
      }
      return send(req, res, file, stat);
    } catch {
      // Extension-less paths are app routes: serve the document.
      if (path.extname(pathname)) return next();
      const index = path.join(root, 'index.html');
      try {
        return send(req, res, index, fs.statSync(index));
      } catch {
        return next();
      }
    }
  };
}

export const ACCESS_COOKIE = 'gev_access';

/** Refuse every request that does not carry the access cookie. */
export function accessTokenGate(token) {
  const expected = Buffer.from(token);
  return (req, res, next) => {
    const cookies = String(req.headers.cookie || '');
    const match = cookies
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${ACCESS_COOKIE}=`));
    const given = Buffer.from(
      match ? match.slice(ACCESS_COOKIE.length + 1) : '',
    );
    if (
      given.length === expected.length &&
      crypto.timingSafeEqual(given, expected)
    )
      return next();
    res.writeHead(403, {
      'Content-Type': 'text/plain',
      'Cache-Control': 'no-store',
    });
    res.end('Forbidden');
  };
}

async function worker() {
  process.chdir(ROOT);
  applyEnvFile(ROOT);

  const host = process.env.HOST || '127.0.0.1';
  const port = parseInt(process.env.PORT, 10) || 4173;
  const distDir = process.env.GEV_DIST_DIR || path.join(ROOT, 'dist');
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    console.error(
      `[serve] ${distDir}/index.html is missing; run \`npm run build:standalone\` first`,
    );
    process.exit(1);
  }

  // Imported after the env file is applied: some providers read it at load.
  const [
    { apiResponseHeadersPlugin, BROWSER_HEADERS },
    { hostCheckPlugin, resolveAllowedHosts },
    { embedFramingPlugin },
    { localProviderPlugins },
    { localMcpPlugin },
    { apiNotFoundPlugin },
    { googleTokenUnavailablePlugin },
    { standaloneVoiceTools },
  ] = await Promise.all([
    import('../../build/browserHeaders.js'),
    import('../../build/allowedHosts.js'),
    import('../../build/embed-framing.js'),
    import('../providers/local.js'),
    import('../mcp/plugin.js'),
    import('../standalone/api-not-found.js'),
    import('../standalone/google-token-unavailable.js'),
    import('../standalone/voiceTools.js'),
  ]);

  const tools = standaloneVoiceTools();
  const plugins = [
    apiResponseHeadersPlugin(),
    hostCheckPlugin(),
    ...localProviderPlugins({ realtime: { tools }, gemini: { tools } }),
    localMcpPlugin(),
    googleTokenUnavailablePlugin(),
    apiNotFoundPlugin(),
    embedFramingPlugin(),
  ];

  const allowedHosts = [...resolveAllowedHosts(process.env.GEV_ALLOWED_HOSTS)];
  const config = {
    command: 'serve',
    mode: 'production',
    root: ROOT,
    server: { host, port, allowedHosts },
    preview: { host, port, allowedHosts },
  };

  const middlewares = createMiddlewareStack();
  const httpServer = http.createServer();
  const server = {
    config,
    middlewares,
    httpServer,
    async restart() {
      // A clean exit lets the supervisor start a worker that re-reads .env
      // and every provider's configuration.
      setTimeout(() => process.exit(RESTART_CODE), 100);
    },
  };

  // A packaged app sets GEV_ACCESS_TOKEN and hands its WebView the same value
  // as a cookie. Other software on the device can reach 127.0.0.1 too, so
  // without the cookie nothing is answered: not the app, not the API.
  const accessToken = process.env.GEV_ACCESS_TOKEN || '';
  if (accessToken) middlewares.use(accessTokenGate(accessToken));

  const env = { command: 'serve', mode: 'production', isPreview: false };
  const active = plugins.filter((plugin) => {
    if (typeof plugin.apply === 'function') return plugin.apply(config, env);
    if (typeof plugin.apply === 'string') return plugin.apply === 'serve';
    return true;
  });
  const ordered = [
    ...active.filter((p) => p.enforce === 'pre'),
    ...active.filter((p) => p.enforce !== 'pre' && p.enforce !== 'post'),
    ...active.filter((p) => p.enforce === 'post'),
  ];
  const postHooks = [];
  for (const plugin of ordered) {
    const hook = plugin.configureServer || plugin.configurePreviewServer;
    if (typeof hook !== 'function') continue;
    const post = await hook.call(plugin, server);
    if (typeof post === 'function') postHooks.push(post);
  }
  for (const post of postHooks) await post();
  middlewares.use(staticHandler(distDir, BROWSER_HEADERS));

  httpServer.on('request', (req, res) =>
    middlewares.handle(req, res, (err) => {
      if (res.headersSent) return res.end();
      if (err) {
        console.error('[serve]', err?.stack || err);
        res.statusCode = 500;
        return res.end('Internal Server Error');
      }
      res.statusCode = 404;
      res.end('Not Found');
    }),
  );

  const shutdown = () => {
    httpServer.close();
    for (const plugin of ordered) {
      try {
        plugin.closeBundle?.();
      } catch {
        /* best effort */
      }
    }
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  httpServer.listen(port, host, () => {
    const url = `http://${host.includes(':') ? `[${host}]` : host}:${port}/`;
    // Launchers wait for this exact line.
    console.log(`GEV_READY ${url}`);
  });
}

/**
 * Whether this file is the entry point. Node reports this module by its real
 * path, while argv keeps the path it was started with: on Android the app's
 * files directory is /data/user/0/<app>, a link to /data/data/<app>, so both
 * sides are resolved before comparing.
 */
function isEntryPoint() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(self);
  } catch {
    return path.resolve(process.argv[1]) === self;
  }
}

const isMain = isEntryPoint();
if (isMain) {
  if (
    process.argv.includes('--worker') ||
    process.env.GEV_NO_SUPERVISOR === '1'
  )
    worker().catch((error) => {
      console.error('[serve] failed to start:', error?.stack || error);
      process.exit(1);
    });
  else supervise();
}
