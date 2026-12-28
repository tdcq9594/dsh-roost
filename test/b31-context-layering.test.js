/**
 * 任务 268 · A1 上下文分层回归。
 *
 * 核心契约：
 *   · 易变项（说话人/权限/好感/场景/情绪/人格命中/教学/标记契约/发言方式/
 *     切人格提示）不再注册进 `systemPrompt.context`，改由 `turnVolatileContext`
 *     拼进当轮 user 文本；
 *   · 稳定段（guard/near/ext-context/persona-refs/stickers/memory/人格正文/
 *     卡片语音提示/发言方式稳定说明）仍留在 context；
 *   · 所有其它 turns.run 路径也经同一 builder 注入，不因移出 context 丢提示；
 *   · `freezeSystem:false` 旧分支与主轮拼接顺序不回归。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  turnVolatileContext, turnMarkerContract, qqToolsStablePrompt, QQ_TOOLS_STABLE_HINT,
} from '../src/turn-context.js';
import { describeSpeaker, rulesFor } from '../src/permissions.js';
import { buildOutputPrompt } from '../src/qq-tool-state.js';
import { MARKER_CONTRACT } from '../src/marker-contract.js';
import { TEACH_REMINDER } from '../src/persona-teach.js';
import { roostGuardText } from '../src/host.js';

const noop = () => {};
const noopOff = () => () => {};
const stripComments = (s) => s
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '');

const HOST_TS = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
const TURN_CTX_TS = readFileSync(new URL('../ts-src/turn-context.ts', import.meta.url), 'utf8');

/* ------------------------------------------------------------------ */
/* 假 ctx 注册宿主，捕获 systemPrompt.context 注册对象                   */
/* ------------------------------------------------------------------ */

async function bootHost() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-b31-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const registered = [];
  const cleanups = [];
  const agent = {
    id: 'a-b31',
    ctx: {
      systemPrompt: { context: (c) => { registered.push(c); return noopOff; } },
      tools: {
        schemas: () => [
          'qq_send', 'qq_close', 'qq_send_file', 'qq_who', 'qq_search', 'qq_retract',
          'memory_search', 'memory_note', 'autotelic_propose', 'chat_look', 'roost_task',
        ],
        restrict: noopOff,
      },
    },
  };
  const routes = new Map();
  const svc = {
    create: async () => ({ id: 'w1', sessionId: 's1' }),
    rename: async () => {},
    get: () => null,
    list: () => [{ id: 'w1' }],
  };
  const ctx = {
    agents: { get: () => agent, list: () => [agent], create: async () => agent },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: noopOff },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noopOff; } },
    config: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    effect: (cb) => { const o = cb(); if (typeof o === 'function') cleanups.push(o); return noopOff; },
    on: () => noopOff,
    get: () => svc,
    dataDir: data,
    dir,
  };
  const host = await import(`../src/host.js?b31=${Date.now()}-${Math.random()}`);
  host.apply(ctx);
  /** 走一次自测路由：它先 mount(agent, chat) 注册全部 context，再在 turns.run 处失败（假 agent 没模型） */
  const handler = routes.get('/roost/api/selftest');
  assert.ok(handler, '自测路由没注册');
  const res = { statusCode: 0, setHeader() {}, end(s) { this.body = s ? JSON.parse(s) : null; } };
  const req = {
    headers: { host: '127.0.0.1:8931' },
    async *[Symbol.asyncIterator]() { yield '{}'; },
  };
  await handler(req, res, { id: 'test-owner', principal: { kind: 'owner' } }).catch(() => {});
  await new Promise((r) => setTimeout(r, 60));
  return {
    registered,
    dir,
    done: () => {
      for (const c of cleanups) { try { c(); } catch {} }
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }); } catch {}
    },
  };
}

/* ------------------------------------------------------------------ */
/* 1–4 分类：context 只剩稳定段                                          */
/* ------------------------------------------------------------------ */

