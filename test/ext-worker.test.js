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
  isInProcessWarm, forgetInProcess, clearInProcessCache, prefetchInProcessContext,
} from '../src/ext-inprocess.js';
import { createWorkerHost } from '../src/ext-worker-host.js';
import { resolveScriptRuntime } from '../src/ext-script-perms.js';
import { setWorkerCrashHandler } from '../src/ext-inprocess.js';
import { createScriptSupervisor } from '../src/ext-script-supervise.js';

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

test('T10 预取 → 同步取：prefetch 后同步自旋 ≤500ms 拿到文本，读取本身不 await', async () => {
  const ext = makeScript(`
export function createActions() {
  return { __context: async ({ chatId, userText }) => 'ctx:' + chatId + ':' + userText };
}
`, { perms: ['context:inject'] });
  const { lines, log } = logsOf();
  try {
    const warm = await warmInProcess({ ...ext, runtime: 'worker', log });
    assert.equal(warm.ok, true);
    const t0 = Date.now();
    const sent = prefetchInProcessContext(ext.id, { chatId: 'c10', userText: '你好' });
    assert.equal(sent, true, '已热 worker 的首次预取应发出');
    let got = '';
    const deadline = Date.now() + 500;
    while (Date.now() < deadline) {
      got = readInProcessContext(ext.id, { chatId: 'c10', userText: '你好' });
      if (got) break;
    }
    const elapsed = Date.now() - t0;
    assert.equal(got, 'ctx:c10:你好');
    assert.ok(elapsed < 500, `命中耗时应 < 500ms（实际 ${elapsed}ms）`);
    console.log(`[T10] 预取→同步命中耗时 ${elapsed}ms`);
    const again = readInProcessContext(ext.id, { chatId: 'c10', userText: '你好' });
    assert.equal(again, got, '第二次读取必须立刻返回同一串');
  } finally {
    await stopExt(ext, lines);
  }
});

test('T11 key 同源：预取 (c1, 你好) 命中，多一个空格必须未命中', async () => {
  const ext = makeScript(`
export function createActions() {
  return { __context: async ({ chatId, userText }) => 'k:' + chatId + ':' + userText };
}
`, { perms: ['context:inject'] });
  const { lines, log } = logsOf();
  try {
    const warm = await warmInProcess({ ...ext, runtime: 'worker', log });
    assert.equal(warm.ok, true);
    prefetchInProcessContext(ext.id, { chatId: 'c1', userText: '你好' });
    let got = '';
    const deadline = Date.now() + 500;
    while (Date.now() < deadline) {
      got = readInProcessContext(ext.id, { chatId: 'c1', userText: '你好' });
      if (got) break;
    }
    assert.equal(got, 'k:c1:你好');
    const miss = readInProcessContext(ext.id, { chatId: 'c1', userText: '你好 ' });
    assert.equal(miss, '', 'key 由 sha1(userText) 决定，多一个空格不能模糊命中');
  } finally {
    await stopExt(ext, lines);
  }
});

test('T12 去重：同一 key 连续预取 3 次只调 1 次 __context，换文本变 2', async () => {
  const ext = makeScript(`
export function createActions() {
  let n = 0;
  return {
    count: () => n,
    __context: async ({ userText }) => { n++; return 'c:' + userText; },
  };
}
`, { perms: ['context:inject', 'panel:action'] });
  const { lines, log } = logsOf();
  try {
    const warm = await warmInProcess({ ...ext, runtime: 'worker', log });
    assert.equal(warm.ok, true);
    prefetchInProcessContext(ext.id, { chatId: 'c12', userText: 'same' });
    prefetchInProcessContext(ext.id, { chatId: 'c12', userText: 'same' });
    prefetchInProcessContext(ext.id, { chatId: 'c12', userText: 'same' });
    let got = '';
    const deadline = Date.now() + 500;
    while (Date.now() < deadline) {
      got = readInProcessContext(ext.id, { chatId: 'c12', userText: 'same' });
      if (got) break;
    }
    assert.equal(got, 'c:same');
    const r1 = await runInProcessAction({ ...ext, action: 'count', runtime: 'worker', log });
    assert.equal(r1.handled, true);
    assert.equal(r1.result, 1, '同一 key 8 s 内只发一次');

    prefetchInProcessContext(ext.id, { chatId: 'c12', userText: 'other' });
    let got2 = '';
    const deadline2 = Date.now() + 500;
    while (Date.now() < deadline2) {
      got2 = readInProcessContext(ext.id, { chatId: 'c12', userText: 'other' });
      if (got2) break;
    }
    assert.equal(got2, 'c:other');
    const r2 = await runInProcessAction({ ...ext, action: 'count', runtime: 'worker', log });
    assert.equal(r2.handled, true);
    assert.equal(r2.result, 2, '换一个 userText 必须再发一次');
  } finally {
    await stopExt(ext, lines);
  }
});

