/**
 * U34 批 2：新消息打断的宿主接线 / 开关 / 契约守卫（T9–T15）。
 *
 * 接线类用例读 `ts-src/host.ts` 源码切片，先经 TypeScript `transpileModule`
 * 去掉注释（保留代码顺序与标识符）再做下标比较——避免 JSDoc 里的示例文字
 * 把「有没有调用」判成假阳性。行为类用例直接 import 产物 `src/*.js`。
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

/** 去注释（TS 编译器负责：字符串 / 模板 / 正则里的 `//` 不会被误当注释） */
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

/** 取两个锚点之间的源码；找不到锚点时抛出带锚点名的错误 */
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

/** 从 handleTurn 里切出外层 catch / finally 两段（TS 打印格式：`catch (e) {` / `finally {`） */
function catchFinally(ht) {
  const finallyAt = ht.indexOf('\n            finally {');
  assert.ok(finallyAt > 0, 'handleTurn 里找不到外层 finally');
  /** 外层 catch 与 try 同级（12 空格缩进），内层 try/catch 更深 */
  const catchAt = ht.lastIndexOf('\n            catch (e) {', finallyAt);
  assert.ok(catchAt >= 0 && catchAt < finallyAt, 'handleTurn 里找不到外层 catch (e)');
  return {
    catchSeg: ht.slice(catchAt, finallyAt),
    finallySeg: ht.slice(finallyAt),
  };
}

/** 丢弃分支：`if (shouldDiscard) { ... }` 到 `setStage('review')` 之间；没有守卫返回 null */
function discardBlock(src) {
  const start = src.indexOf('if (turnControl.shouldDiscard(tcKey))');
  if (start < 0) return null;
  const end = src.indexOf("turnControl.setStage(tcKey, 'review')", start);
  return end > start ? src.slice(start, end) : null;
}

/** onSteer 的前置判定形状：tryInterrupt 在 turns.steer 之前，且命中分支 return false 也在其前 */
function steerPreempts(seg) {
  const tryAt = seg.indexOf('turnControl.tryInterrupt(');
  const steerAt = seg.indexOf('turns.steer(');
  if (tryAt < 0 || steerAt < 0 || tryAt >= steerAt) return false;
  const hitAt = seg.indexOf('if (hit.interrupted)', tryAt);
  if (hitAt < 0 || hitAt >= steerAt) return false;
  const retAt = seg.indexOf('return false;', hitAt);
  return retAt > hitAt && retAt < steerAt;
}

/* ------------------------------------------------------------------ */
/* T9 handleTurn：登记 / 阶段迁移顺序                                   */
/* ------------------------------------------------------------------ */

test('T9 handleTurn：begin 在函数前部（agentFor 之前），带本轮 senderId/bucket/kind/chatId', () => {
  const ht = handleTurnSeg();
  const beginAt = ht.indexOf('turnControl.begin(');
  const agentAt = ht.indexOf('await agentFor(chat)');
  assert.ok(beginAt >= 0, 'handleTurn 里找不到 turnControl.begin(');
  assert.ok(agentAt > beginAt, 'begin 应在函数前部（agentFor 之前）');
  const call = between(ht, 'turnControl.begin(', '});', 'begin 调用：');
  for (const k of ['chatId: chat.chatId', 'senderId:', 'bucket', 'kind: chat.kind']) {
    assert.ok(call.includes(k), `begin 入参缺 ${k}`);
  }
  assert.ok(/const tcKey = String\(chat\.chatId\)/.test(ht), 'key 必须是 chat.chatId（与 onSteer 入参同一把键）');
  const bindAt = ht.indexOf('turnControl.bind(tcKey');
  assert.ok(agentAt < bindAt, 'bind 应在 agentFor 之后');
  assert.ok(bindAt < ht.indexOf('turns.run('), 'bind 应在 turns.run 之前');
});

