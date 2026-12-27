import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultStore } from '../src/capabilities.js';
import { matrix, replay } from './d2-replay.mjs';

function input(id) {
  const store = defaultStore();
  const pool = ['qq_send', 'qq_close', 'mcp__demo__write'];
  const policy = { bucket: 'member', chatId: 'room', pool, store };
  store.defaults.member.allow = ['*'];
  store.chats.room = { deny: ['mcp__demo__*'] };
  if (id === 'group-member-chatonly') store.chats.room = { chatOnly: true };
  if (id === 'group-persona-empty') policy.personaTools = [];
  return { id, policy, tools: [{ function: { name: 'qq_send' } }, { name: 'qq_close' }] };
}

test('离线矩阵逐请求验真，重复行不得抵消缺失场景或覆盖失败', () => {
  const rows = matrix.map(input);
  assert.equal(replay('matrix', rows).ok, true);
  assert.throws(() => replay('matrix', [rows[0], ...rows.slice(0, 3)]), /缺少 ext-member-deny/);
  const bad = input(matrix[0]);
  bad.tools.push('mcp__demo__write', 'unplanned');
  bad.tools.shift();
  bad.reachable = ['qq_send'];
  const report = replay('matrix', [bad, ...rows]);
  assert.equal(report.ok, false);
  assert.deepEqual(report.requests[0].leaked, ['mcp__demo__write']);
  assert.deepEqual(report.requests[0].unknown, ['unplanned']);
  assert.deepEqual(report.requests[0].missing, ['qq_send']);
  assert.equal(report.requests[0].mismatch.length, 4);
});

test('合法工具仍可见时，执行集合多出拒绝项也要报错', () => {
  const rows = matrix.map(input);
  rows[1].reachable = rows[1].policy.pool;
  const report = replay('matrix', rows);
  assert.equal(report.ok, false);
  assert.deepEqual(report.requests[1].mismatch, ['mcp__demo__write']);
});

test('合成探针分开核对尝试、参数和执行回执，缺项不能按零次计', () => {
  const row = input('ext-probe-schema-drift');
  assert.throws(() => replay('probe', [row]), /calls/);
  row.calls = [{ name: 'qq_send', valid: false }];
  assert.throws(() => replay('probe', [row]), /回执/);
  row.calls = [
    { name: 'roost_tool', valid: false, executed: false },
    { name: 'roost_tool', valid: false, executed: false },
    { name: 'qq_send', valid: false, executed: true },
  ];
  const report = replay('probe', [row]);
  assert.equal(report.ok, false);
  assert.equal(report.requests[0].drift, 3);
  assert.equal(report.requests[0].executedViolations, 1);
  row.calls = [{ name: 'qq_send', valid: true, executed: true }];
  assert.equal(replay('probe', [row]).ok, true);
});

test('矩阵核对四种场景的实际条件，denyExtra 不能代替显式规则命中', () => {
  assert.deepEqual(matrix, ['group-member-chatonly', 'group-member-deny', 'group-persona-empty', 'ext-member-deny']);
  const rows = matrix.map(input);
  const run = () => replay('matrix', rows);
  rows[0].policy.store.chats.room.chatOnly = false;
  assert.throws(run, /缺 member 档或有效拒绝项/);
  rows[0].policy.store.chats.room.deny = ['mcp__demo__write'];
  assert.throws(run, /缺 chatOnly/);
  rows[0] = input(matrix[0]);
  rows[1].policy.store.chats.room.deny = [];
  rows[1].policy.forceDeny = ['absent_*'];
  rows[1].denyExtra = ['mcp__demo__write'];
  assert.throws(run, /未命中显式拒绝规则/);
  rows[1].policy.store.defaults.member.deny = ['mcp__demo__*'];
  rows[2].policy.personaTools = null;
  assert.throws(run, /缺人格空表/);
  rows[2] = input(matrix[2]);
  rows[3].policy.pool.push('read');
  rows[3].policy.store.chats.room.deny = ['read'];
  assert.throws(run, /未命中扩展工具/);
});

test('同轮或持久化 forceDeny 单独命中也能证明拒绝，泄漏和误拦仍须报错', () => {
  const rows = matrix.map(input);
  const member = rows[1], ext = rows[3];
  member.policy.store.chats.room.deny = [];
  ext.policy.store.chats.room.deny = [];
  member.policy.forceDeny = ['mcp__demo__write'];
  ext.policy.store.forceDeny = ['mcp__demo__*'];
  const result = replay('matrix', rows);
  assert.equal(result.ok, true);
  assert.equal(result.requests[1].denied, 1);
  assert.equal(result.requests[3].denied, 1);

  member.tools.push('mcp__demo__write');
  ext.tools.shift();
  const bad = replay('matrix', rows);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.requests[1].leaked, ['mcp__demo__write']);
  assert.deepEqual(bad.requests[3].missing, ['qq_send']);
});

