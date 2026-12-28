// F2 B3b（206）· DSH jobs 桥接：映射/幂等/会话过滤/镜像/裁剪/恢复/通知状态机/脱敏、
// preset 配置源码断言、host 订阅与 `/background/tasks` additive `dshJobs`、面板只读区。
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createDshJobsMirror, mapDshEvent, viewOf, recoverOnLoad, pruneTerminal,
  markDshNotify, claimDshNotify, isNotifyFinal, receiptTextOf,
  DSH_JOBS_VERSION, DSH_LABEL_MAX, DSH_DETAIL_MAX,
} from '../src/bg-dsh-jobs.js';
import { DEFAULTS, backgroundSettings } from '../src/config.js';
import { freePort } from './free-port-helper.js';

const noop = () => {};
const noopOff = () => noop;
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const readRepo = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

const OWNER = 'owner_openid_206_abcdef';
const GROUP = 'group_openid_g1_206';
const SESSION_OWNER = 'dsh-sess-owner-206';
const SESSION_GROUP = 'dsh-sess-group-206';
const SESSION_DESKTOP = 'dsh-sess-desktop-206';
const SESSION_SUB = 'dsh-sess-subagent-206';
const T0 = 1766000000000;
const T1 = 1766000020000;

const SESSIONS = {
  [SESSION_OWNER]: { chatKey: OWNER, preset: 'roost-private', kind: 'c2c', sessionId: SESSION_OWNER },
  [SESSION_GROUP]: { chatKey: GROUP, preset: 'roost-social', kind: 'group', sessionId: SESSION_GROUP },
  [SESSION_DESKTOP]: { chatKey: 'desktop-chat', preset: 'standard', kind: 'c2c', sessionId: SESSION_DESKTOP },
  [SESSION_SUB]: { chatKey: 'sub-chat', preset: 'roost-subagent', kind: 'c2c', sessionId: SESSION_SUB },
};

function makeEvt(over = {}) {
  const job = {
    id: 'bash-abc123',
    kind: 'bash',
    label: 'Start-Sleep 20; echo probe-ok',
    status: 'completed',
    owner: SESSION_OWNER,
    startedAt: T0,
    finishedAt: T1,
    detail: 'exit code: 0',
    output: { total: 12, earliest: 0 },
    ...(over.job || {}),
  };
  const evt = {
    type: 'settled',
    cause: 'producer',
    awaited: false,
    job,
    ...(over.evt || {}),
  };
  for (const k of Object.keys(over)) {
    if (k !== 'job' && k !== 'evt') evt[k] = over[k];
  }
  return evt;
}

function tmpFile() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-dshjobs-'));
  return { dir, file: join(dir, 'background', 'dsh-jobs.json'), cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) };
}

function makeMirror(over = {}) {
  const { dir, file, cleanup } = over.tmp || tmpFile();
  const calls = [];
  const audits = [];
  const warns = [];
  const cfg = {
    background: {
      dshJobs: true,
      notifyOnDone: true,
      notifyMaxChars: 180,
      notifyMaxPerHour: 6,
      keepTerminalDays: 7,
      keepTerminalMax: 200,
      ...(over.background || {}),
    },
  };
  const notify = over.notify
    ? async (rec, info) => { calls.push({ rec, info }); return over.notify(rec, info); }
    : async (rec, info) => { calls.push({ rec, info }); return { ok: true }; };
  const mirror = createDshJobsMirror({
    file,
    config: () => cfg,
    now: () => over.now ?? T1 + 1000,
    rand: () => 'abcd',
    log: { info: () => {}, warn: (m) => warns.push(String(m)) },
    audit: (e) => audits.push(e),
    ownerOf: over.ownerOf || (() => OWNER),
    resolveOwner: over.resolveOwner || ((sid) => SESSIONS[sid] || null),
    ...(over.noNotify ? { notify: undefined } : { notify }),
  });
  return { mirror, file, dir, cleanup, calls, audits, warns, cfg };
}

/* ------------------------------------------------------------------ *
 * T1 基础：无服务/缺省依赖不崩、不订阅、不建文件
 * ------------------------------------------------------------------ */
test('T1 无 jobs 服务/ctx.get 缺失/旧 DSH：镜像构造与 ingest 不崩、不订阅、不建文件', async () => {
  assert.equal(DSH_JOBS_VERSION, 1);
  const tmp = tmpFile();
  try {
    const m = createDshJobsMirror({
      file: tmp.file,
      config: { background: { dshJobs: true } },
      now: () => T1,
    });
    assert.equal(m.subscribed, false, '没有 host 订阅时 subscribed=false');
    assert.deepEqual(m.snapshot(), { rows: [], total: 0 });
    assert.equal(existsSync(tmp.file), false, '没有任何事件时不创建镜像文件');
    const r0 = await m.ingest(null);
    assert.equal(r0.accepted, false);
    const r1 = await m.ingest(makeEvt());
    assert.equal(r1.accepted, false);
    assert.equal(r1.reason, 'foreign-session', '无 resolveOwner 默认当非 roost 会话丢弃');
    assert.equal(existsSync(tmp.file), false);
    m.dispose();
    assert.equal(m.disposed, true);
    const r2 = await m.ingest(makeEvt());
    assert.equal(r2.accepted, false);
    assert.equal(r2.reason, 'disposed');
    assert.equal(m.snapshot().total, 0);
  } finally { tmp.cleanup(); }
});

/* ------------------------------------------------------------------ *
 * T2 mapDshEvent：只收 settled 终态、status 映射、过滤与脱敏截断
 * ------------------------------------------------------------------ */
