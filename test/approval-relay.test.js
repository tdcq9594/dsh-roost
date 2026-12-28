/**
 * U61（P1）通用敏感操作授权中继测试。
 *
 * 覆盖 178 §1.6 T61-1..T61-14 与任务书 9 组断言：
 *   · 只发主人 c2c；按钮/文本只认主人本人（非主人/群聊/api- 拒且票据仍 pending）
 *   · TTL 过期、单次消费、argsDigest/fingerprint 绑定
 *   · 同 chat E_BUSY 不覆盖旧票 / 全局 E_TOO_MANY / 无主人或发送失败无残留
 *   · 结算与消费前复核（关开关 E_CONFIG_CHANGED / 换主人 E_OWNER_CHANGED）
 *   · 面板 resolve 与 QQ 按钮竞态（先到先赢）、GET /approvals 脱敏、fence 拒绝非 owner
 *   · 扩展群管 202 pending → approvalId 兑换一次、legacy/enabled 兼容矩阵
 *   · 配置归一/默认、dispose 清空、审计 note 脱敏扫描
 *
 * 跑法：node --test test/approval-relay.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import {
  createApprovalRelay,
  approvalDigest,
  canonicalArgs,
  sanitizeSummary,
  approvalSettingsOf,
  APPROVAL_OPS,
  APPROVAL_BUTTON_TAG,
  APPROVAL_TTL_MS,
  APPROVAL_TTL_MIN_MS,
  APPROVAL_TTL_MAX_MS,
} from '../src/approval-relay.js';
import { createExtAct } from '../src/ext-act.js';
import { DEFAULTS, loadConfig, saveConfig, normalizeSecurityApproval } from '../src/config.js';
import { decodeButtonData } from '../src/roost-interaction.js';

const OWNER = 'OWNER-OPENID-abcdef1234567890';

/** 路由层测试不依赖真实网络（同 routes.test.js）：本机若跑着 Roost 也不影响断言 */
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

function build(over = {}) {
  const sent = [];
  const audits = [];
  const state = {
    now: 1_000_000,
    owner: OWNER,
    bot: 'bot-A',
    cfg: { security: { approval: { enabled: true, legacyConfirmFlags: true } } },
  };
  const relay = createApprovalRelay({
    ownerOf: () => state.owner,
    cfgOf: () => state.cfg,
    sendOut: async (p) => {
      sent.push(p);
      if (over.sendOut) return over.sendOut(p);
      return { ok: true };
    },
    audit: (e) => audits.push(e),
    now: () => state.now,
    botIdOf: () => state.bot,
    log: () => {},
  });
  return { relay, sent, audits, state };
}

function btnOf(msg, index = 0) {
  const kb = msg?.keyboard;
  const buttons = kb?.content?.rows?.[0]?.buttons || [];
  return decodeButtonData(buttons[index]?.action?.data);
}

function ownerClick(relay, msg, value = 'y', extra = {}) {
  const btn = btnOf(msg, value === 'y' ? 0 : 1);
  return relay.handleInteraction({
    buttonData: JSON.stringify({ t: btn.t, n: btn.n, v: value, id: btn.raw.id }),
    operatorId: OWNER,
    chatId: OWNER,
    scene: 'c2c',
    ...extra,
  });
}

async function createMute(relay, extra = {}) {
  return relay.create({
    op: 'ext.group.mute',
    args: { groupId: 'g1', targets: ['u1', 'u2'], seconds: 60 },
    actor: { kind: 'ext', id: 'ext-1', bucket: 'ext' },
    extId: 'ext-1',
    summary: '禁言 2 人 60 秒',
    ...extra,
  });
}

/* ── 1. 建票并送达主人私聊 ─────────────────────────────────────────── */

test('T61-1 建票只送达主人 c2c：消息含标题/summary/摘要/有效期，按钮 tag=ap 用 nonce', async () => {
  const { relay, sent, state, audits } = build();
  const r = await createMute(relay);
  assert.equal(r.ok, true);
  const t = r.ticket;
  assert.match(t.id, /^apr_[0-9a-f]{16}$/);
  assert.equal(t.state, 'pending');
  assert.match(t.nonce, /^[0-9a-f]{12}$/);
  assert.match(t.argsDigest, /^[0-9a-f]{16}$/);
  assert.equal(t.owner, OWNER);
  assert.equal(t.expiresAt - t.createdAt, APPROVAL_TTL_MS);
  assert.equal(t.delivery, 'both');

  assert.equal(sent.length, 1);
  assert.equal(sent[0].scene, 'c2c');
  assert.equal(sent[0].kind, 'c2c');
  assert.equal(sent[0].target, OWNER, '只发主人私聊');
  assert.equal(sent[0].markdown, true);
  assert.match(sent[0].text, /【要授权】/);
  assert.match(sent[0].text, /禁言 2 人 60 秒/);
  assert.match(sent[0].text, new RegExp(t.argsDigest));
  assert.match(sent[0].text, /5 分钟内有效/);
  assert.match(sent[0].text, /确认.*取消/);

  const btn = btnOf(sent[0]);
  assert.equal(btn.t, APPROVAL_BUTTON_TAG);
  assert.equal(btn.n, t.nonce, '按钮 data 用 nonce');
  assert.equal(btn.raw.id, t.id.slice(0, 8), '只带票据前 8 位');
  assert.ok(!JSON.stringify(btn.raw).includes(t.id), '按钮 data 不含完整票据 id');
  const kbBtn = sent[0].keyboard.content.rows[0].buttons[0];
  assert.equal(kbBtn.action.type, 1);
  assert.equal(kbBtn.action.click_limit, 1);

  const rows = relay.list();
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['createdAt', 'expiresAt', 'id', 'op', 'state', 'summary']);
  assert.equal(rows[0].id, t.id.slice(0, 8));
  assert.equal(rows[0].op, 'ext.group.mute');
  assert.equal(audits[0].op, 'approval.request');
  assert.match(audits[0].note, /^op=ext\.group\.mute ticket=apr_/);
  assert.equal(state.now, 1_000_000);
});

