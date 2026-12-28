/**
 * 217 · 群印象防过期回写 + 按群自动整理开关。
 *
 * 覆盖：
 *   · 行内 autoUpdate（缺省跟随全局 / true / false / null 删键）与 editRevision 递增；
 *   · save(source:'auto') 的 autoUpdate 门与 expectRevision 版本校验（stale 不写不重建）；
 *   · clear 保留空行 + disableAuto；旧数据/脏值读盘归一；
 *   · consolidate 调模型前取 revisionOf 并透传 expectRevision（生成期间手改 → 作废）；
 *   · host 路由 chatprofile.save/clear、memory 快照字段、记忆审核 chat.save 回合快照校验；
 *   · 面板群印象卡三态开关 / 清空确认复选 / 空行展示（源码契约）。
 */
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolScope } from './d2-tool-scope.js';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createGroupChatProfiles } from '../src/group-chat-profile.js';
import { createJournal } from '../src/journal.js';
import { createMemory } from '../src/memory.js';
import { createConsolidate, yesterdayOf } from '../src/consolidate.js';

const noop = () => {};
const noopOff = () => noop;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fresh(seed = [], clock = { t: 1700000000000 }) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-chat217-'));
  const file = join(dir, 'chat-profiles.json');
  writeFileSync(file, JSON.stringify(seed), 'utf8');
  const raw = () => {
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return []; }
  };
  return {
    file, raw, clock,
    store: () => createGroupChatProfiles({ file, now: () => clock.t }),
    done: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

/* ---------------- 1. 按群关闭自动整理 ---------------- */

test('217-1：autoUpdate:false → save(source:auto) 跳过且不写盘/不改 at/revision', () => {
  const f = fresh();
  try {
    const p = f.store();
    p.save('g1', { vibe: '旧气氛', topics: '旧话题', impression: '旧印象' });
    p.save('g1', { autoUpdate: false });
    const before = { ...p.get('g1') };
    f.clock.t = 1700000009000;
    const r = p.save('g1', { vibe: '新气氛', topics: '新话题', impression: '新印象' }, { source: 'auto' });
    assert.equal(r.ok, false);
    assert.equal(r.message, '本群已关闭自动整理');
    assert.deepEqual(r.skipped, []);
    const row = p.get('g1');
    assert.equal(row.vibe, '旧气氛');
    assert.equal(row.topics, '旧话题');
    assert.equal(row.impression, '旧印象');
    assert.equal(row.at, before.at, 'at 不变');
    assert.equal(row.editRevision, before.editRevision, 'revision 不变');
    assert.equal(row.autoUpdate, false);
  } finally { f.done(); }
});

test('217-2：缺省/true 自动可写；切回跟随全局或 unlock 后可再写', () => {
  const f = fresh();
  try {
    const p = f.store();
    /** 缺省（无行）→ 自动写入正常 */
    const r1 = p.save('g1', { vibe: '自动气氛' }, { source: 'auto' });
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.written, ['vibe']);
    assert.equal(p.get('g1').vibe, '自动气氛');

    /** 显式 true → 自动写入正常 */
    p.save('g2', { autoUpdate: true });
    const r2 = p.save('g2', { topics: '自动话题' }, { source: 'auto' });
    assert.equal(r2.ok, true);
    assert.equal(p.get('g2').topics, '自动话题');

    /** 先关闭再切回跟随全局（null）→ 自动恢复 */
    p.save('g2', { autoUpdate: false });
    assert.equal(p.save('g2', { impression: '跳过' }, { source: 'auto' }).ok, false);
    p.save('g2', { autoUpdate: null });
    assert.equal(p.save('g2', { impression: '恢复' }, { source: 'auto' }).ok, true);
    assert.equal(p.get('g2').impression, '恢复');

    /** 三栏全锁 → 自动跳过；unlock 后可再写 */
    p.save('g3', { vibe: '手改', topics: '手改', impression: '手改' });
    assert.equal(p.save('g3', { vibe: '自动' }, { source: 'auto' }).ok, false);
    assert.equal(p.unlock('g3').ok, true);
    const r3 = p.save('g3', { vibe: '解锁后自动' }, { source: 'auto' });
    assert.equal(r3.ok, true);
    assert.equal(p.get('g3').vibe, '解锁后自动');
  } finally { f.done(); }
});

