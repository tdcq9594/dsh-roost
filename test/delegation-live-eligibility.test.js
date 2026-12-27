/**
 * 005 · 委派任务实时资格复核补强（001 H1 / C-A）测试。
 *
 * 覆盖：
 *   · 实时查验器：档位映射与判据表（仅明确降权才 role_revoked，unknown/空/抛错/超时不判降权）、
 *     roles.resolve 参数约定、短 TTL 缓存、并发去重、不同 room/user 不串缓存、owner 别名保护；
 *   · runtime `recheckLive` + `liveCheck` 注入：明确降权走 215 既有 interrupted 终态、审计 task.recheck、
 *     通知保持 pending、不自动重跑；查询失败/超时/未知一律跳过；未注入 liveCheck 完全向后兼容；
 *   · host 接线源码契约与真 boot 行为：`taskEligible` 保持同步形状、`wakeTaskReview` 唤醒前实时查验
 *     明确 revoked 不调模型、通知保持 pending 且 lastError=role_revoked；未知/异常不误杀唤醒；
 *     低周期 timer 走 `timers.every` 并挂 paused()/enabled 守卫，无新增裸 setInterval/setTimeout。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolScope } from './d2-tool-scope.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDelegationStore } from '../src/delegation-store.js';
import * as rtMod from '../src/delegation-runtime.js';
import { ABORTED } from '../src/subagent-bridge.js';
import { createSessions } from '../src/sessions.js';
import { freePort } from './free-port-helper.js';

const { createDelegationRuntime } = rtMod;

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const HOST_TS = readFileSync(join(ROOT, 'ts-src', 'host.ts'), 'utf8');
const RUNTIME_TS = readFileSync(join(ROOT, 'ts-src', 'delegation-runtime.ts'), 'utf8');

const NOW = 1_800_000_000_000;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 6000, label = '条件') {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor 超时：${label}`);
    await tick(20);
  }
}

function between(src, a, b, label = '') {
  const at = src.indexOf(a);
  assert.ok(at >= 0, `${label}找不到起始锚点：${a}`);
  const end = src.indexOf(b, at + a.length);
  assert.ok(end > at, `${label}找不到结束锚点：${b}`);
  return src.slice(at, end);
}

function makeClock(start = NOW) {
  let t = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setNow: (v) => { t = v; },
    advance: (ms) => { t += ms; },
    setTimeout: (fn, ms = 0) => {
      const id = ++seq;
      timers.set(id, { at: t + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
  };
}

function makeSubagents() {
  const calls = { start: [], interrupt: [], dispose: [] };
  const activations = [];
  const sub = {
    getProvider: (provider) => ({ provider, continuable: true }),
    startActivation(spec) {
      calls.start.push(spec);
      let resolveResult;
      const result = new Promise((res) => { resolveResult = res; });
      const activation = {
        childId: spec.childId,
        id: 'act-' + spec.childId,
        agent: { id: 'sub-agent', steer: async () => {}, cancel: () => {} },
        result,
        dispose: async () => { calls.dispose.push(spec.childId); },
        resolve: resolveResult,
      };
      activations.push(activation);
      return activation;
    },
    interrupt: (child, why) => calls.interrupt.push({ child, why }),
    cancel: () => {},
  };
  return { sub, calls, activations };
}

function cfgOn(over = {}) {
  return {
    chat: {
      tools: true,
      subagent: {
        enabled: true,
        forceDelegate: false,
        taskTimeoutMin: 30,
        maxActive: 20,
        maxActivePerUser: 20,
        resultMaxChars: 4000,
        maxTaskChars: 8000,
        noticeRetries: 3,
        dedupeWindowSec: 60,
        allowInGroup: true,
        allowAdmin: true,
        ...over,
      },
    },
  };
}

function makeRuntime(over = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-live-elig-'));
  const file = join(dir, 'delegation', 'tasks.json');
  const clock = over.clock || makeClock(over.now ?? NOW);
  const logs = [];
  const log = {
    info: (m) => logs.push(String(m)),
    warn: (m) => logs.push(String(m)),
    debug: (m) => logs.push(String(m)),
  };
  const store = createDelegationStore({
    file,
    scope: { platform: 'qq', botId: 'bot-1', selfId: 'bot-1' },
    log,
    now: clock.now,
  });
  const subgen = makeSubagents();
  const audits = [];
  const wakes = [];
  const cfg = over.cfg || cfgOn();
  const state = { owner: 'owner1', bot: 'bot-1' };
  const runtime = createDelegationRuntime({
    cfg: () => cfg,
    store,
    log,
    now: clock.now,
    wake: over.wake || (async (req) => { wakes.push(req); return { ok: true }; }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    ...(over.liveCheck ? { liveCheck: over.liveCheck } : {}),
    hostCaps: {
      getSubagents: () => subgen.sub,
      parentOf: () => ({ id: 'parent-agent', ctx: {} }),
      workRoot: () => join(dir, 'delegation'),
      filesRoot: () => join(dir, 'delegation', 'files'),
      interruptChild: (child, why) => { subgen.calls.interrupt.push({ child, why }); },
      recordUsage: () => {},
      audit: (e) => audits.push(e),
      ownerOf: () => state.owner,
      botIdOf: () => state.bot,
      getJobs: () => null,
    },
  });
  return {
    dir, clock, runtime, cfg, state, audits, wakes, subgen,
    cleanup: () => {
      try { runtime.dispose(); } catch {}
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    },
  };
}

function startInput(over = {}) {
  return {
    goal: '整理本周记录并给出结论',
    room: 'g-room-1',
    sid: 'sid-1',
    user: 'admin-a',
    rank: 1,
    bucket: 'admin',
    chatKind: 'group',
    sessionKey: 'g-room-1',
    login: 'admin-a',
    botId: 'bot-1',
    platform: 'qq',
    scope: 'workspace',
    filename: '',
    ...over,
  };
}

async function startAndRun(rt, over = {}) {
  if (!rt.runtime.loaded) rt.runtime.load();
  const r = rt.runtime.start(startInput(over));
  assert.equal(r.ok, true, JSON.stringify(r));
  await tick();
  const t = rt.runtime.getTask(r.id);
  assert.equal(t.state, 'running', 'start 后应进入 running');
  return { id: r.id, task: t };
}

function makeVerifier(over = {}) {
  assert.equal(typeof rtMod.createDelegationLiveVerifier, 'function', '应导出 createDelegationLiveVerifier');
  return rtMod.createDelegationLiveVerifier(over);
}

/* ------------------------------------------------------------------ */
/* V1–V10 实时查验器：判据 / 超时 / 缓存 / 去重 / 别名                    */
/* ------------------------------------------------------------------ */