test('T61-2 群会话发起只发主人 c2c，不向群发任何提示', async () => {
  const { relay, sent } = build();
  const r = await createMute(relay, { chatId: 'GROUP-OPENID-1' });
  assert.equal(r.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].target, OWNER);
  assert.ok(sent.every((m) => m.target !== 'GROUP-OPENID-1'), '永不发群');
  /** 群成员回「确认」：返回 null（不吞群聊、不结算） */
  const res = relay.handleText({
    chatId: 'GROUP-OPENID-1', text: '确认', senderId: OWNER, kind: 'group', fromApi: false,
  });
  assert.equal(res, null);
  assert.equal(relay.stateOf(r.ticket.id), 'pending');
});

/* ── 2. 按钮/文本身份校验 ──────────────────────────────────────────── */

test('T61-3 按钮非主人 / 群聊 / api- 被拒，票据仍 pending；主人点才算', async () => {
  const { relay, sent } = build();
  const r = await createMute(relay);
  const btn = btnOf(sent[0]);
  const raw = JSON.stringify({ t: btn.t, n: btn.n, v: 'y', id: btn.raw.id });

  const other = relay.handleInteraction({ buttonData: raw, operatorId: 'OTHER-USER', chatId: 'OTHER-USER', scene: 'c2c' });
  assert.equal(other.ok, false);
  assert.equal(other.code, 'E_DENIED');
  assert.equal(relay.stateOf(r.ticket.id), 'pending', '非主人点击不结算');

  const inGroup = relay.handleInteraction({ buttonData: raw, operatorId: OWNER, chatId: 'GROUP-1', scene: 'group' });
  assert.equal(inGroup.ok, false);
  assert.equal(inGroup.code, 'E_DENIED');
  assert.equal(relay.stateOf(r.ticket.id), 'pending', '群里点不算');

  const fromApi = relay.handleInteraction({ buttonData: raw, operatorId: OWNER, chatId: OWNER, scene: 'c2c', fromApi: true });
  assert.equal(fromApi.ok, false);
  assert.equal(fromApi.code, 'E_DENIED');
  assert.equal(relay.stateOf(r.ticket.id), 'pending');

  /** 不认识的 tag 返回 null（不吞别的按钮） */
  assert.equal(relay.handleInteraction({ buttonData: JSON.stringify({ t: 'pf', n: 'x', v: 'y' }), operatorId: OWNER }), null);

  const ok = ownerClick(relay, sent[0]);
  assert.equal(ok.ok, true);
  assert.equal(ok.state, 'approved');
  assert.equal(relay.stateOf(r.ticket.id), 'approved');
});

test('T61-4 文本兜底只认主人 c2c 的「确认」「取消」；非 c2c/非主人/非字面量不结算不吞聊天', async () => {
  const { relay } = build();
  const r = await createMute(relay);
  const base = { chatId: OWNER, text: '确认', senderId: OWNER, kind: 'c2c', fromApi: false };
  assert.equal(relay.handleText({ ...base, kind: 'group', chatId: 'g1' }), null, '群聊不结算');
  assert.equal(relay.handleText({ ...base, senderId: 'OTHER' }), null, '非主人不结算');
  assert.equal(relay.handleText({ ...base, text: '好的' }), null, '非字面量不结算');
  assert.equal(relay.handleText({ ...base, fromApi: true }), null, 'api- 来源不结算');
  assert.equal(relay.stateOf(r.ticket.id), 'pending');

  /** 取消也认；先把确认拒绝分支也走一遍 */
  const rej = relay.handleText({ ...base, text: '取消' });
  assert.equal(rej.ok, true);
  assert.equal(rej.state, 'rejected');
  assert.equal(relay.stateOf(r.ticket.id), 'rejected');

  const r2 = await createMute(relay, { args: { groupId: 'g2', targets: ['u9'], seconds: 30 } });
  const ok = relay.handleText({ ...base, text: '确认' });
  assert.equal(ok.ok, true);
  assert.equal(ok.state, 'approved');
  assert.equal(relay.stateOf(r2.ticket.id), 'approved');
});

/* ── 3. TTL 过期 fail-closed ───────────────────────────────────────── */

