/**
 * U43 批 B · 人格稳定度自动写入限幅测试（T6 / T7 / T9 / T13 / L1 / 关闭态）
 *
 * 全部临时目录，不碰真实 dataDir；新函数用命名空间导入，基线缺函数时逐条断言红。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import * as profilesMod from '../src/profiles.js';
import * as stab from '../src/persona-stability.js';
import { createPersonaSupplementStore } from '../src/persona-supplement.js';
import { createPersonaTeach } from '../src/persona-teach.js';
import { createProfiles } from '../src/profiles.js';
import { createJournal } from '../src/journal.js';
import { createMemory } from '../src/memory.js';
import { createConsolidate, yesterdayOf } from '../src/consolidate.js';

const noop = () => {};
const AT = new Date(2026, 11, 18, 12, 0, 0).getTime();
const DAY_MS = 86_400_000;

const guardOf = (mode, extra = {}) => ({
  enabled: true,
  guard: {
    mode,
    maxNewProfileSentencesPerDay: 1,
    minAutoAnchorSimilarity: 0.35,
    minAutoAnchorSimilarityPersona: 0.6,
    warnChangedLinesPerDay: 8,
    ...extra,
  },
});
const emptyFields = (impression = '') => ({
  impression, tips: '', dislikes: '', style: '', persona: '',
});

function mkTmp(t, prefix = 'roost-guard-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

/* ---------------- T6 / T7 纯函数：L3 步长 + 锚点 ---------------- */

test('B1 profiles 导出 splitProfileSentences：与 persona-stability / accumulate 同口径，行为不变', () => {
  assert.equal(typeof profilesMod.splitProfileSentences, 'function', 'profiles.ts 必须导出 splitProfileSentences');
  const s = '喜欢猫;爱喝奶茶；讨厌下雨|｜  晚上活跃  ';
  assert.deepEqual(profilesMod.splitProfileSentences(s), ['喜欢猫', '爱喝奶茶', '讨厌下雨', '晚上活跃']);
  assert.deepEqual(profilesMod.splitProfileSentences(''), []);
  assert.deepEqual(profilesMod.splitProfileSentences(' ; ； | '), []);
  assert.deepEqual(profilesMod.splitProfileSentences(s), stab.splitProfileSentences(s));
  assert.equal(profilesMod.accumulate('说话直', '说话直；喜欢直接给结论', 80), '说话直；喜欢直接给结论');
  assert.equal(profilesMod.accumulate('a；b；c', 'd', 80), 'b；c；d');
});

test('T6a L3 步长 clamp：只接收前 1 句新增、旧句保留、其余丢弃并记 clamped/dropped', () => {
  assert.equal(typeof stab.guardProfileWrite, 'function', '缺 guardProfileWrite');
  const r = stab.guardProfileWrite({
    key: 'u1',
    oldFields: emptyFields('旧一'),
    incoming: { ...emptyFields('新一；新二；新三') },
    ownerFields: [],
    anchorFields: null,
    guard: guardOf('clamp'),
    events: [],
    at: AT,
    actor: 'consolidate',
  });
  assert.equal(r.active, true);
  assert.equal(r.mode, 'clamp');
  assert.equal(r.write.impression, '新一');
  assert.equal(r.fields.impression.accepted, 1);
  assert.equal(r.fields.impression.dropped, 2);
  assert.equal(r.clamped, true);
  assert.equal(profilesMod.accumulate('旧一', r.write.impression, 80), '旧一；新一', '旧句必须保留');
  const ev = r.events.find((e) => e.kind === 'clamp' && e.clamped === true);
  assert.ok(ev, '要有 clamped 事件');
  assert.equal(ev.delta.dropped, 2);
  assert.match(ev.detail, /field=impression/);
  const au = r.audits.find((a) => a.op === 'persona.stability.clamp');
  assert.ok(au, '要有 clamp 审计');
  assert.equal(JSON.stringify(r.events).includes('新一'), false, '事件不得含正文');
  assert.equal(JSON.stringify(r.audits).includes('新一'), false, '审计 note 不得含正文');
  assert.equal(JSON.stringify(r.audits).includes('旧一'), false, '审计 note 不得含旧正文');
});

