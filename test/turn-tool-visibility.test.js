import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as permissions from '../src/permissions.js';
import { defaultStore, resolvePolicy } from '../src/capabilities.js';
import { createToolLoader } from '../src/tool-loader.js';
import { toolScope } from './d2-tool-scope.js';
import { replay } from './d2-replay.mjs';
const dsh = process.env.D2_KERNEL ? await import(process.env.D2_KERNEL) : null;

function kernel() {
  return { ctx: toolScope(['read', 'bash']) };
}

const host = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');
function planner(store, preknown = []) {
  const code = host.slice(host.indexOf('function planByCapabilities('), host.indexOf('async function tightenForSteer'));
  return Function('env', 'with (env) {' + code + '\nreturn restrictTurnTools; }')({
    ...permissions, resolvePolicy, cfg: {}, log: { info() {}, warn() {} },
    capStore: { enabled: () => !!store, get: () => store, observe() {} },
    forcedDenyTools: () => [], loaderPreknown: () => preknown,
    RAW_SUBAGENT_DENY: ['subagent'], BG_TOOLS: ['bg_list'], SUBSCRIPTION_TOOLS: [],
    TASK_TOOL_NAME: 'roost_task', extRejections: null,
    qqToolRegistry: { setDenied() {}, wrapRestore: (_, off) => off },
  });
}

const own = ['qq_send', 'qq_close', 'qq_send_file', 'memory_search', 'qq_mute', 'mcp__demo__ping', 'roost_task'];
function mount(agent) {
  const view = permissions.toolRegistrationAgent?.(agent) ?? agent;
  for (const name of own) view.ctx.tools.register(dsh ? dsh.definition(name) : { name });
  return view;
}
const names = agent => agent.declarations?.() ?? agent.ctx.tools.getAll(agent).map(t => t.name);

for (const scenario of ['group-member-chatonly', 'group-member-deny', 'group-persona-empty', 'ext-member-deny', 'owner']) {
  test('模型声明与执行共用权限 · ' + scenario, async () => {
    const agent = dsh ? await dsh.nativeAgent() : kernel();
    mount(agent);
    const store = defaultStore();
    const pool = names(agent);
    store.defaults.member.allow = ['*'];
    const turn = { bucket: 'member', chatId: 'group', mode: 'all' };
    if (scenario === 'group-member-chatonly') store.chats.group = { chatOnly: true };
    if (scenario === 'group-member-deny') store.chats.group = { deny: ['qq_mute', 'bash'] };
    if (scenario === 'group-persona-empty') turn.personaTools = [];
    if (scenario === 'ext-member-deny') {
      store.groups.ext_demo = { match: ['mcp__demo__*'] };
      store.defaults.member = { allow: ['group:ext_demo'], deny: ['mcp__demo__*'] };
    }
    if (scenario === 'owner') {
      turn.bucket = 'owner';
      store.chats.group = { chatOnly: true };
    }
    const expected = resolvePolicy({ ...turn, pool, store });
    assert.ok(expected.ok);
    const cut = planner(store)(agent, turn);
    assert.ok(cut.ok || cut.nothing, cut.reason);
    const declared = names(agent);
    const leaked = expected.deny.filter(n => declared.includes(n));
    assert.deepEqual(leaked, []);
    assert.ok(declared.includes('qq_send'));
    if (scenario === 'owner') assert.ok(declared.includes('qq_mute') && declared.includes('bash'));
    else assert.ok(expected.deny.length > 0);
    for (const n of pool) assert.equal(!!agent.ctx.tools.get(n, agent), expected.allow.includes(n), n);
    cut.off?.();
    assert.deepEqual(names(agent), pool);
  });
}

test('内部轮、叠加收紧与另一会话互不干扰', async () => {
  const a = dsh ? await dsh.nativeAgent() : kernel();
  const b = dsh ? await dsh.nativeAgent() : kernel();
  mount(a); mount(b);
  const restrict = planner(null);
  const outer = restrict(a, { noTools: true });
  assert.deepEqual(names(a), ['qq_send', 'qq_close', 'qq_send_file']);
  const inner = restrict(a, { denyAll: true });
  assert.deepEqual(names(a), []);
  assert.ok(names(b).includes('qq_mute'));
  inner.off();
  assert.deepEqual(names(a), ['qq_send', 'qq_close', 'qq_send_file']);
  outer.off();
  const review = restrict(a, { reviewOnly: true });
  assert.deepEqual(names(a), ['roost_task']);
  review.off();
  assert.deepEqual(names(a), names(b));
});

