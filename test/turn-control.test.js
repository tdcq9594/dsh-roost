/**
 * U34 批 2：`turn-control.js`（每会话活跃轮状态机 / 软打断判定）单测。
 *
 * 纯模块测试：不 import host、不碰磁盘。判定矩阵覆盖任务书 T1–T8：
 *   T1 生命周期   T2 命中与幂等   T3 只收紧不解锁   T4 阶段闸
 *   T5 权限矩阵   T6 开关热切/抛错  T7 跨会话隔离   T8 入参异常/拷贝
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTurnControl } from '../src/turn-control.js';

const mk = (opts = {}) => createTurnControl(opts);
const c2c = { chatId: 'c1', senderId: 'u1', bucket: 'member', kind: 'c2c' };
const group = (over = {}) => ({ chatId: 'g1', senderId: 'u1', bucket: 'member', kind: 'group', ...over });

/* ------------------------------------------------------------------ */
/* T1 生命周期                                                          */
/* ------------------------------------------------------------------ */

test('T1 生命周期：begin 初始状态 / bind / 阶段迁移 / done 终态 / finish', () => {
  let tick = 1000;
  const tc = mk({ now: () => tick });
  const b = tc.begin('c1', c2c);
  assert.equal(b.key, 'c1');
  assert.equal(b.chatId, 'c1');
  assert.equal(b.senderId, 'u1');
  assert.equal(b.bucket, 'member');
  assert.equal(b.kind, 'c2c');
  assert.equal(b.stage, 'preparing');
  assert.equal(b.interruptible, true);
  assert.equal(b.superseded, false);
  assert.equal(b.interrupted, false);
  assert.equal(b.startedAt, 1000);
  assert.equal(tc.isActive('c1'), true);
  assert.equal(tc.size(), 1);

  tick = 1100;
  const agent = { id: 'a1' };
  assert.equal(tc.bind('c1', { agent, sid: 's1' }), true);
  const bound = tc.get('c1');
  assert.equal(bound.agent, agent);
  assert.equal(bound.sid, 's1');
  assert.equal(bound.stage, 'preparing', 'bind 不推进阶段');
  assert.equal(bound.boundAt, 1100);

  assert.equal(tc.setStage('c1', 'model'), true);
  assert.equal(tc.get('c1').stage, 'model');
  assert.equal(tc.setStage('c1', 'review'), true);
  assert.equal(tc.setStage('c1', 'sending'), true);
  assert.equal(tc.get('c1').stage, 'sending');
  assert.equal(tc.setStage('c1', 'done'), true);
  assert.equal(tc.get('c1').stage, 'done');

  /** done 是终态：迟到迁移不得覆盖 */
  assert.equal(tc.setStage('c1', 'model'), false);
  assert.equal(tc.get('c1').stage, 'done');

  assert.equal(tc.finish('c1'), true);
  assert.equal(tc.get('c1'), null);
  assert.equal(tc.isActive('c1'), false);
  assert.equal(tc.size(), 0);
  assert.equal(tc.finish('c1'), false, '重复 finish 是无害 no-op');
});

test('T1b begin 覆盖旧条目：状态全部重置；不存在的 key / 非法阶段不崩', () => {
  const tc = mk();
  tc.begin('c1', c2c);
  tc.bind('c1', { agent: { old: true }, sid: 'old' });
  tc.setStage('c1', 'model');
  tc.tryInterrupt('c1', { senderId: 'u1' });
  tc.markInterruptible('c1', false);
  assert.equal(tc.shouldDiscard('c1'), true);

  /** 同 key 再 begin：旧的 superseded / 锁定 / agent 全部不残留 */
  const again = tc.begin('c1', { ...c2c, senderId: 'u2' });
  assert.equal(again.stage, 'preparing');
  assert.equal(again.interruptible, true);
  assert.equal(again.superseded, false);
  assert.equal(again.interrupted, false);
  assert.equal(again.senderId, 'u2');
  assert.equal(tc.get('c1').agent, undefined);
  assert.equal(tc.get('c1').sid, undefined);
  assert.equal(tc.shouldDiscard('c1'), false);
  assert.equal(tc.size(), 1);

  assert.equal(tc.setStage('nope', 'model'), false);
  assert.equal(tc.setStage('c1', 'bogus'), false);
  assert.equal(tc.get('c1').stage, 'preparing');
  assert.equal(tc.bind('nope', { agent: {} }), false);
  assert.equal(tc.get('c1').agent, undefined);
});

test('T1c get 返回浅拷贝，改返回值不影响内部状态', () => {
  const tc = mk();
  tc.begin('c1', c2c);
  tc.setStage('c1', 'model');
  const a = tc.get('c1');
  a.stage = 'done';
  a.superseded = true;
  a.senderId = 'hacker';
  const b = tc.get('c1');
  assert.equal(b.stage, 'model');
  assert.equal(b.superseded, false);
  assert.equal(b.senderId, 'u1');
});

