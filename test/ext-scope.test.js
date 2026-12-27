/**
 * U68（任务 190）扩展资源作用域 P1
 * ============================================================
 *
 * 覆盖 178 §3.6 的 P1 用例：T68-1/2/3/4/5/9/10/11/12/13/14。
 * P2 项（tempPath / process 强杀 / 诊断路由）不在 P1，不在这里测。
 *
 * 跑法：node --test test/ext-scope.test.js（需先 npm run build:ts）
 */

import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import {
  createScopeRegistry, getScopeRegistry, configureScopeRegistry, resolveScopeConfig, scopeCfgOf,
} from '../src/ext-scope.js';
import {
  runInProcessAction, warmInProcess, reloadInProcess, forgetInProcess, clearInProcessCache,
  isInProcessWarm, readInProcessContext,
} from '../src/ext-inprocess.js';
import { buildScriptApi } from '../src/ext-script-perms.js';
import { createExtRegistry } from '../src/ext-registry.js';
import { createExtMarket } from '../src/ext-market.js';
import { DEFAULTS, normalizeResourceScope } from '../src/config.js';

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

afterEach(async () => {
  try { clearInProcessCache(); } catch { /* 忽略 */ }
  try { await getScopeRegistry().disposeAll('teardown'); } catch { /* 忽略 */ }
  configureScopeRegistry({ log: null, audit: null, configOf: null });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const silentLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const silentMarketLog = { info: () => {}, warn: () => {}, error: () => {} };

function tmpDir(tag = 'roost-scope-') {
  const d = fs.mkdtempSync(join(os.tmpdir(), tag));
  HOMES.push(d);
  return d;
}

let seq = 0;
const nextId = (p = 's') => `${p}${++seq}`;

function makeScript(source, { perms = [], cfg = { scripts: { enabled: true } }, dataDir = tmpDir() } = {}) {
  const id = nextId('sc');
  const root = join(dataDir, 'scripts', id);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(join(root, 'index.mjs'), source, 'utf8');
  return { id, root, entry: 'index.mjs', perms, cfg, dataDir, script: true };
}

function makeInprocExt(source, { dataDir = tmpDir(), id = nextId('ex') } = {}) {
  const root = join(dataDir, 'extensions', id);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(join(root, 'main.mjs'), source, 'utf8');
  fs.writeFileSync(join(root, 'plugin.json'), `${JSON.stringify({
    id,
    serverName: id,
    name: id,
    version: '1.0.0',
    description: '夹具',
    transport: 'stdio',
    command: 'node',
    ui: {
      runtime: 'inprocess',
      entry: 'main.mjs',
      nav: { label: '夹具' },
      page: 'page.html',
      actions: [{ id: 'ping', label: 'ping' }],
    },
  }, null, 2)}\n`, 'utf8');
  return { id, root, entry: 'main.mjs', dataDir };
}

function stubFetch(impl) {
  const prev = globalThis.fetch;
  globalThis.fetch = impl;
  return () => { globalThis.fetch = prev; };
}

async function waitFor(fn, timeoutMs = 1200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    // eslint-disable-next-line no-await-in-loop
    await sleep(10);
  }
  return fn();
}

/* -------------------------------------------------------------------------- */
/* T68-3 幂等 dispose / 释放后拒绝登记 / 跨代 gen 隔离                          */
/* -------------------------------------------------------------------------- */

test('T68-3 幂等 dispose：同一 Promise、不二次释放；释放后 track 立即释放、fetch 拒绝', async () => {
  const reg = createScopeRegistry({ log: silentLog });
  const scope = reg.create('idem');
  assert.equal(scope.state, 'active');
  assert.equal(scope.gen, 1);

  let disposedCalls = 0;
  const release = scope.track('other', { v: 1 }, () => { disposedCalls += 1; }, 'h1');
  release();
  release();
  assert.equal(disposedCalls, 1, 'release 幂等，不二次释放');
  assert.equal(scope.stats().live, 0);
  assert.equal(scope.stats().created, 1);
  assert.equal(scope.stats().disposed, 1);

  let timerFired = 0;
  scope.timer('t', () => { timerFired += 1; }, 20);
  let closeCount = 0;
  scope.track('media', 'm', () => { closeCount += 1; }, 'm1');

  const p1 = scope.dispose('unload');
  const p2 = scope.dispose('unload');
  assert.equal(p1, p2, '重复 dispose 返回同一个 Promise');
  const r1 = await p1;
  const r2 = await p2;
  assert.equal(r1, r2, '重复 dispose 同一结果');
  assert.equal(r1.ok, true);
  assert.equal(r1.closed, 2, '只统计一次（timer + media）');
  assert.equal(closeCount, 1, 'disposer 只执行一次');
  assert.equal(scope.state, 'disposed');
  assert.equal(scope.signal.aborted, true);
  await sleep(50);
  assert.equal(timerFired, 0, 'dispose 后 timer 不再触发');
  assert.equal(scope.stats().live, 0);

  /** dispose 后新登记：失败关闭，立即释放 */
  let lateDisposed = 0;
  const late = scope.track('other', 'x', () => { lateDisposed += 1; });
  assert.equal(lateDisposed, 1, '释放后 track 立即调用 disposer');
  late();
  assert.equal(lateDisposed, 1, '返回的 release 幂等');
  let lateTimer = 0;
  scope.timer('late', () => { lateTimer += 1; }, 10);
  await sleep(30);
  assert.equal(lateTimer, 0, '释放后 timer 不再调度');
  await assert.rejects(() => scope.fetch('late', 'https://example.com/x'), (e) => e.code === 'E_SCOPE_DISPOSED');
});

test('T68-3b 跨代 gen 隔离：旧代 dispose 不影响新代 timer；snapshot 只列未释放代', async () => {
  const reg = createScopeRegistry({ log: silentLog });
  const s1 = reg.create('gen-ext');
  assert.equal(s1.gen, 1);
  const s2 = reg.create('gen-ext');
  assert.equal(s2.gen, 2, '同 extId 再 create 递增 gen');
  assert.equal(reg.get('gen-ext'), s2, 'get 返回最新一代');

  let oldFired = 0;
  let newFired = 0;
  s1.timer('old', () => { oldFired += 1; }, 15);
  s2.interval('new', () => { newFired += 1; }, 15);

  await s1.dispose('reload');
  assert.equal(s1.state, 'disposed');
  assert.equal(s2.state, 'active');
  await sleep(70);
  assert.equal(oldFired, 0, '旧代 timer 随旧代释放');
  assert.ok(newFired >= 2, '新代 interval 照常触发');
  const snap = reg.snapshot();
  assert.equal(snap.length, 1);
  assert.equal(snap[0].gen, 2);
  assert.equal(snap[0].stats.byKind.interval, 1);

  /** 旧代重复 dispose 仍不影响新代 */
  await s1.dispose('reload');
  await sleep(40);
  const before = newFired;
  await sleep(50);
  assert.ok(newFired > before, '旧代重复释放后新代仍在跑');
  await reg.dispose('gen-ext', 'unload');
  assert.equal(s2.state, 'disposed');
  assert.deepEqual(reg.snapshot(), []);
});

/* -------------------------------------------------------------------------- */
/* T68-2 / T68-14 fetch 随 dispose abort、默认超时与调用方 signal 取先到者      */
/* -------------------------------------------------------------------------- */

test('T68-2 scope.fetch 随 dispose abort：signal.aborted、拒绝收敛为 warn 不冒泡', async () => {
  const warnings = [];
  const reg = createScopeRegistry({ log: { warn: (m) => warnings.push(String(m)) } });
  const scope = reg.create('fetch-ext');
  let seenSignal = null;
  const restore = stubFetch((url, init) => {
    seenSignal = init?.signal;
    return new Promise((_resolve, reject) => {
      const err = Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (init?.signal?.aborted) return reject(err);
      init?.signal?.addEventListener('abort', () => reject(err));
    });
  });
  try {
    const p = scope.fetch('api', 'https://example.com/data');
    await sleep(10);
    assert.ok(seenSignal, 'fetch 必须收到合并后的 signal');
    assert.equal(seenSignal.aborted, false);
    assert.equal(scope.stats().byKind.http, 1, '在飞请求计入 http');
    const d = await scope.dispose('unload');
    assert.equal(seenSignal.aborted, true, 'dispose 后 signal 必须 aborted');
    assert.equal(d.ok, true);
    await assert.rejects(() => p, (e) => e.name === 'AbortError');
    await sleep(10);
    assert.ok(warnings.some((w) => /请求已中止/.test(w)), 'AbortError 收敛成 warn');
    assert.equal(scope.stats().live, 0, 'http 与超时计时器都已摘账');
  } finally {
    restore();
  }
});

test('T68-14 默认超时兜底 + 调用方更短 signal 取先到者', async () => {
  const restore = stubFetch((_url, init) => new Promise((_resolve, reject) => {
    const err = Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (init?.signal?.aborted) return reject(err);
    init?.signal?.addEventListener('abort', () => reject(err));
  }));
  try {
    /** 1) 未传 timeoutMs：httpDefaultTimeoutMs 后 abort */
    const reg = createScopeRegistry({ log: silentLog });
    const scope = reg.create('timeout-ext', { extensions: { resourceScope: { httpDefaultTimeoutMs: 40 } } });
    const t0 = Date.now();
    await assert.rejects(() => scope.fetch('slow', 'https://example.com/slow'), (e) => e.name === 'AbortError');
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 30, `应等到默认超时（实际 ${elapsed}ms）`);
    assert.ok(elapsed < 800, `默认超时不能拖太久（实际 ${elapsed}ms）`);
    assert.equal(scope.stats().live, 0, '超时后计时器/http 摘账');

    /** 2) 调用方更短 signal：先到者生效（默认 5s，调用方 20ms） */
    const scope2 = reg.create('short-signal', { extensions: { resourceScope: { httpDefaultTimeoutMs: 5000 } } });
    const t1 = Date.now();
    await assert.rejects(
      () => scope2.fetch('short', 'https://example.com/x', { signal: AbortSignal.timeout(20) }),
      (e) => e.name === 'AbortError',
    );
    const elapsed2 = Date.now() - t1;
    assert.ok(elapsed2 < 1000, `调用方 signal 先到，不能等满默认 5s（实际 ${elapsed2}ms）`);
    await reg.disposeAll('teardown');
  } finally {
    restore();
  }
});