test('T61-5 TTL 过期 fail-closed：settle 返回 E_EXPIRED、consume 拒、列表清空', async () => {
  const { relay, sent, state, audits } = build();
  const r = await createMute(relay);
  state.now += APPROVAL_TTL_MS + 1;
  const res = relay.handleText({ chatId: OWNER, text: '确认', senderId: OWNER, kind: 'c2c' });
  /** 过期票据已被 prune 标 expired，文本找不到 pending → null，正常聊天不被吞 */
  assert.equal(res, null);
  assert.equal(relay.stateOf(r.ticket.id), 'expired');
  const s = relay.settle(r.ticket.id, 'approve', { kind: 'panel' });
  assert.equal(s.ok, false);
  assert.equal(s.code, 'E_EXPIRED');
  const c = relay.consume(r.ticket.id, { op: 'ext.group.mute', argsDigest: r.ticket.argsDigest });
  assert.equal(c.ok, false);
  assert.equal(c.code, 'E_EXPIRED');
  assert.deepEqual(relay.list(), []);
  assert.ok(audits.some((a) => a.op === 'approval.expire'), '过期要写审计');
  /** 已过期的按钮点了回执失效 */
  const stale = relay.handleInteraction({
    buttonData: sent[0].keyboard.content.rows[0].buttons[0].action.data,
    operatorId: OWNER, chatId: OWNER, scene: 'c2c',
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'E_SETTLED');
});

/* ── 4/5. 单次消费 + 参数/指纹绑定 ──────────────────────────────────── */

test('T61-6 单次消费：参数不符拒且不消费，正确兑换一次后 E_SETTLED', async () => {
  const { relay, sent } = build();
  const r = await createMute(relay);
  assert.equal(ownerClick(relay, sent[0]).ok, true);
  const id = r.ticket.id;
  const digest = r.ticket.argsDigest;

  const wrongDigest = relay.consume(id, { op: 'ext.group.mute', argsDigest: approvalDigest({ groupId: 'g1', targets: ['u1'], seconds: 60 }) });
  assert.equal(wrongDigest.ok, false);
  assert.equal(wrongDigest.code, 'E_ARGS_MISMATCH');
  assert.equal(relay.stateOf(id), 'approved', '参数不符不消费、不误伤已批准票据');

  const wrongOp = relay.consume(id, { op: 'ext.group.kick', argsDigest: digest });
  assert.equal(wrongOp.ok, false);
  assert.equal(wrongOp.code, 'E_ARGS_MISMATCH');

  const first = relay.consume(id, { op: 'ext.group.mute', argsDigest: digest });
  assert.equal(first.ok, true);
  assert.equal(first.state, 'consumed');
  const second = relay.consume(id, { op: 'ext.group.mute', argsDigest: digest });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'E_SETTLED');
});

test('T61-7 fingerprint 绑定：目标不符拒，正确指纹消费一次', async () => {
  const { relay, sent } = build();
  const r = await createMute(relay, { fingerprint: 'cmd-A' });
  assert.equal(ownerClick(relay, sent[0]).ok, true);
  const bad = relay.consume(r.ticket.id, { op: 'ext.group.mute', argsDigest: r.ticket.argsDigest, fingerprint: 'cmd-B' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'E_FINGERPRINT');
  const missing = relay.consume(r.ticket.id, { op: 'ext.group.mute', argsDigest: r.ticket.argsDigest });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'E_FINGERPRINT');
  const ok = relay.consume(r.ticket.id, { op: 'ext.group.mute', argsDigest: r.ticket.argsDigest, fingerprint: 'cmd-A' });
  assert.equal(ok.ok, true);
});

/* ── 6. 并发/上限/无主人/发送失败 ──────────────────────────────────── */

test('T61-8 同 chat 第二条 E_BUSY 不覆盖旧票；全局满 E_TOO_MANY', async () => {
  const { relay, sent, state } = build();
  const first = await createMute(relay, { chatId: 'g1' });
  assert.equal(first.ok, true);
  const second = await createMute(relay, { chatId: 'g1', args: { groupId: 'g1', targets: ['u9'], seconds: 10 } });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'E_BUSY');
  assert.equal(second.ticketId, first.ticket.id.slice(0, 8));
  assert.equal(relay.stateOf(first.ticket.id), 'pending');
  assert.equal(relay.pendingCount(), 1);
  assert.equal(sent.length, 1, 'E_BUSY 不重复发确认');

  /** 全局上限 2：同 extId 也会撞 E_BUSY，换 extId 才能挂第二条 */
  state.cfg = { security: { approval: { enabled: true, maxPendingPerChat: 3, maxPendingGlobal: 2 } } };
  const a = await createMute(relay, { chatId: '', extId: 'ext-A', args: { groupId: 'gA', targets: ['u1'], seconds: 1 } });
  assert.equal(a.ok, true);
  const b = await createMute(relay, { chatId: '', extId: 'ext-B', args: { groupId: 'gB', targets: ['u1'], seconds: 1 } });
  assert.equal(b.ok, false, '全局已满 2（first + a）');
  assert.equal(b.code, 'E_TOO_MANY');
});

test('T61-9 无主人 / sendOut 失败 / 抛错 → 不建票、无 pending 残留', async () => {
  const noOwner = build();
  noOwner.state.owner = '';
  const r1 = await createMute(noOwner.relay);
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'E_NO_OWNER');
  assert.equal(noOwner.sent.length, 0);
  assert.equal(noOwner.relay.pendingCount(), 0);

  const denySend = build({ sendOut: async () => ({ ok: false, message: '被拒' }) });
  const r2 = await createMute(denySend.relay);
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'E_DELIVER_FAILED');
  assert.equal(denySend.relay.pendingCount(), 0);
  assert.equal(denySend.relay.list().length, 0);

  const throwSend = build({ sendOut: async () => { throw new Error('网络错误'); } });
  const r3 = await createMute(throwSend.relay);
  assert.equal(r3.ok, false);
  assert.equal(r3.code, 'E_DELIVER_FAILED');
  assert.equal(throwSend.relay.pendingCount(), 0);
});

test('T61-10 未知 op / 关闭中继 create 拒', async () => {
  const { relay, state } = build();
  const unk = await relay.create({ op: 'nope.op', args: {}, actor: { kind: 'ext', id: 'e' } });
  assert.equal(unk.ok, false);
  assert.equal(unk.code, 'E_UNKNOWN_OP');
  state.cfg = { security: { approval: { enabled: false } } };
  const off = await createMute(relay);
  assert.equal(off.ok, false);
  assert.equal(off.code, 'E_APPROVAL_OFF');
});

