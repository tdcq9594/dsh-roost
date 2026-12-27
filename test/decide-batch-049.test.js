// 049：撤回/话题/批次结算与 qq_send 等待状态回归
// 覆盖 #238 P2-1/P2-2 + #239 P2-6/P2-7/P2-8/P2-9。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMerger, batchOf } from '../src/roost-merge.js';
import { createDecider, DEFAULT_POLICY } from '../src/roost-decide.js';
import { freePort } from './free-port-helper.js';

const T0 = new Date(2026, 0, 1, 12, 0, 0).getTime();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

const groupMsg = (mid, extra = {}) => ({
  chat: { chatId: 'G', kind: 'group' },
  sender: { openid: 'U1', name: '群友' },
  msgId: mid,
  content: '随便聊点什么',
  ...extra,
});

function mkDecider({ cfg = decideCfg(), now = () => T0, random = () => 0.1, paceOf = () => undefined } = {}) {
  return createDecider({
    cfg: () => cfg,
    now: () => now(),
    random: () => random(),
    ownerIds: () => [],
    isOwnMessage: null,
    moodChatty: () => 1,
    isMuted: () => false,
    paceOf,
    wakeWordsOf: () => [],
    groupDecide: null,
    isBotSender: () => false,
    log: () => {},
  });
}

/* ------------------------------------------------------------------ */
/* 049-1 撤回后剩余消息不得卡死（#238 P2-1）                             */
/* ------------------------------------------------------------------ */

test('049-1 模型判定挂起期间撤回第二条：剩余消息重新判定并放行，无残留批/定时器', async () => {
  const calls = [];
  const resolvers = [];
  const batches = [];
  const m = createMerger({
    waitSec: 0.05,
    maxSec: 0.5,
    checkCompleteness: true,
    incompleteWaitSec: 0.08,
    judgeFragment: (text) => {
      calls.push(text);
      return new Promise((r) => { resolvers.push(r); });
    },
    onFlush: (_id, b) => batches.push(b),
  });
  const evt = (id, content) => ({ msgId: id, content, chat: { chatId: 'c1', kind: 'c2c' } });
  m.add(evt('m1', '第一句'), { force: true });
  await sleep(10);
  m.add(evt('m2', '第二句'), { force: true });
  await sleep(10);
  assert.equal(batches.length, 0, '判定挂起期间不 flush');
  const removed = m.removePending('c1', (it) => it.msgId === 'm2');
  assert.equal(removed, 1);
  assert.deepEqual(calls, ['第一句', '第二句', '第一句'], '撤回后用剩余最后一条重新判定');
  assert.equal(m.size, 1, '剩余消息仍在批中');
  resolvers[resolvers.length - 1]({ incomplete: false, source: 'model' });
  await sleep(40);
  assert.equal(batches.length, 1, '剩余消息必须被处理，不能永久卡住');
  assert.equal(batches[0].items.length, 1);
  assert.equal(batches[0].items[0].msgId, 'm1');
  assert.equal(m.size, 0, 'flush 后不残留批');
  /** 迟到旧判定不得再触发 flush */
  resolvers[0]?.({ incomplete: true, source: 'model' });
  resolvers[1]?.({ incomplete: false, source: 'model' });
  await sleep(80);
  assert.equal(batches.length, 1, '旧判定作废后不再重复 flush');
  m.dispose();
});

test('049-1 多次撤回保留独立 max 上限：判定一直挂起也会在 maxSec 内放行一次', async () => {
  const batches = [];
  const m = createMerger({
    waitSec: 0.05,
    maxSec: 0.12,
    checkCompleteness: true,
    incompleteWaitSec: 0.5,
    judgeFragment: () => new Promise(() => {}),
    onFlush: (_id, b) => batches.push(b),
  });
  const evt = (id, content) => ({ msgId: id, content, chat: { chatId: 'c1', kind: 'c2c' } });
  m.add(evt('m1', '第一句'), { force: true });
  m.add(evt('m2', '第二句'), { force: true });
  m.add(evt('m3', '第三句'), { force: true });
  await sleep(10);
  assert.equal(m.removePending('c1', (it) => it.msgId === 'm2'), 1);
  assert.equal(m.removePending('c1', (it) => it.msgId === 'm3'), 1);
  await sleep(260);
  assert.equal(batches.length, 1, 'maxSec 硬上限到点必须放行一次');
  assert.equal(batches[0].items.length, 1);
  assert.equal(batches[0].items[0].msgId, 'm1');
  assert.equal(m.size, 0);
  await sleep(80);
  assert.equal(batches.length, 1, '不得重复 flush');
  m.dispose();
});

