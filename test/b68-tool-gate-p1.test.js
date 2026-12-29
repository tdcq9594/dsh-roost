/**
 * 068 工具门禁 P1 收口回归：
 *   1. PTC 根（清单仅 run_code）member / owner 均致命失败 E_PTC_UNSUPPORTED，skipReason 非空；
 *      混合 pool 仍过滤 run_code 且执行守卫拒执行；
 *   2. owner + fatal（guard 缺失 / restrict 抛错 / 清单读不到 / E_PTC）一律中止；
 *      owner + tolerated / 非 fatal 软失败仍继续；
 *   3. 能力策略异常回退旧路仍保留 forceDeny（通配按实际工具名展开），输出通道保护口径不变。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as permissions from '../src/permissions.js';
import * as hostMod from '../src/host.js';
import { defaultStore, resolvePolicy } from '../src/capabilities.js';
import { SUBSCRIPTION_TOOLS } from '../src/subscription-tools.js';
import { toolScope } from './d2-tool-scope.js';

const HOST_JS = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');

function sliceBetween(src, a, b, label) {
  const i = src.indexOf(a);
  assert.ok(i >= 0, `找不到切片起点（${label}）：${a}`);
  const j = src.indexOf(b, i + a.length);
  assert.ok(j > i, `找不到切片终点（${label}）：${b}`);
  return src.slice(i, j);
}

function loadRealRestrictFns({
  capEnabled = false,
  store = null,
  overrides = {},
  log = { warn() {}, info() {}, debug() {} },
} = {}) {
  const capFn = sliceBetween(HOST_JS, 'function planByCapabilities(', 'function restrictTurnTools(', 'planByCapabilities');
  const restrictFn = sliceBetween(HOST_JS, 'function restrictTurnTools(', 'async function tightenForSteer', 'restrictTurnTools');
  const sandbox = {
    capStore: { enabled: () => capEnabled, get: () => store ?? defaultStore(), observe() {} },
    bindToolScope: permissions.bindToolScope,
    listToolNames: permissions.listToolNames,
    planPersonaTools: permissions.planPersonaTools,
    planGuestTools: permissions.planGuestTools,
    planNoToolsDeny: permissions.planNoToolsDeny,
    planDenyAllTools: permissions.planDenyAllTools,
    planDenyTools: permissions.planDenyTools,
    guestKeepTools: (c, b) => permissions.guestKeepTools(c, b),
    memberLookAllowed: (c, b) => permissions.memberLookAllowed(c, b),
    protectOutputTools: permissions.protectOutputTools,
    matchPattern: permissions.matchPattern,
    resolvePolicy,
    planForcedMainDeny: (pool) => (Array.isArray(pool) ? pool : []).filter((n) => ['bash', 'pwsh', 'mcp__x'].includes(n)),
    RAW_SUBAGENT_DENY: ['subagent', 'subagent_fork'],
    BG_TOOLS: ['bg_list', 'bg_cancel'],
    SUBSCRIPTION_TOOLS,
    TASK_TOOL_NAME: 'roost_task',
    forcedDenyTools: () => [],
    loaderPreknown: () => [],
    qqToolRegistry: { setDenied() {}, wrapRestore: (_, off) => off },
    extRejections: null,
    cfg: { permissions: {}, background: {} },
    log,
    ...overrides,
  };
  const make = new Function('sandbox', `with (sandbox) { ${capFn}\n${restrictFn}\n return { planByCapabilities, restrictTurnTools }; }`);
  return { ...make(sandbox), log };
}

function fakeAgentForTools({ schemasImpl = null, getAllImpl = null, restrictImpl = null } = {}) {
  const tools = {};
  if (schemasImpl) tools.schemas = schemasImpl;
  if (getAllImpl) tools.getAll = getAllImpl;
  tools.restrict = restrictImpl || (() => () => {});
  return { ctx: { tools } };
}

/* ================= 1. PTC 根 ================= */