test('B31-1 注册分类：context 只剩稳定段；scene/mood/permission/switch-note 不再注册', async () => {
  const h = await bootHost();
  try {
    const names = h.registered.map((c) => c.name).sort();
    for (const volatileName of ['roost-scene', 'roost-mood', 'roost-permission', 'roost-switch-note']) {
      assert.equal(names.includes(volatileName), false, `${volatileName} 必须移出 systemPrompt.context`);
    }
    for (const stable of [
      'roost-ext-context', 'roost-plugin-prompt', 'roost-stickers', 'roost-persona-refs',
      'roost-memory', 'roost-persona', 'roost-self-expression', 'roost-ext-rules',
      'roost-qq-tools', 'roost-near', 'roost-guard',
    ]) {
      assert.ok(names.includes(stable), `稳定段 ${stable} 必须仍在 context`);
    }
    const by = new Map(h.registered.map((c) => [c.name, c]));
    assert.equal(by.get('roost-guard').order, 910);
    assert.equal(by.get('roost-ext-context').order, 895);
    assert.equal(by.get('roost-persona-refs').order, 901);
    assert.equal(by.get('roost-near').order, 908);
    assert.equal(by.get('roost-ext-rules').order, 906.5);
    assert.equal(by.get('roost-memory').order, 903);
    assert.equal(by.get('roost-self-expression').order, 906);
  } finally {
    h.done();
  }
});

test('B31-2 分类：稳定 context 文本不含易变项，连续调用两次完全一致', async () => {
  const h = await bootHost();
  try {
    const by = new Map(h.registered.map((c) => [c.name, c]));
    const texts = new Map();
    for (const [name, c] of by) {
      const t1 = c.text();
      const t2 = c.text();
      assert.equal(t1, t2, `${name} 的 context 文本两次调用应稳定`);
      texts.set(name, String(t1 ?? ''));
    }
    const all = [...texts.values()].join('\n');
    for (const volatile of [
      '这一句是「', '权限：', '你现在在 QQ 群', '现在是 ',
      '【跟这会儿有关的事】', '【梗】', '【现场教学】',
      '<<remember:', '<<mood:', '<<affinity:', '<<retract>>',
      '主人刚换了说话方式', '好感 62', 'subscription_cancel',
    ]) {
      assert.equal(all.includes(volatile), false, `稳定 context 不应包含易变内容：${volatile}`);
    }
    /** 完整 buildOutputPrompt 的逐条工具说明只在动态段；context 只留稳定提示 */
    const qq = texts.get('roost-qq-tools');
    assert.ok(qq === '' || qq === QQ_TOOLS_STABLE_HINT, `907 context 只应是稳定提示或空串，实际：${qq.slice(0, 60)}`);
    assert.equal(qq.includes('· 想说话就调 `qq_send`'), false, '完整发言方式不得留在 context');
    /** 900 context 只留卡片/语音提示，不含标记契约正文 */
    const plugin = texts.get('roost-plugin-prompt');
    assert.match(plugin, /<<card:/, '卡片提示仍留在 900 context');
    assert.equal(plugin.includes('【回复里的标记】'), false, '标记契约正文已移入动态段');
    assert.equal(plugin.includes('<<remember:'), false, '标记契约正文已移入动态段');
    /** 905 context 只留稳定人格，不含命中/教学 */
    const persona = texts.get('roost-persona');
    assert.ok(persona.length > 0, '人格稳定正文仍在');
    assert.equal(persona.includes('【现场教学】'), false);
    assert.equal(persona.includes('【跟这会儿有关的事】'), false);
    assert.equal(persona.includes('【梗】'), false);
    /** guard / ext-context / persona-refs 文本保持原样 */
    assert.equal(texts.get('roost-guard'), roostGuardText());
    assert.equal(texts.get('roost-ext-context'), '');
    assert.equal(texts.get('roost-ext-rules'), '');
  } finally {
    h.done();
  }
});

function extractContextCalls(code) {
  const marker = 'agent.ctx.systemPrompt.context(';
  const out = [];
  let from = 0;
  while (true) {
    const i = code.indexOf(marker, from);
    if (i < 0) break;
    const open = code.indexOf('(', i);
    let depth = 0;
    let quote = '';
    let esc = false;
    let j = open;
    for (; j < code.length; j++) {
      const ch = code[j];
      if (quote) {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
      if (ch === '(' || ch === '{' || ch === '[') depth++;
      else if (ch === ')' || ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) { j++; break; }
      }
    }
    out.push(code.slice(i, j));
    from = j;
  }
  return out;
}