test('049-1 连续撤回至空：清定时器并删批，不再放行', async () => {
  const batches = [];
  const m = createMerger({
    waitSec: 0.05,
    maxSec: 0.1,
    checkCompleteness: true,
    incompleteWaitSec: 0.08,
    judgeFragment: () => new Promise(() => {}),
    onFlush: (_id, b) => batches.push(b),
  });
  const evt = (id, content) => ({ msgId: id, content, chat: { chatId: 'c1', kind: 'c2c' } });
  m.add(evt('m1', '第一句'), { force: true });
  m.add(evt('m2', '第二句'), { force: true });
  assert.equal(m.removePending('c1', (it) => it.msgId === 'm2'), 1);
  assert.equal(m.removePending('c1', (it) => it.msgId === 'm1'), 1);
  assert.equal(m.size, 0, '撤空后批被删除');
  await sleep(200);
  assert.equal(batches.length, 0, '撤空后不得再 flush');
  assert.equal(m.size, 0);
  m.dispose();
});

test('049-1 非判定普通等待阶段撤回：剩余消息仍按窗口放行', async () => {
  const batches = [];
  const m = createMerger({
    waitSec: 0.06,
    maxSec: 0.3,
    onFlush: (_id, b) => batches.push(b),
  });
  const evt = (id, content) => ({ msgId: id, content, chat: { chatId: 'c1', kind: 'c2c' } });
  m.add(evt('m1', '第一句'));
  m.add(evt('m2', '第二句'));
  assert.equal(m.removePending('c1', (it) => it.msgId === 'm2'), 1);
  await sleep(150);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].items.length, 1);
  assert.equal(batches[0].items[0].msgId, 'm1');
  m.dispose();
});

/* ------------------------------------------------------------------ */
/* 049-3 撤回按消息 ID 清理判定器状态（#239 P2-6）                      */
/* ------------------------------------------------------------------ */

test('049-3 forgetMessage：删 pending 后 /quiet 下普通消息不再触发连聊', () => {
  let t = T0;
  let pace;
  const cfg = decideCfg({
    engagedEnabled: true, engagedMax: 4, interjectChance: 0.9,
    cooldownSec: 0, quietHours: [],
  });
  const d = mkDecider({ cfg, now: () => t, random: () => 0.1, paceOf: () => pace });
  const first = d.check(groupMsg('m1', { content: '在吗', mentioned: true }));
  assert.equal(first.go, true);
  assert.ok(d.snapshot().G.pending.some((p) => p.mid === 'm1'));
  const removed = d.forgetMessage('G', 'm1');
  assert.equal(removed, 1);
  assert.equal(d.snapshot().G.pending.some((p) => p.mid === 'm1'), false, 'pending 不含被撤回 mid');

  pace = 'quiet';
  t += 1000;
  const next = d.check(groupMsg('m2', { content: '普通一句' }));
  assert.equal(next.go, false, '/quiet 下不得因旧 pending 触发连聊');
  assert.notEqual(next.reason, '接续同一人的对话');
});