test('T13 contextMs 不杀 worker：__context 永不 resolve，超时读回空串，普通动作仍可用', async () => {
  const ext = makeScript(`
export function createActions() {
  return {
    ping: () => 'pong',
    __context: () => new Promise(() => {}),
  };
}
`, { perms: ['context:inject', 'panel:action'] });
  const { lines, log } = logsOf();
  const cfg = { scripts: { limits: { contextMs: 200 } } };
  try {
    const warm = await warmInProcess({ ...ext, runtime: 'worker', log, cfg });
    assert.equal(warm.ok, true);
    prefetchInProcessContext(ext.id, { chatId: 'c13', userText: 'hang' });
    const t0 = Date.now();
    const got = readInProcessContext(ext.id, { chatId: 'c13', userText: 'hang' });
    assert.equal(got, '');
    assert.ok(Date.now() - t0 < 100, '读取必须同步立即返回空串，不阻塞');
    await sleep(350);
    assert.equal(readInProcessContext(ext.id, { chatId: 'c13', userText: 'hang' }), '', '超时必须发空串');
    const r = await runInProcessAction({ ...ext, action: 'ping', runtime: 'worker', log, cfg });
    assert.equal(r.handled, true, '超时只放弃本轮 __context，不许杀 worker');
    assert.equal(r.result, 'pong');
  } finally {
    await stopExt(ext, lines);
  }
});

test('T14 形态透传：runtime=worker 动作来自 worker 侧，且 limits.actionMs 生效', async () => {
  const inExt = makeScript(`
import { isMainThread } from 'node:worker_threads';
export function createActions() {
  return { where: () => (isMainThread ? 'i' : 'w') };
}
`, { perms: ['panel:action'] });
  const ext = makeScript(`
import { isMainThread } from 'node:worker_threads';
export function createActions() {
  return {
    where: () => (isMainThread ? 'i' : 'w'),
    hang: () => new Promise(() => {}),
  };
}
`, { perms: ['panel:action'] });
  const { lines, log } = logsOf();
  const { lines: linesIn, log: logIn } = logsOf();
  try {
    const ri = await runInProcessAction({ ...inExt, action: 'where', log: logIn });
    assert.equal(ri.handled, true);
    assert.equal(ri.result, 'i', 'inprocess 形态动作来自宿主线程');

    const cfg = { scripts: { limits: { actionMs: 300 } } };
    const warm = await warmInProcess({ ...ext, runtime: 'worker', log, cfg });
    assert.equal(warm.ok, true);
    assert.equal(isInProcessWarm(ext.id), true);
    const rw = await runInProcessAction({ ...ext, action: 'where', runtime: 'worker', log, cfg });
    assert.equal(rw.handled, true);
    assert.equal(rw.result, 'w', 'worker 形态动作必须来自 worker 侧');

    const t0 = Date.now();
    const hang = await runInProcessAction({ ...ext, action: 'hang', runtime: 'worker', log, cfg });
    const elapsed = Date.now() - t0;
    assert.equal(hang.handled, false);
    assert.ok(elapsed >= 250 && elapsed <= 1500, `actionMs=300 应在 300–1500ms 内超时（实际 ${elapsed}ms）`);
  } finally {
    await stopExt(inExt, linesIn);
    await stopExt(ext, lines);
  }
});

