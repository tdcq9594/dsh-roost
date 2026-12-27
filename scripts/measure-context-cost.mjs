/**
 * 离线基准，独立进程运行。只输出长度，不输出提示词、账号、路径或工具参数。
 * 以真实 mount、权限裁剪、记忆和提示词渲染为准。没有 DSH 内核，不计内核的
 * preset、消息封装、历史会话和模型特有的工具编码。Node >= 22.15。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

function agentFixture(id) {
  const sections = [];
  const pool = new Map();
  let denied = new Set();
  const tools = {
    register(def) {
      assert.ok(def.name && !pool.has(def.name), '工具名重复或缺失');
      pool.set(def.name, def);
      return () => pool.delete(def.name);
    },
    schemas: () => [...pool.values()].filter(def => !denied.has(def.name)),
    restrict({ deny }) {
      denied = new Set(deny);
      return () => denied.clear();
    },
  };
  const systemPrompt = { context(section) { sections.push(section); return noop; } };
  const agent = { id, session: { id }, ctx: { tools, systemPrompt } };
  return { agent, sections, tools };
}

// 只在本进程加载 host.js 时读取闭包引用。锚点漂移立即报错，不写产物、不替换业务函数。
async function openHost(cleanups) {
  const target = new URL('../src/host.js', import.meta.url).href;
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
  const { apply } = await import(target).finally(() => hook.deregister());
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

function snapshot(h, fixture, chat, scenario, bucket) {
  const { agent, sections, tools } = fixture;
  assert.equal(sections.length, 11);
  const system = Object.fromEntries(sections.sort((a, b) => a.order - b.order).map(s => [s.name, s.text()]));
  const defs = tools.schemas().map(({ name, description, parameters }) => ({ name, description, parameters }))
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const schema = Object.fromEntries(defs.map(d => [d.name, {
    ...cost(JSON.stringify(d)), parameters: cost(JSON.stringify(d.parameters)), description: cost(d.description),
  }]));
  const close = () => h.closingTurnText(h.closingOnce, h.closing, chat.chatId, agent.session.id);
  const memory = scenario.internal ? '' : h.memoryDynamic(bucket, chat);
  const recent = scenario.internal ? '' : h.recentSection(chat, bucket);
  const dynamic = {
    closing: scenario.internal ? '' : close(),
    sentContext: scenario.internal ? '' : h.sentContextBlock(chat.chatId, { historyText: memory }),
    volatile: h.volatileTurnText(agent, chat),
    memory,
  };
  assert.ok(system['roost-guard'] && system['roost-persona'] && dynamic.volatile);
  assert.ok(scenario.internal || schema.qq_send);
  if (scenario.extensions) assert.ok(system['roost-ext-context'] && system['roost-ext-rules'] && schema.calendar_lookup && dynamic.sentContext);
  if (scenario.memory) {
    assert.ok(recent && dynamic.closing);
    assert.match(memory, /一本日记/);
    assert.match(system['roost-memory'], /雨天/);
  }
  const stable = block(system);
  const list = JSON.stringify(defs);
  const fixed = stable + list;
  // 只剔除工具及属性说明，保留名为 description 的参数本身。
  const contract = JSON.stringify(defs, (k, v) => k === 'description' && typeof v === 'string' ? undefined : v);
  return {
    contractSHA256: createHash('sha256').update(contract).digest('hex'),
    guardSHA256: createHash('sha256').update(system['roost-guard']).digest('hex'),
    system: breakdown(system), systemTotal: cost(stable),
    toolCount: defs.length, tools: schema, toolTotal: cost(list), fixed: cost(fixed),
    injection: breakdown(dynamic), dynamicTotal: cost(block(dynamic)),
    // 以下为已计入各层的明细及重复注入检查，不再加进总数。
    detail: breakdown({
      recent, diary: memory.split('\n').find(line => line.includes('一本日记')) || '',
      nextClosing: scenario.internal ? '' : close(),
    }),
    total: cost(fixed + block(dynamic)),
  };
}

async function measure(h, scenario) {
  const { id, internal, member, folded } = scenario;
  const bucket = member ? 'member' : 'owner';
  const chat = { chatId: id, sessionKey: id, kind: scenario.private ? 'c2c' : 'group', name: '示例' };
  const fixture = agentFixture(id);
  const { agent, tools } = fixture;
  h.cfg.chat.toolLoader.enabled = !!folded;
  if (scenario.extensions) seedExtension(h, id, tools);
  if (scenario.memory) seedMemory(h, id);
  h.mount(agent, chat);
  await h.qqToolRegistry.waitFor(agent);
  if (!internal) {
    h.turnScenes.set(id, { ...chat, bucket, sender: '小林' });
    h.speaker.set(id, { payload: { chat, sender: { id: bucket, name: '小林' } }, bucket });
  }
  const cut = h.restrictTurnTools(agent, {
    mode: member ? 'chat' : 'all', bucket, chatId: internal ? '' : id,
    personaTools: h.personaToolsFor(chat, { count: false }),
    denyExtra: internal ? h.AWAKE_DENY_TOOLS : [],
  });
  assert.ok(cut.ok, cut.reason);
  const read = () => snapshot(h, fixture, chat, scenario, bucket);
  try {
    return internal ? await h.withOwnerSpeaker(agent, read) : read();
  } finally {
    cut.off?.();
    h.speaker.delete(id);
    if (scenario.extensions) h.extRules.set('calendar', []);
  }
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
  const results = {};
  for (const s of scenarios) results[s.id] = await measure(host, s);
  process.stdout.write(JSON.stringify({
    unit: 'Unicode code points; approxTokens = ceil((chars + nonAscii) / 4)',
    scope: 'Roost snapshot + visible tool JSON + injected text; excludes DSH wrappers, history and user input',
    scenarios: results,
  }, null, 2) + '\n');
} finally {
  for (const off of cleanups.reverse()) await off();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