test('B31-3 分类源码：每个 systemPrompt.context 注册块都不再引用易变状态/生成函数', () => {
  const code = stripComments(HOST_TS);
  const blocks = extractContextCalls(code);
  assert.equal(blocks.length, 11, `mount 内应恰有 11 个 context 注册块，实际 ${blocks.length}`);
  for (const body of blocks) {
    const nameM = /name: '([^']+)'/.exec(body);
    const name = nameM ? nameM[1] : '(unknown)';
    for (const volatileRef of [
      'speaker.get(', 'turnScenes.get(', 'moodPrompt(', 'sceneText(',
      'describeSpeaker(', 'rulesFor(', 'TEACH_REMINDER', 'keywordNote',
      'switchNote.text(', 'affinity.injectText(', 'matchReport(',
      'pickMarkerContract(', 'markerCaps(', 'buildOutputPrompt(',
    ]) {
      assert.equal(body.includes(volatileRef), false, `context 段 ${name} 不应再引用易变状态：${volatileRef}`);
    }
  }
  /** 稳定段仍按原 order 注册 */
  const block = blocks.join('\n');
  for (const [name, order] of [
    ['roost-ext-context', 895], ['roost-plugin-prompt', 900], ['roost-stickers', 901],
    ['roost-persona-refs', 901], ['roost-memory', 903], ['roost-persona', 905],
    ['roost-self-expression', 906], ['roost-ext-rules', 906.5], ['roost-qq-tools', 907],
    ['roost-near', 908], ['roost-guard', 910],
  ]) {
    const i = block.indexOf(`name: '${name}'`);
    assert.ok(i > 0, `${name} 注册不见了`);
    assert.match(block.slice(i, i + 160), new RegExp(`order: ${String(order).replace('.', '\\.')}`), `${name} order 应保持 ${order}`);
  }
});

test('B31-4 分类源码：易变生成逻辑已迁到 volatileTurnText（复用既有函数，不抄措辞）', () => {
  const code = stripComments(HOST_TS);
  const vStart = code.indexOf('function volatileTurnText(');
  const vEnd = code.indexOf('function mount(', vStart);
  assert.ok(vStart > 0 && vEnd > vStart);
  const v = code.slice(vStart, vEnd);
  for (const need of [
    'speaker.get(sid)', 'turnScenes.get(chat?.chatId)', 'sceneText(scene)',
    'mood.text()', 'mood.get()', 'affinity.injectText(', 'subscriptionHub.matchReport(',
    'memeStore.lookup(', 'TEACH_REMINDER', 'keywordNote.get(chat.chatId)',
    'switchNote.text(chat.chatId)', 'turnVolatileContext({', 'withVolatileContext(',
  ]) {
    assert.ok(v.includes(need), `volatileTurnText 缺少：${need}`);
  }
  /** 生成函数复用：turn-context.ts 必须调用现有纯函数，而不是手写另一份文案 */
  const tc = stripComments(TURN_CTX_TS);
  for (const fn of [
    'markerCaps(', 'usableToolNames(', 'pickMarkerContract(',
    'buildOutputPrompt(', 'describeSpeaker(', 'rulesFor(', 'moodPrompt(',
  ]) {
    assert.ok(tc.includes(fn), `turn-context.ts 应复用 ${fn}`);
  }
});

/* ------------------------------------------------------------------ */
/* 5–11 动态段纯函数                                                     */
/* ------------------------------------------------------------------ */

const ALL_TOOLS = new Set([
  'qq_send', 'qq_close', 'qq_send_file', 'qq_who', 'qq_search', 'qq_retract',
  'memory_search', 'memory_note', 'autotelic_propose',
]);
const MOUNTED = { ok: true, names: ['qq_send', 'qq_close', 'qq_send_file'] };