test('延迟加载按实际授权交集注册，收紧后命中缓存也要拒绝', async () => {
  const agent = dsh ? await dsh.nativeAgent() : kernel();
  const view = mount(agent);
  const loader = createToolLoader({
    enabled: true,
    getRegistry: () => view.ctx.tools,
    turnAllows: name => permissions.turnToolAllowed(agent, name),
    getPolicy: () => ({ allowed: ['memory_review'] }),
  });
  loader.bumpTurn('r', 'u');
  loader.stash('memory_review', dsh ? dsh.definition('memory_review') : { name: 'memory_review' });
  const restrict = planner(defaultStore(), loader.deferredNames());
  const owner = restrict(agent, { bucket: 'owner', mode: 'all', denyExtra: ['bash'] });
  const def = loader.buildLoadToolDef();
  const result = await def.execute({ groups: ['memory-extra'] }, { tools: agent.ctx.tools });
  assert.ok(result.ok, result.message);
  assert.ok(names(agent).includes('memory_review'));
  const tight = restrict(agent, { bucket: 'member', mode: 'chat', personaTools: [] });
  assert.equal((await def.execute({ groups: ['memory-extra'] })).ok, false);
  assert.ok(!names(agent).includes('memory_review'));
  assert.equal(agent.ctx.tools.get('memory_review', agent), undefined);
  tight.off();
  assert.ok(names(agent).includes('memory_review'));
  owner.off();
  loader.dispose();
  assert.ok(!names(agent).includes('memory_review'));
});

test('同层第三方直接注册无法裁剪时容忍并交 guard 拒执行，释放后恢复', async () => {
  const agent = dsh ? await dsh.nativeAgent() : kernel();
  mount(agent);
  const foreign = dsh ? dsh.definition('foreign') : { name: 'foreign' };
  agent.ctx.tools.register(foreign);
  const before = names(agent);
  const cut = planner(null)(agent, { denyAll: true });
  assert.ok(cut.ok, cut.reason);
  assert.equal(cut.tolerated, true, '外来自有层工具验证失败应标记 tolerated');
  const denial = agent.ctx.tools.checkGuards({ agent, name: 'foreign', definition: foreign });
  assert.match(String(denial?.reason ?? denial), /未授权工具/, 'guard 必须拒绝外来自有层工具执行');
  assert.ok(!names(agent).includes('bash'), '继承工具仍被 deny');
  cut.off();
  assert.deepEqual(names(agent), before);
});

const fixture = () => dsh ? dsh.nativeAgent() : kernel();
const definition = name => dsh ? dsh.definition(name) : { name };

test('旧内核缺 include 不得把注册透传到裸服务，零 deny 也必须显式失败', async () => {
  const agent = await fixture();
  const raw = agent.ctx.tools;
  const legacy = { ctx: { tools: {
    getAll: () => raw.getAll(agent), get: n => raw.get(n, agent),
    restrict: filter => raw.restrict(filter), register: tool => raw.register(tool),
  } } };
  const view = permissions.toolRegistrationAgent(legacy);
  assert.throws(() => view.ctx.tools.register(definition('legacy')), /include/);
  assert.equal(raw.get('legacy', agent), undefined);
  for (const store of [null, defaultStore()]) {
    const cut = planner(store)(legacy, { bucket: 'owner', mode: 'all' });
    assert.equal(cut.fatal, true);
    assert.match(cut.reason, /include/);
  }
  assert.equal(permissions.turnToolAllowed(legacy, 'memory_review'), false);
});

