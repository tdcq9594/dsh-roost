/**
 * 任务 024：频道 / 私信会话键（sessionKey）与人格映射键（原始 chatId）不一致修复测试。
 *
 * 真实分裂样本：
 *   · 频道：原始 chatId = 'CH-SUB-1'，sessionKey = 'guild:G1'（channel 模式为 guild:G1:ch:CH-SUB-1）；
 *   · 频道私信：原始 chatId = 'DMS-SESSION-9'（createDms 会话 id），sessionKey = 'dm:U1'；
 *   · 普通 QQ 群：chatId === sessionKey（对照组，行为不变）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import {
  createSessions, chatSessionKey, chatIdFromSessionKey, resolveSessionChatKeys,
} from '../src/sessions.js';
import { pickPersonaId, nextByChatWithKeys } from '../src/personas.js';
import { createExtPersona } from '../src/ext-persona.js';
import {
  personaSwitchResetTarget, runExtPersonaSwitch, pickSessionPersonaId,
} from '../src/host.js';

const noop = () => () => {};
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

function rmDir(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
}

function mkDir(tag) {
  return mkdtempSync(join(tmpdir(), `roost-024-${tag}-`));
}

/** 起一个真实 host（路由表 + 临时数据目录），跳过收消息 TCP 服务 */
async function bootHost({ cfg = {}, sessions = {} } = {}) {
  const dir = mkDir('host');
  mkdirSync(join(dir, 'personas'), { recursive: true });
  for (const id of ['default', 'teacher', 'snarky']) {
    writeFileSync(join(dir, 'personas', `${id}.md`), `---\nlabel: ${id}\n---\n\n## 性格\n${id} 的语气。\n`, 'utf8');
  }
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg), 'utf8');
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify({ chats: sessions }), 'utf8');
  process.env.DSH_ROOST_DATA = dir;
  const routes = new Map();
  const fakeCtx = {
    agents: { get: () => null, list: () => [], create: async () => ({ id: 'a', ctx: {} }) },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: noop },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
    config: {},
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    effect: (cb, label) => {
      if (String(label).includes('收消息服务')) return noop;
      const off = cb();
      return typeof off === 'function' ? off : noop;
    },
    on: () => noop,
  };
  const url = new URL('../src/host.js', import.meta.url);
  url.searchParams.set('t', String(Date.now()) + Math.random());
  const host = await import(url.href);
  const off = host.apply(fakeCtx);
  const call = async (path, { method = 'GET', body = null } = {}) => {
    const handler = routes.get('/roost/api' + path.split('?')[0]);
    if (!handler) throw new Error(`路由没注册：${path}`);
    const chunks = [];
    const res = new Writable({ write(c, e, cb) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, e)); cb(); } });
    res.statusCode = 0;
    res.setHeader = () => {};
    res.writeHead = (code) => { res.statusCode = code; return res; };
    const req = {
      url: path, method,
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin' },
      [Symbol.asyncIterator]: async function* () { if (body) yield Buffer.from(JSON.stringify(body)); },
    };
    await handler(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    const raw = Buffer.concat(chunks);
    return { status: res.statusCode, json: raw.length ? JSON.parse(raw.toString('utf8')) : null };
  };
  return {
    dir, call, off,
    readSessions: () => JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8')).chats || {},
    readCfg: () => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')),
  };
}

async function closeHost(h) {
  try { h.off?.(); } catch {}
  delete process.env.DSH_ROOST_DATA;
  rmDir(h.dir);
}

function seedDualSessions(withOrigin = true) {
  return {
    'guild:G1': {
      sessionId: 'sess-guild-OLD', preset: 'roost-guild', title: '测试频道', kind: 'guild', at: 1,
      ...(withOrigin ? { originChatId: 'CH-SUB-1' } : {}),
    },
    'dm:U1': {
      sessionId: 'sess-dm-OLD', preset: 'roost-private', title: '私信', kind: 'dm', at: 1,
      ...(withOrigin ? { originChatId: 'DMS-SESSION-9' } : {}),
    },
  };
}