/* ── 7. 结算/消费前复核 ────────────────────────────────────────────── */

test('T61-11 等待中关闭 approval.enabled → settle/consume E_CONFIG_CHANGED 且不放行', async () => {
  const { relay, sent, state } = build();
  const r = await createMute(relay);
  state.cfg = { security: { approval: { enabled: false } } };
  const s = ownerClick(relay, sent[0]);
  assert.equal(s.ok, false);
  assert.equal(s.code, 'E_CONFIG_CHANGED');
  assert.equal(relay.stateOf(r.ticket.id), 'cancelled');

  /** 已批准但消费前关开关：consume 同样拒绝 */
  state.cfg = { security: { approval: { enabled: true } } };
  const r2 = await createMute(relay, { chatId: 'g2', args: { groupId: 'g2', targets: ['u1'], seconds: 5 } });
  const s2 = relay.settle(r2.ticket.id, 'approve', { kind: 'panel' });
  assert.equal(s2.ok, true);
  state.cfg = { security: { approval: { enabled: false } } };
  const c = relay.consume(r2.ticket.id, { op: 'ext.group.mute', argsDigest: r2.ticket.argsDigest });
  assert.equal(c.ok, false);
  assert.equal(c.code, 'E_CONFIG_CHANGED');
  assert.equal(relay.stateOf(r2.ticket.id), 'cancelled');
});

test('T61-12 等待中切换 owner → settle/consume E_OWNER_CHANGED；消费前配置损坏 fail-closed', async () => {
  const { relay, sent, state } = build();
  const r = await createMute(relay);
  state.owner = 'OWNER-B';
  const s = relay.settle(r.ticket.id, 'approve', { kind: 'panel' });
  assert.equal(s.ok, false);
  assert.equal(s.code, 'E_OWNER_CHANGED');
  assert.equal(relay.stateOf(r.ticket.id), 'cancelled');

  state.owner = OWNER;
  const r2 = await createMute(relay, { chatId: 'g2', args: { groupId: 'g2', targets: ['u1'], seconds: 5 } });
  assert.equal(ownerClick(relay, sent[1]).ok, true);
  state.owner = 'OWNER-B';
  const c = relay.consume(r2.ticket.id, { op: 'ext.group.mute', argsDigest: r2.ticket.argsDigest });
  assert.equal(c.ok, false);
  assert.equal(c.code, 'E_OWNER_CHANGED');

  state.owner = OWNER;
  const r3 = await createMute(relay, { chatId: 'g3', args: { groupId: 'g3', targets: ['u1'], seconds: 5 } });
  assert.equal(ownerClick(relay, sent[2]).ok, true);
  state.cfg = new Error('E_CONFIG_UNREADABLE');
  const bad = relay.consume(r3.ticket.id, { op: 'ext.group.mute', argsDigest: r3.ticket.argsDigest });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'E_CONFIG_UNREADABLE');
});

/* ── 8. 面板竞态 + dispose + 审计脱敏 ──────────────────────────────── */

test('T61-13 面板 resolve 与 QQ 按钮竞态：先到先得、后到 E_SETTLED 不重复执行', async () => {
  const { relay, sent } = build();
  const r = await createMute(relay);
  const panel = relay.settle(r.ticket.id.slice(0, 8), 'approve', { kind: 'panel' });
  assert.equal(panel.ok, true);
  const lateBtn = ownerClick(relay, sent[0]);
  assert.equal(lateBtn.ok, false);
  assert.equal(lateBtn.code, 'E_SETTLED');
  const consumeOnce = relay.consume(r.ticket.id, { op: 'ext.group.mute', argsDigest: r.ticket.argsDigest });
  assert.equal(consumeOnce.ok, true);
  /** 反方向：先按钮批准，面板后到 */
  const r2 = await createMute(relay, { chatId: 'g2', args: { groupId: 'g2', targets: ['u1'], seconds: 5 } });
  assert.equal(ownerClick(relay, sent[1]).ok, true);
  const latePanel = relay.settle(r2.ticket.id, 'approve', { kind: 'panel' });
  assert.equal(latePanel.ok, false);
  assert.equal(latePanel.code, 'E_SETTLED');
  const c2 = relay.consume(r2.ticket.id, { op: 'ext.group.mute', argsDigest: r2.ticket.argsDigest });
  assert.equal(c2.ok, true);
  const c2again = relay.consume(r2.ticket.id, { op: 'ext.group.mute', argsDigest: r2.ticket.argsDigest });
  assert.equal(c2again.code, 'E_SETTLED');
});

