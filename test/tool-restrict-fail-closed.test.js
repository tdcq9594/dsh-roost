/**
 * 任务 006：收工具失败 fail-closed 收口（001 H2 / C-B）
 *
 * 覆盖方式：
 *   1. 直接 import `src/host.js` 导出的纯函数（restrictTurnSkipReason / runRestrictTurnTools /
 *      disposeRestrictTurnTools）做决策矩阵行为测试；
 *   2. 从构建产物 `src/host.js` 切出真实调用点代码（handleTurn 两处 restrict 分支与早退、
 *      speakup / consolidate / awake / selftest / nudge 的 cut 与 skip 段、fireReminder + tickReminders
 *      全文、planByCapabilities + restrictTurnTools 全文），用 `with (sandbox)` 注入假的
 *      `restrictTurnTools` / `turns.run` / `reminderStore`（小闹钟用真实 createReminderStore）
 *      跑行为断言——改坏调用点分支本身就会被咬红；
 *   3. 源码切片契约：调用点顺序、既有 fail-closed 边界（systemTurn / review / steer）未被误改。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import * as hostMod from '../src/host.js';
import {
  bindToolScope, listToolNames, planPersonaTools, planGuestTools, planNoToolsDeny,
  planDenyAllTools, planDenyTools, guestKeepTools, memberLookAllowed, protectOutputTools, matchPattern,
  TOOL_LIST_UNREADABLE, restrictAbortCategory,
} from '../src/permissions.js';
import { resolvePolicy } from '../src/capabilities.js';
import { SUBSCRIPTION_TOOLS } from '../src/subscription-tools.js';
import { createReminderStore, REMINDER_RETRY_MS } from '../src/reminder-store.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const restrictTurnSkipReason = hostMod.restrictTurnSkipReason;

function sliceBetween(src, a, b, label) {
  const i = src.indexOf(a);
  assert.ok(i >= 0, `找不到切片起点（${label}）：${a}`);
  const j = src.indexOf(b, i + a.length);
  assert.ok(j > i, `找不到切片终点（${label}）：${b}`);
  return src.slice(i, j);
}

/** 生产 helper 在基线（红树）上可能尚未导出：给安全兜底让行为断言本身去判红。 */
const helperOr = (fn, fallback) => (typeof fn === 'function' ? fn : fallback);

/* ================= 1. 纯函数决策矩阵 ================= */

test('01 纯函数 restrictTurnSkipReason：strict 模式（强制委派/内部轮）非 nothing 失败全跳过，ok/nothing 放行', () => {
  const skip = hostMod.restrictTurnSkipReason;
  assert.equal(typeof skip, 'function', 'host.js 应导出 restrictTurnSkipReason');
  assert.equal(skip({ ok: true, off: () => {} }, { strict: true }), '');
  assert.equal(skip({ ok: false, nothing: true, reason: 'nothing' }, { strict: true }), '', 'nothing:true 确实没工具可收，语义保留可跑');
  assert.notEqual(skip({ ok: false, fatal: true, reason: '清单读不到' }, { strict: true }), '');
  assert.equal(skip({ ok: false, fatal: true, reason: '清单读不到' }, { strict: true }), '清单读不到');
  assert.notEqual(skip({ ok: false, nothing: false, fatal: false, reason: '非 fatal 失败' }, { strict: true }), '', '内部轮非 fatal 非 nothing 也必须跳过');
  assert.notEqual(skip(null, { strict: true }), '', '空结果兜底失败关闭');
});

test('02 纯函数 restrictTurnSkipReason：非强制普通轮 fatal 跳过、nothing 放行、非 fatal 非 nothing 保留旧 warn 口径', () => {
  const skip = hostMod.restrictTurnSkipReason;
  assert.equal(typeof skip, 'function');
  assert.equal(skip({ ok: true }, { strict: false }), '');
  assert.equal(skip({ ok: false, nothing: true, reason: 'nothing' }, { strict: false }), '');
  assert.notEqual(skip({ ok: false, fatal: true, reason: 'fatal' }, { strict: false }), '');
  assert.equal(skip({ ok: false, nothing: false, fatal: false, reason: 'soft' }, { strict: false }), '',
    '既定口径：非强制普通轮显式非 fatal 失败保留既有 warn 续跑（抛异常经 runRestrictTurnTools 归一为 fatal 仍跳过）');
});

test('03 runRestrictTurnTools / disposeRestrictTurnTools：抛错归一 fatal 可判跳过，off 清理一次且吞异常', () => {
  const run = hostMod.runRestrictTurnTools;
  const dispose = hostMod.disposeRestrictTurnTools;
  assert.equal(typeof run, 'function');
  assert.equal(typeof dispose, 'function');
  const threw = run(() => { throw new Error('同步炸'); });
  assert.equal(threw.ok, false);
  assert.equal(threw.fatal, true);
  assert.match(threw.reason, /同步炸/);
  assert.notEqual(hostMod.restrictTurnSkipReason(threw, { strict: false }), '', '抛异常在普通非强制轮同样失败关闭');
  const same = { ok: true, off: () => {} };
  assert.equal(run(() => same), same, '正常返回原对象（成功路径逐字节不变）');

  let offN = 0;
  dispose({ off: () => { offN += 1; } });
  assert.equal(offN, 1);
  assert.doesNotThrow(() => dispose({ off: () => { throw new Error('off 炸'); } }));
  assert.doesNotThrow(() => dispose(null));
});

/* ================= 2. handleTurn 两处 restrict 分支（真实切片行为） ================= */