test('T6b L3 步长：同本地日累计截断、跨日重置、空/重复句不计数', () => {
  assert.equal(typeof stab.guardProfileWrite, 'function');
  const first = stab.guardProfileWrite({
    key: 'u1', oldFields: emptyFields('旧一'), incoming: { ...emptyFields('新一') },
    ownerFields: [], anchorFields: null, guard: guardOf('clamp'), events: [], at: AT,
  });
  assert.equal(first.write.impression, '新一');
  const writeEv = first.events.find((e) => e.kind === 'write');
  assert.ok(writeEv);
  assert.equal(writeEv.delta.newSentences, 1);

  const sameDay = stab.guardProfileWrite({
    key: 'u1', oldFields: emptyFields('旧一；新一'), incoming: { ...emptyFields('又一句') },
    ownerFields: [], anchorFields: null, guard: guardOf('clamp'), events: first.events, at: AT + 1000,
  });
  assert.equal(sameDay.write.impression, '', '同日已用满步长 → 不再写新句');
  assert.equal(sameDay.fields.impression.dropped, 1);
  assert.equal(sameDay.clamped, true);
  assert.ok(sameDay.events.some((e) => e.kind === 'clamp' && e.delta.dropped === 1));

  const nextDay = stab.guardProfileWrite({
    key: 'u1', oldFields: emptyFields('旧一；新一'), incoming: { ...emptyFields('又一句') },
    ownerFields: [], anchorFields: null, guard: guardOf('clamp'), events: first.events, at: AT + DAY_MS,
  });
  assert.equal(nextDay.write.impression, '又一句', '跨本地日重置步长');
  assert.equal(nextDay.clamped, false);

  const noNew = stab.guardProfileWrite({
    key: 'u1', oldFields: emptyFields('旧一'), incoming: { ...emptyFields('旧一；旧一； ; ；') },
    ownerFields: [], anchorFields: null, guard: guardOf('clamp'), events: [], at: AT,
  });
  assert.equal(noNew.write.impression, '旧一；旧一； ; ；', '无新句不改写入内容');
  assert.equal(noNew.events.length, 0, '重复/空句不计数不记事件');
  assert.equal(noNew.clamped, false);
});

test('T6c L3 步长 warn：写入结果不变、只记 warn 事件 + audit', () => {
  assert.equal(typeof stab.guardProfileWrite, 'function');
  const r = stab.guardProfileWrite({
    key: 'u1', oldFields: emptyFields('旧'), incoming: { ...emptyFields('新一；新二') },
    ownerFields: [], anchorFields: null, guard: guardOf('warn'), events: [], at: AT,
  });
  assert.equal(r.write.impression, '新一；新二', 'warn 模式不得改变写入结果');
  assert.equal(r.clamped, false);
  assert.equal(r.warned, true);
  const ev = r.events.find((e) => e.kind === 'warn');
  assert.ok(ev, '超步长要记 warn 事件');
  assert.equal(ev.clamped, false);
  assert.equal(ev.delta.newSentences, 2);
  const au = r.audits.find((a) => a.op === 'persona.stability.warn');
  assert.ok(au);
  assert.equal(JSON.stringify(au).includes('新一'), false, '审计不得含正文');
});

test('T6d off / enabled:false：不计算不记录，写入与输入逐字一致', () => {
  assert.equal(typeof stab.guardProfileWrite, 'function');
  for (const guard of [
    { enabled: false, guard: { mode: 'clamp', maxNewProfileSentencesPerDay: 1 } },
    { enabled: true, guard: { mode: 'off', maxNewProfileSentencesPerDay: 1 } },
  ]) {
    const incoming = { ...emptyFields('新一；新二；新三') };
    const r = stab.guardProfileWrite({
      key: 'u1', oldFields: emptyFields('旧'), incoming,
      ownerFields: [], anchorFields: { impression: '完全不同的锚点文字' },
      guard, events: [], at: AT,
    });
    assert.equal(r.active, false);
    assert.deepEqual(r.write, incoming, '关闭态写入逐字一致');
    assert.deepEqual(r.events, []);
    assert.deepEqual(r.audits, []);
    assert.equal(r.clamped, false);
    assert.equal(r.warned, false);
  }
});

test('T7a ownerFields 跳过：锁字段不计数不改写不记事件，其余字段照常限幅', () => {
  assert.equal(typeof stab.guardProfileWrite, 'function');
  const r = stab.guardProfileWrite({
    key: 'u1',
    oldFields: emptyFields('手写印象'),
    incoming: { ...emptyFields('自动一；自动二'), tips: '相处一；相处二' },
    ownerFields: ['impression'],
    anchorFields: null,
    guard: guardOf('clamp'),
    events: [],
    at: AT,
  });
  assert.equal(r.fields.impression.skipped, true);
  assert.equal(r.write.impression, '自动一；自动二', '锁字段原样透传（profiles.note 自身也会跳过）');
  assert.equal(r.write.tips, '相处一', '非锁字段仍按步长裁剪');
  assert.equal(r.events.some((e) => String(e.detail).includes('field=impression')), false);
  assert.equal(r.events.some((e) => e.kind === 'clamp' && String(e.detail).includes('field=tips')), true);
});