/* ---------------- 2. editRevision 递增 ---------------- */

test('217-3：manual / unlock / auto 成功写入均使 editRevision+1', () => {
  const f = fresh();
  try {
    const p = f.store();
    p.save('g1', { vibe: 'v1' });
    assert.equal(p.get('g1').editRevision, 1, 'manual 新建 +1');
    p.save('g1', { topics: 't1' });
    assert.equal(p.get('g1').editRevision, 2, 'manual 更新 +1');
    p.save('g1', { autoUpdate: false });
    assert.equal(p.get('g1').editRevision, 3, '切换开关 +1');

    /** 当前锁住 vibe/topics；unlock 实际变更 +1 */
    assert.equal(p.unlock('g1', ['vibe']).ok, true);
    assert.equal(p.get('g1').editRevision, 4, 'unlock +1');
    /** unlock 无实际变更不递增 */
    assert.equal(p.unlock('g1', ['vibe']).ok, true);
    assert.equal(p.get('g1').editRevision, 4, '无变更 unlock 不 +1');

    p.save('g1', { autoUpdate: null });
    assert.equal(p.get('g1').editRevision, 5, '删开关键 +1');
    const auto = p.save('g1', { vibe: 'auto-v' }, { source: 'auto' });
    assert.equal(auto.ok, true);
    assert.equal(p.get('g1').editRevision, 6, 'auto 成功 +1');
  } finally { f.done(); }
});

/* ---------------- 3. expectRevision stale 作废 ---------------- */

test('217-4：expectRevision 与当前不符 → stale，不写盘、不重建、不改 at/revision', () => {
  const f = fresh();
  try {
    const p = f.store();
    p.save('g1', { vibe: 'v1' });
    p.save('g1', { vibe: 'v2' });
    const before = { ...p.get('g1') };
    const diskBefore = JSON.stringify(f.raw());
    f.clock.t = 1700000008000;
    const r = p.save('g1', { vibe: '旧生成结果' }, { source: 'auto', expectRevision: 1 });
    assert.equal(r.ok, false);
    assert.equal(r.stale, true);
    assert.equal(r.message, '群印象已被编辑或清空，本次自动结果作废');
    const row = p.get('g1');
    assert.equal(row.vibe, 'v2');
    assert.equal(row.at, before.at);
    assert.equal(row.editRevision, before.editRevision);
    assert.equal(JSON.stringify(f.raw()), diskBefore, '盘上完全不变');

    /** 行不存在时旧快照也不许重建行 */
    const r2 = p.save('g2', { vibe: '不该建行' }, { source: 'auto', expectRevision: 5 });
    assert.equal(r2.stale, true);
    assert.equal(p.get('g2'), null, '不重建行');
  } finally { f.done(); }
});

test('217-5：先取快照后被 manual 编辑 / 被 clear → 自动结果作废', () => {
  const f = fresh();
  try {
    const p = f.store();
    p.save('g1', { vibe: '原值', topics: '原话题', impression: '原印象' });
    const snap1 = p.get('g1').editRevision;
    p.save('g1', { vibe: '用户手改' });
    const r1 = p.save('g1', { vibe: '旧自动结果' }, { source: 'auto', expectRevision: snap1 });
    assert.equal(r1.stale, true);
    assert.equal(p.get('g1').vibe, '用户手改', '手改值不被顶掉');

    p.save('g2', { vibe: '原值', topics: '原话题', impression: '原印象' });
    const snap2 = p.get('g2').editRevision;
    assert.equal(p.clear('g2'), true);
    const r2 = p.save('g2', { vibe: '清后长回来', topics: '清后长回来' }, { source: 'auto', expectRevision: snap2 });
    assert.equal(r2.stale, true);
    const row = p.get('g2');
    assert.ok(row, '空行保留');
    assert.equal(row.vibe, '');
    assert.equal(row.topics, '');
    assert.equal(row.impression, '');
    assert.equal(p.injectText({ chatId: 'g2', kind: 'group', day: '2026-12-21' }), '', '清空后不被旧结果注入');
  } finally { f.done(); }
});

