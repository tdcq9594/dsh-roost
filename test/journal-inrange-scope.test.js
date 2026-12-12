/**
 * 任务 037：`inRange` 补登记 `PLAN.journal`（`byDay` 明确不登记）。
 *
 * 为什么单独一份文件：`test/persona-scope.test.js` 的既有断言一条都不许改
 * （036 的结论靠它们锁着），新用例另起一份，互不干扰。
 *
 * 六条用例的分工：
 *   T1 包装层——隔离开时 `inRange` 的对象参数要换成物理键，并追加旧键；
 *   T2 真实库——经包装层写（落物理键），也必须经包装层读才命中。这正是
 *      036 之前「调用点自己算 scopeKey」想绕开的那个坑，漏登记就恒 0 行；
 *   T3 守卫——隔离关时参数逐字透传（一个字段都不改）；
 *   T4 守卫——`byDay` 仍是「某一天的全库记录」，被当 chatId 映射就恒空，
 *      每日整理与面板统计会一起废掉；
 *   T5 规格守卫——`'obj:0'` 不是 `0`，写成数字会去读字符串参数；
 *   T6 守卫——「不登记清单」里的方法一个都不许出现在 `PLAN.journal`。
 *
 * 跑法：node --test test/journal-inrange-scope.test.js
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PLAN, SCOPE_JOIN, createPersonaScope } from '../src/persona-scope.js';
import { createJournal, dayOf } from '../src/journal.js';

const CHAT = 'group:1';
const PHYS = CHAT + SCOPE_JOIN + 'lazycat';

const DIRS = [];
test.after(() => {
  for (const d of DIRS) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpDir() {
  const d = mkdtempSync(join(tmpdir(), 'roost-inrange-scope-'));
  DIRS.push(d);
  mkdirSync(d, { recursive: true });
  return d;
}

/** 与 `persona-scope.test.js` 同一套夹具写法：按 chatId 返回人格，归属账本给死值 */
function scope({ enabled = true, policy = 'shared', owner = '', byChat = {}, personaId = 'lazycat' } = {}) {
  return createPersonaScope({
    cfgOf: () => ({ persona: { scope: { enabled } } }),
    personaOf: () => personaId,
    ownership: { get: () => ({ policy, owner, byChat, marks: {} }), save: () => ({ ok: true }) },
  });
}

/** 记录所有调用参数的假 store，方法签名与真实模块一致 */
function fakeStore(names) {
  const calls = [];
  const store = {};
  for (const n of names) store[n] = (...args) => { calls.push({ n, args }); return []; };
  return { store, calls };
}

// ---------------------------------------------------------------- T1 包装层

test('T1 隔离开：inRange 的对象参数换成物理键，并追加逻辑旧键', () => {
  const s = scope({ enabled: true, policy: 'shared', personaId: 'lazycat' });
  const { store, calls } = fakeStore(['inRange']);
  const wj = s.wrapJournal(store);

  wj.inRange({ from: 1000, to: 2000, limit: 5, chatId: CHAT });

  assert.equal(calls.length, 1, '必须真的调到了 store.inRange');
  const arg = calls[0].args[0];
  assert.equal(arg.chatId, PHYS, `chatId 必须转成物理键（实际 ${arg.chatId}）——没转就是漏登记`);
  assert.ok(Array.isArray(arg.aliases) && arg.aliases.includes(CHAT),
    `aliases 必须含逻辑旧键 ${CHAT}（实际 ${JSON.stringify(arg.aliases)}）`);
  assert.equal(arg.from, 1000, 'from 原样透传');
  assert.equal(arg.to, 2000, 'to 原样透传');
  assert.equal(arg.limit, 5, 'limit 原样透传');
});

// ---------------------------------------------------------------- T2 真实库

test('T2 隔离开 + 真实 journal：经包装层写入的行，经包装层 inRange 传逻辑键能命中', () => {
  const dir = tmpDir();
  const j = createJournal({ file: join(dir, 'journal.sqlite'), log: () => {} });
  try {
    const s = scope({ enabled: true, policy: 'shared', personaId: 'lazycat' });
    const wj = s.wrapJournal(j);
    const at = Date.now() - 1000;

    /** 用逻辑键写（调用方只知道逻辑键），包装层负责落物理键 */
    const added = wj.add({ id: 'a1', at, chatId: CHAT, sender: 'u1', role: 'user', text: '今天搬家了' });
    assert.equal(added.added, true, '夹具没写进去，后面两条断言都会变成假锁');

    /** 夹具自检：行确实落在物理键下面，否则 T2 修前也会绿（假锁） */
    const underPhys = j.recent(PHYS, 10, 'chat');
    assert.equal(underPhys.length, 1, `行应落在物理键 ${PHYS} 下（实际 ${JSON.stringify(j.scanChats())}）`);
    assert.equal(underPhys[0].id, 'a1');

    /** 关键断言：传逻辑键经包装层读，旧键 alias 命中 */
    const rows = wj.inRange({ from: at - 5000, to: at + 5000, limit: 10, chatId: CHAT });
    assert.equal(rows.length, 1, `应命中 1 行（实际 ${rows.length}）——裸函数按逻辑键查物理键数据 = 0 行`);
    assert.equal(rows[0].id, 'a1');
  } finally {
    try { j.close(); } catch { /* 忽略 */ }
  }
});

