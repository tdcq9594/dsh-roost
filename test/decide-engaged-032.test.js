/**
 * 032：接话遗留修复（engagedUntil / joinTopic / leaveTopic、/active 全局 off 恢复）。
 *
 * 覆盖：
 *   · joinTopic 后 3 分钟内普通群消息 joined=true（不受 22% 抽签挡住），边界整点失效；
 *   · leaveTopic 立即失效并清场景状态（forgetRoom）；
 *   · 非群聊（c2c/dm）调用 joinTopic/leaveTopic 为空操作；
 *   · 静默时段 [1,8) 与 joined 的既有顺序（028：quietHours 在 joined 之前，不改）；
 *   · 宿主接线：/active → joinTopic + 全局 off 时写会话级 chat；/silent N 与 /silent → leaveTopic。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDecider, DEFAULT_POLICY, ENGAGE_MS, responseModeOf } from '../src/roost-decide.js';
import { freePort } from './free-port-helper.js';

const T0 = new Date(2026, 0, 1, 12, 0, 0).getTime();

const decideCfg = (policy = {}, extra = {}) => ({
  enabled: true,
  roostHost: {
    decide: {
      _schema: 2,
      policy: { ...DEFAULT_POLICY, ...policy },
      triggers: { private: true, mention: true, quote: true, name: true, poke: false },
      responseMode: 'chat',
      ignoreWords: ['/'],
      wakeWords: [],
      overrides: {},
      merge: { waitSec: 1.5, maxSec: 10, adaptive: true },
      ...extra,
    },
  },
});

const groupMsg = (extra = {}) => ({
  chat: { kind: 'group', chatId: 'G' },
  sender: { openid: 'U1', name: '群友' },
  msgId: `m-${Math.random()}`,
  content: '随便聊点什么',
  ...extra,
});

const c2cMsg = (extra = {}) => ({
  chat: { kind: 'c2c', chatId: 'U1' },
  sender: { openid: 'U1', name: '主人' },
  msgId: 'p-1',
  content: '你好',
  ...extra,
});

function mkDecider({ cfg = decideCfg(), now = () => T0, random = () => 0.99 } = {}) {
  return createDecider({
    cfg: () => cfg,
    now: () => now(),
    random: () => random(),
    ownerIds: () => [],
    isOwnMessage: null,
    moodChatty: () => 1,
    isMuted: () => false,
    paceOf: () => undefined,
    wakeWordsOf: () => [],
    groupDecide: null,
    isBotSender: () => false,
  });
}

test('032 joinTopic：3 分钟内 joined=true，普通群消息不被 22% 抽签挡住', () => {
  let t = T0;
  const d = mkDecider({ now: () => t, random: () => 0.99 });
  // 对照：未 join 时普通群消息被抽签挡住（0.99 >= 0.22）
  const before = d.check(groupMsg({ msgId: 'm0' }));
  assert.equal(before.go, false);
  assert.equal(before.reason, '本次旁听');

  d.joinTopic('G');
  assert.equal(d.snapshot().G.engagedUntil, T0 + ENGAGE_MS);
  const after = d.check(groupMsg({ msgId: 'm1' }));
  assert.equal(after.go, true, 'joinTopic 后 joined=true，走 engaged 分支');
  assert.equal(after.mode, 'engaged');
  assert.equal(after.tier, 'continue');
});

test('032 joinTopic：3 分钟整点边界（t = +180000 已过期）', () => {
  let t = T0;
  const near = mkDecider({ now: () => t, random: () => 0.99 });
  near.joinTopic('G');
  t = T0 + ENGAGE_MS - 1;
  const still = near.check(groupMsg({ msgId: 'm-near' }));
  assert.equal(still.go, true, '+179999ms 仍在 3 分钟内');

  let t2 = T0;
  const exact = mkDecider({ now: () => t2, random: () => 0.99 });
  exact.joinTopic('G');
  t2 = T0 + ENGAGE_MS;
  const expired = exact.check(groupMsg({ msgId: 'm-exact' }));
  assert.equal(expired.go, false, '+180000ms 整点已过期，回到抽签');
  assert.equal(expired.reason, '本次旁听');
});

test('032 leaveTopic：立即失效，并清掉场景状态（forgetRoom）与最近判定', () => {
  const d = mkDecider();
  d.joinTopic('G');
  const joined = d.check(groupMsg({ msgId: 'm1' }));
  assert.equal(joined.go, true);
  const sceneId = joined.sceneId;
  assert.ok(sceneId, '应有场景 id');
  assert.ok(d.scenes.context('G', sceneId).length > 0, '场景里应有刚观察到的消息');
  assert.ok(d.recent().some((r) => r.chatId === 'G'), '最近判定里有 G');

  d.leaveTopic('G');
  assert.equal(d.snapshot().G.engagedUntil, 0);
  assert.deepEqual(d.scenes.context('G', sceneId), [], 'forgetRoom 后场景状态不残留');
  assert.equal(d.recent().some((r) => r.chatId === 'G'), false, 'recent 里也不残留 G');

  const after = d.check(groupMsg({ msgId: 'm2' }));
  assert.equal(after.go, false);
  assert.equal(after.reason, '本次旁听');
});

test('032 leaveTopic 清零连续接话计数 engagedRun，重新 /active 后不被旧计数拒绝', () => {
  const d = mkDecider({
    cfg: decideCfg({ engagedEnabled: true, engagedMax: 4, interjectChance: 0, proactiveEnabled: false, quietHours: [] }),
    random: () => 0.99,
  });
  for (let i = 0; i < 4; i += 1) d.noteReplied('G', { mode: 'engaged', text: '嗯' });
  assert.equal(d.snapshot().G.engagedRun, 4, '连续接话达到 engagedMax');
  d.leaveTopic('G');
  assert.equal(d.snapshot().G.engagedRun, 0, '退出话题清零 engagedRun');
  d.joinTopic('G');
  const v = d.check(groupMsg({ msgId: 'm-after-active' }));
  assert.equal(v.go, true, '/active 后普通消息不再因旧 engagedRun 被拒');
  assert.equal(v.mode, 'engaged');
  assert.equal(v.reason, '群内公开发言，等待查看机会');
});

test('032 非群聊（c2c/dm）joinTopic/leaveTopic 为空操作', () => {
  const d2 = mkDecider();
  d2.joinTopic('U2', 'c2c');
  assert.equal(d2.snapshot().U2?.engagedUntil ?? 0, 0, '显式 kind=c2c 不生效');
  d2.joinTopic('U3', 'dm');
  assert.equal(d2.snapshot().U3?.engagedUntil ?? 0, 0, '显式 kind=dm 不生效');

  d2.joinTopic('G2', 'group');
  assert.ok(d2.snapshot().G2.engagedUntil > 0, '显式 kind=group 生效');
  d2.leaveTopic('G2', 'c2c');
  assert.ok(d2.snapshot().G2.engagedUntil > 0, '非群 leave 空操作，不清群 engagedUntil');
  d2.leaveTopic('G2');
  assert.equal(d2.snapshot().G2.engagedUntil, 0);
});

test('032 既有顺序不变：静默时段 [1,8) 在 joined 之前，02:00 普通消息仍按静默时段拦截', () => {
  const twoAm = new Date(2026, 0, 1, 2, 0, 0).getTime();
  const d = mkDecider({ now: () => twoAm, random: () => 0.99 });
  d.joinTopic('G');
  const v = d.check(groupMsg({ msgId: 'm-quiet' }));
  assert.equal(v.go, false);
  assert.equal(v.reason, '静默时段', '028 顺序：quietHours 先于 joined，本任务不改顺序');
});

/* ------------------------------------------------------------------ */
/* 宿主接线（/active、/silent）                                         */
/* ------------------------------------------------------------------ */