test('217-6：expectRevision 与当前一致（含显式 undefined 视作快照 0）→ 正常写', () => {
  const f = fresh();
  try {
    const p = f.store();
    p.save('g1', { vibe: 'v1' });
    const snap = p.get('g1').editRevision;
    const r = p.save('g1', { topics: '新话题' }, { source: 'auto', expectRevision: snap });
    assert.equal(r.ok, true);
    assert.deepEqual(r.written, ['topics']);
    assert.equal(p.get('g1').topics, '新话题');
    assert.equal(p.get('g1').editRevision, snap + 1);

    /** 旧数据无 editRevision 归一为 0：显式 undefined 快照视为 0，可写 */
    const f2 = fresh([{ chatId: 'g2', vibe: '旧', at: 1 }]);
    try {
      const p2 = f2.store();
      const r2 = p2.save('g2', { topics: '新' }, { source: 'auto', expectRevision: undefined });
      assert.equal(r2.ok, true);
      assert.equal(p2.get('g2').topics, '新');
    } finally { f2.done(); }
  } finally { f.done(); }
});

/* ---------------- 4. clear 保留空行 + disableAuto ---------------- */

test('217-7：clear 保留空行（三字段空/清锁/revision+1/at 更新/inject 空/recent 可见）', () => {
  const f = fresh();
  try {
    const p = f.store();
    f.clock.t = 1000;
    p.save('g1', { vibe: '热闹', topics: '聊球', impression: '友善' });
    const rev = p.get('g1').editRevision;
    f.clock.t = 2000;
    assert.equal(p.clear('g1'), true);
    const row = p.get('g1');
    assert.ok(row, 'get 仍返回该行');
    assert.equal(row.chatId, 'g1');
    assert.equal(row.vibe, '');
    assert.equal(row.topics, '');
    assert.equal(row.impression, '');
    assert.ok(!('ownerFields' in row), 'ownerFields 已删除');
    assert.equal(row.editRevision, rev + 1);
    assert.equal(row.at, 2000, 'at 更新');
    assert.equal(p.injectText({ chatId: 'g1', kind: 'group', day: '2026-12-21' }), '');
    assert.equal(p.text({ chatId: 'g1' }), '', 'text 对全空行不产出正文');
    assert.ok(p.recent(0).some((r) => r.chatId === 'g1'), 'recent 仍列出空行');
    assert.equal(p.clear('g1'), true, '第二次 clear 仍可（行还在）');
    assert.equal(p.get('g1').editRevision, rev + 2);
    assert.equal(p.clear('nope'), false, '找不到的群返回 false');
  } finally { f.done(); }
});

test('217-8：clear({disableAuto:true}) → autoUpdate=false，之后自动被跳过，手改仍可用', () => {
  const f = fresh();
  try {
    const p = f.store();
    p.save('g1', { vibe: '热闹', topics: '聊球', impression: '友善' });
    assert.equal(p.clear('g1', { disableAuto: true }), true);
    const row = p.get('g1');
    assert.equal(row.autoUpdate, false);
    assert.equal(p.save('g1', { vibe: '自动再生成' }, { source: 'auto' }).message, '本群已关闭自动整理');
    assert.equal(p.get('g1').vibe, '');
    /** 关闭自动整理后仍可手动编辑，且不把开关改回 */
    const m = p.save('g1', { vibe: '手改' });
    assert.equal(m.ok, true);
    assert.equal(p.get('g1').vibe, '手改');
    assert.equal(p.get('g1').autoUpdate, false);
  } finally { f.done(); }
});

