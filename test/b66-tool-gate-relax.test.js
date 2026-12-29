/**
 * 066 工具权限门禁修复回归：
 *   1. CUA 同 key 自有作用域注册 cua_run_code：member 收紧不 fatal，guard 拒执行，宿主/继承仍 deny；
 *   2. 宿主自有工具掩码失效（伪造同名源仍可见）仍 fatal；
 *   3. 主人档清单读不到 / API 缺失：068 起致命失败同样中止；非致命软失败仍 warn 继续；
 *   4. 能力策略抛错 / resolvePolicy 失败 → 回退旧档位规则继续；
 *   5. pool 含 run_code 不点名保留入口；仅 run_code 识别为 PTC 根，068 起致命失败 E_PTC_UNSUPPORTED；
 *   6. 同会话同原因提示只发一次。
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

function planner(store, preknown = [], log = { info() {}, warn() {}, debug() {} }) {
  const code = sliceBetween(HOST_JS, 'function planByCapabilities(', 'async function tightenForSteer', 'planner');
  return Function('env', 'with (env) {' + code + '\nreturn restrictTurnTools; }')({
    ...permissions, resolvePolicy, cfg: {}, log,
    capStore: { enabled: () => !!store, get: () => store, observe() {} },
    forcedDenyTools: () => [], loaderPreknown: () => preknown,
    RAW_SUBAGENT_DENY: ['subagent'], BG_TOOLS: ['bg_list'], SUBSCRIPTION_TOOLS: [],
    TASK_TOOL_NAME: 'roost_task', extRejections: null,
    qqToolRegistry: { setDenied() {}, wrapRestore: (_, off) => off },
  });
}

function loadRealRestrictFns({ capEnabled = false, extraPreknown = [], overrides = {}, log = { warn() {}, info() {}, debug() {} } } = {}) {
  const capFn = sliceBetween(HOST_JS, 'function planByCapabilities(', 'function restrictTurnTools(', 'planByCapabilities');
  const restrictFn = sliceBetween(HOST_JS, 'function restrictTurnTools(', 'async function tightenForSteer', 'restrictTurnTools');
  const sandbox = {
    capStore: { enabled: () => capEnabled, get: () => defaultStore(), observe() {} },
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
    loaderPreknown: () => extraPreknown,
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

/* ================= 1. CUA 同 key 自有作用域 ================= */

test('CUA 同 key 自有作用域注册 cua_run_code：member 收紧不 fatal，guard 拒执行，宿主/继承仍 deny', () => {
  const agent = { session: { id: 'cua-agent' } };
  const scope = toolScope(['read', 'bash', 'qq_send', 'qq_close', 'memory_search'], { current: () => agent });
  agent.ctx = { tools: scope.tools, on: scope.on };
  const view = permissions.toolRegistrationAgent(agent);
  const defs = {};
  for (const name of ['qq_send', 'qq_close', 'memory_search', 'qq_mute']) {
    defs[name] = { name };
    view.ctx.tools.register(defs[name]);
  }
  const bashDef = agent.ctx.tools.get('bash', agent);
  const cua = { name: 'cua_run_code' };
  // 模拟 DSH CUA createScope(agent.ctx, agent)：同 key 自有层，restrict 只裁继承层不裁它
  const offCua = agent.ctx.tools.include({
    getAll: (s) => (s === agent ? [cua] : []),
    get: (n, s) => (n === 'cua_run_code' && s === agent ? cua : undefined),
  });
  const store = defaultStore();
  store.defaults.member.allow = ['*'];
  store.chats.group = { chatOnly: true };
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warns.push(args.join(' ')); };
  try {
    const cut = planner(store)(agent, { bucket: 'member', mode: 'all', chatId: 'group' });
    assert.ok(cut.ok, cut.reason);
    assert.equal(cut.tolerated, true, '外来自有层工具验证失败应标记 tolerated');
    const declared = agent.ctx.tools.getAll(agent).map((t) => t.name);
    assert.ok(declared.includes('cua_run_code'), '自有层工具仍可见（restrict 不裁）');
    assert.ok(!declared.includes('bash'), '继承工具仍被 deny');
    assert.ok(!declared.includes('qq_mute'), '宿主自有工具仍被 deny');
    assert.ok(declared.includes('qq_send'), '白名单输出通道保留');
    assert.ok(declared.includes('qq_close'), '白名单输出通道保留');
    const cuaWarn = warns.find((w) => w.includes('cua_run_code'));
    assert.ok(cuaWarn, '容忍日志含工具名');
    assert.ok(cuaWarn.includes('执行由 guard 拦截'), '容忍日志含 guard 拦截说明');
    const denyCua = agent.ctx.tools.checkGuards({ agent, name: 'cua_run_code', definition: cua });
    assert.match(String(denyCua?.reason ?? denyCua), /未授权工具：cua_run_code/, 'guard 必须拒绝 cua_run_code 执行');
    const denyBash = agent.ctx.tools.checkGuards({ agent, name: 'bash', definition: bashDef });
    assert.match(String(denyBash?.reason ?? denyBash), /未授权工具：bash/);
    assert.equal(agent.ctx.tools.checkGuards({ agent, name: 'qq_send', definition: defs.qq_send }), undefined, '获准工具不受影响');
    // 再次收紧同 agent 不再重复刷同 name 日志
    const cut2 = planner(store)(agent, { bucket: 'member', mode: 'all', chatId: 'group' });
    assert.ok(cut2.ok, cut2.reason);
    assert.equal(warns.filter((w) => w.includes('cua_run_code')).length, 1, '同 name warnOnce 只记一次');
    cut2.off();
    cut.off();
    offCua();
    assert.ok(agent.ctx.tools.getAll(agent).map((t) => t.name).includes('bash'), '释放后继承工具恢复');
  } finally {
    console.warn = origWarn;
    scope.disposeTools();
  }
});

