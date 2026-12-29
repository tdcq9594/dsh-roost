/**
 * 064：回访/撤回全链路 ID 与群设置撤回重验。
 *
 * 覆盖：
 *   1. journal 行 msgIds 持久化（SQLite/JSONL 往返、老库补列与老行兼容）；
 *   2. 合并批任一消息（首/中/末，eventId 或 QQ msgId）被撤回 → 回访行整体剔除；
 *   3. 生成前/生成中撤回（currentEvidence 拒绝）与输出兜底（≥6 字片段）；
 *   4. 撤回通知用 QQ msgId 反查 eventId 写入撤回集合（只查本群）；
 *   5. 群设置确认句用 QQ msgId 撤回后失效不落盘。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createJournal } from '../src/journal.js';
import { createJournalBridge } from '../src/journal-bridge.js';
import { createAutotelic } from '../src/autotelic.js';
import { readRevisitRows } from '../src/autotelic-revisit.js';
import { createGroupSettings } from '../src/group-settings.js';
import { createRecalledStore } from '../src/recalled-store.js';
import { DEFAULT_POLICY } from '../src/roost-decide.js';
import { controlledFixture } from './controlled-turn-fixture.js';
import { freePort } from './free-port-helper.js';

const cleanupDir = (t, dir) => t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
const SRC = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

/* ---------------- 1. journal msgIds 持久化 ---------------- */

