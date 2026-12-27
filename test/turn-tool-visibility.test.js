import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as permissions from '../src/permissions.js';
import { defaultStore, resolvePolicy } from '../src/capabilities.js';
import { createToolLoader } from '../src/tool-loader.js';
const dsh = process.env.D2_KERNEL ? await import(process.env.D2_KERNEL) : null;

// DSH 的 restrict 只作用于继承层。模型从 getAll(agent) 捕获下一步声明，执行经 get(name, agent)。
function kernel() {
  const masks = new Set();
  const sources = new Set();
  const inherited = [{ name: 'read' }, { name: 'bash' }];
  const tools = {
    include(source) { sources.add(source); return () => sources.delete(source); },
    register(tool) {
      return this.include({ get: n => n === tool.name ? tool : undefined, getAll: () => [tool] });
    },
    getAll(scope) {
      return [...inherited.filter(t => ![...masks].some(d => d.has(t.name))),
        ...[...sources].flatMap(s => s.getAll(scope))];
    },
    get(name, scope) {
      for (const s of sources) {
        const hit = s.get(name, scope);
        if (hit) return hit;
      }
      if (![...masks].some(d => d.has(name))) return inherited.find(t => t.name === name);
    },
    restrict({ deny }) {
      const mask = new Set(deny);
      masks.add(mask);
      return () => masks.delete(mask);
    },
  };
  return { ctx: { tools } };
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

test('同层第三方直接注册无法裁剪时中止，撤销本次限制', async () => {
  const agent = dsh ? await dsh.nativeAgent() : kernel();
  mount(agent);
  agent.ctx.tools.register(dsh ? dsh.definition('foreign') : { name: 'foreign' });
  const before = names(agent);
  const cut = planner(null)(agent, { denyAll: true });
  assert.equal(cut.fatal, true);
  assert.match(cut.reason, /foreign/);
  assert.deepEqual(names(agent), before);
});
