import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fixedLocalTime, listenLoopback, stopChild, tempDir, waitFor } from './fixtures.js';

test('条件等待即时求值、异步命中、拒绝透传、挂起也会超时', async () => {
  let checks = 0;
  assert.equal(await waitFor(async () => ++checks === 2 && 'ready'), 'ready');
  assert.equal(checks, 2);
  await assert.rejects(waitFor(() => { throw new Error('broken'); }), /broken/);
  await assert.rejects(waitFor(() => new Promise(() => {}), 30, '卡住'), /等待超时：卡住/);
});

test('截止后才返回的异步检查不会再次轮询', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  let calls = 0;
  await assert.rejects(waitFor(() => ++calls === 1 ? pending : true, 20, '延迟检查', 1), /等待超时：延迟检查/);
  finish(false);
  await delay(20);
  assert.equal(calls, 1);
});

test('夹具失败后收回独占目录和 SSE 长连接，恢复原时区', async () => {
  const cleanups = [];
  const hooks = { after: (fn) => cleanups.push(fn) };
  const before = process.env.TZ;
  let dir;
  let url;
  await assert.rejects(async () => {
    try {
      dir = tempDir(hooks);
      assert.notEqual(dir, tempDir(hooks));
      assert.ok(existsSync(dir));
      assert.equal(fixedLocalTime(hooks, 3, 30)(), Date.UTC(2025, 11, 31, 19, 30));
      url = await listenLoopback(hooks, (_, res) => res.write('data: open\n\n'));
      assert.equal((await fetch(url)).status, 200);
      throw new Error('fixture-failure');
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  }, /fixture-failure/);
  assert.equal(process.env.TZ, before);
  assert.equal(existsSync(dir), false);
  await assert.rejects(fetch(url, { signal: AbortSignal.timeout(3000) }), /fetch failed/);
});

test('子进程清理等待 close，重复调用幂等', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 5000)'], { windowsHide: true });
  try {
    await once(child, 'spawn');
    assert.ok(child.pid);
  } finally { await stopChild(child); }
  assert.ok(child.exitCode !== null || child.signalCode !== null);
  await stopChild(child);
});