test('049-3 forgetMessage：清理该消息的场景 expectation，撤回消息不再作为等待依据', () => {
  let t = T0;
  const cfg = decideCfg({ engagedEnabled: true, engagedMax: 4, interjectChance: 0, quietHours: [] });
  const d = mkDecider({ cfg, now: () => t, random: () => 0.1 });
  const first = d.check(groupMsg('m1', { content: '在吗', mentioned: true }));
  assert.equal(first.go, true);
  d.noteReplied('G', {
    text: '发图', rawText: '<await-reply user="U1" kind="image"/>',
    mode: first.mode, pendingIds: [first.pendingId],
  });
  t += 1000;
  const img = d.check(groupMsg('m2', { content: '', attachments: [{ type: 'image' }] }));
  assert.equal(img.kind, 'continue');
  assert.match(String(img.reason), /等/, '期望标记生效');

  d.forgetMessage('G', 'm1');
  d.forgetMessage('G', 'm2');
  t += 1000;
  const after = d.check(groupMsg('m3', { content: '', attachments: [{ type: 'image' }] }));
  assert.notEqual(after.kind, 'continue', '撤回后 expectation 被清，不再按等待续接');
  assert.doesNotMatch(String(after.reason), /等/);
});

test('049-3 forgetMessage：部分撤回仍有剩余消息时不清整场景期望；别名 ID 也能命中', () => {
  let t = T0;
  const cfg = decideCfg({ engagedEnabled: true, engagedMax: 4, interjectChance: 0, quietHours: [] });
  /** 别名 ID 命中 pending */
  const alias = mkDecider({ cfg, now: () => t, random: () => 0.1 });
  const av = alias.check(groupMsg('m-alias', { content: '在吗', mentioned: true, eventId: 'E1' }));
  assert.equal(av.go, true);
  assert.equal(alias.forgetMessage('G', 'E1'), 1, '撤回通知用 eventId 也能清 pending');
  assert.equal(alias.snapshot().G.pending.some((p) => p.mid === 'm-alias'), false);

  /** 部分撤回：同场景仍有剩余消息时不清 expect */
  const d = mkDecider({ cfg, now: () => t, random: () => 0.1 });
  const first = d.check(groupMsg('m1', { content: '在吗', mentioned: true }));
  assert.equal(first.go, true);
  d.noteReplied('G', {
    text: '发图', rawText: '<await-reply user="U1" kind="image"/>',
    mode: first.mode, pendingIds: [first.pendingId],
  });
  t += 1000;
  const second = d.check(groupMsg('m2', { content: '补一句' }));
  assert.equal(second.go, true);
  d.forgetMessage('G', 'm1');
  t += 1000;
  const img = d.check(groupMsg('m3', { content: '', attachments: [{ type: 'image' }] }));
  assert.match(String(img.reason), /等/, '同场景仍有剩余消息时不清 expect');
});

test('049-3 forgetMessage：已撤回 mid 再被 noteReplied/noteSkipped 引用不得误消费其它消息', () => {
  let t = T0;
  const cfg = decideCfg({
    interjectChance: 1, engagedEnabled: true, engagedMax: 4,
    cooldownSec: 0, maxPerHour: 100, burstMax: 100, quietHours: [],
  });
  const d = mkDecider({ cfg, now: () => t, random: () => 0.1 });
  const a = d.check(groupMsg('A1'));
  assert.equal(a.go, true);
  d.forgetMessage('G', 'A1');
  t += 100;
  const b = d.check(groupMsg('B1'));
  assert.equal(b.go, true);
  d.noteReplied('G', { mode: a.mode, text: '回', pendingIds: [a.pendingId] });
  assert.deepEqual(d.snapshot().G.pending.map((p) => p.mid), ['B1'], '不得误消费下一批 pending');
  d.noteSkipped('G', { mode: a.mode, pendingIds: [a.pendingId] });
  assert.deepEqual(d.snapshot().G.pending.map((p) => p.mid), ['B1'], 'skip 也不得误释放下一批');
});

/* ------------------------------------------------------------------ */
/* 049-4 按实际批次结算 pending（#239 P2-7）                            */
/* ------------------------------------------------------------------ */