function fullInput(over = {}) {
  return {
    sceneText: '你现在在 QQ 群「测试群」里说话（群号 123456，群 openid G1）。\n现在是 12月24日 周四 晚上。',
    mood: { toneText: '你现在心情不错。', state: { valence: 0.6, energy: 0.7, sociability: 0.8 }, effects: true },
    persona: {
      hits: [{ text: '她在这个群里养了一只猫' }],
      memeHits: [{ title: '典', summary: '形容经典场面' }],
      teachHint: TEACH_REMINDER,
    },
    speaker: {
      payload: { sender: { id: 'u1', name: '小明' }, replyTo: 'm1' },
      bucket: 'owner',
      affinityLine: '好感 62（友善）',
      subscriptionQuoteLine: '本轮消息引用了一条订阅播报（来源 bili/feed，ref=r1）。要停止该来源在本会话的推送，请调用 subscription_cancel，messageId 传本轮引用消息的 ID。',
    },
    marker: {
      callerSystem: '',
      picks: true,
      kind: 'group',
      registeredTools: ALL_TOOLS,
      denied: new Set(),
      connected: true,
      canWriteFacts: true,
      affinityOn: true,
      vars: { affinity: { upMin: 1, upMax: 3, downMin: 1, downMax: 5, mode: 'galgame' } },
      legacy: false,
    },
    output: {
      mounted: MOUNTED,
      denied: new Set(),
      registeredNames: ALL_TOOLS,
      deferredNames: [],
      ttsEnabled: false,
      longThinkHint: true,
      longTaskHint: false,
      longTaskIdleText: '5 分钟',
      memoryWrite: true,
    },
    switchNoteText: '主人刚换了说话方式（现在是「毒舌」）。用这个语气回一句确认。',
    ...over,
  };
}

test('B31-5 动态段：完整组合含说话人/规则/好感/订阅/场景/情绪/lore/梗/教学/契约/发言方式/切换提示', () => {
  const t = turnVolatileContext(fullInput());
  assert.ok(t.includes(describeSpeaker({ sender: { name: '小明' } }, 'owner')), '缺说话人描述');
  assert.ok(t.includes(rulesFor('owner')), '缺档位规则');
  assert.ok(t.includes('好感 62（友善）'), '缺好感行');
  assert.ok(t.includes('subscription_cancel'), '缺订阅引用行');
  assert.ok(t.includes('你现在在 QQ 群「测试群」里说话'), '缺场景');
  assert.ok(t.includes('你现在心情不错。'), '缺情绪语气');
  assert.ok(t.includes('今天兴致不错'), '缺心情软提示（effects 开）');
  assert.ok(t.includes('【跟这会儿有关的事】\n· 她在这个群里养了一只猫'), '缺世界书命中');
  assert.ok(t.includes('【梗】\n· 典：形容经典场面'), '缺梗库命中');
  assert.ok(t.includes(TEACH_REMINDER), '缺现场教学提醒');
  assert.ok(t.includes('【回复里的标记】'), '缺标记契约正文');
  assert.ok(t.includes('<<remember:'), '主人轮契约应教 remember');
  assert.ok(t.includes('<<pick:'), '连上框架应教 pick');
  assert.ok(t.includes('【发言方式】\n你手上有这几个工具'), '缺完整发言方式');
  assert.ok(t.includes('memory_note'), '主人轮应教 memory_note');
  assert.ok(t.includes('主人刚换了说话方式'), '缺切换提示');
  assert.ok(t.includes('这一句是「小明」说的'), '缺权限段');
});

test('B31-6 动态段顺序：沿用原 order 语义 900→902→904→905→906→907→909', () => {
  const t = turnVolatileContext(fullInput());
  const anchors = [
    '【回复里的标记】',
    '你现在在 QQ 群「测试群」里说话',
    '你现在心情不错。',
    '【跟这会儿有关的事】',
    '这一句是「小明」说的',
    '【发言方式】\n你手上有这几个工具',
    '主人刚换了说话方式',
  ];
  const idx = anchors.map((a) => t.indexOf(a));
  for (let i = 0; i < idx.length; i++) assert.ok(idx[i] >= 0, `锚点缺失：${anchors[i]}`);
  for (let i = 1; i < idx.length; i++) {
    assert.ok(idx[i] > idx[i - 1], `段序错误：${anchors[i - 1]} 应在 ${anchors[i]} 之前`);
  }
  /** 梗在命中之后、教学之前（原 persona 段内顺序） */
  assert.ok(t.indexOf('【梗】') > t.indexOf('【跟这会儿有关的事】'));
  assert.ok(t.indexOf(TEACH_REMINDER) > t.indexOf('【梗】'));
});