test('未经过宿主挂载的 agent 直接注册的外来工具同样由 guard 拒执行', async () => {
  const agent = await fixture();
  const external = definition('external');
  agent.ctx.tools.register(external);
  const before = names(agent);
  const cut = planner(null)(agent, { denyAll: true });
  assert.ok(cut.ok, cut.reason);
  assert.equal(cut.tolerated, true);
  const denial = agent.ctx.tools.checkGuards({ agent, name: 'external', definition: external });
  assert.match(String(denial?.reason ?? denial), /未授权工具/);
  cut.off();
  assert.deepEqual(names(agent), before);
});

test('监听函数未订阅实际变更时拒绝该轮，并释放已经安装的限制', async () => {
  const agent = await fixture();
  const tools = agent.ctx.tools;
  const before = names(agent);
  const detached = { ctx: { tools, on: () => () => {} } };
  const cut = planner(null)(detached, { denyAll: true });
  assert.equal(cut.fatal, true);
  assert.match(cut.reason, /tools\/change/);
  assert.deepEqual(names(agent), before);
});

test('只隐藏声明但 get 仍能取到拒绝定义的提供方：容忍并由 guard 拒执行', async () => {
  const agent = await fixture();
  const tool = definition('bash');
  const off = agent.ctx.tools.include({ getAll: () => [], get: n => n === tool.name ? tool : undefined });
  const cut = planner(null)(agent, { denyAll: true });
  assert.ok(cut.ok, cut.reason);
  assert.equal(cut.tolerated, true);
  const denial = agent.ctx.tools.checkGuards({ agent, name: 'bash', definition: tool });
  assert.match(String(denial?.reason ?? denial), /未授权工具/);
  cut.off();
  off();
  assert.ok(names(agent).includes('bash'));
});

test('收紧后直挂和 include 不得带入未授权定义，释放后允许重新挂载', async () => {
  const agent = await fixture();
  mount(agent);
  const tools = agent.ctx.tools;
  const cut = planner(null)(agent, { noTools: true });
  assert.ok(cut.ok, cut.reason);
  const late = definition('foreign_late');
  assert.throws(() => tools.register(late), /foreign_late/);
  assert.throws(() => tools.include({
    getAll: () => [late], get: n => n === late.name ? late : undefined,
  }), /foreign_late/);
  assert.equal(tools.get(late.name, agent), undefined);
  assert.deepEqual(names(agent), ['qq_send', 'qq_close', 'qq_send_file']);
  cut.off();
  cut.off();
  const off = tools.register(late);
  assert.ok(names(agent).includes(late.name));
  off();
});

test('空差集也要锁住本轮，合法第三方可用但不可换成同名新定义', async () => {
  const agent = await fixture();
  mount(agent);
  const tools = agent.ctx.tools;
  const original = definition('allowed_foreign');
  const off = tools.register(original);
  const cut = planner(defaultStore())(agent, { bucket: 'owner', mode: 'all' });
  assert.ok(cut.nothing);
  assert.equal(tools.get(original.name, agent), original);
  assert.throws(() => tools.register(definition('other')), /other/);
  off();
  assert.throws(() => tools.register(definition(original.name)), /allowed_foreign/);
  cut.off();
  assert.ok(names(agent).includes('bash'));
});

test('直挂不得冒认授权的延迟名，宿主按同一个名字加载必须可用', async () => {
  const agent = await fixture();
  const view = mount(agent);
  const cut = planner(null, ['memory_review'])(agent, { bucket: 'owner', mode: 'all', denyExtra: ['bash'] });
  assert.ok(cut.ok, cut.reason);
  assert.throws(() => agent.ctx.tools.register(definition('memory_review')), /memory_review/);
  const off = view.ctx.tools.register(definition('memory_review'));
  assert.ok(names(agent).includes('memory_review'));
  off();
  cut.off();
});

test('直接 loadGroups 也必须优先选宿主注册器，失效时不得落到 ctx 或暂存回调', async () => {
  const agent = await fixture();
  const view = mount(agent);
  let registry = null;
  const loader = createToolLoader({
    enabled: true, getRegistry: () => registry,
    getPolicy: () => ({ allowed: ['memory_review'] }),
  });
  loader.bumpTurn('r', 'u');
  loader.stash('memory_review', definition('memory_review'), t => agent.ctx.tools.register(t));
  const load = () => loader.loadGroups({ groups: ['memory-extra'], ctx: agent.ctx.tools });
  assert.equal((await load()).ok, false);
  assert.equal(agent.ctx.tools.get('memory_review', agent), undefined);
  registry = view.ctx.tools;
  assert.equal((await load()).ok, true);
  const cut = planner(null)(agent, { noTools: true });
  assert.ok(cut.ok, cut.reason);
  assert.equal(agent.ctx.tools.get('memory_review', agent), undefined);
  cut.off();
  loader.dispose();
});