test('dispose 超时兜底：卡死的 disposer 记 warn 并继续释放其余资源', async () => {
  const warnings = [];
  const reg = createScopeRegistry({ log: { warn: (m) => warnings.push(String(m)) } });
  const scope = reg.create('slow-disposer', { extensions: { resourceScope: { disposeTimeoutMs: 30 } } });
  let closedFast = false;
  scope.track('other', 1, () => new Promise(() => {}), 'stuck');
  scope.track('other', 2, () => { closedFast = true; }, 'fast');
  const t0 = Date.now();
  const r = await scope.dispose('unload');
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 25 && elapsed < 800, `应按 disposeTimeoutMs 兜底（实际 ${elapsed}ms）`);
  assert.equal(r.ok, false, '有超时 → ok:false');
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /^timeout:stuck$/);
  assert.equal(r.closed, 2);
  assert.equal(closedFast, true, '超时后其余资源继续释放');
  assert.ok(warnings.some((w) => /释放资源超时/.test(w)));
  assert.equal(scope.state, 'disposed');
});

/* -------------------------------------------------------------------------- */
/* T68-1 inprocess api.timer 登记与释放                                        */
/* -------------------------------------------------------------------------- */

test('T68-1 inprocess api.timer interval 随 forgetInProcess 停止、live 归零', async () => {
  const key = `__scopeT68_1_${Date.now()}_${seq}`;
  globalThis[key] = 0;
  const s = makeScript(`
export function createActions({ api }) {
  return {
    start() {
      api.timer.setInterval(() => { globalThis[${JSON.stringify(key)}] += 1; }, 15, 'tick');
      return { ok: true };
    },
  };
}
`, { perms: [] });
  try {
    const r = await runInProcessAction({ ...s, action: 'start' });
    assert.equal(r.handled, true, r.reason);
    assert.ok(r.result.ok);
    const scope = getScopeRegistry().get(s.id);
    assert.ok(scope, '启用时应建 scope');
    assert.equal(scope.stats().byKind.interval, 1);
    // 并行运行时事件循环可能连续阻塞多个 tick。等到第二次触发再检查卸载边界。
    await waitFor(() => globalThis[key] >= 2);
    assert.ok(globalThis[key] >= 2, 'interval 应已触发多次');
    forgetInProcess(s.id);
    assert.equal(scope.state, 'disposed');
    assert.equal(scope.stats().live, 0, '释放后 live 归零');
    assert.equal(scope.stats().byKind.interval, 0);
    const frozen = globalThis[key];
    await sleep(70);
    assert.equal(globalThis[key], frozen, 'forgetInProcess 后 interval 不再触发');
  } finally {
    delete globalThis[key];
  }
});