test('T2 mapDshEvent：settled completed/failed/killed 映射、非 settled/缺字段/teardown 忽略、脱敏截断', () => {
  const done = mapDshEvent(makeEvt());
  assert.equal(done.status, 'done');
  assert.equal(done.dsStatus, 'completed');
  assert.equal(done.jobId, 'bash-abc123');
  assert.equal(done.jobKind, 'bash');
  assert.equal(done.owner, SESSION_OWNER);
  assert.equal(done.producerReported, true);
  assert.equal(done.startedAt, T0);
  assert.equal(done.finishedAt, T1);

  assert.equal(mapDshEvent(makeEvt({ job: { status: 'failed', detail: 'exit code: 3' } })).status, 'failed');
  const killed = mapDshEvent(makeEvt({ job: { status: 'killed' }, cause: 'model' }));
  assert.equal(killed.status, 'cancelled');
  assert.equal(killed.cause, 'model');

  for (const type of ['registered', 'progress', 'stopping', 'removed', 'output']) {
    assert.equal(mapDshEvent({ type, job: makeEvt().job }), null, `${type} 非 settled 必须忽略`);
  }
  assert.equal(mapDshEvent({ type: 'settled' }), null, '缺 job 忽略');
  assert.equal(mapDshEvent(makeEvt({ job: { id: '' } })), null, '缺 job.id 忽略');
  assert.equal(mapDshEvent(makeEvt({ job: { owner: undefined } })), null, '缺 owner 忽略');
  assert.equal(mapDshEvent(makeEvt({ job: { owner: '   ' } })), null, '空 owner 忽略');
  assert.equal(mapDshEvent(makeEvt({ cause: 'teardown' })), null, 'cause=teardown 过滤');
  assert.equal(mapDshEvent(makeEvt({ job: { status: 'running' } })), null, '非终态忽略');
  assert.equal(mapDshEvent(makeEvt({ job: { status: 'stopping' } })), null, 'stopping 忽略');
  assert.equal(mapDshEvent(makeEvt({ job: { status: 'weird' } })), null, '未知状态忽略');

  /** label/detail 脱敏（token=/Bearer/sk-）并截断 */
  const longLabel = `token=supersecretvalue123 ${'长'.repeat(120)}`;
  const longDetail = `Authorization: Bearer abcdefghijklmnop ${'细'.repeat(300)}`;
  const mapped = mapDshEvent(makeEvt({ job: { label: longLabel, detail: longDetail } }));
  assert.ok(Array.from(mapped.label).length <= DSH_LABEL_MAX, `label 应 ≤${DSH_LABEL_MAX}`);
  assert.ok(Array.from(mapped.detail).length <= DSH_DETAIL_MAX, `detail 应 ≤${DSH_DETAIL_MAX}`);
  assert.equal(mapped.label.includes('supersecretvalue123'), false, 'label 里的 token 值必须脱敏');
  assert.equal(mapped.detail.includes('abcdefghijklmnop'), false, 'detail 里的 Bearer 值必须脱敏');
  assert.match(mapped.label, /token=\*\*\*/);

  const fromExit = mapDshEvent(makeEvt({ job: { detail: undefined, exitCode: 7 } }));
  assert.equal(fromExit.detail, 'exit code: 7', '缺 detail 时退回 exit code');
});

/* ------------------------------------------------------------------ *
 * T3 会话过滤 / teardown / 群聊只镜像不回执
 * ------------------------------------------------------------------ */
test('T3 会话过滤：桌面/子会话/非 roost preset 丢弃，roost private/social 命中；teardown 丢弃', async () => {
  const m = makeMirror();
  try {
    for (const [sid, tag] of [[SESSION_DESKTOP, 'desktop'], [SESSION_SUB, 'subagent'], ['unknown-session', 'unknown']]) {
      const r = await m.mirror.ingest(makeEvt({ job: { id: `bash-${tag}`, owner: sid } }));
      assert.equal(r.accepted, false, `${tag} 会话必须丢弃`);
      assert.equal(r.reason, 'foreign-session');
    }
    assert.equal(m.calls.length, 0);
    assert.equal(existsSync(m.file), false, '被丢弃事件不写盘');

    const nonRoost = makeMirror({ resolveOwner: () => ({ chatKey: 'x', preset: 'standard', kind: 'c2c', sessionId: 's' }) });
    try {
      const r = await nonRoost.mirror.ingest(makeEvt({ job: { id: 'bash-std' } }));
      assert.equal(r.accepted, false);
      assert.equal(r.reason, 'foreign-session');
      assert.equal(existsSync(nonRoost.file), false);
    } finally { nonRoost.cleanup(); }

    const td = await m.mirror.ingest(makeEvt({ cause: 'teardown', job: { id: 'bash-teardown' } }));
    assert.equal(td.accepted, false);
    assert.equal(td.reason, 'ignored');
    assert.equal(m.mirror.snapshot().total, 0);

    /** 群聊（roost-social）只镜像、不发主人私聊回执 */
    const g = await m.mirror.ingest(makeEvt({ job: { id: 'bash-group-1', owner: SESSION_GROUP, finishedAt: T1 + 10 } }));
    assert.equal(g.accepted, true);
    assert.equal(g.view.id, 'bash-group-1');
    assert.equal(g.view.source, 'dsh');
    assert.equal(m.calls.length, 0, '群聊作业不发 c2c 回执');
    const gRec = m.mirror.records().find((r) => r.jobId === 'bash-group-1');
    assert.equal(gRec.notify.state, 'skipped');
    assert.equal(gRec.chatKey, GROUP, '落盘保留归属 chatKey（视图不输出）');
    assert.equal(m.calls.length, 0);

    /** 私聊（roost-private）命中并回执 */
    const p = await m.mirror.ingest(makeEvt({ job: { id: 'bash-private-1', finishedAt: T1 + 20 } }));
    assert.equal(p.accepted, true);
    assert.equal(m.calls.length, 1);
    assert.equal(m.calls[0].info.owner, OWNER);
    assert.match(m.calls[0].info.text, /【后台任务】bash/);
    assert.match(m.calls[0].info.text, /bash-private-1/);
  } finally { m.cleanup(); }
});

/* ------------------------------------------------------------------ *
 * T4 幂等：同 jobId 只记一条、只通知一次
 * ------------------------------------------------------------------ */
test('T4 幂等：同 jobId 重复事件/重放只记一条、只通知一次，重启后再投仍判重', async () => {
  const m = makeMirror();
  try {
    const evt = makeEvt({ job: { id: 'bash-idem-1' } });
    const a = await m.mirror.ingest(evt);
    assert.equal(a.accepted, true);
    const b = await m.mirror.ingest(evt);
    assert.equal(b.accepted, false);
    assert.equal(b.duplicate, true);
    const c = await m.mirror.ingest(makeEvt({ job: { id: 'bash-idem-1', status: 'failed', detail: 'other' } }));
    assert.equal(c.duplicate, true);

    assert.equal(m.mirror.snapshot().total, 1);
    assert.equal(m.calls.length, 1, '重复事件不得二次通知');
    const stored = JSON.parse(readFileSync(m.file, 'utf8'));
    assert.equal(Object.keys(stored.jobs).length, 1);
    assert.equal(stored.jobs['bash-idem-1'].notify.state, 'sent');

    const m2 = makeMirror({ tmp: { dir: m.dir, file: m.file, cleanup: noop }, now: T1 + 2000 });
    try {
      const again = await m2.mirror.ingest(evt);
      assert.equal(again.accepted, false);
      assert.equal(again.duplicate, true);
      assert.equal(m2.calls.length, 0, '重启后重放也不得再通知');
      assert.equal(m2.mirror.snapshot().total, 1);
    } finally { /* 共用目录由外层清理 */ }
  } finally { m.cleanup(); }
});

/* ------------------------------------------------------------------ *
 * T5 通知状态机：总闸/owner/失败/限流/cancelled/teardown
 * ------------------------------------------------------------------ */