/* ------------------------------------------------------------------ */
/* T2 命中与幂等                                                        */
/* ------------------------------------------------------------------ */

test('T2 model + 可打断：命中后 superseded/interrupted/shouldDiscard 置位', () => {
  const tc = mk();
  tc.begin('c1', c2c);
  tc.setStage('c1', 'model');
  const r = tc.tryInterrupt('c1', { senderId: 'u2' });
  assert.deepEqual(r, { interrupted: true, reason: 'allow' });
  const e = tc.get('c1');
  assert.equal(e.superseded, true);
  assert.equal(e.interrupted, true);
  assert.equal(tc.shouldDiscard('c1'), true);
});

test('T2b 幂等：已 superseded 再调返回 interrupted:false / superseded，状态不变', () => {
  const tc = mk();
  tc.begin('c1', c2c);
  tc.setStage('c1', 'model');
  assert.equal(tc.tryInterrupt('c1', { senderId: 'u2' }).interrupted, true);
  const second = tc.tryInterrupt('c1', { senderId: 'u2' });
  assert.equal(second.interrupted, false);
  assert.equal(second.reason, 'superseded');
  const e = tc.get('c1');
  assert.equal(e.superseded, true);
  assert.equal(e.interrupted, true);
  assert.equal(e.stage, 'model', '拒绝路径不得改阶段');
});

test('T2c 不存在的 key：tryInterrupt 返回 no_active，不改 size', () => {
  const tc = mk();
  const r = tc.tryInterrupt('ghost', { senderId: 'u1', bucket: 'owner', mode: 'must' });
  assert.equal(r.interrupted, false);
  assert.equal(r.reason, 'no_active');
  assert.equal(tc.size(), 0);
});

/* ------------------------------------------------------------------ */
/* T3 只收紧，不解锁                                                     */
/* ------------------------------------------------------------------ */

test('T3 markInterruptible(false) 锁定后不命中；true 不能解锁已锁定的轮', () => {
  const tc = mk();
  tc.begin('c1', c2c);
  tc.setStage('c1', 'model');
  assert.equal(tc.markInterruptible('c1', false), true);
  assert.equal(tc.get('c1').interruptible, false);

  const r = tc.tryInterrupt('c1', { senderId: 'u2' });
  assert.equal(r.interrupted, false);
  assert.equal(r.reason, 'locked');
  assert.equal(tc.get('c1').superseded, false);
  assert.equal(tc.shouldDiscard('c1'), false);

  /** 方向性：true 不能解锁（哪怕权限再高） */
  assert.equal(tc.markInterruptible('c1', true), false);
  assert.equal(tc.get('c1').interruptible, false);
  const r2 = tc.tryInterrupt('c1', { senderId: 'u2', bucket: 'owner', mode: 'must' });
  assert.equal(r2.interrupted, false);
  assert.equal(r2.reason, 'locked');

  /** 重复收紧 / 不存在 key 都是无副作用 no-op */
  assert.equal(tc.markInterruptible('c1', false), false);
  assert.equal(tc.markInterruptible('nope', false), false);
});

test('T3b 默认可打断：未锁定的轮不写 false 就一直可命中；markInterruptible(true) 不改变现状', () => {
  const tc = mk();
  tc.begin('c1', c2c);
  tc.setStage('c1', 'model');
  assert.equal(tc.get('c1').interruptible, true);
  assert.equal(tc.markInterruptible('c1', true), false);
  assert.equal(tc.get('c1').interruptible, true);
  assert.equal(tc.tryInterrupt('c1', { senderId: 'u2' }).interrupted, true);
});

/* ------------------------------------------------------------------ */
/* T4 阶段闸                                                            */
/* ------------------------------------------------------------------ */

test('T4 阶段闸：preparing / review / sending / done 均不命中且不置位', () => {
  for (const stage of ['preparing', 'review', 'sending', 'done']) {
    const tc = mk();
    tc.begin('c1', c2c);
    if (stage !== 'preparing') assert.equal(tc.setStage('c1', stage), true);
    const r = tc.tryInterrupt('c1', { senderId: 'u2', bucket: 'owner', mode: 'must' });
    assert.equal(r.interrupted, false, `${stage} 不应被命中`);
    assert.equal(r.reason, 'stage', `${stage} 的拒因应是 stage，实际 ${r.reason}`);
    const e = tc.get('c1');
    assert.equal(e.superseded, false, `${stage} 不应置 superseded`);
    assert.equal(e.interrupted, false, `${stage} 不应置 interrupted`);
    assert.equal(e.stage, stage, `${stage} 阶段不应被改变`);
    assert.equal(tc.shouldDiscard('c1'), false);
  }
});

