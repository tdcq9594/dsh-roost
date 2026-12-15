// 064 · 订阅中心 S2b：三工具纯逻辑 / 工具行为（假 hub / deps，不启宿主）
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SUBSCRIPTION_TOOLS,
  subscriptionAudit,
  canManageSubscriptions,
  buildSubscriptionToolDefs,
  registerSubscriptionTools,
} from '../src/subscription-tools.js';

const ROOM = JSON.stringify(['qq', 'bot1', 'self1', 'group', 'g1']);
const OTHER = JSON.stringify(['qq', 'bot1', 'self1', 'group', 'g2']);

function rowOf(o = {}) {
  return {
    at: 1000,
    ids: ['m1'],
    room: ROOM,
    source: 's1',
    feature: 'f1',
    name: '功能1',
    ref: 'ref-1',
    binding: 'b1',
    ...o,
  };
}

function makeHub({ rows = [], match = {}, sources = {}, cancelResult, dedupResult } = {}) {
  const calls = [];
  return {
    calls,
    reportsOf(room) {
      calls.push({ op: 'reportsOf', room });
      return rows.filter((r) => r.room === room);
    },
    matchReport(id) {
      calls.push({ op: 'matchReport', id });
      return match[id] ?? null;
    },
    sourceOf(src) {
      calls.push({ op: 'sourceOf', src });
      return sources[src] ?? null;
    },
    async cancel(args) {
      calls.push({ op: 'cancel', args });
      return cancelResult ?? { ok: true };
    },
    async deduplicate(args) {
      calls.push({ op: 'deduplicate', args });
      return dedupResult ?? { ok: true, removed: 1 };
    },
  };
}

function defsOf(hub, { room = ROOM, text = '', perm = { ok: true } } = {}) {
  const defs = buildSubscriptionToolDefs({
    hub,
    currentRoom: () => room,
    currentText: () => text,
    permission: () => perm,
    log: () => {},
  });
  return Object.fromEntries(defs.map((d) => [d.name, d]));
}

const cancelFn = async () => ({ ok: true });
const dedupFn = async () => ({ ok: true, removed: 1 });

/* ---------------- T1 ---------------- */
test('T1 subscriptionAudit：普通聊天全 false；「订阅 去重」只 dedupe；「取消订阅」只 cancel；「整理」不算去重；空白安全', () => {
  assert.deepEqual(subscriptionAudit('今天天气不错'), { mentionsSubscription: false, wantsDedupe: false, wantsCancel: false });
  const a = subscriptionAudit('订阅 去重');
  assert.equal(a.mentionsSubscription, true);
  assert.equal(a.wantsDedupe, true);
  assert.equal(a.wantsCancel, false);
  const b = subscriptionAudit('取消订阅');
  assert.equal(b.mentionsSubscription, true);
  assert.equal(b.wantsCancel, true);
  assert.equal(b.wantsDedupe, false);
  const c = subscriptionAudit('帮我整理下订阅');
  assert.equal(c.mentionsSubscription, true);
  assert.equal(c.wantsDedupe, false);
  assert.equal(c.wantsCancel, false);
  for (const empty of ['', '   ', null, undefined]) {
    assert.deepEqual(subscriptionAudit(empty), { mentionsSubscription: false, wantsDedupe: false, wantsCancel: false });
  }
});

