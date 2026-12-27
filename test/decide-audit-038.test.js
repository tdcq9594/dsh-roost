// 038 · 接话判定核心修复（审查 #237 H1 / M3 / M4 / M5 / M6）回归。
// 覆盖：0 值限流上限视为不限 / 对外静默先解析主人（含别名）再豁免 /
// 统一 mentions 解析（结构化 + CQ/at，@全体 按他人）/ skip 释放 pending 且不记账 /
// 合批按真实触发模式只结算一次 / 已发消息归属独立于 recent 8 环。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createDecider, decideGroupReply, groupBudgetReason, groupBurstReached,
  guestQuietSkip, parseMentions, DEFAULT_POLICY, collectOwnerIds,
} from '../src/roost-decide.js';
import { createActionRunner } from '../src/outbound-actions.js';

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
const group = (chatId = 'G', extra = {}) => ({
  chat: { kind: 'group', chatId },
  sender: { openid: 'U1', name: '群友' },
  msgId: `m-${Math.random()}`,
  content: '随便聊点什么',
  ...extra,
});
const mk = (cfg, opts = {}) => createDecider({
  cfg: () => cfg,
  now: () => T0,
  random: () => 0.1,
  ownerIds: () => [],
  isOwnMessage: null,
  moodChatty: () => 1,
  isMuted: () => false,
  paceOf: () => undefined,
  wakeWordsOf: () => [],
  groupDecide: null,
  isBotSender: () => false,
  ...opts,
});

/* ------------------------------------------------------------------ */
/* 1. 限流上限 0 值 = 不限                                             */
/* ------------------------------------------------------------------ */

test('038-1：maxPerHour / burstMax / mustMaxPerHour 为 0 时不拦截', () => {
  const scene = { kind: 'candidate', reason: '群内公开发言', sceneId: 's1', candidates: [], waitMs: 0, duplicate: false };
  const pol = {
    ...DEFAULT_POLICY, interjectChance: 1, cooldownSec: 0,
    maxPerHour: 0, burstMax: 0, mustMaxPerHour: 0,
  };
  const many = [T0 - 1000, T0 - 2000, T0 - 3000];
  const v = decideGroupReply({
    policy: pol, scene, continuing: false, now: T0, hour: 12, fromOwner: false,
    engagedRun: 0, joined: false, rand: () => 0.1,
    interjectTimes: many, botReplyTimes: many, mustTimes: many,
  });
  assert.equal(v.reply, true);
  assert.equal(v.mode, 'interject');

  const direct = { ...scene, kind: 'direct', reason: '被直接叫到' };
  const m = decideGroupReply({
    policy: pol, scene: direct, continuing: false, now: T0, hour: 12, fromOwner: false,
    engagedRun: 0, joined: false, rand: () => 0.1,
    interjectTimes: [], botReplyTimes: [], mustTimes: many,
  });
  assert.equal(m.reply, true);
  assert.equal(m.mode, 'must');
});

test('038-1：非 0 上限仍正常限流（纯函数 + decider 端到端）', () => {
  const base = { ...DEFAULT_POLICY, interjectChance: 1, cooldownSec: 0 };
  assert.equal(groupBudgetReason('interject', { ...base, maxPerHour: 1 }, [T0], T0), '旁听预算或间隔');
  assert.equal(groupBudgetReason('interject', { ...base, maxPerHour: 0 }, [T0], T0), '');
  assert.equal(groupBurstReached({ ...base, burstMax: 1, burstWindowSec: 120 }, [T0], T0), true);
  assert.equal(groupBurstReached({ ...base, burstMax: 0, burstWindowSec: 120 }, [T0], T0), false);
  assert.equal(groupBudgetReason('must', { ...base, mustMaxPerHour: 1 }, [T0], T0), '本小时被叫次数已达上限');
  assert.equal(groupBudgetReason('must', { ...base, mustMaxPerHour: 0 }, [T0], T0), '');

  const d = mk(decideCfg({ interjectChance: 1, cooldownSec: 0, maxPerHour: 0, burstMax: 0 }));
  const first = d.check(group('G', { msgId: 'z1', content: '普通一句' }));
  assert.equal(first.go, true);
  assert.equal(first.mode, 'interject', 'interjectChance:1 且 0 上限时普通插话能选中');
});