/* ================= 2. 宿主自有工具掩码失效仍 fatal ================= */

test('宿主自有工具掩码失效（伪造同名源仍可见）仍 fatal 且释放本次限制', () => {
  const agent = { session: { id: 'forge' } };
  const scope = toolScope(['bash', 'qq_send'], { current: () => agent });
  agent.ctx = { tools: scope.tools, on: scope.on };
  const forged = { name: 'owned_x' };
  // 伪造来源：只在 agent 作用域返回同名定义，绕过 toolSource 的隐藏
  const offForge = agent.ctx.tools.include({
    getAll: (s) => (s === agent ? [forged] : []),
    get: (n, s) => (n === 'owned_x' && s === agent ? forged : undefined),
  });
  const view = permissions.toolRegistrationAgent(agent);
  view.ctx.tools.register({ name: 'owned_x' });
  const store = defaultStore();
  store.defaults.member.allow = ['*'];
  store.chats.group = { chatOnly: true };
  const cut = planner(store)(agent, { bucket: 'member', mode: 'all', chatId: 'group' });
  assert.equal(cut.ok, false);
  assert.equal(cut.fatal, true);
  assert.match(String(cut.reason), /owned_x/);
  assert.equal(cut.off, undefined, '失败时不应留下待释放句柄');
  offForge();
  scope.disposeTools();
});

/* ================= 3. 主人档 / 非主人档清单失败分档 ================= */

test('主人档清单读不到 / API 缺失致命失败同样中止；非主人档同条件仍 fatal 跳过', () => {
  const failures = [
    ['schemas 抛错', () => fakeAgentForTools({ schemasImpl: () => { throw new Error('kernel boom'); } })],
    ['空清单', () => fakeAgentForTools({ schemasImpl: () => [] })],
    ['无读取 API', () => fakeAgentForTools({})],
  ];
  for (const capEnabled of [false, true]) {
    const { restrictTurnTools } = loadRealRestrictFns({ capEnabled });
    for (const [label, make] of failures) {
      const cut = restrictTurnTools(make(), { mode: 'all', bucket: 'owner', chatId: 'c', personaTools: null });
      assert.equal(cut.ok, false, `${capEnabled}/${label}`);
      assert.equal(cut.fatal, true, `${capEnabled}/${label} 仍带 fatal 供日志`);
      assert.notEqual(hostMod.restrictTurnSkipReason(cut, { strict: true, bucket: 'owner' }), '', `主人档 ${label} 致命失败同样中止`);
      assert.notEqual(hostMod.restrictTurnSkipReason(cut, { strict: true, bucket: 'member' }), '', `非主人档 ${label} 必须跳过`);
    }
  }
  // 主人档 fatal（含 verify 失败）同样中止；非 fatal 软失败仍 warn 继续
  assert.notEqual(hostMod.restrictTurnSkipReason({ ok: false, fatal: true, reason: '工具限制未生效或定义已更换：x' }, { strict: true, bucket: 'owner' }), '');
  assert.equal(hostMod.restrictTurnSkipReason({ ok: false, nothing: false, fatal: false, reason: '软失败' }, { strict: true, bucket: 'owner' }), '', '主人档非 fatal 软失败继续');
  // 非主人档 tolerated 放宽
  assert.equal(hostMod.restrictTurnSkipReason({ ok: false, tolerated: true, reason: '外来自有层工具' }, { strict: true, bucket: 'member' }), '');
  // 非主人档非 fatal 软失败仍按 strict 跳过
  assert.notEqual(hostMod.restrictTurnSkipReason({ ok: false, nothing: false, fatal: false, reason: '软失败' }, { strict: true, bucket: 'member' }), '');
});