if (dsh) test('DSH 真实执行管线拒绝受限工具，保留继承、本层、获准直挂的合法调用', async () => {
  const agent = await fixture();
  mount(agent);
  const tools = agent.ctx.tools;
  tools.register(definition('allowed_foreign'));
  const cut = planner(null)(agent, { mode: 'all', denyExtra: ['bash', 'qq_mute'] });
  assert.ok(cut.ok, cut.reason);
  const calls = ['read', 'qq_send', 'allowed_foreign', 'bash', 'qq_mute']
    .map(name => ({ id: name, name, arguments: '{}' }));
  const { results } = await tools.execute({ agent, calls, signal: new AbortController().signal });
  assert.deepEqual(results.slice(0, 3).map(r => r.result.value), ['read', 'qq_send', 'allowed_foreign']);
  assert.deepEqual(results.slice(3).map(r => r.result.error.info.code), ['UNKNOWN_TOOL', 'UNKNOWN_TOOL']);
  cut.off();
});

if (dsh) test('DSH 守卫拒绝晚到且只响应 get 的非托管来源', async () => {
  const agent = await fixture();
  mount(agent);
  const tools = agent.ctx.tools;
  const cut = planner(null)(agent, { denyAll: true });
  assert.ok(cut.ok, cut.reason);
  const tool = definition('undeclared');
  let called = false;
  tool.execute = async () => { called = true; return 'unexpected'; };
  const off = tools.include({ getAll: () => [], get: n => n === tool.name ? tool : undefined });
  assert.deepEqual(names(agent), []);
  const calls = [{ id: 'test', name: tool.name, arguments: '{}' }];
  const { results } = await tools.execute({ agent, calls, signal: new AbortController().signal });
  assert.equal(results[0].result.isError, true);
  assert.match(results[0].result.error.message, /未授权工具/);
  assert.equal(called, false);
  off();
  cut.off();
});

test('执行守卫按同一掩码拒绝被 deny 的定义，动态加载复核同判据', async () => {
  const agent = await fixture();
  const view = permissions.toolRegistrationAgent(agent);
  const defs = own.map(name => definition(name));
  for (const tool of defs) view.ctx.tools.register(tool);
  const cut = planner(defaultStore())(agent, { bucket: 'member', mode: 'all', chatId: 'group', personaTools: [] });
  assert.ok(cut.ok || cut.nothing, cut.reason);
  for (const tool of defs) {
    const allowed = tool.name === 'qq_send' || tool.name === 'qq_close';
    const denial = agent.ctx.tools.checkGuards({ agent, name: tool.name, definition: tool });
    if (allowed) assert.equal(denial, undefined, tool.name);
    else assert.match(String(denial?.reason ?? denial), /未授权工具/, tool.name);
    assert.equal(permissions.turnToolAllowed(agent, tool.name), allowed, tool.name);
  }
  cut.off?.();
  assert.equal(permissions.turnToolAllowed(agent, 'qq_mute'), true);
});

if (dsh) test('真实 ToolStep 投影 48 个宿主定义、4 个框架工具、2 个扩展示例和 2 个继承工具', async t => {
  const { captureMatrix } = await import('./d2-native-matrix.mjs');
  const rows = await captureMatrix(dsh);
  const report = replay('matrix', rows);
  for (const row of report.requests) {
    t.diagnostic(JSON.stringify(row));
    assert.equal(row.pool, 56);
    assert.deepEqual(row.mismatch, []);
    assert.equal(row.ok, true);
  }
  const ext = rows.find(r => r.id === 'ext-member-deny');
  assert.ok(ext.tools.includes('mcp__demo__read'));
  assert.ok(!ext.tools.includes('mcp__demo__write'));
});