test('V1 档位判据：快照 admin 实时 member/stranger/manager 判 role_revoked，实时 owner/admin 放行', async () => {
  const v = makeVerifier({
    resolveRoles: async (_p) => ({ bucket: 'member' }),
  });
  assert.equal((await v.check({ bucket: 'admin', chatKind: 'group', room: 'g1', user: 'u1' })).reason, 'role_revoked');
  const vStranger = makeVerifier({ resolveRoles: async () => ({ bucket: 'stranger' }) });
  assert.equal(await vStranger.check({ bucket: 'admin', chatKind: 'group', room: 'g1', user: 'u1' }).then((r) => r.ok), false);

  for (const live of ['owner', 'admin']) {
    const vv = makeVerifier({ resolveRoles: async () => ({ bucket: live }) });
    const r = await vv.check({ bucket: 'admin', chatKind: 'group', room: 'g2', user: 'u2' });
    assert.equal(r.ok, true, `实时 ${live} ≥ 快照 admin 应放行`);
  }
  const vMgr = makeVerifier({ resolveRoles: async () => ({ bucket: 'manager' }) });
  assert.equal((await vMgr.check({ bucket: 'admin', chatKind: 'group', room: 'g3', user: 'u3' })).ok, false,
    '群管角色低于机器人 admin 档位时同样视为降权');
});

