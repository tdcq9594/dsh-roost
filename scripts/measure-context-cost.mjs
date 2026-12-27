/**
 * 离线基准，独立进程运行。输出工具名、长度、估算和摘要，不回显提示词、账号或工具参数。
 * 以真实 mount、权限裁剪、记忆和提示词渲染为准。没有 DSH 内核，不计内核的
 * preset、消息封装、历史会话和模型特有的工具编码。Node >= 22.15。
 * --host-root <可信检出> 用同一脚本读取另一个版本。默认运行七场景。
 * 主人群聊单场景：--extra-tools <附加定义.json> 或 --tools <完整清单.json>
 * 配合 --expect-count 63。后者按传入定义直接计量，不混入宿主定义或重新裁剪。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measurementOptions } from './context-cost-input.mjs';

const { target, input } = measurementOptions(process.argv.slice(2));
const root = mkdtempSync(join(tmpdir(), 'roost-cost-'));
let now = Date.UTC(2026, 11, 24, 12);
const noop = () => {};
const scenarios = [
  { id: 'owner-group' },
  { id: 'member-chatOnly', member: true },
  { id: 'owner-c2c', private: true },
  { id: 'extensions', extensions: true },
  { id: 'consolidate', private: true, internal: true },
  { id: 'owner-folded', folded: true },
  // 最后才写日记，避免影响其他场景的全局条数索引。
  { id: 'memory-diary', private: true, memory: true },
];

function cost(text) {
  // 与 tool-loader.estimateToolTokens 相同，按 Unicode 码点，不按 UTF-16 长度。
  let chars = 0;
  let nonAscii = 0;
  for (const ch of text) {
    chars++;
    if (ch.codePointAt(0) > 127) nonAscii++;
  }
  return { chars, approxTokens: Math.ceil((chars + nonAscii) / 4) };
}

function breakdown(parts) {
  return Object.fromEntries(Object.entries(parts).map(([key, text]) => [key, cost(text)]));
}

function block(parts) {
  return Object.values(parts).filter(Boolean).join('\n\n');
}

// 注册、限制及其撤销都同步通知宿主。验证器拒绝变更时还原原有视图。
function notifyChange(events, undo) {
  try {
    events.emit('tools/change');
  } catch (error) {
    undo();
    throw error;
  }
  return () => {
    undo();
    events.emit('tools/change');
  };
}

// 作用域版由 include 的来源自行裁剪。分别读取 get 和 getAll，保留宿主的交叉校验。
function scopedSources(events) {
  const sources = new Set();
  return {
    include(source) {
      sources.add(source);
      return notifyChange(events, () => sources.delete(source));
    },
    getAll: scope => [...sources].flatMap(source => source.getAll(scope)),
    get(name, scope) {
      for (const source of sources) {
        const def = source.get(name, scope);
        if (def) return def;
      }
    },
  };
}

// 只采集声明，不执行工具。旧宿主及附加清单走直接注册路径。
function toolRegistry(events, on) {
  const pool = new Map();
  const scoped = scopedSources(events);
  const masks = new Set();
  const denied = name => [...masks].some(mask => mask.has(name));
  function getAll(scope) {
    const direct = [...pool.values()].filter(def => !denied(def.name));
    return direct.concat(scoped.getAll(scope));
  }
  return {
    include: scoped.include, getAll, schemas: getAll,
    get: (name, scope) => scoped.get(name, scope) ?? (denied(name) ? undefined : pool.get(name)),
    guard: fn => on('tools/guard', fn),
    register(def) {
      assert.ok(def.name && !pool.has(def.name), '工具名重复或缺失');
      pool.set(def.name, def);
      return notifyChange(events, () => pool.delete(def.name));
    },
    restrict({ deny }) {
      const mask = new Set(deny);
      masks.add(mask);
      return notifyChange(events, () => masks.delete(mask));
    },
  };
}

function agentFixture(id) {
  const sections = [];
  const events = new EventEmitter();
  const on = (name, fn) => {
    events.on(name, fn);
    return () => events.off(name, fn);
  };
  const tools = toolRegistry(events, on);
  const systemPrompt = { context(section) { sections.push(section); return noop; } };
  const agent = { id, session: { id }, ctx: { tools, systemPrompt, on } };
  return { agent, sections, tools };
}

// 只在本进程加载 host.js 时读取闭包引用。锚点漂移立即报错，不写产物、不替换业务函数。
async function loadHost() {
  const anchor = 'function mount(agent, chat) {';
  const hook = registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (url !== target) return result;
      const source = Buffer.from(result.source).toString('utf8');
      assert.equal(source.split(anchor).length, 2, '请核对宿主 mount 入口');
      const probe = `ctx.costInputs = () => ({
        cfg, mount, qqToolRegistry, personaToolsFor, restrictTurnTools, withOwnerSpeaker,
        speaker, turnScenes, volatileTurnText, capStore, extClientStore, extPromptContexts,
        extRules, journal, memory, memState, memoryDynamic, recentSection, outActions, sentContextBlock,
        closing, closingOnce, closingTurnText, AWAKE_DENY_TOOLS
      });`;
      return { ...result, source: source.replace(anchor, probe + anchor) };
    },
  });
  return import(target).finally(() => hook.deregister());
}

async function openHost(cleanups) {
  const { apply } = await loadHost();
  const ctx = {
    agents: { list: () => [], get: noop },
    sessions: { list: () => [], get: noop },
    systemPrompt: { context: () => noop },
    webServer: { register: () => noop },
    config: {}, dataDir: root, dir: root,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    effect(fn) {
      const off = fn();
      if (typeof off === 'function') cleanups.push(off);
      return noop;
    },
    on: () => noop, get: noop,
  };
  apply(ctx);
  const h = ctx.costInputs();
  h.capStore.init({ chats: { 'member-chatOnly': { chatOnly: true } } });
  return h;
}

function seedExtension(h, chatId, tools) {
  h.extClientStore.add({ id: 'ext:calendar', hash: 'offline-fixture', enabled: true });
  const text = '展览日程：周六上午布展，周日下午闭展。参观时请保留纸质入场券。';
  for (const name of ['notice', 'schedule']) {
    assert.ok(h.extPromptContexts.set('calendar', { name, chatId, text }).ok);
  }
  assert.ok(h.extRules.set('calendar', [{ kind: 'group', text: '提到展期时注明日期。' }]).ok);
  h.outActions.noteSent(chatId, { id: 'sent', at: now - 10000, kind: 'group', source: 'ext', text: '本周展览日程已更新。' });
  tools.register({
    name: 'calendar_lookup', description: '查本周展览日期。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  });
}

function seedMemory(h, chatId) {
  now += 61000; // 让前几个场景的空日记统计缓存（60 秒）过期。
  h.memory.add(chatId, '喜欢在雨天看博物馆的展览。', 'chat');
  const rows = ['想看星图展，先预约周六。', '周六上午还有空位。', '已经约好两张票。'].map((text, i) => ({
    id: 'visit-' + i, kind: 'chat', chatId, at: now - (3 - i) * 60000,
    role: i === 1 ? 'bot' : 'user', sender: i === 1 ? '你' : '小林', text,
  }));
  for (const row of rows) h.journal.add(row);
  h.memState.set(chatId, { hits: [rows[0], { ...rows[0], id: 'other', at: now - 86400000, text: '旧馆周一闭馆。' }] });
  assert.ok(h.closing.set(chatId, { point: '约好了看展时间', resume: '确认集合地点' }).ok);
}

function readSystem(sections) {
  assert.equal(sections.length, 11);
  const ordered = sections.toSorted((a, b) => a.order - b.order);
  assert.equal(ordered.at(-1).name, 'roost-guard');
  const system = Object.fromEntries(ordered.map(s => [s.name, s.text()]));
  assert.ok(system['roost-guard']);
  assert.ok(system['roost-persona']);
  return system;
}

function readInjection(h, { agent, chat, bucket, scenario }) {
  const close = () => h.closingTurnText(h.closingOnce, h.closing, chat.chatId, agent.session.id);
  const { internal } = scenario;
  const memory = internal ? '' : h.memoryDynamic(bucket, chat);
  const recent = internal ? '' : h.recentSection(chat, bucket);
  const dynamic = {
    closing: internal ? '' : close(),
    sentContext: internal ? '' : h.sentContextBlock(chat.chatId, { historyText: memory }),
    volatile: h.volatileTurnText(agent, chat),
    memory,
  };
  assert.ok(dynamic.volatile);
  // 明细已计入动态段。第二次读取只用于检查收尾是否重复注入。
  const diary = memory.split('\n').find(line => line.includes('一本日记')) || '';
  return { dynamic, detail: { recent, diary, nextClosing: internal ? '' : close() } };
}

function verifyScene(scenario, { system, tools, dynamic, detail }) {
  if (!scenario.internal) assert.ok(tools.qq_send);
  if (scenario.extensions) {
    assert.ok(system['roost-ext-context']);
    assert.ok(system['roost-ext-rules']);
    assert.ok(tools.calendar_lookup);
    assert.ok(dynamic.sentContext);
  }
  if (scenario.memory) {
    assert.ok(detail.recent);
    assert.ok(dynamic.closing);
    assert.match(dynamic.memory, /一本日记/);
    assert.match(system['roost-memory'], /雨天/);
  }
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function byName(a, b) {
  if (a.name === b.name) return 0;
  return a.name < b.name ? -1 : 1;
}

function toolCosts(definitions) {
  const defs = definitions.map(({ name, description, parameters }) => ({ name, description, parameters }))
    .sort(byName);
  const tools = Object.fromEntries(defs.map(d => [d.name, {
    ...cost(JSON.stringify(d)), parameters: cost(JSON.stringify(d.parameters)), description: cost(d.description),
  }]));
  assert.equal(Object.keys(tools).length, defs.length, '裁剪后仍有重复工具名');
  // 只剔除工具及属性说明，保留名为 description 的参数本身。
  const contract = JSON.stringify(defs, (k, v) => k === 'description' && typeof v === 'string' ? undefined : v);
  return { list: JSON.stringify(defs), tools, toolCount: defs.length, contractSHA256: sha256(contract) };
}

function snapshot(h, turn) {
  const system = readSystem(turn.sections);
  const { tools, list, toolCount, contractSHA256 } = toolCosts(input?.supplied ?? turn.tools.getAll(turn.agent));
  const { dynamic, detail } = readInjection(h, turn);
  verifyScene(turn.scenario, { system, tools, dynamic, detail });
  const stable = block(system);
  const fixed = stable + list;
  const injected = block(dynamic);
  return {
    contractSHA256, guardSHA256: sha256(system['roost-guard']),
    system: breakdown(system), systemTotal: cost(stable),
    toolCount, tools, toolTotal: cost(list), fixed: cost(fixed),
    injection: breakdown(dynamic), dynamicTotal: cost(injected),
    detail: breakdown(detail), total: cost(fixed + injected),
  };
}

// 等宿主完成挂载再查重，部分旧宿主会捕获注册异常并跳过余下的同组工具。
function registerExtras(tools, agent, extras) {
  const existing = new Set(tools.getAll(agent).map(def => def.name));
  for (const definition of extras) {
    assert.ok(!existing.has(definition.name), '附加工具与宿主工具名重复');
    tools.register(definition);
  }
}

async function mountTurn(h, scenario) {
  const { id, member, folded } = scenario;
  const chat = { chatId: id, sessionKey: id, kind: scenario.private ? 'c2c' : 'group', name: '示例' };
  const fixture = agentFixture(id);
  const { agent, tools } = fixture;
  h.cfg.chat.toolLoader.enabled = !!folded;
  if (scenario.extensions) seedExtension(h, id, tools);
  if (scenario.memory) seedMemory(h, id);
  h.mount(agent, chat);
  await h.qqToolRegistry.waitFor(agent);
  if (input?.extras.length) registerExtras(tools, agent, input.extras);
  return { ...fixture, chat, scenario, bucket: member ? 'member' : 'owner' };
}

function restrictTurn(h, { agent, chat, bucket, scenario }) {
  const { id, internal, member } = scenario;
  if (!internal) {
    h.turnScenes.set(id, { ...chat, bucket, sender: '小林' });
    h.speaker.set(id, { payload: { chat, sender: { id: bucket, name: '小林' } }, bucket });
  }
  return h.restrictTurnTools(agent, {
    mode: member ? 'chat' : 'all', bucket, chatId: internal ? '' : id,
    personaTools: h.personaToolsFor(chat, { count: false }),
    denyExtra: internal ? h.AWAKE_DENY_TOOLS : [],
  });
}

async function measure(h, scenario) {
  const turn = await mountTurn(h, scenario);
  const cut = restrictTurn(h, turn);
  const read = () => snapshot(h, turn);
  try {
    assert.ok(cut.ok, cut.reason);
    return scenario.internal ? await h.withOwnerSpeaker(turn.agent, read) : read();
  } finally {
    cut.off?.();
    h.speaker.delete(scenario.id);
    if (scenario.extensions) h.extRules.set('calendar', []);
  }
}

async function runScenarios(host) {
  if (input) {
    const group = await measure(host, { id: 'owner-group' });
    assert.equal(group.toolCount, input.expected, '主人群聊工具数与预期不符');
    for (const { name } of input.extras) assert.ok(Object.hasOwn(group.tools, name), '附加工具未通过裁剪');
    return { toolInput: input.metadata, scenarios: { 'owner-group': group } };
  }
  const results = {};
  for (const s of scenarios) results[s.id] = await measure(host, s);
  return { scenarios: results };
}

const cleanups = [];
try {
  Object.assign(process.env, {
    TZ: 'UTC', HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    ROOST_LAUNCHER_DIR: root, DSH_ROOST_BOT: '', DSH_ROOST_DATA: root,
    DSH_ROOST_SKIP_MIGRATE: '1', DSH_ROOST_NO_UPDATE_WATCH: '1', ROOST_NO_OPEN: '1',
  });
  Date.now = () => now;
  const host = await openHost(cleanups);
  process.stdout.write(JSON.stringify({
    unit: 'Unicode code points; approxTokens = ceil((chars + nonAscii) / 4)',
    scope: 'Roost snapshot + visible tool JSON + injected text; excludes DSH wrappers, history and user input',
    ...await runScenarios(host),
  }, null, 2) + '\n');
} finally {
  for (const off of cleanups.reverse()) await off();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
