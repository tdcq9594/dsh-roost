/**
 * B3a：新消息补充/纠正/撤回语义的宿主接线与契约守卫。
 *
 * 接线类读 `ts-src/host.ts` 源码切片（TS transpile 去注释）做下标断言；
 * 行为类 import 产物 `src/*.js`。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import ts from 'typescript';

import { DEFAULTS, normalizeChatInterrupt } from '../src/config.js';
import {
  FEATURES, FEATURE_GROUPS, FEATURE_HOME, readFeatures, featureHomeGaps, visibleFeatures,
} from '../src/features.js';
import {
  MARKER_LINES, MARKER_CONTRACT, markerCaps, pickMarkerContract,
} from '../src/marker-contract.js';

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
  const end = src.indexOf(b, at + a.length);
  assert.ok(end > at, `${label || ''}找不到结束锚点：${b}`);
  return src.slice(at, end);
}

const handleTurnSeg = () =>
  between(HOST, 'async function handleTurn(payload) {', 'function onInbound(payload) {', 'handleTurn：');
const onSteerSeg = () =>
  between(HOST, 'onSteer: async (chatId, batch) =>', 'onFlush: (_chatId, batch) =>', 'onSteer：');

function catchFinally(ht) {
  const finallyAt = ht.indexOf('\n            finally {');
  assert.ok(finallyAt > 0, 'handleTurn 里找不到外层 finally');
  const catchAt = ht.lastIndexOf('\n            catch (e) {', finallyAt);
  assert.ok(catchAt >= 0 && catchAt < finallyAt, 'handleTurn 里找不到外层 catch (e)');
  return { catchSeg: ht.slice(catchAt, finallyAt), finallySeg: ht.slice(finallyAt) };
}

function discardBlock(src) {
  const start = src.indexOf('if (turnControl.shouldDiscard(tcKey))');
  if (start < 0) return null;
  const end = src.indexOf("turnControl.setStage(tcKey, 'review')", start);
  return end > start ? src.slice(start, end) : null;
}

/* ---------------- T9 handleTurn 阶段顺序 ---------------- */

test('T9 handleTurn：begin 在 agentFor 前（带 restarted 链状态）；bind 在 turns.run 前；model/review 阶段顺序', () => {
  const ht = handleTurnSeg();
  const beginAt = ht.indexOf('turnControl.begin(');
  const agentAt = ht.indexOf('await agentFor(chat)');
  assert.ok(beginAt >= 0, '找不到 turnControl.begin(');
  assert.ok(agentAt > beginAt, 'begin 应在 agentFor 之前');
  const call = between(ht, 'turnControl.begin(', '});', 'begin 调用：');
  for (const k of ['chatId: chat.chatId', 'senderId:', 'bucket', 'kind: chat.kind', 'restarted: chainRestarted']) {
    assert.ok(call.includes(k), `begin 入参缺 ${k}`);
  }
  assert.ok(/const tcKey = String\(chat\.chatId\)/.test(ht));
  const bindAt = ht.indexOf('turnControl.bind(tcKey');
  assert.ok(agentAt < bindAt && bindAt < ht.indexOf('turns.run('));

  const modelAt = ht.indexOf("turnControl.setStage(tcKey, 'model')");
  const runAt = ht.indexOf('turns.run(');
  assert.ok(modelAt >= 0 && modelAt < runAt, 'model 阶段必须在 turns.run 之前');
  const reviewAt = ht.indexOf("turnControl.setStage(tcKey, 'review')");
  const sendStageAt = ht.indexOf("turnControl.setStage(tcKey, 'sending')", reviewAt);
  assert.ok(reviewAt >= 0 && sendStageAt > reviewAt, 'review 阶段必须在 sending 发送窗口之前');
});

test('T9b shouldDiscard 在 turns.run 返回后、applyMemoryMarkers 与主回复发送之前；丢弃分支直接 return', () => {
  const ht = handleTurnSeg();
  const rawRunAt = ht.indexOf('const rawReply = await turns.run(');
  const discardAt = ht.indexOf('turnControl.shouldDiscard(tcKey)');
  const memAt = ht.indexOf('applyMemoryMarkers(');
  const sendAt = ht.indexOf('postReply(payload, outText');
  assert.ok(sendAt > memAt, '主回复 postReply 应在 applyMemoryMarkers 之后');
  assert.ok(rawRunAt >= 0 && discardAt > rawRunAt && discardAt < memAt && discardAt < sendAt);
  const blk = discardBlock(ht);
  assert.ok(blk, '找不到 shouldDiscard 命中分支');
  assert.ok(/\breturn;/.test(blk));
  assert.ok(!blk.includes('postReply('));
  assert.ok(!blk.includes('applyMemoryMarkers('));
  assert.ok(!blk.includes('postReply(payload, outText'));
  assert.ok(blk.includes("setStage(tcKey, 'done')"));
  assert.ok(/parts\s*>\s*0/.test(blk) && blk.includes('journalAdd('));
  const fake = ht.replace('if (turnControl.shouldDiscard(tcKey))', 'if (false)');
  assert.equal(discardBlock(fake), null);
});