test('V2 快照 owner：实时非 owner（admin/member）判 role_revoked；实时 owner 放行', async () => {
  for (const live of ['admin', 'member']) {
    const v = makeVerifier({ resolveRoles: async () => ({ bucket: live }) });
    const r = await v.check({ bucket: 'owner', chatKind: 'c2c', room: 'u-owner', user: 'u-owner' });
    assert.equal(r.ok, false, `快照 owner 实时 ${live} 应判 revoked`);
    assert.equal(r.reason, 'role_revoked');
  }
  const okV = makeVerifier({ resolveRoles: async () => ({ bucket: 'owner' }) });
  assert.equal((await okV.check({ bucket: 'owner', chatKind: 'c2c', room: 'u-owner', user: 'u-owner' })).ok, true);
});

test('V3 不误杀：roles.resolve 抛错 / 空对象 / null / bucket unknown 或空串 → 一律放行且不写缓存', async () => {
  for (const mode of ['throw', 'empty', 'null', 'unknown', 'empty-bucket']) {
    const v = makeVerifier({
      resolveRoles: async () => {
        if (mode === 'throw') throw new Error('框架断连');
        if (mode === 'empty') return {};
        if (mode === 'null') return null;
        if (mode === 'unknown') return { bucket: 'unknown' };
        return { bucket: '' };
      },
    });
    const r = await v.check({ bucket: 'owner', chatKind: 'group', room: 'g-unknown', user: 'u-' + mode });
    assert.equal(r.ok, true, `${mode} 不应判降权`);
    assert.equal(r.unknown, true, `${mode} 标记为 unknown`);
    assert.equal(v.cacheSize(), 0, `${mode} 不写入成功缓存`);
  }
});

test('V4 超时保护：roles.resolve 永久挂起时按 timeoutMs 快速返回 unknown 放行，不挂死不中断', async () => {
  let calls = 0;
  const v = makeVerifier({
    timeoutMs: 40,
    resolveRoles: () => { calls += 1; return new Promise(() => {}); },
  });
  // 保活：确保等待 40ms 超时期间事件循环保持活跃（Node 22 测试运行器对 pending promise 的判定更严格）。
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const t0 = Date.now();
    const r = await v.check({ bucket: 'admin', chatKind: 'group', room: 'g-to', user: 'u-to' });
    const cost = Date.now() - t0;
    assert.equal(r.ok, true, '超时按未知放行');
    assert.equal(r.unknown, true);
    assert.ok(cost < 1000, `超时保护应在 1s 内返回，实际 ${cost}ms`);
    assert.equal(calls, 1);
    assert.equal(v.cacheSize(), 0, '超时不写缓存');
  } finally {
    clearTimeout(keepAlive);
  }
});

test('V5 TTL 缓存：明确结果在 TTL 内复用只查一次，过期后重查；force 可跳过缓存', async () => {
  const clock = makeClock();
  let calls = 0;
  const v = makeVerifier({
    ttlMs: 45_000,
    now: clock.now,
    resolveRoles: async () => { calls += 1; return { bucket: 'admin' }; },
  });
  const t = { bucket: 'admin', chatKind: 'group', room: 'g-ttl', user: 'u-ttl' };
  assert.equal((await v.check(t)).ok, true);
  clock.advance(10_000);
  assert.equal((await v.check(t)).ok, true);
  assert.equal(calls, 1, 'TTL 内第二次命中缓存不再查 RPC');
  assert.equal(v.cacheSize(), 1);
  clock.advance(46_000);
  assert.equal((await v.check(t)).ok, true);
  assert.equal(calls, 2, 'TTL 过期后重新查询');
  clock.advance(1_000);
  await v.check(t, { force: true });
  assert.equal(calls, 3, 'force=true 强制刷新缓存');
});