/* ================= 4. 能力策略异常回退旧档位规则 ================= */

test('能力策略抛错 / resolvePolicy 失败回退旧档位规则继续，不再直接 fatal', () => {
  const cases = [
    ['resolvePolicy 抛错', { resolvePolicy: () => { throw new Error('policy boom'); } }],
    ['capStore.enabled 抛错', { capStore: { enabled: () => { throw new Error('cap boom'); }, get: () => defaultStore(), observe() {} } }],
    ['resolvePolicy 返回 ok:false', { resolvePolicy: () => ({ ok: false, reason: '策略算不出来' }) }],
  ];
  for (const [label, overrides] of cases) {
    const warns = [];
    const { restrictTurnTools } = loadRealRestrictFns({
      capEnabled: true, overrides,
      log: { warn: (m) => warns.push(String(m)), info() {}, debug() {} },
    });
    let applied = null;
    const agent = fakeAgentForTools({
      schemasImpl: () => [{ name: 'bash' }, { name: 'qq_send' }, { name: 'qq_close' }, { name: 'memory_search' }, { name: 'roost_task' }],
      restrictImpl: ({ deny }) => { applied = deny; return () => {}; },
    });
    const cut = restrictTurnTools(agent, { mode: 'chat', bucket: 'member', chatId: 'g', personaTools: null });
    assert.ok(cut.ok, `${label} 应回退旧路成功：${JSON.stringify(cut)}`);
    assert.ok(Array.isArray(applied) && applied.includes('bash'), `${label} 旧档位白名单应生效`);
    assert.ok(!applied.includes('qq_send') && !applied.includes('qq_close'), `${label} 输出通道保留`);
    assert.ok(warns.some((w) => w.includes('回退旧档位规则')), `${label} 应记录回退 warn`);
  }
});

/* ================= 5. run_code / PTC ================= */

test('pool 含 run_code 不点名保留入口；仅 run_code 识别为 PTC 根并 fatal E_PTC_UNSUPPORTED', () => {
  const calls = [];
  const agent = fakeAgentForTools({
    schemasImpl: () => [
      { name: 'run_code' }, { name: 'bash' }, { name: 'qq_send' }, { name: 'qq_close' }, { name: 'memory_search' },
    ],
    restrictImpl: ({ deny }) => {
      calls.push(deny);
      if (deny.includes('run_code')) throw new Error('cannot name reserved PTC program entry');
      return () => {};
    },
  });
  const { restrictTurnTools } = loadRealRestrictFns({ capEnabled: false });
  const cut = restrictTurnTools(agent, { mode: 'chat', bucket: 'member', chatId: 'g', personaTools: null });
  assert.equal(cut.ok, true, cut.reason);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('bash'), '普通工具照常 deny');
  assert.ok(!calls[0].includes('run_code'), 'deny 不得包含保留入口 run_code');

  const warns = [];
  const log = { warn: (m) => warns.push(String(m)), info() {}, debug() {} };
  const ptcAgent = {
    ctx: {
      tools: {
        getAll: () => [{ name: 'run_code' }],
        restrict: () => { throw new Error('PTC 根不应调用 restrict'); },
      },
    },
  };
  const { restrictTurnTools: rt } = loadRealRestrictFns({ capEnabled: false, log });
  const p1 = rt(ptcAgent, { mode: 'all', bucket: 'owner', chatId: 'c', personaTools: null });
  assert.equal(p1.ok, false);
  assert.equal(p1.fatal, true);
  assert.equal(p1.code, 'E_PTC_UNSUPPORTED');
  assert.match(String(p1.reason), /PTC 预设无法校验工具权限/);
  assert.equal(p1.off, undefined, 'PTC 根失败不应留下待释放句柄');
  const p2 = rt(ptcAgent, { mode: 'all', bucket: 'owner', chatId: 'c', personaTools: null });
  assert.equal(p2.code, 'E_PTC_UNSUPPORTED');
  assert.equal(warns.filter((w) => w.includes('PTC 预设')).length, 1, 'PTC 提示只 warn 一次');
  // noTools 内部轮遇 PTC 根仍 fail-closed（读不到可管理清单）
  const p3 = rt(ptcAgent, { mode: 'all', bucket: 'owner', chatId: 'c', noTools: true });
  assert.equal(p3.ok, false);
  assert.equal(p3.fatal, true);
});