/* ---------------- 5. 控制字段与旧数据归一 ---------------- */

test('217-9：只带 autoUpdate 可保存；null 删键；非法值忽略、undefined 不当 null', () => {
  const f = fresh();
  try {
    const p = f.store();
    p.save('g1', { vibe: '原值' });
    let r = p.save('g1', { autoUpdate: false });
    assert.equal(r.ok, true);
    assert.equal(p.get('g1').autoUpdate, false);
    assert.equal(p.get('g1').vibe, '原值', '只改开关不清内容');

    r = p.save('g1', { autoUpdate: null });
    assert.equal(r.ok, true);
    assert.ok(!Object.prototype.hasOwnProperty.call(p.get('g1'), 'autoUpdate'), 'null 删除该键');
    assert.equal(p.get('g1').vibe, '原值');

    assert.equal(p.save('g1', { autoUpdate: 'yes' }).ok, false, '非法值且无内容 → 不保存');
    p.save('g1', { autoUpdate: false });
    r = p.save('g1', { vibe: '新值', autoUpdate: 'yes' });
    assert.equal(r.ok, true, '有内容时非法控制值忽略');
    assert.equal(p.get('g1').vibe, '新值');
    assert.equal(p.get('g1').autoUpdate, false, '非法值不改开关');

    r = p.save('g1', { vibe: '再改', autoUpdate: undefined });
    assert.equal(r.ok, true);
    assert.equal(p.get('g1').autoUpdate, false, 'undefined 不当 null 删除键');
  } finally { f.done(); }
});