test('064 journal SQLite：msgIds 写入/读回/insertRaw 还原；老库自动补列且老行 msgIds=[]', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'b64-journal-'));
  cleanupDir(t, dir);
  const file = join(dir, 'journal.sqlite');

  /** 先造一个「升级前」的库：journal 表没有 msg_ids 列，且已有一行老数据 */
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE journal (
    id TEXT PRIMARY KEY, at INTEGER NOT NULL, day TEXT NOT NULL,
    chat_id TEXT NOT NULL DEFAULT '', sender TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'user', text TEXT NOT NULL,
    level TEXT NOT NULL DEFAULT 'normal', kind TEXT NOT NULL DEFAULT 'chat',
    digest TEXT, keep_until INTEGER NOT NULL DEFAULT 0,
    accessed INTEGER NOT NULL DEFAULT 0, last_access INTEGER NOT NULL DEFAULT 0,
    vec BLOB, event_ids TEXT, evidence TEXT
  )`);
  old.prepare('INSERT INTO journal(id,at,day,chat_id,text,event_ids) VALUES (?,?,?,?,?,?)')
    .run('legacy-1', 1000, '1970-01-01', 'room', '老行原文', JSON.stringify(['ev-old']));
  old.close();

  const j = createJournal({ file, log: () => {} });
  const legacy = j.get('legacy-1');
  assert.deepEqual(legacy.eventIds, ['ev-old']);
  assert.deepEqual(legacy.msgIds, [], '老行缺 msg_ids 列时读回空数组');

  assert.equal(j.add({
    id: 'new-1', at: 2000, chatId: 'room', text: '合并批正文',
    eventIds: ['ev-1', 'ev-2'], msgIds: ['qq-1', 'qq-2'],
  }).added, true);
  assert.deepEqual(j.get('new-1').msgIds, ['qq-1', 'qq-2'], 'SQLite 读回 msgIds');
  assert.deepEqual(j.get('new-1').eventIds, ['ev-1', 'ev-2']);

  assert.equal(j.insertRaw({
    id: 'raw-1', at: 3000, chatId: 'room', text: '还原行',
    eventIds: ['ev-r'], msgIds: ['qq-r'],
  }), true);
  assert.deepEqual(j.get('raw-1').msgIds, ['qq-r'], 'insertRaw 保留 msgIds');
  j.close();

  const db = new DatabaseSync(file);
  const cols = db.prepare('PRAGMA table_info(journal)').all().map((c) => c.name);
  assert.ok(cols.includes('msg_ids'), '老库已自动补 msg_ids 列');
  const raw = db.prepare('SELECT msg_ids FROM journal WHERE id=?').get('new-1');
  assert.deepEqual(JSON.parse(raw.msg_ids), ['qq-1', 'qq-2']);
  db.close();
});

test('064 journal JSONL：msgIds 落盘往返，老行缺字段读回空数组', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'b64-jsonl-'));
  cleanupDir(t, dir);
  const file = join(dir, 'j.sqlite');
  mkdirSync(file, { recursive: true });
  /** 老 JSONL 行没有 msgIds 字段 */
  writeFileSync(join(dir, 'j.jsonl'), JSON.stringify({
    id: 'old', at: 1, day: '1970-01-01', chatId: 'room', sender: '', role: 'user',
    text: '老行', level: 'normal', kind: 'chat', digest: null, keepUntil: 0,
    accessed: 0, lastAccess: 0, vec: null, vecModel: '', eventIds: ['ev-old'],
    evidence: [], invalidAt: 0, supersededBy: '', status: 'fact',
  }) + '\n', 'utf8');

  const j = createJournal({ file, log: () => {} });
  assert.equal(j.backend(), 'jsonl');
  assert.deepEqual(j.get('old').msgIds, []);
  assert.equal(j.add({ id: 'n1', at: 2, chatId: 'room', text: '新行', msgIds: ['qq-1', 'qq-2'] }).added, true);
  assert.equal(j.insertRaw({ id: 'r1', at: 3, chatId: 'room', text: '还原', msgIds: ['qq-r'] }), true);
  assert.deepEqual(j.get('n1').msgIds, ['qq-1', 'qq-2']);
  assert.deepEqual(j.get('r1').msgIds, ['qq-r']);
  j.close();

  const lines = readFileSync(join(dir, 'j.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.find((l) => l.id === 'n1').msgIds, ['qq-1', 'qq-2']);
  assert.deepEqual(lines.find((l) => l.id === 'r1').msgIds, ['qq-r']);
  assert.deepEqual(lines.find((l) => l.id === 'old').msgIds, [], '老行读回空数组，重写后仍是空数组');
});

test('064 journal-bridge：合并批 msgIds 数组、单条 msgId 兜底，与 eventIds 并列写入', () => {
  const added = [];
  const bridge = createJournalBridge({
    journal: { add: (row) => { added.push(row); return { added: true }; } },
    memoryOff: () => false,
    log: { info() {}, warn() {} },
  });
  bridge.add({ id: 'ev-3', eventIds: ['ev-1', 'ev-2', 'ev-3'], msgIds: ['qq-1', 'qq-2', 'qq-3'] }, { chatId: 'room' }, '合并批', 'user');
  bridge.add({ id: 'ev-4', eventIds: ['ev-4'], msgId: 'qq-4' }, { chatId: 'room' }, '单条', 'user');
  bridge.add({ id: 'ev-5', eventIds: ['ev-5'], msgIds: [] }, { chatId: 'room' }, '无 msgId', 'user');
  assert.deepEqual(added[0].msgIds, ['qq-1', 'qq-2', 'qq-3']);
  assert.deepEqual(added[0].eventIds, ['ev-1', 'ev-2', 'ev-3']);
  assert.deepEqual(added[1].msgIds, ['qq-4']);
  assert.deepEqual(added[2].msgIds, []);
});

/* ---------------- 2. 回访合并批全量 ID 过滤 ---------------- */

function revisitRig(t, { rows, recalled = () => false, memoryOff = () => false, model } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'b64-revisit-'));
  cleanupDir(t, dir);
  const f = controlledFixture(dir);
  const cfg = { enabled: true, heartbeatMin: 5, allowAct: true, seeds: ['星象'], maxPerDay: 2 };
  const plan = { enabled: true, groups: ['room'], pauseUntil: 0 };
  const make = () => createAutotelic({
    dir, now: () => f.t, cfgOf: () => cfg, isChatAllowed: () => !f.block,
    decisionLog: { append: () => {} },
    revisit: {
      settings: () => plan,
      rowsOf: () => rows,
      recalled: (chatId, ids) => recalled(chatId, ids),
      memoryOff: (id) => memoryOff(id),
      run: f.turns.run,
    },
  });
  const e = make();
  assert.equal(e.think().ok, true);
  f.t += 6 * 60_000;
  if (model) f.model = model;
  return { e, f, cfg, plan, rows, make };
}

test('064 合并批首条/中间条/末条被撤回（eventId 或 QQ msgId）均整体剔除回访行', async (t) => {
  for (const hit of ['evt-1', 'evt-2', 'evt-3', 'qq-1', 'qq-2', 'qq-3']) {
    await t.test(`撤回 ${hit}`, async (child) => {
      const f0 = controlledFixture(mkdtempSync(join(tmpdir(), 'b64-batch-')));
      const baseAt = f0.t;
      const rows = [
        {
          id: 'evt-3', eventId: 'evt-3', eventIds: ['evt-1', 'evt-2', 'evt-3'], msgIds: ['qq-1', 'qq-2', 'qq-3'],
          at: baseAt - 120 * 60_000, text: '合批：昨天讨论过星象', kind: 'chat', role: 'user', chatId: 'room',
        },
        {
          id: 'evt-4', eventId: 'evt-4', eventIds: ['evt-4'], msgIds: ['qq-4'],
          at: baseAt - 119 * 60_000, text: '明天有新结果', kind: 'chat', role: 'user', chatId: 'room',
        },
      ];
      const recalled = new Set([hit]);
      const rig = revisitRig(child, {
        rows,
        recalled: (chatId, ids) => ids.some((id) => recalled.has(String(id))),
      });
      rows[0].at = rig.f.t - 120 * 60_000;
      rows[1].at = rig.f.t - 119 * 60_000;
      await rig.e.tick();
      assert.equal(rig.f.calls.length, 0, `撤回 ${hit} 后整行剔除，不再回访`);
      assert.equal(rig.f.sent.length, 0);
    });
  }
});

test('064 未撤回时同一合并批正常回访（对照，证明上条不是恒空）', async (t) => {
  const rig = revisitRig(t, {
    rows: [
      {
        id: 'evt-3', eventIds: ['evt-1', 'evt-2', 'evt-3'], msgIds: ['qq-1', 'qq-2', 'qq-3'],
        at: 0, text: '合批：昨天讨论过星象', kind: 'chat', role: 'user', chatId: 'room',
      },
      { id: 'evt-4', eventIds: ['evt-4'], msgIds: ['qq-4'], at: 0, text: '明天有新结果', kind: 'chat', role: 'user', chatId: 'room' },
    ],
    model: () => ({ ok: true, text: '星象观测有新进展吗？' }),
  });
  rig.rows[0].at = rig.f.t - 120 * 60_000;
  rig.rows[1].at = rig.f.t - 119 * 60_000;
  const r = await rig.e.tick();
  assert.equal(r.outcome, 'sent');
  assert.equal(rig.f.sent.length, 1);
});

test('064 readRevisitRows：eventIds/msgIds 数组任一命中即过滤', () => {
  const rows = [
    { id: 'evt-3', eventIds: ['evt-1', 'evt-2', 'evt-3'], msgIds: ['qq-1', 'qq-2', 'qq-3'], text: '合批' },
    { id: 'evt-4', eventIds: ['evt-4'], msgIds: ['qq-4'], text: '单条' },
  ];
  const journal = { listChat: () => rows };
  for (const hit of ['evt-1', 'evt-2', 'evt-3', 'qq-1', 'qq-2', 'qq-3']) {
    const got = readRevisitRows({ journal, chatId: 'room', recalled: (_c, ids) => ids.includes(hit) });
    assert.deepEqual(got.map((r) => r.id), ['evt-4'], `命中 ${hit} 时合批行被整体剔除`);
  }
  assert.deepEqual(readRevisitRows({ journal, chatId: 'room', recalled: (_c, ids) => ids.includes('qq-4') }).map((r) => r.id), ['evt-3']);
});

test('064 生成前/生成中撤回（QQ msgId）分别不生成、currentEvidence 拒绝发送', async (t) => {
  const mkRows = (rigT) => [
    { id: 'm0', eventId: 'ev-0', eventIds: ['ev-0'], msgIds: ['qq-0'], at: rigT - 120 * 60_000, text: '昨天讨论过星象', kind: 'chat', role: 'user', chatId: 'room' },
    { id: 'm1', eventId: 'ev-1', eventIds: ['ev-1'], msgIds: ['qq-1'], at: rigT - 119 * 60_000, text: '明天有新结果', kind: 'chat', role: 'user', chatId: 'room' },
  ];

  const recalledBefore = new Set(['qq-0']);
  const f0 = controlledFixture(mkdtempSync(join(tmpdir(), 'b64-gen-')));
  const rowsBefore = mkRows(f0.t);
  const rigBefore = revisitRig(t, {
    rows: rowsBefore,
    recalled: (_c, ids) => ids.some((id) => recalledBefore.has(String(id))),
  });
  rowsBefore[0].at = rigBefore.f.t - 120 * 60_000;
  rowsBefore[1].at = rigBefore.f.t - 119 * 60_000;
  await rigBefore.e.tick();
  assert.equal(rigBefore.f.calls.length, 0, '生成前已撤回：连模型都不调');
  assert.equal(rigBefore.f.sent.length, 0);

  const recalledDuring = new Set();
  const f1 = controlledFixture(mkdtempSync(join(tmpdir(), 'b64-gen2-')));
  const rowsDuring = mkRows(f1.t);
  const rigDuring = revisitRig(t, {
    rows: rowsDuring,
    recalled: (_c, ids) => ids.some((id) => recalledDuring.has(String(id))),
    model: () => { recalledDuring.add('qq-0'); return { ok: true, text: '观测顺利吗？' }; },
  });
  rowsDuring[0].at = rigDuring.f.t - 120 * 60_000;
  rowsDuring[1].at = rigDuring.f.t - 119 * 60_000;
  const r = await rigDuring.e.tick();
  assert.equal(r.outcome, 'forbidden', '生成中撤回：currentEvidence 拒绝');
  assert.equal(rigDuring.f.calls.length, 1);
  assert.equal(rigDuring.f.sent.length, 0);
});

test('064 记忆关闭时回访为空（保持既有）', async (t) => {
  const f0 = controlledFixture(mkdtempSync(join(tmpdir(), 'b64-off-')));
  const rows = [
    { id: 'm0', eventId: 'ev-0', msgIds: ['qq-0'], at: f0.t - 120 * 60_000, text: '昨天讨论过星象', kind: 'chat', role: 'user', chatId: 'room' },
    { id: 'm1', eventId: 'ev-1', msgIds: ['qq-1'], at: f0.t - 119 * 60_000, text: '明天有新结果', kind: 'chat', role: 'user', chatId: 'room' },
  ];
  const rig = revisitRig(t, { rows, memoryOff: () => true });
  rows[0].at = rig.f.t - 120 * 60_000;
  rows[1].at = rig.f.t - 119 * 60_000;
  await rig.e.tick();
  assert.equal(rig.f.calls.length, 0);
  assert.equal(rig.f.sent.length, 0);
});

test('064 输出兜底：生成文本含仍被撤回行原文 ≥6 字连续片段时拒绝，<6 字放行', async (t) => {
  const recalled = new Set(['qq-old']);
  const mk = (child, model) => {
    const f0 = controlledFixture(mkdtempSync(join(tmpdir(), 'b64-out-')));
    const rows = [
      {
        id: 'old', eventIds: ['ev-old'], msgIds: ['qq-old'],
        at: f0.t - 200 * 60_000, text: '今天下午三点在体育馆门口见面别迟到',
        kind: 'chat', role: 'user', chatId: 'room',
      },
      { id: 'm1', eventIds: ['ev-1'], msgIds: ['qq-1'], at: f0.t - 120 * 60_000, text: '昨天讨论过星象', kind: 'chat', role: 'user', chatId: 'room' },
      { id: 'm2', eventIds: ['ev-2'], msgIds: ['qq-2'], at: f0.t - 119 * 60_000, text: '明天有新结果', kind: 'chat', role: 'user', chatId: 'room' },
    ];
    const rig = revisitRig(child, {
      rows,
      recalled: (_c, ids) => ids.some((id) => recalled.has(String(id))),
      model,
    });
    rows[0].at = rig.f.t - 200 * 60_000;
    rows[1].at = rig.f.t - 120 * 60_000;
    rows[2].at = rig.f.t - 119 * 60_000;
    return rig;
  };

  const echoed = mk(t, () => ({ ok: true, text: '那就下午三点在体育馆门口见面吧' }));
  const r1 = await echoed.e.tick();
  assert.equal(r1.outcome, 'constraint', '含 ≥6 字原文片段被 outputAllowed 拒绝');
  assert.equal(echoed.f.calls.length, 1);
  assert.equal(echoed.f.sent.length, 0);

  const short = mk(t, () => ({ ok: true, text: '下午三点在' }));
  const r2 = await short.e.tick();
  assert.equal(r2.outcome, 'sent', '仅 5 字连续片段不触发兜底');
  assert.equal(short.f.sent.length, 1);
});

test('064 端到端：日记行（bridge→journal）msgIds 被 QQ msgId 撤回后回访不读', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'b64-e2e-'));
  const journal = createJournal({ file: join(dir, 'journal.sqlite'), log: () => {} });
  t.after(() => {
    try { journal.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  });
  const f = controlledFixture(dir);
  const at = f.t - 120 * 60_000;
  const bridge = createJournalBridge({ journal, memoryOff: () => false, log: { info() {}, warn() {} } });
  bridge.add(
    { id: 'evt-3', eventIds: ['evt-1', 'evt-2', 'evt-3'], msgIds: ['qq-1', 'qq-2', 'qq-3'], sender: { name: '甲' } },
    { chatId: 'room' }, '合批：昨天讨论过星象', 'user',
  );
  bridge.add(
    { id: 'evt-4', eventIds: ['evt-4'], msgIds: ['qq-4'], sender: { name: '乙' } },
    { chatId: 'room' }, '明天有新结果', 'user',
  );
  /** 调正时间：journal.add 用的是真实 Date.now，这里把行改成相对 f.t */
  const rows = journal.listChat('room', 40);
  assert.equal(rows.length, 2);
  assert.ok(rows.some((r) => r.msgIds.includes('qq-1')), '日记行已落 msgIds');

  const recalled = new Set(['qq-1']);
  const cfg = { enabled: true, heartbeatMin: 5, allowAct: true, seeds: ['星象'], maxPerDay: 2 };
  const plan = { enabled: true, groups: ['room'], pauseUntil: 0 };
  const e = createAutotelic({
    dir, now: () => f.t, cfgOf: () => cfg, isChatAllowed: () => true,
    decisionLog: { append: () => {} },
    revisit: {
      settings: () => plan,
      rowsOf: () => readRevisitRows({ journal, chatId: 'room', limit: 40 }).map((r) => ({ ...r, at })),
      recalled: (_c, ids) => ids.some((id) => recalled.has(String(id))),
      run: f.turns.run,
    },
  });
  assert.equal(e.think().ok, true);
  f.t += 6 * 60_000;
  f.model = () => ({ ok: true, text: '星象观测有新进展吗？' });
  await e.tick();
  assert.equal(f.calls.length, 0, '撤回合并批首条（QQ msgId）后整行被剔除，不生成回访');
  assert.equal(f.sent.length, 0);
});

/* ---------------- 3. 撤回通知 msgId → eventId 反查 ---------------- */

function seedEvents(dir) {
  const bots = join(dir, 'data', 'bots', 'main');
  mkdirSync(bots, { recursive: true });
  const db = new DatabaseSync(join(bots, 'events.db'));
  db.exec(`CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    bot_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    msg_id TEXT,
    user_id TEXT,
    user_name TEXT,
    content TEXT NOT NULL DEFAULT '',
    at INTEGER NOT NULL,
    observed_at INTEGER NOT NULL,
    time_basis TEXT NOT NULL,
    dedupe TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL
  )`);
  const ins = db.prepare(
    'INSERT INTO events (id,bot_id,kind,chat_id,msg_id,user_id,user_name,content,at,observed_at,time_basis,dedupe,payload) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  const now = Date.now();
  ins.run('evt-uuid-1', 'main', 'group_message', 'G', 'qq-mid-1', 'u1', '甲', '要被撤回的话', now, now, 'server', 'd1', '{}');
  ins.run('evt-uuid-2', 'main', 'group_message', 'G', 'qq-mid-2', 'u1', '甲', '另一条', now + 1, now + 1, 'server', 'd2', '{}');
  ins.run('evt-other-chat', 'main', 'group_message', 'G2', 'qq-mid-1', 'u2', '乙', '别群同 msgId', now, now, 'server', 'd3', '{}');
  db.close();
  return join(dir, 'data', 'bots', 'main', 'events.db');
}

async function bootHost(roostDir) {
  const dir = mkdtempSync(join(tmpdir(), 'b64-host-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: {} }) });
  const cleanups = [];
  const routes = new Map();
  const agent = {
    id: 'a-main',
    session: { id: 's-main' },
    model: { current: () => ({ provider: 'stub', model: 'stub-model' }) },
    ctx: {
      systemPrompt: { context: () => () => {} },
      tools: { schemas: () => [], restrict: () => () => {}, register: () => () => {} },
    },
    async followup() { return { ok: true }; },
  };
  const svc = {
    create: async () => ({ workspace: { workspaceId: 'w1' }, sessionId: 's-new' }),
    rename: async () => {}, selectModel: async () => {}, resolveAgent: async () => agent,
    projections: async () => ({ tokenUsage: { uncachedInputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } }),
    get: () => null, list: () => [{ id: 'w1' }],
  };
  const ctx = {
    agents: { get: () => agent, list: () => [agent], create: async () => agent },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: () => () => {} },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return () => {}; } },
    config: {},
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    effect: (cb, label) => {
      if (String(label).includes('收消息服务')) return () => {};
      const off = typeof cb === 'function' ? cb() : null;
      if (typeof off === 'function') cleanups.push(off);
      return () => {};
    },
    on: () => () => {},
    get: (name) => {
      if (name === 'sessionController' || name === 'workspaceController') return svc;
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'stub', model: 'stub-model' }) };
      return null;
    },
    dataDir: data,
    dir,
  };
  const cfg = {
    enabled: true,
    server: { port: await freePort() },
    setup: { roostDir },
    ownerAliases: ['owner1'],
    speakUp: { chatId: 'owner1' },
    roostHost: {
      url: 'http://127.0.0.1:6998', token: 't', enabled: false,
      decide: {
        _schema: 2,
        responseMode: 'chat',
        policy: { ...DEFAULT_POLICY, quietHours: [], interjectChance: 0, engagedEnabled: false, proactiveEnabled: false },
        triggers: { private: true, mention: true, quote: true, name: true, poke: true },
        ignoreWords: ['/'], wakeWords: [], overrides: {},
      },
    },
    memory: { enabled: true, consolidateChat: 'consolidate' },
    review: { enabled: false },
  };
  writeFileSync(join(data, 'config.json'), JSON.stringify(cfg), 'utf8');
  const host = await import(`../src/host.js?b64=${Date.now()}-${Math.random()}`);
  host.apply(ctx);
  const api = ctx.__roostTest;
  const cleanup = () => {
    for (const c of cleanups) { try { c(); } catch {} }
    globalThis.fetch = oldFetch;
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  return { dir, data, api, cleanup };
}

test('064 撤回通知用 QQ msgId：反查本群 eventId 一并写入撤回集合，不跨群、查不到不报错', async (t) => {
  const roost = mkdtempSync(join(tmpdir(), 'b64-roost-'));
  t.after(() => { try { rmSync(roost, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows 上只读 sqlite 句柄可能仍占用 */ } });
  seedEvents(roost);
  const b = await bootHost(roost);
  t.after(b.cleanup);
  const file = join(b.data, 'delegation', 'recalled.json');

  assert.doesNotThrow(() => b.api.recall({ chatId: 'G', messageId: 'qq-mid-1', userId: 'u1' }));
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(saved.chats.G['qq-mid-1'] > 0, 'msgId 本身在撤回集合');
  assert.ok(saved.chats.G['evt-uuid-1'] > 0, '本群对应 eventId 一并写入');
  assert.equal(saved.chats.G['evt-other-chat'], undefined, '不把别的群的 eventId 写进来');
  assert.equal(saved.chats.G2, undefined, '不触碰别的群');

  assert.doesNotThrow(() => b.api.recall({ chatId: 'G', messageId: 'qq-unknown', userId: 'u1' }));
  const saved2 = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(saved2.chats.G['qq-unknown'] > 0, '反查不到时只加 msgId，不报错');
  assert.equal(Object.keys(saved2.chats.G).length, 3);
});

/* ---------------- 4. 群设置确认句撤回重验 ---------------- */

const recalledPredicate = (recalled) => (chatId, message) => recalled.hasAny(chatId, [
  message?.id, message?.msgId, ...(Array.isArray(message?.eventIds) ? message.eventIds : []),
]);
const revokedPredicate = (revoked) => (_chatId, message) => {
  const rid = String(message?.id ?? ''), rmid = String(message?.msgId ?? '');
  return (rid !== '' && revoked.has(rid)) || (rmid !== '' && revoked.has(rmid));
};

function groupSettingsFixture(t, { recalledIds = [], revokedIds = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'b64-gs-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} });
  const state = { cfg: null, saves: 0 };
  const recalled = createRecalledStore({ file: join(dir, 'recalled.json'), now: () => 1000 });
  for (const id of recalledIds) recalled.add('room', id, 1000);
  const revoked = new Set(revokedIds);
  const speaker = {
    chatKind: 'group', chatId: 'room', bucket: 'owner',
    payload: { id: 'evt-1', sender: { id: 'owner' } },
    turnMessages: [{ id: 'evt-1', msgId: 'qq-1', senderId: 'owner', text: '确认群设置 interjectChance=0' }],
  };
  state.cfg = {
    enabled: true,
    roostHost: { decide: { policy: { quietHours: [0, 0], interjectChance: 1 }, overrides: { room: { responseMode: 'chat' } } } },
  };
  const tool = createGroupSettings({
    read: () => state.cfg,
    save: (next) => { state.cfg = next; state.saves += 1; },
    audit: () => {},
    now: () => 1000,
    isRecalled: recalledPredicate(recalled),
    isRevoked: revokedPredicate(revoked),
  })('room', () => speaker);
  return { tool, state, revoked };
}

test('064 群设置：确认句用 QQ msgId 撤回后失效不落盘', async (t) => {
  const { tool, state } = groupSettingsFixture(t, { recalledIds: ['qq-1'] });
  const blocked = await tool.execute({ interjectChance: 0 });
  assert.equal(blocked.code, 'confirmation_required', 'QQ msgId 撤回后确认句失效');
  assert.equal(state.saves, 0);
});

test('064 群设置：同轮 revoked 命中 msgId 也失效，撤销解除后可写入', async (t) => {
  const { tool, state, revoked } = groupSettingsFixture(t, { revokedIds: ['qq-1'] });
  const blocked = await tool.execute({ interjectChance: 0 });
  assert.equal(blocked.code, 'confirmation_required', '同轮 revoked 命中 msgId 也失效');
  assert.equal(state.saves, 0);
  revoked.delete('qq-1');
  const ok = await tool.execute({ interjectChance: 0 });
  assert.equal(ok.code, 'updated');
  assert.equal(state.saves, 1);
});

test('064 host 接线：turnMessages 带 msgId、payload.msgIds、群设置 isRecalled/isRevoked 认 msgId 与 eventIds', () => {
  const host = SRC('ts-src/host.ts');
  assert.ok(host.includes("msgId: String(it?.msgId ?? '')"), 'turnMessages 每项带 msgId');
  assert.ok(host.includes('(payload as any).msgIds = qqMsgIdsOf(batch.items, merged)'), '合并批/单条补 payload.msgIds');
  assert.ok(host.includes("message?.msgId, ...(Array.isArray(message?.eventIds) ? message.eventIds : [])"), 'isRecalled 查 id/msgId/eventIds');
  assert.ok(host.includes('const rid = String(message?.id ?? \'\'), rmid = String(message?.msgId ?? \'\');'), 'isRevoked 同时比 id 与 msgId');
  assert.ok(host.includes('ledgerRead?.historyAround?.({ chatId, messageId: mid, before: 0, after: 0 })'), '撤回通知反查账本 eventId');
});