test('T10 catch 静默分支与 finally 清理顺序（finish 在 release 之前）', () => {
  const ht = handleTurnSeg();
  const { catchSeg, finallySeg } = catchFinally(ht);
  const guardAt = catchSeg.indexOf('if (turnControl.shouldDiscard(tcKey)');
  const replyAt = catchSeg.indexOf('postReply(payload, friendly');
  assert.ok(guardAt >= 0 && replyAt > guardAt);
  const head = catchSeg.slice(guardAt, replyAt);
  assert.ok(head.includes("e?.kind === 'interrupted'") && head.includes("e?.kind === 'aborted'"));
  const retAt = catchSeg.indexOf('return;', guardAt);
  const silent = catchSeg.slice(guardAt, retAt);
  assert.ok(!silent.includes('log.warn(') && !silent.includes('postReply('));
  assert.ok(silent.includes('recordSentSegments()'));
  const finishAt = finallySeg.indexOf('turnControl.finish(tcKey)');
  const releaseAt = finallySeg.indexOf('roostMerger.release(chat.chatId)');
  assert.ok(finishAt >= 0 && releaseAt > finishAt);
  assert.ok(finallySeg.includes('correctionChains.delete(tcKey)'), '轮末清理纠正链');
});

/* ---------------- T11 onSteer 新分类接线 ---------------- */

test('T11 onSteer：classifyIncoming 先于 steer；取消/纠正分支存在且不读标签', () => {
  const seg = onSteerSeg();
  assert.ok(seg.includes('classifyIncoming({'), 'onSteer 必须走新 classifyIncoming');
  assert.ok(seg.includes('activeDelegationTasksFor('), '取消优先需查活跃任务');
  const clsAt = seg.indexOf('classifyIncoming({');
  const steerAt = seg.indexOf('turns.steer(');
  assert.ok(clsAt >= 0 && steerAt > clsAt, '分类必须在 steer 之前');
  assert.ok(seg.includes("if (inc.kind === 'cancel')"), '任务取消分支');
  assert.ok(seg.includes("if (inc.kind === 'correction')"), '纠正分支');
  assert.ok(seg.includes('turnControl.markRestarted(keyId)'), '纠正置 restarted');
  assert.ok(seg.includes('correctionChains.set(keyId'), '跨轮链状态');
  assert.ok(seg.includes('roostMerger.holdForRetype(keyId)'), '纠正后 2s 重打窗口');
  assert.ok(seg.includes('turnControl.tryInterrupt(keyId'), '纠正取代旧轮');
  const hitAt = seg.indexOf("if (inc.kind === 'correction')");
  const abortAt = seg.indexOf('.abort()', hitAt);
  const hardAt = seg.indexOf('turnControl.hardEnabled()', hitAt);
  assert.ok(hardAt > hitAt && abortAt > hardAt, 'hard=true 才 abort');
  assert.match(seg, /if \(activeNow\?\.superseded\)\s*return false;/, '不往已取代旧轮 steer');
  assert.ok(!seg.includes('parseInterruptibleTag'), '不得再解析标签');
  assert.ok(!seg.includes('markInterruptible'), '不得再标锁轮');
  assert.ok(!seg.includes('turnControl.tryInterrupt(String(chatId)'), '旧标签打断调用已移除');
  const fake = seg.replace('classifyIncoming({', 'noopClassify({');
  assert.equal(fake.includes('classifyIncoming({'), false, '反向对照');
});

/* ---------------- T12 turns.run 契约 / onAssistantMessage 只作步数 ---------------- */