test('068-1 PTC 根（仅 run_code）：member 与 owner 均 fatal E_PTC_UNSUPPORTED，skipReason 非空', () => {
  const ptcAgent = () => ({
    ctx: {
      tools: {
        getAll: () => [{ name: 'run_code' }],
        restrict: () => { throw new Error('PTC 根不应调用 restrict'); },
      },
    },
  });
  const warns = [];
  const log = { warn: (m) => warns.push(String(m)), info() {}, debug() {} };
  const { restrictTurnTools } = loadRealRestrictFns({ capEnabled: false, log });
  for (const bucket of ['member', 'owner']) {
    for (const capEnabled of [false, true]) {
      const { restrictTurnTools: rt } = loadRealRestrictFns({ capEnabled, log });
      const cut = rt(ptcAgent(), { mode: 'all', bucket, chatId: 'c', personaTools: null });
      assert.equal(cut.ok, false, `${bucket}/cap=${capEnabled}`);
      assert.equal(cut.fatal, true, `${bucket}/cap=${capEnabled}`);
      assert.equal(cut.code, 'E_PTC_UNSUPPORTED', `${bucket}/cap=${capEnabled}`);
      assert.match(String(cut.reason), /PTC 预设无法校验工具权限/);
      assert.equal(cut.off, undefined, 'PTC 根失败不留下待释放句柄');
      assert.notEqual(
        hostMod.restrictTurnSkipReason(cut, { strict: true, bucket: 'owner' }),
        '',
        `${bucket}/cap=${capEnabled} 含 owner 也必须中止`,
      );
    }
  }
  assert.ok(warns.filter((w) => w.includes('PTC 预设')).length >= 1, '记录一次提示日志');
  // 仅 run_code 的 owner 默认轮同样中止（不被 owner 放宽分支吞掉）
  const ownerCut = restrictTurnTools(ptcAgent(), { mode: 'all', bucket: 'owner', chatId: 'c', personaTools: null });
  assert.equal(ownerCut.code, 'E_PTC_UNSUPPORTED');
  assert.notEqual(hostMod.restrictTurnSkipReason(ownerCut, { strict: false, bucket: 'owner' }), '');
});

test('068-1 混合 pool 仍过滤 run_code 且执行守卫拒绝 run_code 执行', () => {
  const agent = { session: { id: 'ptc-mixed' } };
  const scope = toolScope(['run_code', 'bash', 'qq_send', 'qq_close', 'memory_search'], { current: () => agent });
  agent.ctx = { tools: scope.tools, on: scope.on };
  const { restrictTurnTools } = loadRealRestrictFns({ capEnabled: false });
  const cut = restrictTurnTools(agent, { mode: 'chat', bucket: 'member', chatId: 'g', personaTools: null });
  try {
    assert.ok(cut.ok, cut.reason);
    assert.ok(cut.names.includes('bash'), '普通工具照常 deny');
    assert.ok(!cut.names.includes('run_code'), 'deny 不得包含保留入口 run_code');
    const runCode = scope.tools.get('run_code', agent);
    assert.ok(runCode, 'run_code 仍在池中');
    const denyRun = scope.tools.checkGuards({ agent, name: 'run_code', definition: runCode });
    assert.match(String(denyRun?.reason ?? denyRun), /本轮未授权工具：run_code/, '执行守卫必须拒绝 run_code');
    const denyBash = scope.tools.checkGuards({ agent, name: 'bash', definition: { name: 'bash' } });
    assert.match(String(denyBash?.reason ?? denyBash), /本轮未授权工具：bash/);
    assert.equal(scope.tools.checkGuards({ agent, name: 'qq_send', definition: scope.tools.get('qq_send', agent) }), undefined, '输出通道保留');
  } finally {
    try { cut.off?.(); } catch {}
    scope.disposeTools();
  }
});

/* ================= 2. owner fatal 中止 / 非 fatal 继续 ================= */