test('T7b 锚点相似度 warn：仍写入 + anchor_drift 事件 + audit；同字段每日只告警一次', () => {
  assert.equal(typeof stab.guardProfileWrite, 'function');
  const guard = guardOf('warn', { maxNewProfileSentencesPerDay: 5, minAutoAnchorSimilarity: 0.99 });
  const anchor = '温和的猫娘喜欢安静';
  const first = stab.guardProfileWrite({
    key: 'u1',
    oldFields: emptyFields(anchor),
    incoming: { ...emptyFields('暴躁的巨龙爱打架') },
    ownerFields: [],
    anchorFields: { impression: anchor },
    guard,
    events: [],
    at: AT,
  });
  assert.equal(first.write.impression, '暴躁的巨龙爱打架', 'warn 模式仍写入');
  assert.equal(first.clamped, false);
  const drift = first.events.find((e) => e.kind === 'anchor_drift');
  assert.ok(drift, '要记 anchor_drift 事件');
  assert.equal(drift.clamped, false);
  assert.equal(JSON.stringify(drift).includes('暴躁'), false, '事件不含正文');
  assert.ok(first.audits.some((a) => a.op === 'persona.stability.warn'));
  assert.equal(JSON.stringify(first.audits).includes('暴躁'), false, '审计不含正文');

  const second = stab.guardProfileWrite({
    key: 'u1',
    oldFields: emptyFields(`${anchor}；暴躁的巨龙爱打架`),
    incoming: { ...emptyFields('蓝色的大海很辽阔') },
    ownerFields: [],
    anchorFields: { impression: anchor },
    guard,
    events: first.events,
    at: AT + 1000,
  });
  assert.equal(second.write.impression, '蓝色的大海很辽阔', 'warn 仍写入');
  assert.equal(second.events.some((e) => e.kind === 'anchor_drift'), false, '同字段每日最多一次告警');
});

test('T7c 锚点相似度 clamp：该字段保留旧文不写 + clamp 事件 + audit 无正文', () => {
  assert.equal(typeof stab.guardProfileWrite, 'function');
  const anchor = '温和的猫娘喜欢安静';
  const oldImp = '暴躁的巨龙爱打架';
  const r = stab.guardProfileWrite({
    key: 'u1',
    oldFields: emptyFields(oldImp),
    incoming: { ...emptyFields('另一个完全不同的句子'), tips: '先给结论' },
    ownerFields: [],
    anchorFields: { impression: anchor },
    guard: guardOf('clamp', { maxNewProfileSentencesPerDay: 5, minAutoAnchorSimilarity: 0.35 }),
    events: [],
    at: AT,
  });
  assert.equal(r.write.impression, '', '越界字段不写（保留旧文）');
  assert.equal(profilesMod.accumulate(oldImp, r.write.impression, 80), oldImp, '旧文保留');
  assert.equal(r.write.tips, '先给结论', '未越界字段照常写');
  assert.equal(r.clamped, true);
  const ev = r.events.find((e) => e.kind === 'clamp' && String(e.detail).includes('anchor_drift'));
  assert.ok(ev);
  assert.equal(ev.clamped, true);
  assert.equal(JSON.stringify(r.events).includes('另一个完全不同的句子'), false);
  const au = r.audits.find((a) => a.op === 'persona.stability.clamp');
  assert.ok(au);
  assert.equal(JSON.stringify(r.audits).includes('另一个完全不同的句子'), false);
});

test('T7d 无锚点跳过锚点判定：即使内容完全不同也不记 anchor_drift', () => {
  assert.equal(typeof stab.guardProfileWrite, 'function');
  const r = stab.guardProfileWrite({
    key: 'u1',
    oldFields: emptyFields('旧'),
    incoming: { ...emptyFields('暴躁的巨龙爱打架') },
    ownerFields: [],
    anchorFields: null,
    guard: guardOf('clamp', { maxNewProfileSentencesPerDay: 5 }),
    events: [],
    at: AT,
  });
  assert.equal(r.write.impression, '暴躁的巨龙爱打架');
  assert.equal(r.events.some((e) => String(e.detail).includes('anchor_drift')), false);
  assert.equal(r.clamped, false);
});

/* ---------------- T9 persona-teach 步长 ---------------- */