test('T68-1b api.timer setTimeout 返回释放函数；触发后 live 归零', async () => {
  const key = `__scopeT68_1b_${Date.now()}_${seq}`;
  globalThis[key] = 0;
  const s = makeScript(`
export function createActions({ api }) {
  return {
    arm(ms) {
      const release = api.timer.setTimeout(() => { globalThis[${JSON.stringify(key)}] += 1; }, ms, 'once');
      return { ok: true, release };
    },
    cancel(ms) {
      const release = api.timer.setTimeout(() => { globalThis[${JSON.stringify(key)}] += 100; }, ms, 'cancel');
      release();
      return { ok: true };
    },
  };
}
`, { perms: [] });
  try {
    const r1 = await runInProcessAction({ ...s, action: 'arm', payload: { ms: 25 } });
    assert.equal(r1.handled, true);
    assert.equal(typeof r1.result.release, 'function');
    const scope = getScopeRegistry().get(s.id);
    await sleep(70);
    assert.equal(globalThis[key], 1, '一次性 timer 触发一次');
    assert.equal(scope.stats().live, 0, '触发后自动摘账');

    const r2 = await runInProcessAction({ ...s, action: 'cancel', payload: { ms: 25 } });
    assert.equal(r2.handled, true);
    await sleep(60);
    assert.equal(globalThis[key], 1, 'release 后不再触发');
    assert.equal(scope.stats().live, 0);
  } finally {
    delete globalThis[key];
  }
});