/* ------------------------------------------------------------------ */
/* 2. 对外静默：先解析主人（含 ownerAliases / 主号）再豁免              */
/* ------------------------------------------------------------------ */

test('038-2：guestQuietSkip 第四参对象带主人身份（别名 / 主号）豁免，普通人仍拦', () => {
  const QUIET = { guestQuietFrom: '22:00', guestQuietTo: '07:00' };
  const at = (h) => new Date(2026, 10, 19, h, 0, 0).getTime();
  // 兼容旧 4 参字符串 kind：只看 bucket
  assert.equal(guestQuietSkip(at(23), QUIET, 'owner').skip, false);
  assert.equal(guestQuietSkip(at(23), QUIET, 'member').skip, true);
  // 第四参对象：owner / ownerIds + senderId
  assert.equal(guestQuietSkip(at(23), QUIET, 'member', { kind: 'group', owner: true }).skip, false);
  assert.equal(guestQuietSkip(at(23), QUIET, 'unknown', { kind: 'group', owner: true }).skip, false);
  const owners = ['OWNER', 'ALIAS'];
  assert.equal(
    guestQuietSkip(at(23), QUIET, 'member', { kind: 'group', ownerIds: owners, senderId: 'ALIAS' }).skip,
    false,
    'ownerAliases 第二主人豁免',
  );
  assert.equal(
    guestQuietSkip(at(23), QUIET, 'member', { kind: 'group', ownerIds: owners, senderId: 'OWNER' }).skip,
    false,
    '主号即使 bucket 仍是 member 也豁免',
  );
  assert.equal(
    guestQuietSkip(at(23), QUIET, 'unknown', { kind: 'group', ownerIds: owners, senderId: 'GUEST' }).skip,
    true,
    '角色解析失败（unknown）的普通人不得被误放行',
  );
  assert.equal(guestQuietSkip(at(12), QUIET, 'member', { kind: 'group', ownerIds: owners, senderId: 'ALIAS' }).skip, false);
  assert.equal(guestQuietSkip(at(23), QUIET, 'member', { kind: 'c2c', ownerIds: owners, senderId: 'GUEST' }).skip, false);
});

/* ------------------------------------------------------------------ */
/* 2b. 047 P2-5：全部框架主人（roostOwners 第二人）+ 角色解析顺序        */
/* ------------------------------------------------------------------ */

test('047-2 collectOwnerIds：多来源汇总、去空白去重、异常来源容错', () => {
  const ids = collectOwnerIds(
    () => 'OWNER1',
    () => ['ALIAS', ' OWNER1 ', '', null, 42],
    () => ['OWNER2', '  '],
    () => { throw new Error('roostOwners 读盘失败'); },
    null,
    undefined,
  );
  assert.deepEqual(ids, ['OWNER1', 'ALIAS', '42', 'OWNER2']);
  assert.deepEqual(collectOwnerIds(), []);
  assert.deepEqual(collectOwnerIds('', [], () => { throw new Error('x'); }), []);
});