test('纯函数：chatIdFromSessionKey / resolveSessionChatKeys 双向解析（guild、dm、channel 模式、普通群）', () => {
  assert.equal(chatSessionKey({ chatId: 'CH-SUB-1', sessionKey: 'guild:G1' }), 'guild:G1');
  assert.equal(chatIdFromSessionKey('guild:G1:ch:CH-SUB-1'), 'CH-SUB-1');
  assert.equal(chatIdFromSessionKey('guild:G1'), '');
  assert.equal(chatIdFromSessionKey('dm:U1'), '');

  const entries = [
    { chatId: 'guild:G1', sessionKey: 'guild:G1', originChatId: 'CH-SUB-1' },
    { chatId: 'dm:U1', sessionKey: 'dm:U1', originChatId: 'DMS-SESSION-9' },
    { chatId: 'GROUP-OPENID-1', sessionKey: 'GROUP-OPENID-1' },
  ];
  assert.deepEqual(resolveSessionChatKeys('guild:G1', { entries }), { chatId: 'CH-SUB-1', sessionKey: 'guild:G1' });
  assert.deepEqual(resolveSessionChatKeys('CH-SUB-1', { entries }), { chatId: 'CH-SUB-1', sessionKey: 'guild:G1' });
  assert.deepEqual(resolveSessionChatKeys('dm:U1', { entries }), { chatId: 'DMS-SESSION-9', sessionKey: 'dm:U1' });
  assert.deepEqual(resolveSessionChatKeys('DMS-SESSION-9', { entries }), { chatId: 'DMS-SESSION-9', sessionKey: 'dm:U1' });
  assert.deepEqual(resolveSessionChatKeys('GROUP-OPENID-1', { entries }), { chatId: 'GROUP-OPENID-1', sessionKey: 'GROUP-OPENID-1' });

  /** links 内存映射来源（entry 尚未写 originChatId 也能双向解析） */
  const links = new Map([['guild:G1', 'CH-SUB-1'], ['dm:U1', 'DMS-SESSION-9']]);
  assert.deepEqual(resolveSessionChatKeys('guild:G1', { links }), { chatId: 'CH-SUB-1', sessionKey: 'guild:G1' });
  assert.deepEqual(resolveSessionChatKeys('CH-SUB-1', { links }), { chatId: 'CH-SUB-1', sessionKey: 'guild:G1' });
  assert.deepEqual(resolveSessionChatKeys('DMS-SESSION-9', { links }), { chatId: 'DMS-SESSION-9', sessionKey: 'dm:U1' });

  /** channel 模式直接从键名推 channelId；旧盘无 origin 时回退原键 */
  assert.deepEqual(
    resolveSessionChatKeys('guild:G1:ch:CH-SUB-1', {}),
    { chatId: 'CH-SUB-1', sessionKey: 'guild:G1:ch:CH-SUB-1' },
  );
  assert.deepEqual(resolveSessionChatKeys('guild:G1', {}), { chatId: 'guild:G1', sessionKey: 'guild:G1' });
  assert.deepEqual(resolveSessionChatKeys('', {}), { chatId: '', sessionKey: '' });
});