test('T12 主 turns.run 带 signal 与 onAssistantMessage；hook 只 noteStep（无标签解析）', () => {
  const calls = [...HOST.matchAll(/turns\.run\s*\(/g)].map((m) => m.index);
  assert.ok(calls.length >= 10, `turns.run( 调用点 ${calls.length} 处，少于基线 10 处`);
  const ht = handleTurnSeg();
  const mainStart = ht.indexOf('const rawReply = await turns.run(agent, text, {');
  const mainEnd = ht.indexOf('if (turnControl.shouldDiscard(tcKey))', mainStart);
  assert.ok(mainStart >= 0 && mainEnd > mainStart, '找不到主对话轮 turns.run 段');
  const mainCall = ht.slice(mainStart, mainEnd);
  assert.match(mainCall, /signal:\s*turnAbort\.signal/);
  assert.ok(mainCall.includes('onAssistantMessage'));
  const hook = mainCall.slice(mainCall.indexOf('onAssistantMessage:'), mainCall.indexOf('\n                    },', mainCall.indexOf('onAssistantMessage:')));
  assert.ok(hook.includes('turnControl.noteStep(tcKey'), 'hook 只记步数/usedTool');
  assert.ok(hook.includes('info?.toolCall === true'), 'usedTool 来自 toolCall');
  assert.ok(!hook.includes('parseInterruptibleTag') && !hook.includes('markInterruptible'));
  const mainAbs = HOST.indexOf('const rawReply = await turns.run(agent, text, {');
  const mainCallAt = calls.find((at) => at > mainAbs && at < mainAbs + 120);
  assert.ok(mainCallAt !== undefined);
  for (const at of calls) {
    if (at === mainCallAt) continue;
    const win = HOST.slice(at, at + 500);
    assert.ok(!/signal\s*:\s*turnAbort\.signal/.test(win), '其余调用点不得带主轮 signal');
    assert.ok(!win.includes('onAssistantMessage'), '其余调用点不得带 onAssistantMessage');
  }
  assert.equal(/parseInterruptibleTag/.test(HOST), false, 'host 全文不得再有 parseInterruptibleTag');
  assert.equal(/markInterruptible/.test(HOST), false, 'host 全文不得再有 markInterruptible');
});

test('T12b turnAborts 建在 turnControl 后；begin 后 set、finally 按引用 delete；review 轮 retryEmptyThinking:false', () => {
  const ctlAt = HOST.indexOf('const turnControl = createTurnControl({');
  const mapAt = HOST.indexOf('const turnAborts = new Map');
  assert.ok(ctlAt >= 0 && mapAt > ctlAt);
  const ht = handleTurnSeg();
  const beginAt = ht.indexOf('turnControl.begin(');
  const newAt = ht.indexOf('const turnAbort = new AbortController()');
  const setAt = ht.indexOf('turnAborts.set(tcKey, turnAbort)');
  assert.ok(beginAt >= 0 && newAt > beginAt && setAt > newAt);
  const finallyAt = ht.indexOf('\n            finally {');
  const finallySeg = ht.slice(finallyAt);
  const delAt = finallySeg.indexOf('turnAborts.delete(tcKey)');
  assert.ok(delAt > 0 && finallySeg.includes('turnAborts.get(tcKey) === turnAbort'));
  assert.ok(HOST.includes('retryEmptyThinking: false'), 'review/recall 等轮必须传 retryEmptyThinking:false');
});

/* ---------------- T13 config / features ---------------- */

test('T13 config：chat.interrupt 默认 { enabled: true, hard: true }；normalize 口径不变', () => {
  assert.equal(DEFAULTS.chat?.interrupt?.enabled, true);
  assert.equal(DEFAULTS.chat?.interrupt?.hard, true);
  assert.deepEqual(normalizeChatInterrupt(undefined), { enabled: true, hard: true });
  assert.deepEqual(normalizeChatInterrupt({ enabled: false, hard: false }), { enabled: false, hard: false });
  assert.deepEqual(normalizeChatInterrupt({ enabled: 'false', hard: ' FALSE ' }), { enabled: false, hard: false });
  assert.deepEqual(normalizeChatInterrupt({ enabled: 0, hard: 'maybe' }), { enabled: true, hard: true });
});

test('T13b features.ts：chatInterrupt 仅文案改为「新消息补充与纠正」，default:true / 归 talk / queue 组不变', () => {
  const def = FEATURES.find((f) => f.id === 'chatInterrupt');
  assert.ok(def);
  assert.deepEqual(def.path, ['chat', 'interrupt', 'enabled']);
  assert.equal(def.default, true);
  assert.equal(def.label, '新消息补充与纠正');
  assert.match(def.desc, /补充/);
  assert.match(def.desc, /纠正/);
  assert.match(def.offHint, /补充合并和纠正重想/);
  assert.equal(FEATURE_HOME.chatInterrupt, 'talk');
  const queue = FEATURE_GROUPS.find((g) => g.id === 'queue');
  assert.ok(queue && queue.ids.includes('chatInterrupt'));
  assert.ok(visibleFeatures().some((f) => f.id === 'chatInterrupt'));
  assert.deepEqual(featureHomeGaps().missing, []);
  assert.deepEqual(featureHomeGaps().unknown, []);
  assert.equal(readFeatures({}, {}).chatInterrupt, true);
  assert.equal(readFeatures({ chat: { interrupt: { enabled: false } } }, {}).chatInterrupt, false);
  assert.equal(readFeatures({ chat: { interrupt: { enabled: 'false' } } }, {}).chatInterrupt, false);
});

/* ---------------- T14 marker-contract：interrupt 行退役 ---------------- */

test('T14 marker-contract：MARKER_LINES 无 interrupt 行、MARKER_CONTRACT 不含 interruptible、markerCaps 无 interrupt', () => {
  assert.equal(MARKER_LINES.some((l) => l.cap === 'interrupt'), false, 'interrupt 行必须删除');
  assert.equal(/<interruptible/.test(MARKER_CONTRACT), false, '契约不得再教 <interruptible>');
  assert.equal(MARKER_CONTRACT.includes('cap: interrupt'), false);
  const ALL_TOOLS = new Set(['qq_send', 'qq_send_file', 'qq_retract', 'memory_search']);
  const caps = markerCaps({ kind: 'c2c', tools: ALL_TOOLS, canWriteFacts: true, connected: true });
  assert.equal(caps.has('interrupt'), false);
  assert.equal(pickMarkerContract(null).text.includes('<interruptible'), false);
  assert.equal(pickMarkerContract(null, { caps }).text.includes('<interruptible'), false);
  const src = readSrc('ts-src/marker-contract.ts');
  assert.equal(/interruptOn/.test(src), false, 'MarkerCapInput 不得再有 interruptOn');
  const host = codeOf('ts-src/host.ts');
  assert.equal(/interruptOn\s*:/.test(host), false, 'host markerCaps 不得再传 interruptOn');
});

/* ---------------- T15 host 接线：merger 常量 / turnControl 热读 / recall ---------------- */

test('T15 host：turnControl 在 roostMerger 前；enabled/hard 热读 isOff；merger 补窗口常量与 supplementMode', () => {
  const ctlAt = HOST.indexOf('const turnControl = createTurnControl({');
  const mergerAt = HOST.indexOf('const roostMerger = createMerger({');
  assert.ok(ctlAt >= 0 && mergerAt > ctlAt);
  const ctl = between(HOST, 'const turnControl = createTurnControl({', '});', 'turnControl 选项：');
  assert.match(ctl, /enabled:\s*\(\)\s*=>\s*!isOff\(cfg\.chat\?\.interrupt\?\.enabled\)/);
  assert.match(ctl, /hard:\s*\(\)\s*=>\s*!isOff\(cfg\.chat\?\.interrupt\?\.hard\)/);
  const merger = between(HOST, 'const roostMerger = createMerger({', 'onSteer:', 'roostMerger 选项：');
  assert.match(merger, /maxSec:\s*\(\)\s*=>\s*Number\(cfg\.roostHost\?\.decide\?\.merge\?\.maxSec\)\s*\|\|\s*10/);
  assert.match(merger, /adaptive:\s*\(\)\s*=>\s*cfg\.roostHost\?\.decide\?\.merge\?\.adaptive\s*!==\s*false/);
  assert.ok(merger.includes('supplementWaitMs: 1500'));
  assert.ok(merger.includes('supplementMaxMs: 10_000'));
  assert.ok(merger.includes('retypeMs: RETYPE_MS'));
  assert.match(merger, /supplementMode:\s*\(\)\s*=>\s*!isOff\(cfg\.chat\?\.interrupt\?\.enabled\)/);
  const src = readSrc('ts-src/roost-merge.ts');
  assert.ok(src.includes('export const SUPPLEMENT_WAIT_MS = 1500'));
  assert.ok(src.includes('export const SUPPLEMENT_MAX_MS = 10000'));
  assert.ok(src.includes('export const RETYPE_MS = 2000'));
});

test('T15b host：deliverNoticeFromRoost 识别撤回 notice → handleRecallNotice；prompt 不含原文', () => {
  const notice = between(HOST, 'function deliverNoticeFromRoost(data) {', 'let modelPickCache', 'deliverNoticeFromRoost：');
  assert.ok(notice.includes('normalizeRecallNotice(data)'), '识别撤回类 notice');
  assert.ok(notice.includes('handleRecallNotice(recall)'));
  const handler = between(HOST, 'function handleRecallNotice(notice) {', 'function deliverNoticeFromRoost(data) {', 'handleRecallNotice：');
  assert.ok(handler.includes('recalledStore.add(chatId, mid)'));
  assert.ok(handler.includes('dropRecalledMessage(chatId, mid, matches)'), 'pending 移除该消息及附件');
  const dropper = between(HOST, 'function dropRecalledMessage(', 'function handleRecallNotice(', 'dropRecalledMessage：');
  assert.ok(dropper.includes('roostMerger.removePending(chatId, matches)'), '合并批按该消息移除');
  assert.ok(dropper.includes('roostDecider.forgetMessage(chatId, mid)'), '判定器按消息 ID 清理待回复状态');
  assert.ok(handler.includes('turnControl.markRevoked(chatId, mid'), 'active 轮标记 revoked');
  assert.ok(handler.includes('buildRecallSteerPrompt(mid)'), '同轮 steer 系统提示（不含原文）');
  assert.ok(handler.includes("kind: 'roost-recall'"));
  assert.ok(handler.includes('toolsBlocked'), '无剩余有效消息时 toolsBlocked');
  assert.ok(handler.includes('holdForRetype(chatId)'), '2s 重打窗口');
  const promptSrc = readSrc('ts-src/recalled-store.ts');
  const fn = promptSrc.slice(promptSrc.indexOf('export function buildRecallSteerPrompt'));
  assert.ok(!fn.includes('text') || !/被撤回[^`]*\$\{[^}]*text/.test(fn), '撤回提示不得带被撤回原文');
  assert.ok(fn.includes('不再执行或引用') && fn.includes('可以保持沉默'));
});

test('T15c host：已发短窗上下文注入在 memoryDynamic 之后；sendOut/扩展代发记入', () => {
  const ht = handleTurnSeg();
  const dynAt = ht.indexOf('const dyn = memoryDynamic(');
  const sentAt = ht.indexOf('sentContextBlock(chat.chatId');
  assert.ok(dynAt >= 0 && sentAt > dynAt, 'sentContextBlock 应在 memoryDynamic 之后注入');
  assert.ok(ht.includes('historyText: dynText'));
  const src = readSrc('ts-src/host.ts');
  assert.ok(src.includes('outActions.noteSent?.('), 'sendOut 统一记录');
  assert.ok(readSrc('ts-src/ext-api-hooks.ts').includes('run?.noteSent?.('), '扩展代发路径记录');
  const mergeSrc = readSrc('ts-src/roost-merge.ts');
  assert.ok(mergeSrc.includes('removePending(chatId, match)'));
  assert.ok(mergeSrc.includes('holdForRetype(chatId, ms'));
});

test('T15d host：recalled 过滤 recentSection / recentGapRows / chat_look / 引用批', () => {
  const src = readSrc('ts-src/host.ts');
  assert.ok(src.includes('recalledStore.hasAny(chatId, [x?.msgId, x?.eventId, x?.id])'), 'recentGapRows 过滤');
  assert.ok(src.includes('recalledStore.hasAny(chatId, [r?.id, ...(Array.isArray(r?.eventIds) ? r.eventIds : [])])'), 'journalRows 过滤');
  assert.ok(src.includes('recalledLedgerOf()'), 'chat_look 账本过滤');
  assert.ok(src.includes('recalledOf: (chatId: string, ids: any[]) => recalledStore.hasAny(chatId, ids)'));
  assert.ok(src.includes('整批消息已撤回，跳过处理'), 'deliverBatch 兜底过滤');
  assert.ok(src.includes('!recalledStore.hasAny(chat.chatId, [payload?.id'), '撤回消息不写 user 日记');
  const tools = readSrc('ts-src/tools.ts');
  assert.ok(tools.includes('recalledOf(want, [r?.id'), 'chat_look journal 源过滤');
  assert.ok(tools.includes('recalledOf(want, [x?.msgId'), 'chat_look ledger 源过滤');
});