test('049-4 noteReplied 按 pendingIds 只消费批 A，批 B 的 pending 保留', () => {
  let t = T0;
  const cfg = decideCfg({
    interjectChance: 1, engagedEnabled: true, engagedMax: 4,
    cooldownSec: 0, maxPerHour: 100, burstMax: 100, quietHours: [],
  });
  const d = mkDecider({ cfg, now: () => t, random: () => 0.1 });
  const a = d.check(groupMsg('A1'));
  t += 100;
  const b = d.check(groupMsg('B1'));
  assert.equal(a.go, true);
  assert.equal(b.go, true);
  assert.notEqual(a.pendingId, b.pendingId, '每条 pending 有稳定唯一标识');
  assert.equal(d.snapshot().G.pending.length, 2);

  d.noteReplied('G', { mode: a.mode, text: '回 A', pendingIds: [a.pendingId] });
  const snap = d.snapshot().G;
  assert.deepEqual(snap.pending.map((p) => p.mid), ['B1'], '批 B pending 必须保留');
  assert.equal(snap.botReplyTimes.length, 1);
  assert.equal(d.scenes.context('G', b.sceneId).some((r) => r.bot && r.text === '回 A'), true, '批 A 场景已回填');
});

test('049-4 noteSkipped 按 pendingIds 只释放本批，不动下一批', () => {
  let t = T0;
  const cfg = decideCfg({
    interjectChance: 1, engagedEnabled: true, engagedMax: 4,
    cooldownSec: 0, maxPerHour: 100, burstMax: 100, quietHours: [],
  });
  const d = mkDecider({ cfg, now: () => t, random: () => 0.1 });
  const a = d.check(groupMsg('A1'));
  t += 100;
  const b = d.check(groupMsg('B1'));
  const removed = d.noteSkipped('G', { mode: a.mode, pendingIds: [a.pendingId] });
  assert.equal(removed, 1);
  assert.deepEqual(d.snapshot().G.pending.map((p) => p.mid), ['B1']);
  assert.equal(d.snapshot().G.botReplyTimes.length, 0, 'skip 不记回复次数');
});

test('049-4 同批多条 pending 全部消费并用于 scene deliver/expect', () => {
  let t = T0;
  const cfg = decideCfg({
    interjectChance: 1, engagedEnabled: true, engagedMax: 4,
    cooldownSec: 0, maxPerHour: 100, burstMax: 100, quietHours: [],
  });
  const d = mkDecider({ cfg, now: () => t, random: () => 0.1 });
  const a = d.check(groupMsg('A1', { content: '第一句', mentioned: true }));
  const a2 = d.check(groupMsg('A2', { content: '第二句', mentioned: true }));
  assert.equal(a.go, true);
  assert.equal(a2.go, true);
  const raw = '好的<await-reply user="U1" kind="message"/>';
  d.noteReplied('G', {
    mode: 'must', text: '好的', rawText: raw,
    pendingIds: [a.pendingId, a2.pendingId],
  });
  const snap = d.snapshot().G;
  assert.equal(snap.pending.length, 0, '同批多条全部消费');
  assert.equal(snap.mustTimes.length, 1, '整批只按一次回复计次');
  assert.equal(snap.botReplyTimes.length, 1);
  const rows = d.scenes.context('G', a.sceneId);
  assert.equal(rows.some((r) => r.bot && r.text === '好的'), true);
  t += 1000;
  const follow = d.check(groupMsg('A3', { content: '嗯', mentioned: false }));
  assert.match(String(follow.reason), /等/, 'expect 按同批参与者写入');
});

test('049-4 未传批次标识的旧调用保持按时间口径兼容', () => {
  let t = T0;
  const cfg = decideCfg({
    interjectChance: 1, engagedEnabled: true, engagedMax: 4,
    cooldownSec: 0, maxPerHour: 100, burstMax: 100, quietHours: [],
  });
  const d = mkDecider({ cfg, now: () => t, random: () => 0.1 });
  d.check(groupMsg('A1'));
  t += 100;
  d.check(groupMsg('B1'));
  d.noteReplied('G', { mode: 'interject', text: '回' });
  assert.equal(d.snapshot().G.pending.length, 0, '旧调用消费 ≤now 的全部 pending');
});