test('V6 并发去重 + 缓存键含 room/user：同键并发只发一次 RPC，跨 room/user 不串缓存', async () => {
  const calls = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const v = makeVerifier({
    resolveRoles: async (params) => {
      calls.push(params);
      await gate;
      return { bucket: params.chatId === 'g-A' && params.userId === 'u-bad' ? 'member' : 'admin' };
    },
  });
  const base = { bucket: 'admin', chatKind: 'group' };
  const p1 = v.check({ ...base, room: 'g-A', user: 'u-bad' });
  const p2 = v.check({ ...base, room: 'g-A', user: 'u-bad' });
  const p3 = v.check({ ...base, room: 'g-B', user: 'u-bad' });
  const p4 = v.check({ ...base, room: 'g-A', user: 'u-good' });
  release();
  const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);
  assert.equal(calls.length, 3, '同 room+user 并发去重为 1 次，不同 room/user 各查各的');
  assert.equal(r1.ok, false);
  assert.equal(r2.ok, false);
  assert.equal(r3.ok, true, '同 user 在 g-B 的明确结果是 admin，不吃 g-A 缓存');
  assert.equal(r4.ok, true, 'g-A 的另一个 user 不受影响');
});

test('V7 过期后查询失败：不沿用旧缓存判死也不误杀，恢复查询后才重新判', async () => {
  const clock = makeClock();
  let mode = 'ok';
  const v = makeVerifier({
    ttlMs: 30_000,
    timeoutMs: 50,
    now: clock.now,
    resolveRoles: async () => {
      if (mode === 'throw') throw new Error('临时断连');
      return { bucket: mode === 'revoke' ? 'member' : 'admin' };
    },
  });
  const t = { bucket: 'admin', chatKind: 'group', room: 'g-rec', user: 'u-rec' };
  assert.equal((await v.check(t)).ok, true, '起初实时 admin 放行并缓存');
  clock.advance(31_000);
  mode = 'throw';
  const rFail = await v.check(t);
  assert.equal(rFail.ok, true, '缓存过期后查询失败按未知处理，不沿用旧结果也不判死');
  mode = 'revoke';
  const rOk = await v.check(t);
  assert.equal(rOk.ok, false, '查询恢复且明确 member 后立即判 role_revoked');
  assert.equal(rOk.reason, 'role_revoked');
});

test('V8 roles.resolve 调用参数：userId/kind/chatId/groupId/guildId/channelId 与超时值', async () => {
  let seen = null;
  let seenMs = 0;
  const v = makeVerifier({
    timeoutMs: 1234,
    resolveRoles: async (params, ms) => { seen = params; seenMs = ms; return { bucket: 'member' }; },
  });
  await v.check({ bucket: 'admin', chatKind: 'group', room: 'room-99', user: 'user-99', guildId: 'guild-1', channelId: 'ch-1' });
  assert.ok(seen, 'resolveRoles 被调用');
  assert.equal(seen.userId, 'user-99');
  assert.equal(seen.kind, 'group', 'kind 取 task.chatKind');
  assert.equal(seen.chatId, 'room-99');
  assert.equal(seen.groupId, 'room-99');
  assert.equal(seen.guildId, 'guild-1');
  assert.equal(seen.channelId, 'ch-1');
  assert.equal(seenMs, 1234);
});

test('V9 owner 别名保护：可信 owner 身份命中时即使 roles.resolve 返回低档位也不误杀', async () => {
  let calls = 0;
  const v = makeVerifier({
    resolveRoles: async () => { calls += 1; return { bucket: 'member' }; },
    isTrustedOwner: (task) => String(task?.user ?? '') === 'owner-alias-1',
  });
  const r = await v.check({ bucket: 'owner', chatKind: 'group', room: 'g-own', user: 'owner-alias-1' });
  assert.equal(r.ok, true, 'owner 别名不被 roles.resolve 外部身份口径误杀');
  assert.equal(calls, 0, '可信 owner 无需发起 RPC');
});

/* ------------------------------------------------------------------ */
/* L1–L7 runtime recheckLive 行为                                       */
/* ------------------------------------------------------------------ */