test('B31-7 动态段不重复稳定内容：不含人格正文/卡片提示/安全边界/记忆稳定段', () => {
  const t = turnVolatileContext(fullInput());
  for (const stableOnly of [
    '【她平时这么说话】', '<<card:', '就按上面那段人设的说话方式',
    '【你记得的事（通用）】', '例外只有 chat_look',
  ]) {
    assert.equal(t.includes(stableOnly), false, `稳定段内容不应出现在动态段：${stableOnly}`);
  }
  /** 只给空对象时仅剩默认标记契约（没有其它空段） */
  const empty = turnVolatileContext({});
  assert.ok(empty.startsWith('【回复里的标记】'), '默认只应有标记契约段');
  for (const h of ['你现在在 QQ 群', '你现在心情', '这一句是', '【发言方式】', '主人刚换了']) {
    assert.equal(empty.includes(h), false, `空输入不应产生空段：${h}`);
  }
});

test('B31-8 标记契约按 caps 裁剪：guest 无记忆标记、deny 收 retract、guild 无 quote/button、callerSystem 原样', () => {
  const base = fullInput().marker;
  const guest = turnMarkerContract({ ...base, canWriteFacts: false });
  assert.equal(guest.text.includes('<<remember:'), false, '非主人不教 remember');
  assert.equal(guest.text.includes('<<remember-here:'), false, '非主人不教 remember-here');
  assert.equal(guest.text.includes('<<mood:'), false, '非主人不教 mood');
  assert.equal(guest.source, 'builtin');

  const noRetract = turnMarkerContract({ ...base, denied: new Set(['qq_retract']) });
  assert.equal(noRetract.text.includes('<<retract>>'), false, '本轮 deny 收走 qq_retract 就不教');
  assert.ok(noRetract.text.includes('<<quote:'), '其余标记照常');

  const guild = turnMarkerContract({ ...base, kind: 'guild', picks: false });
  assert.equal(guild.text.includes('<<quote:'), false, '频道不教 quote');
  assert.equal(guild.text.includes('<<button:'), false, '频道不教 button');
  assert.equal(guild.text.includes('<<pick:'), false, 'picks=false 不教 pick');

  const caller = turnMarkerContract({ ...base, callerSystem: '调用方自己的契约正文' });
  assert.equal(caller.text, '调用方自己的契约正文');
  assert.equal(caller.source, 'caller');

  const legacy = turnMarkerContract({ ...base, canWriteFacts: false, picks: false, legacy: true });
  assert.equal(legacy.text, MARKER_CONTRACT, 'legacy 必须回到全量契约');
});

