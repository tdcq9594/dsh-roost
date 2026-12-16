/**
 * U34 批 3：`turns.run` 接 signal / `agent.cancel` 真中止 / 标签 hook / 串轮守卫（T9–T15）。
 *
 * 行为类用例用 `createTurnRunner` + 假 `ctx`/假 `agent`（同 `turn-empty-thinking.test.js`
 * 的 `makeRunner`），手动 emit `session/event` 驱动一轮；宿主接线用 `ts-src/host.ts`
 * 源码切片（经 TypeScript `transpileModule` 去注释）做下标断言。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { createTurnRunner } from '../src/turn.js';

/** 搭一个最小宿主：只认 `session/event`，手动 emit 事件来驱动一轮 */
function makeRunner(opts = {}) {
  process.env.DSH_ROOST_DATA = mkdtempSync(join(tmpdir(), 'roost-turn-interrupt-'));
  let handler = null;
  const ctx = {
    on: (type, fn) => {
      if (type === 'session/event') handler = fn;
      return () => {};
    },
    sessions: {},
  };
  const runner = createTurnRunner({
    ctx,
    log: { info: () => {}, warn: () => {}, debug: () => {} },
    upstreamRetry: { enabled: false },
    ...opts,
  });
  const followups = [];
  const cancels = [];
  const agent = {
    session: { id: 'S1' },
    followup: async (message) => { followups.push(message); },
    cancel: (cause) => { cancels.push(cause); },
  };
  const emit = (event) => handler(agent.session, event);
  return { runner, agent, emit, followups, cancels };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = (p) => p.then((v) => ({ ok: true, value: v }), (e) => ({ ok: false, err: e }));

const textMsg = (text, turn = 1, extra = {}) => ({
  type: 'assistant/message',
  data: { turn, step: 1, message: { content: [{ type: 'text', text }] }, ...extra },
});
const turnEnd = (turn = 1, kind = 'completed') => ({
  type: 'turn/end',
  data: { turn, reason: { kind } },
});

/* ------------------------------------------------------------------ */
/* T9 abort 触发 agent.cancel                                           */
/* ------------------------------------------------------------------ */

test('T9 abort 触发 agent.cancel({kind:"user"}) 恰好一次（不传 keepInbox），turn/end aborted 收尾', async () => {
  const { runner, agent, emit, followups, cancels } = makeRunner();
  const ctrl = new AbortController();
  const p = runner.run(agent, '在吗', { signal: ctrl.signal });
  await tick();
  assert.equal(followups.length, 1, 'followup 投递一次');
  assert.equal(cancels.length, 0, 'abort 前不 cancel');

  ctrl.abort();
  assert.equal(cancels.length, 1, 'cancel 恰好 1 次');
  assert.deepEqual(cancels[0], { kind: 'user' }, 'cancel 入参 { kind: "user" }');
  assert.equal(Object.prototype.hasOwnProperty.call(cancels[0], 'keepInbox'), false, '不传 keepInbox（清空 inbox）');
  assert.equal(runner.waiting, 1, 'abort 不立即 finish，等 turn/end 收尾');

  emit(turnEnd(1, 'aborted'));
  const r = await settle(p);
  assert.equal(r.ok, false);
  assert.equal(r.err?.kind, 'aborted');
  assert.equal(runner.waiting, 0, 'finish 后 waiters 清空');
  assert.equal(cancels.length, 1);
});

test('T9b abort 后 DSH 落 turn/end{aborted} → reject kind aborted；再次 abort 不重复 cancel', async () => {
  const { runner, agent, emit, cancels } = makeRunner();
  const ctrl = new AbortController();
  const p = runner.run(agent, '在吗', { signal: ctrl.signal });
  await tick();
  emit(textMsg('想一下', 1));
  ctrl.abort();
  ctrl.abort();
  assert.equal(cancels.length, 1, '重复 abort 只 cancel 一次');
  /** 被打断的 assistant/message（interrupted:true）不触发文本更新 */
  emit({ type: 'assistant/message', data: { turn: 1, interrupted: true, message: { content: [{ type: 'text', text: '半截' }] } } });
  emit(turnEnd(1, 'aborted'));
  const r = await settle(p);
  assert.equal(r.ok, false);
  assert.equal(r.err?.kind, 'aborted');
  assert.equal(cancels.length, 1);
  assert.equal(runner.waiting, 0);
});

test('T9c 无 turn/end 时 8 秒兜底：abort 后 8000ms 强制 aborted 收尾（mock timers）', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { runner, agent, cancels } = makeRunner();
  const ctrl = new AbortController();
  const p = runner.run(agent, '在吗', { signal: ctrl.signal });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runner.waiting, 1);
  ctrl.abort();
  assert.equal(cancels.length, 1);
  assert.equal(runner.waiting, 1, 'abort 后不立即 finish');
  t.mock.timers.tick(7999);
  assert.equal(runner.waiting, 1, '8 秒内仍等 turn/end');
  t.mock.timers.tick(1);
  const r = await settle(p);
  assert.equal(r.ok, false);
  assert.equal(r.err?.kind, 'aborted');
  assert.equal(runner.waiting, 0, '兜底 finish 清空 waiter');
});