/* ------------------------------------------------------------------ */
/* T5 权限矩阵                                                          */
/* ------------------------------------------------------------------ */

test('T5 权限矩阵：私聊放行（c2c / dm / private）', () => {
  for (const kind of ['c2c', 'dm', 'private']) {
    const tc = mk();
    tc.begin('k', { chatId: 'k', senderId: 'owner-x', bucket: 'member', kind });
    tc.setStage('k', 'model');
    const r = tc.tryInterrupt('k', { senderId: 'stranger', bucket: 'member' });
    assert.equal(r.interrupted, true, `私聊 kind=${kind} 应放行`);
  }
});

test('T5b 权限矩阵：群聊 owner / 本轮触发者本人 / mode=must 放行', () => {
  {
    const tc = mk();
    tc.begin('g1', group());
    tc.setStage('g1', 'model');
    assert.equal(tc.tryInterrupt('g1', { senderId: 'owner-1', bucket: 'owner' }).interrupted, true, '群主人放行');
  }
  {
    const tc = mk();
    tc.begin('g1', group({ senderId: 'u1' }));
    tc.setStage('g1', 'model');
    assert.equal(tc.tryInterrupt('g1', { senderId: 'u1', bucket: 'member' }).interrupted, true, '本轮触发者本人放行');
  }
  {
    const tc = mk();
    tc.begin('g1', group());
    tc.setStage('g1', 'model');
    assert.equal(tc.tryInterrupt('g1', { senderId: 'u2', bucket: 'member', mode: 'must' }).interrupted, true, 'mode=must 放行');
  }
});

test('T5c 权限矩阵：群聊 admin / member / 空发送者一律拒，且不置 superseded', () => {
  for (const [who, bucket] of [['u2', 'admin'], ['u2', 'member'], ['u2', 'manager'], ['u2', 'helper'], ['u2', 'unknown']]) {
    const tc = mk();
    tc.begin('g1', group({ senderId: 'u1', bucket: 'member' }));
    tc.setStage('g1', 'model');
    const r = tc.tryInterrupt('g1', { senderId: who, bucket });
    assert.equal(r.interrupted, false, `群聊 ${bucket} 不应打断`);
    assert.equal(r.reason, 'permission');
    assert.equal(tc.get('g1').superseded, false);
    assert.equal(tc.get('g1').interrupted, false);
  }
  {
    /** 双方 senderId 都空：不能 空===空 误放行 */
    const tc = mk();
    tc.begin('g1', group({ senderId: '' }));
    tc.setStage('g1', 'model');
    const r = tc.tryInterrupt('g1', { senderId: '', bucket: 'member' });
    assert.equal(r.interrupted, false);
    assert.equal(r.reason, 'permission');
  }
  {
    /** 新消息一方空、旧轮非空：也不相等放行 */
    const tc = mk();
    tc.begin('g1', group({ senderId: 'u1' }));
    tc.setStage('g1', 'model');
    const r = tc.tryInterrupt('g1', { senderId: '', bucket: 'member' });
    assert.equal(r.interrupted, false);
    assert.equal(r.reason, 'permission');
  }
});

/* ------------------------------------------------------------------ */
/* T6 开关与 getter 容错                                                */
/* ------------------------------------------------------------------ */

test('T6 enabled=false 全拒（disabled），不置 superseded', () => {
  const tc = mk({ enabled: () => false });
  tc.begin('c1', c2c);
  tc.setStage('c1', 'model');
  const r = tc.tryInterrupt('c1', { senderId: 'u2', bucket: 'owner', mode: 'must' });
  assert.equal(r.interrupted, false);
  assert.equal(r.reason, 'disabled');
  assert.equal(tc.get('c1').superseded, false);
});

test('T6b enabled 抛错按开处理，不崩；hard 缺省 true、抛错按 true、false 仍不挡软打断', () => {
  const tc = mk({
    enabled: () => { throw new Error('boom-enabled'); },
    hard: () => { throw new Error('boom-hard'); },
  });
  tc.begin('c1', c2c);
  tc.setStage('c1', 'model');
  assert.equal(tc.hardEnabled(), true);
  assert.equal(tc.tryInterrupt('c1', { senderId: 'u2' }).interrupted, true, '抛错按开：仍可打断');

  const soft = mk({ hard: () => false });
  assert.equal(soft.hardEnabled(), false);
  soft.begin('c1', c2c);
  soft.setStage('c1', 'model');
  assert.equal(soft.tryInterrupt('c1', { senderId: 'u2' }).interrupted, true, '本批恒为软打断，hard=false 不挡判定');
  assert.equal(mk().hardEnabled(), true, '未传 hard 时缺省 true');
});