test('T9a judgeTeachStep：按本地日累计 changedLines、跨日重置、off 不计算', () => {
  assert.equal(typeof stab.judgeTeachStep, 'function', '缺 judgeTeachStep');
  const guard = guardOf('clamp', { warnChangedLinesPerDay: 8 });
  const events = [{
    at: AT, layer: 'supplement', target: 'default', actor: 'teach', kind: 'write',
    delta: { lines: 6 }, detail: 'scope=persona action=replace',
  }];
  const d1 = stab.judgeTeachStep({ guard, events, personaId: 'default', changedLines: 3, at: AT + 1000 });
  assert.equal(d1.mode, 'clamp');
  assert.equal(d1.exceeded, true);
  assert.equal(d1.usedBefore, 6);
  assert.equal(d1.limit, 8);

  const ok = stab.judgeTeachStep({ guard, events, personaId: 'default', changedLines: 2, at: AT + 1000 });
  assert.equal(ok.exceeded, false, '6+2=8 不超阈值');

  const nextDay = stab.judgeTeachStep({ guard, events, personaId: 'default', changedLines: 3, at: AT + DAY_MS });
  assert.equal(nextDay.exceeded, false);
  assert.equal(nextDay.usedBefore, 0);

  const off = stab.judgeTeachStep({
    guard: { enabled: false, guard: { mode: 'clamp' } }, events, personaId: 'default', changedLines: 100, at: AT,
  });
  assert.equal(off.mode, 'off');
  assert.equal(off.exceeded, false);
  const off2 = stab.judgeTeachStep({ guard: guardOf('off'), events, personaId: 'default', changedLines: 100, at: AT });
  assert.equal(off2.mode, 'off');
  assert.equal(off2.exceeded, false);
});

function mkTeachRig(t, opts = {}) {
  const dir = mkTmp(t, 'roost-guard-teach-');
  let nowMs = opts.start ?? AT;
  const store = createPersonaSupplementStore({ dataDir: dir, now: () => nowMs });
  const senderId = opts.senderId ?? 'u1';
  const source = opts.source ?? '以后别用好的呢，改成嗯';
  const state = {
    bucket: opts.bucket ?? 'owner',
    kind: opts.kind ?? 'group',
    chatId: opts.chatId ?? 'g1',
    senderId,
    messages: opts.messages ?? [{ id: 'm1', senderId, text: source }],
    personaId: opts.personaId ?? 'default',
    override: '',
    replyTo: '',
  };
  const audits = [];
  const events = [];
  let llmText = opts.llmText ?? JSON.stringify({
    action: 'append', scope: 'persona', evidence: source, content: '不要用「好的呢」',
  });
  let streamImpl = null;
  const calls = [];
  const llm = {
    stream(args) {
      calls.push(args);
      const text = typeof llmText === 'function' ? llmText(args) : llmText;
      if (streamImpl) return streamImpl(args, text);
      return (async function* gen() {
        for (const piece of String(text).match(/[\s\S]{1,24}/g) || []) {
          yield { type: 'text-delta', text: piece };
        }
        yield { type: 'finish', reason: { kind: 'ok' } };
      })();
    },
  };
  const teach = createPersonaTeach({
    store,
    now: () => nowMs,
    getLlm: () => llm,
    getModelSel: () => ({ provider: 'p', model: 'm' }),
    getConfig: () => ({ persona: { teach: opts.teach ?? { enabled: true, confirmDestructive: true } } }),
    isMasterOff: () => false,
    audit: (e) => { audits.push(e); if (opts.auditThrows) throw new Error('audit boom'); },
    contextOf: () => ({ ...state, messages: state.messages.map((m) => ({ ...m })) }),
    ledgerOf: () => null,
    onEvent: (info) => { events.push(info); if (opts.onEventThrows) throw new Error('event boom'); },
    ...(opts.onStepJudge ? { onStepJudge: opts.onStepJudge } : {}),
  });
  return {
    dir, store, teach, state, calls, audits, events, source,
    advance: (ms) => { nowMs += ms; },
    setLlmText: (v) => { llmText = v; },
    setStream: (fn) => { streamImpl = fn; },
  };
}

test('T9b teach changedLines 对称差：append/edit/remove/replace/clear 全计入，skip=0 不记', async (t) => {
  const cases = [
    { name: 'append', seed: '', payload: { action: 'append', content: '规则A' }, expect: 1 },
    { name: 'edit', seed: '规则A', payload: { action: 'edit', previous: '规则A', content: '规则B' }, expect: 2 },
    { name: 'remove', seed: '规则A\n规则B', payload: { action: 'remove', previous: '规则A' }, expect: 1 },
    { name: 'replace', seed: 'A\nB', payload: { action: 'replace', content: 'B\nC' }, expect: 2 },
    { name: 'clear', seed: 'A\nB', payload: { action: 'clear' }, expect: 2 },
  ];
  for (const c of cases) {
    const source = `教学 ${c.name} 原话`;
    const r = mkTeachRig(t, {
      source,
      teach: { enabled: true, confirmDestructive: false },
      llmText: JSON.stringify({ ...c.payload, scope: 'persona', evidence: source }),
    });
    if (c.seed) r.store.apply({ personaId: 'default', action: 'replace', content: c.seed });
    const res = await r.teach.execute({ action: 'teach' });
    assert.equal(res.ok, true, `${c.name}: ${res.message}`);
    assert.equal(r.events.length, 1, `${c.name} 写入成功回调一次`);
    assert.equal(r.events[0].changedLines, c.expect, `${c.name} 对称差`);
  }

  const srcSkip = '闲聊不用写';
  const skipRig = mkTeachRig(t, {
    source: srcSkip,
    llmText: JSON.stringify({ action: 'skip', scope: 'persona', evidence: srcSkip }),
  });
  const skip = await skipRig.teach.execute({ action: 'teach' });
  assert.equal(skip.ok, true);
  assert.equal(skip.changed, false);
  assert.equal(skipRig.events.length, 0, 'skip=0 不记事件');
  assert.equal(skipRig.audits.filter((a) => String(a.op).startsWith('persona.stability')).length, 0);
});