test('T9d 正常结束后再 abort 不再调用 cancel（finish 已解绑 abort 监听）', async () => {
  const { runner, agent, emit, cancels } = makeRunner();
  const ctrl = new AbortController();
  const p = runner.run(agent, '在吗', { signal: ctrl.signal });
  await tick();
  emit(textMsg('答', 1));
  emit(turnEnd(1, 'completed'));
  assert.equal(await p, '答');
  ctrl.abort();
  assert.equal(cancels.length, 0, 'finish 后监听已解绑，不再 cancel');
});

test('T9e agent.cancel 抛错被吞：仍由 turn/end{aborted} 正常收尾', async () => {
  const { runner, emit, followups } = makeRunner();
  const agent = {
    session: { id: 'S1' },
    followup: async (message) => { followups.push(message); },
    cancel: () => { throw new Error('cancel boom'); },
  };
  const ctrl = new AbortController();
  const p = runner.run(agent, '在吗', { signal: ctrl.signal });
  await tick();
  ctrl.abort();
  emit(turnEnd(1, 'aborted'));
  const r = await settle(p);
  assert.equal(r.ok, false);
  assert.equal(r.err?.kind, 'aborted');
  assert.equal(runner.waiting, 0);
});

/* ------------------------------------------------------------------ */
/* T10 不误重试 / T11 已 abort 即拒 / T12 无 cancel 降级                 */
/* ------------------------------------------------------------------ */

test('T10 aborted 不进入 upstream 重试：followup 只 1 次、cancel 1 次、reject aborted', async () => {
  const { runner, agent, emit, followups, cancels } = makeRunner({
    upstreamRetry: { enabled: true, attempts: 2, delayMs: 0 },
  });
  const ctrl = new AbortController();
  const p = runner.run(agent, '在吗', { signal: ctrl.signal });
  await tick();
  ctrl.abort();
  emit(turnEnd(1, 'aborted'));
  const r = await settle(p);
  assert.equal(r.ok, false);
  assert.equal(r.err?.kind, 'aborted');
  assert.equal(followups.length, 1, 'aborted 只 followup 一次（不重投）');
  assert.equal(cancels.length, 1);
});

test('T11 已 aborted 即拒：不创建 waiter、不调用 followup，立即 reject aborted', async () => {
  const { runner, agent, followups, cancels } = makeRunner();
  const ctrl = new AbortController();
  ctrl.abort();
  const r = await settle(runner.run(agent, '在吗', { signal: ctrl.signal }));
  assert.equal(r.ok, false);
  assert.equal(r.err?.kind, 'aborted');
  assert.match(r.err.message, /打断/);
  assert.equal(followups.length, 0, '不投递 followup');
  assert.equal(cancels.length, 0, '不调用 cancel');
  assert.equal(runner.waiting, 0, 'waiters.size === 0');
  assert.equal(runner.isWaiting('S1'), false);
});