test('T9b handleTurn：setStage(model) 在 turns.run 之前；review 在 reviewer.review 之前', () => {
  const ht = handleTurnSeg();
  const modelAt = ht.indexOf("turnControl.setStage(tcKey, 'model')");
  const runAt = ht.indexOf('turns.run(');
  assert.ok(modelAt >= 0, "找不到 setStage(tcKey, 'model')");
  assert.ok(runAt > 0, '找不到 turns.run(');
  assert.ok(modelAt < runAt, 'model 阶段必须在 turns.run 之前置位');

  const reviewAt = ht.indexOf("turnControl.setStage(tcKey, 'review')");
  const reviewCallAt = ht.indexOf('reviewer.review(');
  assert.ok(reviewAt >= 0, "找不到 setStage(tcKey, 'review')");
  assert.ok(reviewCallAt > 0, '找不到 reviewer.review(');
  assert.ok(reviewAt < reviewCallAt, 'review 阶段必须在 reviewer.review 之前置位');
});

test('T9c shouldDiscard 判断在 turns.run 返回后、applyMemoryMarkers 与 reviewer.review 之前', () => {
  const ht = handleTurnSeg();
  const rawRunAt = ht.indexOf('const rawReply = await turns.run(');
  assert.ok(rawRunAt >= 0, '找不到主对话轮的 rawReply = await turns.run(...)');
  /** turns.run 返回后紧接着的判断应在 applyMemoryMarkers 之前 */
  const memAt = ht.indexOf('applyMemoryMarkers(');
  const revAt = ht.indexOf('reviewer.review(');
  const discardAt = ht.indexOf('turnControl.shouldDiscard(tcKey)');
  assert.ok(discardAt >= 0, '找不到 shouldDiscard 判断');
  assert.ok(discardAt > rawRunAt, 'shouldDiscard 应在 turns.run 返回之后');
  assert.ok(memAt > 0 && discardAt < memAt, 'shouldDiscard 必须早于 applyMemoryMarkers(');
  assert.ok(revAt > 0 && discardAt < revAt, 'shouldDiscard 必须早于 reviewer.review(');
});

/* ------------------------------------------------------------------ */
/* T10 丢弃分支：直接 return，不 postReply / 不审核 / 不写整轮日记        */
/* ------------------------------------------------------------------ */

test('T10 丢弃分支内 return，且不含 postReply / applyMemoryMarkers / reviewer.review', () => {
  const ht = handleTurnSeg();
  const blk = discardBlock(ht);
  assert.ok(blk, '找不到 shouldDiscard 命中分支');
  assert.ok(blk.includes('shouldDiscard(tcKey)'), '分支条件必须是 shouldDiscard(tcKey)');
  assert.ok(/\breturn;/.test(blk), '命中后必须直接 return');
  assert.ok(!blk.includes('postReply('), '丢弃分支不得调用 postReply(');
  assert.ok(!blk.includes('applyMemoryMarkers('), '丢弃分支不得调用 applyMemoryMarkers(');
  assert.ok(!blk.includes('reviewer.review('), '丢弃分支不得调用 reviewer.review(');
  assert.ok(blk.includes("setStage(tcKey, 'done')"), '丢弃时把阶段置 done');
  /** 已发段只记账：有 journalAdd 但只在 parts > 0 条件下 */
  assert.ok(/parts\s*>\s*0/.test(blk), '已 qq_send 发过的段按 parts > 0 判断');
  assert.ok(blk.includes('journalAdd('), '已发段要补记 bot 日记');

  /** 对照：把假片段的 shouldDiscard 删掉，守卫识别判 false */
  const fake = ht.replace('if (turnControl.shouldDiscard(tcKey))', 'if (false)');
  assert.equal(discardBlock(fake), null, '反向对照：删掉 shouldDiscard 后不应再被认成丢弃分支');
});

/* ------------------------------------------------------------------ */
/* T11 catch 静默 / finally 清理顺序                                    */
/* ------------------------------------------------------------------ */