test('068-2 owner + fatal（guard 缺失 / restrict 抛错 / 清单读不到 / E_PTC）skipReason 非空；tolerated 与非 fatal 软失败仍空', () => {
  const skip = hostMod.restrictTurnSkipReason;
  const { restrictTurnTools } = loadRealRestrictFns({ capEnabled: false });

  // guard 缺失：scopedView requireToolApi 失败 → fatal
  const scopeAgent = { session: { id: 'no-guard' } };
  const scope = toolScope(['bash', 'qq_send'], { current: () => scopeAgent });
  scopeAgent.ctx = { tools: { ...scope.tools, guard: undefined }, on: scope.on };
  const guardCut = restrictTurnTools(scopeAgent, { mode: 'all', bucket: 'owner', chatId: 'c', personaTools: null });
  assert.equal(guardCut.ok, false);
  assert.equal(guardCut.fatal, true);
  assert.notEqual(skip(guardCut, { strict: true, bucket: 'owner' }), '', 'owner + guard 缺失必须中止');
  scope.disposeTools();

  // restrict 抛错
  const throwCut = restrictTurnTools(
    fakeAgentForTools({ schemasImpl: () => [{ name: 'bash' }], restrictImpl: () => { throw new Error('restrict boom'); } }),
    { mode: 'all', bucket: 'owner', chatId: 'c', personaTools: null, denyExtra: ['bash'] },
  );
  assert.equal(throwCut.fatal, true);
  assert.notEqual(skip(throwCut, { strict: true, bucket: 'owner' }), '', 'owner + restrict 抛错必须中止');

  // 清单读不到
  const readCut = restrictTurnTools(
    fakeAgentForTools({ schemasImpl: () => { throw new Error('kernel boom'); } }),
    { mode: 'all', bucket: 'owner', chatId: 'c', personaTools: null },
  );
  assert.equal(readCut.fatal, true);
  assert.notEqual(skip(readCut, { strict: true, bucket: 'owner' }), '', 'owner + 清单读不到必须中止');

  // E_PTC_UNSUPPORTED
  const ptcCut = restrictTurnTools(
    fakeAgentForTools({ getAllImpl: () => [{ name: 'run_code' }] }),
    { mode: 'all', bucket: 'owner', chatId: 'c', personaTools: null },
  );
  assert.equal(ptcCut.code, 'E_PTC_UNSUPPORTED');
  assert.notEqual(skip(ptcCut, { strict: true, bucket: 'owner' }), '', 'owner + PTC 根必须中止');

  // owner 仅放宽非 fatal：tolerated / 非 fatal 软失败继续
  assert.equal(skip({ ok: false, tolerated: true, reason: '外来自有层工具' }, { strict: true, bucket: 'owner' }), '');
  assert.equal(skip({ ok: false, nothing: false, fatal: false, reason: '软失败' }, { strict: true, bucket: 'owner' }), '');
  assert.equal(skip({ ok: false, nothing: true, reason: 'nothing' }, { strict: true, bucket: 'owner' }), '');
  // 非 owner 同条件按 strict 仍跳过
  assert.notEqual(skip({ ok: false, nothing: false, fatal: false, reason: '软失败' }, { strict: true, bucket: 'member' }), '');
});

/* ================= 3. 回退旧路保留 forceDeny ================= */

test('068-3 能力策略异常/关闭回退旧路：forceDeny 通配按实际工具展开进 deny，输出通道保护不变', () => {
  const pool = [
    { name: 'bash' },
    { name: 'mcp__demo__read' },
    { name: 'mcp__demo__write' },
    { name: 'qq_send' },
    { name: 'qq_close' },
    { name: 'memory_search' },
    { name: 'roost_task' },
  ];
  const cases = [
    ['能力策略关闭直接旧路', { capEnabled: false }],
    ['resolvePolicy 抛错回退', { capEnabled: true, overrides: { resolvePolicy: () => { throw new Error('policy boom'); } } }],
    ['resolvePolicy 返回 ok:false 回退', { capEnabled: true, overrides: { resolvePolicy: () => ({ ok: false, reason: '策略算不出来' }) } }],
  ];
  for (const [label, opts] of cases) {
    const store = defaultStore();
    store.forceDeny = ['mcp__demo__*'];
    let applied = null;
    const agent = fakeAgentForTools({
      schemasImpl: () => pool,
      restrictImpl: ({ deny }) => { applied = deny; return () => {}; },
    });
    const { restrictTurnTools } = loadRealRestrictFns({ ...opts, store });
    const cut = restrictTurnTools(agent, { mode: 'chat', bucket: 'member', chatId: 'g', personaTools: null });
    assert.ok(cut.ok, `${label} 应成功：${JSON.stringify(cut)}`);
    assert.ok(Array.isArray(applied), `${label} 必须调用 restrict`);
    assert.ok(applied.includes('mcp__demo__read'), `${label} forceDeny 通配应展开收走 mcp__demo__read`);
    assert.ok(applied.includes('mcp__demo__write'), `${label} forceDeny 通配应展开收走 mcp__demo__write`);
    assert.ok(applied.includes('bash'), `${label} 旧档位白名单仍生效`);
    assert.ok(!applied.includes('qq_send') && !applied.includes('qq_close'), `${label} 输出通道仍受保护`);
  }
});

test('068-3 forceDeny 显式点名输出通道时与 protectOutputTools 口径一致', () => {
  const store = defaultStore();
  store.forceDeny = ['qq_send'];
  let applied = null;
  const agent = fakeAgentForTools({
    schemasImpl: () => [{ name: 'bash' }, { name: 'qq_send' }, { name: 'qq_close' }],
    restrictImpl: ({ deny }) => { applied = deny; return () => {}; },
  });
  const { restrictTurnTools } = loadRealRestrictFns({ capEnabled: false, store });
  const cut = restrictTurnTools(agent, { mode: 'chat', bucket: 'member', chatId: 'g', personaTools: null });
  assert.ok(cut.ok, cut.reason);
  assert.ok(applied.includes('qq_send'), '显式 forceDeny 点名的输出工具允许被收走');
  assert.ok(!applied.includes('qq_close'), '未点名的输出工具仍保留');
});