/* ------------------------------------------------------------------ */
/* 049-5 合批取整批最高优先级 mode（#239 P2-8）                         */
/* ------------------------------------------------------------------ */

test('049-5 batchOf：must > engaged > interject > 空串，忽略未知值', () => {
  assert.equal(batchOf([{ mode: 'must' }, { mode: '' }]).mode, 'must');
  assert.equal(batchOf([{ mode: '' }, { mode: 'must' }]).mode, 'must');
  assert.equal(batchOf([{ mode: 'interject' }, { mode: 'engaged' }]).mode, 'engaged');
  assert.equal(batchOf([{ mode: 'interject' }, { mode: 'engaged' }, { mode: 'must' }]).mode, 'must');
  assert.equal(batchOf([{ mode: 'none' }, { mode: '' }, {}]).mode, '');
  assert.equal(batchOf([{ mode: 'bogus' }, { mode: 'interject' }]).mode, 'interject');
  assert.equal(batchOf([]).mode, '');
  assert.equal(batchOf([{ mode: 'interject' }]).mode, 'interject');
});

test('049-5 真实链路：首条 @ 触发 must，判定延长期间合入普通消息，整批 mode=must 且 mustTimes +1', async () => {
  let t = T0;
  const cfg = decideCfg({
    interjectChance: 1, cooldownSec: 0, maxPerHour: 100,
    burstMax: 100, quietHours: [], engagedEnabled: true, engagedMax: 4,
  });
  const d = mkDecider({ cfg, now: () => t, random: () => 0.1 });
  let releaseJudge;
  const batches = [];
  const m = createMerger({
    waitSec: 0.05,
    maxSec: 0.5,
    checkCompleteness: true,
    incompleteWaitSec: 0.08,
    judgeFragment: () => new Promise((r) => { releaseJudge = r; }),
    onFlush: (_id, b) => batches.push(b),
  });
  const attach = (evt, verdict) => {
    Object.defineProperty(evt, 'mode', { value: verdict.mode, enumerable: false, configurable: true });
    Object.defineProperty(evt, 'pendingId', { value: verdict.pendingId, enumerable: false, configurable: true });
    return evt;
  };
  const ev1 = { chat: { chatId: 'G', kind: 'group' }, sender: { openid: 'U1', name: '群友' }, msgId: 'x1', content: '在吗', mentioned: true };
  const v1 = d.check(ev1);
  assert.equal(v1.mode, 'must');
  m.add(attach(ev1, v1), { force: true });
  await sleep(10);
  const ev2 = { chat: { chatId: 'G', kind: 'group' }, sender: { openid: 'U1', name: '群友' }, msgId: 'x2', content: '随便补一句' };
  const v2 = d.check(ev2);
  assert.equal(v2.go, true);
  m.add(attach(ev2, v2), { force: false });
  await sleep(10);
  releaseJudge({ incomplete: false, source: 'model' });
  await sleep(60);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].items.length, 2);
  assert.equal(batches[0].mode, 'must', '整批取最高优先级 must');
  assert.deepEqual([...batches[0].pendingIds].sort(), [v1.pendingId, v2.pendingId].sort());
  d.noteReplied('G', { mode: batches[0].mode, text: '好的', pendingIds: batches[0].pendingIds });
  assert.equal(d.snapshot().G.mustTimes.length, 1, 'mustTimes 计一次');
  m.dispose();
});

test('049-5 宿主源码：batchMode 取 batch.mode，pendingIds 透传 noteReplied/noteSkipped', () => {
  const src = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.match(src, /const batchMode = String\(batch\?\.mode \?\? ''\)\.trim\(\);/);
  assert.match(src, /const batchPendingIds = batchPendingIdsOf\(batch\);/);
  assert.match(src, /function batchPendingIdsOf\(batch: any\)/);
  assert.match(src, /attach\('pendingId', verdictPendingId\)/);
  assert.match(src, /roostDecider\.forgetMessage\(chatId, mid\)/);
  assert.match(src, /batch = \{ \.\.\.batch, \.\.\.batchOf\(kept\) \}/, '撤回过滤后按剩余条目重算 mode 等派生字段');
  assert.match(src, /__settleRoostBatch/, '轮末兜底释放本批 pending');
});