test('T11 catch 段：shouldDiscard/interrupted/aborted 判断早于 friendly 错误回话', () => {
  const { catchSeg } = catchFinally(handleTurnSeg());
  const guardAt = catchSeg.indexOf('if (turnControl.shouldDiscard(tcKey)');
  const replyAt = catchSeg.indexOf('postReply(payload, friendly');
  assert.ok(guardAt >= 0, 'catch 开头找不到 shouldDiscard 静默判断');
  assert.ok(replyAt > guardAt, '错误回话 postReply(payload, friendly...) 必须在静默判断之后');
  const head = catchSeg.slice(guardAt, replyAt);
  assert.ok(head.includes("e?.kind === 'interrupted'"), '静默条件要认 interrupted');
  assert.ok(head.includes("e?.kind === 'aborted'"), '静默条件要认 aborted');
  const retAt = catchSeg.indexOf('return;', guardAt);
  assert.ok(retAt > guardAt && retAt < replyAt, '静默分支应直接 return，且早于错误回话');
  const silentBranch = catchSeg.slice(guardAt, retAt);
  assert.ok(!silentBranch.includes('log.warn('), '静默分支内不应打 warn');
  assert.ok(!silentBranch.includes('postReply('), '静默分支内不应发任何回话');
});

test('T11b finally 段：turnControl.finish 在 roostMerger.release 之前', () => {
  const { finallySeg } = catchFinally(handleTurnSeg());
  const finishAt = finallySeg.indexOf('turnControl.finish(tcKey)');
  const releaseAt = finallySeg.indexOf('roostMerger.release(chat.chatId)');
  assert.ok(finishAt >= 0, 'finally 里找不到 turnControl.finish(tcKey)');
  assert.ok(releaseAt > finishAt, 'finish 必须在 release 之前（release 会立刻放行新消息开下一轮）');
});

/* ------------------------------------------------------------------ */
/* T12 onSteer：打断判定先于 steer                                      */
/* ------------------------------------------------------------------ */

test('T12 onSteer：tryInterrupt 在 turns.steer 之前，命中分支 return false 也在其前', () => {
  const seg = onSteerSeg();
  assert.ok(seg.includes('turnControl.tryInterrupt(String(chatId)'), 'tryInterrupt 的 key 应是 (chatId)');
  assert.ok(steerPreempts(seg), 'tryInterrupt / 命中 return false 必须都在 turns.steer 之前');
  assert.ok(seg.includes('if (hit.interrupted)'), '命中分支条件应为 hit.interrupted');
  /** 未命中时原 steer 逻辑保留 */
  assert.ok(seg.includes('turns.steer(agent, text'), '未命中必须继续走现有 turns.steer');

  /** 反向对照：假片段里删掉 tryInterrupt 判定，守卫判 false */
  const fake = seg.replace('turnControl.tryInterrupt(', 'noopInterrupt(');
  assert.equal(steerPreempts(fake), false, '反向对照：删掉 tryInterrupt 后不应判为已前置');
});

/* ------------------------------------------------------------------ */
/* T13 批 3 契约：只有主对话轮带 signal / onAssistantMessage             */
/* ------------------------------------------------------------------ */