/* -------------------------------------------------------------------------- */
/* T68-5 reload 先起新后停旧；旧代 dispose 不影响新代                          */
/* -------------------------------------------------------------------------- */

test('T68-5 reloadInProcess 先建新代（gen+1）再停旧代；旧代释放不影响新代 timer', async () => {
  const key = `__scopeT68_5_${Date.now()}_${seq}`;
  globalThis[key] = 0;
  const s = makeScript(`
export function createActions({ api }) {
  return {
    start() {
      api.timer.setInterval(() => { globalThis[${JSON.stringify(key)}] += 1; }, 15, 'tick');
      return { ok: true };
    },
  };
}
`, { perms: [] });
  try {
    const w = await warmInProcess({ ...s });
    assert.equal(w.ok, true, w.reason);
    await runInProcessAction({ ...s, action: 'start' });
    const oldScope = getScopeRegistry().get(s.id);
    assert.equal(oldScope.gen, 1);
    await sleep(60);
    assert.ok(globalThis[key] >= 1);

    /** 旧代上登记一个 disposer：它执行时新代必须已经 active（证明先起新后停旧） */
    let observed = null;
    oldScope.track('other', null, () => {
      const cur = getScopeRegistry().get(s.id);
      observed = { gen: cur?.gen ?? 0, state: cur?.state ?? '' };
    }, 'probe');

    const beforeReload = globalThis[key];
    const r = await reloadInProcess({ ...s });
    assert.equal(r.ok, true, `reload 失败：${r.reason || ''}`);
    assert.equal(r.mode, 'inprocess');
    assert.equal(oldScope.state, 'disposed', '旧代已释放');
    assert.deepEqual(observed, { gen: 2, state: 'active' }, '旧代释放时新代已就绪');
    const newScope = getScopeRegistry().get(s.id);
    assert.equal(newScope.gen, 2);

    await sleep(60);
    assert.equal(globalThis[key], beforeReload, '旧代 interval 已停，不再增长');

    /** 新代重新起 timer；旧代重复 dispose 不影响新代 */
    await runInProcessAction({ ...s, action: 'start' });
    await oldScope.dispose('reload');
    const base = globalThis[key];
    await sleep(70);
    assert.ok(globalThis[key] > base, '新代 interval 仍在跑');
    assert.ok(newScope.stats().byKind.interval >= 1);
    assert.equal(newScope.state, 'active');
  } finally {
    delete globalThis[key];
  }
});