/* ------------------------------------------------------------------ */
/* 049-6 qq_send 后续正文更新等待但回复只计一次（#239 P2-9）             */
/* ------------------------------------------------------------------ */

test('049-6 首段 file/card 后第二段正文带标记：计次只 +1，等待期望写入并可续接', () => {
  let t = T0;
  const cfg = decideCfg({ engagedEnabled: true, engagedMax: 4, interjectChance: 0, quietHours: [] });
  const d = mkDecider({ cfg, now: () => t, random: () => 0.1 });
  const first = d.check(groupMsg('m1', { content: '在吗', mentioned: true }));
  assert.equal(first.go, true);
  const raw = '好的<await-reply user="U1" kind="image"/>';
  const sceneId = d.noteReplied('G', {
    text: '', rawText: '', mode: first.mode, pendingIds: [first.pendingId],
  });
  assert.ok(sceneId, '首段成功即结算并落入场景');
  assert.equal(d.snapshot().G.botReplyTimes.length, 1);
  assert.equal(d.snapshot().G.mustTimes.length, 1);

  t += 1000;
  const updated = d.noteReplied('G', {
    text: '好的', rawText: raw, mode: first.mode,
    count: false, sceneId, pendingIds: [first.pendingId],
  });
  assert.equal(updated, sceneId);
  const snap = d.snapshot().G;
  assert.equal(snap.botReplyTimes.length, 1, '后续正文不重复计回复次数');
  assert.equal(snap.mustTimes.length, 1, '后续正文不重复计 mustTimes');
  assert.equal(snap.engagedRun, 0);

  t += 1000;
  const img = d.check(groupMsg('m2', { content: '', attachments: [{ type: 'image' }] }));
  assert.equal(img.kind, 'continue', '等待期望生效，回图可续接');
  assert.match(String(img.reason), /等/);
});

test('049-6 两段都带标记以最后成功正文为准；noteWaitUpdate 为可复用更新入口', () => {
  let t = T0;
  const cfg = decideCfg({ engagedEnabled: true, engagedMax: 4, interjectChance: 0, quietHours: [] });
  const d = mkDecider({ cfg, now: () => t, random: () => 0.1 });
  const first = d.check(groupMsg('m1', { content: '在吗', mentioned: true }));
  const sceneId = d.noteReplied('G', { text: '第一段', rawText: '', mode: first.mode, pendingIds: [first.pendingId] });
  t += 1000;
  d.noteWaitUpdate('G', { text: '先等文字', rawText: '<await-reply user="U1" kind="message"/>', sceneId });
  t += 1000;
  d.noteReplied('G', {
    text: '改成等图', rawText: '<await-reply user="U1" kind="image"/>',
    count: false, sceneId, pendingIds: [first.pendingId],
  });
  assert.equal(d.snapshot().G.botReplyTimes.length, 1);
  t += 1000;
  const textMsg = d.check(groupMsg('m2', { content: '回一句文字' }));
  assert.doesNotMatch(String(textMsg.reason), /等/, '最后成功正文标记为 image，文字消息不按等待续接');
  t += 1000;
  const img = d.check(groupMsg('m3', { content: '', attachments: [{ type: 'image' }] }));
  assert.match(String(img.reason), /等/, 'image 标记对回图生效');
});

test('049-6 首段普通正文后第二段正文带标记同样写入等待', () => {
  let t = T0;
  const cfg = decideCfg({ engagedEnabled: true, engagedMax: 4, interjectChance: 0, quietHours: [] });
  const d = mkDecider({ cfg, now: () => t, random: () => 0.1 });
  const first = d.check(groupMsg('m1', { content: '在吗', mentioned: true }));
  const sceneId = d.noteReplied('G', { text: '第一句', rawText: '', mode: first.mode, pendingIds: [first.pendingId] });
  t += 1000;
  d.noteReplied('G', {
    text: '第二句', rawText: '第二句<await-reply user="U1" kind="image"/>',
    count: false, sceneId, pendingIds: [first.pendingId],
  });
  assert.equal(d.snapshot().G.botReplyTimes.length, 1);
  t += 1000;
  const img = d.check(groupMsg('m2', { content: '', attachments: [{ type: 'image' }] }));
  assert.match(String(img.reason), /等/);
});