test('T13 批 3 契约：主对话轮 turns.run 必带 signal 与 onAssistantMessage；其余调用点不传', () => {
  const calls = [...HOST.matchAll(/turns\.run\s*\(/g)].map((m) => m.index);
  assert.ok(calls.length >= 10, `turns.run( 调用点 ${calls.length} 处，少于基线 10 处（是不是误删了别的轮）`);
  /** 主对话轮调用必须带 signal: turnAbort.signal 与 onAssistantMessage */
  const ht = handleTurnSeg();
  const mainCall = between(ht, 'const rawReply = await turns.run(agent, text, {', '});', '主对话轮 turns.run：');
  assert.match(mainCall, /signal:\s*turnAbort\.signal/, '主 turns.run 必须传 signal: turnAbort.signal');
  assert.ok(mainCall.includes('onAssistantMessage'), '主 turns.run 必须传 onAssistantMessage');
  /** 其余调用点附近 500 字符内仍不得出现 signal: / onAssistantMessage */
  const mainAbs = HOST.indexOf('const rawReply = await turns.run(agent, text, {');
  assert.ok(mainAbs >= 0, '找不到主对话轮 turns.run 的绝对位置');
  const mainCallAt = calls.find((at) => at > mainAbs && at < mainAbs + 120);
  assert.ok(mainCallAt !== undefined, 'turns.run( 计数里应包含主对话轮');
  for (const at of calls) {
    if (at === mainCallAt) continue;
    const win = HOST.slice(at, at + 500);
    assert.ok(!/signal\s*:/.test(win), `其余 turns.run 调用点附近不得出现 signal:（@${at}）`);
    assert.ok(!win.includes('onAssistantMessage'), `其余 turns.run 调用点附近不得出现 onAssistantMessage（@${at}）`);
  }
  /** onSteer 命中分支：hard 开才 abort 当前轮（批 3） */
  const steer = onSteerSeg();
  const hitAt = steer.indexOf('if (hit.interrupted)');
  assert.ok(hitAt >= 0, '找不到 hit.interrupted 分支');
  const hitSeg = steer.slice(hitAt, steer.indexOf('return false;', hitAt));
  assert.ok(hitSeg.includes('hardEnabled()'), 'onSteer 命中分支要判 hardEnabled()');
  assert.ok(hitSeg.includes('.abort()'), 'onSteer 命中分支要 abort 当前轮');
  /** 反向对照：删掉主调用的 signal 后不应再匹配 */
  const fakeMain = mainCall.replace(/signal:\s*turnAbort\.signal/, '');
  assert.ok(!/signal:\s*turnAbort\.signal/.test(fakeMain), '反向对照：删掉 signal 后不应再匹配');
});

/* ------------------------------------------------------------------ */
/* T14 配置：chat.interrupt 默认开 / 归一化                              */
/* ------------------------------------------------------------------ */

test('T14 config.ts：chat.interrupt 默认 { enabled: true, hard: true }', () => {
  const cfgSrc = readSrc('ts-src/config.ts');
  assert.match(
    cfgSrc,
    /interrupt:\s*\{\s*enabled:\s*true,\s*hard:\s*true,?\s*\}/,
    'DEFAULTS.chat 里应有 interrupt: { enabled: true, hard: true }',
  );
  assert.equal(DEFAULTS.chat?.interrupt?.enabled, true, 'DEFAULTS.chat.interrupt.enabled 应为 true');
  assert.equal(DEFAULTS.chat?.interrupt?.hard, true, 'DEFAULTS.chat.interrupt.hard 应为 true');
});

test('T14b normalizeChatInterrupt：缺省开；false / "false" 判关；"true" 判开；垃圾值回落默认开', () => {
  assert.equal(typeof normalizeChatInterrupt, 'function', '应导出 normalizeChatInterrupt');
  assert.deepEqual(normalizeChatInterrupt(undefined), { enabled: true, hard: true });
  assert.deepEqual(normalizeChatInterrupt(null), { enabled: true, hard: true });
  assert.deepEqual(normalizeChatInterrupt({ enabled: false, hard: false }), { enabled: false, hard: false });
  assert.deepEqual(normalizeChatInterrupt({ enabled: 'false', hard: ' FALSE ' }), { enabled: false, hard: false });
  assert.deepEqual(normalizeChatInterrupt({ enabled: 'true', hard: 'true' }), { enabled: true, hard: true });
  assert.deepEqual(normalizeChatInterrupt({ enabled: 0, hard: 'maybe' }), { enabled: true, hard: true }, '认不出的值默认开');
});

/* ------------------------------------------------------------------ */
/* T15 features / marker-contract / host markerCaps 接线                */
/* ------------------------------------------------------------------ */

test('T15 features.ts：chatInterrupt 可见、归 talk、进 queue 组、默认开', () => {
  const def = FEATURES.find((f) => f.id === 'chatInterrupt');
  assert.ok(def, 'FEATURES 缺 chatInterrupt');
  assert.deepEqual(def.path, ['chat', 'interrupt', 'enabled'], 'path 应指向 chat.interrupt.enabled');
  assert.equal(def.source, 'config');
  assert.equal(def.default, true, '必须显式 default: true（缺省 undefined 会被当开，但面板/文档都要写死）');
  assert.equal(def.staged, undefined, 'chatInterrupt 必须是可见开关');
  assert.equal(FEATURE_HOME.chatInterrupt, 'talk', 'FEATURE_HOME.chatInterrupt 应归 talk');
  const queue = FEATURE_GROUPS.find((g) => g.id === 'queue');
  assert.ok(queue && queue.ids.includes('chatInterrupt'), 'queue 组应包含 chatInterrupt');
  assert.ok(visibleFeatures().some((f) => f.id === 'chatInterrupt'), 'chatInterrupt 必须在可见列表里');
  assert.deepEqual(featureHomeGaps().missing, [], '每个可见开关都要有家');
  assert.deepEqual(featureHomeGaps().unknown, [], 'FEATURE_HOME 不能指向不存在的开关');
  /** 行为：没配 = 开；显式 false（或字符串 "false"）= 关 */
  assert.equal(readFeatures({}, {}).chatInterrupt, true, '缺省应视为开');
  assert.equal(readFeatures({ chat: { interrupt: { enabled: false } } }, {}).chatInterrupt, false);
  assert.equal(readFeatures({ chat: { interrupt: { enabled: 'false' } } }, {}).chatInterrupt, false, '字符串 "false" 也要判关');
});

test('T15b marker-contract：MARKER_LINES 含 interrupt 行；markerCaps 缺省含它、interruptOn:false 才摘掉', () => {
  const line = MARKER_LINES.find((l) => l.cap === 'interrupt');
  assert.ok(line, 'MARKER_LINES 缺 cap: interrupt 行');
  assert.ok(line.text.includes('<interruptible value="false"/>'), '契约行要教具体写法 <interruptible value="false"/>');
  assert.ok(line.text.includes('决定做的那一步'), '要强调在决定做的那一步就写');
  assert.ok(MARKER_CONTRACT.includes('<interruptible'), '全量契约应包含 interruptible 行');

  const ALL_TOOLS = new Set(['qq_send', 'qq_send_file', 'qq_retract', 'memory_search']);
  const baseArgs = { kind: 'c2c', tools: ALL_TOOLS, canWriteFacts: true, connected: true };
  const on = markerCaps(baseArgs);
  assert.ok(on.has('interrupt'), 'markerCaps 缺省（interruptOn 未传）必须认领 interrupt（防漂移守卫要求）');
  const off = markerCaps({ ...baseArgs, interruptOn: false });
  assert.ok(!off.has('interrupt'), 'interruptOn:false 时不教 interrupt');
  assert.deepEqual([...off].sort(), [...on].filter((c) => c !== 'interrupt').sort(), '关 interruptOn 不得影响其它 cap');

  assert.ok(pickMarkerContract(null, { caps: on }).text.includes('<interruptible'), '开启时契约含 interruptible');
  assert.ok(!pickMarkerContract(null, { caps: off }).text.includes('<interruptible'), '关闭时契约不含 interruptible');
  assert.ok(pickMarkerContract(null).text.includes('<interruptible'), '全量常量含 interruptible');
});

test('T15c host.ts：markerCaps 调用点传 interruptOn 且读 chat?.interrupt?.enabled（isOff 口径）', () => {
  const at = HOST.indexOf('caps: markerCaps({');
  assert.ok(at >= 0, 'host 里找不到 markerCaps({ 调用点');
  const call = between(HOST.slice(at), 'caps: markerCaps({', '}),', 'markerCaps 入参：');
  assert.ok(call.includes('interruptOn'), 'markerCaps 调用点要传 interruptOn');
  assert.match(call, /chat\?\.interrupt\?\.enabled/, 'interruptOn 要读 cfg.chat?.interrupt?.enabled');
  assert.match(call, /isOff\(/, '开关口径应走 isOff（字符串 "false" 也判关）');
});

test('T15d host.ts：turnControl 实例在 roostMerger 之前创建，enabled/hard 走 isOff 热读 cfg', () => {
  const ctlAt = HOST.indexOf('const turnControl = createTurnControl({');
  const mergerAt = HOST.indexOf('const roostMerger = createMerger({');
  assert.ok(ctlAt >= 0, 'host 里找不到 turnControl 实例');
  assert.ok(mergerAt > ctlAt, 'turnControl 必须建在 roostMerger 之前（onSteer 闭包要用）');
  const block = between(HOST, 'const turnControl = createTurnControl({', '});', 'turnControl 选项：');
  assert.match(block, /enabled:\s*\(\)\s*=>\s*!isOff\(cfg\.chat\?\.interrupt\?\.enabled\)/, 'enabled 热读且用 isOff');
  assert.match(block, /hard:\s*\(\)\s*=>\s*!isOff\(cfg\.chat\?\.interrupt\?\.hard\)/, 'hard 热读且用 isOff');
});
