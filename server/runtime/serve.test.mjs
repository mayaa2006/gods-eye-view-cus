import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMiddlewareStack,
  injectRuntimeKeys,
  accessTokenGate,
  RUNTIME_CLIENT_KEYS,
} from './serve.mjs';

function fakeRes() {
  return {
    writableEnded: false,
    headersSent: false,
    statusCode: 200,
    headers: {},
    writeHead(code, headers) {
      this.statusCode = code;
      Object.assign(this.headers, headers);
    },
    end() {
      this.writableEnded = true;
    },
  };
}

test('mounted middleware sees the path below its prefix, connect-style', () => {
  const m = createMiddlewareStack();
  const seen = [];
  m.use('/api/foo', (req, _res, next) => {
    seen.push(['foo', req.url, req.originalUrl]);
    next();
  });
  m.use((req, res) => {
    seen.push(['all', req.url]);
    res.end();
  });
  m.handle({ url: '/api/foo/bar?x=1' }, fakeRes(), () => {});
  m.handle({ url: '/api/foobar' }, fakeRes(), () => {});
  assert.deepEqual(seen, [
    ['foo', '/bar?x=1', '/api/foo/bar?x=1'],
    ['all', '/api/foo/bar?x=1'],
    ['all', '/api/foobar'],
  ]);
});

test('errors skip to error handlers', () => {
  const m = createMiddlewareStack();
  let handled = null;
  m.use(() => {
    throw new Error('boom');
  });
  m.use((_req, _res, _next) => assert.fail('normal handler must be skipped'));
  m.use((err, _req, res, _next) => {
    handled = err.message;
    res.end();
  });
  m.handle({ url: '/' }, fakeRes(), () => {});
  assert.equal(handled, 'boom');
});

test('runtime key sentinels become the live value or undefined', () => {
  const g = RUNTIME_CLIENT_KEYS.GOOGLE_MAPS_API_KEY;
  const c = RUNTIME_CLIENT_KEYS.CESIUM_ION_TOKEN;
  const src = `x({googleApiKey:"${g}",cesiumToken:'${c}'})`;
  assert.equal(
    injectRuntimeKeys(src, { CESIUM_ION_TOKEN: 'a"b' }),
    'x({googleApiKey:void 0,cesiumToken:"a\\"b"})',
  );
});

test('the access gate needs the exact cookie', () => {
  const gate = accessTokenGate('secret');
  const run = (cookie) => {
    const res = fakeRes();
    let passed = false;
    gate({ headers: cookie ? { cookie } : {} }, res, () => (passed = true));
    return passed ? 'pass' : res.statusCode;
  };
  assert.equal(run('gev_access=secret'), 'pass');
  assert.equal(run('a=1; gev_access=secret; b=2'), 'pass');
  assert.equal(run('gev_access=secre'), 403);
  assert.equal(run('gev_access=secretX'), 403);
  assert.equal(run(''), 403);
});