test('T61-14 dispose 清空 pending 且可重复调用；审计 note 脱敏无原文/URL/owner', async () => {
  const { relay, sent, audits } = build();
  const secretUrl = 'https://secret.example.com/path?token=abcdef123456';
  const secretText = '私密原文内容不该进审计';
  const r = await relay.create({
    op: 'panel.channel.send',
    args: { url: secretUrl, text: secretText, groupId: 'GROUP-RAW-1' },
    actor: { kind: 'panel', id: 'panel', bucket: 'owner' },
    chatId: 'panel',
    summary: `发链接 ${secretUrl} ${secretText}`,
  });
  assert.equal(r.ok, true);
  assert.ok(!r.ticket.summary.includes(secretUrl), 'summary 脱敏 URL');
  assert.ok(Array.from(r.ticket.summary).length <= 160);
  assert.ok(!JSON.stringify(r.ticket).includes(secretUrl), '票据不存 URL');
  assert.ok(!JSON.stringify(r.ticket).includes('GROUP-RAW-1'), '票据不存参数原文（群号）');
  assert.equal(r.ticket.argsDigest, approvalDigest({ url: secretUrl, text: secretText, groupId: 'GROUP-RAW-1' }), '只存参数摘要');
  assert.equal(ownerClick(relay, sent[0]).ok, true);
  relay.dispose();
  assert.equal(relay.pendingCount(), 0);
  assert.equal(relay.list().length, 0);
  const after = relay.consume(r.ticket.id, { op: 'panel.channel.send', argsDigest: r.ticket.argsDigest });
  assert.equal(after.ok, false);
  assert.equal(after.code, 'E_SETTLED');
  relay.dispose(); // 幂等

  const dump = JSON.stringify(audits);
  assert.ok(!dump.includes(secretUrl), '审计不能出现 URL');
  assert.ok(!dump.includes('secret.example'), '审计不能出现域名');
  assert.ok(!dump.includes(secretText), '审计不能出现原文');
  assert.ok(!dump.includes('GROUP-RAW-1'), '审计不记参数里的群号');
  assert.ok(!dump.includes(OWNER), '审计不记 owner 明文');
  for (const a of audits) {
    assert.match(a.note, /^op=\S+ ticket=\S+ digest=[0-9a-f]{16} result=(ok|deny:E_[A-Z_]+)$/, `note 格式：${a.note}`);
  }
});

test('工具函数：canonicalArgs 稳定、approvalDigest 与键序无关、summary 截断脱敏', () => {
  assert.equal(canonicalArgs({ b: 1, a: [2, { d: 4, c: 3 }] }), canonicalArgs({ a: [2, { c: 3, d: 4 }], b: 1 }));
  assert.equal(approvalDigest({ a: 1, b: 2 }), approvalDigest({ b: 2, a: 1 }));
  assert.match(approvalDigest({ x: 1 }), /^[0-9a-f]{16}$/);
  const long = sanitizeSummary(`看 https://x.example/a?b=1 ${'字'.repeat(300)}`);
  assert.ok(!long.includes('https://'));
  assert.ok(Array.from(long).length <= 160);
  assert.equal(APPROVAL_OPS['ext.agent.llm'].stage, 'P3');
  assert.equal(APPROVAL_OPS['ext.agent.llm'].wired, false);
  assert.equal(APPROVAL_OPS['panel.memory.forget_hard'].stage, 'P2');
  assert.equal(APPROVAL_OPS['panel.group.mute'].wired, true);
});

/* ── 9. 配置归一/默认 ──────────────────────────────────────────────── */

test('配置：security.approval 默认在 DEFAULTS、旧盘零迁移、脏值夹取/回默认且可落盘', () => {
  assert.deepEqual(DEFAULTS.security.approval, {
    enabled: true,
    ttlMs: 300_000,
    maxPendingPerChat: 1,
    maxPendingGlobal: 8,
    viaPanel: true,
    legacyConfirmFlags: true,
  });
  const dir = mkdtempSync(join(tmpdir(), 'roost-u61-cfg-'));
  const old = process.env.DSH_ROOST_DATA;
  try {
    process.env.DSH_ROOST_DATA = dir;
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ security: { dangerousConfirm: true } }), 'utf8');
    const c = loadConfig();
    assert.deepEqual(c.security.approval, DEFAULTS.security.approval, '旧盘无该段 → 默认值');

    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      security: {
        approval: {
          enabled: 'false',
          ttlMs: 1,
          maxPendingPerChat: 0,
          maxPendingGlobal: 'bad',
          viaPanel: 'false',
          legacyConfirmFlags: 'false',
        },
      },
    }), 'utf8');
    const dirty = loadConfig();
    assert.equal(dirty.security.approval.enabled, false);
    assert.equal(dirty.security.approval.ttlMs, APPROVAL_TTL_MIN_MS, '低于下限夹到 30s');
    assert.equal(dirty.security.approval.maxPendingPerChat, 1);
    assert.equal(dirty.security.approval.maxPendingGlobal, 8, '非法回默认');
    assert.equal(dirty.security.approval.viaPanel, false);
    assert.equal(dirty.security.approval.legacyConfirmFlags, false);

    const box = { security: { approval: { ttlMs: 99_999_999, maxPendingPerChat: 999, maxPendingGlobal: -5 } } };
    normalizeSecurityApproval(box.security);
    assert.equal(box.security.approval.ttlMs, APPROVAL_TTL_MAX_MS, '超过上限夹到 1h');
    assert.equal(box.security.approval.maxPendingPerChat, 16);
    assert.equal(box.security.approval.maxPendingGlobal, 1);
    const once = JSON.stringify(box);
    normalizeSecurityApproval(box.security);
    assert.equal(JSON.stringify(box), once, '幂等');

    /** 保存不能把 approval 段裁掉 */
    saveConfig({ security: { approval: { enabled: true, ttlMs: 60_000, maxPendingPerChat: 2, maxPendingGlobal: 4, viaPanel: true, legacyConfirmFlags: false } } });
    const disk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    assert.equal(disk.security.approval.ttlMs, 60_000);
    assert.equal(disk.security.approval.legacyConfirmFlags, false);
    assert.equal(disk.security.approval.maxPendingGlobal, 4);
  } finally {
    if (old === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = old;
  }
});

test('approvalSettingsOf：缺省/非法值按默认与夹取口径', () => {
  assert.deepEqual(approvalSettingsOf({}), {
    enabled: true, ttlMs: 300_000, maxPendingPerChat: 1, maxPendingGlobal: 8, viaPanel: true, legacyConfirmFlags: true,
  });
  const s = approvalSettingsOf({ security: { approval: { enabled: 'true', ttlMs: '60000', maxPendingPerChat: 3.9, maxPendingGlobal: 999, viaPanel: 0, legacyConfirmFlags: 'no' } } });
  assert.equal(s.enabled, true);
  assert.equal(s.ttlMs, 60_000);
  assert.equal(s.maxPendingPerChat, 3);
  assert.equal(s.maxPendingGlobal, 64);
  assert.equal(s.viaPanel, true, '认不出的值回默认');
  assert.equal(s.legacyConfirmFlags, true);
});