test('B31-9 发言方式按 denied/memoryWrite/开关裁剪，不教用不了的工具', () => {
  const base = fullInput().output;
  const guest = turnVolatileContext(fullInput({ output: { ...base, memoryWrite: false } }));
  assert.equal(guest.includes('memory_note'), false, 'guest 轮不教 memory_note');

  const deniedOut = turnVolatileContext(fullInput({ output: { ...base, denied: new Set(['qq_send']) } }));
  assert.equal(deniedOut.includes('【发言方式】\n你手上有这几个工具'), false, '收走 qq_send 整段发言方式不出现');

  const noFile = turnVolatileContext(fullInput({ output: { ...base, denied: new Set(['qq_send_file']) } }));
  assert.equal(noFile.includes('`qq_send_file`（发一个文件）'), false, '收走发文件就不教');
  assert.ok(noFile.includes('qq_send'), '分段发言仍教');

  const tts = turnVolatileContext(fullInput({ output: { ...base, ttsEnabled: true } }));
  assert.ok(tts.includes('<voice>'), 'tts 开着教语音写法');

  const longTask = turnVolatileContext(fullInput({ output: { ...base, longTaskHint: true, longTaskIdleText: '8 分钟' } }));
  assert.ok(longTask.includes('每 8 分钟'), '长程任务时长跟配置走');

  const noMounted = turnVolatileContext(fullInput({ output: { ...base, mounted: { ok: false } } }));
  assert.equal(noMounted.includes('【发言方式】'), false, '工具没挂上不注入发言方式');

  /** 与 buildOutputPrompt 输出逐字节一致（同一生成函数，未另抄文案） */
  const one = turnVolatileContext(fullInput({ sceneText: '', mood: {}, persona: {}, speaker: null, marker: {}, switchNoteText: '' }));
  const raw = buildOutputPrompt({
    mounted: base.mounted, denied: base.denied, registeredNames: base.registeredNames,
    deferredNames: base.deferredNames, ttsEnabled: base.ttsEnabled,
    longThinkHint: base.longThinkHint, longTaskHint: base.longTaskHint,
    longTaskIdleText: base.longTaskIdleText, memoryWrite: base.memoryWrite,
  });
  assert.ok(one.endsWith(raw), '动态段里的发言方式必须就是 buildOutputPrompt 的原样输出');
});

test('B31-10 speaker 为空：整段权限/好感/档位规则/订阅引用都不出现', () => {
  const t = turnVolatileContext(fullInput({ speaker: null }));
  assert.equal(t.includes('这一句是'), false);
  assert.equal(t.includes('权限：'), false);
  assert.equal(t.includes('好感 62'), false);
  assert.ok(t.includes('你现在在 QQ 群「测试群」里说话'), '其它段照常');
  /** 教学提醒为空时不产生空段 */
  const noTeach = turnVolatileContext(fullInput({ persona: { hits: [], memeHits: [], teachHint: '' } }));
  assert.equal(noTeach.includes('【现场教学】'), false);
  assert.equal(noTeach.includes('【跟这会儿有关的事】'), false);
  assert.equal(noTeach.includes('【梗】'), false);
});

test('B31-11 907 稳定说明门控：挂上且输出通道可用才给，且不重复完整工具细则', () => {
  assert.equal(qqToolsStablePrompt({ ok: true, names: ['qq_send', 'qq_close'] }, new Set()), QQ_TOOLS_STABLE_HINT);
  assert.equal(qqToolsStablePrompt({ ok: false }, new Set()), '');
  assert.equal(qqToolsStablePrompt(null, new Set()), '');
  assert.equal(qqToolsStablePrompt({ ok: true, names: ['qq_close'] }, new Set()), '', '缺 qq_send 不能注入');
  assert.equal(qqToolsStablePrompt({ ok: true, names: ['qq_send', 'qq_close'] }, new Set(['qq_send'])), '', '输出通道被收走不能注入');
  assert.equal(QQ_TOOLS_STABLE_HINT.includes('· 想说话就调'), false, '稳定说明不重复完整发言方式');
  assert.ok(QQ_TOOLS_STABLE_HINT.includes('说话要走工具'));
  assert.ok(QQ_TOOLS_STABLE_HINT.startsWith('【发言方式·摘要】\n'), '稳定段改为摘要标题，避免与详细段同名');
  assert.ok(QQ_TOOLS_STABLE_HINT.includes('见上文【发言方式】'), '摘要应指向上文完整发言方式');
  assert.equal(QQ_TOOLS_STABLE_HINT.includes('下方'), false, '方向不能写反（动态段在上文）');
  assert.equal(QQ_TOOLS_STABLE_HINT.includes('动态上下文'), false, '不得引用不存在的「动态上下文」分区');
});

/* ------------------------------------------------------------------ */
/* 12–16 接线：主轮顺序、legacy 分支、非主轮路径                         */
/* ------------------------------------------------------------------ */