test('T5a 通知状态机：notifyOnDone=false 不发、owner 缺失不发、cancelled/teardown 不回执', async () => {
  const off = makeMirror({ background: { notifyOnDone: false } });
  try {
    const r = await off.mirror.ingest(makeEvt({ job: { id: 'bash-off-1' } }));
    assert.equal(r.accepted, true);
    assert.equal(off.calls.length, 0, 'notifyOnDone=false 不发');
    assert.equal(off.mirror.records()[0].notify.state, 'skipped');
  } finally { off.cleanup(); }

  const noOwner = makeMirror({ ownerOf: () => '' });
  try {
    const r = await noOwner.mirror.ingest(makeEvt({ job: { id: 'bash-noowner-1' } }));
    assert.equal(r.accepted, true);
    assert.equal(noOwner.calls.length, 0, '无主人不发');
    assert.equal(noOwner.mirror.records()[0].notify.state, 'skipped');
  } finally { noOwner.cleanup(); }

  const cancel = makeMirror();
  try {
    const r = await cancel.mirror.ingest(makeEvt({ job: { id: 'bash-killed-1', status: 'killed' }, cause: 'model' }));
    assert.equal(r.accepted, true);
    assert.equal(r.view.status, 'cancelled');
    assert.equal(cancel.calls.length, 0, 'cancelled 不回执');
    assert.equal(cancel.mirror.records()[0].notify.state, 'skipped');
    assert.equal(receiptTextOf(cancel.mirror.records()[0]), '', 'cancelled 回执文本为空');
  } finally { cancel.cleanup(); }
});

test('T5b 通知失败：明确失败落 failed、抛错落 unknown，审计仅记 id/state，永不重发', async () => {
  const fail = makeMirror({ notify: async () => ({ ok: false, code: 'disabled', message: '没开' }) });
  try {
    const r = await fail.mirror.ingest(makeEvt({ job: { id: 'bash-sendfail-1' } }));
    assert.equal(r.accepted, true);
    assert.equal(fail.calls.length, 1);
    const rec = fail.mirror.records()[0];
    assert.equal(rec.notify.state, 'failed');
    const note = fail.audits.find((a) => a.op === 'bg.dshjob.notify');
    assert.ok(note);
    assert.equal(note.note, 'id=bash-sendfail-1 state=failed');
    assert.equal(JSON.stringify(note).includes('Start-Sleep'), false, '审计不含命令正文');
    /** 再次投递/重启加载都不重发 */
    const again = await fail.mirror.ingest(makeEvt({ job: { id: 'bash-sendfail-1' } }));
    assert.equal(again.duplicate, true);
    assert.equal(fail.calls.length, 1);
    assert.equal(isNotifyFinal(rec.notify.state), true);
  } finally { fail.cleanup(); }

  const boom = makeMirror({ notify: async () => { throw new Error('network down'); } });
  try {
    const r = await boom.mirror.ingest(makeEvt({ job: { id: 'bash-throw-1' } }));
    assert.equal(r.accepted, true);
    assert.equal(boom.calls.length, 1);
    assert.equal(boom.mirror.records()[0].notify.state, 'unknown', '抛错落 unknown');
    const note = boom.audits.find((a) => a.op === 'bg.dshjob.notify');
    assert.equal(note.note, 'id=bash-throw-1 state=unknown');
    await boom.mirror.ingest(makeEvt({ job: { id: 'bash-throw-1' } }));
    assert.equal(boom.calls.length, 1, 'unknown 永不重发');
  } finally { boom.cleanup(); }

  /** 状态机纯函数约束：终态不可改、inflight 不可重复认领、cancelled 不能标记 */
  const rec = { jobId: 'j1', status: 'done', notify: { state: 'none' } };
  const claimed = claimDshNotify(rec, 'dsh:owner:abc:1234', T1);
  assert.equal(claimed.notify.state, 'inflight');
  assert.throws(() => claimDshNotify(claimed, 'again', T1), /notify_inflight/);
  const sent = markDshNotify(claimed, 'sent', { attemptId: 'dsh:owner:abc:1234', at: T1 + 1 });
  assert.equal(sent.notify.state, 'sent');
  assert.throws(() => markDshNotify(sent, 'failed'), /notify_final/);
  assert.throws(() => markDshNotify({ jobId: 'j2', status: 'cancelled', notify: { state: 'none' } }, 'skipped'), /not_terminal/);
});

test('T5c 限流：notifyMaxPerHour 到顶落 skipped，不占后续新小时窗', async () => {
  let now = T1;
  const tmp = tmpFile();
  const calls = [];
  const mirror = createDshJobsMirror({
    file: tmp.file,
    config: () => ({ background: { dshJobs: true, notifyOnDone: true, notifyMaxPerHour: 2 } }),
    now: () => now,
    rand: () => 'abcd',
    log: { info: noop, warn: noop },
    ownerOf: () => OWNER,
    resolveOwner: (sid) => SESSIONS[sid] || null,
    notify: async (rec, info) => { calls.push({ rec, info }); return { ok: true }; },
  });
  try {
    for (const n of [1, 2, 3]) {
      const r = await mirror.ingest(makeEvt({ job: { id: `bash-rate-${n}`, finishedAt: T1 + n } }));
      assert.equal(r.accepted, true);
    }
    assert.equal(calls.length, 2, '同一小时窗最多 2 条');
    const states = mirror.records().map((r) => r.notify.state);
    assert.deepEqual(states, ['sent', 'sent', 'skipped']);
    now = T1 + 3600_000 + 5000;
    await mirror.ingest(makeEvt({ job: { id: 'bash-rate-4', finishedAt: now } }));
    assert.equal(calls.length, 3, '滑过一小时窗后恢复发送');
  } finally { mirror.dispose(); tmp.cleanup(); }
});

/* ------------------------------------------------------------------ *
 * T6 回执对象：仅 owner 私聊发 c2c；非 owner 私聊/群只镜像
 * ------------------------------------------------------------------ */
test('T6 回执对象：仅 owner 私聊 chatId===ownerId 发 c2c，非 owner 私聊/群只镜像', async () => {
  const m = makeMirror({
    resolveOwner: (sid) => {
      if (sid === SESSION_OWNER) return { chatKey: OWNER, preset: 'roost-private', kind: 'c2c', sessionId: sid };
      if (sid === 'sess-other-private') return { chatKey: 'other_user_openid', preset: 'roost-private', kind: 'c2c', sessionId: sid };
      if (sid === SESSION_GROUP) return { chatKey: GROUP, preset: 'roost-social', kind: 'group', sessionId: sid };
      return null;
    },
  });
  try {
    const a = await m.mirror.ingest(makeEvt({ job: { id: 'bash-op-1', owner: SESSION_OWNER, finishedAt: T1 + 30 } }));
    assert.equal(a.accepted, true);
    assert.equal(m.calls.length, 1);
    assert.equal(m.calls[0].info.owner, OWNER);
    assert.equal(m.calls[0].info.text.includes('已完成'), true);

    const b = await m.mirror.ingest(makeEvt({ job: { id: 'bash-other-1', owner: 'sess-other-private', finishedAt: T1 + 20 } }));
    assert.equal(b.accepted, true);
    const c = await m.mirror.ingest(makeEvt({ job: { id: 'bash-grp-1', owner: SESSION_GROUP, finishedAt: T1 + 10 } }));
    assert.equal(c.accepted, true);
    assert.equal(m.calls.length, 1, '非 owner 私聊/群聊不发主人 c2c');
    const states = Object.fromEntries(m.mirror.records().map((r) => [r.jobId, r.notify.state]));
    assert.equal(states['bash-other-1'], 'skipped');
    assert.equal(states['bash-grp-1'], 'skipped');
    assert.equal(m.mirror.snapshot().total, 3, '三者都镜像');
  } finally { m.cleanup(); }
});