test('T12 无 cancel 降级：abort 不抛，仍由 turn/end 收尾', async () => {
  const { runner, emit, followups } = makeRunner();
  const agent = {
    session: { id: 'S1' },
    followup: async (message) => { followups.push(message); },
  };
  const ctrl = new AbortController();
  const p = runner.run(agent, '在吗', { signal: ctrl.signal });
  await tick();
  assert.doesNotThrow(() => ctrl.abort());
  await tick();
  assert.equal(runner.waiting, 1, '无 cancel 不立即 finish');
  emit(turnEnd(1, 'aborted'));
  const r = await settle(p);
  assert.equal(r.ok, false);
  assert.equal(r.err?.kind, 'aborted');
  assert.equal(runner.waiting, 0);
});

/* ------------------------------------------------------------------ */
/* T13 旧 turn/end 串轮守卫                                             */
/* ------------------------------------------------------------------ */

test('T13 旧 turn/end 迟到不 finish 新 waiter；随后本轮 turn/end 正常 resolve', async () => {
  const { runner, agent, emit } = makeRunner();
  const p = runner.run(agent, '在吗');
  await tick();
  emit(textMsg('新轮回答', 2));
  emit(turnEnd(1, 'completed'));
  await tick();
  assert.equal(runner.waiting, 1, '旧轮 turn/end 不得 finish 新 waiter');
  emit(turnEnd(2, 'completed'));
  assert.equal(await p, '新轮回答');
  assert.equal(runner.waiting, 0);
});

test('T13b 新 waiter 尚未见 assistant/message（w.turn=-1）时 turn/end 仍被接受', async () => {
  const { runner, agent, emit } = makeRunner();
  const p = runner.run(agent, '在吗');
  await tick();
  emit(turnEnd(1, 'completed'));
  const r = await settle(p);
  assert.equal(r.ok, false);
  assert.equal(r.err?.kind, 'empty', '无正文 completed 走既有 empty 收尾');
  assert.equal(runner.waiting, 0);
});

/* ------------------------------------------------------------------ */
/* T14 标签 hook                                                        */
/* ------------------------------------------------------------------ */

test('T14 onAssistantMessage：thinking/text/toolCall 原样回调；interrupted 不调；纯工具调用也调', async () => {
  const { runner, agent, emit } = makeRunner();
  const infos = [];
  const p = runner.run(agent, '在吗', { onAssistantMessage: (info) => infos.push(info) });
  await tick();

  emit({
    type: 'assistant/message',
    data: {
      turn: 1, step: 2,
      message: {
        content: [
          { type: 'reasoning', text: '准备长任务 <interruptible value="false"/>' },
          { type: 'text', text: '我先查一下' },
          { type: 'tool-call', id: 't1' },
        ],
      },
    },
  });
  assert.equal(infos.length, 1);
  assert.equal(infos[0].turn, 1);
  assert.equal(infos[0].step, 2);
  assert.match(infos[0].thinking, /<interruptible value="false"\/>/);
  assert.equal(infos[0].text, '我先查一下');
  assert.equal(infos[0].toolCall, true);

  /** 被打断的消息（interrupted:true）不触发 hook */
  emit({
    type: 'assistant/message',
    data: { turn: 1, step: 3, interrupted: true, message: { content: [{ type: 'text', text: '被打断' }] } },
  });
  assert.equal(infos.length, 1, 'interrupted 消息不调 hook');

  /** 只有工具调用、没有正文、thinking 带标签也必须调 hook */
  emit({
    type: 'assistant/message',
    data: {
      turn: 1, step: 4,
      message: {
        content: [
          { type: 'reasoning', text: '<interruptible value="false"/>' },
          { type: 'tool-call', id: 't2' },
        ],
      },
    },
  });
  assert.equal(infos.length, 2, '无正文的工具调用消息也要调 hook');
  assert.equal(infos[1].text, '');
  assert.equal(infos[1].toolCall, true);
  assert.match(infos[1].thinking, /interruptible/);

  emit(turnEnd(1, 'completed'));
  assert.equal(await p, '我先查一下');
});