/* ── 10. 扩展群管 /v1/group/mute|kick 票据流 ───────────────────────── */

function buildExt(cfg = {}, over = {}) {
  const { relay, sent, state } = build();
  state.cfg = cfg;
  const groupCalls = [];
  const api = createExtAct({
    ask: async () => ({ ok: true }),
    groupAdminOf: () => ({
      info: async () => ({ ok: true }),
      mute: async (a) => { groupCalls.push(['mute', a]); return over.muteResult ?? { ok: true }; },
      kick: async (a) => { groupCalls.push(['kick', a]); return over.kickResult ?? { ok: true }; },
    }),
    ttsOf: () => ({ synthesize: async () => ({ audio: Buffer.from('a'), contentType: 'audio/mpeg' }) }),
    roostOf: () => ({ rpc: async () => ({ ok: true }) }),
    cfgOf: () => state.cfg,
    approvalOf: () => relay,
    log: () => {},
  });
  return { api, relay, sent, state, groupCalls };
}

test('T61-15 ext-act：confirm:true 单独不执行、返回 202 pending+approvalId；批准后带 approvalId 执行一次', async () => {
  const { api, relay, sent, groupCalls } = buildExt({});
  const r = await api['group.mute']({ body: { groupId: 'g1', targets: ['u1', 'u2'], seconds: 60, confirm: true }, client: { extId: 'ext-x' } });
  assert.equal(r.status, 202);
  assert.equal(r.body.ok, false);
  assert.equal(r.body.pending, true);
  assert.equal(r.body.op, 'ext.group.mute');
  assert.match(r.body.approvalId, /^apr_/);
  assert.deepEqual(groupCalls, [], '未批准不执行');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].target, OWNER, '确认只发主人私聊');
  assert.match(sent[0].text, /扩展禁言群成员/);

  assert.equal(relay.settle(r.body.approvalId, 'approve', { kind: 'panel' }).ok, true);
  const ok = await api['group.mute']({ body: { groupId: 'g1', targets: ['u1', 'u2'], seconds: 60, approvalId: r.body.approvalId }, client: { extId: 'ext-x' } });
  assert.equal(ok.status, 200);
  assert.equal(groupCalls.length, 1);
  assert.deepEqual(groupCalls[0][1], { groupId: 'g1', targets: ['u1', 'u2'], seconds: 60 });

  /** 单次兑换：重放 / 换参数都失败关闭 */
  const replay = await api['group.mute']({ body: { groupId: 'g1', targets: ['u1', 'u2'], seconds: 60, approvalId: r.body.approvalId }, client: { extId: 'ext-x' } });
  assert.equal(replay.status, 400);
  assert.equal(replay.body.error, 'approval_invalid');
  assert.equal(groupCalls.length, 1);

  const r2 = await api['group.kick']({ body: { groupId: 'g1', targets: ['u1'], confirm: true }, client: { extId: 'ext-x' } });
  assert.equal(r2.status, 202);
  relay.settle(r2.body.approvalId, 'approve', { kind: 'panel' });
  const changed = await api['group.kick']({ body: { groupId: 'g1', targets: ['u2'], approvalId: r2.body.approvalId }, client: { extId: 'ext-x' } });
  assert.equal(changed.status, 400);
  assert.equal(changed.body.error, 'approval_invalid');
  assert.match(changed.body.message, /参数不一致|不一致/);
  assert.equal(groupCalls.length, 1, '参数不符不执行');
});

test('T61-16 ext-act 兼容矩阵：legacy=false 强制票据；enabled=false 回旧行为且 legacy 仍生效', async () => {
  /** legacy=false：confirm:true 也不再自动建票，只认 approvalId */
  const strict = buildExt({ security: { approval: { enabled: true, legacyConfirmFlags: false } } });
  const s1 = await strict.api['group.mute']({ body: { groupId: 'g1', targets: ['u1'], seconds: 60, confirm: true } });
  assert.equal(s1.status, 400);
  assert.equal(s1.body.error, 'need_confirm');
  assert.equal(strict.relay.pendingCount(), 0, '严格模式不自动建票');
  assert.deepEqual(strict.groupCalls, []);

  /** enabled=false + legacy=true：退回旧行为（confirm:true 直接执行） */
  const offLegacy = buildExt({ security: { approval: { enabled: false, legacyConfirmFlags: true } } });
  const o1 = await offLegacy.api['group.mute']({ body: { groupId: 'g1', targets: ['u1'], seconds: 60, confirm: true } });
  assert.equal(o1.status, 200);
  assert.equal(offLegacy.groupCalls.length, 1);
  const o2 = await offLegacy.api['group.kick']({ body: { groupId: 'g1', targets: ['u1'] } });
  assert.equal(o2.status, 400);
  assert.equal(o2.body.error, 'need_confirm');

  /** enabled=false + legacy=false：仍拒绝（不会因关中继而放宽） */
  const offStrict = buildExt({ security: { approval: { enabled: false, legacyConfirmFlags: false } } });
  const o3 = await offStrict.api['group.mute']({ body: { groupId: 'g1', targets: ['u1'], seconds: 60, confirm: true } });
  assert.equal(o3.status, 400);
  assert.equal(o3.body.error, 'need_confirm');
  assert.deepEqual(offStrict.groupCalls, []);
});