test('T9c teach 步长 warn：仍写成功 + 记事件 + stability.warn 审计（无正文）', async (t) => {
  const judgeCalls = [];
  const r = mkTeachRig(t, {
    source: '以后别用好的呢',
    onStepJudge: (info) => {
      judgeCalls.push(info);
      return { mode: 'warn', exceeded: true, usedBefore: 7, limit: 8 };
    },
  });
  const res = await r.teach.execute({ action: 'teach' });
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.equal(r.store.read('default', { scope: 'persona' }), '不要用「好的呢」');
  assert.equal(judgeCalls.length, 1);
  assert.equal(judgeCalls[0].layer, 'supplement');
  assert.equal(judgeCalls[0].changedLines, 1);
  const we = r.events.find((e) => e.step === 'warn');
  assert.ok(we, '要回传 warn 步长事件');
  assert.equal(we.clamped, false);
  assert.equal(we.changedLines, 1);
  const au = r.audits.find((a) => a.op === 'persona.stability.warn');
  assert.ok(au, '要写 persona.stability.warn 审计');
  assert.equal(JSON.stringify(au).includes('好的呢'), false, '审计不得含正文');
});

test('T9d teach 步长 clamp：拒绝 step_cap、不写盘不推历史、记事件+审计', async (t) => {
  const source = '把旧规则改成新规则';
  const r = mkTeachRig(t, {
    source,
    onStepJudge: () => ({ mode: 'clamp', exceeded: true, usedBefore: 8, limit: 8 }),
    llmText: JSON.stringify({
      action: 'edit', scope: 'persona', evidence: source, previous: '旧规则', content: '新规则',
    }),
  });
  r.store.apply({ personaId: 'default', action: 'append', content: '旧规则' });
  const beforeHist = r.store.history('default').length;
  const res = await r.teach.execute({ action: 'teach' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'step_cap');
  assert.equal(res.changed, false);
  assert.match(res.message, /上限|未写入/);
  assert.equal(r.store.read('default', { scope: 'persona' }), '旧规则', '拒绝时不得写盘');
  assert.equal(r.store.history('default').length, beforeHist, '拒绝时不得推历史');
  const au = r.audits.find((a) => a.op === 'persona.stability.clamp');
  assert.ok(au, '要写 persona.stability.clamp 审计');
  assert.equal(JSON.stringify(au).includes('新规则'), false, '审计不得含正文');
  const ev = r.events.find((e) => e.step === 'clamp');
  assert.ok(ev, '要回传 clamp 事件');
  assert.equal(ev.clamped, true);
  assert.equal(ev.changed, false);
  assert.equal(ev.changedLines, 2);
});

test('T9e teach expectedBefore 优先：stale 在步长判定之前，不误报 step_cap', async (t) => {
  const source = '把旧规则改成新规则';
  let judgeCalled = 0;
  const r = mkTeachRig(t, {
    source,
    onStepJudge: () => {
      judgeCalled += 1;
      return { mode: 'clamp', exceeded: true, usedBefore: 8, limit: 8 };
    },
    llmText: JSON.stringify({
      action: 'edit', scope: 'persona', evidence: source, previous: '旧规则', content: '新规则',
    }),
  });
  r.store.apply({ personaId: 'default', action: 'append', content: '旧规则' });
  r.setStream((args, text) => (async function* gen() {
    r.store.apply({ personaId: 'default', action: 'append', content: '另一路新增' });
    yield { type: 'text-delta', text };
    yield { type: 'finish', reason: { kind: 'ok' } };
  })());
  const res = await r.teach.execute({ action: 'teach' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'stale', 'stale 必须优先于 step_cap');
  assert.match(res.message, /刚刚更新过/);
  assert.equal(judgeCalled, 0, 'stale 判定在步长判定之前');
  assert.equal(r.store.read('default', { scope: 'persona' }), '旧规则\n另一路新增');
  assert.equal(r.audits.some((a) => a.op === 'persona.stability.clamp'), false);
});

/* ---------------- T13 审计/事件边界 ---------------- */

test('T13 审计/事件失败吞掉：consolidate / teach 主流程不受影响，note 无正文', async (t) => {
  assert.equal(typeof stab.guardProfileWrite, 'function');
  const events = [];
  const audits = [];
  const sg = {
    config: () => guardOf('clamp'),
    events: () => events,
    anchorOf: () => null,
    recordEvent: () => { throw new Error('event boom'); },
    audit: () => { throw new Error('audit boom'); },
  };
  const s = mkConsolidateScene(t, {
    plan: { summary: 'x', profiles: [{ who: '小明', openid: 'u1', impression: '新一；新二' }] },
    seed: [{ who: '小明', openid: 'u1', impression: '旧印象' }],
    stabilityGuard: sg,
  });
  const r = await s.run();
  assert.equal(r.ok, true);
  assert.equal(r.profiles, 1);
  assert.equal(s.p.recent()[0].impression, '旧印象；新一');

  const tr = mkTeachRig(t, {
    source: '以后别用好的呢',
    auditThrows: true,
    onEventThrows: true,
    onStepJudge: () => ({ mode: 'warn', exceeded: true, usedBefore: 7, limit: 8 }),
  });
  const tres = await tr.teach.execute({ action: 'teach' });
  assert.equal(tres.ok, true);
  assert.equal(tres.changed, true);
  assert.equal(tr.store.read('default', { scope: 'persona' }), '不要用「好的呢」');

  const pure = stab.guardProfileWrite({
    key: 'u1', oldFields: emptyFields('旧'), incoming: { ...emptyFields('新一；新二') },
    ownerFields: [], anchorFields: { impression: '旧' },
    guard: guardOf('clamp'), events: [], at: AT,
  });
  for (const row of [...pure.events, ...pure.audits]) {
    const s2 = JSON.stringify(row);
    assert.equal(s2.includes('新一'), false, '事件/审计不得含正文');
    assert.equal(s2.includes('旧'), false, '事件/审计不得含旧正文');
  }
});

/* ---------------- L1 扩展锚点阈值 ---------------- */

test('L1 纯函数 judgePersonaAnchorWrite：clamp 拒 / warn 写 / 无锚点跳过 / 关闭态零行为', () => {
  assert.equal(typeof stab.judgePersonaAnchorWrite, 'function', '缺 judgePersonaAnchorWrite');
  const anchor = '温和安静喜欢猫的少女';
  const far = '暴躁巨龙摧毁城市';
  const c = stab.judgePersonaAnchorWrite({ anchorText: anchor, nextText: far, guard: guardOf('clamp') });
  assert.equal(c.drift, true);
  assert.equal(c.clamp, true);
  assert.equal(c.warn, false);
  assert.ok(c.similarity < 0.6);

  const w = stab.judgePersonaAnchorWrite({ anchorText: anchor, nextText: far, guard: guardOf('warn') });
  assert.equal(w.drift, true);
  assert.equal(w.warn, true);
  assert.equal(w.clamp, false);

  const near = stab.judgePersonaAnchorWrite({
    anchorText: anchor, nextText: anchor + '，加一点', guard: guardOf('clamp'),
  });
  assert.equal(near.drift, false);
  assert.equal(near.clamp, false);

  const noAnchor = stab.judgePersonaAnchorWrite({ anchorText: '', nextText: far, guard: guardOf('clamp') });
  assert.equal(noAnchor.noAnchor, true);
  assert.equal(noAnchor.clamp, false);
  assert.equal(noAnchor.drift, false);

  const off = stab.judgePersonaAnchorWrite({
    anchorText: anchor, nextText: far, guard: { enabled: false, guard: { mode: 'clamp' } },
  });
  assert.equal(off.active, false);
  assert.equal(off.clamp, false);
});

test('L1 host 接线：clamp 下面板 /personas/save 永不拦并刷新锚点；扩展 save/create 走 guard', async (t) => {
  const hostSrc = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.ok(hostSrc.includes('wrapExtPersonaHooks'), 'host 必须包装扩展人格 hooks');
  assert.ok(hostSrc.includes('judgePersonaAnchorWrite'), 'host 扩展 L1 必须调用 judgePersonaAnchorWrite');
  assert.ok(hostSrc.includes("'personas.save'"), '扩展 save 必须被包装');
  assert.ok(hostSrc.includes("'personas.create'"), '扩展 create 必须被包装');

  const h = await bootHost({
    cfgPatch: { stability: guardOf('clamp') },
    seedFn: (dir) => {
      writeFileSync(join(dir, 'profiles.json'), JSON.stringify([
        { key: 'u1', name: '小明', impression: '旧', tips: '', dislikes: '', style: '', persona: '', at: 1, hits: 1 },
      ]), 'utf8');
    },
  });
  t.after(h.close);
  /** 先读报告建立 first-seen 锚点 */
  const first = await h.call('/persona/stability?id=default');
  assert.equal(first.status, 200);
  /** 面板整份保存：哪怕内容完全重写，clamp 下也必须成功（人工动作永不拦） */
  const newRaw = '---\nname: 默认\n---\n\n## 性格\n完全重写的一段全新人格正文，和之前毫无关系。\n';
  const saved = await h.call('/personas/save', { method: 'POST', body: { id: 'default', raw: newRaw } });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.ok, true);
  assert.equal(readFileSync(join(h.dir, 'personas', 'default.md'), 'utf8'), newRaw);
  const st = JSON.parse(readFileSync(join(h.dir, 'persona-stability.json'), 'utf8'));
  assert.equal(st.anchors.personas.default.body.text, newRaw, '人工保存刷新锚点');
  assert.equal(st.anchors.personas.default.body.source, 'manual');
});

/* ---------------- T18 巩固集成 ---------------- */

function mkConsolidateScene(t, {
  plan = {}, seed = [], dry = false, stabilityGuard = null, now = AT,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-guard-cons-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const day = yesterdayOf(now);
  const j = createJournal({ file: join(data, 'j.sqlite'), log: noop });
  t.after(() => {
    try { j.close(); } catch {}
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  });
  j.add({
    id: 'a', at: Date.parse(`${day}T10:00:00`), chatId: 'g1', sender: '小明',
    role: 'user', kind: 'chat', text: '又直接给了结论',
  });
  const m = createMemory();
  const p = createProfiles({ file: join(data, 'profiles.json'), now: () => now });
  for (const s of seed) p.note(s);
  const generate = async () => JSON.stringify(plan);
  const c = createConsolidate({
    journal: j, graph: null, memory: m, generate,
    aliasesOf: () => [], log: noop, now: () => now,
    profiles: p, profilesEnabled: () => true,
    ...(stabilityGuard ? { stabilityGuard } : {}),
  });
  return {
    p, day, file: join(data, 'profiles.json'),
    run: () => c.run({ day, dry }),
  };
}

test('T18a consolidate dry-run：不算步长、不写档案、不记事件/审计', async (t) => {
  const events = [];
  const audits = [];
  const sg = {
    config: () => guardOf('clamp'),
    events: () => events,
    anchorOf: () => null,
    recordEvent: (e) => { events.push(e); return e; },
    audit: (a) => { audits.push(a); },
  };
  const s = mkConsolidateScene(t, {
    plan: { summary: 'x', profiles: [{ who: '小明', openid: 'u1', impression: '新一；新二' }] },
    seed: [{ who: '小明', openid: 'u1', impression: '旧印象' }],
    dry: true,
    stabilityGuard: sg,
  });
  const r = await s.run();
  assert.equal(r.dry, true);
  assert.equal(r.profiles, 1);
  assert.equal(s.p.recent()[0].impression, '旧印象');
  assert.deepEqual(events, [], 'dry-run 零事件');
  assert.deepEqual(audits, [], 'dry-run 零审计');
});

test('T18b consolidate 正式跑：clamp 硬夹旧句保留、同日累计、off 与基线逐字一致', async (t) => {
  const events = [];
  const audits = [];
  const sg = {
    config: () => guardOf('clamp'),
    events: () => events,
    anchorOf: () => null,
    recordEvent: (e) => { events.push(e); return e; },
    audit: (a) => { audits.push(a); },
  };
  const s1 = mkConsolidateScene(t, {
    plan: { summary: 'x', profiles: [{ who: '小明', openid: 'u1', impression: '新一；新二' }] },
    seed: [{ who: '小明', openid: 'u1', impression: '旧印象' }],
    stabilityGuard: sg,
  });
  const r1 = await s1.run();
  assert.equal(r1.ok, true);
  assert.equal(r1.profiles, 1);
  assert.equal(s1.p.recent()[0].impression, '旧印象；新一', 'clamp 只接收第 1 句新增、旧句保留');
  assert.ok(events.some((e) => e.layer === 'profiles' && e.kind === 'clamp' && e.delta.dropped === 1));
  assert.ok(audits.some((a) => a.op === 'persona.stability.clamp' && !a.note.includes('新一')));

  /** 同日第二次：daily ledger 已用满 → 新句全部丢弃、旧文保留 */
  const s2 = mkConsolidateScene(t, {
    plan: { summary: 'x', profiles: [{ who: '小明', openid: 'u1', impression: '第三句' }] },
    seed: [{ who: '小明', openid: 'u1', impression: '旧印象；新一' }],
    stabilityGuard: {
      ...sg,
      events: () => events,
    },
  });
  const r2 = await s2.run();
  assert.equal(r2.ok, true);
  assert.equal(s2.p.recent()[0].impression, '旧印象；新一', '同日超步长全部丢弃');
  assert.ok(events.filter((e) => e.kind === 'clamp').length >= 2);

  /** off：写入结果与不传 stabilityGuard 的基线逐字一致，零事件零审计 */
  const offEvents = [];
  const offAudits = [];
  const sOff = mkConsolidateScene(t, {
    plan: { summary: 'x', profiles: [{ who: '小明', openid: 'u1', impression: '新一；新二' }] },
    seed: [{ who: '小明', openid: 'u1', impression: '旧印象' }],
    stabilityGuard: {
      config: () => guardOf('off'),
      events: () => offEvents,
      anchorOf: () => null,
      recordEvent: (e) => { offEvents.push(e); return e; },
      audit: (a) => { offAudits.push(a); },
    },
  });
  const rOff = await sOff.run();
  const sBase = mkConsolidateScene(t, {
    plan: { summary: 'x', profiles: [{ who: '小明', openid: 'u1', impression: '新一；新二' }] },
    seed: [{ who: '小明', openid: 'u1', impression: '旧印象' }],
  });
  const rBase = await sBase.run();
  assert.equal(rOff.ok, true);
  assert.equal(rOff.profiles, rBase.profiles);
  assert.equal(sOff.p.recent()[0].impression, sBase.p.recent()[0].impression, 'off 与基线逐字一致');
  assert.deepEqual(offEvents, []);
  assert.deepEqual(offAudits, []);
});

/* ---------------- host 最小启动器（临时 dataDir） ---------------- */

const noopOff = () => () => {};
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);
const PERSONA_MD = '---\nname: 默认\n---\n\n## 性格\n温和安静，喜欢猫。\n';

async function bootHost({ cfgPatch = {}, seedFn = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-guard-host-'));
  mkdirSync(join(dir, 'personas'), { recursive: true });
  const cfg = { persona: { current: 'default' }, ...cfgPatch };
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg), 'utf8');
  writeFileSync(join(dir, 'personas', 'default.md'), PERSONA_MD, 'utf8');
  if (seedFn) seedFn(dir);
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;

  const routes = new Map();
  const fakeCtx = {
    agents: {
      get: () => null,
      create: async () => ({ id: 'a1', ctx: { systemPrompt: { context: noopOff }, tools: {} } }),
      list: () => [],
    },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's1' }) },
    systemPrompt: { context: () => noopOff },
    webServer: { register: (r) => { routes.set(r.path, r); return noopOff; } },
    config: {},
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    effect: (cb, label) => {
      if (String(label).includes('收消息服务')) return noopOff;
      const off = cb();
      return typeof off === 'function' ? off : noopOff;
    },
    on: () => noopOff,
  };
  const url = new URL('../src/host.js', import.meta.url);
  url.searchParams.set('t', String(Date.now()) + Math.random());
  const host = await import(url.href);
  const off = host.apply(fakeCtx);

  const call = async (path, { method = 'GET', body = null } = {}) => {
    const route = routes.get('/roost/api' + path.split('?')[0]);
    if (!route) throw new Error(`路由没注册：${path}`);
    const chunks = [];
    const resHeaders = {};
    const res = new Writable({
      write(chunk, enc, cb) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc));
        cb();
      },
    });
    const finished = new Promise((resolve) => {
      res.once('finish', resolve);
      res.once('close', resolve);
    });
    res.statusCode = 0;
    res.headers = resHeaders;
    res.setHeader = (k, v) => { resHeaders[String(k).toLowerCase()] = v; };
    res.writeHead = (code, hs) => {
      res.statusCode = Number(code) || res.statusCode;
      for (const [k, v] of Object.entries(hs || {})) resHeaders[String(k).toLowerCase()] = v;
      return res;
    };
    const req = {
      url: path,
      method,
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin' },
      [Symbol.asyncIterator]: async function* () {
        if (body !== null) yield Buffer.from(JSON.stringify(body));
      },
    };
    await Promise.resolve(route.handler(req, res, { id: 'test-owner', principal: { kind: 'owner' } }));
    let fallback = null;
    await Promise.race([
      finished,
      new Promise((r) => { fallback = setTimeout(r, 2000); }),
    ]);
    if (fallback) clearTimeout(fallback);
    const raw = Buffer.concat(chunks);
    let json = null;
    if (String(resHeaders['content-type'] || '').includes('json') && raw.length) {
      try { json = JSON.parse(raw.toString('utf8')); } catch {}
    }
    return { status: res.statusCode, json, body: raw, headers: resHeaders };
  };

  const close = () => {
    try { off?.(); } catch {}
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  };
  return { dir, call, routes, close };
}