test('047-2 第二位框架主人静默窗口内 check 放行；普通成员 / unknown 解析失败仍拒', () => {
  const QUIET = { guestQuietFrom: '22:00', guestQuietTo: '07:00' };
  const at = (h) => new Date(2026, 10, 19, h, 0, 0).getTime();
  const owners = collectOwnerIds(() => 'OWNER1', () => ['ALIAS'], () => ['OWNER1', 'OWNER2']);
  assert.deepEqual(owners, ['OWNER1', 'ALIAS', 'OWNER2']);
  const cfg = decideCfg(QUIET);
  const d = mk(cfg, { now: () => at(23), ownerIds: () => owners });

  const second = d.check(group('G', { msgId: 'q1', sender: { openid: 'OWNER2', name: '二主人' }, content: '叫她', mentioned: true }));
  assert.equal(second.go, true, '第二位框架主人（roostOwners 第二人）窗口内不得被拒');
  assert.notEqual(second.reason, '对外静默窗口');
  assert.equal(second.mode, 'must');

  const alias = d.check(group('G', { msgId: 'q2', sender: { openid: 'ALIAS', name: '别名' }, content: '叫她', mentioned: true }));
  assert.equal(alias.go, true, 'ownerAliases 仍豁免');

  const guest = d.check(group('G', { msgId: 'q3', sender: { openid: 'GUEST', name: '群友' }, content: '叫她', mentioned: true }));
  assert.equal(guest.go, false, '普通成员仍拦');
  assert.equal(guest.reason, '对外静默窗口');

  const unknown = d.check(group('G', {
    msgId: 'q4', sender: { openid: 'UNKNOWN_USER', bucket: 'unknown', name: '未知' }, content: '叫她', mentioned: true,
  }));
  assert.equal(unknown.go, false, 'roles.resolve 失败/unknown 的非主人不得误放行');
  assert.equal(unknown.reason, '对外静默窗口');

  // check() 同步入口已带 bucket==='owner' 时仍直接豁免（即使不在 ownerIds 列表）
  const bucketOwner = d.check(group('G', {
    msgId: 'q5', sender: { openid: 'FRAMEWORK_OWNER', bucket: 'owner', name: '框架主人' }, content: '叫她', mentioned: true,
  }));
  assert.equal(bucketOwner.go, true, '已解析 bucket=owner 的发送者仍豁免');

  // guestQuietSkip 同口径：第二主人豁免 / unknown 非主人拦
  assert.equal(guestQuietSkip(at(23), QUIET, 'member', { kind: 'group', ownerIds: owners, senderId: 'OWNER2' }).skip, false);
  assert.equal(guestQuietSkip(at(23), QUIET, 'unknown', { kind: 'group', ownerIds: owners, senderId: 'GUEST' }).skip, true);
  assert.equal(guestQuietSkip(at(23), QUIET, 'unknown', { kind: 'group', ownerIds: owners, senderId: 'OWNER2' }).skip, false);
});

test('047-2 host 接线：createDecider ownerIds 与静默早退均汇总 ownerId + ownerAliases + roostOwners', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.match(src, /const allOwnerIds = \(\) => collectOwnerIds\(/, 'host 汇总主人集合 helper');
  assert.match(src, /setup\?\.roostOwners/, '纳入全部框架主人（roostOwners）');
  assert.match(src, /ownerIds: \(\) => allOwnerIds\(\)/, 'createDecider ownerIds 使用完整主人集合');
  assert.match(src, /const quietOwnerIds = allOwnerIds\(\)/, '静默早退使用完整主人集合');
  assert.match(src, /Array\.isArray\(cfg\.ownerAliases\) \? cfg\.ownerAliases : \[\]/, 'ownerAliases 仍参与汇总');
  assert.match(src, /payload\.sender\.bucket = 'owner'/, 'ownerAliases 提升逻辑保留');
});

/* ------------------------------------------------------------------ */
/* 3. 统一 mentions：ignoreAtOthers 开启时 @ 他人 + 唤醒词不得必回      */
/* ------------------------------------------------------------------ */

test('038-3：仅 @ 他人 + 唤醒词不触发（结构化 mentions 与 CQ 两种输入）', () => {
  const cfg = decideCfg({ ignoreAtOthers: true }, { wakeWords: ['米饭'] });
  const structured = mk(cfg).check(group('G', {
    content: '米饭好香', mentions: [{ id: 'U2', name: '别人' }],
  }));
  assert.equal(structured.go, false);
  assert.equal(structured.observe, true);
  const cq = mk(cfg).check(group('G', { content: '[CQ:at,qq=U2] 米饭好香' }));
  assert.equal(cq.go, false);
  assert.equal(cq.observe, true);
  const atTag = mk(cfg).check(group('G', { content: '<@U2> 米饭好香' }));
  assert.equal(atTag.go, false);
  assert.equal(atTag.observe, true);
});

