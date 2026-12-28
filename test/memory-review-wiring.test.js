// 169 B2 · 记忆整理运行时接线：POST/GET 路由、手动/dry/预算先落盘、catchUp 定时、
// shortTerm 注入、U43 护栏、冲突重放与源码契约（158 §5/§8/§9.4）。
import { applyOfflineHost } from './offline-host.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolScope } from './d2-tool-scope.js';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createJournal } from '../src/journal.js';
import { createConsolidate } from '../src/consolidate.js';
import { replayReviewWrites } from '../src/memory-review.js';

const noop = () => {};
const noopOff = () => noop;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 5000, label = '条件') {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor 超时：${label}`);
    await sleep(10);
  }
}

const OWNER = 'owner_openid_1234567890abcdef';
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

function localDay(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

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

function seedJournal(dir, rows) {
  if (!rows || !rows.length) return;
  const j = createJournal({ file: join(dir, 'journal.sqlite'), log: noop });
  for (const r of rows) j.add(r);
  j.close();
}

const BASE_MEMORY = {
  global: [], chats: {}, meta: { global: {}, chats: {} }, personas: {}, authz: {}, schemaVersion: 2,
};

async function boot({
  config = {}, ledger = null, journalRows = null, profiles = null, chatProfiles = null,
  memory = null, reply = null, stateDirAsFile = false,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-mr-wire-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;

  const mergedMemory = { enabled: true, consolidateChat: 'consolidate', ...(config.memory || {}) };
  const cfg = {
    server: { port: 17349 },
    ownerAliases: [OWNER],
    speakUp: { chatId: OWNER },
    roostHost: { enabled: false, url: 'http://127.0.0.1:6999', token: 'test-token' },
    setup: { roostDir: dir },
    ...config,
    memory: mergedMemory,
    profiles: { enabled: false, ...(config.profiles || {}) },
  };
  writeFileSync(join(data, 'config.json'), JSON.stringify(cfg), 'utf8');
  writeFileSync(join(data, 'memory.json'), JSON.stringify(memory || BASE_MEMORY), 'utf8');
  if (profiles) writeFileSync(join(data, 'profiles.json'), JSON.stringify(profiles), 'utf8');
  if (chatProfiles) writeFileSync(join(data, 'chat-profiles.json'), JSON.stringify(chatProfiles), 'utf8');
  if (ledger) seedLedger(dir, ledger);
  if (journalRows) seedJournal(data, journalRows);
  if (stateDirAsFile) mkdirSync(join(data, 'memory-review-state.json'), { recursive: true });

  const routes = new Map();
  const evHandlers = [];
  const cleanups = [];
  let modelCalls = 0;
  const prompts = [];
  const registeredTools = [];
  const emit = (ev) => {
    for (const h of evHandlers) { try { h(agent.session, ev); } catch {} }
  };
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
      ...toolScope(['qq_send'], { onRegister: tool => registeredTools.push(tool) }),
    },
    async followup(payload) {
      modelCalls += 1;
      const n = modelCalls;
      try { prompts.push(JSON.stringify(payload).slice(0, 4000)); } catch { prompts.push(''); }
      const value = typeof reply === 'function' ? reply(payload, n) : (reply == null ? '{}' : reply);
      Promise.resolve(value).then((v) => endTurn(1, v)).catch(() => {});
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

  // 捕获每 15 分钟 tick（timers.every 包了一层 fire；按 ms 识别记忆整理补漏）
  const realSI = globalThis.setInterval;
  const realCI = globalThis.clearInterval;
  const intervals = [];
  globalThis.setInterval = (fn, ms) => {
    const h = { fn, ms, unref() {}, ref() {} };
    intervals.push(h);
    return h;
  };
  globalThis.clearInterval = () => {};

  const host = await import(`../src/host.js?mr=${Date.now()}-${Math.random()}`);
  applyOfflineHost(host, ctx);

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
      headers: { host: '127.0.0.1:17349' },
      async *[Symbol.asyncIterator]() {
        if (body !== undefined && body !== null) yield JSON.stringify(body);
      },
    };
    await h(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    return { status: res.statusCode, body: res.body };
  };

  const statePath = join(data, 'memory-review-state.json');
  const readJson = (name, dft = null) => {
    const f = join(data, name);
    if (!existsSync(f)) return dft;
    try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return dft; }
  };
  const editState = (fn) => {
    const cur = readJson('memory-review-state.json', {});
    const next = fn(cur) || cur;
    writeFileSync(statePath, JSON.stringify(next), 'utf8');
    return next;
  };

  return {
    dir, data, routes, call, prompts, registeredTools, intervals,
    modelCalls: () => modelCalls,
    memory: () => readJson('memory.json'),
    profiles: () => readJson('profiles.json'),
    chatProfiles: () => readJson('chat-profiles.json'),
    shortTerm: () => readJson('short-term.json'),
    state: () => readJson('memory-review-state.json'),
    stability: () => readJson('persona-stability.json'),
    auditText: () => (existsSync(join(data, 'audit.log')) ? readFileSync(join(data, 'audit.log'), 'utf8') : ''),
    statePath,
    editState,
    fireMs(ms) {
      const hit = intervals.filter((h) => h.ms === ms);
      for (const h of hit) { try { h.fn(); } catch {} }
      return hit.length;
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
}

const GROUP_PLAN = {
  facts: [{
    text: '小明下周三去面试',
    speaker: 'u1',
    about_qq: 'u1',
    importance: 0.8,
    tier: 'long',
    evidence: { quote: '我下周三去面试' },
  }],
  people: [{
    qq: 'u1',
    handle: { text: '聊面试时直接说重点', speaker: 'u1', quote: '我下周三去面试' },
    impression: { text: '做事很认真', speaker: 'u1', quote: '我下周三去面试' },
    like: { text: '喜欢', speaker: 'u1', quote: '我下周三去面试' },
  }],
  relations: [{
    subj: '小明', subj_qq: 'u1', pred: '同事', obj: '小红', obj_qq: 'u2',
    speaker: 'u1', quote: '小红是我同事',
  }],
  chat: { vibe: '务实', topics: '找工作', impression: '互相帮忙' },
};

function groupLedger(now = Date.now()) {
  return [
    { chatId: 'g1', kind: 'group', uid: 'u1', name: '小明', text: '我下周三去面试，有点紧张', at: now - 180_000 },
    { chatId: 'g1', kind: 'group', uid: 'u2', name: '小红', text: '加油，面试完告诉我们', at: now - 120_000 },
    { chatId: 'g1', kind: 'group', uid: 'u1', name: '小明', text: '小红是我同事', at: now - 60_000 },
  ];
}

function catchUpLedger(now, n = 5, chatId = 'g1', kind = 'group') {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    out.push({
      chatId, kind,
      uid: i % 2 ? 'u2' : 'u1',
      name: i % 2 ? '小红' : '小明',
      text: `第${i + 1}条：周末的安排再确认一下细节，别到时候忘了`,
      at: now - (n - i) * 60_000,
    });
  }
  return out;
}

/* ---------------- T20：冲突重放纯编排 ---------------- */

test('T20：replayReviewWrites 失败重读重放同一 apply（不重调模型语义），3 次仍失败返回失败', () => {
  let calls = 0;
  let reloads = 0;
  const ok = replayReviewWrites({
    apply: () => {
      calls += 1;
      return calls === 1 ? { ok: false, reason: 'save-failed' } : { ok: true, stats: { facts: 1 } };
    },
    reload: () => { reloads += 1; },
    attempts: 3,
  });
  assert.equal(ok.ok, true);
  assert.equal(calls, 2, '首次失败后重放一次');
  assert.equal(reloads, 1, '重放前 reload');

  let n = 0;
  const bad = replayReviewWrites({
    apply: () => { n += 1; return { ok: false, reason: 'still' }; },
    reload: () => {},
    attempts: 3,
  });
  assert.equal(bad.ok, false);
  assert.equal(n, 3, '最多重放 3 次');
  assert.equal(bad.reason, 'still');
});

/* ---------------- 路由与手动整理 ---------------- */

test('T31a：GET /consolidate 返回 review 状态默认形状（默认开/预算/短印象）', async () => {
  const b = await boot();
  try {
    const r = await b.call('/consolidate', { method: 'GET' });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    const rv = r.body.review;
    assert.ok(rv, '必须带 review 字段');
    assert.equal(rv.enabled, true, '默认 enabled=true');
    assert.equal(rv.usedToday, 0);
    assert.equal(rv.dailyBatches, 12);
    assert.equal(rv.catchUpAt, 0);
    assert.equal(rv.badBatches, 0);
    assert.deepEqual(rv.shortTerm, { enabled: true, inject: true });
    assert.ok(rv.last && typeof rv.last === 'object');
    assert.equal(rv.last.added, 0);
  } finally { await b.done(); }
});

test('T31b：POST /memory/review —— 仅 POST 405 / masterOff 409 / review 关闭拒绝', async () => {
  const b = await boot();
  try {
    const g = await b.call('/memory/review', { method: 'GET' });
    assert.equal(g.status, 405);
    assert.equal(g.body.ok, false);
  } finally { await b.done(); }

  const off = await boot({ config: { enabled: false } });
  try {
    const r = await off.call('/memory/review', { method: 'POST', body: { chatId: 'g1' } });
    assert.equal(r.status, 409);
    assert.equal(r.body.ok, false);
    assert.match(r.body.message, /总开关/);
  } finally { await off.done(); }

  const dis = await boot({ config: { memory: { review: { enabled: false } } } });
  try {
    const r = await dis.call('/memory/review', { method: 'POST', body: { chatId: 'g1', kind: 'group' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, false);
    assert.match(r.body.message, /关着/);
    assert.equal(dis.modelCalls(), 0);
    const st = await dis.call('/consolidate', { method: 'GET' });
    assert.equal(st.body.review.enabled, false);
  } finally { await dis.done(); }
});

test('T31c：POST /memory/review dry:true 只回取料/计划摘要，不写盘不调模型（journal 回退）', async () => {
  const now = Date.now();
  const b = await boot({
    journalRows: [
      { id: 'jr1', at: now - 120_000, chatId: 'u1', sender: '小明', role: 'user', kind: 'chat', text: '我们聊聊面试准备吧' },
      { id: 'jr2', at: now - 60_000, chatId: 'u1', sender: '小明', role: 'user', kind: 'chat', text: '下周三就要去了' },
    ],
  });
  try {
    const beforeMem = b.memory();
    const r = await b.call('/memory/review', { method: 'POST', body: { chatId: 'u1', kind: 'c2c', dry: true } });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.dry, true);
    assert.equal(r.body.chatId, 'u1');
    assert.equal(r.body.kind, 'c2c');
    assert.equal(r.body.rows, 2);
    assert.ok(r.body.chars > 0);
    assert.ok(r.body.promptChars > 0);
    assert.equal(r.body.sourceKind, 'journal', '无账本时回退 journal');
    assert.equal(b.modelCalls(), 0, 'dry 不调模型');
    assert.equal(b.state(), null, 'dry 不写状态文件');
    assert.equal(b.shortTerm(), null, 'dry 不写 short-term');
    assert.deepEqual(b.memory(), beforeMem, 'dry 不改记忆');
  } finally { await b.done(); }
});

test('T31d：手动整理（group）：写 facts/relations/群印象、evidence 契约、manual 不占日预算', async () => {
  const now = Date.now();
  const b = await boot({
    ledger: groupLedger(now),
    reply: JSON.stringify(GROUP_PLAN),
  });
  try {
    const r = await b.call('/memory/review', { method: 'POST', body: { chatId: 'g1', kind: 'group' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
    assert.equal(r.body.added, 1);
    assert.equal(r.body.chat, true, '群印象 3 行/2 人应写入');
    assert.equal(r.body.relations, 1);
    assert.equal(b.modelCalls(), 1);

    const mem = b.memory();
    const fact = mem.chats?.g1?.find((x) => x === '小明下周三去面试');
    assert.ok(fact, 'fact 写入 chat 层');
    const meta = mem.meta.chats.g1[fact];
    assert.equal(meta.about, 'u1');
    assert.equal(meta.importance, 0.8);
    assert.equal(meta.tier, 'long');
    assert.equal(meta.src.speaker, 'u1');
    assert.ok(Array.isArray(meta.evidence) && meta.evidence.length >= 1, 'evidence 落账');
    assert.equal(meta.evidence[0].kind, 'memory-review');
    assert.equal(meta.evidence[0].quote, '我下周三去面试');

    // 默认 profiles.enabled=false：人物档案不写（也不生成 disk 文件）
    assert.equal(b.profiles(), null, 'profiles 默认关不写');
    const cp = b.chatProfiles();
    assert.ok(Array.isArray(cp) && cp.length === 1, '群印象行');
    assert.equal(cp[0].chatId, 'g1');
    assert.equal(cp[0].vibe, '务实');
    assert.equal(cp[0].topics, '找工作');
    assert.equal(cp[0].impression, '互相帮忙');

    const st = b.state();
    assert.ok(st, '状态落盘');
    assert.equal(st.batches.count, 0, '手动不占日预算（D10）');
    assert.ok(st.reviewAttemptAt > 0);
    assert.equal(st.lastReview.chatId, 'g1');
    assert.equal(st.lastReview.source, 'manual');
    assert.equal(st.lastReview.ok, true);
    assert.ok(st.lastReview.added >= 1);
    assert.ok(st.processed[localDay(now)].attempted.g1 >= 1, 'attempted 游标推进');

    const g = await b.call('/consolidate', { method: 'GET' });
    assert.equal(g.body.review.usedToday, 0);
    assert.equal(g.body.review.last.chatId, 'g1');
    assert.equal(g.body.review.badBatches, 0);
  } finally { await b.done(); }
});

test('T31e：手动整理（c2c）：shortTerm 落 short-term.json，不写群印象', async () => {
  const now = Date.now();
  const b = await boot({
    ledger: [
      { chatId: 'u1', kind: 'c2c', uid: 'u1', name: '小明', text: '最近在准备面试，有点紧张', at: now - 120_000 },
      { chatId: 'u1', kind: 'c2c', uid: 'u1', name: '小明', text: '下周三就要去了', at: now - 60_000 },
    ],
    reply: JSON.stringify({ shortTerm: '在聊面试，有点紧张' }),
  });
  try {
    const r = await b.call('/memory/review', { method: 'POST', body: { chatId: 'u1', kind: 'c2c' } });
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
    assert.equal(r.body.shortTerm, true);
    const st = b.shortTerm();
    assert.ok(st && st.chats?.u1, 'short-term.json 写入');
    assert.equal(st.chats.u1.text, '在聊面试，有点紧张');
    assert.ok(st.chats.u1.through > 0);
    assert.equal(b.chatProfiles(), null, '私聊不写群印象');
    assert.equal((b.memory().chats?.u1 || []).length, 0, '无 facts 时不写');
  } finally { await b.done(); }
});

test('T25/T26：U43 护栏接新路径——profiles like/ownerFields/stability 事件 + facts 信念限幅 evidence', async () => {
  const now = Date.now();
  const b = await boot({
    config: {
      profiles: { enabled: true },
      stability: { enabled: true, guard: { mode: 'clamp', maxNewProfileSentencesPerDay: 1, facts: true, maxConfidenceUpPerDay: 0.5 } },
    },
    profiles: [{
      key: 'u1', name: '小明', impression: '旧印象', tips: '旧相处', dislikes: '', style: '', persona: '',
      ownerFields: ['tips'], addresses: { '*': '小明' }, at: 1, hits: 1,
    }],
    ledger: groupLedger(now),
    reply: JSON.stringify({
      facts: [{
        text: '小明下周三去面试', speaker: 'u1', about_qq: 'u1', evidence: { quote: '我下周三去面试' },
      }],
      people: [{
        qq: 'u1',
        handle: { text: '别催他', speaker: 'u1', quote: '我下周三去面试' },
        impression: { text: '做事很认真', speaker: 'u1', quote: '我下周三去面试' },
        like: { text: '喜欢', speaker: 'u1', quote: '我下周三去面试' },
      }],
    }),
  });
  try {
    const r = await b.call('/memory/review', { method: 'POST', body: { chatId: 'g1', kind: 'group' } });
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
    assert.equal(r.body.profiles, 1);
    const profs = b.profiles();
    assert.ok(Array.isArray(profs));
    const row = profs.find((x) => x.key === 'u1');
    assert.ok(row, '档案行存在');
    assert.equal(row.tips, '旧相处', 'ownerFields 锁定字段跳过');
    assert.match(row.impression, /做事很认真/);
    assert.ok(Array.isArray(row.tags) && row.tags.includes('喜欢'), 'like → addAutoTag');
    assert.equal(row.tagsBy, 'auto');
    const stb = b.stability();
    assert.ok(stb, 'stability.json 落了事件');
    const evs = (stb.events || []).filter((e) => e.layer === 'profiles' && e.actor === 'memory-review');
    assert.ok(evs.length >= 1, 'profiles 写入走 guardProfileWrite（actor=memory-review）');
    assert.ok(evs.some((e) => ['write', 'clamp', 'warn'].includes(String(e.kind))), '事件类型合法');

    const mem = b.memory();
    const m = mem.meta.chats.g1['小明下周三去面试'];
    assert.ok(m && Array.isArray(m.evidence), 'evidence 已写');
    const ev = m.evidence.find((x) => x.kind === 'memory-review');
    assert.ok(ev, 'memory-review 来源 evidence 在');
    assert.equal(ev.relation, 'reinforce', 'facts:true 时 evidence 带 relation/delta');
    assert.ok(Number.isFinite(Number(ev.delta)), 'delta 为数字');
  } finally { await b.done(); }
});

test('T25b：profiles.enabled 默认 false 时手动整理不写 people（U43 不触发）', async () => {
  const now = Date.now();
  const b = await boot({ ledger: groupLedger(now), reply: JSON.stringify(GROUP_PLAN) });
  try {
    const r = await b.call('/memory/review', { method: 'POST', body: { chatId: 'g1', kind: 'group' } });
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
    assert.equal(r.body.profiles, 0);
    assert.equal(b.profiles(), null);
  } finally { await b.done(); }
});

/* ---------------- catchUp 定时 / 预算 / 坏批 / 冷却 ---------------- */

test('T31f/T16/T17/T21：15min 定时 catchUp —— 候选≥阈值、预算先落盘再调模型、冷却跳过', async () => {
  const now = Date.now();
  const b = await boot({
    config: { memory: { review: { catchUpMinLines: 5, groupWindowHours: 24 } } },
    ledger: catchUpLedger(now, 5),
    reply: JSON.stringify({
      facts: [{ text: '大家约好周末见', speaker: 'u1', about_qq: 'u1', evidence: { quote: '周末的安排再确认一下细节' } }],
    }),
  });
  try {
    assert.equal(b.fireMs(15 * 60_000), 1, '应登记 15min 记忆整理补漏定时器');
    await waitFor(() => b.modelCalls() === 1, 5000, 'catchUp 调模型一次');
    await waitFor(() => Boolean(b.state()?.lastReview), 3000, '状态落盘');
    const st = b.state();
    assert.equal(st.batches.count, 1, '自动路径预算 +1（先落盘再调模型）');
    assert.ok(st.reviewAttemptAt > 0, '记录尝试时刻');
    assert.equal(st.lastReview.source, 'catchUp');
    assert.equal(st.lastReview.ok, true);
    assert.ok(st.processed[localDay(now)].attempted.g1 >= 5, 'attempted 游标记到批尾');
    assert.ok((b.memory().chats?.g1 || []).includes('大家约好周末见'), 'fact 落盘');

    // 冷却 6h 内再 tick：不调模型、不再扣预算
    b.fireMs(15 * 60_000);
    await sleep(120);
    assert.equal(b.modelCalls(), 1, '冷却内不重复调模型');
    assert.equal(b.state().batches.count, 1);
  } finally { await b.done(); }
});

test('T17：日预算耗尽 —— 清掉冷却后再 tick 也受 dailyBatches=1 限制，不调模型不扣额', async () => {
  const now = Date.now();
  const b = await boot({
    config: { memory: { review: { catchUpMinLines: 5, dailyBatches: 1 } } },
    ledger: catchUpLedger(now, 5),
    reply: JSON.stringify({ facts: [] }),
  });
  try {
    b.fireMs(15 * 60_000);
    await waitFor(() => b.modelCalls() === 1, 5000, '第一次 catchUp');
    await waitFor(() => Boolean(b.state()?.lastReview), 3000, '首轮结束');
    assert.equal(b.state().batches.count, 1);
    // 清冷却戳（模拟 6h 后），预算仍应挡住
    b.editState((s) => ({ ...s, reviewAttemptAt: 0, lastConsolidate: null }));
    b.fireMs(15 * 60_000);
    await sleep(150);
    assert.equal(b.modelCalls(), 1, '预算耗尽不再调模型');
    assert.equal(b.state().batches.count, 1, '不超扣');
  } finally { await b.done(); }
});

test('T19/T18：badBatches 连续 3 次格式失败后跳过；attempted 前进后不再重试', async () => {
  const now = Date.now();
  const b = await boot({
    config: { memory: { review: { catchUpMinLines: 5, groupWindowHours: 24 } } },
    ledger: catchUpLedger(now, 5),
    reply: '这不是 JSON',
  });
  try {
    const resetCd = () => b.editState((s) => ({ ...s, reviewAttemptAt: 0, lastConsolidate: null }));
    b.fireMs(15 * 60_000);
    await waitFor(() => b.modelCalls() === 1, 5000, '坏批第 1 次');
    await waitFor(() => b.state()?.lastReview?.ok === false, 3000, '第 1 次记失败');
    let st = b.state();
    let keys = Object.keys(st.badBatches || {});
    assert.equal(keys.length, 1);
    assert.match(keys[0], /^.+?\|g1\|\d+$/);
    assert.equal(st.badBatches[keys[0]].formatErrors, 1);
    assert.ok(!(st.processed?.[localDay(now)]?.attempted?.g1 > 0), '未达 3 次不前进 attempted');
    assert.equal(st.batches.count, 1, '坏批也消耗预算（模型已调用）');

    resetCd();
    b.fireMs(15 * 60_000);
    await waitFor(() => b.modelCalls() === 2, 5000, '坏批第 2 次');
    await waitFor(() => (Object.values(b.state().badBatches || {})[0]?.formatErrors || 0) === 2, 3000, '计数 2');
    resetCd();
    b.fireMs(15 * 60_000);
    await waitFor(() => b.modelCalls() === 3, 5000, '坏批第 3 次');
    await waitFor(() => (Object.values(b.state().badBatches || {})[0]?.formatErrors || 0) === 3, 3000, '计数 3');
    st = b.state();
    assert.ok(st.processed[localDay(now)].attempted.g1 >= 5, '第 3 次 skip：attempted 前进');
    assert.ok(Array.isArray(st.processed[localDay(now)].idle?.g1), '同时标 idle 区间');

    resetCd();
    b.fireMs(15 * 60_000);
    await sleep(200);
    assert.equal(b.modelCalls(), 3, '跳过该批后不再重试（无候选不调模型）');
  } finally { await b.done(); }
});

test('T16：预算/状态落盘失败时模型未被调用（reserve 落盘在调模型之前）', async () => {
  const now = Date.now();
  const b = await boot({
    config: { memory: { review: { catchUpMinLines: 5 } } },
    ledger: catchUpLedger(now, 5),
    reply: JSON.stringify({ facts: [] }),
    stateDirAsFile: true,
  });
  try {
    b.fireMs(15 * 60_000);
    await sleep(200);
    assert.equal(b.modelCalls(), 0, '状态写不下去绝不调模型');
  } finally { await b.done(); }
});

test('源码契约：MEMORY_TOOLS/路由/定时/注入位置/单写者/applyReviewPlan 同步无 await', () => {
  const hostSrc = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const toolsSrc = readFileSync(new URL('../ts-src/tools.ts', import.meta.url), 'utf8');
  assert.match(hostSrc, /const MEMORY_TOOLS = new Set\(\['memory_search', 'memory_note', 'memory_review'\]\)/);
  assert.match(hostSrc, /route\('\/memory\/review'/);
  assert.match(hostSrc, /timers\.every\([^\n]*runCatchUp[^\n]*15 \* 60_000, '记忆整理补漏'\)/);
  assert.match(hostSrc, /return \[recentSec, shortTermSec, dynBody\]\.filter\(Boolean\)\.join\('\\n'\)/);
  assert.match(hostSrc, /legacyWrites: \(\) => !reviewOn\(\)/);
  assert.match(hostSrc, /memoryReview: \(req\) => runReview\(/);
  assert.match(hostSrc, /const shortTermStore = createShortTermStore\(\{/);
  assert.match(hostSrc, /POST 记忆整理|route\('\/memory\/review'/);
  // 同会话工具冷却（lastReviewByChat + toolCooldownMinutes）与同轮一次（tools.ts reviewCalls）
  assert.match(hostSrc, /state\.lastReviewByChat\?\.\[cid\]/);
  assert.match(hostSrc, /toolCooldownMinutes/);
  assert.match(hostSrc, /刚整理过，稍后再试/);
  assert.match(toolsSrc, /turnRef\.reviewCalls/);
  assert.match(toolsSrc, /本轮已经整理过了/);
  assert.match(toolsSrc, /REVIEW_TOOL_NAME/);
  // applyReviewPlan 必须同步（源码切片内无 await）
  const i0 = hostSrc.indexOf('function applyReviewPlan');
  assert.ok(i0 > 0, '找不到 applyReviewPlan');
  const i1 = hostSrc.indexOf('const reviewCore =', i0);
  assert.ok(i1 > i0);
  const slice = hostSrc.slice(i0, i1);
  assert.doesNotMatch(slice, /\bawait\b/, 'applyReviewPlan 内不得有 await（同步可重放）');
  // memoryStatic 不得注入 shortTerm / 近期印象
  const s0 = hostSrc.indexOf('function memoryStatic');
  const s1 = hostSrc.indexOf('function memoryDynamic', s0);
  const staticSlice = hostSrc.slice(s0, s1);
  assert.doesNotMatch(staticSlice, /shortTerm|近期印象/, 'shortTerm 只进易变段');
});

/* ---------------- memoryDynamic shortTerm 注入（真事件 → /mind 预览） ---------------- */

async function freePort() {
  return await new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function bootInbound({ config = {}, shortTerm = null, event = null } = {}) {
  const fakePort = await freePort();
  const evt = event || {
    content: '在吗', eventId: 'E-U1', msgId: 'M-U1', at: Date.now(), mentioned: true,
    chat: { chatId: 'U1', kind: 'c2c', name: '私聊' },
    sender: { name: '小明', openid: 'U1', uin: '10001' },
    attachments: [], elements: [],
  };
  const roostSrv = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return; }
    if (u.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': hi\n\n');
      res.write(`data: ${JSON.stringify({ type: 'welcome', seq: 1 })}\n\n`);
      const t = setTimeout(() => {
        res.write(`data: ${JSON.stringify({ type: 'event', seq: 2, event: 'message', data: evt })}\n\n`);
      }, 20);
      res.on('close', () => clearTimeout(t));
      return;
    }
    if (u.pathname === '/rpc') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let method = '';
        try { method = JSON.parse(body).method; } catch {}
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data: method === 'system.ping' ? { pong: 1 } : {} }));
      });
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => roostSrv.listen(fakePort, '127.0.0.1', r));

  const dir = mkdtempSync(join(tmpdir(), 'roost-mr-inb-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const hostPort = await freePort();
  writeFileSync(join(data, 'memory.json'), JSON.stringify(BASE_MEMORY), 'utf8');
  if (shortTerm) writeFileSync(join(data, 'short-term.json'), JSON.stringify(shortTerm), 'utf8');
  writeFileSync(join(data, 'config.json'), JSON.stringify({
    server: { port: hostPort, token: '' },
    ownerAliases: [OWNER],
    speakUp: { chatId: OWNER },
    memory: { enabled: true, consolidateChat: 'consolidate', ...(config.memory || {}) },
    roostHost: {
      enabled: true, url: `http://127.0.0.1:${fakePort}`, token: '', transport: 'sse',
      merge: { waitSec: 0.01, maxSec: 0.05, groupWaitSec: 0.01, groupMaxSec: 0.05 },
    },
    ...config,
    memory: { enabled: true, consolidateChat: 'consolidate', ...(config.memory || {}) },
  }), 'utf8');

  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const routes = new Map();
  const cleanups = [];
  const agent = {
    id: 'a1',
    ctx: {
      systemPrompt: { context: noopOff },
      tools: { schemas: () => [], restrict: noopOff, register: noopOff },
    },
  };
  const svc = {
    create: async () => ({ id: 'w1', sessionId: 's1' }),
    rename: async () => {}, get: () => null, list: () => [{ id: 'w1' }],
    resolveAgent: async () => ({ agent }),
  };
  const ctx = {
    agents: { get: () => agent, list: () => [agent], create: async () => agent },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's2' }) },
    systemPrompt: { context: noopOff },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noopOff; } },
    config: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    effect: (cb) => { const o = typeof cb === 'function' ? cb() : null; if (typeof o === 'function') cleanups.push(o); return noopOff; },
    on: () => noopOff,
    get: () => svc,
    dataDir: data,
    dir,
  };
  const host = await import(`../src/host.js?mrinb=${Date.now()}-${Math.random()}`);
  applyOfflineHost(host, ctx);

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
      method, url: `/roost/api${path}`, headers: { host: '127.0.0.1:8931' },
      async *[Symbol.asyncIterator]() { if (body !== undefined && body !== null) yield JSON.stringify(body); },
    };
    await h(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    return { status: res.statusCode, body: res.body };
  };

  return {
    call,
    done: async () => {
      for (const c of cleanups) { try { c(); } catch {} }
      await sleep(40);
      roostSrv.closeAllConnections?.();
      await new Promise((r) => roostSrv.close(() => r()));
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    },
  };
}

