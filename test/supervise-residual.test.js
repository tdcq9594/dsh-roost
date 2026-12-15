/**
 * 068 · U05 · 054 脚本监督残余清理
 *
 * 覆盖 054 verdict §5 的静态残余：
 *   T1 maxQueue 口径切片（pendingActions only；心跳 busy 仍三合一）
 *   T2 maxQueue 放：inflightCtx 不计入队列槽位
 *   T3 maxQueue 放：pendingRpc 不计入队列槽位
 *   T4 maxQueue 拒：pendingActions 达到上限仍拒绝
 *   T5 kill 后 host 不可复用：start() 明确拒绝，不静默起新 worker
 *   T6 disabledAt 暴露：/status.scriptHealth 带出且旧字段兼容
 *   T7 ids() 清理：scanScripts 卸载分支调 scriptSupervisor.reset(id)
 *   T8 reset 清 disableNotified：卸载重装后可再次触发停用
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  runInProcessAction, warmInProcess, forgetInProcess,
  prefetchInProcessContext,
} from '../src/ext-inprocess.js';
import { createWorkerHost } from '../src/ext-worker-host.js';
import { createScriptSupervisor } from '../src/ext-script-supervise.js';

let seq = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeScript(source, { perms = [], dataDir = '' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sr-'));
  writeFileSync(join(root, 'index.mjs'), source, 'utf8');
  return { id: `sr${++seq}`, root, entry: 'index.mjs', perms, dataDir, script: true };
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

/** 剥掉块注释与行注释（保留换行），跳过字符串与转义——防「写进注释也算」 */
function stripComments(src) {
  let out = '';
  let i = 0;
  let state = 'code';
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; out += '  '; i += 2; continue; }
      if (ch === '/' && next === '*') { state = 'block'; out += '  '; i += 2; continue; }
      if (ch === "'") { state = 'single'; out += ch; i++; continue; }
      if (ch === '"') { state = 'double'; out += ch; i++; continue; }
      if (ch === '`') { state = 'template'; out += ch; i++; continue; }
      out += ch; i++; continue;
    }
    if (state === 'line') {
      out += ch === '\n' ? '\n' : ' ';
      if (ch === '\n') state = 'code';
      i++; continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; out += '  '; i += 2; continue; }
      out += ch === '\n' ? '\n' : ' ';
      i++; continue;
    }
    if (ch === '\\') { out += ch + (next ?? ''); i += 2; continue; }
    if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) state = 'code';
    out += ch; i++;
  }
  return out;
}

/** 从 `function name(` 到下一个顶层（2 空格缩进）`function ` 或 `/**` 之前 */
function sliceTopFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `找不到 function ${name}(`);
  const lineEnd = src.indexOf('\n', start);
  assert.ok(lineEnd > start, `找不到 function ${name} 的首行结尾`);
  const rest = src.slice(lineEnd + 1);
  const m = /\n  (?:function |\/\*\*)/.exec(rest);
  const end = m ? lineEnd + 1 + m.index : src.length;
  return src.slice(start, end);
}

test('T1 maxQueue 口径切片：pendingCount 只算 pendingActions；心跳 busy 仍三合一；调用点仍用 pendingCount', () => {
  const host = stripComments(readFileSync(new URL('../ts-src/ext-worker-host.ts', import.meta.url), 'utf8'));
  const inproc = stripComments(readFileSync(new URL('../ts-src/ext-inprocess.ts', import.meta.url), 'utf8'));

  const pc = sliceTopFn(host, 'pendingCount');
  assert.ok(pc.includes('pendingActions.size'), 'pendingCount 必须仍以 pendingActions.size 为唯一口径');
  assert.equal(pc.includes('pendingRpc'), false, 'pendingCount 不许把 pendingRpc 计入队列（RPC 是动作副作用，不是队列槽位）');
  assert.equal(pc.includes('inflightCtx'), false, 'pendingCount 不许把 inflightCtx 计入队列（只在 drain 递减，计入会漏槽位）');

  const hb = sliceTopFn(host, 'startHeartbeat');
  assert.ok(
    hb.includes('pendingActions.size + pendingRpc.size + inflightCtx > 0'),
    '心跳 busy 判据必须保持三合一（勿因 maxQueue 口径改动而破坏 T26/T27/T29）',
  );

  assert.ok(
    inproc.includes('rec.worker.pendingCount() >= maxQueue'),
    'ext-inprocess 的 maxQueue 拒绝判据必须仍走 pendingCount()',
  );
});