test('T14b onAssistantMessage 抛错被吞：不崩一轮、文本仍正常 resolve', async () => {
  const { runner, agent, emit } = makeRunner();
  const p = runner.run(agent, '在吗', {
    onAssistantMessage: () => { throw new Error('hook boom'); },
  });
  await tick();
  emit(textMsg('正常回答', 1));
  emit(turnEnd(1, 'completed'));
  assert.equal(await p, '正常回答');
  assert.equal(runner.waiting, 0);
});

/* ------------------------------------------------------------------ */
/* T15 host 接线（源码切片，去注释后下标断言）                           */
/* ------------------------------------------------------------------ */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const readSrc = (rel) => readFileSync(join(ROOT, rel), 'utf8');
function codeOf(rel) {
  return ts.transpileModule(readSrc(rel), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      removeComments: true,
    },
  }).outputText;
}
const HOST = codeOf('ts-src/host.ts');

function between(src, a, b, label) {
  const at = src.indexOf(a);
  assert.ok(at >= 0, `${label || ''}找不到起始锚点：${a}`);
  const end = src.indexOf(b, at);
  assert.ok(end > at, `${label || ''}找不到结束锚点：${b}`);
  return src.slice(at, end);
}
const handleTurnSeg = () =>
  between(HOST, 'async function handleTurn(payload) {', 'function onInbound(payload) {', 'handleTurn：');
const onSteerSeg = () =>
  between(HOST, 'onSteer: async (chatId, batch) =>', 'onFlush: (_chatId, batch) =>', 'onSteer：');