test('038-3：@ 他人 + @ 机器人触发；@ 全体按他人；ignoreAtOthers=false 唤醒词仍触发', () => {
  const cfg = decideCfg({ ignoreAtOthers: true }, { wakeWords: ['米饭'] });
  const both = mk(cfg).check(group('G', {
    content: '米饭好香', mentions: [{ id: 'U2' }], mentioned: true,
  }));
  assert.equal(both.go, true);
  assert.equal(both.mode, 'must');

  const selfByFlag = mk(cfg).check(group('G', {
    content: '米饭好香', mentions: [{ id: 'BOT', is_you: true }],
  }));
  assert.equal(selfByFlag.go, true, '结构化 is_you 识别为 @ 机器人');
  assert.equal(selfByFlag.mode, 'must');

  const all = mk(cfg).check(group('G', { content: '米饭好香', mentions: [{ id: 'all' }] }));
  assert.equal(all.go, false, '@全体按他人，唤醒词被忽略');
  assert.equal(all.observe, true);
  const allCq = mk(cfg).check(group('G', { content: '[CQ:at,qq=all] 米饭好香' }));
  assert.equal(allCq.go, false);

  const off = mk(decideCfg({ ignoreAtOthers: false }, { wakeWords: ['米饭'] }))
    .check(group('G', { content: '米饭好香', mentions: [{ id: 'U2' }] }));
  assert.equal(off.go, true);
  assert.equal(off.mode, 'must');

  const parsed = parseMentions({ mentions: [{ id: 'U2' }, { id: 'BOT', is_you: true }] }, '');
  assert.deepEqual(parsed, { mentioned: true, atOthers: true, atIds: ['U2'] });
  const allParsed = parseMentions({ mentions: [{ id: 'all' }] }, '');
  assert.equal(allParsed.atOthers, true);
  assert.equal(allParsed.mentioned, false);
});

/* ------------------------------------------------------------------ */
/* 4. skip 释放 pending；合批按真实触发模式只结算一次                    */
/* ------------------------------------------------------------------ */

test('038-4：noteSkipped 释放 pending、不增计数、后续不按连聊处理', () => {
  let t = T0;
  const cfg = decideCfg({
    interjectChance: 1, engagedEnabled: true, engagedMax: 4,
    cooldownSec: 0, maxPerHour: 100, burstMax: 100,
  });
  const d = mk(cfg, { now: () => t });
  const first = d.check(group('G', { msgId: 'k1', content: '第一句', mentioned: true }));
  assert.equal(first.go, true);
  assert.equal(first.mode, 'must');
  assert.equal(d.snapshot().G.pending.length, 1);
  const removed = d.noteSkipped('G');
  assert.equal(removed, 1);
  const snap = d.snapshot().G;
  assert.equal(snap.pending.length, 0, 'skip 后 pending 释放');
  assert.equal(snap.mustTimes.length, 0);
  assert.equal(snap.interjectTimes.length, 0);
  assert.equal(snap.botReplyTimes.length, 0);
  assert.equal(snap.engagedRun, 0);

  t += 1000;
  const second = d.check(group('G', { msgId: 'k2', content: '第二句' }));
  assert.equal(second.go, true);
  assert.equal(second.mode, 'interject', 'skip 后同场景不再算 continuing/engaged');
});

test('038-4：合批按显式真实 mode 只结算一次，不按 stale pending 错算', () => {
  let t = T0;
  const cfg = decideCfg({ interjectChance: 1, cooldownSec: 0, maxPerHour: 100, burstMax: 100 });
  const d = mk(cfg, { now: () => t });
  const a = d.check(group('G', { msgId: 'b1', content: '先插一句' }));
  assert.equal(a.go, true);
  assert.equal(a.mode, 'interject');
  t += 100;
  const b = d.check(group('G', { msgId: 'b2', content: '再叫她', mentioned: true }));
  assert.equal(b.go, true);
  assert.equal(b.mode, 'must');
  assert.equal(d.snapshot().G.pending.length, 2);

  // 实际发出的是这次必回：只记 must 一次，不记 interject，pending 一并消费
  d.noteReplied('G', { mode: 'must', text: '好的' });
  const snap = d.snapshot().G;
  assert.equal(snap.mustTimes.length, 1);
  assert.equal(snap.interjectTimes.length, 0);
  assert.equal(snap.botReplyTimes.length, 1);
  assert.equal(snap.engagedRun, 0);
  assert.equal(snap.pending.length, 0);

  // 合批里多条 engaged 触发按一次回复结算
  t += 1000;
  const e = d.check(group('G', { msgId: 'b3', content: '续一句' }));
  assert.equal(e.go, true);
  d.noteReplied('G', { mode: e.mode, text: '嗯' });
  assert.equal(d.snapshot().G.botReplyTimes.length, 2);
});