/* -------------------------------------------------------------------------- */
/* T68-4 卸载清理漏项修复（inprocess 缓存 + scope；worker stop 保留）           */
/* -------------------------------------------------------------------------- */

test('T68-4 卸载 inprocess 扩展：market.remove 清缓存并释放 scope；重装得到新 gen', async () => {
  const key = `__scopeT68_4_${Date.now()}_${seq}`;
  globalThis[key] = 0;
  const home = tmpDir('roost-scope-uninst-');
  const id = 'ext-uninst';
  const writeExt = () => {
    const root = join(home, 'extensions', id);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(join(root, 'main.mjs'), `
export function createActions({ scope }) {
  return {
    __context() { return '【在】'; },
    start() {
      scope.interval('tick', () => { globalThis[${JSON.stringify(key)}] += 1; }, 15);
      return { ok: true };
    },
  };
}
`, 'utf8');
    fs.writeFileSync(join(root, 'plugin.json'), `${JSON.stringify({
      id, serverName: id, name: id, version: '1.0.0', description: '夹具', transport: 'stdio', command: 'node',
      ui: { runtime: 'inprocess', entry: 'main.mjs', nav: { label: '夹具' }, page: 'page.html', actions: [{ id: 'ping', label: 'ping' }] },
    }, null, 2)}\n`, 'utf8');
    return { root, entry: 'main.mjs' };
  };
  try {
    let { root, entry } = writeExt();
    const cfg = { scripts: { enabled: true } };
    const w = await warmInProcess({ id, root, entry, cfg });
    assert.equal(w.ok, true, w.reason);
    const run = await runInProcessAction({ id, root, entry, action: 'start', cfg });
    assert.equal(run.handled, true, run.reason);
    const oldScope = getScopeRegistry().get(id);
    assert.ok(oldScope);
    assert.equal(oldScope.gen, 1);
    assert.equal(readInProcessContext(id, {}), '【在】');
    await sleep(60);
    assert.ok(globalThis[key] >= 1);

    const registry = createExtRegistry({ dir: home });
    const market = createExtMarket({ dir: home, registry, log: silentMarketLog });
    const out = market.remove(id, { force: true });
    assert.equal(out.ok, true, out.message);
    assert.equal(oldScope.state, 'disposed', '卸载必须释放 scope');
    assert.equal(isInProcessWarm(id), false, '卸载后 inprocess 缓存无残留');
    assert.equal(readInProcessContext(id, {}), '', '卸载后旧 __context 不再注入');
    assert.equal(getScopeRegistry().get(id), null);
    const frozen = globalThis[key];
    await sleep(60);
    assert.equal(globalThis[key], frozen, '卸载后计时器不再触发');

    /** 重装：重新落位并预热 → 新 gen */
    ({ root, entry } = writeExt());
    const w2 = await warmInProcess({ id, root, entry, cfg });
    assert.equal(w2.ok, true, w2.reason);
    const newScope = getScopeRegistry().get(id);
    assert.equal(newScope.gen, 2, '重装得到新 gen');
    assert.notEqual(newScope, oldScope);
    await oldScope.dispose('uninstall');
    assert.equal(newScope.state, 'active');
  } finally {
    delete globalThis[key];
  }
});

test('T68-4b forgetInProcess 保留 worker stop 行为（并释放 scope）', async () => {
  const root = tmpDir('roost-scope-worker-');
  const id = nextId('wk');
  fs.writeFileSync(join(root, 'index.mjs'), `
export function createActions() {
  return { ping: () => 'pong' };
}
`, 'utf8');
  const lines = [];
  const log = { warn: (m) => lines.push(String(m)), info: () => {}, debug: () => {} };
  const cfg = { scripts: { enabled: true } };
  const w = await warmInProcess({ id, root, entry: 'index.mjs', script: true, perms: [], runtime: 'worker', cfg, log });
  assert.equal(w.ok, true, w.reason);
  const scope = getScopeRegistry().get(id);
  assert.ok(scope, 'worker 也建 scope');
  forgetInProcess(id, 'uninstall');
  assert.equal(scope.state, 'disposed');
  const stopped = await waitFor(() => lines.some((l) => /stop：/.test(l)), 1500);
  assert.equal(stopped, true, `应调用 worker.stop（日志：${lines.join(' | ')}）`);
});