function runHandleTurnRestrictSlice({ forced = true, capEnabled = true, mode = 'all', restrictImpl }) {
  const src = readSrc('src/host.js');
  const htStart = src.indexOf('async function handleTurn(');
  assert.ok(htStart > 0, '找不到 handleTurn');
  let start = src.indexOf('let restrictAbort =', htStart);
  if (start < 0) start = src.indexOf('if (delegationTurn.forced) {', htStart); // 基线红树兜底
  const end = src.indexOf('awake.noteUser(', start);
  assert.ok(start > htStart && end > start, 'handleTurn restrict 切片区间无效');
  const slice = src.slice(start, end);
  const posts = [];
  const warns = [];
  const simRuns = [];
  const sandbox = {
    delegationTurn: { forced, keepReadOnly: false },
    capStore: { enabled: () => capEnabled },
    mode,
    bucket: 'member',
    personaTools: null,
    subExtraAllow: [],
    subToolsRegistered: false,
    taskToolsRegistered: false,
    chat: { chatId: 'chat-1' },
    agent: { session: { id: 's1' } },
    restore: null,
    restrictTurnTools: restrictImpl,
    runRestrictTurnTools: helperOr(hostMod.runRestrictTurnTools, (fn) => {
      try { return fn(); } catch (e) { return { ok: false, fatal: true, reason: String(e?.message || e) }; }
    }),
    restrictTurnSkipReason: helperOr(hostMod.restrictTurnSkipReason, () => ''),
    disposeRestrictTurnTools: helperOr(hostMod.disposeRestrictTurnTools, (c) => { try { c?.off?.(); } catch {} }),
    restrictAbortCategory,
    postReply: async (payload, text, done, extra) => { posts.push({ text, done, extra }); return { ok: true }; },
    notePathError: () => {},
    payload: { id: 'msg-1' },
    log: { warn: (m) => warns.push(String(m)), info() {}, debug() {} },
  };
  const fn = new Function('sandbox', `with (sandbox) { return (async () => {\n${slice}\nreturn { proceed: true };\n})(); }`);
  return (async () => {
    const out = await fn(sandbox);
    if (out && out.proceed === true) {
      simRuns.push('turns.run');
      try { sandbox.restore?.(); } catch {} // 模拟 handleTurn finally 释放 restrict
    }
    return { posts, warns, simRuns, sandbox };
  })();
}

test('04 主轮强制委派：{ok:false, fatal:true} 不进入 turns.run，给一句简短提示且清理临时句柄', async () => {
  let offN = 0;
  const r = await runHandleTurnRestrictSlice({
    forced: true,
    restrictImpl: () => ({ ok: false, fatal: true, reason: '清单读不到', off: () => { offN += 1; } }),
  });
  assert.equal(r.simRuns.length, 0, '强制委派限制未落地绝不能带全量工具跑模型');
  assert.equal(r.posts.length, 1, '禁止静默无响应：应给用户一句提示');
  assert.ok(r.posts[0].text.length > 0 && r.posts[0].text.length < 80, '提示简短可读');
  assert.equal(offN, 1, '失败返回附带的 off 若存在必须安全释放且不重复');
});

test('05 主轮强制委派：任意非 nothing 的 {ok:false}（非 fatal）也不进入 turns.run', async () => {
  const r = await runHandleTurnRestrictSlice({
    forced: true,
    restrictImpl: () => ({ ok: false, reason: '能力策略未算出' }),
  });
  assert.equal(r.simRuns.length, 0);
  assert.equal(r.posts.length, 1);
});

test('06 主轮强制委派：restrictTurnTools 抛异常同样失败关闭（不落到 turns.run）', async () => {
  const r = await runHandleTurnRestrictSlice({
    forced: true,
    restrictImpl: () => { throw new Error('restrict 炸了'); },
  });
  assert.equal(r.simRuns.length, 0);
  assert.equal(r.posts.length, 1);
});

test('07 主轮强制委派：正常 {ok:true} 跑一轮且 finally restore 恰调 off 一次', async () => {
  let offN = 0;
  const r = await runHandleTurnRestrictSlice({
    forced: true,
    restrictImpl: () => ({ ok: true, off: () => { offN += 1; } }),
  });
  assert.equal(r.simRuns.length, 1);
  assert.equal(r.posts.length, 0, '正常路径不发失败提示');
  assert.equal(offN, 1, 'off 只由 finally 释放一次（不在失败分支重复调）');
});

test('08 主轮强制委派：{ok:false, nothing:true} 语义保留可跑', async () => {
  const r = await runHandleTurnRestrictSlice({
    forced: true,
    restrictImpl: () => ({ ok: false, nothing: true, reason: 'nothing' }),
  });
  assert.equal(r.simRuns.length, 1);
  assert.equal(r.posts.length, 0);
});

test('09 主轮非强制分支：fatal:true 与抛异常均不进 turns.run 并安全提示', async () => {
  const fatalRun = await runHandleTurnRestrictSlice({
    forced: false, capEnabled: true, mode: 'chat',
    restrictImpl: () => ({ ok: false, fatal: true, reason: '清单空' }),
  });
  assert.equal(fatalRun.simRuns.length, 0);
  assert.equal(fatalRun.posts.length, 1);

  const throwRun = await runHandleTurnRestrictSlice({
    forced: false, capEnabled: true, mode: 'chat',
    restrictImpl: () => { throw new Error('普通分支 restrict 异常'); },
  });
  assert.equal(throwRun.simRuns.length, 0, '普通分支 catch 路径同样失败关闭');
  assert.equal(throwRun.posts.length, 1);
});

test('10 主轮非强制分支：{ok:false, nothing:true} 仍跑；任意非 nothing 失败（含软失败）同样 fail-closed 不进 turns.run', async () => {
  const nothingRun = await runHandleTurnRestrictSlice({
    forced: false, capEnabled: true, mode: 'chat',
    restrictImpl: () => ({ ok: false, nothing: true, reason: 'nothing' }),
  });
  assert.equal(nothingRun.simRuns.length, 1);
  assert.equal(nothingRun.posts.length, 0);

  const softRun = await runHandleTurnRestrictSlice({
    forced: false, capEnabled: true, mode: 'chat',
    restrictImpl: () => ({ ok: false, reason: '软失败' }),
  });
  assert.equal(softRun.simRuns.length, 0, '034：非强制分支同样 strict fail-closed，非 nothing 失败不得进模型');
  assert.equal(softRun.posts.length, 1, '禁止静默无响应：给用户一句提示');
  assert.ok(softRun.warns.some((w) => w.includes('收走本地工具未落地')), '记录 fail-closed 日志');
});