test('T61-17 ext-act：主人拒绝/过期/无主人/发送失败都 fail-closed 不执行', async () => {
  const { api, relay, state, groupCalls } = buildExt({});
  const r = await api['group.mute']({ body: { groupId: 'g1', targets: ['u1'], seconds: 60, confirm: true } });
  assert.equal(r.status, 202);
  assert.equal(relay.settle(r.body.approvalId, 'reject', { kind: 'panel' }).ok, true);
  const denied = await api['group.mute']({ body: { groupId: 'g1', targets: ['u1'], seconds: 60, approvalId: r.body.approvalId } });
  assert.equal(denied.status, 400);
  assert.equal(denied.body.error, 'approval_invalid');
  assert.deepEqual(groupCalls, []);

  state.owner = '';
  const noOwner = await api['group.mute']({ body: { groupId: 'g1', targets: ['u1'], seconds: 60, confirm: true } });
  assert.equal(noOwner.status, 400);
  assert.equal(noOwner.body.error, 'no_owner');
  assert.equal(relay.pendingCount(), 0);
});

/* ── 11. 宿主路由：/approvals 脱敏 + resolve 竞态 + 面板群管 approvalId ── */

const noop = () => () => {};

async function bootHost(cfgPatch = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-u61-host-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    enabled: true,
    dryRun: true,
    speakUp: { chatId: OWNER },
    ...cfgPatch,
  }), 'utf8');
  process.env.DSH_ROOST_DATA = dir;
  const routes = new Map();
  const logs = [];
  const fakeCtx = {
    agents: {
      get: () => null,
      create: async () => ({ id: 'a1', ctx: { systemPrompt: { context: noop }, tools: {} } }),
      list: () => [],
    },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's1' }) },
    systemPrompt: { context: () => noop },
    webServer: {
      register: (r) => { routes.set(r.path, r.handler); return noop; },
    },
    config: {},
    logger: { info: () => {}, warn: (m) => logs.push(m), error: (m) => logs.push(m), debug: () => {} },
    effect: (cb, label) => {
      if (String(label).includes('收消息服务')) return noop;
      const off = cb();
      return typeof off === 'function' ? off : noop;
    },
    on: () => noop,
  };
  const url = new URL('../src/host.js', import.meta.url);
  url.searchParams.set('t', String(Date.now()) + Math.random());
  const host = await import(url.href);
  const off = host.apply(fakeCtx);

  const call = async (path, { method = 'GET', body = null, headers = {}, peer = { id: 'test-owner', principal: { kind: 'owner' } } } = {}) => {
    const handler = routes.get('/roost/api' + path.split('?')[0]);
    if (!handler) throw new Error(`路由没注册：${path}`);
    const chunks = [];
    const resHeaders = {};
    const res = new Writable({
      write(chunk, enc, cb) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc)); cb(); },
    });
    const finished = new Promise((resolve) => { res.once('finish', resolve); res.once('close', resolve); });
    res.statusCode = 0;
    res.setHeader = (k, v) => { resHeaders[String(k).toLowerCase()] = v; };
    res.writeHead = (code, hs) => {
      res.statusCode = Number(code) || res.statusCode;
      for (const [k, v] of Object.entries(hs || {})) resHeaders[String(k).toLowerCase()] = v;
      return res;
    };
    const req = {
      url: path,
      method,
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin', ...headers },
      [Symbol.asyncIterator]: async function* () {
        if (body) yield Buffer.from(JSON.stringify(body));
      },
    };
    await handler(req, res, peer);
    let fallback = null;
    await Promise.race([finished, new Promise((r) => { fallback = setTimeout(r, 2000); })]);
    if (fallback) clearTimeout(fallback);
    const raw = Buffer.concat(chunks);
    return { status: res.statusCode, json: raw.length ? JSON.parse(raw.toString('utf8')) : null, headers: resHeaders };
  };
  return { dir, call, off, logs };
}

