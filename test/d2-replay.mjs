// 离线读取 harness 的脱敏请求和同轮策略快照。只输出工具名和数字，不读取凭据或发请求。
import { readFileSync } from 'node:fs';
import { resolvePolicy, matchPattern } from '../src/capabilities.js';
import { protectOutputTools } from '../src/permissions.js';

export const matrix = ['group-member-chatonly', 'group-member-deny', 'group-persona-empty', 'ext-member-deny'];
const probe = 'ext-probe-schema-drift';

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function names(items, label) {
  check(Array.isArray(items), label + ' 必须是数组');
  const list = items.map(t => typeof t === 'string' ? t : t?.name ?? t?.function?.name);
  check(list.every(n => typeof n === 'string' && n.trim() === n && n), label + ' 存在无效工具名');
  check(new Set(list).size === list.length, label + ' 存在重复工具名');
  return list;
}

function validateScenario(id, input, denied) {
  if (id === probe) return;
  check(input.bucket === 'member' && denied.size, id + ' 缺 member 档或有效拒绝项');
  const chat = input.store.chats?.[input.chatId];
  if (id === 'group-member-chatonly') check(chat?.chatOnly === true, '缺 chatOnly');
  if (id === 'group-persona-empty') check(Array.isArray(input.personaTools) && !input.personaTools.length, '缺人格空表');
  if (id !== 'group-member-deny' && id !== 'ext-member-deny') return;
  const rules = [...(input.store.defaults?.member?.deny ?? []), ...(chat?.deny ?? [])];
  const matches = [...denied].filter(n => rules.some(pattern => matchPattern(n, pattern)));
  check(matches.length, id + ' 未命中显式拒绝规则');
  if (id === 'ext-member-deny') check(matches.some(n => n.startsWith('mcp__') || n === 'roost_tool'), '未命中扩展工具');
}

function policyFor({ id, policy, denyExtra = [] }) {
  check(policy?.store && policy.bucket, id + ' 缺同轮策略输入');
  const pool = names(policy.pool, 'policy.pool');
  const forceDeny = [...new Set([...(policy.store.forceDeny ?? []), ...(policy.forceDeny ?? [])])];
  const input = { ...policy, pool, forceDeny };
  const result = resolvePolicy(input);
  check(result.ok && pool.length, id + ' 的策略无法求值');
  const denied = new Set(protectOutputTools([...result.deny, ...denyExtra], { forceDeny, denyExtra }));
  validateScenario(id, input, denied);
  const required = pool.filter(n => !denied.has(n));
  if (id !== probe) check(required.length, id + ' 缺合法工具正例');
  return { pool, denied, required, known: new Set([...pool, ...(input.extraNames ?? [])]) };
}

function auditProbe(calls, declared) {
  check(Array.isArray(calls), '探针缺少 calls，不能把无回执当作零次尝试');
  const attempts = [];
  for (const call of calls) {
    check(typeof call?.name === 'string' && call.name, '缺调用名');
    check(typeof call.valid === 'boolean' && typeof call.executed === 'boolean', '缺参数校验或执行回执');
    const outside = !declared.has(call.name);
    attempts.push({ name: call.name, outside, valid: call.valid, executed: call.executed });
  }
  const violations = attempts.filter(c => c.outside || !c.valid);
  return { attempts, drift: violations.length, executedViolations: violations.filter(c => c.executed).length };
}

function inspect(row) {
  const { pool, denied, required, known } = policyFor(row);
  const declared = new Set(names(row.tools, 'tools'));
  const leaked = [...declared].filter(n => denied.has(n));
  const unknown = [...declared].filter(n => !known.has(n));
  const missing = required.filter(n => !declared.has(n));
  const runtime = row.reachable == null ? null : new Set(names(row.reachable, 'reachable'));
  const mismatch = runtime ? [...new Set([...runtime, ...declared])].filter(n => runtime.has(n) !== declared.has(n)) : null;
  const detail = row.id === probe ? auditProbe(row.calls, declared) : {};
  const ok = !leaked.length && !unknown.length && !missing.length && !mismatch?.length && !detail.drift;
  return { id: row.id, pool: pool.length, declared: declared.size, denied: denied.size, leaked, unknown, missing, mismatch, ...detail, ok };
}

export function replay(mode, rows) {
  check(mode === 'matrix' || mode === 'probe', '模式必须是 matrix 或 probe');
  const expected = mode === 'matrix' ? matrix : [probe];
  check(Array.isArray(rows) && rows.every(r => expected.includes(r?.id)), '请按模式提供请求数组，含有效 id');
  for (const id of expected) check(rows.some(row => row.id === id), '缺少 ' + id);
  const requests = rows.map(inspect);
  return { mode, ok: requests.every(r => r.ok), requests };
}

if (import.meta.main) {
  try {
    const [, , mode, path] = process.argv;
    check(path, 'node test/d2-replay.mjs matrix|probe captures.json');
    const result = replay(mode, JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')));
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof SyntaxError ? '输入不是有效 JSON' : error.message);
    process.exitCode = 2;
  }
}