test('B31-12 主轮注入顺序：speaker/turnScenes/restrict → memState → volatile → sentContext → turns.run', () => {
  const code = stripComments(HOST_TS);
  const hStart = code.indexOf('async function handleTurn(');
  const hEnd = code.indexOf('const rawReply = await turns.run(', hStart);
  assert.ok(hStart > 0 && hEnd > hStart, '找不到 handleTurn 主轮区');
  const slice = code.slice(hStart, hEnd);
  const marks = [
    ['speaker.set', slice.indexOf('speaker.set(sid, {')],
    ['turnScenes.set', slice.indexOf('turnScenes.set(chat.chatId, scene)')],
    ['restrictTurnTools', slice.indexOf('restrictTurnTools(agent, { mode, bucket, chatId: chat.chatId, personaTools, extraAllow: subExtraAllow })')],
    ['memState.set', slice.indexOf('memState.set(chat.chatId, { deep, hits')],
    ['memoryDynamic', slice.indexOf('const dyn = memoryDynamic(bucket, chat, text, true, text);')],
    ['volatileTurnText', slice.indexOf('const volatileText = volatileTurnText(agent, chat);')],
    ['sentContextBlock', slice.indexOf('const sentContextBlock') >= 0 ? slice.indexOf('const sentContextBlock') : slice.indexOf('const sentCtx = sentContextBlock(chat.chatId')],
    ['turns.run', slice.length],
  ];
  for (const [name, at] of marks) assert.ok(at > 0, `主轮缺少锚点：${name}`);
  for (let i = 1; i < marks.length; i++) {
    assert.ok(marks[i][1] > marks[i - 1][1], `${marks[i - 1][0]} 必须在 ${marks[i][0]} 之前`);
  }
  assert.ok(slice.includes('if (volatileText) text = `${volatileText}\\n\\n${text}`;'), 'volatile 必须 prepend 进 user 文本');
  assert.ok(slice.includes('text.endsWith(said)'), '发送者标签仍按原话尾部判断');
  assert.ok(slice.includes('text = text.slice(0, text.length - said.length) + tag + said;'), '标签仍贴在原话前');
  /** 最终 prepend 顺序：closing 最后 prepend 在最前，sentCtx 在 volatile 之前 */
  const iVol = slice.indexOf('const volatileText = volatileTurnText');
  const iSent = slice.indexOf('const sentCtx = sentContextBlock');
  /** 003：closeText 改经 closingTurnText 幂等门控，仍由 closeText 变量最后 prepend（语义不变） */
  const iClose = slice.indexOf('const closeText = closingTurnText(');
  assert.ok(iVol < iSent && iSent < iClose, 'prepend 顺序应为 volatile → sentCtx → closeText');
});

test('B31-13 freezeSystem:false 旧分支保持：memory 仍走 memoryText 全塞 context，动态段不受开关影响', () => {
  const code = stripComments(HOST_TS);
  assert.match(code, /cfg\.memory\?\.freezeSystem === false\s*\?\s*memoryText\(chat, null, \{ live: true \}, '', true\)\s*:\s*memoryStatic\(chat, null, \{ live: true \}\)/,
    'roost-memory context 的 freezeSystem 分支必须原样保留');
  assert.ok(code.includes('if (cfg.memory?.freezeSystem !== false) {'), 'onInbound 的 dyn 分支仍受 freezeSystem 控制');
  const iDyn = code.indexOf('if (cfg.memory?.freezeSystem !== false) {');
  const iVol = code.indexOf('const volatileText = volatileTurnText(agent, chat);');
  assert.ok(iVol > iDyn, 'volatileText 在 dyn 分支之后');
  const between = code.slice(iDyn, iVol);
  assert.ok(between.includes('const dyn = memoryDynamic(bucket, chat, text, true, text);'));
  /** volatileText 调用不在 freezeSystem 条件内：看它所在缩进（8 空格而非 10） */
  const line = code.split('\n').find((l) => l.includes('const volatileText = volatileTurnText(agent, chat);'));
  assert.equal(/^\s*/.exec(line)[0].length, 6, 'volatileText 应与 if 同级（不在 freezeSystem 分支里）');
});

