import test from 'node:test';
import assert from 'node:assert/strict';
import { reloadWhenServerReturns } from './keySetup.js';

const noSleep = async () => {};

test('reloads once the restarted server answers again', async () => {
  const answers = [new Error('down'), { ok: false }, { ok: true }];
  let reloads = 0;
  const ok = await reloadWhenServerReturns({
    fetchImpl: async () => {
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    reload: () => reloads++,
    sleep: noSleep,
  });
  assert.equal(ok, true);
  assert.equal(reloads, 1);
});

test('gives up without reloading when the server never returns', async () => {
  let clock = 0;
  let reloads = 0;
  const ok = await reloadWhenServerReturns({
    fetchImpl: async () => {
      throw new Error('down');
    },
    reload: () => reloads++,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    timeoutMs: 5_000,
  });
  assert.equal(ok, false);
  assert.equal(reloads, 0);
});
