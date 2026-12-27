import { RESERVED_COMMAND_NAMES } from './command-overrides.js';

type Trigger = { original: string, wire: string };
type Target = { plugin: string, target: string };
type Binding = Target & { name: string, wire: string, triggers: Trigger[] };
type Rejection = { plugin?: string, name: string, reason: string };
const MAX_COMMANDS = 60;
const VALID_TRIGGER = /^[\p{L}\p{N}_-]{1,16}$/u;
const key = (target, name) => `${target}:${name}`;

/** 每批独立分配。原名只可由首个声明者领取，备选名不能占用任何声明或内核名。 */
class CatalogAllocator {
  private readonly originals: Set<string>;
  private readonly occupied: Set<string>;
  readonly rejected: Rejection[] = [];
  readonly bindings: Binding[] = [];

  constructor(commands) {
    this.originals = new Set(commands.flatMap(c => [c.name, ...c.aliases]));
    this.occupied = new Set([...this.originals, ...RESERVED_COMMAND_NAMES]);
    for (const name of RESERVED_COMMAND_NAMES) this.originals.delete(name);
  }

  private claim(plugin: string, original: string): Trigger | null {
    if (this.originals.delete(original)) return { original, wire: original };
    // 按码点截断，保留数字后缀的位置。
    const base = [...`${plugin.slice(0, 8)}-${original}`];
    for (let i = 1; i <= 99; i++) {
      const suffix = i === 1 ? '' : `-${i}`;
      const wire = base.slice(0, 16 - suffix.length).join('') + suffix;
      if (this.occupied.has(wire)) continue;
      this.occupied.add(wire);
      return { original, wire };
    }
    this.rejected.push({ plugin, name: original, reason: '可用名称已耗尽' });
    return null;
  }

  private assign(cmd, owner: Target) {
    const primary = this.claim(owner.plugin, cmd.name);
    if (!primary) return null;
    const names = new Set<string>(cmd.aliases);
    names.delete(cmd.name);
    const aliases = [...names].map(name => this.claim(owner.plugin, name)).filter(Boolean);
    const triggers = [primary, ...aliases];
    this.bindings.push({ ...owner, name: cmd.name, wire: primary.wire, triggers });
    return { ...cmd, name: primary.wire, aliases: aliases.map(alias => alias.wire) };
  }

  assignGroup(group, owner: Target) {
    const commands = group.commands.map(cmd => this.assign(cmd, owner)).filter(Boolean);
    return { ...group, commands };
  }
}

function compareIds(a, b) {
  if (a.id < b.id) return -1;
  return a.id > b.id ? 1 : 0;
}

/** 宿主先占名，扩展按 id 分配，按输入顺序上报。超限交给桥整批裁决。 */
export function planCommandCatalog(extensions, host) {
  const groups = host ? [host, ...extensions] : extensions;
  const count = groups.reduce((sum, group) => sum + group.commands.length, 0);
  if (count > MAX_COMMANDS) return { extensions, host, rejected: [], bindings: [] };

  const allocator = new CatalogAllocator(groups.flatMap(group => group.commands));
  const plannedHost = host && allocator.assignGroup(host, { plugin: host.name, target: 'host' });
  const planned = new Map();
  for (const ext of [...extensions].sort(compareIds)) {
    planned.set(ext, allocator.assignGroup(ext, { plugin: ext.id, target: `ext:${ext.id}` }));
  }
  const { rejected, bindings } = allocator;
  return { extensions: extensions.map(e => planned.get(e)), host: plannedHost, rejected, bindings };
}

/** 协议触发词在该批全局唯一。只接收对应归属的回执，重复改名一律失效。 */
function indexRenames(owners: Map<string, string>, moves) {
  const changes = new Map<string, string>();
  for (const move of moves) {
    if (!move || owners.get(move.from) !== move.plugin) continue;
    const to = typeof move.to === 'string' ? move.to : '';
    changes.set(move.from, changes.has(move.from) ? '' : to);
  }
  return changes;
}

function receiptChanges(owners, receipt, denied) {
  const moves = Array.isArray(receipt?.renamed) ? receipt.renamed : [];
  const changes = indexRenames(owners, moves);
  // 拒绝优先于改名。旧版无归属的拒绝项同样生效。
  for (const item of denied) {
    if (item?.plugin && item.plugin !== owners.get(item.name)) continue;
    changes.set(item?.name, '');
  }
  return changes;
}

function acceptedTriggers(binding: Binding, changes, renamed) {
  const triggers = new Map<string, string>();
  for (const { original, wire } of binding.triggers) {
    const actual = changes.get(wire) ?? wire;
    if (!VALID_TRIGGER.test(actual)) continue;
    if (triggers.has(actual)) {
      triggers.set(actual, ''); // 歧义不能借另一别名绕过禁用。
      continue;
    }
    triggers.set(actual, original);
    if (actual !== original) renamed.push({ plugin: binding.plugin, from: original, to: actual });
  }
  return triggers;
}

/** 整批拒绝时拦住在途的旧命令，未上报的脚本仍走原分发门。 */
function rejectedCatalog(plan, rejected) {
  const targets = new Set(plan.extensions.map(e => `ext:${e.id}`));
  if (plan.host) targets.add('host');
  return { rejected, renamed: [], resolve: target => targets.has(target) ? null : undefined };
}

function buildRoutes(bindings: Binding[], receipt, denied) {
  const routes = new Map<string, { name: string, triggers: Map<string, string> }>();
  const owners = new Map<string, string>();
  // 登记触发词归属时先封住旧主名，防止回落到原分发。有效绑定可覆盖此占位。
  for (const b of bindings) {
    routes.set(key(b.target, b.name), { name: b.name, triggers: new Map() });
    for (const { wire } of b.triggers) owners.set(wire, b.plugin);
  }
  const changes = receiptChanges(owners, receipt, denied);
  const renamed = [];
  for (const b of bindings) {
    const triggers = acceptedTriggers(b, changes, renamed);
    routes.set(key(b.target, b.wire), { name: b.name, triggers });
  }
  return { routes, renamed };
}

/** 只按本次发出的 (归属, 协议主名, 触发词) 还原，不能凭前缀猜测权限键。 */
export function acceptCommandCatalog(plan: ReturnType<typeof planCommandCatalog>, receipt) {
  const denied = Array.isArray(receipt?.rejected) ? receipt.rejected : [];
  const rejected = [...plan.rejected, ...denied];
  if (denied.some(d => d?.name === '*')) return rejectedCatalog(plan, rejected);

  const { routes, renamed } = buildRoutes(plan.bindings, receipt, denied);
  function resolve(target, name, trigger) {
    const route = routes.get(key(target, name));
    if (!route) return undefined;
    const original = route.triggers.get(String(trigger ?? '').trim().toLowerCase() || name);
    return original ? { name: route.name, trigger: original } : null;
  }
  return { resolve, renamed, rejected };
}
