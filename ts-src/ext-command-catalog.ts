import { RESERVED_COMMAND_NAMES } from './command-overrides.js';

type Trigger = { original: string, wire: string };
type Binding = {
  plugin: string, target: string, name: string, wire: string, triggers: Trigger[],
};
const VALID_TRIGGER = /^[\p{L}\p{N}_-]{1,16}$/u;
const key = (target, name) => `${target}:${name}`;

/** 不抢走其它项的原名。截断按码点算，并给数字后缀留位。 */
function allocate(plugin, name, used, reserved) {
  if (!used.has(name)) return name;
  const base = `${plugin.slice(0, 8)}-${name}`;
  for (let i = 1; i <= 99; i++) {
    const suffix = i === 1 ? '' : `-${i}`;
    const candidate = [...base].slice(0, 16 - suffix.length).join('') + suffix;
    if (!used.has(candidate) && !reserved.has(candidate)) return candidate;
  }
  return '';
}

const MAX_COMMANDS = 60;
type Rejection = { plugin?: string, name: string, reason: string };
type Target = { plugin: string, target: string };

function createAllocator(groups) {
  const reserved = new Set(groups.flatMap(g => g.commands.flatMap(c => [c.name, ...c.aliases])));
  const used = new Set(RESERVED_COMMAND_NAMES);
  const rejected: Rejection[] = [];
  const bindings: Binding[] = [];

  function claim(plugin: string, original: string): Trigger | null {
    const wire = allocate(plugin, original, used, reserved);
    if (!wire) {
      rejected.push({ plugin, name: original, reason: '可用名称已耗尽' });
      return null;
    }
    used.add(wire);
    return { original, wire };
  }

  function assign(cmd, owner: Target) {
    const primary = claim(owner.plugin, cmd.name);
    if (!primary) return null;
    const aliases = [];
    const triggers = [primary];
    const names = new Set<string>(cmd.aliases);
    names.delete(cmd.name);
    for (const name of names) {
      const alias = claim(owner.plugin, name);
      if (!alias) continue;
      triggers.push(alias);
      aliases.push(alias.wire);
    }
    bindings.push({ ...owner, name: cmd.name, wire: primary.wire, triggers });
    return { ...cmd, name: primary.wire, aliases };
  }

  function assignGroup(group, owner: Target) {
    const commands = group.commands.map(cmd => assign(cmd, owner)).filter(Boolean);
    return { ...group, commands };
  }
  return { assignGroup, rejected, bindings };
}

/**
 * 框架先装 extensions 再装 host。这里先为宿主占名，扩展按 id 避让，
 * 上报时恢复原顺序。超限必须原样交给桥整批裁决，不能因避让或截断改变计数。
 */
export function planCommandCatalog(extensions, host) {
  const groups = host ? [host, ...extensions] : extensions;
  const count = groups.reduce((sum, group) => sum + group.commands.length, 0);
  if (count > MAX_COMMANDS) return { extensions, host, rejected: [], bindings: [] };

  const { assignGroup, rejected, bindings } = createAllocator(groups);
  const plannedHost = host && assignGroup(host, { plugin: host.name, target: 'host' });
  const planned = new Map();
  const ordered = [...extensions].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  for (const ext of ordered) {
    planned.set(ext, assignGroup(ext, { plugin: ext.id, target: `ext:${ext.id}` }));
  }
  return { extensions: extensions.map(e => planned.get(e)), host: plannedHost, rejected, bindings };
}

function actualTrigger(plugin, wire, moves, denied) {
  if (denied.some(d => d?.name === wire && (!d.plugin || d.plugin === plugin))) return null;
  const matching = moves.filter(m => m?.plugin === plugin && m.from === wire);
  if (matching.length > 1) return null;
  const actual = matching.length ? matching[0].to : wire;
  return typeof actual === 'string' && VALID_TRIGGER.test(actual) ? actual : null;
}

function acceptedTriggers(binding: Binding, moves, denied, renamed) {
  const triggers = new Map<string, string>();
  const { plugin } = binding;
  for (const { original, wire } of binding.triggers) {
    const actual = actualTrigger(plugin, wire, moves, denied);
    if (!actual) continue;
    if (triggers.has(actual)) {
      triggers.set(actual, ''); // 有歧义就拒绝，避免借另一别名绕过禁用。
      continue;
    }
    triggers.set(actual, original);
    if (actual !== original) renamed.push({ plugin, from: original, to: actual });
  }
  return triggers;
}

/** 整批拒绝时也要挡住在途的旧命令；未参与上报的脚本仍走原分发门。 */
function rejectedCatalog(plan, rejected) {
  const targets = new Set(plan.extensions.map(e => `ext:${e.id}`));
  if (plan.host) targets.add('host');
  return { rejected, renamed: [], resolve: target => targets.has(target) ? null : undefined };
}

/** 只按本次发出的 (归属, 协议主名, 触发词) 还原。不能凭前缀猜测权限键。 */
export function acceptCommandCatalog(plan: ReturnType<typeof planCommandCatalog>, receipt) {
  const moves = Array.isArray(receipt?.renamed) ? receipt.renamed : [];
  const denied = Array.isArray(receipt?.rejected) ? receipt.rejected : [];
  const rejected = [...plan.rejected, ...denied];
  if (denied.some(d => d?.name === '*')) return rejectedCatalog(plan, rejected);

  const routes = new Map<string, { name: string, triggers: Map<string, string> }>();
  const renamed = [];
  // 挪到新名后，旧主名不再回落到原分发。另一个有效绑定使用时，以实际绑定为准。
  for (const b of plan.bindings) routes.set(key(b.target, b.name), { name: b.name, triggers: new Map() });
  for (const b of plan.bindings) {
    const triggers = acceptedTriggers(b, moves, denied, renamed);
    routes.set(key(b.target, b.wire), { name: b.name, triggers });
  }

  function resolve(target, name, trigger) {
    const route = routes.get(key(target, name));
    if (!route) return undefined;
    const original = route.triggers.get(String(trigger ?? '').trim().toLowerCase() || name);
    return original ? { name: route.name, trigger: original } : null;
  }
  return { resolve, renamed, rejected };
}