// ---------------------------------------------------------------- T3 守卫

test('T3 隔离关：chatId 与 aliases 逐字透传，一个字段都不改', () => {
  const s = scope({ enabled: false, policy: 'shared', personaId: 'lazycat' });
  const { store, calls } = fakeStore(['inRange']);
  const wj = s.wrapJournal(store);

  wj.inRange({ from: 1, to: 2, limit: 3, chatId: CHAT, aliases: ['10001'] });

  assert.equal(calls.length, 1);
  const arg = calls[0].args[0];
  assert.equal(arg.chatId, CHAT, '关着时不许改 chatId');
  assert.deepEqual(arg.aliases, ['10001'], '关着时不许动 aliases（连去重都不做）');
  assert.equal(arg.from, 1);
  assert.equal(arg.to, 2);
  assert.equal(arg.limit, 3);
});

// ---------------------------------------------------------------- T4 守卫

test('T4 byDay 不许被当 chatId 映射：日期串原样到 store，真实库仍返回全库同日行', () => {
  const day = '2026-12-12';
  const s = scope({ enabled: true, policy: 'shared', personaId: 'lazycat' });

  /** (a) 包装层：日期串必须原样到 store，不能被映射成 `<日期>::p:lazycat` */
  const { store, calls } = fakeStore(['byDay']);
  const wrapped = s.wrapJournal(store);
  /**
   * 还要钉「压根没进包装表」：登记成 `'obj:0'` 时，日期串没有 `.chatId`，
   * `chatAt` 取到空串，`wrap()` 的 `if (!raw)` 会整条跳过、参数原样透传——
   * 只比对参数是抓不到的。所以这里直接比函数引用：没登记 = 保留裸函数。
   */
  assert.equal(wrapped.byDay, store.byDay,
    'byDay 不在登记表里，必须保留裸函数（一旦被包装，日期串就有被当 chatId 映射的风险）');
  wrapped.byDay(day);
  assert.equal(calls.length, 1, 'byDay 必须仍然可调用（包装层不许把它吞掉）');
  assert.equal(calls[0].args[0], day,
    `byDay 收到的是日期串本身（实际 ${JSON.stringify(calls[0].args[0])}）——被映射就恒空`);

  /** (b) 真实库：两个不同会话的同日行都要返回（全库语义） */
  const dir = tmpDir();
  const j = createJournal({ file: join(dir, 'journal.sqlite'), log: () => {} });
  try {
    const at = Date.now() - 1000;
    const wj = s.wrapJournal(j);
    wj.add({ id: 'b1', at, chatId: CHAT, sender: 'u1', role: 'user', text: '一号会话的话' });
    wj.add({ id: 'b2', at: at + 10, chatId: 'group:2', sender: 'u2', role: 'user', text: '二号会话的话' });

    const rows = wj.byDay(dayOf(at));
    const ids = rows.map((r) => r.id).sort();
    assert.deepEqual(ids, ['b1', 'b2'],
      `byDay 必须返回全库同日行（实际 ${JSON.stringify(ids)}）——登记了 byDay 会恒空`);
  } finally {
    try { j.close(); } catch { /* 忽略 */ }
  }
});

// ---------------------------------------------------------------- T5 规格守卫

test('T5 规格守卫：PLAN.journal.inRange 是 obj:0（不是数字 0）', () => {
  assert.deepEqual(PLAN.journal.inRange, ['obj:0', 'obj:0', 'read'],
    `inRange 的 chatId/aliases 都在第一个对象参数里，写成数字会去读字符串参数（实际 ${JSON.stringify(PLAN.journal.inRange)}）`);
});

// ---------------------------------------------------------------- T6 守卫

test('T6 不登记清单：byDay / get / activeIds / scanChats / rekey 一个都不许出现', () => {
  for (const name of ['byDay', 'get', 'activeIds', 'scanChats', 'rekey']) {
    assert.equal(Object.prototype.hasOwnProperty.call(PLAN.journal, name), false,
      `PLAN.journal 不许登记 ${name}：byDay 是全库按天查询（登记后恒空），其余是行 id / 维护类方法`);
  }
});