/* ---------------- T2 ---------------- */
test('T2 canManageSubscriptions：群 owner/admin 通过、manager/member/helper 拒绝；私聊 owner 或 ownerIds 命中通过；缺字段拒绝', () => {
  assert.equal(canManageSubscriptions({ kind: 'group', bucket: 'owner', senderId: 'u1', ownerIds: [] }), true);
  assert.equal(canManageSubscriptions({ kind: 'group', bucket: 'admin', senderId: 'u1', ownerIds: [] }), true);
  for (const b of ['manager', 'member', 'helper', 'unknown', '']) {
    assert.equal(canManageSubscriptions({ kind: 'group', bucket: b, senderId: 'u1', ownerIds: ['u1'] }), false, `${b} 群聊应拒绝`);
  }
  assert.equal(canManageSubscriptions({ kind: 'c2c', bucket: 'owner', senderId: 'u1', ownerIds: [] }), true);
  assert.equal(canManageSubscriptions({ kind: 'c2c', bucket: 'member', senderId: 'owner-openid', ownerIds: ['owner-openid'] }), true);
  assert.equal(canManageSubscriptions({ kind: 'c2c', bucket: 'member', senderId: 'u2', ownerIds: ['u1'] }), false);
  assert.equal(canManageSubscriptions({}), false);
  assert.equal(canManageSubscriptions({ kind: 'c2c' }), false);
  assert.equal(canManageSubscriptions({ kind: 'group' }), false);
});

/* ---------------- T3 ---------------- */
test('T3 records 权限不足 → {ok:false} 且不调 hub 任何读方法', async () => {
  const hub = makeHub();
  const defs = defsOf(hub, { perm: { ok: false, message: '无权' } });
  const r = await defs.subscription_records.execute({ messageId: 'm1' });
  assert.equal(r.ok, false);
  assert.equal(r.message, '无权');
  assert.equal(hub.calls.length, 0, '权限不通过时不许读 hub');
});

/* ---------------- T4 ---------------- */
test('T4 records 列出本会话 rows、quoted 仅同 room 非空、分页 10、summary 计数', async () => {
  const rows = [];
  for (let i = 0; i < 12; i++) {
    rows.push(rowOf({
      at: 1000 - i,
      ids: [`m${i}`],
      source: 's1',
      feature: `f${i}`,
      name: `功能${i}`,
      ref: `ref-${i}`,
      binding: `b${i}`,
    }));
  }
  const otherRow = rowOf({ room: OTHER, ids: ['m-out'], source: 's2', feature: 'f9' });
  const hub = makeHub({
    rows: [...rows, otherRow],
    match: { 'm-in': rows[0], 'm-out': otherRow, 'm-missing': null },
  });
  const defs = defsOf(hub);
  const p1 = await defs.subscription_records.execute({ messageId: 'm-in' });
  assert.equal(p1.ok, true);
  assert.equal(p1.total, 12);
  assert.equal(p1.rows.length, 10, '第一页 10 条');
  assert.equal(p1.rows[0].room, ROOM);
  assert.ok(p1.quoted && p1.quoted.ref === 'ref-0', '本 room 的引用命中要带出 quoted');
  assert.equal(p1.subscriptions.length, 12, 'source+feature+binding 去重摘要计数');
  const p2 = await defs.subscription_records.execute({ messageId: 'm-in', page: 2 });
  assert.equal(p2.page, 2);
  assert.equal(p2.rows.length, 2, '第二页剩 2 条');
  assert.equal(p2.total, 12);
  const qOther = await defs.subscription_records.execute({ messageId: 'm-out' });
  assert.equal(qOther.quoted, null, '别的 room 的播报不算 quoted');
  const qNone = await defs.subscription_records.execute({ messageId: 'm-missing' });
  assert.equal(qNone.quoted, null);
});