test('11 源码契约：handleTurn 在 turns.run 之前 fail-closed，speaker → turnScenes → restrict 顺序与产物一致', () => {
  for (const rel of ['ts-src/host.ts', 'src/host.js']) {
    const src = readSrc(rel);
    const seg = sliceBetween(src, 'async function handleTurn(', 'awake.noteUser(', rel);
    assert.ok(seg.indexOf('speaker.set(sid, {') < seg.indexOf('turnScenes.set(chat.chatId, scene)'), 'speaker 在 turnScenes 前');
    assert.ok(seg.indexOf('turnScenes.set(chat.chatId, scene)') < seg.indexOf('if (delegationTurn.forced) {'), 'turnScenes 在 restrict 前');
    assert.match(seg, /if \(delegationTurn\.forced\) \{/, '强制委派分支保留');
    assert.match(seg, /restrictTurnTools\(agent, \{ mode, bucket, chatId: chat\.chatId, personaTools, extraAllow: subExtraAllow \}\)/, '非强制旧调用字面量保留');
    assert.ok(seg.includes('restrictAbort'), `${rel} 必须有 fail-closed 早退标记`);
    const fullHt = sliceBetween(src, 'async function handleTurn(', 'function onInbound(payload)', rel);
    const abortIdx = fullHt.indexOf('if (restrictAbort)');
    const runIdx = fullHt.indexOf('const rawReply = await turns.run(');
    assert.ok(abortIdx > 0 && runIdx > abortIdx, `${rel}：fail-closed return 必须在 turns.run 之前`);
    assert.match(fullHt.slice(abortIdx, runIdx), /postReply\(payload,/, '拒跑前给用户回一句提示');
  }
});

/* ================= 3. 内部 owner 轮与 nudge（真实切片行为） ================= */

/**
 * 内部轮精确切片行为测试：跟踪 turns.run / cut.off 次数与早退返回值。
 * 切出 `const cut = ...;` 到正常执行 `try {` 之前的完整语句段（含失败跳过 return）。
 */
async function runInternalTurn({ kind, restrictResult, throwOnRestrict = false }) {
  const src = readSrc('src/host.js');
  const kindAnchor = kind === 'nudge' ? 'noTools: true' : (kind === 'roost-consolidate' ? "'roost-consolidate'" : `kind: '${kind}'`);
  const anchorIdx = src.indexOf(kindAnchor);
  assert.ok(anchorIdx > 0, `找不到轮次锚点 ${kindAnchor}`);
  const start = src.lastIndexOf('const cut = ', anchorIdx);
  const cutEnd = src.indexOf(');', start) + 2;
  const tryStart = src.indexOf('try {', cutEnd);
  assert.ok(start > 0 && tryStart > cutEnd, `${kind} 切片边界无效`);
  const gateSlice = src.slice(start, tryStart);

  const calls = { run: 0, off: 0, send: [], warn: [], markCool: 0 };
  const restrictStub = () => {
    if (throwOnRestrict) throw new Error('restrict 抛异常');
    return { ...restrictResult, off: () => { calls.off += 1; } };
  };
  const sandbox = {
    agent: {}, chat: { chatId: 'c1' }, bucket: 'owner', isOwner: true,
    AWAKE_DENY_TOOLS: ['qq_send'], personaToolsFor: () => null,
    restrictTurnTools: restrictStub,
    runRestrictTurnTools: helperOr(hostMod.runRestrictTurnTools, (fn) => {
      try { return fn(); } catch (e) { return { ok: false, fatal: true, reason: String(e?.message || e) }; }
    }),
    restrictTurnSkipReason: helperOr(hostMod.restrictTurnSkipReason, () => ''),
    disposeRestrictTurnTools: helperOr(hostMod.disposeRestrictTurnTools, (c) => { try { c?.off?.(); } catch {} }),
    restrictAbortCategory,
    log: { warn: (m) => calls.warn.push(String(m)), info() {}, debug() {} },
    send: (res, code, body) => ({ status: code, body }),
    res: {},
    started: Date.now(),
  };
  const fn = new Function('sandbox', `with (sandbox) { return (async () => {\n${gateSlice}\nreturn { proceed: true, cut };\n})(); }`);
  const out = await fn(sandbox);
  if (out && typeof out === 'object' && out.proceed === true) {
    calls.run += 1; // 切片落到正常 try 即会执行 turns.run（源码契约另断言 turns.run 在 try 内）
    try { out.cut.off(); } finally { /* finally 释放一次 */ }
  }
  return { out, calls };
}

test('12 主动搭话（roost-speakup）：主人档 fatal 中止，非 fatal 非 nothing warn 继续本轮，成功正常跑', async () => {
  const fatal = await runInternalTurn({ kind: 'roost-speakup', restrictResult: { ok: false, fatal: true, reason: '清单读不到' } });
  assert.equal(fatal.calls.run, 0, '068 主人档致命失败必须中止本轮');
  assert.equal(fatal.out, '<<skip>>', '跳过返回 <<skip>> 标记');
  assert.equal(fatal.calls.off, 1, '跳过路径安全释放 cut.off');
  assert.ok(fatal.calls.warn.some((w) => w.includes('清单读不到')), 'warn 含 reason');

  const soft = await runInternalTurn({ kind: 'roost-speakup', restrictResult: { ok: false, nothing: false, fatal: false, reason: '非 fatal 限制失败' } });
  assert.equal(soft.calls.run, 1, '主人档非 fatal 失败仍 warn 继续');
  assert.equal(soft.out?.proceed, true);
  assert.equal(soft.calls.off, 1, '正常路径结束时安全释放 cut.off');
  assert.ok(soft.calls.warn.some((w) => w.includes('非 fatal 限制失败')), 'warn 含 reason');

  const ok = await runInternalTurn({ kind: 'roost-speakup', restrictResult: { ok: true } });
  assert.equal(ok.calls.run, 1);
  assert.equal(ok.calls.off, 1);

  const threwCut = hostMod.runRestrictTurnTools(() => { throw new Error('restrict 抛异常'); });
  assert.equal(threwCut.fatal, true);
  assert.notEqual(hostMod.restrictTurnSkipReason(threwCut, { strict: true, bucket: 'owner' }), '', '主人档 restrictTurnTools 抛错同样中止');
});

test('13 凌晨巩固（roost-consolidate）：主人档 fatal 中止，非 fatal 非 nothing warn 继续本轮，成功正常跑', async () => {
  const fatal = await runInternalTurn({ kind: 'roost-consolidate', restrictResult: { ok: false, fatal: true, reason: '清单读不到' } });
  assert.equal(fatal.calls.run, 0, '068 主人档巩固致命失败必须中止');
  assert.equal(fatal.out, '');
  assert.equal(fatal.calls.off, 1);
  assert.ok(fatal.calls.warn.some((w) => w.includes('清单读不到')));

  const soft = await runInternalTurn({ kind: 'roost-consolidate', restrictResult: { ok: false, nothing: false, fatal: false, reason: '非 fatal 限制失败' } });
  assert.equal(soft.calls.run, 1, '主人档巩固非 fatal 放宽继续');
  assert.equal(soft.out?.proceed, true);
  assert.equal(soft.calls.off, 1);
  assert.ok(soft.calls.warn.some((w) => w.includes('非 fatal 限制失败')));

  const ok = await runInternalTurn({ kind: 'roost-consolidate', restrictResult: { ok: true } });
  assert.equal(ok.calls.run, 1);
  assert.equal(ok.calls.off, 1);
});

test('14 觉醒主动轮（roost-awake）：主人档 fatal 中止，非 fatal 非 nothing warn 继续本轮，成功正常跑', async () => {
  const fatal = await runInternalTurn({ kind: 'roost-awake', restrictResult: { ok: false, fatal: true, reason: '清单读不到' } });
  assert.equal(fatal.calls.run, 0, '068 主人档觉醒致命失败必须中止');
  assert.equal(fatal.out, '<<skip>>');
  assert.equal(fatal.calls.off, 1);
  assert.ok(fatal.calls.warn.some((w) => w.includes('清单读不到')));

  const soft = await runInternalTurn({ kind: 'roost-awake', restrictResult: { ok: false, nothing: false, fatal: false, reason: '非 fatal 限制失败' } });
  assert.equal(soft.calls.run, 1, '主人档觉醒非 fatal 放宽继续');
  assert.equal(soft.out?.proceed, true);
  assert.equal(soft.calls.off, 1);
  assert.ok(soft.calls.warn.some((w) => w.includes('非 fatal 限制失败')));

  const ok = await runInternalTurn({ kind: 'roost-awake', restrictResult: { ok: true } });
  assert.equal(ok.calls.run, 1);
  assert.equal(ok.calls.off, 1);
});

test('15 面板自测（/selftest）：主人档 fatal 中止返回 500，非 fatal 非 nothing warn 继续并跑 turns.run', async () => {
  const fatal = await runInternalTurn({ kind: 'roost-selftest', restrictResult: { ok: false, fatal: true, reason: '清单读不到XYZ' } });
  assert.equal(fatal.calls.run, 0, '068 主人档自测致命失败必须中止');
  assert.equal(fatal.out?.status, 500, '跳过返回 500');
  assert.ok(String(fatal.out?.body?.message || '').includes('清单读不到XYZ'));
  assert.equal(fatal.calls.off, 1);
  assert.ok(fatal.calls.warn.some((w) => w.includes('清单读不到XYZ')), 'warn 含原因');

  const soft = await runInternalTurn({ kind: 'roost-selftest', restrictResult: { ok: false, nothing: false, fatal: false, reason: '非fatal原因ABC' } });
  assert.equal(soft.calls.run, 1, '主人档自测非 fatal 放宽继续');
  assert.equal(soft.out?.proceed, true);
  assert.equal(soft.calls.off, 1);
  assert.ok(soft.calls.warn.some((w) => w.includes('非fatal原因ABC')), 'warn 含原因');

  const ok = await runInternalTurn({ kind: 'roost-selftest', restrictResult: { ok: true } });
  assert.equal(ok.calls.run, 1);
  assert.equal(ok.calls.off, 1);
});

test('16 追问 nudge：扩展为 !cut.ok && !cut.nothing 返回 skipped（不 markCool），成功 sent', async () => {
  for (const result of [
    { ok: false, fatal: true, reason: 'noTools 清单读不到' },
    { ok: false, nothing: false, fatal: false, reason: 'noTools 非 fatal 失败' },
  ]) {
    const r = await runInternalTurn({ kind: 'nudge', restrictResult: result });
    assert.equal(r.calls.run, 0);
    assert.equal(r.out, 'skipped', 'nudge 跳过必须返回 skipped 让下一分钟重判');
    assert.equal(r.calls.off, 1);
  }
  const ok = await runInternalTurn({ kind: 'nudge', restrictResult: { ok: true } });
  assert.equal(ok.calls.run, 1);

  for (const rel of ['ts-src/host.ts', 'src/host.js']) {
    const src = readSrc(rel);
    const seg = sliceBetween(src, 'noTools: true', "return 'sent'", rel);
    assert.match(seg, /if \(!cut\.ok && !cut\.nothing\)/, `${rel} nudge 判 !cut.ok && !cut.nothing`);
    assert.doesNotMatch(seg, /markCool\(/, 'nudge 跳过不得 15 分钟 markCool');
  }
});

test('17 内部轮正常路径契约：turns.run 在 try 内、finally 释放 cut.off', () => {
  const src = readSrc('src/host.js');
  for (const kind of ['roost-speakup', 'roost-consolidate', 'roost-awake']) {
    const at = kind === 'roost-consolidate' ? src.indexOf("'roost-consolidate'") : src.indexOf(`kind: '${kind}'`);
    assert.ok(at > 0);
    const cutAt = src.lastIndexOf('const cut = ', at);
    const recAt = src.indexOf('recordSessionTurn({', at);
    assert.ok(cutAt > 0 && recAt > at);
    const seg = src.slice(cutAt, recAt);
    assert.match(seg, /try \{/, `${kind} 正常段在 try 内`);
    assert.match(seg, /finally \{[\s\S]*?cut\.off\?\.\(\)/, `${kind} finally 释放 cut.off`);
    assert.ok(seg.includes('withVolatileContext(agent, chat, prompt)'), `${kind} withVolatileContext 形状不变`);
  }
});

/* ================= 4. 小闹钟 fireReminder + tickReminders 真实行为（接真 store） ================= */

async function runReminderTicks({ restrictSeq, markFail = false, targetChatId = 'owner-openid' }) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-006-rem-'));
  const clock = { now: Date.now() - 120_000 };
  try {
    const inner = createReminderStore({ file: join(dir, 'reminders.json'), now: () => clock.now, newId: () => 'rem-1' });
    const added = inner.add('一分钟后', '喝水', { at: clock.now - 120_000, chatId: targetChatId });
    assert.equal(added.ok, true);
    const counts = { markSending: 0, fail: 0, defer: 0, markUnknown: 0, markConfirmed: 0, advance: 0, run: 0, sendOut: 0, off: 0 };
    const reminderStore = {
      ...inner,
      markSending: (id) => {
        counts.markSending += 1;
        return markFail ? { ok: false, message: '小闹钟存储暂不可写' } : inner.markSending(id);
      },
      fail: (id, why) => { counts.fail += 1; return inner.fail(id, why); },
      defer: (id, why, at) => { counts.defer += 1; return inner.defer(id, why, at); },
      markUnknown: (id, why) => { counts.markUnknown += 1; return inner.markUnknown(id, why); },
      markConfirmed: (id) => { counts.markConfirmed += 1; return inner.markConfirmed(id); },
      advance: (id, at) => { counts.advance += 1; return inner.advance(id, at); },
    };
    let restrictCall = 0;
    const src = readSrc('src/host.js');
    const slice = sliceBetween(src, 'async function fireReminder(r)', 'const wakeAnchor =', 'fireReminder+tickReminders');
    const sandbox = {
      Date: { now: () => clock.now },
      ownerId: () => 'owner-openid',
      reminderStore,
      remindersOn: () => true,
      reminderBusy: false,
      turnQueue: { isBusy: () => false },
      agentFor: async () => ({ agent: {}, sessionId: 'sid-rem' }),
      mount: () => {},
      qqToolRegistry: { waitFor: async () => {} },
      AWAKE_DENY_TOOLS: ['qq_send'],
      personaToolsFor: () => null,
      restrictTurnTools: () => {
        const item = restrictSeq[Math.min(restrictCall, restrictSeq.length - 1)];
        restrictCall += 1;
        if (item instanceof Error) throw item;
        return { ...item, off: () => { counts.off += 1; } };
      },
      runRestrictTurnTools: helperOr(hostMod.runRestrictTurnTools, (fn) => {
        try { return fn(); } catch (e) { return { ok: false, fatal: true, reason: String(e?.message || e) }; }
      }),
      restrictTurnSkipReason: helperOr(hostMod.restrictTurnSkipReason, () => ''),
      disposeRestrictTurnTools: helperOr(hostMod.disposeRestrictTurnTools, (c) => { try { c?.off?.(); } catch {} }),
    restrictAbortCategory,
      withSpeaker: async (agent, info, fn) => fn(),
      withVolatileContext: (a, c, t) => t,
      turns: { run: async () => { counts.run += 1; return '到点提醒啦'; } },
      recordSessionTurn: async () => {},
      usageModelNameOf: () => '',
      personaByChat: new Map(),
      sessions: new Map(),
      sendOut: async () => { counts.sendOut += 1; return { ok: true }; },
      modelAvailability: { modelFailure: (p, e) => e },
      cfg: { speakUp: { reminderRetry: true } },
      ModelUnavailable: class ModelUnavailable extends Error {},
      log: { warn() {}, info() {}, debug() {} },
    };
    const make = new Function('sandbox', `with (sandbox) { ${slice}\n return { fireReminder, tickReminders }; }`);
    const { tickReminders } = make(sandbox);
    return { dir, clock, inner, counts, tickReminders, sandbox };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

test('18 小闹钟（非主人目标）：fatal:true 失败不调 markSending / turns.run，不改 deliveryStatus，进入既有 5 分钟重试', async () => {
  const h = await runReminderTicks({ restrictSeq: [{ ok: false, fatal: true, reason: '闹钟清单读不到' }], targetChatId: 'guest-openid' });
  try {
    const ticked = await h.tickReminders();
    assert.equal(ticked, true, '到点取件并尝试触发');
    assert.equal(h.counts.markSending, 0, '限制失败绝不落 markSending');
    assert.equal(h.counts.run, 0, '限制失败绝不 turns.run');
    assert.equal(h.counts.markUnknown, 0, '未开轮不算结果不明，不写 unknown');
    assert.equal(h.counts.fail, 1, '走既有 fail 5 分钟重试链，不走 15 分钟 markCool/退避');
    assert.equal(h.counts.off, 1, '跳过本轮保证 cut.off 释放一次');
    assert.equal(h.sandbox.reminderBusy, false, 'reminderBusy 已复位');
    const cur = h.inner.load().find((x) => x.id === 'rem-1');
    assert.ok(cur, '提醒条目还在（没被删）');
    assert.equal(cur.deliveryStatus, undefined, 'deliveryStatus 未被改动');
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test('19 小闹钟（非主人目标）：非 fatal 非 nothing 失败同样跳过 markSending / turns.run，保持可重试', async () => {
  const h = await runReminderTicks({ restrictSeq: [{ ok: false, nothing: false, fatal: false, reason: '非 fatal 收工具失败' }], targetChatId: 'guest-openid' });
  try {
    await h.tickReminders();
    assert.equal(h.counts.markSending, 0);
    assert.equal(h.counts.run, 0);
    assert.equal(h.counts.off, 1);
    const cur = h.inner.load().find((x) => x.id === 'rem-1');
    assert.ok(cur);
    assert.equal(cur.deliveryStatus, undefined);
    assert.equal(cur.nextAt, h.clock.now + REMINDER_RETRY_MS, '下一次可重试时间 = 当前 + 5 分钟（可重试窗口内）');
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test('20 小闹钟（非主人目标）：第一次限制失败后到下一重试点再次 tick 仍能取件并成功 markSending + 投递', async () => {
  const h = await runReminderTicks({
    restrictSeq: [
      { ok: false, fatal: true, reason: '首次故障' },
      { ok: true },
    ],
    targetChatId: 'guest-openid',
  });
  try {
    await h.tickReminders();
    assert.equal(h.counts.markSending, 0);
    assert.equal(h.counts.run, 0);
    // 未到 5 分钟重试点前不会重复触发；过点后 tick 可见且成功发送
    await h.tickReminders();
    assert.equal(h.counts.run, 0, '重试间隔未到不提前重跑');
    h.clock.now += REMINDER_RETRY_MS + 1000;
    await h.tickReminders();
    assert.equal(h.counts.markSending, 1, '重试点恢复后正常 markSending');
    assert.equal(h.counts.run, 1, '重试点恢复后正常 turns.run');
    assert.equal(h.counts.sendOut, 1, '成功回复正常投递');
    assert.equal(h.counts.markConfirmed, 1);
    assert.equal(h.inner.load().length, 0, '一次性提醒成功完成后 advance 清掉');
    assert.equal(h.counts.off, 2, '两次尝试各释放一次 off');
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test('21 小闹钟：正常成功路径 markSending → turns.run → markConfirmed → advance 一次且 off 一次', async () => {
  const h = await runReminderTicks({ restrictSeq: [{ ok: true }] });
  try {
    await h.tickReminders();
    assert.equal(h.counts.markSending, 1);
    assert.equal(h.counts.run, 1);
    assert.equal(h.counts.sendOut, 1);
    assert.equal(h.counts.markConfirmed, 1);
    assert.equal(h.counts.advance, 1);
    assert.equal(h.counts.fail, 0);
    assert.equal(h.counts.off, 1);
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test('22 小闹钟：markSending 写盘失败（ok:false）时不开轮、不置 armed，走既有重试链', async () => {
  const h = await runReminderTicks({ restrictSeq: [{ ok: true }], markFail: true });
  try {
    const ticked = await h.tickReminders();
    assert.equal(ticked, true);
    assert.equal(h.counts.markSending, 1, '尝试落盘在途状态');
    assert.equal(h.counts.run, 0, 'markSending 失败绝不 turns.run 开轮');
    assert.equal(h.counts.sendOut, 0, '没有开轮也不会投递');
    assert.equal(h.counts.markUnknown, 0, '未开轮不算结果不明');
    assert.equal(h.counts.fail, 1, '按未开轮失败走 5 分钟重试链');
    assert.equal(h.counts.off, 1, 'cut.off 仍释放');
    const cur = h.inner.load().find((x) => x.id === 'rem-1');
    assert.ok(cur, '提醒条目仍在');
    assert.equal(cur.deliveryStatus, undefined, 'sending 未落盘');
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

/* ================= 5. planByCapabilities / restrictTurnTools 契约 ================= */

function loadRealRestrictFns({ capEnabled = true } = {}) {
  const src = readSrc('src/host.js');
  const capFn = sliceBetween(src, 'function planByCapabilities(', 'function restrictTurnTools(', 'planByCapabilities');
  const restrictFn = sliceBetween(src, 'function restrictTurnTools(', 'async function tightenForSteer', 'restrictTurnTools');
  const sandbox = {
    capStore: {
      enabled: () => capEnabled,
      get: () => ({ forceDeny: [] }),
      observe: () => {},
    },
    bindToolScope, listToolNames, planPersonaTools, planGuestTools, planNoToolsDeny,
    planDenyAllTools, planDenyTools, guestKeepTools, memberLookAllowed, protectOutputTools, matchPattern, resolvePolicy,
    planForcedMainDeny: (pool) => (Array.isArray(pool) ? pool : []).filter((n) => ['bash', 'pwsh', 'mcp__x'].includes(n)),
    RAW_SUBAGENT_DENY: ['subagent', 'subagent_fork'],
    BG_TOOLS: ['bg_list', 'bg_cancel'],
    SUBSCRIPTION_TOOLS,
    TASK_TOOL_NAME: 'roost_task',
    forcedDenyTools: () => [],
    loaderPreknown: () => [],
    qqToolRegistry: { setDenied() {}, wrapRestore: (agent, off) => off },
    extRejections: null,
    cfg: { permissions: {}, background: {} },
    log: { warn() {}, info() {}, debug() {} },
  };
  const make = new Function('sandbox', `with (sandbox) { ${capFn}\n${restrictFn}\n return { planByCapabilities, restrictTurnTools }; }`);
  return make(sandbox);
}

function fakeAgentForTools({ schemasImpl = null, getAllImpl = null, restrictImpl = null } = {}) {
  const tools = {};
  if (schemasImpl) tools.schemas = schemasImpl;
  if (getAllImpl) tools.getAll = getAllImpl;
  tools.restrict = restrictImpl || (() => () => {});
  return { ctx: { tools } };
}

const GOOD_SCHEMAS = () => [{ name: 'bash' }, { name: 'pwsh' }, { name: 'qq_send' }, { name: 'roost_task' }];

test('22 planByCapabilities forceMain：schemas 抛错 / 空清单 / 无读取 API 均返回 {ok:false, fatal:true}（不回退 null）', () => {
  const { planByCapabilities } = loadRealRestrictFns({ capEnabled: true });
  const badAgents = [
    fakeAgentForTools({ schemasImpl: () => { throw new Error('schemas 炸了'); } }),
    fakeAgentForTools({ schemasImpl: () => [] }),
    fakeAgentForTools({ schemasImpl: null }), // 只有 restrict，无 schemas/getAll
  ];
  for (const agent of badAgents) {
    const r = planByCapabilities(agent, { bucket: 'owner', chatId: 'c', forceMain: true });
    assert.ok(r && typeof r === 'object', 'forceMain 清单失败不得返回 null 退回旧路');
    assert.equal(r.ok, false);
    assert.equal(r.fatal, true, `forceMain 清单读不到必须 fatal:true：${JSON.stringify(r)}`);
  }
  // 新内核只有 getAll 且抛错
  const getAllAgent = fakeAgentForTools({ getAllImpl: () => { throw new Error('getAll 炸了'); } });
  const gr = planByCapabilities(getAllAgent, { bucket: 'owner', chatId: 'c', forceMain: true });
  assert.equal(gr?.ok, false);
  assert.equal(gr?.fatal, true);
});

test('23 planByCapabilities：restrict 抛错带 fatal:true；非 forceMain 清单失败同样致命失败（不再 null 回退）', () => {
  const { planByCapabilities } = loadRealRestrictFns({ capEnabled: true });
  const restrictBoom = fakeAgentForTools({
    schemasImpl: GOOD_SCHEMAS,
    restrictImpl: () => { throw new Error('restrict 拒绝整批'); },
  });
  const r = planByCapabilities(restrictBoom, { bucket: 'owner', chatId: 'c', forceMain: true });
  assert.equal(r?.ok, false);
  assert.equal(r?.fatal, true, 't.restrict 未落地 = 无法完成限制 → fatal:true');

  for (const agent of [
    fakeAgentForTools({ schemasImpl: () => { throw new Error('读不到'); } }),
    fakeAgentForTools({ schemasImpl: () => [] }),
    fakeAgentForTools({}),
    fakeAgentForTools({ getAllImpl: () => { throw new Error('getAll 读不到'); } }),
  ]) {
    const nf = planByCapabilities(agent, { bucket: 'owner', chatId: 'c', forceMain: false });
    assert.ok(nf && typeof nf === 'object', '非 forceMain 清单失败也不得返回 null 回退旧路（旧路会读同一个失败接口）');
    assert.equal(nf.ok, false);
    assert.equal(nf.fatal, true, `非 forceMain 清单失败必须 fatal:true：${JSON.stringify(nf)}`);
    assert.equal(nf.code, TOOL_LIST_UNREADABLE, '统一可区分错误码');
    assert.equal(nf.nothing, undefined, '读失败不得标成 nothing');
  }
});

test('24 restrictTurnTools 契约：forceMain 经能力策略读清单失败/异常为 fatal:true；旧路 forceMain 与无 restrict 服务也 fatal:true', () => {
  const { restrictTurnTools } = loadRealRestrictFns({ capEnabled: true });
  const capReadFail = fakeAgentForTools({ schemasImpl: () => { throw new Error('能力路 schemas 异常'); } });
  const r1 = restrictTurnTools(capReadFail, { mode: 'all', bucket: 'owner', chatId: 'c', forceMain: true });
  assert.equal(r1.ok, false);
  assert.equal(r1.fatal, true, 'capPlan 读清单异常不能让旧路 mainDeny 之外静默漏过');

  const { restrictTurnTools: legacyRestrict } = loadRealRestrictFns({ capEnabled: false });
  const legacyReadFail = fakeAgentForTools({ schemasImpl: () => [] });
  const r2 = legacyRestrict(legacyReadFail, { mode: 'all', bucket: 'owner', chatId: 'c', forceMain: true });
  assert.equal(r2.ok, false);
  assert.equal(r2.fatal, true, '旧路 mainDeny 读清单失败 fatal:true 保持');

  const r3 = legacyRestrict({ ctx: {} }, { mode: 'all', bucket: 'owner', chatId: 'c' });
  assert.equal(r3.ok, false);
  assert.equal(r3.fatal, true, 'agent 无 restrict 能力属于无法完成限制，带 fatal:true');

  // 正常路径 deny 与恢复仍真实生效
  let applied = null;
  let restored = 0;
  const okAgent = fakeAgentForTools({
    schemasImpl: GOOD_SCHEMAS,
    restrictImpl: ({ deny }) => { applied = deny; return () => { restored += 1; }; },
  });
  const okR = restrictTurnTools(okAgent, { mode: 'all', bucket: 'owner', chatId: 'c', forceMain: true, keepReadOnly: false });
  assert.equal(okR.ok, true);
  assert.ok(Array.isArray(applied) && applied.includes('bash') && !applied.includes('roost_task'));
  okR.off();
  assert.equal(restored, 1);
});

/* ================= 6. 未改动边界与既有 fail-closed 回归 ================= */

test('25 边界保持：systemTurn / review 轮 fail-closed 未破坏，steer tighten 与撤回收紧调用形态原样', () => {
  const src = readSrc('ts-src/host.ts');
  const js = readSrc('src/host.js');
  for (const s of [src, js]) {
    assert.match(s, /if\s*\(\s*!cut\?\.ok\s*\)\s*throw new Error\(`系统轮工具收口没落地：/, 'systemTurn fail-closed 保持');
    assert.match(s, /if\s*\(\s*!cut\?\.ok\s*\)\s*return \{ ok: false, reason: 'error', message: 'review 轮工具限制未落地' \}/, 'review 轮 fail-closed 保持');
    assert.match(s, /restrictTurnTools\(agent, \{ mode: 'chat', bucket: steererBucket, chatId \}\)/, 'steer tighten 调用形状不变');
    assert.match(s, /restrictTurnTools\(agent, \{ mode: 'chat', bucket: 'member', chatId \}\)/, '撤回收紧调用形状不变');
  }
});

/* ================= 7. 022：清单读取失败 fail-closed 补漏 ================= */

test('26 计划函数区分「清单读取失败」(fatal+code) 与「合法无工具」(nothing/普通空集)', () => {
  const badTools = [
    { schemas: () => { throw new Error('清单炸了'); } },
    { schemas: () => [] },
    { getAll: () => { throw new Error('getAll 炸了'); } },
    { restrict() {} },
  ];
  for (const t of badTools) {
    for (const [label, r] of [
      ['planDenyTools', planDenyTools(t, ['qq_send'])],
      ['planGuestTools', planGuestTools(t)],
      ['planPersonaTools', planPersonaTools(t, [])],
      ['planNoToolsDeny', planNoToolsDeny(t)],
      ['planDenyAllTools', planDenyAllTools(t)],
    ]) {
      assert.equal(r.ok, false, `${label} 读失败必须 ok:false`);
      assert.equal(r.fatal, true, `${label} 读失败必须 fatal:true`);
      assert.equal(r.code, TOOL_LIST_UNREADABLE, `${label} 读失败必须带统一错误码`);
      assert.equal(r.nothing, undefined, `${label} 读失败不得标成 nothing`);
    }
  }

  // 合法「无工具可收」保持原语义：nothing:true 且不带 fatal/code
  const outputOnly = { schemas: () => [{ name: 'qq_send' }, { name: 'qq_close' }] };
  const persona = planPersonaTools(outputOnly, []);
  assert.equal(persona.ok, false);
  assert.equal(persona.nothing, true);
  assert.equal(persona.fatal, undefined);
  assert.equal(persona.code, undefined);
  const guest = planGuestTools({ schemas: () => [{ name: 'qq_send' }, { name: 'qq_close' }, { name: 'memory_search' }] });
  assert.equal(guest.ok, false);
  assert.equal(guest.nothing, true);
  assert.equal(guest.fatal, undefined);
  assert.equal(guest.code, undefined);
  // 合法「这些名字本来就没挂」：普通空集，不带 fatal/code/nothing
  const denyNone = planDenyTools({ schemas: () => [{ name: 'qq_send' }] }, ['bash']);
  assert.equal(denyNone.ok, false);
  assert.equal(denyNone.fatal, undefined);
  assert.equal(denyNone.code, undefined);
  assert.equal(denyNone.nothing, undefined);
  // 人格未声明 tools 仍不是读失败
  const noDecl = planPersonaTools(outputOnly, null);
  assert.equal(noDecl.ok, false);
  assert.equal(noDecl.fatal, undefined);
  assert.equal(noDecl.code, undefined);
});

test('27 restrictTurnSkipReason：fatal/读失败一律跳过（含 strict=false），nothing 不得绕过；合法 nothing 与软失败口径保留', () => {
  const skip = hostMod.restrictTurnSkipReason;
  for (const strict of [false, true]) {
    assert.notEqual(skip({ ok: false, fatal: true, reason: 'fatal 失败' }, { strict }), '');
    assert.notEqual(skip({ ok: false, fatal: true, nothing: true, reason: 'fatal+nothing' }, { strict }), '',
      'nothing:true 不得绕过致命失败');
    assert.notEqual(skip({ ok: false, code: TOOL_LIST_UNREADABLE, reason: '读不到清单' }, { strict }), '');
    assert.notEqual(skip({ ok: false, code: TOOL_LIST_UNREADABLE, nothing: true, reason: '读不到清单' }, { strict }), '',
      '读失败码优先于 nothing');
    assert.equal(skip({ ok: false, nothing: true, reason: 'nothing' }, { strict }), '', '合法无工具可收仍放行');
  }
  assert.equal(skip({ ok: false, nothing: false, fatal: false, reason: '软失败' }, { strict: false }), '',
    'strict=false 的真正非 fatal 软失败保留 006 续跑口径');
  assert.notEqual(skip({ ok: false, nothing: false, fatal: false, reason: '软失败' }, { strict: true }), '');
});

test('28 全部 6 个调用点 × 三种清单失败 × 能力策略开关两路：restrict 输出均为 fatal 且必须跳过模型', () => {
  const callsites = [
    ['3058 主动搭话 speakup', { mode: 'all', bucket: 'owner', chatId: 'c', personaTools: null, denyExtra: ['qq_send'] }, true],
    ['6981 凌晨巩固 consolidate', { mode: 'all', bucket: 'owner', chatId: '', personaTools: null, denyExtra: ['qq_send'] }, true],
    ['10992 觉醒 awake', { mode: 'all', bucket: 'owner', chatId: 'c', personaTools: null, denyExtra: ['qq_send'] }, true],
    ['16255 主轮强制委派', { mode: 'chat', bucket: 'owner', chatId: 'c', personaTools: null, forceMain: true }, true],
    ['16268 普通主轮（personaTools=null）', { mode: 'chat', bucket: 'member', chatId: 'c', personaTools: null }, false],
    ['16268 普通主轮（personaTools 数组）', { mode: 'chat', bucket: 'member', chatId: 'c', personaTools: ['qq_send'] }, false],
    ['29977 /selftest 自测轮', { mode: 'all', bucket: 'owner', chatId: 'c', personaTools: null, denyExtra: ['qq_send'] }, true],
  ];
  const failures = [
    ['schemas 抛错', () => fakeAgentForTools({ schemasImpl: () => { throw new Error('kernel boom'); } })],
    ['无读取 API', () => fakeAgentForTools({})],
    ['空清单', () => fakeAgentForTools({ schemasImpl: () => [] })],
  ];
  for (const capEnabled of [false, true]) {
    const { restrictTurnTools } = loadRealRestrictFns({ capEnabled });
    for (const [site, opts, strict] of callsites) {
      for (const [failLabel, makeAgent] of failures) {
        let restrictCalls = 0;
        const agent = makeAgent();
        agent.ctx.tools.restrict = () => { restrictCalls += 1; return () => {}; };
        const cut = restrictTurnTools(agent, opts);
        assert.equal(cut.ok, false, `${site} / ${failLabel} / cap=${capEnabled}`);
        assert.equal(cut.fatal, true, `${site} / ${failLabel} / cap=${capEnabled} 必须 fatal`);
        assert.equal(cut.nothing, undefined, `${site} / ${failLabel} 不得误判 nothing`);
        const why = restrictTurnSkipReason(cut, strict ? { strict: true } : {});
        assert.notEqual(why, '', `${site} / ${failLabel} / cap=${capEnabled} 必须跳过模型`);
        assert.equal(restrictCalls, 0, `${site} 读不到清单时不得调用 restrict`);
      }
    }
  }
});

test('29 合法「无工具可收」经真实旧路仍返回 nothing:true 并放行（不被当成读失败）', () => {
  const { restrictTurnTools } = loadRealRestrictFns({ capEnabled: false });
  // 清单只有 qq_send，默认 deny 目标（bg/sub/denyExtra）全都没挂 → 确实没有工具要收
  const ownerAgent = fakeAgentForTools({ schemasImpl: () => [{ name: 'qq_send' }] });
  const ownerCut = restrictTurnTools(ownerAgent, { mode: 'all', bucket: 'owner', chatId: 'c', personaTools: null, denyExtra: [] });
  assert.equal(ownerCut.ok, false);
  assert.equal(ownerCut.nothing, true, '全部读取成功且确实无 deny → nothing:true');
  assert.equal(ownerCut.fatal, undefined);
  assert.equal(restrictTurnSkipReason(ownerCut, { strict: true }), '');
  assert.equal(restrictTurnSkipReason(ownerCut, { strict: false }), '');

  // 群友 chat 档：清单全在白名单里 → planGuestTools nothing:true，extra 合法空集 → 放行
  const guestAgent = fakeAgentForTools({
    schemasImpl: () => [{ name: 'qq_send' }, { name: 'qq_close' }, { name: 'memory_search' }],
  });
  const guestCut = restrictTurnTools(guestAgent, { mode: 'chat', bucket: 'member', chatId: 'c', personaTools: null });
  assert.equal(guestCut.ok, false);
  assert.equal(guestCut.nothing, true);
  assert.equal(guestCut.fatal, undefined);
  assert.equal(restrictTurnSkipReason(guestCut, { strict: true }), '');

  // 人格 tools 允许覆盖全部清单 → planPersonaTools nothing:true → 放行
  const personaAgent = fakeAgentForTools({ schemasImpl: () => [{ name: 'qq_send' }, { name: 'qq_close' }] });
  const personaCut = restrictTurnTools(personaAgent, { mode: 'all', bucket: 'owner', chatId: 'c', personaTools: [] });
  assert.equal(personaCut.ok, false);
  assert.equal(personaCut.nothing, true);
  assert.equal(personaCut.fatal, undefined);
  assert.equal(restrictTurnSkipReason(personaCut, { strict: true }), '');
});

test('30 小闹钟（非主人目标）：真实 restrictTurnTools 清单读取失败（旧路/能力策略两路）得 fatal 非 nothing，跳过 markSending 与 turns.run', async () => {
  for (const capEnabled of [false, true]) {
    const { restrictTurnTools } = loadRealRestrictFns({ capEnabled });
    const agent = fakeAgentForTools({ schemasImpl: () => { throw new Error('kernel boom'); } });
    const cut = restrictTurnTools(agent, {
      mode: 'all', bucket: 'owner', chatId: 'c', personaTools: null, denyExtra: ['qq_send'],
    });
    assert.equal(cut.ok, false);
    assert.equal(cut.fatal, true, `cap=${capEnabled} 读失败必须 fatal`);
    assert.equal(cut.nothing, undefined, `cap=${capEnabled} 不得误判 nothing`);
    assert.equal(!cut.ok && !cut.nothing, true, 'fireReminder 的 !ok && !nothing 判据必须为真（跳过）');
    const h = await runReminderTicks({ restrictSeq: [cut], targetChatId: 'guest-openid' });
    try {
      await h.tickReminders();
      assert.equal(h.counts.markSending, 0, `cap=${capEnabled} 限制失败绝不落 markSending`);
      assert.equal(h.counts.run, 0, `cap=${capEnabled} 限制失败绝不 turns.run`);
      assert.equal(h.counts.off, 1);
      const cur = h.inner.load().find((x) => x.id === 'rem-1');
      assert.ok(cur);
      assert.equal(cur.deliveryStatus, undefined);
    } finally { rmSync(h.dir, { recursive: true, force: true }); }
  }
});