test('T15a host：import parseInterruptibleTag；主 turns.run 带 signal 与 onAssistantMessage（仅 false 收紧）', () => {
  assert.match(HOST, /import\s*\{\s*parseInterruptibleTag\s*\}\s*from\s*['"]\.\/interrupt-policy\.js['"]/, 'host 必须 import parseInterruptibleTag');
  const ht = handleTurnSeg();
  const mainCall = between(ht, 'const rawReply = await turns.run(agent, text, {', '});', '主对话轮 turns.run：');
  assert.match(mainCall, /signal:\s*turnAbort\.signal/, '主 turns.run 必须传 signal: turnAbort.signal');
  assert.ok(mainCall.includes('onAssistantMessage'), '主 turns.run 必须传 onAssistantMessage');
  const hook = between(mainCall, 'onAssistantMessage:', '},', 'onAssistantMessage hook：');
  assert.ok(hook.includes('parseInterruptibleTag('), 'hook 内要调 parseInterruptibleTag');
  assert.match(hook, /tag\s*===\s*false/, '只有解析为 false 才收紧');
  assert.ok(hook.includes('markInterruptible(tcKey, false)'), '命中 false 调 markInterruptible(tcKey, false)');
  assert.ok(!/tag\s*===\s*true/.test(hook), 'true 不能解锁');
});

test('T15b host：turnAborts 建在 turnControl 后；handleTurn 在 begin 后 set、finally 在 finish 附近按引用 delete', () => {
  const ctlAt = HOST.indexOf('const turnControl = createTurnControl({');
  const mapAt = HOST.indexOf('const turnAborts = new Map');
  assert.ok(ctlAt >= 0 && mapAt > ctlAt, 'turnAborts 应建在 turnControl 之后');
  assert.match(HOST, /const turnAborts = new Map\(\)/, 'turnAborts 是 Map');
  assert.ok(readSrc('ts-src/host.ts').includes('new Map<string, AbortController>()'), 'turnAborts 类型 Map<string, AbortController>');

  const ht = handleTurnSeg();
  const beginAt = ht.indexOf('turnControl.begin(');
  const abortNewAt = ht.indexOf('const turnAbort = new AbortController()');
  const setAt = ht.indexOf('turnAborts.set(tcKey, turnAbort)');
  const tryAt = ht.indexOf('\n            try {\n                modelProvider = String(modelStateOf');
  assert.ok(beginAt >= 0 && abortNewAt > beginAt, 'turnAbort 应在 begin 之后创建');
  assert.ok(setAt > abortNewAt && setAt < tryAt, 'turnAborts.set 应在 begin 后、try 前');

  const finallyAt = ht.indexOf('\n            finally {');
  assert.ok(finallyAt > 0, '找不到外层 finally');
  const finallySeg = ht.slice(finallyAt);
  const finishAt = finallySeg.indexOf('turnControl.finish(tcKey)');
  const delAt = finallySeg.indexOf('turnAborts.delete(tcKey)');
  const releaseAt = finallySeg.indexOf('roostMerger.release(chat.chatId)');
  assert.ok(finishAt >= 0 && delAt > finishAt, 'delete 应在 finish 附近');
  assert.ok(delAt < releaseAt, 'delete 应在 release 之前');
  assert.ok(finallySeg.includes('turnAborts.get(tcKey) === turnAbort'), '按引用比对后才删（不误删下一轮）');
});

test('T15c host：onSteer 命中分支在 return false 前按 hardEnabled() 调 turnAborts.abort()', () => {
  const seg = onSteerSeg();
  const hitAt = seg.indexOf('if (hit.interrupted)');
  assert.ok(hitAt >= 0, '找不到 hit.interrupted 分支');
  const retAt = seg.indexOf('return false;', hitAt);
  assert.ok(retAt > hitAt, '命中分支应 return false');
  const branch = seg.slice(hitAt, retAt);
  const hardAt = branch.indexOf('turnControl.hardEnabled()');
  const abortAt = branch.indexOf('.abort()');
  assert.ok(hardAt >= 0, '命中分支要判 hardEnabled()（hard:false 退软打断）');
  assert.ok(abortAt > hardAt, '命中分支要调 turnAborts.get(...).abort()');
  assert.ok(branch.includes('turnAborts.get(String(chatId))'), 'abort 的键与 tryInterrupt 同为 String(chatId)');
});

test('T15d host：catch 静默分支补记已发段（recordSentSegments），且与丢弃分支互斥不重复记账', () => {
  const ht = handleTurnSeg();
  /** 外层 catch 段 */
  const finallyAt = ht.indexOf('\n            finally {');
  const catchAt = ht.lastIndexOf('\n            catch (e) {', finallyAt);
  assert.ok(catchAt >= 0 && catchAt < finallyAt);
  const catchSeg = ht.slice(catchAt, finallyAt);
  const guardAt = catchSeg.indexOf('if (turnControl.shouldDiscard(tcKey)');
  const retAt = catchSeg.indexOf('return;', guardAt);
  assert.ok(guardAt >= 0 && retAt > guardAt);
  const silent = catchSeg.slice(guardAt, retAt);
  assert.ok(silent.includes('recordSentSegments()'), 'catch 静默分支要补记已发段');
  assert.ok(!silent.includes('log.warn('), '静默分支不打 warn');
  assert.ok(!silent.includes('postReply('), '静默分支不发任何回话');

  /** helper 定义在 try 之前（finally 之外的 catch 也能用） */
  const helperAt = ht.indexOf('const recordSentSegments = () => {');
  const outerTryAt = ht.indexOf('\n            try {\n                modelProvider = String(modelStateOf');
  assert.ok(helperAt > 0 && outerTryAt > 0 && helperAt < outerTryAt, 'recordSentSegments 定义在 try 之前');
  const helper = between(ht, 'const recordSentSegments = () => {', '\n            };', 'recordSentSegments：');
  assert.ok(/parts\s*>\s*0/.test(helper), '按 parts > 0 判断已发段');
  assert.ok(helper.includes('journalAdd('), '补记走 journalAdd');
  assert.ok(helper.includes('sentJournalRecorded'), '有只记一次的标志');

  /** 丢弃分支保留原有内联记账（T10 既有契约） */
  const discard = between(ht, 'if (turnControl.shouldDiscard(tcKey))', "turnControl.setStage(tcKey, 'review')", '丢弃分支：');
  assert.ok(discard.includes('journalAdd('), '丢弃分支仍内联 journalAdd');
  assert.ok(discard.includes('return;'), '丢弃分支 return，不会走到 catch');
});