test('T2 maxQueue 放（inflightCtx 不计）：maxQueue=1 时挂起的 __context 不妨碍动作', async () => {
  const ext = makeScript(`
export function createActions() {
  return {
    ping: () => 'pong',
    __context: () => new Promise(() => {}),
  };
}
`, { perms: ['context:inject', 'panel:action'] });
  const { lines, log } = logsOf();
  const cfg = { scripts: { limits: { maxQueue: 1, contextMs: 5000 } } };
  try {
    const warm = await warmInProcess({ ...ext, runtime: 'worker', log, cfg });
    assert.equal(warm.ok, true);
    assert.equal(prefetchInProcessContext(ext.id, { chatId: 'c', userText: 'u' }), true, '预取必须发出（inflightCtx=1）');
    const r = await runInProcessAction({ ...ext, action: 'ping', runtime: 'worker', log, cfg });
    assert.equal(r.handled, true, 'inflightCtx 不计入 maxQueue：maxQueue=1 仍必须放行动作');
    assert.equal(r.result, 'pong');
  } finally {
    await stopExt(ext, lines);
  }
});

test('T3 maxQueue 放（pendingRpc 不计）：maxQueue=2 时 1 动作 + 1 RPC 不妨碍第二个动作', async () => {
  const ext = makeScript(`
export function createActions({ api }) {
  return {
    slow: async () => await api.llm('x'),
    ping: () => 'pong',
  };
}
`, { perms: ['llm', 'panel:action'] });
  const { lines, log } = logsOf();
  const cfg = { scripts: { limits: { maxQueue: 2, actionMs: 5000 } } };
  let markSeen;
  const seen = new Promise((r) => { markSeen = r; });
  let resolveRpc;
  const rpcResult = new Promise((r) => { resolveRpc = r; });
  const host = { llm: () => { markSeen(); return rpcResult; } };
  try {
    const p1 = runInProcessAction({ ...ext, action: 'slow', runtime: 'worker', log, cfg, host });
    await seen;
    const r2 = await runInProcessAction({ ...ext, action: 'ping', runtime: 'worker', log, cfg });
    assert.equal(r2.handled, true, 'pendingRpc 不计入 maxQueue：pendingActions=1 < 2 必须放行');
    assert.equal(r2.result, 'pong');
    resolveRpc('rpc-ok');
    const r1 = await p1;
    assert.equal(r1.handled, true);
    assert.equal(r1.result, 'rpc-ok');
  } finally {
    try { resolveRpc('cleanup'); } catch { /* 忽略 */ }
    await stopExt(ext, lines);
  }
});

test('T4 maxQueue 拒（pendingActions 计）：maxQueue=1 时在途动作占满 → 队列已满', async () => {
  const ext = makeScript(`
export function createActions() {
  return {
    hang: () => new Promise(() => {}),
    ping: () => 'pong',
  };
}
`, { perms: ['panel:action'] });
  const { lines, log } = logsOf();
  const cfg = { scripts: { limits: { maxQueue: 1, actionMs: 400 } } };
  try {
    const warm = await warmInProcess({ ...ext, runtime: 'worker', log, cfg });
    assert.equal(warm.ok, true);
    const p1 = runInProcessAction({ ...ext, action: 'hang', runtime: 'worker', log, cfg });
    await sleep(50);
    const r2 = await runInProcessAction({ ...ext, action: 'ping', runtime: 'worker', log, cfg });
    assert.equal(r2.handled, false, 'pendingActions 达到 maxQueue 必须拒绝');
    assert.equal(r2.reason, '队列已满');
    const r1 = await p1;
    assert.equal(r1.handled, false);
    assert.equal(r1.reason, '动作超时被终止');
  } finally {
    await stopExt(ext, lines);
  }
});

