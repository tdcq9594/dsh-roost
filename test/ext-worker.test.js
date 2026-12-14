/**
 * 053 · C1b PR1：worker 形态（真起 worker_threads，不 mock）
 *
 * 覆盖 T1–T9：
 *   T1 smoke / T2 RPC 通 / T3 RPC 错误透传 / T4 权限垫片 /
 *   T5 双端口不互抢 / T6 超时 terminate / T7 默认路径零变化 /
 *   T8 清理不泄漏不复活 / T9 产物红线（源码文本）
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import workerThreads from 'node:worker_threads';
import { syncBuiltinESMExports } from 'node:module';

import {
  runInProcessAction, warmInProcess, readInProcessContext,
  isInProcessWarm, forgetInProcess, clearInProcessCache,
} from '../src/ext-inprocess.js';
import { createWorkerHost } from '../src/ext-worker-host.js';

let seq = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeScript(source, { perms = [], dataDir = '' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-worker-'));
  writeFileSync(join(root, 'index.mjs'), source, 'utf8');
  return { id: `w${++seq}`, root, entry: 'index.mjs', perms, dataDir, script: true };
}

async function stopExt(ext, lines) {
  forgetInProcess(ext.id);
  if (lines) {
    const deadline = Date.now() + 800;
    while (Date.now() < deadline && !lines.some((l) => /退出/.test(l))) await sleep(10);
  }
  try { rmSync(ext.root, { recursive: true, force: true }); } catch { /* Windows 偶发 EBUSY */ }
}

const logsOf = () => {
  const lines = [];
  const log = { warn: (m) => lines.push(String(m)) };
  return { lines, log };
};

test('T1 smoke：worker 形态动作返回结果', async () => {
  const ext = makeScript(`
export function createActions() {
  return { hello: (p) => 'hi ' + p.name };
}
`, { perms: ['panel:action'] });
  const { lines, log } = logsOf();
  try {
    const r = await runInProcessAction({ ...ext, action: 'hello', payload: { name: '世界' }, runtime: 'worker', log });
    assert.equal(r.handled, true);
    assert.equal(r.result, 'hi 世界');
  } finally {
    await stopExt(ext, lines);
  }
});

test('T2 RPC 通：api.llm 回到宿主实现并带回结果', async () => {
  const ext = makeScript(`
export function createActions({ api }) {
  return { ask: async () => await api.llm('x') };
}
`, { perms: ['llm'] });
  const { lines, log } = logsOf();
  const calls = [];
  try {
    const r = await runInProcessAction({
      ...ext, action: 'ask', runtime: 'worker', log,
      host: { llm: async (prompt) => { calls.push(prompt); return 'from-host'; } },
    });
    assert.equal(r.handled, true);
    assert.equal(r.result, 'from-host');
    assert.deepEqual(calls, ['x']);
  } finally {
    await stopExt(ext, lines);
  }
});

test('T3 RPC 错误透传：宿主抛错跨线程回到脚本 catch', async () => {
  const ext = makeScript(`
export function createActions({ api }) {
  return {
    ask: async () => {
      try { await api.llm('x'); return 'no-error'; }
      catch (e) { return 'caught:' + e.message; }
    },
  };
}
`, { perms: ['llm'] });
  const { lines, log } = logsOf();
  try {
    const r = await runInProcessAction({
      ...ext, action: 'ask', runtime: 'worker', log,
      host: { llm: async () => { throw new Error('上游 502'); } },
    });
    assert.equal(r.handled, true);
    assert.equal(r.result, 'caught:上游 502');
  } finally {
    await stopExt(ext, lines);
  }
});

