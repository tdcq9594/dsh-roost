// 离线读取 harness 的脱敏请求和同轮策略快照。只输出工具名和数字，不读取凭据或发请求。
import { readFileSync } from 'node:fs';
import { resolvePolicy, matchPattern } from '../src/capabilities.js';
import { protectOutputTools } from '../src/permissions.js';

const probe = 'ext-probe-schema-drift';

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function names(items, label) {
  check(Array.isArray(items), label + ' 必须是数组');
  const list = items.map(t => typeof t === 'string' ? t : t?.name ?? t?.function?.name);
  const invalid = label + ' 存在无效工具名';
  for (const name of list) {
    check(typeof name === 'string', invalid);
    check(name.length && name.trim() === name, invalid);
  }
  const unique = new Set(list);
  check(unique.size === list.length, label + ' 存在重复工具名');
  return unique;
}

// 与 resolvePolicy 的三类拒绝规则对齐。forced 已合并同轮和持久化的 forceDeny。
function explicitDenials({ id, policy, chat, denied, forced }) {
  const member = policy.store.defaults?.member;
  const rules = [...(member?.deny ?? []), ...(chat?.deny ?? []), ...forced];
  const matches = [...denied].filter(name => rules.some(pattern => matchPattern(name, pattern)));
  check(matches.length, id + ' 未命中显式拒绝规则');
  return matches;
}

// 必需场景清单与各自的验收条件共用一份定义。
const scenarios = {
  'group-member-chatonly'({ chat }) {
    check(chat?.chatOnly === true, '缺 chatOnly');
  },
  'group-member-deny': explicitDenials,
  'group-persona-empty'({ policy }) {
    const tools = policy.personaTools;
    check(Array.isArray(tools) && tools.length === 0, '缺人格空表');
  },
  'ext-member-deny'(context) {
    const matches = explicitDenials(context);
    check(matches.some(n => n.startsWith('mcp__') || n === 'roost_tool'), '未命中扩展工具');
  },
};
export const matrix = Object.keys(scenarios);

function policyFor({ id, policy, denyExtra = [] }) {
  check(policy?.store && policy.bucket, id + ' 缺同轮策略输入');
  const pool = names(policy.pool, 'policy.pool');
  const forceDeny = [...new Set([...(policy.store.forceDeny ?? []), ...(policy.forceDeny ?? [])])];
  const result = resolvePolicy({ ...policy, pool: [...pool], forceDeny });
  check(result.ok && pool.size, id + ' 的策略无法求值');
  const denied = new Set(protectOutputTools([...result.deny, ...denyExtra], { forceDeny, denyExtra }));
  const required = pool.difference(denied);
  const known = pool.union(new Set(policy.extraNames));
  return { pool, denied, required, known, forced: result.forced };
}

function auditProbe(calls, declared) {
  check(Array.isArray(calls), '探针缺少 calls，不能把无回执当作零次尝试');
  const attempts = Array.from(calls, call => {
    check(typeof call?.name === 'string' && call.name, '缺调用名');
    check(typeof call.valid === 'boolean' && typeof call.executed === 'boolean', '缺参数校验或执行回执');
    const { name, valid, executed } = call;
    return { name, outside: !declared.has(name), valid, executed };
  });
  const violations = attempts.filter(c => c.outside || !c.valid);
  return { attempts, drift: violations.length, executedViolations: violations.filter(c => c.executed).length };
}

function auditScenario(row, declared, { required, denied, known, forced }) {
  const { id, policy } = row;
  if (id === probe) return auditProbe(row.calls, declared);
  // denyExtra 可能包含池外工具。只有本轮已知且最终被收走的工具可以作证。
  const effective = denied.intersection(known);
  check(policy.bucket === 'member' && effective.size, id + ' 缺 member 档或有效拒绝项');
  const chat = policy.store.chats?.[policy.chatId];
  scenarios[id]({ id, policy, chat, denied: effective, forced });
  check(required.size, id + ' 缺合法工具正例');
  return {};
}

function inspect(row) {
  const policy = policyFor(row);
  const { pool, denied, required, known } = policy;
  const declared = names(row.tools, 'tools');
  const detail = auditScenario(row, declared, policy);
  const leaked = [...declared].filter(n => denied.has(n));
  const unknown = [...declared.difference(known)];
  const missing = [...required.difference(declared)];
  // 未采集执行集合时保留 null。已采集的空集合仍须双向比对。
  const mismatch = row.reachable == null ? null : [...names(row.reachable, 'reachable').symmetricDifference(declared)];
  const clean = [leaked, unknown, missing, mismatch].every(list => !list?.length);
  return {
    id: row.id, pool: pool.size, declared: declared.size, denied: denied.size,
    leaked, unknown, missing, mismatch, ...detail, ok: clean && !detail.drift,
  };
}

export function replay(mode, rows) {
  check(mode === 'matrix' || mode === 'probe', '模式必须是 matrix 或 probe');
  const expected = mode === 'matrix' ? matrix : [probe];
  const invalid = '请按模式提供请求数组，含有效 id';
  check(Array.isArray(rows), invalid);
  const seen = new Set(rows.map(row => row?.id));
  for (const id of seen) check(expected.includes(id), invalid);
  for (const id of expected) check(seen.has(id), '缺少 ' + id);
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