/* ---------------- T5 ---------------- */
test('T5 records mode=duplicates 只留 ≥2 组并算 redundant', async () => {
  const rows = [
    rowOf({ ids: ['a'], source: 's1', feature: 'f1', binding: 'b1', ref: 'r1' }),
    rowOf({ ids: ['b'], source: 's1', feature: 'f1', binding: 'b2', ref: 'r2' }),
    rowOf({ ids: ['c'], source: 's2', feature: 'f2', binding: 'b1', ref: 'r3' }),
    rowOf({ ids: ['d'], source: 's2', feature: 'f2', binding: 'b2', ref: 'r4' }),
    rowOf({ ids: ['e'], source: 's2', feature: 'f2', binding: 'b3', ref: 'r5' }),
    rowOf({ ids: ['f'], source: 's3', feature: 'f3', binding: 'b1', ref: 'r6' }),
  ];
  const hub = makeHub({ rows });
  const defs = defsOf(hub);
  const r = await defs.subscription_records.execute({ messageId: 'a', mode: 'duplicates' });
  assert.equal(r.ok, true);
  assert.equal(r.duplicateGroups.length, 2, '只有两组 ≥2');
  const g1 = r.duplicateGroups.find((g) => g.source === 's1' && g.feature === 'f1');
  const g2 = r.duplicateGroups.find((g) => g.source === 's2' && g.feature === 'f2');
  assert.equal(g1.count, 2);
  assert.deepEqual(g1.bindings, ['b1', 'b2']);
  assert.equal(g2.count, 3);
  assert.equal(r.redundant, 3, '组内多余条数 = (2-1)+(3-1)');
  assert.equal(r.total, 5, 'duplicates 模式 rows 只留重复组内的 5 条');
  assert.ok(r.rows.every((x) => !(x.source === 's3' && x.feature === 'f3')));
});

/* ---------------- T6 ---------------- */
test('T6 cancel 引用播报：调 hub.cancel 入参逐字段正确；来源无 cancel 回调 → ok:false', async () => {
  const row = rowOf({ room: ROOM, source: 's1', feature: 'f1', binding: 'b1', ids: ['mid-1'] });
  const hub = makeHub({
    rows: [row],
    match: { 'mid-1': row },
    sources: { s1: { id: 's1', features: () => [], cancel: cancelFn } },
    cancelResult: { ok: true },
  });
  const defs = defsOf(hub);
  const r = await defs.subscription_cancel.execute({ messageId: 'mid-1' });
  assert.deepEqual(r, { ok: true });
  const call = hub.calls.find((c) => c.op === 'cancel');
  assert.ok(call, '必须调用 hub.cancel');
  assert.deepEqual(call.args, { source: 's1', feature: 'f1', target: ROOM, binding: 'b1' });

  const hub2 = makeHub({
    rows: [row],
    match: { 'mid-1': row },
    sources: { s1: { id: 's1', features: () => [] } },
  });
  const r2 = await defsOf(hub2).subscription_cancel.execute({ messageId: 'mid-1' });
  assert.equal(r2.ok, false);
  assert.equal(r2.message, '该来源不支持取消');
  assert.equal(hub2.calls.some((c) => c.op === 'cancel'), false, '无 cancel 回调不许调 hub.cancel');
});

/* ---------------- T7 ---------------- */
test('T7 cancel 跨会话 / 非法 messageId / 零条或多条 ref → 拒绝且不调 hub.cancel', async () => {
  const other = rowOf({ room: OTHER, source: 's1', feature: 'f1', binding: 'b1', ids: ['x1'], ref: 'ref-dup' });
  const inRoom = rowOf({ room: ROOM, source: 's1', feature: 'f1', binding: 'b1', ids: ['y1'], ref: 'ref-dup' });
  const inRoom2 = rowOf({ room: ROOM, source: 's1', feature: 'f2', binding: 'b2', ids: ['y2'], ref: 'ref-dup' });
  const hub = makeHub({
    rows: [other, inRoom, inRoom2],
    match: { x1: other },
    sources: { s1: { id: 's1', features: () => [], cancel: cancelFn } },
  });
  const defs = defsOf(hub);
  const rCross = await defs.subscription_cancel.execute({ messageId: 'x1' });
  assert.equal(rCross.ok, false);
  const rBad = await defs.subscription_cancel.execute({ messageId: 'nope' });
  assert.equal(rBad.ok, false);
  const rZeroRef = await defs.subscription_cancel.execute({ ref: 'ref-none' });
  assert.equal(rZeroRef.ok, false);
  const rMultiRef = await defs.subscription_cancel.execute({ ref: 'ref-dup' });
  assert.equal(rMultiRef.ok, false, 'ref 必须唯一匹配');
  const rNone = await defs.subscription_cancel.execute({});
  assert.equal(rNone.ok, false);
  assert.equal(hub.calls.some((c) => c.op === 'cancel'), false, '任何拒绝路径都不许调 hub.cancel');
});