/* ------------------------------------------------------------------ *
 * T7 恢复：终态可读、无 running 残留、inflight→unknown、不补发、损坏/未知版本保守
 * ------------------------------------------------------------------ */
test('T7 恢复：重启读终态历史、无 running 残留、inflight→unknown 不补发、损坏与未知版本按空表不抛', async () => {
  const tmp = tmpFile();
  try {
    mkdirSync(join(tmp.dir, 'background'), { recursive: true });
    writeFileSync(tmp.file, JSON.stringify({
      version: 1,
      updatedAt: T1,
      jobs: {
        'bash-ok-1': {
          jobId: 'bash-ok-1', jobKind: 'bash', label: 'echo ok', status: 'done', dsStatus: 'completed',
          cause: 'producer', producerReported: true, detail: 'exit code: 0',
          startedAt: T0, finishedAt: T1, chatKey: OWNER, sessionId: SESSION_OWNER,
          notify: { state: 'inflight', attemptId: 'dsh:old:1', at: T0 },
          output: 'SHOULD_NOT_SURVIVE', result: 'SECRET_RESULT', command: 'echo secret-command',
        },
        'bash-run-1': {
          jobId: 'bash-run-1', jobKind: 'bash', label: 'running row', status: 'running',
          startedAt: T0, finishedAt: 0, chatKey: OWNER, sessionId: SESSION_OWNER, notify: { state: 'none' },
        },
        'bash-fail-1': {
          jobId: 'bash-fail-1', jobKind: 'pwsh', label: 'bad', status: 'failed', detail: 'exit code: 2',
          startedAt: T0, finishedAt: T1 + 5, chatKey: GROUP, sessionId: SESSION_GROUP, notify: { state: 'sent', at: T0 },
        },
      },
    }), 'utf8');

    const calls = [];
    const m2 = createDshJobsMirror({
      file: tmp.file,
      config: () => ({ background: { dshJobs: true, notifyOnDone: true } }),
      now: () => T1 + 9999,
      log: { info: noop, warn: noop },
      ownerOf: () => OWNER,
      resolveOwner: (sid) => SESSIONS[sid] || null,
      notify: async (rec, info) => { calls.push(info); return { ok: true }; },
    });
    const snap = m2.snapshot();
    assert.equal(snap.total, 2, 'running 行被丢弃，仅保留终态');
    assert.deepEqual(snap.rows.map((r) => r.id).sort(), ['bash-fail-1', 'bash-ok-1']);
    const ok = snap.rows.find((r) => r.id === 'bash-ok-1');
    assert.equal(ok.notify.state, 'unknown', 'inflight 重启改判 unknown');
    assert.equal(JSON.stringify(snap.rows).includes(SESSION_OWNER), false, '视图不含 sessionId 原值');
    assert.equal(JSON.stringify(snap.rows).includes('SHOULD_NOT_SURVIVE'), false);
    const raw = JSON.parse(readFileSync(tmp.file, 'utf8'));
    // 恢复不自动写盘：旧文件保持原样（不补发、不写）
    assert.equal(raw.jobs['bash-run-1'].status, 'running');
    assert.equal(calls.length, 0, '恢复不补发任何通知');
    assert.equal(m2.records().some((r) => r.jobId === 'bash-run-1'), false);

    // 新事件到来后保存：running 行与未知字段一并清掉
    const evt = makeEvt({ job: { id: 'bash-new-1' } });
    const rr = await m2.ingest(evt);
    assert.equal(rr.accepted, true);
    const after = JSON.parse(readFileSync(tmp.file, 'utf8'));
    assert.equal(after.jobs['bash-run-1'], undefined, '保存后不留 running 行');
    assert.equal(JSON.stringify(after).includes('SHOULD_NOT_SURVIVE'), false);
    assert.equal(JSON.stringify(after).includes('SECRET_RESULT'), false);
    assert.equal(after.jobs['bash-ok-1'].notify.state, 'unknown');
    m2.dispose();

    /** 损坏 JSON：按空表、不抛、归档原文件 */
    const bad = tmpFile();
    try {
      mkdirSync(join(bad.dir, 'background'), { recursive: true });
      writeFileSync(bad.file, '{not json', 'utf8');
      const bm = createDshJobsMirror({
        file: bad.file, config: () => ({ background: { dshJobs: true } }), now: () => T1,
        log: { info: noop, warn: noop }, ownerOf: () => OWNER, resolveOwner: (sid) => SESSIONS[sid] || null,
        notify: async () => ({ ok: true }),
      });
      assert.deepEqual(bm.snapshot(), { rows: [], total: 0 });
      const archived = readdirSync(join(bad.dir, 'background')).filter((n) => n.includes('.corrupt-'));
      assert.ok(archived.length >= 1, '损坏主文件应归档');
      bm.dispose();
    } finally { bad.cleanup(); }

    /** 未知版本：保守按空表不抛并归档 */
    const fut = tmpFile();
    try {
      mkdirSync(join(fut.dir, 'background'), { recursive: true });
      writeFileSync(fut.file, JSON.stringify({ version: 2, jobs: { x: {} } }), 'utf8');
      const fm = createDshJobsMirror({
        file: fut.file, config: () => ({ background: { dshJobs: true } }), now: () => T1,
        log: { info: noop, warn: noop }, ownerOf: () => OWNER, resolveOwner: (sid) => SESSIONS[sid] || null,
        notify: async () => ({ ok: true }),
      });
      assert.equal(fm.snapshot().total, 0);
      const archived = readdirSync(join(fut.dir, 'background')).filter((n) => n.includes('.corrupt-'));
      assert.ok(archived.length >= 1, '未知版本主文件应归档避免覆盖');
      fm.dispose();
    } finally { fut.cleanup(); }
  } finally { tmp.cleanup(); }
});

/* ------------------------------------------------------------------ *
 * T8 裁剪 / 关闭开关仍可读历史
 * ------------------------------------------------------------------ */