test('T68-8 卸载脚本：清 scope/cache 但不删 scripts-data/<id>', async () => {
  const key = `__scopeT68_8_${Date.now()}_${seq}`;
  globalThis[key] = 0;
  const home = tmpDir('roost-scope-script-');
  const id = 'demo-script';
  const root = join(home, 'scripts', id);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(join(root, 'index.mjs'), `
export function createActions({ api }) {
  return {
    start() {
      api.timer.setInterval(() => { globalThis[${JSON.stringify(key)}] += 1; }, 15, 'tick');
      return { ok: true };
    },
  };
}
`, 'utf8');
  fs.writeFileSync(join(root, '.source.json'), `${JSON.stringify({
    id, version: '1.0.0', sha256: 'a'.repeat(64), size: 1, permissions: [], url: 'https://example.com/x.mjs', installedAt: 1,
  }, null, 2)}\n`, 'utf8');
  const dataDir = join(home, 'scripts-data', id);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(join(dataDir, 'keep.txt'), 'user-data', 'utf8');
  try {
    const cfg = { scripts: { enabled: true } };
    const w = await warmInProcess({ id, root, entry: 'index.mjs', script: true, perms: [], cfg, dataDir: home });
    assert.equal(w.ok, true, w.reason);
    const run = await runInProcessAction({ id, root, entry: 'index.mjs', script: true, perms: [], cfg, dataDir: home, action: 'start' });
    assert.equal(run.handled, true, run.reason);
    const scope = getScopeRegistry().get(id);
    await sleep(50);
    assert.ok(globalThis[key] >= 1);

    const registry = createExtRegistry({ dir: home });
    const market = createExtMarket({ dir: home, registry, log: silentMarketLog });
    const out = market.remove(id);
    assert.equal(out.ok, true, out.message);
    assert.equal(out.kind, 'script');
    assert.equal(scope.state, 'disposed', '脚本卸载要释放 scope');
    assert.equal(fs.existsSync(root), false, '脚本目录已删');
    assert.equal(fs.readFileSync(join(dataDir, 'keep.txt'), 'utf8'), 'user-data', 'scripts-data 必须保留');
    const frozen = globalThis[key];
    await sleep(60);
    assert.equal(globalThis[key], frozen, '卸载后 interval 不再触发');
  } finally {
    delete globalThis[key];
  }
});

/* -------------------------------------------------------------------------- */
/* T68-9 enabled=false 退回旧行为；T68-10 权限门                               */
/* -------------------------------------------------------------------------- */

test('T68-9 resourceScope.enabled=false：不挂 timer/scope，工厂参数与旧行为逐字一致', async () => {
  const cfg = { scripts: { enabled: true }, extensions: { resourceScope: { enabled: false } } };
  const s = makeScript(`
export function createActions({ api }) {
  return { probe() { return { ok: true, keys: Object.keys(api).sort() }; } };
}
`, { perms: [], cfg });
  try {
    const r = await runInProcessAction({ ...s, action: 'probe' });
    assert.equal(r.handled, true, r.reason);
    assert.deepEqual(r.result.keys, [], 'enabled=false 时没有 api.timer（permissions 为空仍无键）');
    assert.equal(getScopeRegistry().get(s.id), null, '不建 scope');

    /** 存量扩展（无 permissions）：工厂参数回到旧 6 个，不含 scope */
    const ext = makeInprocExt(`
export function createActions(args) {
  return { keys() { return { ok: true, keys: Object.keys(args).sort() }; } };
}
`);
    const r2 = await runInProcessAction({ id: ext.id, root: ext.root, entry: ext.entry, action: 'keys', cfg });
    assert.equal(r2.handled, true, r2.reason);
    assert.deepEqual(r2.result.keys, ['config', 'env', 'id', 'log', 'secrets', 'systemTurn']);
    assert.equal(getScopeRegistry().get(ext.id), null);
  } finally {
    /* 忽略 */
  }

  /** 旧 buildScriptApi（不传 scope）输出与旧行为一致 */
  const api = buildScriptApi({ id: 'old', perms: ['fs:data', 'http'], dataDir: tmpDir() });
  assert.deepEqual(Object.keys(api).sort(), ['fs', 'http']);
  assert.equal(api.timer, undefined);

  /** enabled=false 时 http 走旧 fetch(safe, opts)，不附加作用域 signal */
  let seen = null;
  const restore = stubFetch(async (url, init) => { seen = { url, init }; return { ok: true }; });
  try {
    await api.http.fetch('https://93.184.216.34/x');
    assert.equal(seen.url, 'https://93.184.216.34/x');
    assert.equal(seen.init.signal, undefined, '旧路径不注入作用域 signal');
  } finally {
    restore();
  }
});