test('T15 存量零变化：脚本无 runtime + perScript 空 → 全走 inprocess，Worker 构造计数 0', async () => {
  const ext = makeScript(`
import { isMainThread } from 'node:worker_threads';
export function createActions({ config }) {
  return {
    where: () => (isMainThread ? 'i' : 'w') + ':' + String(config.tag ?? ''),
    __context: ({ userText }) => 'ctx:' + userText,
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
  const cfg = { scripts: { runtime: 'worker', perScript: {} } };
  try {
    workerThreads.Worker = CountingWorker;
    syncBuiltinESMExports();
    /** 与宿主 scriptRuntimeOf 同一判定：perScript → .source.json → inprocess */
    const runtime = resolveScriptRuntime(cfg.scripts.perScript[ext.id], ext.runtime);
    assert.equal(runtime, 'inprocess');
    const warm = await warmInProcess({ ...ext, runtime, config: { tag: 't' }, cfg, log: () => {} });
    assert.equal(warm.ok, true);
    assert.equal(isInProcessWarm(ext.id), true);
    assert.equal(readInProcessContext(ext.id, { chatId: 'c15', userText: 'u' }), 'ctx:u');
    const r = await runInProcessAction({ ...ext, runtime, action: 'where', payload: {}, config: { tag: 't' }, cfg });
    assert.equal(r.handled, true);
    assert.equal(r.result, 'i:t', '存量脚本结果必须来自 inprocess');
    assert.equal(created, 0, '存量脚本（无 runtime + perScript 空）不许创建 Worker');
  } finally {
    workerThreads.Worker = OrigWorker;
    syncBuiltinESMExports();
    clearInProcessCache(ext.id);
    try { rmSync(ext.root, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

test('T26 心跳杀：空闲却占死事件循环 → kind:heartbeat，总耗时 < 4s，宿主 setInterval 照常 tick', async () => {
  const ext = makeScript(`
export function createActions() {
  return {
    arm() {
      /** 阻塞 1200ms（> heartbeatMs 400）再让出：保证 ping 在窗口内得不到 pong */
      setInterval(() => { const e = Date.now() + 1200; while (Date.now() < e) {} }, 10);
      return 'armed';
    },
  };
}
`, { perms: ['panel:action'] });
  const { lines, log } = logsOf();
  const crashes = [];
  setWorkerCrashHandler((info) => { crashes.push(info); });
  let ticks = 0;
  const ticker = setInterval(() => { ticks++; }, 50);
  try {
    const t0 = Date.now();
    const cfg = { scripts: { limits: { heartbeatMs: 400 } } };
    const warm = await warmInProcess({ ...ext, runtime: 'worker', log, cfg });
    assert.equal(warm.ok, true);
    const r = await runInProcessAction({ ...ext, action: 'arm', runtime: 'worker', log, cfg });
    assert.equal(r.handled, true);
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !crashes.length) await sleep(20);
    const elapsed = Date.now() - t0;
    assert.ok(crashes.length >= 1, `心跳超时必须回调 onCrash（实际 ${elapsed}ms 无回调）`);
    assert.equal(crashes[0].kind, 'heartbeat');
    assert.ok(elapsed < 4000, `心跳杀总耗时应 < 4s（实际 ${elapsed}ms）`);
    assert.ok(ticks >= 2, `宿主侧 setInterval 必须照常 tick（实际 ${ticks}）`);
  } finally {
    clearInterval(ticker);
    setWorkerCrashHandler(null);
    await stopExt(ext, lines);
  }
});

test('T27 动作超时归 hang 不归 crash：kind:action-timeout，supervisor.noteHang 不动 nextWarmAt；同步长动作不被心跳杀', async () => {
  const ext = makeScript(`
export function createActions() {
  return {
    busy: () => { const e = Date.now() + 700; while (Date.now() < e) {} return 'done'; },
    hang: () => new Promise(() => {}),
  };
}
`, { perms: ['panel:action'] });
  const { lines, log } = logsOf();
  const crashes = [];
  setWorkerCrashHandler((info) => { crashes.push(info); });
  try {
    /** actionMs 1200 > 心跳窗口 300ms：合法长动作占住事件循环，心跳只在空闲判，不得误杀 */
    const cfg = { scripts: { limits: { actionMs: 1200, heartbeatMs: 300 } } };
    const warm = await warmInProcess({ ...ext, runtime: 'worker', log, cfg });
    assert.equal(warm.ok, true);
    const tb = Date.now();
    const rb = await runInProcessAction({ ...ext, action: 'busy', runtime: 'worker', log, cfg });
    const eb = Date.now() - tb;
    assert.equal(rb.handled, true, '有请求在途时心跳不得判超时（只在空闲判）');
    assert.equal(rb.result, 'done');
    assert.ok(eb >= 650, `busy 动作应完整跑完（实际 ${eb}ms）`);
    assert.equal(crashes.length, 0, '合法长动作期间不得有 heartbeat 回调');

    const t0 = Date.now();
    const r = await runInProcessAction({ ...ext, action: 'hang', runtime: 'worker', log, cfg, timeoutMs: 250 });
    const elapsed = Date.now() - t0;
    assert.equal(r.handled, false);
    assert.equal(r.reason, '动作超时被终止');
    assert.ok(elapsed >= 200, `必须等 actionMs 到点而不是被心跳提前杀（实际 ${elapsed}ms）`);
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && !crashes.length) await sleep(20);
    assert.ok(crashes.length >= 1, '动作超时必须回调 onCrash');
    assert.equal(crashes[0].kind, 'action-timeout', '动作超时必须归 action-timeout，不能是 heartbeat / crash');

    /** supervisor 侧等价 noteHang：只涨 hangStreak，不带退避 */
    const t = 100_000;
    const sup = createScriptSupervisor({ now: () => t });
    const st = sup.noteHang(ext.id);
    assert.equal(st.hangStreak, 1);
    assert.equal(st.crashStreak, 0);
    assert.equal(st.nextWarmAt, 0, 'hang 不带退避：nextWarmAt 不变');
    assert.equal(sup.canWarm(ext.id).ok, true);
  } finally {
    setWorkerCrashHandler(null);
    await stopExt(ext, lines);
  }
});

test('T28 非预期退出 = crash + 退避：kind:crash，随后 canWarm 在窗口内 ok:false', async () => {
  const ext = makeScript(`
export function createActions() {
  return { die: () => { process.exit(0); } };
}
`, { perms: ['panel:action'] });
  const { lines, log } = logsOf();
  const crashes = [];
  setWorkerCrashHandler((info) => { crashes.push(info); });
  try {
    const warm = await warmInProcess({ ...ext, runtime: 'worker', log });
    assert.equal(warm.ok, true);
    const r = await runInProcessAction({ ...ext, action: 'die', runtime: 'worker', log });
    assert.equal(r.handled, false);
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && !crashes.length) await sleep(20);
    assert.ok(crashes.length >= 1, '非预期退出必须回调 onCrash');
    assert.equal(crashes[0].kind, 'crash', '非预期退出必须归 crash（exit code 不断言）');

    let t = 500_000;
    const sup = createScriptSupervisor({ now: () => t });
    sup.noteCrash(ext.id);
    const g1 = sup.canWarm(ext.id);
    assert.equal(g1.ok, false, 'crash 后必须进入退避窗口');
    assert.ok(g1.waitMs > 0, '退避窗口内 waitMs 必须 > 0');
    t += 5000;
    assert.equal(sup.canWarm(ext.id).ok, true, '越过窗口后允许再预热');
  } finally {
    setWorkerCrashHandler(null);
    await stopExt(ext, lines);
  }
});

test('T29 主动停止不回调：host.stop / forgetInProcess 计数 0；kill 先置 killing 不误记 crash', async () => {
  const ext = makeScript(`
export function createActions() {
  return { hello: () => 'alive', hang: () => new Promise(() => {}) };
}
`, { perms: ['panel:action'] });
  const { lines, log } = logsOf();
  const crashes = [];
  setWorkerCrashHandler((info) => { crashes.push(info); });
  try {
    /** 1) 直接 host.stop('test')：300ms 内不许回调 */
    const h1 = createWorkerHost({
      id: ext.id, root: ext.root, entry: ext.entry, dataDir: '', log,
      onCrash: (info) => crashes.push(info),
    });
    const st1 = await h1.start({ config: {}, secrets: {}, env: {}, perms: ext.perms, script: true });
    assert.equal(st1.ok, true);
    await h1.stop('test');
    await sleep(300);
    assert.equal(crashes.length, 0, 'host.stop 后 300ms 内 crash 回调计数必须为 0');

    /** 2) forgetInProcess 同理 */
    const warm = await warmInProcess({ ...ext, runtime: 'worker', log });
    assert.equal(warm.ok, true);
    forgetInProcess(ext.id);
    await sleep(300);
    assert.equal(crashes.length, 0, 'forgetInProcess 后 300ms 内 crash 回调计数必须为 0');

    /** 3) kill() 必须先置 killing 再 terminate：主动击杀只回调一次且 kind 不是 crash */
    const h2 = createWorkerHost({
      id: ext.id, root: ext.root, entry: ext.entry, dataDir: '', log,
      limits: { actionMs: 250 },
      onCrash: (info) => crashes.push(info),
    });
    const st2 = await h2.start({ config: {}, secrets: {}, env: {}, perms: ext.perms, script: true });
    assert.equal(st2.ok, true);
    const r = await h2.runAction('hang', {});
    assert.equal(r.handled, false);
    await sleep(150);
    assert.deepEqual(
      crashes.map((x) => x.kind),
      ['action-timeout'],
      '宿主主动击杀必须只回调一次且 kind 正确（killing 必须先于 terminate 置位）',
    );
  } finally {
    setWorkerCrashHandler(null);
    await stopExt(ext, lines);
  }
});