test('T6c enabled 热切：同一实例 开→关→开 立即生效', () => {
  let on = true;
  const tc = mk({ enabled: () => on });
  tc.begin('k1', c2c);
  tc.setStage('k1', 'model');
  assert.equal(tc.tryInterrupt('k1', { senderId: 'u2' }).interrupted, true, '开时命中');

  on = false;
  tc.begin('k2', c2c);
  tc.setStage('k2', 'model');
  const off = tc.tryInterrupt('k2', { senderId: 'u2' });
  assert.equal(off.interrupted, false);
  assert.equal(off.reason, 'disabled');
  assert.equal(tc.get('k2').superseded, false);

  on = true;
  tc.begin('k3', c2c);
  tc.setStage('k3', 'model');
  assert.equal(tc.tryInterrupt('k3', { senderId: 'u2' }).interrupted, true, '重新打开后立即可命中');
});

/* ------------------------------------------------------------------ */
/* T7 跨会话隔离                                                        */
/* ------------------------------------------------------------------ */

test('T7 跨会话隔离：A 会话命中不影响 B 会话的条目', () => {
  const tc = mk();
  tc.begin('A', { chatId: 'A', senderId: 'ua', bucket: 'member', kind: 'c2c' });
  tc.begin('B', { chatId: 'B', senderId: 'ub', bucket: 'member', kind: 'c2c' });
  tc.setStage('A', 'model');
  tc.setStage('B', 'model');

  assert.equal(tc.tryInterrupt('A', { senderId: 'x' }).interrupted, true);
  assert.equal(tc.shouldDiscard('A'), true);
  assert.equal(tc.shouldDiscard('B'), false);
  assert.equal(tc.get('B').superseded, false);
  assert.equal(tc.get('B').interrupted, false);
  assert.equal(tc.get('B').stage, 'model');
  assert.equal(tc.tryInterrupt('B', { senderId: 'y' }).interrupted, true, 'B 仍能被自己会话的新消息打断');

  tc.finish('A');
  assert.equal(tc.isActive('A'), false);
  assert.equal(tc.isActive('B'), true);
  assert.equal(tc.size(), 1);
});

test('T7b 两个 createTurnControl 实例互不影响（无模块级单例）', () => {
  const a = mk();
  const b = mk();
  a.begin('c1', c2c);
  a.setStage('c1', 'model');
  assert.equal(b.isActive('c1'), false);
  assert.equal(b.tryInterrupt('c1', { senderId: 'u2' }).interrupted, false);
  assert.equal(a.tryInterrupt('c1', { senderId: 'u2' }).interrupted, true);
  assert.equal(b.size(), 0);
  assert.equal(a.size(), 1);
});

/* ------------------------------------------------------------------ */
/* T8 入参异常                                                          */
/* ------------------------------------------------------------------ */

test('T8 空 key 全部 no-op；非字符串 key 归一 String；缺省入参不崩', () => {
  const tc = mk();
  assert.equal(tc.begin('', c2c), null);
  assert.equal(tc.begin(null), null);
  assert.equal(tc.begin(undefined), null);
  assert.equal(tc.begin(''), null);
  assert.equal(tc.size(), 0);
  assert.equal(tc.bind('', { agent: {} }), false);
  assert.equal(tc.setStage('', 'model'), false);
  assert.equal(tc.markInterruptible('', false), false);
  assert.deepEqual(tc.tryInterrupt(''), { interrupted: false, reason: 'no_active' });
  assert.equal(tc.shouldDiscard(''), false);
  assert.equal(tc.get(''), null);
  assert.equal(tc.finish(''), false);
  assert.equal(tc.isActive(''), false);

  /** 数字 / 对象 key 归一成字符串键，begin/get/tryInterrupt/finish 互通 */
  const e = tc.begin(123, { kind: 'c2c', senderId: 'u1' });
  assert.equal(e.key, '123');
  assert.equal(tc.isActive(123), true);
  assert.equal(tc.isActive('123'), true);
  tc.setStage(123, 'model');
  assert.equal(tc.get('123').stage, 'model');
  assert.equal(tc.tryInterrupt(123, { senderId: 'u2' }).interrupted, true);
  assert.equal(tc.finish('123'), true);

  /** 空 init / 空 input / 垃圾值都不抛 */
  const tc2 = mk();
  const blank = tc2.begin('x');
  assert.equal(blank.senderId, '');
  assert.equal(blank.bucket, '');
  assert.equal(blank.kind, '');
  assert.equal(tc2.bind('x', null), true);
  tc2.setStage('x', 'model');
  const r = tc2.tryInterrupt('x', null);
  assert.equal(r.interrupted, false, 'kind 缺省按群聊且无权限 → 拒');
  assert.equal(r.reason, 'permission');
});
