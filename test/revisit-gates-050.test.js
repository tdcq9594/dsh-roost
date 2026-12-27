/**
 * 050：回访与旁听修复回归。
 *
 * 覆盖 P1-1 记忆开关、P1-2 撤回消息、P2-6 旁听活跃、P3-11 人工日记、P2-5 回归。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createAutotelic } from '../src/autotelic.js';
import { ledgerPath, readLedger } from '../src/autotelic-ledger.js';
import { DEFAULT_POLICY } from '../src/roost-decide.js';
import { controlledFixture } from './controlled-turn-fixture.js';
import { freePort } from './free-port-helper.js';

function revisitFixture(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'revisit-050-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const f = controlledFixture(dir);
  const cfg = {
    enabled: true, heartbeatMin: 5, allowAct: true, seeds: ['星象'], maxPerDay: 2,
    ...(opts.cfg || {}),
  };
  const plan = { enabled: true, groups: ['room'], pauseUntil: 0, ...(opts.plan || {}) };
  const rows = opts.rows || ['昨天讨论过星象', '明天有新结果'].map((text, i) => ({
    id: 'msg' + i, at: f.t - (120 - i) * 60_000, text, kind: 'chat', role: 'user', chatId: 'room',
  }));
  const make = () => createAutotelic({
    dir, now: () => f.t, cfgOf: () => cfg,
    isChatAllowed: opts.isChatAllowed || (() => !f.block),
    decisionLog: { append: () => {} },
    revisit: {
      settings: () => plan,
      rowsOf: opts.rowsOf || (() => rows),
      run: f.turns.run,
      ...(opts.revisit || {}),
    },
  });
  const e = make();
  assert.equal(e.think().ok, true);
  f.t += 6 * 60_000;
  const ledger = () => readLedger(ledgerPath(dir), { limit: 0 }).rows;
  return { e, f, cfg, plan, rows, make, ledger };
}

test('050 P1-1 关记忆：不读旧聊天、不生成不发送；恢复后正常；生成中关闭取消外发', async t => {
  let off = true;
  let reads = 0;
  const rig = revisitFixture(t, {
    revisit: { memoryOff: () => off },
    rowsOf: () => { reads += 1; return rig.rows; },
  });
  await rig.e.tick();
  assert.equal(reads, 0, '关记忆时连旧聊天都不读');
  assert.equal(rig.f.calls.length, 0);
  assert.equal(rig.f.sent.length, 0);
  assert.equal(rig.ledger().length, 1, '只保留立项记录');

  off = false;
  rig.f.model = () => ({ ok: true, text: '最近星象观测有新进展吗？' });
  assert.equal((await rig.e.tick()).outcome, 'sent', '恢复记忆后正常回访');
  assert.equal(rig.f.sent.length, 1);

  let offDuring = false;
  const rig2 = revisitFixture(t, { revisit: { memoryOff: () => offDuring } });
  rig2.f.model = () => { offDuring = true; return { ok: true, text: '观测顺利吗？' }; };
  const r = await rig2.e.tick();
  assert.equal(r.outcome, 'forbidden');
  assert.equal(rig2.f.calls.length, 1);
  assert.equal(rig2.f.sent.length, 0, '生成中关记忆后不得发送');
  assert.equal(rig2.ledger().at(-1).verdict, 'reject');
});

test('050 P1-2 撤回消息：读取排除、恢复后正常、生成中撤回取消外发', async t => {
  const recalled = new Set(['ev-0']);
  const rows = [
    { id: 'msg0', eventId: 'ev-0', at: 0, text: '昨天讨论过星象', kind: 'chat', role: 'user', chatId: 'room' },
    { id: 'msg1', msgId: 'qq-1', at: 0, text: '明天有新结果', kind: 'chat', role: 'user', chatId: 'room' },
  ];
  const rig = revisitFixture(t, {
    rows,
    revisit: { recalled: (chatId, ids) => ids.some((id) => recalled.has(String(id))) },
  });
  rows[0].at = rig.f.t - 120 * 60_000;
  rows[1].at = rig.f.t - 119 * 60_000;
  await rig.e.tick();
  assert.equal(rig.f.calls.length, 0, '证据行被撤回后不生成回访');
  assert.equal(rig.f.sent.length, 0);
  assert.equal(rig.ledger().length, 1);

  recalled.clear();
  rig.f.model = () => ({ ok: true, text: '观测有新进展吗？' });
  assert.equal((await rig.e.tick()).outcome, 'sent');
  assert.equal(rig.f.sent.length, 1);

  const recalledDuring = new Set();
  const rows2 = [
    { id: 'm0', eventId: 'ev-0', at: 0, text: '昨天讨论过星象', kind: 'chat', role: 'user', chatId: 'room' },
    { id: 'm1', msgId: 'qq-1', at: 0, text: '明天有新结果', kind: 'chat', role: 'user', chatId: 'room' },
  ];
  const rig2 = revisitFixture(t, {
    rows: rows2,
    revisit: { recalled: (chatId, ids) => ids.some((id) => recalledDuring.has(String(id))) },
  });
  rows2[0].at = rig2.f.t - 120 * 60_000;
  rows2[1].at = rig2.f.t - 119 * 60_000;
  rig2.f.model = () => { recalledDuring.add('ev-0'); return { ok: true, text: '观测顺利吗？' }; };
  const r = await rig2.e.tick();
  assert.equal(r.outcome, 'forbidden');
  assert.equal(rig2.f.calls.length, 1);
  assert.equal(rig2.f.sent.length, 0, '生成中撤回后不得发送');
  assert.equal(rig2.ledger().at(-1).verdict, 'reject');
});

test('050 P2-5 回归：首个授权群被 isChatAllowed 拒绝时跳过并轮询到第二个可用群', async t => {
  const rig = revisitFixture(t, {
    plan: { groups: ['blocked', 'second'] },
    isChatAllowed: (id) => id !== 'blocked',
  });
  rig.f.cfg.awake.groups.push({ chatId: 'second', enabled: true });
  rig.rows.push(
    { id: 'b0', at: rig.f.t - 120 * 60_000, text: '昨天讨论过星象', kind: 'chat', role: 'user', chatId: 'blocked' },
    { id: 'b1', at: rig.f.t - 119 * 60_000, text: '明天有新结果', kind: 'chat', role: 'user', chatId: 'blocked' },
    { id: 's0', at: rig.f.t - 118 * 60_000, text: '另群昨天讨论过星象', kind: 'chat', role: 'user', chatId: 'second' },
    { id: 's1', at: rig.f.t - 117 * 60_000, text: '另群明天有新结果', kind: 'chat', role: 'user', chatId: 'second' },
  );
  const r = await rig.e.tick();
  assert.equal(r.outcome, 'sent');
  assert.equal(rig.f.calls.length, 1);
  assert.equal(rig.f.calls[0].chatId, 'second');
  assert.equal(rig.f.sent.length, 1);
  assert.equal(rig.f.sent[0].target, 'second');
});

test('050 P3-11 人工日记不进入回访观察（显式 kind=diary 与旧 cmd: 前缀）', async t => {
  const cases = [
    {
      label: '旧记录无标记，按 cmd: 前缀排除',
      rows: [
        { id: 'cmd:room:1', at: 0, text: '昨天讨论过星象', kind: 'chat', role: 'user', sender: '（主人让记的）', chatId: 'room' },
        { id: 'cmd:room:2', at: 0, text: '明天有新结果', kind: 'chat', role: 'user', sender: '（主人让记的）', chatId: 'room' },
      ],
    },
    {
      label: '新记录显式 kind=diary',
      rows: [
        { id: 'd1', at: 0, text: '昨天讨论过星象', kind: 'diary', role: 'user', sender: '（主人让记的）', chatId: 'room' },
        { id: 'd2', at: 0, text: '明天有新结果', kind: 'diary', role: 'user', sender: '（主人让记的）', chatId: 'room' },
      ],
    },
  ];
  for (const c of cases) {
    await t.test(c.label, async child => {
      const rig = revisitFixture(child, { rows: c.rows });
      c.rows.forEach((row, i) => { row.at = rig.f.t - (120 - i) * 60_000; });
      await rig.e.tick();
      assert.equal(rig.f.calls.length, 0, c.label);
      assert.equal(rig.f.sent.length, 0, c.label);
      assert.equal(rig.ledger().length, 1, c.label);
    });
  }
});

async function bootHost({ decide = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-050-'));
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
    ownerAliases: ['owner1'],
    speakUp: { chatId: 'owner1' },
    roostHost: {
      url: 'http://127.0.0.1:6998',
      token: 't',
      enabled: false,
      decide: {
        _schema: 2,
        responseMode: 'chat',
        policy: {
          ...DEFAULT_POLICY,
          quietHours: [], interjectChance: 0, engagedEnabled: false, proactiveEnabled: false,
        },
        triggers: { private: true, mention: true, quote: true, name: true, poke: true },
        ignoreWords: ['/'],
        wakeWords: [],
        overrides: {},
        ...decide,
      },
    },
    memory: { enabled: true, consolidateChat: 'consolidate' },
    review: { enabled: false },
  };
  writeFileSync(join(data, 'config.json'), JSON.stringify(cfg), 'utf8');
  const host = await import(`../src/host.js?revisit050=${Date.now()}-${Math.random()}`);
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

test('050 P2-6 旁听后刷新群活跃时间，不影响其它 awake 状态', async () => {
  const b = await bootHost({ decide: { responseMode: 'off' } });
  try {
    b.api.poke({
      chat: { chatId: 'G', kind: 'group' },
      sender: { openid: 'u1', name: '群友' },
      content: '随便聊两句',
      msgId: 'm1',
    });
    const file = join(b.data, 'awake.json');
    assert.equal(existsSync(file), true, '旁听后应落盘 awake 状态');
    const st = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(st.groups?.G?.lastUserAt > 0, '旁听刷新群活跃时间');
    assert.equal(st.c2c?.lastUserAt || 0, 0, '不改私聊活跃时间');
    assert.deepEqual(Object.keys(st.groups || {}), ['G'], '只记录被旁听的群');
  } finally {
    b.cleanup();
  }
});

test('050 P3-11 /diary 写入显式 kind=diary', async () => {
  const b = await bootHost();
  try {
    const out = await b.api.runCommand('diary', {
      chat: { chatId: 'G', kind: 'group' },
      sender: { openid: 'owner1', name: '主人' },
      args: ['今天很好'],
      content: '/diary 今天很好',
    });
    assert.equal(out, '记到日记里了。');
    const db = new DatabaseSync(join(b.data, 'journal.sqlite'));
    try {
      const row = db.prepare("SELECT id, kind, sender FROM journal WHERE id LIKE 'cmd:%'").get();
      assert.ok(row, '日记行已写入');
      assert.equal(row.kind, 'diary');
    } finally {
      db.close();
    }
  } finally {
    b.cleanup();
  }
});

test('050 宿主接线：回访读取走显式人格/记忆开关/撤回过滤，旁听刷新 awake，日记带标记', () => {
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.ok(host.includes("import { readRevisitRows } from './autotelic-revisit.js';"));
  assert.ok(host.includes('rowsOf: id => revisitRowsOf(id)'));
  assert.ok(host.includes('memoryOff: id => memoryOff(id)'));
  assert.ok(host.includes('recalled: (chatId, ids) => recalledStore.hasAny(chatId, ids)'));
  assert.ok(host.includes('pickSessionPersonaId(cfg.persona, keywordPick, id, id)'));
  assert.ok(host.includes('journal: journalStore'));
  assert.ok(host.includes('awake.noteUser(fields.chat.chatId, fields.chat.kind)'));
  assert.ok(host.includes("kind: 'diary'"));
});