test('T4 权限垫片：fs 越界抛错、读写正常、没声明 fs:data 就是 undefined', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-worker-data-'));
  const ext = makeScript(`
export function createActions({ api }) {
  return {
    probe() {
      let err = '';
      try { api.fs.read('../x'); } catch (e) { err = e.message; }
      api.fs.write('a.txt', '1');
      const got = api.fs.read('a.txt');
      return { err, got, hasFs: Boolean(api.fs) };
    },
  };
}
`, { perms: ['fs:data'], dataDir });
  const ext2 = makeScript(`
export function createActions({ api }) {
  return { probe() { return { hasFs: api.fs === undefined }; } };
}
`, { perms: [], dataDir });
  const { lines, log } = logsOf();
  const { lines: lines2, log: log2 } = logsOf();
  try {
    const r = await runInProcessAction({ ...ext, action: 'probe', runtime: 'worker', log });
    assert.equal(r.handled, true);
    assert.match(r.result.err, /只能读写自己的数据目录/);
    assert.equal(r.result.got, '1');
    assert.equal(r.result.hasFs, true);

    const r2 = await runInProcessAction({ ...ext2, action: 'probe', runtime: 'worker', log: log2 });
    assert.equal(r2.handled, true);
    assert.equal(r2.result.hasFs, true, '没声明 fs:data 的脚本里 api.fs 必须是 undefined');
  } finally {
    await stopExt(ext, lines);
    await stopExt(ext2, lines2);
    try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

test('T5 双端口不互抢：只用 receiveMessageOnPort 同步捞，连发 5 条都捞得到', async () => {
  const ext = makeScript(`
export function createActions() {
  return {
    __context: async ({ chatId, userText }) => 'ctx:' + chatId + ':' + userText,
  };
}
`, { perms: ['context:inject'] });
  const { lines, log } = logsOf();
  const host = createWorkerHost({ id: ext.id, root: ext.root, entry: ext.entry, dataDir: '', log });
  try {
    const started = await host.start({ config: {}, secrets: {}, env: {}, perms: ext.perms, script: true });
    assert.equal(started.ok, true);
    assert.equal(started.hasContext, true);

    /**
     * 关键：这里同步自旋、不让出事件循环。
     * 若 ctx 端口挂了 message 监听，消息会被事件循环排队取走而永远捞不到；
     * 只有 receiveMessageOnPort 能在主线程被占住时同步把队列里的消息取出来。
     */
    const key0 = 'c0\x1fu0';
    host.requestContext(key0, 'c0', 'u0');
    let got0 = '';
    const deadline0 = Date.now() + 500;
    while (Date.now() < deadline0) {
      got0 = host.readContextSync(key0);
      if (got0) break;
    }
    assert.equal(got0, 'ctx:c0:u0', '500ms 内必须同步捞到第一条');

    const expected = {};
    for (let i = 1; i <= 5; i++) {
      const key = `c${i}\x1fu${i}`;
      expected[key] = `ctx:c${i}:u${i}`;
      host.requestContext(key, `c${i}`, `u${i}`);
    }
    const got = {};
    const deadline = Date.now() + 500;
    while (Date.now() < deadline) {
      for (const k of Object.keys(expected)) {
        const v = host.readContextSync(k);
        if (v) got[k] = v;
      }
      if (Object.keys(got).length === 5) break;
    }
    assert.deepEqual(got, expected, '连发 5 条必须 5 条都能捞到');
  } finally {
    await host.stop('test');
    await stopExt(ext, lines);
  }
});

test('T6 超时 terminate：动作挂死 300ms 内被终止且 worker 已退出', async () => {
  const ext = makeScript(`
export function createActions() {
  return { hang: () => new Promise(() => {}) };
}
`, { perms: ['panel:action'] });
  const { lines, log } = logsOf();
  try {
    const t0 = Date.now();
    const r = await runInProcessAction({
      ...ext, action: 'hang', runtime: 'worker', log, timeoutMs: 300,
    });
    const elapsed = Date.now() - t0;
    assert.equal(r.handled, false);
    assert.equal(r.reason, '动作超时被终止');
    assert.ok(elapsed >= 250 && elapsed <= 1500, `超时返回应在 300–1500ms 内（实际 ${elapsed}ms）`);
    const deadline = Date.now() + 300;
    while (Date.now() < deadline && !lines.some((l) => /退出/.test(l))) await sleep(10);
    assert.ok(lines.some((l) => /退出/.test(l)), 'worker 必须已退出并留痕');
    assert.equal(isInProcessWarm(ext.id), false);
  } finally {
    await stopExt(ext, lines);
  }
});

test('T7 零变化：默认 runtime 不创建 Worker，inprocess 行为照旧', async () => {
  const ext = makeScript(`
export function createActions({ config }) {
  return {
    hello: (p) => 'hi ' + p.name + ':' + String(config.tag ?? ''),
    __context: ({ userText }) => 'ctx-inproc:' + userText,
  };
}
`, { perms: ['context:inject', 'panel:action'] });
  const OrigWorker = workerThreads.Worker;
  let created = 0;
  class CountingWorker extends OrigWorker {
    constructor(...args) {
      super(...args);
      created++;
    }
  }
  try {
    workerThreads.Worker = CountingWorker;
    syncBuiltinESMExports();
    const warm = await warmInProcess({ ...ext, config: { tag: 't' }, log: () => {} });
    assert.equal(warm.ok, true);
    assert.equal(isInProcessWarm(ext.id), true);
    assert.equal(readInProcessContext(ext.id, { chatId: 'c', userText: 'u' }), 'ctx-inproc:u');
    const r = await runInProcessAction({ ...ext, action: 'hello', payload: { name: '默认' }, config: { tag: 't' } });
    assert.equal(r.handled, true);
    assert.equal(r.result, 'hi 默认:t');
    assert.equal(created, 0, '默认路径不许创建 Worker');
  } finally {
    workerThreads.Worker = OrigWorker;
    syncBuiltinESMExports();
    clearInProcessCache(ext.id);
    try { rmSync(ext.root, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

test('T8 清理：forgetInProcess 终止 worker，之后动作返回 handled:false 且不复活', async () => {
  const ext = makeScript(`
export function createActions() {
  return { hello: () => 'alive' };
}
`, { perms: ['panel:action'] });
  const { lines, log } = logsOf();
  try {
    const warm = await warmInProcess({ ...ext, runtime: 'worker', log });
    assert.equal(warm.ok, true);
    assert.equal(isInProcessWarm(ext.id), true);

    forgetInProcess(ext.id);
    const deadline = Date.now() + 300;
    while (Date.now() < deadline && !lines.some((l) => /退出/.test(l))) await sleep(10);
    assert.ok(lines.some((l) => /退出/.test(l)), '300ms 内 worker 必须 exit');
    assert.equal(isInProcessWarm(ext.id), false);

    const r = await runInProcessAction({ ...ext, action: 'hello', runtime: 'worker', log });
    assert.equal(r.handled, false, '遗忘后不许复活旧 worker');
  } finally {
    await stopExt(ext, lines);
  }
});

test('T9 产物红线：execArgv / resourceLimits / receiveMessageOnPort / 端口禁止 on message', () => {
  const raw = readFileSync(new URL('../ts-src/ext-worker-host.ts', import.meta.url), 'utf8');
  /** 去掉注释再断言：避免「注释里写了就算有」的假绿 */
  const text = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(text.includes('execArgv: []'), '必须显式 execArgv: []');
  assert.ok(text.includes('resourceLimits'), '必须带 resourceLimits');
  assert.ok(text.includes('receiveMessageOnPort'), 'ctx 端口必须用 receiveMessageOnPort');
  assert.equal(text.includes("ctxPort.on('message')"), false, 'ctxPort 禁止 on message');
  assert.equal(text.includes("port1.on('message')"), false, 'port1 禁止 on message');
  assert.ok(text.includes("new URL('./ext-worker-runtime.js', import.meta.url)"), 'worker 入口必须是 ./ 相对路径');
});
