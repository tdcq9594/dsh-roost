// 仅供本地已授权的内核包和检出。使用实际 host 函数和工具定义，在 ToolStep 投影后停止。
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { actualHostDefs } from './d2-host-definitions.js';
import { matrix } from './d2-replay.mjs';
import { defaultStore, resolvePolicy } from '../src/capabilities.js';
import { forcedDenyTools } from '../src/features.js';
import { shapeTool, BG_TOOLS } from '../src/tools.js';
import { buildRoostToolDefs } from '../src/roost-tools.js';
import { SUBSCRIPTION_TOOLS } from '../src/subscription-tools.js';
import { RAW_SUBAGENT_DENY } from '../src/subagent-bridge.js';

function settings(id) {
  const store = defaultStore();
  const turn = { bucket: 'member', chatId: 'room', mode: 'all' };
  if (id === 'group-member-chatonly') {
    store.defaults.member.allow = ['*'];
    store.chats.room = { chatOnly: true };
  }
  if (id === 'group-member-deny') store.chats.room = { deny: ['qq_search', 'qq_group_info'] };
  if (id === 'group-persona-empty') turn.personaTools = [];
  if (id === 'ext-member-deny') {
    store.groups.ext_demo = { match: ['mcp__demo__*'] };
    store.defaults.member.allow.push('group:ext_demo');
    store.defaults.member.deny = ['mcp__demo__write'];
  }
  return { store, turn };
}

function hostPlanner(root) {
  const src = readFileSync(join(root, 'src/host.js'), 'utf8');
  const start = src.indexOf('function planByCapabilities(');
  const end = src.indexOf('async function tightenForSteer', start);
  if (start < 0 || end < 0) throw new Error('host.js 结构已更改，需定位实际策略入口');
  return Function('env', 'with (env) {' + src.slice(start, end) + '\nreturn restrictTurnTools; }');
}

function environment(store, permissions, observe) {
  return {
    ...permissions, cfg: {}, log: { info() {}, warn() {} },
    capStore: { enabled: () => true, get: () => store, observe() {} },
    resolvePolicy(input) { observe(input); return resolvePolicy(input); },
    forcedDenyTools, loaderPreknown: () => [], RAW_SUBAGENT_DENY, BG_TOOLS, SUBSCRIPTION_TOOLS,
    TASK_TOOL_NAME: 'roost_task', extRejections: null,
    qqToolRegistry: { setDenied() {}, wrapRestore: (_, off) => off },
  };
}

async function capture(id, native, plugin, definitions) {
  const { store, turn } = settings(id);
  const agent = await native.nativeAgent();
  const target = plugin.permissions.toolRegistrationAgent?.(agent) ?? agent;
  for (const tool of definitions) target.ctx.tools.register(tool);
  let policy;
  const restrict = plugin.planner(environment(store, plugin.permissions, input => { policy = input; }));
  const cut = restrict(agent, turn);
  if (!cut.ok && !cut.nothing) throw new Error(id + ' 未能建立限制 ' + cut.reason);
  try {
    const tools = agent.declarations();
    const reachable = policy.pool.filter(n => agent.ctx.tools.get(n, agent));
    return { id, policy, tools, reachable };
  } finally {
    cut.off?.();
  }
}

export async function captureMatrix(native, root = resolve(import.meta.dirname, '..')) {
  const permissions = await import(pathToFileURL(join(root, 'src/permissions.js')).href);
  const plugin = { permissions, planner: hostPlanner(root) };
  const { all } = actualHostDefs();
  if (all.length !== 48) throw new Error('宿主工具池已变化，请重新核对');
  const definitions = [...all, ...buildRoostToolDefs()].map(d => shapeTool(d, null));
  definitions.push(native.definition('mcp__demo__read'), native.definition('mcp__demo__write'));
  const rows = [];
  for (const id of matrix) rows.push(await capture(id, native, plugin, definitions));
  return rows;
}

if (import.meta.main) {
  const [, , bundle, checkout] = process.argv;
  if (!bundle) throw new Error('node test/d2-native-matrix.mjs <native.mjs> [授权检出目录]');
  const native = await import(pathToFileURL(resolve(bundle)).href);
  const rows = await captureMatrix(native, checkout && resolve(checkout));
  console.log(JSON.stringify(rows));
}