/* ---------------- T8 ---------------- */
test('T8 cancel 来源返回 ok:true / ok:false+message 透传（缺 message 补默认）', async () => {
  const row = rowOf({ room: ROOM, ids: ['mid-1'] });
  const base = {
    rows: [row],
    match: { 'mid-1': row },
    sources: { s1: { id: 's1', features: () => [], cancel: cancelFn } },
  };
  const okRes = await defsOf(makeHub({ ...base, cancelResult: { ok: true } })).subscription_cancel.execute({ messageId: 'mid-1' });
  assert.deepEqual(okRes, { ok: true });
  const failRes = await defsOf(makeHub({ ...base, cancelResult: { ok: false, message: '来源拒绝' } })).subscription_cancel.execute({ messageId: 'mid-1' });
  assert.deepEqual(failRes, { ok: false, message: '来源拒绝' });
  const failNoMsg = await defsOf(makeHub({ ...base, cancelResult: { ok: false } })).subscription_cancel.execute({ messageId: 'mid-1' });
  assert.equal(failNoMsg.ok, false);
  assert.equal(typeof failNoMsg.message, 'string');
  assert.ok(failNoMsg.message.length > 0);
});

/* ---------------- T9 ---------------- */
test('T9 deduplicate 用户文本没有「去重/查重」→ 拒绝且不调 hub.deduplicate', async () => {
  const row = rowOf({ room: ROOM, ids: ['mid-1'] });
  const hub = makeHub({
    rows: [row, rowOf({ room: ROOM, ids: ['mid-2'], binding: 'b2' })],
    match: { 'mid-1': row },
    sources: { s1: { id: 's1', features: () => [], deduplicate: dedupFn } },
  });
  const r = await defsOf(hub, { text: '帮我整理下订阅' }).subscription_deduplicate.execute({ messageId: 'mid-1' });
  assert.equal(r.ok, false);
  assert.equal(r.skipped, 'no-explicit-dedupe');
  assert.equal(hub.calls.some((c) => c.op === 'deduplicate'), false);
});

/* ---------------- T10 ---------------- */
test('T10 deduplicate 明确说「去重」→ 同组多 binding 调 hub.deduplicate，返回 removed', async () => {
  const r1 = rowOf({ room: ROOM, ids: ['mid-1'], source: 's1', feature: 'f1', binding: 'b1' });
  const r2 = rowOf({ room: ROOM, ids: ['mid-2'], source: 's1', feature: 'f1', binding: 'b2' });
  const r3 = rowOf({ room: ROOM, ids: ['mid-3'], source: 's1', feature: 'f1', binding: 'b2' });
  const hub = makeHub({
    rows: [r1, r2, r3],
    match: { 'mid-1': r1 },
    sources: { s1: { id: 's1', features: () => [], deduplicate: dedupFn } },
    dedupResult: { ok: true, removed: 2 },
  });
  const r = await defsOf(hub, { text: '帮我把订阅去重一下' }).subscription_deduplicate.execute({ messageId: 'mid-1' });
  assert.deepEqual(r, { ok: true, removed: 2, skipped: [] });
  const call = hub.calls.find((c) => c.op === 'deduplicate');
  assert.ok(call, '必须调 hub.deduplicate');
  assert.deepEqual(call.args, { source: 's1', feature: 'f1', target: ROOM, bindings: ['b1', 'b2'] });
});