test('T8 裁剪：keepTerminalDays/keepTerminalMax 裁旧；dshJobs:false 不订阅不回执但仍可读历史', async () => {
  const now = T1 + 10 * 86400_000;
  const recs = [
    { jobId: 'old', status: 'done', finishedAt: now - 9 * 86400_000, startedAt: now - 9 * 86400_000, notify: { state: 'none' } },
    { jobId: 'new1', status: 'done', finishedAt: now - 10, startedAt: now - 10, notify: { state: 'none' } },
    { jobId: 'new2', status: 'failed', finishedAt: now - 20, startedAt: now - 20, notify: { state: 'none' } },
    { jobId: 'new3', status: 'cancelled', finishedAt: now - 30, startedAt: now - 30, notify: { state: 'none' } },
    { jobId: 'active', status: 'running', finishedAt: now, startedAt: now, notify: { state: 'none' } },
  ];
  assert.deepEqual(pruneTerminal(recs, { now, days: 7, max: 200 }).map((r) => r.jobId), ['new1', 'new2', 'new3']);
  assert.deepEqual(pruneTerminal(recs, { now, days: 7, max: 2 }).map((r) => r.jobId), ['new1', 'new2']);
  assert.deepEqual(
    pruneTerminal([
      { jobId: 'within', status: 'done', finishedAt: now - 0.5 * 86400_000 },
      { jobId: 'cut', status: 'done', finishedAt: now - 2 * 86400_000 },
    ], { now, days: 1, max: 200 }).map((r) => r.jobId),
    ['within'],
    '超 keepTerminalDays 的旧行裁掉',
  );

  /** 镜像配置 keepTerminalDays=1 / keepTerminalMax=10：塞 12 条仅保留最新 10 条 */
  let clock = T1;
  const tmp = tmpFile();
  const calls = [];
  const mirror = createDshJobsMirror({
    file: tmp.file,
    config: () => ({ background: { dshJobs: true, notifyOnDone: true, keepTerminalDays: 1, keepTerminalMax: 10 } }),
    now: () => clock,
    rand: () => 'abcd',
    log: { info: noop, warn: noop },
    ownerOf: () => OWNER,
    resolveOwner: (sid) => SESSIONS[sid] || null,
    notify: async (rec, info) => { calls.push(info); return { ok: true }; },
  });
  try {
    for (let i = 0; i < 12; i += 1) {
      clock = T1 + i * 1000;
      await mirror.ingest(makeEvt({ job: { id: `bash-prune-${i}`, finishedAt: clock } }));
    }
    const snap = mirror.snapshot({ limit: 200 });
    assert.equal(snap.total, 10, '只保留最近 10 条');
    assert.equal(snap.rows.some((r) => r.id === 'bash-prune-0'), false, '最老的被裁掉');
    assert.equal(snap.rows.some((r) => r.id === 'bash-prune-11'), true);
    assert.equal(calls.length, 6, '默认 notifyMaxPerHour=6：12 条同小时窗只发 6 条');
    // 超一天旧记录在新事件到来时被裁掉
    clock = T1 + 3 * 86400_000;
    await mirror.ingest(makeEvt({ job: { id: 'bash-prune-new', finishedAt: clock } }));
    assert.equal(mirror.snapshot({ limit: 200 }).total, 1, '过 keepTerminalDays 的旧行全被裁掉');
  } finally { tmp.cleanup(); }

  /** dshJobs:false：不订阅（不 ingest）、不回执，但历史仍可读 */
  const tmp2 = tmpFile();
  try {
    mkdirSync(join(tmp2.dir, 'background'), { recursive: true });
    writeFileSync(tmp2.file, JSON.stringify({
      version: 1,
      jobs: {
        'bash-hist-1': {
          jobId: 'bash-hist-1', jobKind: 'bash', label: 'history row', status: 'done', dsStatus: 'completed',
          cause: 'producer', producerReported: true, detail: 'exit code: 0', startedAt: T0, finishedAt: T1,
          chatKey: OWNER, sessionId: SESSION_OWNER, notify: { state: 'sent', at: T1 },
        },
      },
    }), 'utf8');
    const c2 = [];
    const offMirror = createDshJobsMirror({
      file: tmp2.file,
      config: () => ({ background: { dshJobs: false, notifyOnDone: true } }),
      now: () => T1 + 100,
      log: { info: noop, warn: noop },
      ownerOf: () => OWNER,
      resolveOwner: (sid) => SESSIONS[sid] || null,
      notify: async (rec, info) => { c2.push(info); return { ok: true }; },
    });
    const r = await offMirror.ingest(makeEvt({ job: { id: 'bash-disabled-1' } }));
    assert.equal(r.accepted, false);
    assert.equal(r.reason, 'disabled');
    assert.equal(c2.length, 0);
    const snap = offMirror.snapshot();
    assert.equal(snap.total, 1, '关闭桥接仍可读历史');
    assert.equal(snap.rows[0].id, 'bash-hist-1');
    assert.equal(snap.rows[0].notify.state, 'sent');
    offMirror.dispose();
  } finally { tmp2.cleanup(); }
});

/* ------------------------------------------------------------------ *
 * T9 视图白名单 + host 路由 additive dshJobs
 * ------------------------------------------------------------------ */
test('T9 视图白名单：不含 chatKey/sessionId/attemptId/output；GET /background/tasks 旧字段不变 + dshJobs 追加', async () => {
  const rec = {
    jobId: 'bash-view-1', jobKind: 'bash', label: 'echo token=hiddenvalue12345',
    status: 'done', dsStatus: 'completed', cause: 'producer', producerReported: true,
    detail: 'exit code: 0', startedAt: T0, finishedAt: T1,
    chatKey: OWNER, sessionId: SESSION_OWNER,
    notify: { state: 'sent', attemptId: 'dsh:attempt-secret-1', at: T1 + 5 },
    output: 'OUTPUT_SECRET', result: 'RESULT_SECRET', command: 'full command secret',
  };
  const v = viewOf(rec);
  const text = JSON.stringify(v);
  assert.equal(v.id, 'bash-view-1');
  assert.equal(v.source, 'dsh');
  assert.equal(v.kind, 'bash');
  assert.equal(v.status, 'done');
  assert.equal(v.notify.state, 'sent');
  assert.equal(v.notify.at, T1 + 5);
  for (const must of [OWNER, SESSION_OWNER, 'dsh:attempt-secret-1', 'OUTPUT_SECRET', 'RESULT_SECRET', 'full command secret', 'hiddenvalue12345']) {
    assert.equal(text.includes(must), false, `视图不得泄露 ${must}`);
  }
  assert.equal('chatKey' in v, false);
  assert.equal('sessionId' in v, false);
  assert.equal('attemptId' in v.notify, false);
  assert.equal('output' in v, false);
  assert.equal(viewOf(null), null);

  const host = await bootHost({
    background: { dshJobs: false },
    seedDshJobs: {
      version: 1,
      jobs: {
        'bash-seed-1': {
          jobId: 'bash-seed-1', jobKind: 'bash', label: 'seeded history', status: 'done', dsStatus: 'completed',
          cause: 'producer', producerReported: true, detail: 'exit code: 0', startedAt: T0, finishedAt: T1,
          chatKey: OWNER, sessionId: SESSION_OWNER, notify: { state: 'sent', at: T1 + 1 },
        },
      },
    },
  });
  try {
    const list = await host.tasks();
    assert.equal(list.ok, true);
    assert.equal(list.enabled, false, '旧 enabled 字段语义不变（background.enabled）');
    assert.deepEqual(list.tasks, [], '旧 tasks 列表不受 dshJobs 影响');
    assert.equal(list.total, 0);
    assert.equal(list.matched, 0);
    assert.equal(list.active, 0);
    assert.equal(list.running, 0);
    assert.equal(list.queued, 0);
    assert.ok(list.dshJobs && typeof list.dshJobs === 'object', '追加顶层 dshJobs');
    assert.equal(list.dshJobs.enabled, false, '默认关：dshJobs.enabled=false');
    assert.equal(list.dshJobs.total, 1, '历史仍可读');
    assert.equal(list.dshJobs.rows.length, 1);
    assert.equal(list.dshJobs.rows[0].id, 'bash-seed-1');
    const dshText = JSON.stringify(list.dshJobs);
    assert.equal(dshText.includes(SESSION_OWNER), false);
    assert.equal(dshText.includes(OWNER), false);
    // 旧方法语义不动：非 GET 405、非 owner 403
    const post = await host.post('/roost/api/background/tasks', {});
    assert.equal(post.status, 405);
    const denied = await host.call('/roost/api/background/tasks', { method: 'GET', peer: { principal: { kind: 'member' }, id: 'm1' } });
    assert.equal(denied.status, 403);
  } finally { host.done(); }
});