test('纯函数：pickPersonaId sessionKey 回退优先级与 nextByChatWithKeys 写迁移/双键删/原型安全', () => {
  const persona = {
    current: 'default',
    bySender: { U2: 'snarky' },
    byChat: { 'guild:G1': 'legacy-p', 'CH-SUB-1': 'canonical-p' },
  };
  assert.equal(pickPersonaId({ persona, chatId: 'CH-SUB-1', sessionKey: 'guild:G1' }), 'canonical-p', '原始 chatId 优先于旧 sessionKey 键');
  assert.equal(
    pickPersonaId({ persona: { current: 'default', byChat: { 'guild:G1': 'legacy-p' } }, chatId: 'CH-SUB-1', sessionKey: 'guild:G1' }),
    'legacy-p', '旧 sessionKey 键仍能回退命中',
  );
  assert.equal(pickPersonaId({ persona, chatId: 'CH-SUB-1', sessionKey: 'guild:G1', senderId: 'U2' }), 'snarky', 'bySender 仍优先');
  assert.equal(pickPersonaId({ persona, chatId: 'CH-SUB-1', sessionKey: 'guild:G1', senderId: 'U2', runtimePick: 'rt' }), 'rt', 'runtimePick 仍最高');
  assert.equal(pickPersonaId({ persona: { current: 'default' }, chatId: 'g', sessionKey: 'guild:g' }), 'default', '未命中回全局');

  const orig = { 'guild:G1': 'old', keep: 'x' };
  const migrated = nextByChatWithKeys(orig, { personaKey: 'CH-SUB-1', sessionKey: 'guild:G1' }, 'teacher');
  assert.deepEqual(migrated, { keep: 'x', 'CH-SUB-1': 'teacher' }, '写入 canonical 键并清旧 sessionKey 键');
  assert.deepEqual(orig, { 'guild:G1': 'old', keep: 'x' }, '不改原对象');
  assert.deepEqual(
    nextByChatWithKeys({ 'guild:G1': 'a', 'CH-SUB-1': 'b', other: 'c' }, { personaKey: 'CH-SUB-1', sessionKey: 'guild:G1' }, ''),
    { other: 'c' }, '删除时同时清两键',
  );
  const safe = nextByChatWithKeys({}, { personaKey: '__proto__', sessionKey: 'constructor' }, 'teacher');
  assert.equal({}.teacher, undefined, '不污染 Object.prototype');
  assert.equal(Object.prototype.hasOwnProperty.call(safe, '__proto__'), true, 'own 属性写入不走原型 setter');
});

test('sessions 存储：originChatId 落盘、set 不传保留、patch 补登、普通群形状不变', () => {
  const dir = mkDir('store');
  try {
    const s = createSessions({ dataDir: dir });
    s.set('guild:G1', 'sess-1', { preset: 'roost-guild', title: '频道', kind: 'guild', originChatId: 'CH-SUB-1' });
    assert.equal(s.getEntry('guild:G1').originChatId, 'CH-SUB-1');
    s.set('guild:G1', 'sess-2', { preset: 'roost-guild', title: '频道', kind: 'guild' });
    assert.equal(s.getEntry('guild:G1').originChatId, 'CH-SUB-1', '再次 set 未传 originChatId 时保留原值');
    assert.equal(s.patch('dm:U1', { originChatId: 'DMS-1' }), false, '不存在的行 patch 不凭空建行');
    s.set('dm:U1', 'sess-dm', { title: '私', kind: 'dm' });
    assert.equal(s.patch('dm:U1', { originChatId: 'DMS-SESSION-9' }), true);
    assert.equal(s.getEntry('dm:U1').originChatId, 'DMS-SESSION-9');

    s.set('GROUP-1', 'sess-g', { title: '普通群', kind: 'group', originChatId: 'GROUP-1' });
    assert.equal('originChatId' in s.getEntry('GROUP-1'), false, 'chatId===sessionKey 时不写冗余 originChatId');

    const reopened = createSessions({ dataDir: dir });
    assert.equal(reopened.getEntry('guild:G1').originChatId, 'CH-SUB-1');
    assert.equal(reopened.getEntry('dm:U1').originChatId, 'DMS-SESSION-9');
  } finally { rmDir(dir); }
});