test('T5 kill 后 host 不可复用：start() 明确拒绝且不静默起新 worker', async () => {
  const ext = makeScript(`
export function createActions() {
  return { hang: () => new Promise(() => {}), hello: () => 'alive' };
}
`, { perms: ['panel:action'] });
  const { lines, log } = logsOf();
  const crashes = [];
  const host = createWorkerHost({
    id: ext.id, root: ext.root, entry: ext.entry, dataDir: '', log,
    limits: { actionMs: 250 },
    onCrash: (info) => crashes.push(info),
  });
  try {
    const st1 = await host.start({ config: {}, secrets: {}, env: {}, perms: ext.perms, script: true });
    assert.equal(st1.ok, true);
    const r = await host.runAction('hang', {});
    assert.equal(r.handled, false);
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && !crashes.length) await sleep(20);
    assert.equal(crashes.length, 1, '动作超时只回调一次');
    assert.equal(host.isWarm(), false);
    assert.equal(host.pendingCount(), 0);

    const again = await host.start({ config: {}, secrets: {}, env: {}, perms: ext.perms, script: true });
    assert.equal(again.ok, false, 'kill 后 host 一次性使用：start() 必须明确拒绝');
    assert.match(String(again.reason), /已终止/, '拒绝理由必须说明 worker 已终止');
    assert.equal(host.isWarm(), false, '拒绝后不许静默留下新 worker');
    assert.equal(host.pendingCount(), 0);
    await host.stop('after-kill');
    await sleep(150);
    assert.equal(crashes.length, 1, 'stop 不得追加 crash 回调');
  } finally {
    await host.stop('cleanup').catch(() => {});
    await stopExt(ext, lines);
  }
});

test('T6 disabledAt 暴露：/status.scriptHealth 带出停用时刻且旧字段兼容', () => {
  const host = stripComments(readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8'));
  const start = host.indexOf('scriptHealth: safe(');
  assert.ok(start >= 0, '找不到 scriptHealth: safe(');
  const endMark = host.indexOf('}, null),', start);
  assert.ok(endMark > start, '找不到 scriptHealth 段终点 }, null),');
  const seg = host.slice(start, endMark + '}, null),'.length);

  assert.match(seg, /disabledAt:\s*Number\(per\[id\]\?\.disabledAt \?\? 0\)\s*\|\|\s*0/, 'scriptHealth 必须带出 disabledAt（读 per[id]?.disabledAt，缺省 0）');
  assert.ok(seg.includes('disabled: per[id]?.disabled === true'), '旧字段 disabled 必须保持');
  assert.ok(seg.includes('disabledReason'), '旧字段 reason 必须保持');
  assert.ok(seg.includes('crashStreak: st.crashStreak'), '旧字段 crashStreak 必须保持');
  assert.ok(seg.includes('hangStreak: st.hangStreak'), '旧字段 hangStreak 必须保持');
  assert.ok(seg.includes('nextWarmAt: st.nextWarmAt'), '旧字段 nextWarmAt 必须保持');
});

test('T7 ids() 清理接线：scanScripts 卸载分支调 scriptSupervisor.reset(id)', () => {
  const host = stripComments(readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8'));
  const scan = sliceTopFn(host, 'scanScripts');
  const loopAt = scan.indexOf('for (const id of before)');
  assert.ok(loopAt >= 0, 'scanScripts 必须保留卸载检测循环');
  const skipAt = scan.indexOf('if (after.has(id)) continue;', loopAt);
  assert.ok(skipAt > loopAt, '卸载检测必须先跳过仍在的脚本');
  const resetAt = scan.indexOf('scriptSupervisor.reset(id)', skipAt);
  assert.ok(resetAt > skipAt, '卸载分支必须调 scriptSupervisor.reset(id)（否则 ids() 只增不减）');
  assert.ok(scan.includes('forgetInProcess(id)'), '卸载分支仍须 forgetInProcess(id)');
  assert.ok(scan.includes('warmFailedAt.delete(id)'), '卸载分支仍须清 warmFailedAt');
  const retAt = scan.indexOf('return out.sort', resetAt);
  assert.ok(retAt > resetAt, 'reset 必须在返回清单之前执行');
});

test('T8 reset 清 disableNotified：卸载重装后可再次触发停用', () => {
  const calls = [];
  const sup = createScriptSupervisor({
    now: () => 1_000_000,
    disable: (id, reason) => calls.push([id, reason]),
  });
  sup.noteCrash('x');
  sup.noteCrash('x');
  sup.noteCrash('x');
  assert.equal(calls.length, 1, '首次连续 3 次崩溃触发停用');
  sup.reset('x');
  assert.deepEqual(sup.ids(), [], 'reset 后 id 必须消失');
  sup.noteCrash('x');
  sup.noteCrash('x');
  sup.noteCrash('x');
  assert.equal(calls.length, 2, 'reset 必须清掉停用幂等标记，重装后再 3 次崩溃仍可停用');
  assert.deepEqual(sup.ids(), ['x']);
});