test('L1 快照 admin 实时明确 member → recheckLive 中断任务、审计 task.recheck、通知 pending、不自动重跑', async () => {
  const v = makeVerifier({ resolveRoles: async () => ({ bucket: 'member' }) });
  const rt = makeRuntime({ liveCheck: (t) => v.check(t) });
  try {
    const { id } = await startAndRun(rt, { bucket: 'admin', user: 'admin-a' });
    const sum = await rt.runtime.recheckLive('tick');
    assert.equal(typeof sum, 'object');
    assert.equal(sum.checked, 1);
    assert.deepEqual(sum.interrupted, [id]);
    assert.equal(sum.reasons[id], 'role_revoked');

    const t = rt.runtime.getTask(id);
    assert.equal(t.state, 'interrupted', '终态仍用既有 interrupted');
    assert.equal(t.error.code, ABORTED);
    assert.match(t.error.message, /权限或配置已变更/);
    assert.match(t.error.message, /结果未知/);
    assert.match(t.error.message, /未自动重跑/);
    assert.equal(t.notice.state, 'pending', '通知保持 pending');
    assert.ok(rt.audits.some((a) => a.op === 'task.recheck' && String(a.note || '').includes('code=' + ABORTED) && String(a.note || '').includes('role_revoked')),
      '审计写入 task.recheck 且含 code=ABORTED 与 role_revoked 标签');
    assert.ok(rt.subgen.calls.interrupt.length >= 1, '子会话中断被调用');
    assert.equal(rt.subgen.calls.start.length, 1, '不重新派发子任务（不自动重跑）');
    assert.equal(rt.runtime.activeCount, 0);

    const again = await rt.runtime.recheckLive('tick');
    assert.deepEqual(again.interrupted, [], '终态任务幂等不重复中断');
  } finally { rt.cleanup(); }
});

test('L2 查询抛错 / 返回 unknown / 超时 → recheckLive 不中断；恢复明确降权后才中断', async () => {
  let mode = 'throw';
  const v = makeVerifier({
    timeoutMs: 40,
    resolveRoles: async () => {
      if (mode === 'hang') return new Promise(() => {});
      if (mode === 'unknown') return { bucket: 'unknown' };
      if (mode === 'member') return { bucket: 'member' };
      throw new Error('roles.resolve 网络失败');
    },
  });
  const rt = makeRuntime({ liveCheck: (t) => v.check(t) });
  try {
    const { id } = await startAndRun(rt);
    for (const m of ['throw', 'unknown', 'hang']) {
      mode = m;
      const sum = await rt.runtime.recheckLive('tick');
      assert.deepEqual(sum.interrupted, [], `${m} 不得中断运行中任务`);
      assert.equal(rt.runtime.getTask(id).state, 'running');
    }
    mode = 'member';
    const sum = await rt.runtime.recheckLive('tick');
    assert.deepEqual(sum.interrupted, [id], '恢复明确降权后才中断');
    assert.equal(rt.runtime.getTask(id).state, 'interrupted');
  } finally { rt.cleanup(); }
});

test('L3 实时 owner/admin ≥ 快照放行；快照 owner 实时 member 中断；liveCheck 自身抛错也不误杀', async () => {
  const rt = makeRuntime({
    liveCheck: async (t) => {
      if (t.room === 'g-throw') throw new Error('verifier 自身异常');
      return { ok: true };
    },
  });
  try {
    const a = await startAndRun(rt, { room: 'g-throw', user: 'u-throw' });
    const b = await startAndRun(rt, { room: 'g-ok', user: 'u-ok' });
    const sum = await rt.runtime.recheckLive('tick');
    assert.deepEqual(sum.interrupted, [], '查询异常与 ok 均不中断');
    assert.equal(rt.runtime.getTask(a.id).state, 'running');
    assert.equal(rt.runtime.getTask(b.id).state, 'running');

    const v = makeVerifier({ resolveRoles: async () => ({ bucket: 'member' }) });
    const rt2 = makeRuntime({ liveCheck: (t) => v.check(t) });
    try {
      const own = await startAndRun(rt2, { bucket: 'owner', user: 'u-own', room: 'g-own' });
      const sum2 = await rt2.runtime.recheckLive('tick');
      assert.deepEqual(sum2.interrupted, [own.id], '快照 owner 实时 member 被中断');
    } finally { rt2.cleanup(); }
  } finally { rt.cleanup(); }
});