test('038-4：宿主发送侧接线（onSent 只结算一次 / skip 释放 / 真实 mode）', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.match(src, /if \(!replyNoted\) \{\s*replyNoted = true;/, 'onSent 首次成功只结算一次');
  assert.match(src, /const bodySent = meta\?\.seg === 'body' && meta\?\.dryRun !== true;/, '后续仅正文成功段更新等待');
  assert.match(src, /roostDecider\.noteReplied\(chatId, \{\s*text: strippedText,\s*mode: batchMode,\s*rawText: bodySent && bodyOk \? rawText : '',\s*pendingIds: batchPendingIds,/, '首次成功带真实模式、原始文本与批次标识');
  assert.match(src, /if \(!bodySent \|\| !bodyOk\) return \{ replyNoted, batchSceneId \};\s*roostDecider\.noteReplied\(chatId, \{\s*text: strippedText,\s*mode: batchMode,\s*rawText,\s*count: false,\s*sceneId: batchSceneId,\s*pendingIds: batchPendingIds,/, '后续正文段只更新等待（count:false），不重复计次');
  assert.match(src, /roostDecider\.noteSkipped\(chatId, \{ mode: batchMode, pendingIds: batchPendingIds \}\)/);
  assert.match(src, /if \(r\?\.sent !== true && !replyNoted\)/);
  assert.match(src, /outActions\.isOwnSent\(String\(chatId \?\? ''\), id\)/);
  assert.match(src, /quietIsOwner/);
});

/* ------------------------------------------------------------------ */
/* 5. 已发消息归属独立于 recent 8 环                                    */
/* ------------------------------------------------------------------ */

function fakeChannel() {
  const calls = [];
  let seq = 0;
  return {
    calls,
    async send(p) { calls.push(['send', p]); seq += 1; return { ok: true, id: `own-${seq}` }; },
    async sendFile(p) { calls.push(['file', p]); seq += 1; return { ok: true, id: `file-${seq}` }; },
    async uploadMarkdownImage() { return { url: 'qqbot-media://abc', imageId: 'img1' }; },
  };
}

test('038-5：连续发 >8 条后引用第 1 条仍识别 quotedBot；会话隔离；有界', async () => {
  const ch = fakeChannel();
  const run = createActionRunner({ channel: () => ch, log: () => {} });
  const ids = [];
  for (let i = 0; i < 10; i += 1) {
    const r = await run({ text: `第 ${i + 1} 句`, target: 'c1' });
    ids.push(r.id);
  }
  assert.equal(run.recentSentOf('c1').length, 8, '展示/撤回环仍只留 8 条');
  assert.equal(run.recentSentOf('c1').some((x) => x.id === ids[0]), false);
  assert.equal(run.isOwnSent('c1', ids[0]), true, '第 1 条仍属于自己');
  assert.equal(run.isOwnSent('c1', 'foreign'), false, '别人消息不误判');
  assert.equal(run.isOwnSent('c2', ids[0]), false, '不同会话隔离');

  const cfg = decideCfg();
  const d = mk(cfg, { isOwnMessage: (chatId, id) => run.isOwnSent(chatId, id) });
  const q = d.check(group('c1', { content: '你刚说的啥', replyTo: ids[0] }));
  assert.equal(q.go, true, '引用第 1 条仍触发 quotedBot');
  assert.equal(q.mode, 'must');
  const other = d.check(group('c1', { content: '别人说的', replyTo: 'foreign', msgId: 'm-other' }));
  assert.equal(other.go, false, '引用别人不误判');
});

test('038-5：归属记录有界（每会话 256，丢最旧）且 noteSent 也登记', async () => {
  const ch = fakeChannel();
  const run = createActionRunner({ channel: () => ch, log: () => {} });
  for (let i = 0; i < 270; i += 1) await run({ text: `x${i}`, target: 'big' });
  assert.equal(run.isOwnSent('big', 'own-1'), false, '超过容量后最旧被淘汰');
  assert.equal(run.isOwnSent('big', 'own-270'), true);
  assert.equal(run.noteSent('c9', { id: 'pro-1', text: '主动' }), true);
  assert.equal(run.isOwnSent('c9', 'pro-1'), true);
});