async function bootHost(cfg = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-032-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const routes = new Map();
  const cleanups = [];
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
  const baseCfg = {
    server: { port: await freePort() },
    ownerAliases: ['owner1'],
    speakUp: { chatId: 'owner1' },
    roostHost: {
      url: 'http://127.0.0.1:6998',
      token: 't',
      enabled: false,
      decide: { _schema: 2, responseMode: 'off' },
    },
    memory: { enabled: true, consolidateChat: 'consolidate' },
    review: { enabled: false },
    ...cfg,
  };
  writeFileSync(join(data, 'config.json'), JSON.stringify(baseCfg), 'utf8');
  const host = await import(`../src/host.js?decide032=${Date.now()}-${Math.random()}`);
  host.apply(ctx);
  const api = ctx.__roostTest;
  const readCfg = () => JSON.parse(readFileSync(join(data, 'config.json'), 'utf8'));
  const cleanup = () => {
    for (const c of cleanups) { try { c(); } catch {} }
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  return { data, api, readCfg, cleanup };
}

const cmdMsg = (args = [], content = '/x') => ({
  chat: { chatId: 'G', kind: 'group' },
  sender: { openid: 'owner1', name: '主人' },
  args,
  content,
});

test('032 宿主接线：/active 后 engagedUntil>now 且全局 off 时写会话级 chat；/silent 后 engagedUntil=0', async () => {
  const b = await bootHost();
  try {
    assert.equal(typeof b.api?.runCommand, 'function');
    assert.equal(typeof b.api?.decide, 'function');

    // 全局 off：/active 清静音 → joinTopic → 删 override 后仍 off → 显式写 chat
    const r1 = await b.api.runCommand('active', cmdMsg([], '/active'));
    assert.match(r1, /恢复正常/);
    const snap1 = b.api.decide();
    assert.ok(snap1.G.engagedUntil > Date.now(), '/active 后 engagedUntil 应在未来');
    assert.ok(snap1.G.engagedUntil <= Date.now() + ENGAGE_MS + 5000);
    const cfg1 = b.readCfg();
    assert.equal(cfg1.roostHost.decide.overrides.G.responseMode, 'chat');
    assert.equal(responseModeOf(cfg1, 'G'), 'chat', '全局 off 下 /active 后该群确实恢复接话');

    // /quiet /chatty /normal 不改变 engagedUntil（与 V2 一致）
    const beforePace = b.api.decide().G.engagedUntil;
    assert.ok(beforePace > Date.now());
    await b.api.runCommand('quiet', cmdMsg([], '/quiet'));
    assert.equal(b.api.decide().G.engagedUntil, beforePace, '/quiet 不改 engagedUntil');
    await b.api.runCommand('chatty', cmdMsg([], '/chatty'));
    assert.equal(b.api.decide().G.engagedUntil, beforePace, '/chatty 不改 engagedUntil');
    await b.api.runCommand('normal', cmdMsg([], '/normal'));
    assert.equal(b.api.decide().G.engagedUntil, beforePace, '/normal 不改 engagedUntil');

    // /silent 5：时长静音 + leaveTopic（engagedUntil 归零）
    const r2 = await b.api.runCommand('silent', cmdMsg(['5'], '/silent 5'));
    assert.match(r2, /安静 5 分钟/);
    assert.equal(b.api.decide().G.engagedUntil, 0, '/silent N 后 engagedUntil 归零');

    // 再 /active 重新 join，然后 /silent 不带参 → off + leaveTopic
    await b.api.runCommand('active', cmdMsg([], '/active'));
    assert.ok(b.api.decide().G.engagedUntil > Date.now());
    const r3 = await b.api.runCommand('silent', cmdMsg([], '/silent'));
    assert.match(r3, /不接话/);
    assert.equal(b.api.decide().G.engagedUntil, 0, '/silent 不带参后 engagedUntil 归零');
    assert.equal(b.readCfg().roostHost.decide.overrides.G.responseMode, 'off');
  } finally {
    b.cleanup();
  }
});