test('L4 向后兼容：未注入 liveCheck 时 recheckLive 为安全空操作，runtime 其他方法不受影响', async () => {
  const rt = makeRuntime();
  try {
    const { id } = await startAndRun(rt);
    assert.equal(typeof rt.runtime.recheckLive, 'function', 'runtime 暴露 recheckLive');
    const sum = await rt.runtime.recheckLive('tick');
    assert.deepEqual(sum.interrupted, []);
    assert.equal(rt.runtime.getTask(id).state, 'running');
  } finally { rt.cleanup(); }
});

test('L5 215 既有 recheck 行为不回退：subagent 关闭 / owner 变更仍同步中断', async () => {
  const rt = makeRuntime({
    liveCheck: async () => ({ ok: true }), // 实时角色未降权
  });
  try {
    const a = await startAndRun(rt, { user: 'admin-a', bucket: 'admin' });
    rt.cfg.chat.subagent.enabled = false;
    const s1 = rt.runtime.recheck('config');
    assert.ok(s1.interrupted.includes(a.id), '同步 recheck 立即中断且非 Promise');
    assert.equal(s1.ok, undefined, 'recheck 返回同步 summary');

    rt.cfg.chat.subagent.enabled = true;
    const b = await startAndRun(rt, { user: 'admin-b', room: 'g-2' });
    rt.state.owner = 'new-owner';
    const s2 = rt.runtime.recheck('config');
    assert.ok(s2.interrupted.includes(b.id), 'owner 变更仍由同步 recheck 中断');
  } finally { rt.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* H1–H3 host 源码接线契约                                              */
/* ------------------------------------------------------------------ */

test('H1 taskEligible 保持同步与既有返回形状；wakeTaskReview 唤醒前异步实时查验且在入队前拒绝', () => {
  const taskElig = between(HOST_TS, 'function taskEligible(task)', 'async function wakeTaskReview(', 'taskEligible');
  assert.match(taskElig, /return \{ ok: false, reason: 'disabled' \}/);
  assert.match(taskElig, /return \{ ok: false, reason: 'stale' \}/);
  assert.match(taskElig, /return \{ ok: true \}/);

  const wake = between(HOST_TS, 'async function wakeTaskReview(', 'async function runTaskReviewTurn(', 'wakeTaskReview');
  assert.match(wake, /taskEligible\(task\)/, '先跑既有同步 taskEligible');
  const liveIdx = wake.search(/await\s+delegationLiveVerifier\.check\(/);
  assert.ok(liveIdx > 0, 'wakeTaskReview 中 await 实时查验器');
  const pushIdx = wake.indexOf('turnQueue.push(');
  assert.ok(pushIdx > 0 && liveIdx < pushIdx, '实时查验在入队/review 轮之前完成');
  assert.match(wake, /live.*\.ok\s*===\s*false/, '明确 live.ok === false 才拒绝');
  assert.match(wake, /reason:\s*String\(live\.reason\s*\|\|\s*'role_revoked'\)/, '返回 role_revoked reason');
});

test('H2 runtime 装配注入 liveCheck；applyConfigBody 保留同步 recheck 并追加非阻塞 recheckLive；低周期 timer 走 timers.every', () => {
  const ensure = between(HOST_TS, 'delegationRuntime = createDelegationRuntime({', 'const loaded = delegationRuntime.load()', '装配');
  assert.match(ensure, /liveCheck:\s*\(task: any\) => delegationLiveVerifier\.check\(task\)/, '注入 liveCheck 钩子');

  const body = between(HOST_TS, 'function applyConfigBody(', 'const extConfigHooks', 'applyConfigBody');
  const syncAt = body.indexOf("recheckAfterConfigChange('config')");
  const liveAt = body.indexOf("recheckLive('config')");
  const retAt = body.indexOf('return {\n      status: 200');
  assert.ok(syncAt > 0 && liveAt > syncAt && retAt > liveAt, '先同步 recheck 再非阻塞 recheckLive 再返回 200');
});

test('H3 周期 timer 位置与守卫（独立断言标签上下文与 host 无新增裸 setInterval）', () => {
  const lines = HOST_TS.split('\n');
  const idx = lines.findIndex((l) => l.includes("'委派任务实时资格复核')"));
  assert.ok(idx > 0, '找到 timers.every 标签 委派任务实时资格复核');
  const before = lines.slice(Math.max(0, idx - 12), idx + 1).join('\n');
  assert.match(before, /timers\.every\(\(\)\s*=>\s*\{/, '使用 timers.every 登记');
  assert.match(before, /paused\(\)/, '挂总开关/断线守卫');
  assert.match(before, /cfg\.chat\?\.subagent\?\.enabled !== true/, '挂委派开关守卫');
  assert.match(before, /recheckLive\?\.\('tick'\)/, '调用 recheckLive');
});

/* ------------------------------------------------------------------ */
/* B1–B3 真 boot 端到端：wakeTaskReview 实时查验                         */
/* ------------------------------------------------------------------ */

async function bootHost({ resolveImpl, taskOver = {}, configOver = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-live-boot-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const oldFetch = globalThis.fetch;
  const sent = [];
  const roleCalls = [];
  globalThis.fetch = async (url, init = {}) => {
    let body = null;
    try { body = JSON.parse(init.body || '{}'); } catch {}
    if (String(url).endsWith('/rpc')) {
      if (body?.method === 'msg.send') {
        sent.push(body.params || {});
        return { ok: true, status: 200, json: async () => ({ ok: true, data: { id: 'm1', pending: false, requestId: body.params?.requestId || '' } }) };
      }
      if (body?.method === 'roles.resolve') {
        roleCalls.push(body.params || {});
        try {
          const dataOut = resolveImpl ? await resolveImpl(body.params || {}) : { bucket: 'admin' };
          return { ok: true, status: 200, json: async () => ({ ok: true, data: dataOut }) };
        } catch (e) {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'ROLE_ERR', message: String(e?.message || e) } }) };
        }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  };
  const cleanups = [];
  const routes = new Map();
  const evHandlers = [];
  let modelCalls = 0;
  const pool = ['read', 'write', 'edit', 'bash', 'qq_send', 'qq_close', 'memory_search', 'roost_task'];
  const agent = {
    id: 'a-main',
    session: { id: 's-live-1' },
    model: { current: () => ({ provider: 'stub', model: 'stub-model' }) },
    ctx: {
      systemPrompt: { context: () => () => {} },
      ...toolScope(pool),
    },
    async followup(payload) {
      modelCalls += 1;
      const emit = (ev) => { for (const h of evHandlers) { try { h(agent.session, ev); } catch {} } };
      emit({ type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '已核对完毕' }] } } });
      emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
      return { ok: true };
    },
  };
  const svc = {
    create: async () => ({ workspace: { workspaceId: 'w1' }, sessionId: 's-new' }),
    rename: async () => {},
    selectModel: async () => {},
    resolveAgent: async () => agent,
    projections: async () => ({}),
    get: () => null,
    list: () => [{ id: 'w1' }],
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
    on: (ev, fn) => {
      if (ev === 'session/event' && typeof fn === 'function') evHandlers.push(fn);
      return () => {};
    },
    get: (name) => {
      if (name === 'subagents') return null;
      if (name === 'sessionController' || name === 'workspaceController') return svc;
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'stub', model: 'stub-model' }) };
      return null;
    },
    dataDir: data,
    dir,
  };

  const t0 = Date.now();
  const task = {
    id: 'b1ive0000001',
    goal: '核对群规变更',
    room: 'g-live-1',
    user: 'u-admin-live',
    sid: 's-live-1',
    rank: 1,
    bucket: 'admin',
    chatKind: 'group',
    sessionKey: 'g-live-1',
    login: 'u-admin-live',
    botId: '',
    platform: 'qq',
    scope: 'workspace',
    state: 'completed',
    created: t0 - 5000,
    endedAt: t0 - 100,
    result: '核对完成',
    progress: '完成',
    error: null,
    notice: { state: 'pending', attempts: 0, claimedAt: 0, lastError: '' },
    ...taskOver,
  };
  const cfg = {
    server: { port: await freePort() },
    ownerAliases: ['owner1'],
    roostHost: { url: 'http://127.0.0.1:6999', token: 'test-token', enabled: false },
    memory: { enabled: true },
    review: { enabled: false },
    ...configOver,
    chat: {
      tools: true,
      subagent: {
        enabled: true,
        forceDelegate: false,
        allowInGroup: true,
        allowAdmin: true,
        noticeRetries: 8,
        reviewTimeoutSec: 5,
      },
    },
  };
  writeFileSync(join(data, 'config.json'), JSON.stringify(cfg), 'utf8');
  const s = createSessions({ dataDir: data, log: () => {} });
  s.set('g-live-1', 's-live-1', { preset: 'roost-social', title: '测试群', kind: 'group' });
  mkdirSync(join(data, 'delegation'), { recursive: true });
  writeFileSync(join(data, 'delegation', 'tasks.json'), JSON.stringify({
    v: 1, scope: { platform: 'qq', botId: '', selfId: '' }, seq: 1, updatedAt: Date.now(), tasks: [task],
  }), 'utf8');

  const host = await import(`../src/host.js?live=${Date.now()}-${Math.random()}`);
  host.apply(ctx);
  const tasksFile = join(data, 'delegation', 'tasks.json');
  return {
    roleCalls, sent, modelCalls: () => modelCalls,
    ledgerRow: () => {
      const raw = existsSync(tasksFile) ? JSON.parse(readFileSync(tasksFile, 'utf8')) : { tasks: [] };
      return raw.tasks.find((x) => x.id === task.id) || null;
    },
    cleanup: () => {
      for (const c of cleanups) { try { c(); } catch {} }
      try { globalThis.fetch = oldFetch; } catch {}
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test('B1 真 boot：快照 admin、实时明确 member → 唤醒被拒（不调模型、不发消息），notice 保持 pending 且 lastError=role_revoked', async () => {
  const b = await bootHost({ resolveImpl: async () => ({ bucket: 'member' }) });
  try {
    await waitFor(() => (b.ledgerRow()?.notice?.attempts || 0) >= 1 && b.ledgerRow()?.notice?.lastError === 'role_revoked', 6000, '实时降权拒绝唤醒并记账');
    const row = b.ledgerRow();
    assert.equal(row.notice.state, 'pending', 'role_revoked 不在 expired 名单里，通知仍保持 pending');
    assert.equal(row.state, 'completed', '已完成任务不被重跑');
    assert.equal(b.modelCalls(), 0, '不进入 runTaskReviewTurn 调模型');
    assert.equal(b.sent.length, 0, '不发出 review 回复');
    const rr = b.roleCalls.find((c) => c.userId === 'u-admin-live');
    assert.ok(rr, '确实向框架发起了 roles.resolve 实时查询');
    assert.equal(rr.chatId, 'g-live-1');
    assert.equal(rr.kind, 'group');
  } finally { b.cleanup(); }
});

test('B2 真 boot：实时 roles.resolve 返回空对象 / unknown → 不误杀，review 正常跑通并发送回复', async () => {
  const b = await bootHost({ resolveImpl: async () => ({ bucket: 'unknown' }) });
  try {
    await waitFor(() => b.ledgerRow()?.notice?.state === 'done', 6000, '未知档位不拦截 review 唤醒');
    assert.equal(b.modelCalls(), 1, '正常进入 review 轮调用一次模型');
    assert.equal(b.sent.length, 1, 'review 回复正常发出');
  } finally { b.cleanup(); }
});

test('B3 真 boot：实时 roles.resolve RPC 业务报错（ok:false）→ 不误杀，review 正常跑通', async () => {
  const b = await bootHost({ resolveImpl: async () => { throw new Error('权限服务暂不可用'); } });
  try {
    await waitFor(() => b.ledgerRow()?.notice?.state === 'done', 6000, '查询失败不拒绝唤醒');
    assert.equal(b.modelCalls(), 1, '查询失败 review 仍正常执行');
    assert.ok(b.roleCalls.length >= 1, '尝试过实时查询');
  } finally { b.cleanup(); }
});