test('listToolNames 过滤 run_code；protectOutputTools 不保留它', () => {
  const r = permissions.listToolNames({ schemas: () => [{ name: 'run_code' }, { name: 'bash' }] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.names, ['bash']);
  assert.deepEqual(permissions.protectOutputTools(['run_code', 'bash']), ['bash']);
  const only = permissions.listToolNames({ schemas: () => [{ name: 'run_code' }] });
  assert.equal(only.ok, false);
  assert.equal(only.code, permissions.TOOL_LIST_UNREADABLE);
});

/* ================= 6. 同会话同原因提示只发一次 ================= */

async function runAbortSlice({ log, chatId = 'room-1', reason = '清单读不到', payloadId = 'm1' }) {
  const slice = sliceBetween(HOST_JS, 'let restrictAbort =', 'awake.noteUser(', 'handleTurn restrict');
  const posts = [];
  const sandbox = {
    delegationTurn: { forced: false, keepReadOnly: false },
    capStore: { enabled: () => false },
    mode: 'chat',
    bucket: 'member',
    personaTools: null,
    subExtraAllow: [],
    chat: { chatId },
    agent: { session: { id: 's1' } },
    restore: null,
    restrictTurnTools: () => ({ ok: false, fatal: true, reason }),
    runRestrictTurnTools: hostMod.runRestrictTurnTools,
    restrictTurnSkipReason: hostMod.restrictTurnSkipReason,
    disposeRestrictTurnTools: hostMod.disposeRestrictTurnTools,
    restrictAbortCategory: permissions.restrictAbortCategory,
    postReply: async (payload, text, done, extra) => { posts.push({ text, done, extra }); return { ok: true }; },
    notePathError: () => {},
    payload: { id: payloadId },
    log,
  };
  const fn = new Function('sandbox', `with (sandbox) { return (async () => {\n${slice}\nreturn { proceed: true };\n})(); }`);
  await fn(sandbox);
  return posts;
}

test('同会话同原因提示只回一次，后续静默只记日志；不同原因/不同会话仍回', async () => {
  const warns = [];
  const infos = [];
  const log = { warn: (m) => warns.push(String(m)), info: (m) => infos.push(String(m)), debug() {} };
  const p1 = await runAbortSlice({ log, chatId: 'room-1', reason: '清单读不到' });
  assert.equal(p1.length, 1);
  assert.ok(p1[0].text.includes('工具权限检查暂时没通过'));
  assert.ok(p1[0].text.includes('工具校验暂不可用'));
  assert.equal(p1[0].text.includes('清单读不到'), false, '群回复只展示错误类别，不含内部原因');
  assert.ok(warns.some((m) => m.includes('清单读不到')), '日志保留完整原因');
  assert.ok(p1[0].text.length < 80, '提示简短可读');
  const p2 = await runAbortSlice({ log, chatId: 'room-1', reason: '清单读不到' });
  assert.equal(p2.length, 0, '同会话同原因第二次不再 postReply');
  assert.ok(infos.some((m) => m.includes('本次静默')));
  const p3 = await runAbortSlice({ log, chatId: 'room-1', reason: '另一个原因' });
  assert.equal(p3.length, 1, '不同原因仍回');
  const p4 = await runAbortSlice({ log, chatId: 'room-2', reason: '清单读不到' });
  assert.equal(p4.length, 1, '不同会话仍回');
  const longReason = '很长的原因'.repeat(30);
  const p5 = await runAbortSlice({ log, chatId: 'room-3', reason: longReason });
  assert.equal(p5.length, 1);
  assert.ok(p5[0].text.length < 80, `reason 截断后提示仍简短：${p5[0].text.length}`);
});