test('T31g：memoryDynamic 注入 shortTerm（仅私聊新鲜 → /mind dynamicText；static 不含）', async () => {
  const now = Date.now();
  const b = await bootInbound({
    shortTerm: { v: 1, chats: { U1: { text: '在聊面试，有点紧张', at: now, through: now } } },
  });
  try {
    let body = null;
    const t0 = Date.now();
    /**
     * 等待窗口 5000 → 15000：与 T31h 同型，慢机 / 串行全量负载下入站事件到
     * SSE 场景就绪可能超过 5s；只放宽失败前的等待上限，不改轮询与断言。
     */
    while (Date.now() - t0 < 15000) {
      const r = await b.call('/mind?chatId=U1');
      if (r.body?.scene?.chatId === 'U1') { body = r.body; break; }
      await sleep(30);
    }
    assert.ok(body, '入站事件后 /mind 应有 U1 场景');
    assert.match(body.memoryDynamicText, /【近期印象】\n在聊面试，有点紧张/, 'shortTerm 注入易变段');
    assert.doesNotMatch(body.memoryStaticText, /近期印象|在聊面试/, '稳定段不得混入 shortTerm');
    const dynIdx = body.memoryDynamicText.indexOf('【近期印象】');
    assert.ok(dynIdx >= 0);
  } finally { await b.done(); }
});