test('049-6 显式 sceneId 为空时不回退上一批场景，避免后续正文写错批次', () => {
  let t = T0;
  const cfg = decideCfg({ engagedEnabled: true, engagedMax: 4, interjectChance: 0, quietHours: [] });
  const d = mkDecider({ cfg, now: () => t, random: () => 0.1 });
  const first = d.check(groupMsg('m1', { content: '在吗', mentioned: true }));
  const sceneId = d.noteReplied('G', { text: '先回', rawText: '', mode: first.mode, pendingIds: [first.pendingId] });
  assert.ok(sceneId);
  t += 1000;
  const none = d.noteReplied('G', {
    text: '后续', rawText: '<await-reply user="U1" kind="image"/>',
    count: false, sceneId: '', pendingIds: ['p-none'],
  });
  assert.equal(none, '', '无显式场景不更新');
  t += 1000;
  const img = d.check(groupMsg('m2', { content: '', attachments: [{ type: 'image' }] }));
  assert.doesNotMatch(String(img.reason), /等/, '不得把 expect 写回上一批场景');
});

test('049-6 宿主源码：空正文/失败/dryRun 不更新等待，首段成功后后续 body 才 count:false', () => {
  const src = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /if \(replyNoted\) return;/, '不得再用一刀切拦截后续成功正文');
  assert.match(src, /if \(!replyNoted\) \{\s*replyNoted = true;/, '首次成功只结算一次');
  assert.match(src, /const bodySent = meta\?\.seg === 'body' && meta\?\.dryRun !== true;/);
  assert.match(src, /if \(!bodySent \|\| !bodyOk\) return \{ replyNoted, batchSceneId \};/);
  assert.match(src, /count: false,\s*sceneId: batchSceneId,/);
  assert.match(src, /const isQqSend = String\(extra\?\.requestId \?\? ''\)\.startsWith\('qs-'\);/);
  assert.match(src, /__settleRoostBatch = \(\) => \{/);
  assert.match(src, /\(payload as any\)\.__settleRoostBatch\?\.\(\)/);
});

/* ------------------------------------------------------------------ */
/* 049-3 宿主真实链路：撤回通知同步清判定器 pending                      */
/* ------------------------------------------------------------------ */

async function bootHost() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-049-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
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
  const baseCfg = {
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
      },
    },
    memory: { enabled: true, consolidateChat: 'consolidate' },
    review: { enabled: false },
  };
  writeFileSync(join(data, 'config.json'), JSON.stringify(baseCfg), 'utf8');
  const host = await import(`../src/host.js?decide049=${Date.now()}-${Math.random()}`);
  host.apply(ctx);
  const api = ctx.__roostTest;
  const cleanup = () => {
    for (const c of cleanups) { try { c(); } catch {} }
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  return { api, cleanup };
}

test('049-3 宿主真实链路：撤回通知后判定器 pending 不含被撤回 mid', async () => {
  const b = await bootHost();
  try {
    b.api.poke({
      chat: { chatId: 'G', kind: 'group' },
      sender: { openid: 'u1', name: '群友' },
      content: '',
      msgId: 'm1',
    });
    const before = b.api.decide().G?.pending || [];
    assert.ok(before.some((p) => p.mid === 'm1'), 'poke 触发判定后 pending 含 m1');
    b.api.recall({ chatId: 'G', messageId: 'm1', userId: 'u1' });
    const after = b.api.decide().G?.pending || [];
    assert.equal(after.some((p) => p.mid === 'm1'), false, '撤回后判定器 pending 同步清理');
  } finally {
    b.cleanup();
  }
});