test('判定与扩展收尾：personaSwitchResetTarget 认 sessionKey；runExtPersonaSwitch 键分离', () => {
  assert.equal(
    personaSwitchResetTarget({ enabled: true, chatId: 'CH-SUB-1', sessionKey: 'guild:G1', prevPersona: 'a', nextPersona: 'b' }),
    'guild:G1', '传了 sessionKey 就返回存储键而不是人格 chatId',
  );
  assert.equal(
    personaSwitchResetTarget({ enabled: false, chatId: 'CH-SUB-1', sessionKey: 'guild:G1', prevPersona: 'a', nextPersona: 'b' }),
    '',
  );

  const keywordPick = new Map([['CH-SUB-1', 'snarky']]);
  const keywordNote = new Map();
  const resets = [];
  const links = new Map([['guild:G1', 'CH-SUB-1']]);
  const args = {
    prevCfg: { persona: { current: 'default', byChat: {} } },
    cfg: { persona: { current: 'default', byChat: { 'CH-SUB-1': 'teacher' }, switchNewSession: true } },
    keywordPick, keywordNote,
    resolveKeys: (k) => resolveSessionChatKeys(k, { links }),
    switchEnabled: true, resetSession: (pk, sk) => resets.push([pk, sk]),
  };
  /** 旧临时选择 snarky 也算旧人格；清掉后 next=teacher 变了，且开关开 → 重置 sessionKey */
  const r = runExtPersonaSwitch(args, 'CH-SUB-1', 'teacher');
  assert.equal(r.target, 'guild:G1');
  assert.equal(r.prevId, 'snarky');
  assert.equal(r.nextId, 'teacher');
  assert.deepEqual(resets, [['CH-SUB-1', 'guild:G1']], 'resetSession 第一参 personaKey，第二参存储 sessionKey');
  assert.equal(keywordPick.has('CH-SUB-1'), false);
  assert.equal(keywordNote.get('CH-SUB-1'), '说话方式刚换成「teacher」，从这一轮起按新的来，别延续之前的语气。');

  /** 开关关闭：不重置 */
  resets.length = 0;
  keywordPick.set('CH-SUB-1', 'snarky');
  const offRes = runExtPersonaSwitch({ ...args, switchEnabled: false }, 'CH-SUB-1', 'teacher');
  assert.equal(offRes.target, '');
  assert.deepEqual(resets, []);
});