test('T68-10 权限门：无 http 权限 api.http===undefined；有权限走 scope.fetch 且保留 SSRF/fs 校验', async () => {
  const cfg = { scripts: { enabled: true } };
  const noHttp = makeScript(`
export function createActions({ api }) {
  return { probe() { return { ok: true, http: api.http === undefined, keys: Object.keys(api).sort() }; } };
}
`, { perms: [], cfg });
  const withHttp = makeScript(`
export function createActions({ api }) {
  return { probe() { return { ok: true, http: typeof api.http?.fetch, keys: Object.keys(api).sort() }; } };
}
`, { perms: ['http'], cfg });
  const r1 = await runInProcessAction({ ...noHttp, action: 'probe' });
  assert.equal(r1.handled, true, r1.reason);
  assert.equal(r1.result.http, true, '没声明 http 权限就没有 api.http');
  assert.deepEqual(r1.result.keys, ['timer']);
  const r2 = await runInProcessAction({ ...withHttp, action: 'probe' });
  assert.equal(r2.handled, true, r2.reason);
  assert.equal(r2.result.http, 'function');
  assert.deepEqual(r2.result.keys, ['http', 'timer']);

  /** api.fs 路径越界仍拒 */
  const apiFs = buildScriptApi({ id: 'fsgate', perms: ['fs:data'], dataDir: tmpDir() });
  assert.throws(() => apiFs.fs.read('../../config.json'), /只能读写自己的数据目录/);

  /** 声明 http：assertSafeUrl 仍先生效；通过后走 scope.fetch（带 signal） */
  const scope = getScopeRegistry().get(withHttp.id);
  assert.ok(scope);
  const api = buildScriptApi({ id: withHttp.id, perms: ['http'], scope });
  let seen = null;
  const restore = stubFetch(async (url, init) => { seen = { url, init }; return { ok: true, status: 200 }; });
  try {
    await assert.rejects(() => api.http.fetch('http://127.0.0.1/secret'), /内网|回环/);
    assert.equal(seen, null, 'SSRF 拦截时不该发请求');
    const res = await api.http.fetch('https://93.184.216.34/ok', { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(seen.url, 'https://93.184.216.34/ok');
    assert.equal(seen.init.method, 'POST');
    assert.ok(seen.init.signal instanceof AbortSignal, '走 scope.fetch 必须带合并 signal');
    await scope.dispose('unload');
    assert.equal(seen.init.signal.aborted, true);
  } finally {
    restore();
  }
});

/* -------------------------------------------------------------------------- */
/* T68-11 订阅清理回归；T68-12 审计脱敏；T68-13 teardown                       */
/* -------------------------------------------------------------------------- */

test('T68-11 订阅清理：scope.track("subscription") 调既有 unregister；宿主卸载路由仍调 cleanupExt', async () => {
  const reg = createScopeRegistry({ log: silentLog });
  const scope = reg.create('sub-ext');
  const unregistered = [];
  scope.track('subscription', 'src-1', (id) => { unregistered.push(id); }, 'sub');
  scope.track('subscription', 'src-2', (id) => { unregistered.push(id); }, 'sub');
  const r = await scope.dispose('uninstall');
  assert.equal(r.ok, true);
  assert.deepEqual(unregistered, ['src-2', 'src-1'], '订阅按登记倒序注销（沿用 cleanupExt 语义）');
  assert.equal(scope.stats().byKind.subscription, 0);

  const host = fs.readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.match(host, /if \(r\.ok\) subscriptionApi\.cleanupExt\(String\(arg\?\.id \?\? ''\)\)/, '宿主卸载路由仍调用 cleanupExt');
  assert.match(host, /forgetInProcess\(String\(arg\?\.id \?\? ''\), 'uninstall'\)/, '卸载路由接入 inprocess 清理');
  assert.match(host, /getScopeRegistry\(\)\.dispose\(String\(arg\?\.id \?\? ''\), 'uninstall'\)/, '卸载路由接入 scope dispose');
});

test('T68-12 审计只含 ext/gen/closed/errors/reason，不含 URL/路径/参数', async () => {
  const entries = [];
  const reg = createScopeRegistry({ log: silentLog, audit: (e) => entries.push(e) });
  const scope = reg.create('audit-ext');
  scope.track('other', 'h', () => { throw new Error('boom https://evil.example/secret/path?token=abc'); }, 'lbl');
  const r = await reg.dispose('audit-ext', 'uninstall');
  assert.equal(r.ok, false);
  assert.equal(r.errors.length, 1);
  assert.equal(entries.length, 1);
  const e = entries[0];
  assert.equal(e.op, 'ext.scope.dispose');
  assert.equal(e.chatId, 'panel');
  assert.equal(e.peer, 'system');
  assert.deepEqual(Object.keys(e).sort(), ['chatId', 'note', 'op', 'peer']);
  assert.equal(e.note, 'ext=audit-ext gen=1 closed=1 errors=1 reason=uninstall');
  assert.equal(/https?:\/\//.test(e.note), false, 'note 不得出现 URL');
  assert.equal(/secret|\/path|token/i.test(e.note), false, 'note 不得出现路径/参数');
});

test('T68-13 teardown：disposeAll 后 snapshot 空、无残留 timer', async () => {
  const entries = [];
  const reg = createScopeRegistry({ log: silentLog, audit: (e) => entries.push(e) });
  let fired = 0;
  const s1 = reg.create('td-1');
  const s2 = reg.create('td-2');
  s1.timer('a', () => { fired += 1; }, 15);
  s2.interval('b', () => { fired += 1; }, 15);
  assert.equal(reg.snapshot().length, 2);
  const r = await reg.disposeAll('teardown');
  assert.equal(r.ok, true);
  assert.deepEqual(reg.snapshot(), [], 'teardown 后 snapshot 为空');
  assert.equal(s1.state, 'disposed');
  assert.equal(s2.state, 'disposed');
  assert.equal(entries.length, 2);
  assert.ok(entries.every((e) => /reason=teardown$/.test(e.note)));
  await sleep(60);
  assert.equal(fired, 0, 'teardown 后没有残留定时器触发');

  const host = fs.readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.match(host, /getScopeRegistry\(\)\.disposeAll\('teardown'\)/, '宿主 teardown 调 disposeAll');
  assert.match(host, /configureScopeRegistry\(/, '宿主注入 log/audit/configOf');
});

/* -------------------------------------------------------------------------- */
/* 配置解析与 scopeCfgOf 同口径                                               */
/* -------------------------------------------------------------------------- */

test('scopeCfgOf / resolveScopeConfig 与 DEFAULTS 同口径，configOf 兜底现读', () => {
  assert.deepEqual(scopeCfgOf(undefined), {
    enabled: true, killGraceMs: 2000, disposeTimeoutMs: 1500, httpDefaultTimeoutMs: 30000, keepTempOnUninstall: false,
  });
  assert.equal(scopeCfgOf({ enabled: 'false' }).enabled, false);
  assert.equal(scopeCfgOf({ disposeTimeoutMs: 1 }).disposeTimeoutMs, 10);
  assert.equal(scopeCfgOf({ httpDefaultTimeoutMs: 9999999 }).httpDefaultTimeoutMs, 600000);
  assert.equal(resolveScopeConfig({ extensions: { resourceScope: { enabled: false } } }).enabled, false);

  configureScopeRegistry({ configOf: () => ({ extensions: { resourceScope: { enabled: false, httpDefaultTimeoutMs: 1234 } } }) });
  const viaHook = resolveScopeConfig(null);
  assert.equal(viaHook.enabled, false);
  assert.equal(viaHook.httpDefaultTimeoutMs, 1234);
  assert.equal(normalizeResourceScope(DEFAULTS.extensions.resourceScope).httpDefaultTimeoutMs, 30000);
});