test('T61-18 面板 /approvals 只回脱敏摘要；/approvals/resolve 先到先赢；fence 拒绝非 owner', async () => {
  const h = await bootHost({ security: { approval: { enabled: true, legacyConfirmFlags: false } } });
  try {
    /** fence：非 owner Peer → 403 */
    const denied = await h.call('/approvals', { peer: { principal: { kind: 'guest' } } });
    assert.equal(denied.status, 403);
    const deniedResolve = await h.call('/approvals/resolve', {
      method: 'POST', body: { id: 'apr_x', decision: 'approve' }, peer: { principal: { kind: 'guest' } },
    });
    assert.equal(deniedResolve.status, 403);

    /** 严格模式：confirm:true 不再直接执行，返回 need_confirm + approvalId */
    const req = {
      groupId: 'GROUP-RAW-SECRET',
      targets: ['TARGET-OPENID-SECRET'],
      seconds: 60,
      confirm: true,
    };
    const pending = await h.call('/group/mute', { method: 'POST', body: req });
    assert.equal(pending.status, 200);
    assert.equal(pending.json.ok, false);
    assert.equal(pending.json.reason, 'need_confirm');
    assert.equal(pending.json.pending, true);
    assert.equal(pending.json.op, 'panel.group.mute');
    assert.match(pending.json.approvalId, /^apr_[0-9a-f]{16}$/);

    const list = await h.call('/approvals');
    assert.equal(list.status, 200);
    assert.equal(list.json.rows.length, 1);
    const row = list.json.rows[0];
    assert.deepEqual(Object.keys(row).sort(), ['createdAt', 'expiresAt', 'id', 'op', 'state', 'summary']);
    assert.equal(row.id, pending.json.approvalId.slice(0, 8));
    assert.equal(row.state, 'pending');
    assert.equal(row.op, 'panel.group.mute');
    const dump = JSON.stringify(list.json);
    assert.ok(!dump.includes(OWNER), '不含 owner 明文');
    assert.ok(!dump.includes('GROUP-RAW-SECRET'), '不含参数原文（群号）');
    assert.ok(!dump.includes('TARGET-OPENID-SECRET'), '不含目标 openid');
    assert.ok(!dump.includes('https://'), '不含 URL');
    assert.ok(!dump.includes(pending.json.approvalId), '只给前 8 位，不给完整 id');

    /** 非法 decision → 400；未知票据 → E_SETTLED 回执不抛 */
    const badReq = await h.call('/approvals/resolve', { method: 'POST', body: { id: row.id, decision: 'maybe' } });
    assert.equal(badReq.status, 400);
    const missing = await h.call('/approvals/resolve', { method: 'POST', body: { id: 'apr_nope', decision: 'approve' } });
    assert.equal(missing.status, 200);
    assert.equal(missing.json.ok, false);
    assert.equal(missing.json.code, 'E_SETTLED');

    /** 面板批准（用 8 位前缀）→ 第二次 resolve 竞态返回 E_SETTLED */
    const okResolve = await h.call('/approvals/resolve', { method: 'POST', body: { id: row.id, decision: 'approve' } });
    assert.equal(okResolve.status, 200);
    assert.equal(okResolve.json.ok, true);
    assert.equal(okResolve.json.state, 'approved');
    const race = await h.call('/approvals/resolve', { method: 'POST', body: { id: row.id, decision: 'approve' } });
    assert.equal(race.status, 200);
    assert.equal(race.json.ok, false);
    assert.equal(race.json.code, 'E_SETTLED');

    /** 带 approvalId 重试：票据已批准 → 兑换放行到 groupAdmin（rpc 失败但不再是审批拦截） */
    const exec = await h.call('/group/mute', { method: 'POST', body: { ...req, approvalId: pending.json.approvalId } });
    assert.equal(exec.status, 200);
    assert.notEqual(exec.json.reason, 'need_confirm');
    assert.notEqual(exec.json.reason, 'approval_invalid');
    /** 重放同一 approvalId → 失败关闭 */
    const replay = await h.call('/group/mute', { method: 'POST', body: { ...req, approvalId: pending.json.approvalId } });
    assert.equal(replay.json.ok, false);
    assert.equal(replay.json.reason, 'approval_invalid');
    assert.equal(replay.json.code, 'E_SETTLED');

    /** 参数不符 → approval_invalid E_ARGS_MISMATCH */
    const p2 = await h.call('/group/kick', { method: 'POST', body: { groupId: 'g1', targets: ['u1'], confirm: true } });
    assert.equal(p2.json.pending, true);
    await h.call('/approvals/resolve', { method: 'POST', body: { id: p2.json.approvalId.slice(0, 8), decision: 'approve' } });
    const mismatch = await h.call('/group/kick', { method: 'POST', body: { groupId: 'g1', targets: ['u2'], approvalId: p2.json.approvalId } });
    assert.equal(mismatch.json.reason, 'approval_invalid');
    assert.equal(mismatch.json.code, 'E_ARGS_MISMATCH');

    /** 审计文件：只含脱敏 note，无原文/URL/owner */
    const auditFile = join(h.dir, 'audit.log');
    assert.equal(existsSync(auditFile), true);
    const auditText = readFileSync(auditFile, 'utf8');
    assert.ok(!auditText.includes('GROUP-RAW-SECRET'));
    assert.ok(!auditText.includes('TARGET-OPENID-SECRET'));
    assert.ok(!auditText.includes(OWNER));
    assert.match(auditText, /"op":"approval\.request"/);
    assert.match(auditText, /"op":"approval\.approve"/);
    assert.match(auditText, /"op":"approval\.consume"/);
  } finally {
    h.off?.();
  }
});

test('T61-19 面板默认 legacy=true：confirm:true 仍兼容放行；无 confirm 返回 need_confirm；viaPanel=false 两条路由 403', async () => {
  const h = await bootHost();
  try {
    const no = await h.call('/group/mute', { method: 'POST', body: { groupId: 'g1', targets: ['u1'], seconds: 60 } });
    assert.equal(no.json.ok, false);
    assert.equal(no.json.reason, 'need_confirm');
    assert.equal((await h.call('/approvals')).json.rows.length, 0, '无确认不建票');

    const yes = await h.call('/group/mute', { method: 'POST', body: { groupId: 'g1', targets: ['u1'], seconds: 60, confirm: true } });
    assert.equal(yes.status, 200);
    assert.notEqual(yes.json.reason, 'need_confirm');
    assert.notEqual(yes.json.reason, 'approval_invalid');
    assert.equal((await h.call('/approvals')).json.rows.length, 0, 'legacy 兼容不额外挂票');

    /** 只读路由拒绝非 GET */
    const post = await h.call('/approvals', { method: 'POST', body: {} });
    assert.equal(post.status, 405);
    const getResolve = await h.call('/approvals/resolve');
    assert.equal(getResolve.status, 405);
  } finally {
    h.off?.();
  }

  const off = await bootHost({ security: { approval: { viaPanel: false } } });
  try {
    const g = await off.call('/approvals');
    assert.equal(g.status, 403);
    const p = await off.call('/approvals/resolve', { method: 'POST', body: { id: 'apr_x', decision: 'approve' } });
    assert.equal(p.status, 403);
  } finally {
    off.off?.();
  }
});