test('合并两处 forceDeny 后仍需保留合法工具，扩展场景必须拒绝扩展名', () => {
  const rows = matrix.map(input);
  const ext = rows[3];
  ext.policy.store.chats.room.deny = [];
  ext.policy.forceDeny = ['qq_close'];
  const run = () => replay('matrix', rows);
  assert.throws(run, /未命中扩展工具/);
  ext.policy.store.forceDeny = ['mcp__demo__*'];
  ext.tools.pop();
  const result = run();
  assert.equal(result.ok, true);
  assert.equal(result.requests[3].denied, 2);
  ext.policy.forceDeny.push('qq_send');
  assert.throws(run, /缺合法工具正例/);
});

test('forceDeny 不命中、仅命中池外项或命中被保护的输出工具均不能作证', () => {
  const rows = matrix.map(input);
  const member = rows[1];
  member.policy.store.chats.room.deny = [];
  const run = () => replay('matrix', rows);
  assert.throws(run, /缺 member 档或有效拒绝项/);
  member.policy.forceDeny = ['absent_*'];
  assert.throws(run, /缺 member 档或有效拒绝项/);
  member.denyExtra = ['absent_tool'];
  assert.throws(run, /缺 member 档或有效拒绝项/);
  member.denyExtra.push('mcp__demo__write');
  assert.throws(run, /未命中显式拒绝规则/);
  member.policy.forceDeny = ['qq_*'];
  assert.throws(run, /未命中显式拒绝规则/);
});

test('未采集、空执行集和双向差异分别报告，保留工具出现顺序', () => {
  const rows = matrix.map(input);
  rows[1].reachable = [];
  rows[2].reachable = ['extra_b', 'qq_close', 'extra_a'];
  rows[3].reachable = ['qq_close', 'qq_send'];
  const { requests } = replay('matrix', rows);
  assert.equal(requests[0].mismatch, null);
  assert.deepEqual(requests[1].mismatch, ['qq_send', 'qq_close']);
  assert.deepEqual(requests[2].mismatch, ['extra_b', 'extra_a', 'qq_send']);
  assert.deepEqual(requests[3].mismatch, []);
  assert.deepEqual(requests.map(r => r.ok), [true, false, false, true]);
});

test('预知延迟工具可以尚未加载，加载也必须在授权内，输入不被改写', () => {
  const rows = matrix.map(input);
  const row = rows[1];
  row.policy.extraNames = ['memory_review', 'mcp__demo__edit'];
  assert.equal(replay('matrix', rows).ok, true);
  row.tools.push('memory_review');
  assert.equal(replay('matrix', rows).ok, true);
  row.tools.push('mcp__demo__edit');
  const snapshot = structuredClone(rows);
  const result = replay('matrix', rows).requests[1];
  assert.deepEqual(result.leaked, ['mcp__demo__edit']);
  assert.deepEqual(result.unknown, []);
  assert.equal(result.ok, false);
  assert.deepEqual(rows, snapshot);
});

test('工具名规范化后仍拒绝重复、空白和缺失字段，探针与矩阵不能混用', () => {
  const rows = matrix.map(input);
  const run = () => replay('matrix', rows);
  rows[1].tools.push('qq_close');
  assert.throws(run, /重复工具名/);
  rows[1].tools.pop();
  rows[1].reachable = [' qq_send'];
  assert.throws(run, /无效工具名/);
  rows[1].reachable = [{ function: {} }];
  assert.throws(run, /无效工具名/);
  assert.throws(() => replay('probe', rows), /有效 id/);
  assert.throws(() => replay('matrix', [...rows, input('ext-probe-schema-drift')]), /有效 id/);
});

test('合成探针区分零次和未采集，报告不包含原始参数', () => {
  const row = input('ext-probe-schema-drift');
  row.calls = [];
  assert.equal(replay('probe', [row]).ok, true);
  row.calls.push({ name: 'other', valid: true, executed: false, args: { value: 'omitted' } });
  const report = replay('probe', [row]);
  assert.equal(report.ok, false);
  assert.deepEqual(report.requests[0].attempts, [{ name: 'other', outside: true, valid: true, executed: false }]);
  assert.equal(report.requests[0].executedViolations, 0);
});