test('B31-14 非主轮路径：speakup/nudge/reminder/consolidate/awake/selftest/task-review 都经同一 builder 注入', () => {
  const code = stripComments(HOST_TS);
  const expectations = [
    ['roost-speakup', 'kind: \'roost-speakup\'', 'withVolatileContext(agent, chat, prompt)'],
    ['roost-nudge', 'kind: \'roost-nudge\'', 'withVolatileContext(agent, chat, base)'],
    ['roost-reminder', 'kind: \'roost-reminder\'', 'withVolatileContext(agent, chat, text)'],
    ['roost-consolidate', '\'roost-consolidate\'', 'withVolatileContext(agent, chat, prompt)'],
    ['roost-awake', 'kind: \'roost-awake\'', 'withVolatileContext(agent, chat, prompt)'],
    ['roost-selftest', 'kind: \'roost-selftest\'', 'withVolatileContext(agent, chat,'],
    ['roost-task-review', 'kind: \'roost-task-review\'', 'withVolatileContext(agent, chat, reviewPrompt)'],
  ];
  for (const [source, anchor, call] of expectations) {
    const i = code.indexOf(anchor);
    assert.ok(i > 0, `找不到 ${source} 调用点`);
    const around = code.slice(Math.max(0, i - 500), i + 120);
    assert.ok(around.includes(call), `${source} 必须经 withVolatileContext 注入当轮动态段`);
  }
  /** 系统轮 / 扩展独立会话不 mount，不挂 roost context，也不应硬塞 QQ 动态段 */
  const sysIdx = code.indexOf("kind: 'roost-ext-system'");
  assert.ok(sysIdx > 0);
  assert.equal(code.slice(sysIdx - 300, sysIdx).includes('withVolatileContext'), false, 'systemTurn 不 mount，无 QQ 动态段');
  const extIdx = code.indexOf("kind: 'roost-ext-agent'");
  assert.ok(extIdx > 0);
  assert.equal(code.slice(extIdx - 300, extIdx).includes('withVolatileContext'), false, '独立扩展会话无 QQ 动态段');
});

test('B31-15 行为：真实宿主 mount 后 context 文本不因 mood/persona 文件变化而抖（稳定段不看易变态）', async () => {
  const h = await bootHost();
  try {
    const by = new Map(h.registered.map((c) => [c.name, c]));
    const before = new Map([...by].map(([n, c]) => [n, String(c.text() ?? '')]));
    /** 改 mood.json 与 config 里的亲和/人格开关：稳定 context 不应因此变化 */
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(h.dir, 'data', 'mood.json'), JSON.stringify({
      valence: -0.8, energy: 0.2, sociability: 0.1, updatedAt: Date.now(), reasonAt: 0, reason: '',
    }), 'utf8');
    writeFileSync(join(h.dir, 'data', 'config.json'), JSON.stringify({
      mood: { effects: true }, affinity: { inject: true },
    }), 'utf8');
    const after = new Map([...by].map(([n, c]) => [n, String(c.text() ?? '')]));
    for (const [name, text] of before) {
      assert.equal(after.get(name), text, `${name} context 不应因心情/配置变化而变（否则整份快照重发）`);
    }
  } finally {
    h.done();
  }
});

test('B31-16 行为：动态段随说话人/场景/命中/切换提示变化，且稳定正文不重复', () => {
  const owner = turnVolatileContext(fullInput());
  const member = turnVolatileContext(fullInput({
    speaker: {
      payload: { sender: { id: 'u2', name: '路人甲' } },
      bucket: 'member',
      affinityLine: '',
      subscriptionQuoteLine: '',
    },
    marker: { ...fullInput().marker, canWriteFacts: false },
    output: { ...fullInput().output, memoryWrite: false },
    persona: { hits: [], memeHits: [], teachHint: '' },
    switchNoteText: '',
  }));
  assert.notEqual(owner, member, '换人/命中/切换提示必须让动态段不同');
  assert.ok(owner.includes('小明'));
  assert.ok(member.includes('路人甲'));
  assert.ok(member.includes('普通群成员'));
  assert.equal(member.includes('<<remember:'), false);
  assert.equal(member.includes('memory_note'), false);
  assert.equal(member.includes('主人刚换了说话方式'), false);
  /** 动态段总长度可控（不是把整份 5KB 快照塞进 user） */
  assert.ok(owner.length < 6000, `动态段异常偏大：${owner.length}`);
});