test('217-10：旧数据（缺字段/脏值）读盘归一；对象形状与未知字段兼容', () => {
  const f = fresh([
    { chatId: 'g1', vibe: 'a', at: 1 },
    { chatId: 'g2', vibe: 'b', autoUpdate: true, editRevision: 3, unknown: 'x' },
    { chatId: 'g3', vibe: 'c', autoUpdate: 'false', editRevision: -2 },
    { chatId: 'g4', vibe: 'd', autoUpdate: false, editRevision: 1.5 },
    { chatId: 'g5', vibe: 'e', autoUpdate: null, editRevision: '7' },
  ]);
  try {
    const p = f.store();
    const g1 = p.get('g1');
    assert.equal(g1.editRevision, 0, '缺 editRevision → 0');
    assert.ok(!('autoUpdate' in g1), '缺 autoUpdate → 跟随全局（不补键）');
    const g2 = p.get('g2');
    assert.equal(g2.autoUpdate, true);
    assert.equal(g2.editRevision, 3);
    assert.equal(g2.unknown, 'x', '未知字段保留');
    const g3 = p.get('g3');
    assert.ok(!('autoUpdate' in g3), '字符串脏值丢弃');
    assert.equal(g3.editRevision, 0, '负数脏值归 0');
    const g4 = p.get('g4');
    assert.equal(g4.autoUpdate, false);
    assert.equal(g4.editRevision, 0, '小数脏值归 0');
    const g5 = p.get('g5');
    assert.ok(!('autoUpdate' in g5), 'null 脏值丢弃（缺省跟随全局）');
    assert.equal(g5.editRevision, 0, '字符串 revision 归 0');
    assert.ok(p.recent(0).every((r) => Number.isInteger(r.editRevision) && r.editRevision >= 0));
  } finally { f.done(); }

  /** 旧对象形状 { chats: [...] } 兼容 */
  const dir = mkdtempSync(join(tmpdir(), 'roost-chat217-obj-'));
  const file = join(dir, 'chat-profiles.json');
  writeFileSync(file, JSON.stringify({ chats: [{ chatId: 'gx', vibe: 'x', at: 1 }], extra: true }), 'utf8');
  try {
    const p = createGroupChatProfiles({ file, now: () => 1 });
    assert.equal(p.get('gx').vibe, 'x');
    assert.equal(p.get('gx').editRevision, 0);
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

/* ---------------- 6. consolidate 生成前快照与透传 ---------------- */

function consolidateScene({ plan = {}, seed = null, generateHook = null, revisionOf = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-chat217-ci-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const day = yesterdayOf(Date.now());
  const base = Date.parse(`${day}T10:00:00`);
  const j = createJournal({ file: join(data, 'j.sqlite'), log: noop });
  j.add({
    id: 'a', at: base, chatId: 'g1', sender: '甲', role: 'user', kind: 'chat',
    text: '这个群最近一直在聊世界杯预选赛，气氛挺热闹',
  });
  const file = join(data, 'chat-profiles.json');
  if (seed) writeFileSync(file, JSON.stringify(seed), 'utf8');
  const store = createGroupChatProfiles({ file, log: noop, now: () => Date.now() });
  const seen = [];
  const events = [];
  const c = createConsolidate({
    journal: j, graph: null, memory: createMemory(),
    generate: async () => {
      events.push('generate');
      if (generateHook) await generateHook();
      return JSON.stringify(plan);
    },
    aliasesOf: () => [], log: noop, now: () => Date.now(),
    chatImpression: true, chatImpressionChars: 120,
    isGroupChatId: () => true,
    revisionOf: revisionOf || ((cid) => { events.push('revision:' + cid); return store.get(cid)?.editRevision; }),
    onChatProfile: (e) => {
      events.push('callback');
      seen.push(e);
      return store.save(e.chatId, e.profile, { source: 'auto', expectRevision: e.expectRevision });
    },
  });
  return {
    run: () => c.run({ day }),
    seen, events, store, day,
    saved: () => {
      try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return []; }
    },
    done: () => {
      try { j.close(); } catch {}
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    },
  };
}

test('217-11：consolidate 在调模型前取 revisionOf，并把 expectRevision 透传给 onChatProfile', async (t) => {
  const s = consolidateScene({
    seed: [{ chatId: 'g1', vibe: '旧', at: 1, editRevision: 7 }],
    plan: { summary: '聊了球赛', chat: { vibe: '热闹', topics: '球赛', impression: '爱聊体育' } },
    revisionOf: (cid) => { s.events.push('revision:' + cid); return 7; },
  });
  t.after(s.done);
  const r = await s.run();
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(s.events, ['revision:g1', 'generate', 'callback'], '快照必须在调模型之前取');
  assert.equal(s.seen.length, 1);
  assert.equal(s.seen[0].chatId, 'g1');
  assert.equal(s.seen[0].expectRevision, 7, 'expectRevision 透传');
  assert.equal(r.chatProfiles, 1);
});

test('217-12：consolidate 生成期间用户手改 → expectRevision 不符，旧自动结果作废', async (t) => {
  const s = consolidateScene({
    plan: { summary: '聊了球赛', chat: { vibe: '模型气氛', topics: '模型话题', impression: '模型印象' } },
    generateHook: () => { s.store.save('g1', { vibe: '用户手改' }); },
  });
  t.after(s.done);
  const r = await s.run();
  assert.equal(r.ok, true, r.reason);
  assert.equal(s.seen.length, 1);
  assert.equal(s.seen[0].expectRevision, undefined, '行起初不存在，快照为 undefined');
  const row = s.store.get('g1');
  assert.equal(row.vibe, '用户手改', '生成期间手改值保留');
  assert.ok(!row.topics, '未被锁的栏也不得被旧自动结果写入');
  assert.ok(!row.impression, '旧自动结果整体作废');
  assert.equal(r.chatProfiles, 0, 'stale 不计写入');
});

/* ---------------- 7. host 路由 / 快照 / 记忆审核快照 ---------------- */

const OWNER = 'owner_openid_1234567890abcdef';
const BASE_MEMORY = {
  global: [], chats: {}, meta: { global: {}, chats: {} }, personas: {}, authz: {}, schemaVersion: 2,
};

function seedLedger(dir, rows) {
  const bots = join(dir, 'data', 'bots', 'main');
  mkdirSync(bots, { recursive: true });
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(join(bots, 'events.db'));
  db.exec(`CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, bot_id TEXT, kind TEXT, chat_id TEXT,
    msg_id TEXT, user_id TEXT, user_name TEXT, content TEXT, payload TEXT, at INTEGER,
    observed_at INTEGER, time_basis TEXT, dedupe TEXT UNIQUE, quoted TEXT, ref_msg_idx TEXT,
    plugin TEXT DEFAULT '', source TEXT DEFAULT '', reply_to TEXT
  )`);
  const ins = db.prepare(`INSERT INTO events(id,bot_id,kind,chat_id,msg_id,user_id,user_name,content,payload,at,observed_at,time_basis,dedupe,plugin,source)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  let n = 0;
  for (const r of rows) {
    n += 1;
    ins.run(
      r.id || `e${n}`, 'main', r.kind || 'group', r.chatId, `m${n}`,
      r.uid ?? 'u1', r.name ?? '小明', r.text, '{}', r.at, r.at, 'message', `d${n}`,
      r.plug ?? '', r.src ?? 'gateway',
    );
  }
  db.close();
}

async function bootHost({ ledger = null, chatProfiles = null, reply = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-chat217-host-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const cfg = {
    server: { port: 17351 },
    ownerAliases: [OWNER],
    speakUp: { chatId: OWNER },
    roostHost: { enabled: false, url: 'http://127.0.0.1:6999', token: 'test-token' },
    setup: { roostDir: dir },
    memory: { enabled: true, consolidateChat: 'consolidate' },
    profiles: { enabled: false },
  };
  writeFileSync(join(data, 'config.json'), JSON.stringify(cfg), 'utf8');
  writeFileSync(join(data, 'memory.json'), JSON.stringify(BASE_MEMORY), 'utf8');
  if (chatProfiles) writeFileSync(join(data, 'chat-profiles.json'), JSON.stringify(chatProfiles), 'utf8');
  if (ledger) seedLedger(dir, ledger);

  const routes = new Map();
  const evHandlers = [];
  const cleanups = [];
  let modelCalls = 0;
  const emit = (ev) => { for (const h of evHandlers) { try { h(agent.session, ev); } catch {} } };
  const endTurn = (turn, text) => {
    emit({
      type: 'assistant/message',
      data: { turn, step: 1, message: { content: [{ type: 'text', text: String(text ?? '') }] } },
    });
    emit({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
  };
  const agent = {
    id: 'a1',
    session: { id: 's-mr' },
    model: { current: () => ({ provider: 'stub', model: 'stub-model' }) },
    ctx: {
      systemPrompt: { context: noopOff },
      ...toolScope(['qq_send']),
    },
    async followup(payload) {
      modelCalls += 1;
      const n = modelCalls;
      try {
        const value = typeof reply === 'function' ? reply(payload, n) : (reply == null ? '{}' : reply);
        Promise.resolve(value).then((v) => endTurn(1, v)).catch(() => {});
      } catch { Promise.resolve().then(() => endTurn(1, '{}')); }
    },
  };
  const svc = {
    create: async () => ({ workspace: { workspaceId: 'w1' }, sessionId: 's-mr' }),
    rename: async () => {},
    selectModel: async () => {},
    resolveAgent: async () => ({ agent }),
    projections: async () => ({
      tokenUsage: { uncachedInputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
    }),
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
    effect: (cb, label) => {
      if (String(label).includes('收消息服务')) return noop;
      const off = typeof cb === 'function' ? cb() : null;
      if (typeof off === 'function') cleanups.push(off);
      return noopOff;
    },
    on: (ev, fn) => {
      if (ev === 'session/event' && typeof fn === 'function') evHandlers.push(fn);
      return noopOff;
    },
    get: (name) => {
      if (name === 'sessionController' || name === 'workspaceController') return svc;
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'stub', model: 'stub-model' }) };
      return null;
    },
    dataDir: data,
    dir,
  };

  const realSI = globalThis.setInterval;
  const realCI = globalThis.clearInterval;
  globalThis.setInterval = (fn, ms) => ({ fn, ms, unref() {}, ref() {} });
  globalThis.clearInterval = () => {};

  const host = await import(`../src/host.js?chat217=${Date.now()}-${Math.random()}`);
  host.apply(ctx);

  const call = async (path, { method = 'GET', body = undefined } = {}) => {
    const key = `/roost/api${String(path).split('?')[0]}`;
    const h = routes.get(key);
    assert.ok(h, `路由没注册：${path}`);
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      end(s) { try { this.body = s ? JSON.parse(s) : null; } catch { this.body = s; } },
    };
    const req = {
      method,
      url: `/roost/api${path}`,
      headers: { host: '127.0.0.1:17351' },
      async *[Symbol.asyncIterator]() {
        if (body !== undefined && body !== null) yield JSON.stringify(body);
      },
    };
    await h(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    return { status: res.statusCode, body: res.body };
  };

  const b = {
    dir, data, call,
    quick: (op, arg) => call('/quick', { method: 'POST', body: { viaExt: '@panel', op, arg } }),
    modelCalls: () => modelCalls,
    chatProfiles: () => {
      const f = join(data, 'chat-profiles.json');
      if (!existsSync(f)) return null;
      try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; }
    },
    done: async () => {
      for (const c of cleanups) { try { c(); } catch {} }
      await sleep(30);
      globalThis.setInterval = realSI;
      globalThis.clearInterval = realCI;
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    },
  };
  return b;
}

test('217-13：host 路由 chatprofile.save 接 autoUpdate（非法 400）/ clear 接 disableAuto；快照字段透出', async () => {
  const b = await bootHost();
  try {
    let r = await b.quick('chatprofile.save', { chatId: 'g1', vibe: '旧', topics: '旧', impression: '旧' });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.editRevision, 1);

    /** 只带 autoUpdate，不清三栏 */
    r = await b.quick('chatprofile.save', { chatId: 'g1', autoUpdate: false });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    let row = b.chatProfiles()[0];
    assert.equal(row.autoUpdate, false);
    assert.equal(row.vibe, '旧', '只传控制字段不得清空内容');
    assert.equal(row.editRevision, 2);

    /** null = 跟随全局（删键） */
    r = await b.quick('chatprofile.save', { chatId: 'g1', autoUpdate: null });
    assert.equal(r.body.ok, true);
    row = b.chatProfiles()[0];
    assert.ok(!('autoUpdate' in row), 'null 删除 autoUpdate 键');
    assert.equal(row.vibe, '旧');

    /** 非法类型 400，不落盘 */
    r = await b.quick('chatprofile.save', { chatId: 'g1', autoUpdate: 'yes' });
    assert.equal(r.status, 400);
    assert.equal(r.body.ok, false);
    assert.equal(b.chatProfiles()[0].editRevision, 3, '非法请求不改行');

    /** clear 接 disableAuto，保留空行 */
    r = await b.quick('chatprofile.clear', { chatId: 'g1', disableAuto: true });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.match(r.body.message, /关闭本群自动整理/);
    row = b.chatProfiles()[0];
    assert.equal(b.chatProfiles().length, 1, '清空保留行');
    assert.equal(row.vibe, '');
    assert.equal(row.topics, '');
    assert.equal(row.impression, '');
    assert.equal(row.autoUpdate, false);
    assert.equal(row.editRevision, 4);

    /** 再次 clear 不返回「没找到」 */
    r = await b.quick('chatprofile.clear', { chatId: 'g1' });
    assert.equal(r.body.ok, true);
    assert.doesNotMatch(r.body.message, /没找到/);

    /** 不存在的群仍返回 ok:false */
    r = await b.quick('chatprofile.clear', { chatId: 'ghost' });
    assert.equal(r.body.ok, false);

    /** memory 快照带 autoUpdate / editRevision */
    r = await b.call('/memory?chatId=', { method: 'GET' });
    assert.equal(r.body.ok, true);
    assert.equal(r.body.chatProfiles[0].chatId, 'g1');
    assert.equal(r.body.chatProfiles[0].autoUpdate, false);
    assert.ok(Number.isInteger(r.body.chatProfiles[0].editRevision));
  } finally { await b.done(); }
});

const GROUP_PLAN = {
  facts: [{
    text: '小明下周三去面试',
    speaker: 'u1',
    about_qq: 'u1',
    importance: 0.8,
    tier: 'long',
    evidence: { quote: '我下周三去面试' },
  }],
  chat: { vibe: '务实', topics: '找工作', impression: '互相帮忙' },
};

test('217-14：记忆审核 chat.save 按回合快照校验版本，生成期间被手改则作废不计 stats.chat', async () => {
  const now = Date.now();
  const ledger = [
    { chatId: 'g1', kind: 'group', uid: 'u1', name: '小明', text: '我下周三去面试，有点紧张', at: now - 180_000 },
    { chatId: 'g1', kind: 'group', uid: 'u2', name: '小红', text: '加油，面试完告诉我们', at: now - 120_000 },
    { chatId: 'g1', kind: 'group', uid: 'u1', name: '小明', text: '小红是我同事', at: now - 60_000 },
  ];
  let b;
  const reply = async () => {
    /** 模型回合进行中用户手改群印象 → revision 变化，旧 chat.save 计划必须作废 */
    const q = await b.quick('chatprofile.save', { chatId: 'g1', vibe: '用户手改', topics: '用户话题', impression: '用户印象' });
    assert.equal(q.body.ok, true, JSON.stringify(q.body));
    return JSON.stringify(GROUP_PLAN);
  };
  b = await bootHost({ ledger, reply });
  try {
    const r = await b.call('/memory/review', { method: 'POST', body: { chatId: 'g1', kind: 'group' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
    assert.equal(r.body.chat, false, '版本不一致作废，不计 stats.chat');
    assert.equal(r.body.chatSkipped, 1, '记 skipped 计数');
    const row = b.chatProfiles().find((x) => x.chatId === 'g1');
    assert.equal(row.vibe, '用户手改', '旧计划不得顶掉用户手改');
    assert.equal(row.topics, '用户话题');
    assert.equal(row.impression, '用户印象');
  } finally { await b.done(); }
});

/* ---------------- 8. 面板源码契约 ---------------- */

test('217-15：面板群印象卡三态开关 / 清空确认复选 / 空行占位（源码与产物同步）', () => {
  const src = readClientSource('client-src/client.ts');
  const built = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  for (const [name, text] of [['源码', src], ['产物', built]]) {
    assert.ok(text.includes('自动整理：'), `${name}缺三态开关标签`);
    assert.ok(text.includes('跟随全局') && text.includes("'开启'") && text.includes("'关闭'"), `${name}缺三态选项`);
    assert.ok(text.includes('同时关闭本群自动整理'), `${name}缺清空确认复选项`);
    assert.ok(text.includes('disableAuto'), `${name}缺 disableAuto 透传`);
    assert.ok(text.includes('（已清空）'), `${name}缺空行占位`);
    assert.ok(/quick\('chatprofile\.save',\s*\{\s*chatId:\s*c\.chatId,\s*autoUpdate\s*\}\)/.test(text), `${name}开关保存必须只带 chatId + autoUpdate`);
    assert.ok(/quick\('chatprofile\.clear',\s*\{\s*chatId:\s*c\.chatId,\s*disableAuto:/.test(text), `${name}清空确认必须传 disableAuto`);
  }
  assert.ok(src.includes('注入默认关闭；开启后每轮会多带一小段群印象，在配置 memory.chatImpressionInject 打开'), '既有注入说明保留');
});