test('T31h：shortTerm.inject=false 或 review.enabled=false 时不注入', async () => {
  const now = Date.now();
  const seed = { v: 1, chats: { U1: { text: '在聊面试，有点紧张', at: now, through: now } } };
  for (const cfg of [
    { memory: { review: { shortTerm: { inject: false } } } },
    { memory: { review: { enabled: false } } },
  ]) {
    const b = await bootInbound({ config: cfg, shortTerm: seed });
    try {
      let body = null;
      const t0 = Date.now();
      /**
       * 等待窗口 5000 → 15000 → 30000：慢机 / 串行全量负载下，入站事件到 SSE 场景就绪
       * 可能超过 5s，重负载实测最长 17.54s 亦超过 15s（242 报告 §4/§8）；放宽上限只影响失败
       * 前的等待时长，不影响「就绪即返回」的轮询语义与断言。
       */
      while (Date.now() - t0 < 30000) {
        const r = await b.call('/mind?chatId=U1');
        if (r.body?.scene?.chatId === 'U1') { body = r.body; break; }
        await sleep(30);
      }
      assert.ok(body, '场景应就绪');
      assert.doesNotMatch(body.memoryDynamicText, /近期印象/, `不该注入：${JSON.stringify(cfg)}`);
    } finally { await b.done(); }
  }
});