/* ---------------- T11 ---------------- */
test('T11 deduplicate 来源无 deduplicate 回调 → skipped 不抛；绑定不足 2 个也 skipped', async () => {
  const r1 = rowOf({ room: ROOM, ids: ['mid-1'], source: 's1', feature: 'f1', binding: 'b1' });
  const r2 = rowOf({ room: ROOM, ids: ['mid-2'], source: 's1', feature: 'f1', binding: 'b2' });
  const hub = makeHub({
    rows: [r1, r2],
    match: { 'mid-1': r1 },
    sources: { s1: { id: 's1', features: () => [] } },
  });
  const r = await defsOf(hub, { text: '查重订阅' }).subscription_deduplicate.execute({ messageId: 'mid-1' });
  assert.equal(r.ok, true);
  assert.equal(r.removed, 0);
  assert.deepEqual(r.skipped, ['该来源不支持去重']);
  assert.equal(hub.calls.some((c) => c.op === 'deduplicate'), false);

  const hub2 = makeHub({
    rows: [r1],
    match: { 'mid-1': r1 },
    sources: { s1: { id: 's1', features: () => [], deduplicate: dedupFn } },
  });
  const r2res = await defsOf(hub2, { text: '查重订阅' }).subscription_deduplicate.execute({ messageId: 'mid-1' });
  assert.equal(r2res.ok, true);
  assert.equal(r2res.removed, 0);
  assert.ok(Array.isArray(r2res.skipped) && r2res.skipped.length > 0);
  assert.equal(hub2.calls.some((c) => c.op === 'deduplicate'), false, '绑定不足 2 个不许调来源');
});

/* ---------------- T12 ---------------- */
test('T12 registerSubscriptionTools：agent 无 tools.register → {ok:false} 不抛', async () => {
  const deps = { hub: makeHub(), currentRoom: () => ROOM, currentText: () => '', permission: () => ({ ok: true }) };
  let r;
  await assert.doesNotReject(async () => { r = await registerSubscriptionTools({ agent: { ctx: {} }, deps }); });
  assert.equal(r.ok, false);
  assert.deepEqual(r.names, []);
  assert.match(String(r.reason), /register/);
});

/* ---------------- T13 ---------------- */
test('T13 registerSubscriptionTools：三工具注册成功，names 与 SUBSCRIPTION_TOOLS 一致，off 可撤销', async () => {
  const registered = [];
  let offCount = 0;
  const agent = {
    ctx: {
      tools: {
        register(tool) {
          registered.push(tool);
          return () => { offCount += 1; };
        },
      },
    },
  };
  const deps = { hub: makeHub(), currentRoom: () => ROOM, currentText: () => '', permission: () => ({ ok: true }) };
  const r = await registerSubscriptionTools({ agent, deps });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.names, [...SUBSCRIPTION_TOOLS]);
  assert.deepEqual(registered.map((t) => t.name), [...SUBSCRIPTION_TOOLS]);
  for (const t of registered) {
    assert.equal(t.parameters?.type, 'object', `${t.name} 要转成 JSON Schema`);
    assert.equal(typeof t.execute, 'function');
  }
  r.off();
  assert.equal(offCount, 3, 'off 要逐个撤销三个注册');
});

/* ---------------- T14 ---------------- */
test('T14 deduplicate 权限不足 / 跨会话 / 文本含去重但播报不属于本 room → 拒绝且不调 hub.deduplicate', async () => {
  const other = rowOf({ room: OTHER, ids: ['mid-1'], source: 's1', feature: 'f1', binding: 'b1' });
  const hub = makeHub({
    rows: [other],
    match: { 'mid-1': other },
    sources: { s1: { id: 's1', features: () => [], deduplicate: dedupFn } },
  });
  const deny = await defsOf(hub, { text: '去重', perm: { ok: false, message: '无权' } }).subscription_deduplicate.execute({ messageId: 'mid-1' });
  assert.equal(deny.ok, false);
  const cross = await defsOf(hub, { text: '去重' }).subscription_deduplicate.execute({ messageId: 'mid-1' });
  assert.equal(cross.ok, false);
  assert.equal(hub.calls.some((c) => c.op === 'deduplicate'), false);
});