test('真实 host 面板链路（已知 originChatId）：/chats → use/unuse 传 sessionKey，byChat 写原始 chatId，开关关/开各归其位', async () => {
  /** 开关默认关：人格写入原始 chatId 并生效，会话不重置 */
  const h1 = await bootHost({
    cfg: { persona: { current: 'default', byChat: {} } },
    sessions: seedDualSessions(true),
  });
  try {
    const chats = (await h1.call('/chats')).json.chats;
    const gRow = chats.find((c) => c.chatId === 'guild:G1');
    const dRow = chats.find((c) => c.chatId === 'dm:U1');
    assert.ok(gRow && dRow);
    assert.equal(gRow.sessionKey, 'guild:G1');
    assert.equal(gRow.originChatId, 'CH-SUB-1', '/chats 附带原始 chatId');
    assert.equal(dRow.originChatId, 'DMS-SESSION-9');

    const r = await h1.call('/personas/use', { method: 'POST', body: { id: 'teacher', chatId: gRow.chatId } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.byChat, { 'CH-SUB-1': 'teacher' }, 'byChat 只写原始 chatId，不写 sessionKey');
    assert.equal(h1.readSessions()['guild:G1'].sessionId, 'sess-guild-OLD', '开关默认关：不清会话');
    assert.equal(pickPersonaId({ persona: { current: 'default', byChat: r.json.byChat }, chatId: 'CH-SUB-1', sessionKey: 'guild:G1' }), 'teacher');

    const rd = await h1.call('/personas/use', { method: 'POST', body: { id: 'snarky', chatId: dRow.chatId } });
    assert.equal(rd.json.byChat['DMS-SESSION-9'], 'snarky');
    assert.equal(h1.readSessions()['dm:U1'].sessionId, 'sess-dm-OLD');

    const u = await h1.call('/personas/unuse', { method: 'POST', body: { chatId: gRow.chatId } });
    assert.deepEqual(u.json.byChat, { 'DMS-SESSION-9': 'snarky' }, 'unuse 传 sessionKey 也能删掉原始 chatId 键');
  } finally { await closeHost(h1); }

  /** 开关开启：清对应 sessionKey 会话；原始 chatId 入参同样能清；同人格 no-op 不重置 */
  const h2 = await bootHost({
    cfg: { persona: { current: 'default', byChat: {}, switchNewSession: true } },
    sessions: seedDualSessions(true),
  });
  try {
    const useG = await h2.call('/personas/use', { method: 'POST', body: { id: 'teacher', chatId: 'guild:G1' } });
    assert.deepEqual(useG.json.byChat, { 'CH-SUB-1': 'teacher' });
    let s = h2.readSessions();
    assert.equal(s['guild:G1'].sessionId, '', 'sessionKey 入参清到 guild:G1 会话');
    assert.equal(s['guild:G1'].originChatId, 'CH-SUB-1', '重置后仍保留 originChatId 供后续解析');
    assert.equal(s['dm:U1'].sessionId, 'sess-dm-OLD', '不误清其它会话');

    /** 原始 chatId 入参（扩展/API 直传 channel id / DMS id）：人格生效且会话也清到 */
    const useRawDm = await h2.call('/personas/use', { method: 'POST', body: { id: 'teacher', chatId: 'DMS-SESSION-9' } });
    assert.equal(useRawDm.json.byChat['DMS-SESSION-9'], 'teacher');
    s = h2.readSessions();
    assert.equal(s['dm:U1'].sessionId, '', '原始 chatId 入参也能清到 dm:U1 会话');

    /** 同人格 no-op：byChat 是 canonical 键、传 sessionKey 入参，prev===next 不重置已存在的非空会话 */
    const hNoOp = await bootHost({
      cfg: { persona: { current: 'default', byChat: { 'CH-SUB-1': 'teacher' }, switchNewSession: true } },
      sessions: { ...seedDualSessions(true), 'guild:G1': { ...seedDualSessions(true)['guild:G1'], sessionId: 'sess-guild-NEW' } },
    });
    try {
      await hNoOp.call('/personas/use', { method: 'POST', body: { id: 'teacher', chatId: 'guild:G1' } });
      assert.equal(hNoOp.readSessions()['guild:G1'].sessionId, 'sess-guild-NEW', '已开新会话后再指定同一人格不重置');
    } finally { await closeHost(hNoOp); }
  } finally { await closeHost(h2); }
});

test('真实 host：同人格 no-op 在双键分离下不误重置；unuse 传原始 chatId 同时清旧键并按开关重置', async () => {
  const h = await bootHost({
    cfg: {
      persona: { current: 'default', byChat: { 'CH-SUB-1': 'teacher', 'dm:U1': 'legacy-dm' }, switchNewSession: true },
    },
    sessions: seedDualSessions(true),
  });
  try {
    /** byChat 同时存在 canonical 与旧键：use 写 canonical 并迁移删旧键；先塞个非空 sessionId 测 no-op */
    const useSame = await h.call('/personas/use', { method: 'POST', body: { id: 'teacher', chatId: 'guild:G1' } });
    assert.equal(useSame.json.byChat['CH-SUB-1'], 'teacher');
    assert.equal('guild:G1' in useSame.json.byChat, false, '旧 sessionKey 键被清理迁移');
    assert.equal(h.readSessions()['guild:G1'].sessionId, 'sess-guild-OLD', '同人格 no-op 不重置会话');

    /** dm 的 byChat 只写了旧 sessionKey 键 'dm:U1'，unuse 传原始 chatId 也能命中旧人格并清两键 */
    const unDm = await h.call('/personas/unuse', { method: 'POST', body: { chatId: 'DMS-SESSION-9' } });
    assert.equal('dm:U1' in unDm.json.byChat, false, '旧 sessionKey 键 unuse 被清');
    assert.equal('DMS-SESSION-9' in unDm.json.byChat, false);
    assert.equal(h.readSessions()['dm:U1'].sessionId, '', '旧 sessionKey 键人格被取消回 default，会话重置');
  } finally { await closeHost(h); }
});

test('真实 host：旧盘无 originChatId 时回退键仍能生效人格，且旧 byChat[sessionKey] 读取回退不被 canonical 漏读', async () => {
  const h = await bootHost({
    cfg: { persona: { current: 'default', byChat: {}, switchNewSession: true } },
    sessions: seedDualSessions(false),
  });
  try {
    /** 旧 sessions.json 无 originChatId：面板传 guild:G1，写回退键 guild:G1、重置 guild:G1 会话 */
    const r = await h.call('/personas/use', { method: 'POST', body: { id: 'teacher', chatId: 'guild:G1' } });
    assert.deepEqual(r.json.byChat, { 'guild:G1': 'teacher' });
    assert.equal(h.readSessions()['guild:G1'].sessionId, '', '存储键始终命中');
    /** 下一轮入站 personaCfgFor 传 {chatId, sessionKey}：回退 byChat[sessionKey] 读到 teacher */
    assert.equal(
      pickPersonaId({ persona: { current: 'default', byChat: r.json.byChat }, chatId: 'CH-SUB-1', sessionKey: 'guild:G1' }),
      'teacher', '入站 personaCfgFor 用 sessionKey 回退后人格真实生效',
    );
    /** canonical 键与旧键并存时 canonical 优先 */
    assert.equal(
      pickPersonaId({ persona: { current: 'default', byChat: { ...r.json.byChat, 'CH-SUB-1': 'snarky' } }, chatId: 'CH-SUB-1', sessionKey: 'guild:G1' }),
      'snarky',
    );
  } finally { await closeHost(h); }
});

test('真实 host：旧配置已有 byChat[sessionKey] 时，同人格判定用回退读到的实际人格，不误判 no-op 或误重置', async () => {
  /** byChat 旧键已是 teacher：再 use teacher（传 sessionKey）prev 应回退读到 teacher → no-op 不重置 */
  const h = await bootHost({
    cfg: { persona: { current: 'default', byChat: { 'guild:G1': 'teacher' }, switchNewSession: true } },
    sessions: seedDualSessions(true),
  });
  try {
    const r = await h.call('/personas/use', { method: 'POST', body: { id: 'teacher', chatId: 'guild:G1' } });
    assert.deepEqual(r.json.byChat, { 'CH-SUB-1': 'teacher' }, '写入迁移到 canonical 原始 chatId 键');
    assert.equal(h.readSessions()['guild:G1'].sessionId, 'sess-guild-OLD', '实际人格未变（legacy teacher → teacher），不重置');
  } finally { await closeHost(h); }
});

function seedStoreRows(store, rows) {
  for (const [k, v] of Object.entries(rows)) {
    store.set(k, v.sessionId, { preset: v.preset, title: v.title, kind: v.kind, originChatId: v.originChatId });
  }
}

function storeEntryRows(store) {
  return store.list().map((r) => ({ chatId: r.chatId, sessionKey: r.chatId, originChatId: r.originChatId || '' }));
}

function clearLiveStoreKey(store, key) {
  const e = store.getEntry(key);
  if (!e) return;
  if (!e.sessionId) return;
  store.set(key, '', { preset: e.preset, title: e.title, kind: e.kind, originChatId: e.originChatId });
}

function resetExtTestSessions(store, personaKey, sk, resolveKeys) {
  const pair = resolveKeys(sk || personaKey);
  for (const key of [personaKey, sk, pair.chatId, pair.sessionKey].filter(Boolean)) clearLiveStoreKey(store, key);
}

/** 真实 createExtPersona + 真实 runExtPersonaSwitch + 真 sessions.json 存储的扩展链路 harness */
function makeExtChain(switchOn) {
  const dir = mkDir('ext');
  const store = createSessions({ dataDir: dir });
  seedStoreRows(store, seedDualSessions(true));
  let cfg = { persona: { current: 'default', byChat: {}, switchNewSession: switchOn }, model: { default: {}, byChat: {} } };
  let prevCfg = null;
  const resolveKeys = (k) => resolveSessionChatKeys(k, { entries: storeEntryRows(store) });
  const keywordPick = new Map();
  const keywordNote = new Map();
  const api = createExtPersona({
    personas: { list: () => [{ id: 'default', label: 'default' }, { id: 'teacher', label: 'teacher' }], save() {} },
    cfgOf: () => cfg,
    loadDiskCfg: () => structuredClone(cfg),
    saveCfg: (next) => { prevCfg = structuredClone(cfg); cfg = structuredClone(next); return cfg; },
    resolveKeys,
    onSwitched: ({ chatId, label }) => {
      runExtPersonaSwitch({
        prevCfg: prevCfg || {}, cfg, keywordPick, keywordNote, resolveKeys,
        switchEnabled: cfg.persona.switchNewSession === true,
        resetSession: (pk, s) => resetExtTestSessions(store, pk, s, resolveKeys),
      }, chatId, label);
    },
  });
  return { dir, store, api, keywordNote };
}

const EXT_CASES = [
  { switchOn: false, label: '开关关 / 原始 chatId 入参', input: 'CH-SUB-1', wantSid: 'sess-guild-OLD', wantDmSid: 'sess-dm-OLD' },
  { switchOn: true, label: '开关开 / 原始 chatId 入参', input: 'CH-SUB-1', wantSid: '', wantDmSid: '' },
  { switchOn: false, label: '开关关 / sessionKey 入参', input: 'guild:G1', wantSid: 'sess-guild-OLD', wantDmSid: 'sess-dm-OLD' },
  { switchOn: true, label: '开关开 / sessionKey 入参', input: 'guild:G1', wantSid: '', wantDmSid: '' },
];

for (const c of EXT_CASES) {
  test(`扩展 session.configure 全链路（createExtPersona + runExtPersonaSwitch）：${c.label}`, async (t) => {
    const h = makeExtChain(c.switchOn);
    t.after(() => rmDir(h.dir));
    const res = await h.api['session.configure']({ body: { chatId: c.input, persona: 'teacher' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.persona.byChat['CH-SUB-1'], 'teacher', 'byChat 写 canonical 原始 chatId');
    assert.equal('guild:G1' in res.body.persona.byChat, false, 'byChat 不写 sessionKey');
    assert.equal(res.body.persona.effective, 'teacher', '返回的 effective 正确');
    assert.equal(h.store.getEntry('guild:G1').sessionId, c.wantSid, `guild:G1 会话重置符合开关预期（switchOn=${c.switchOn}）`);
    assert.equal(h.store.getEntry('dm:U1').sessionId, 'sess-dm-OLD', '其它会话不受影响');
    assert.equal(h.keywordNote.has('CH-SUB-1'), true, '切换提示记到原始 chatId');

    /** DM 原始 chatId + model，再 clear guild（sessionKey 入参）验证不串键 */
    const rDm = await h.api['session.configure']({ body: { chatId: 'DMS-SESSION-9', persona: 'teacher', model: { provider: 'p', model: 'm' } } });
    assert.equal(rDm.body.persona.byChat['DMS-SESSION-9'], 'teacher');
    assert.equal(rDm.body.model.byChat['DMS-SESSION-9'].model, 'm');
    assert.equal(h.store.getEntry('dm:U1').sessionId, c.wantDmSid);

    const cleared = await h.api['session.configure']({ body: { chatId: 'guild:G1', clear: ['persona', 'model'] } });
    assert.deepEqual(cleared.body.persona.byChat, { 'DMS-SESSION-9': 'teacher' }, 'clear guild 传 sessionKey 只清 guild、保留 dm');
    assert.deepEqual(cleared.body.model.byChat, { 'DMS-SESSION-9': { provider: 'p', model: 'm' } }, 'clear guild model 不误清 dm model');
  });
}

test('扩展 session.configure 兼容：未传 resolveKeys 时保持旧行为与 onSwitched 精确四键契约', async () => {
  let cfg = { persona: { current: 'default', byChat: {} } };
  const switched = [];
  const api = createExtPersona({
    personas: { list: () => [{ id: 'cat', label: 'cat' }], save() {} },
    cfgOf: () => cfg,
    loadDiskCfg: () => structuredClone(cfg),
    saveCfg: (n) => { cfg = structuredClone(n); return cfg; },
    onSwitched: (info) => switched.push(info),
  });
  const r = await api['session.configure']({ body: { persona: 'cat' } });
  assert.equal(r.status, 200);
  assert.deepEqual(switched, [{ id: 'cat', chatId: '', senderId: '', label: 'cat' }], 'onSwitched 负载键集合不变');
  assert.equal(pickSessionPersonaId(cfg.persona, new Map(), 'any'), 'cat');
});