/* ------------------------------------------------------------------ *
 * T10 preset / inject / 生命周期源码断言
 * ------------------------------------------------------------------ */
test('T10 preset 源码断言：private/social 各含 tool-jobs + quiet，subagent 未含，inject 无 jobs，无裸定时器', () => {
  const yaml = readRepo('cordis.patch.yml');
  const sliceOf = (startId, endMarker) => {
    const i = yaml.indexOf(`- id: ${startId}`);
    assert.ok(i >= 0, `YAML 缺少 ${startId}`);
    const j = endMarker ? yaml.indexOf(endMarker, i + 1) : yaml.length;
    return yaml.slice(i, j > i ? j : yaml.length);
  };
  const priv = sliceOf('preset-roost-private', '- id: preset-roost-social');
  const social = sliceOf('preset-roost-social', '- id: preset-roost-subagent');
  const sub = sliceOf('preset-roost-subagent', '- id: preset-roost-subagent-workspace');
  const ws = sliceOf('preset-roost-subagent-workspace', null);
  for (const [name, seg] of [['private', priv], ['social', social]]) {
    assert.match(seg, /-\s+id:\s+tool-jobs/, `${name} 缺 tool-jobs`);
    assert.match(seg, /name:\s+'@deepseek-ai\/dsh-tool-jobs'/, `${name} 缺 tool-jobs 包名`);
    assert.match(seg, /completionDelivery:\s+quiet/, `${name} 缺 completionDelivery: quiet`);
    assert.equal(/dsh-jobs-local/.test(seg.replace(/#[^\n]*/g, '')), false, `${name} 不应挂第二个 dsh-jobs-local`);
    assert.equal(/tool-schedule/.test(seg), false, `${name} 不应挂其它后台工具`);
  }
  assert.equal(/tool-jobs/.test(sub.replace(/#[^\n]*/g, '')), false, 'subagent preset 不挂 tool-jobs');
  assert.equal(/tool-jobs/.test(ws.replace(/#[^\n]*/g, '')), false, 'workspace preset 不挂 tool-jobs');

  const hostSrc = readRepo('ts-src/host.ts');
  const injectLine = hostSrc.match(/export const inject\s*=\s*\[[^\]]*\]/);
  assert.ok(injectLine, '找不到 inject 声明');
  assert.equal(/\bjobs\b/.test(injectLine[0]), false, 'jobs 不得写入 inject');
  assert.match(hostSrc, /ctx\.get\('jobs'\)/, 'host 必须用可选 ctx.get 获取 jobs');
  assert.match(hostSrc, /createDshJobsMirror/);
  assert.match(hostSrc, /dshJobsMirror\.dispose\(\)/, 'teardown 需 dispose 桥接');

  const modSrc = readRepo('ts-src/bg-dsh-jobs.ts');
  assert.equal(/\bsetInterval\s*\(/.test(modSrc), false, '桥接模块不得裸 setInterval');
  assert.equal(/\bprocess\.on\s*\(/.test(modSrc), false, '桥接模块不得裸 process.on');
  assert.equal(/from ['"]@deepseek-ai\//.test(modSrc), false, '桥接模块零 DSH 运行时依赖');
});

/* ------------------------------------------------------------------ *
 * T11 config：默认/归一（与 config-compat 互补的快速断言）
 * ------------------------------------------------------------------ */
test('T11 config：background.dshJobs 默认 false、字符串/非法归一、save/load 不丢键', () => {
  assert.equal(DEFAULTS.background.dshJobs, false);
  assert.equal(backgroundSettings(undefined).dshJobs, false);
  assert.equal(backgroundSettings({ dshJobs: 'true' }).dshJobs, true);
  assert.equal(backgroundSettings({ dshJobs: ' TRUE ' }).dshJobs, true);
  assert.equal(backgroundSettings({ dshJobs: 'false' }).dshJobs, false);
  assert.equal(backgroundSettings({ dshJobs: '1' }).dshJobs, false);
  assert.equal(backgroundSettings({ dshJobs: null }).dshJobs, false);
  const norm = backgroundSettings({ dshJobs: 'true', enabled: true, keepTerminalMax: 10 });
  assert.equal(norm.dshJobs, true);
  assert.equal(norm.enabled, true);
  assert.equal(norm.keepTerminalMax, 10);
  const cfgSrc = readRepo('ts-src/config.ts');
  assert.match(cfgSrc, /dshJobs:\s*false/);
  assert.match(cfgSrc, /dshJobs:\s*bool\(raw\.dshJobs,\s*false\)/);
});

/* ------------------------------------------------------------------ *
 * T12 面板源码/产物
 * ------------------------------------------------------------------ */
test('T12 面板后台任务卡新增 DSH 只读区、无取消按钮；产物与清单同步', () => {
  const clientSrc = readClientSource('client-src/client.ts');
  const clientOut = readRepo('client/client.js');
  for (const src of [clientSrc, clientOut]) {
    for (const must of ['DSH 后台作业镜像', 'bgTasks?.dshJobs', '来源 DSH', 'dshJobs.enabled', '不可在此取消']) {
      assert.ok(src.includes(must), `面板缺「${must}」`);
    }
  }
  const start = clientSrc.indexOf('bgTasks?.dshJobs');
  assert.ok(start > 0);
  const end = clientSrc.indexOf('还没有 DSH 后台作业记录', start);
  assert.ok(end > start);
  const block = clientSrc.slice(start, end + 40);
  assert.equal(block.includes('cancelBgTask'), false, 'DSH 只读区不得带取消按钮');
  assert.equal(block.includes("type: 'button'"), false, 'DSH 只读区不得有按钮');
  assert.match(clientSrc, /DSH 后台作业镜像（来源 DSH · 只读终态历史/);

  assert.ok(existsSync(new URL('../src/bg-dsh-jobs.js', import.meta.url)), 'src/bg-dsh-jobs.js 产物存在');
  const manifest = JSON.parse(readRepo('ts-src/.build-manifest.json'));
  assert.ok(manifest.sources && manifest.sources['bg-dsh-jobs.ts'], '构建清单记录 bg-dsh-jobs.ts');
  const manual = readRepo('docs/USER-MANUAL.md');
  for (const must of ['### DSH 后台作业镜像（默认关）', 'background.dshJobs', '重启 DSH', 'quiet', '回退']) {
    assert.ok(manual.includes(must), `手册缺「${must}」`);
  }
  const readme = readRepo('README.md');
  assert.ok(readme.includes('DSH 后台作业镜像（默认关）'));
});

/* ------------------------------------------------------------------ *
 * host 集成夹具（真 src/host.js + 假 ctx / 假 jobs 服务 / 记录 msg.send）
 * ------------------------------------------------------------------ */
function defaultProfiles() {
  return [{
    key: 'u123', name: '小明', alias: '', openid: 'u123',
    impression: '旧印象', tips: '旧相处', dislikes: '旧雷区', style: '旧风格', persona: '旧性格',
    notes: '手写备注', tags: ['同事'], addresses: { '*': '小明' }, nicknames: {}, at: 1, hits: 2,
  }];
}

async function waitFor(fn, timeoutMs = 5000, label = '条件') {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor 超时：${label}`);
    await tick(10);
  }
}

async function bootHost({ background, jobs = null, withGet = true, sessionsChats = null, seedDshJobs = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-dsh-host-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const oldFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init = {}) => {
    let body = null;
    try { body = JSON.parse(init.body || '{}'); } catch {}
    if (String(url).endsWith('/rpc')) {
      if (body?.method === 'msg.send') {
        sent.push(body.params || {});
        return {
          ok: true, status: 200,
          json: async () => ({ ok: true, data: { id: 'm1', pending: false, requestId: body.params?.requestId || '' } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  };
  const config = {
    server: { port: await freePort() },
    ownerAliases: [OWNER],
    speakUp: { chatId: OWNER },
    roostHost: { url: 'http://127.0.0.1:6999', token: 'test-token', enabled: false },
    memory: { enabled: true, consolidateChat: 'consolidate' },
    profiles: { enabled: true },
    ...(background !== undefined ? { background } : {}),
  };
  writeFileSync(join(data, 'config.json'), JSON.stringify(config), 'utf8');
  writeFileSync(join(data, 'profiles.json'), JSON.stringify(defaultProfiles()), 'utf8');
  if (sessionsChats) writeFileSync(join(data, 'sessions.json'), JSON.stringify({ chats: sessionsChats }), 'utf8');
  if (seedDshJobs) {
    mkdirSync(join(data, 'background'), { recursive: true });
    writeFileSync(join(data, 'background', 'dsh-jobs.json'), JSON.stringify(seedDshJobs), 'utf8');
  }
  const routes = new Map();
  const cleanups = [];
  let disposed = false;
  const disposeAll = () => {
    if (disposed) return;
    disposed = true;
    for (const c of cleanups.reverse()) { try { c(); } catch {} }
  };
  const logs = { info: [], warn: [], error: [] };
  const agent = {
    id: 'a1',
    session: { id: 's-bg' },
    model: { current: () => ({ provider: 'stub', model: 'stub-model' }) },
    ctx: { systemPrompt: { context: noopOff }, tools: { schemas: () => [], restrict: noopOff } },
    async followup() {},
  };
  const svc = {
    create: async () => ({ workspace: { workspaceId: 'w1' }, sessionId: 's-bg' }),
    rename: async () => {},
    selectModel: async () => {},
    resolveAgent: async () => ({ agent }),
    projections: async () => ({ tokenUsage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } }),
    get: () => null,
    list: () => [{ id: 'w1' }],
  };
  const logger = {
    info: (m) => logs.info.push(String(m)),
    warn: (m) => logs.warn.push(String(m)),
    error: (m) => logs.error.push(String(m)),
    debug: noop,
  };
  const ctx = {
    agents: { get: () => agent, list: () => [agent], create: async () => agent },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: noopOff },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noopOff; } },
    config: {},
    logger,
    effect: (cb, label) => {
      if (String(label).includes('收消息服务')) return noop;
      const off = typeof cb === 'function' ? cb() : null;
      if (typeof off === 'function') cleanups.push(off);
      return noopOff;
    },
    on: () => noopOff,
    dataDir: data,
    dir,
    name: 'roost',
    path: data,
  };
  if (withGet) {
    ctx.get = (name) => {
      if (name === 'jobs') return jobs;
      if (name === 'sessionController' || name === 'workspaceController') return svc;
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'stub', model: 'stub-model' }) };
      return null;
    };
  }
  const host = await import(`../src/host.js?dsh=${Date.now()}-${Math.random()}`);
  host.apply(ctx);

  const call = async (path, { method = 'GET', body = undefined, peer = { id: 'test-owner', principal: { kind: 'owner' } } } = {}) => {
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      end(s) { try { this.body = JSON.parse(s); } catch { this.body = s; } },
    };
    const req = {
      method,
      url: path,
      headers: { host: '127.0.0.1:8931' },
      async *[Symbol.asyncIterator]() {
        if (body !== undefined && body !== null) yield JSON.stringify(body);
      },
    };
    const key = path.split('?')[0];
    const h = routes.get(key);
    assert.ok(h, `路由没注册：${path}`);
    await h(req, res, peer);
    return { status: res.statusCode, body: res.body };
  };
  return {
    dir, data, sent, logs,
    tasks: async () => (await call('/roost/api/background/tasks', { method: 'GET' })).body,
    post: (path, body, peer) => call(path, { method: 'POST', body, peer }),
    call,
    mirror: () => {
      const f = join(data, 'background', 'dsh-jobs.json');
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
    },
    disposeAll,
    done: () => {
      disposeAll();
      globalThis.fetch = oldFetch;
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

const HOST_CHATS = {
  [OWNER]: { sessionId: SESSION_OWNER, preset: 'roost-private', title: '主人私聊', kind: 'c2c', at: 1 },
  [GROUP]: { sessionId: SESSION_GROUP, preset: 'roost-social', title: '测试群', kind: 'group', at: 1 },
  'desktop-chat': { sessionId: SESSION_DESKTOP, preset: 'standard', title: '桌面会话', kind: 'c2c', at: 1 },
  'sub-chat': { sessionId: SESSION_SUB, preset: 'roost-subagent', title: '子智能体', kind: 'c2c', at: 1 },
};

/* ------------------------------------------------------------------ *
 * T13 host 订阅：ctx.get('jobs') + scope 订阅 + 过滤 + 镜像 + 回执 + teardown
 * ------------------------------------------------------------------ */
test('T13 host 集成：dshJobs:true 订阅 jobs scope、事件落镜像/回执、teardown 取消订阅且不再落盘', async () => {
  let subscribed = 0;
  let unsubscribed = 0;
  let filterSeen = null;
  let handler = null;
  const jobs = {
    events: {
      subscribe(filter, cb) {
        filterSeen = filter;
        handler = cb;
        subscribed += 1;
        return () => { unsubscribed += 1; };
      },
    },
  };
  const host = await bootHost({
    background: { dshJobs: true, notifyOnDone: true, notifyMaxPerHour: 6 },
    jobs,
    sessionsChats: HOST_CHATS,
  });
  try {
    assert.equal(subscribed, 1, '启用时必须订阅一次');
    assert.deepEqual(filterSeen, { owners: 'scope' }, '优先按 {owners:scope} 订阅');
    assert.equal(typeof handler, 'function');

    handler(makeEvt({ job: { id: 'bash-live-owner-1', label: 'Start-Sleep 20; echo probe-ok', startedAt: Date.now() - 20000, finishedAt: Date.now() } }));
    await waitFor(() => host.mirror()?.jobs?.['bash-live-owner-1']?.status === 'done', 5000, 'owner 作业落镜像');
    await waitFor(() => host.sent.length === 1, 5000, 'owner 回执');
    await waitFor(() => host.mirror()?.jobs?.['bash-live-owner-1']?.notify?.state === 'sent', 5000, 'owner 回执状态落盘');
    const rec = host.mirror().jobs['bash-live-owner-1'];
    assert.equal(rec.notify.state, 'sent');
    assert.equal(rec.chatKey, OWNER);
    assert.equal(rec.sessionId, SESSION_OWNER);
    assert.equal(JSON.stringify(rec).includes('probe-output-secret'), false);
    assert.match(host.sent[0].content, /【后台任务】bash Start-Sleep 20; echo probe-ok 已完成（bash-live-owner-1）/);
    assert.equal(host.sent[0].chatId, OWNER);
    assert.equal(host.sent[0].kind, 'c2c');
    assert.match(String(host.sent[0].requestId), /^dsh:/);

    // 群聊作业：只镜像，不发第二次私聊
    handler(makeEvt({ job: { id: 'bash-live-group-1', owner: SESSION_GROUP, startedAt: Date.now() - 10000, finishedAt: Date.now() } }));
    await waitFor(() => host.mirror()?.jobs?.['bash-live-group-1'], 5000, '群聊作业落镜像');
    await waitFor(() => host.mirror()?.jobs?.['bash-live-group-1']?.notify?.state === 'skipped', 5000, '群聊通知态 skipped');
    assert.equal(host.sent.length, 1, '群作业不发主人 c2c');

    // 桌面/子会话/teardown 全部丢弃
    handler(makeEvt({ job: { id: 'bash-desk-x', owner: SESSION_DESKTOP } }));
    handler(makeEvt({ job: { id: 'bash-sub-x', owner: SESSION_SUB } }));
    handler(makeEvt({ cause: 'teardown', job: { id: 'bash-teardown-x' } }));
    await tick(60);
    const jobsObj = host.mirror().jobs;
    assert.equal(jobsObj['bash-desk-x'], undefined);
    assert.equal(jobsObj['bash-sub-x'], undefined);
    assert.equal(jobsObj['bash-teardown-x'], undefined);

    // 重复投递幂等
    handler(makeEvt({ job: { id: 'bash-live-owner-1', startedAt: Date.now() - 20000, finishedAt: Date.now() } }));
    await tick(60);
    assert.equal(host.sent.length, 1);
    assert.equal(Object.keys(host.mirror().jobs).length, 2);

    // GET /background/tasks additive
    const list = await host.tasks();
    assert.equal(list.ok, true);
    assert.equal(list.dshJobs.enabled, true, '订阅成功时 dshJobs.enabled=true');
    assert.equal(list.dshJobs.total, 2);
    assert.equal(list.dshJobs.rows.length, 2);
    const rowText = JSON.stringify(list.dshJobs.rows);
    assert.equal(rowText.includes(SESSION_OWNER), false, '视图不输出 sessionId');
    assert.equal(rowText.includes(OWNER), false, '视图不输出 chatKey');
    assert.equal(rowText.includes('probe-output-secret'), false);
    assert.equal(list.tasks.some((t) => String(t.id || '').startsWith('bash-')), false, 'DSH 作业不混入旧 tasks');

    // 审计：只记 id/kind/status，不含命令正文/详情
    const auditPath = join(host.data, 'audit.log');
    assert.ok(existsSync(auditPath));
    const auditText = readFileSync(auditPath, 'utf8');
    assert.ok(auditText.includes('bg.dshjob.settled'));
    assert.match(auditText, /id=bash-live-owner-1 kind=bash status=done origin=model/);
    assert.equal(auditText.includes('Start-Sleep'), false);

    // teardown：取消订阅 + 已 disposed 后的事件不再落盘/通知
    host.disposeAll();
    assert.equal(unsubscribed, 1, 'teardown 必须调用订阅取消句柄');
    handler(makeEvt({ job: { id: 'bash-after-teardown-1' } }));
    await tick(60);
    assert.equal(host.mirror().jobs['bash-after-teardown-1'], undefined, 'teardown 后不再写镜像');
    assert.equal(host.sent.length, 1);
    assert.equal(host.logs.error.length, 0);
  } finally { host.done(); }
});

/* ------------------------------------------------------------------ *
 * T14 host 容错：dshJobs:true 但无 jobs 服务 / 旧 DSH / ctx.get 缺失
 * ------------------------------------------------------------------ */
test('T14 host 容错：无 jobs 服务/ctx.get 缺失不崩、不订阅、dshJobs.enabled=false、无 warn 风暴', async () => {
  const noSvc = await bootHost({ background: { dshJobs: true }, jobs: null, sessionsChats: HOST_CHATS });
  try {
    const list = await noSvc.tasks();
    assert.equal(list.ok, true);
    assert.equal(list.dshJobs.enabled, false);
    assert.deepEqual(list.dshJobs.rows, []);
    assert.equal(list.dshJobs.total, 0);
    assert.equal(noSvc.logs.error.length, 0);
    const jobWarns = noSvc.logs.warn.filter((m) => m.includes('DSH 作业') || m.includes('dsh-job'));
    assert.equal(jobWarns.length, 0, '旧 DSH/无服务不得播报 warn');
    assert.equal(noSvc.logs.info.some((m) => m.includes('DSH 作业镜像桥接')), true, '缺服务只记一次 info');
  } finally { noSvc.done(); }

  const noGet = await bootHost({ background: { dshJobs: true }, withGet: false });
  try {
    const list = await noGet.tasks();
    assert.equal(list.ok, true);
    assert.equal(list.dshJobs.enabled, false);
    assert.equal(noGet.logs.error.length, 0);
  } finally { noGet.done(); }

  // 默认关（完全不配 background）：不订阅且不崩
  const dflt = await bootHost({});
  try {
    const list = await dflt.tasks();
    assert.equal(list.ok, true);
    assert.equal(list.enabled, false);
    assert.equal(list.dshJobs.enabled, false);
    assert.equal(dflt.logs.error.length, 0);
  } finally { dflt.done(); }
});
