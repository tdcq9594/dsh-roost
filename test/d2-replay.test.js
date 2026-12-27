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
