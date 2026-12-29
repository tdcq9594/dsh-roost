import { RESERVED_COMMAND_NAMES } from './command-overrides.js';

type Trigger = { original: string, wire: string };
type Target = { plugin: string, target: string };
type Binding = Target & { name: string, wire: string, triggers: Trigger[] };
type Rejection = { plugin?: string, name: string, reason: string };
type Route = { name: string, triggers: Map<string, string> };
const MAX_COMMANDS = 60;
const VALID_TRIGGER = /^[\p{L}\p{N}_-]{1,16}$/u;
// 协议第一次避让不带数字，随后依次尝试 -2 到 -99。
const SUFFIXES = ['', ...Array.from({ length: 98 }, (_, i) => `-${i + 2}`)];
const key = (target, name) => `${target}:${name}`;

/** 每批独立分配。原名只可由首个声明者领取，备选名不能占用任何声明或内核名。 */
class CatalogAllocator {
  private readonly originals: Set<string>;
  private readonly releasedNames: Set<string>;
  private readonly occupied: Set<string>;
  private readonly released: Set<any>;
  readonly rejected: Rejection[] = [];
  readonly bindings: Binding[] = [];

  constructor(commands, released = new Set<any>()) {
    this.released = released;
    this.originals = new Set();
    this.releasedNames = new Set();
    for (const c of commands) {
      const bucket = released.has(c) ? this.releasedNames : this.originals;
      bucket.add(c.name);
      for (const alias of c.aliases) bucket.add(alias);
    }
    // 同名的未停用声明优先占住原名，停用声明只保留无人声明的那部分。
    for (const name of this.originals) this.releasedNames.delete(name);
    this.occupied = new Set([...this.originals, ...RESERVED_COMMAND_NAMES]);
    RESERVED_COMMAND_NAMES.forEach(name => {
      this.originals.delete(name);
      this.releasedNames.delete(name);
    });
  }

  private takeOriginal(original: string): boolean {
    const fromOriginals = this.originals.delete(original);
    const fromReleased = this.releasedNames.delete(original);
    if (!fromOriginals && !fromReleased) return false;
    this.occupied.add(original);
    return true;
  }

  private blocked(wire: string): boolean {
    return [this.occupied, this.originals, this.releasedNames].some(set => set.has(wire));
  }

  private claim(plugin: string, original: string, allowOriginal = true): Trigger | null {
    if (allowOriginal && this.takeOriginal(original)) return { original, wire: original };
    // 按码点截断，保留数字后缀的位置。
    const base = [...`${plugin.slice(0, 8)}-${original}`];
    for (const suffix of SUFFIXES) {
      const wire = base.slice(0, 16 - suffix.length).join('') + suffix;
      if (this.blocked(wire)) continue;
      this.occupied.add(wire);
      return { original, wire };
    }
    this.rejected.push({ plugin, name: original, reason: '可用名称已耗尽' });
    return null;
  }

  private assign(cmd, owner: Target) {
    const releasePrimary = this.released.has(cmd);
    if (releasePrimary && !cmd.aliases.length) return null;
    const primary = this.claim(owner.plugin, cmd.name, !releasePrimary);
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

  /** 分配按 id 排序，输出仍保留声明顺序。同一对象重复出现时沿用最后一次分配。
   *  未停用命令先分，停用命令的别名不会抢在别人前面占名。 */
  assignExtensions(extensions) {
    const planned = new Map();
    const sorted = [...extensions].sort(compareIds);
    const slots = sorted.map(ext => {
      const owner = { plugin: ext.id, target: `ext:${ext.id}` };
      const results = ext.commands.map(cmd => this.released.has(cmd) ? undefined : this.assign(cmd, owner));
      return { ext, owner, results };
    });
    for (const slot of slots) {
      const pending = slot.ext.commands
        .map((cmd, i) => ({ cmd, i }))
        .filter(({ cmd }) => this.released.has(cmd));
      for (const { cmd, i } of pending) slot.results[i] = this.assign(cmd, slot.owner);
    }
    for (const slot of slots) {
      planned.set(slot.ext, { ...slot.ext, commands: slot.results.filter(Boolean) });
    }
    return extensions.map(ext => planned.get(ext));
  }
}

function compareIds(a, b) {
  if (a.id < b.id) return -1;
  return a.id > b.id ? 1 : 0;
}

/** 宿主先占名，扩展按 id 分配，按输入顺序上报。超限交给桥整批裁决。 */
export function planCommandCatalog(extensions, host) {
  const groups = [host, ...extensions].filter(Boolean);
  const count = groups.reduce((sum, group) => sum + group.commands.length, 0);
  if (count > MAX_COMMANDS) return { extensions, host, rejected: [], bindings: [] };

  const released = new Set<any>();
  for (const ext of extensions) {
    for (const cmd of ext.commands) {
      if (cmd.hidden === true) released.add(cmd);
    }
  }
  const allocator = new CatalogAllocator(groups.flatMap(group => group.commands), released);
  const plannedHost = host && allocator.assignGroup(host, { plugin: host.name, target: 'host' });
  const planned = allocator.assignExtensions(extensions);
  const { rejected, bindings } = allocator;
  return { extensions: planned, host: plannedHost, rejected, bindings };
}

/** 旧桥可不返回列表。保留原始拒绝明细供展示，匹配时才跳过空项。 */
function readReceipt(receipt) {
  const { renamed, rejected } = receipt ?? {};
  const moves = Array.isArray(renamed) ? renamed.filter(Boolean) : [];
  const rows = Array.isArray(rejected) ? rejected : [];
  return { moves, rows, denied: rows.filter(Boolean) };
}

/** 先登记拒绝。重复改名与被拒后再改名均维持失效，不能靠后来的回执恢复。 */
function receiptChanges(owners: Map<string, string>, { moves, denied }) {
  const changes = new Map<string, string>();
  denied.forEach(({ name, plugin }) => {
    if (!plugin || owners.get(name) === plugin) changes.set(name, '');
  });
  moves.forEach(({ from, to, plugin }) => {
    if (owners.get(from) !== plugin) return;
    const valid = typeof to === 'string' && !changes.has(from);
    changes.set(from, valid ? to : '');
  });
  return changes;
}

function acceptedTriggers(binding: Binding, changes: Map<string, string>, renamed) {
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

function buildRoutes(bindings: Binding[], receipt) {
  const routes = new Map<string, Route>();
  const owners = new Map<string, string>();
  // 登记触发词归属时先封住旧主名，防止回落到原分发。有效绑定可覆盖此占位。
  for (const { target, name, plugin, triggers } of bindings) {
    routes.set(key(target, name), { name, triggers: new Map() });
    triggers.forEach(({ wire }) => owners.set(wire, plugin));
  }
  const changes = receiptChanges(owners, receipt);
  const renamed = [];
  bindings.forEach(b => {
    const triggers = acceptedTriggers(b, changes, renamed);
    routes.set(key(b.target, b.wire), { name: b.name, triggers });
  });
  return { routes, renamed };
}

/** 只按本次发出的 (归属, 协议主名, 触发词) 还原，不能凭前缀猜测权限键。 */
export function acceptCommandCatalog(plan: ReturnType<typeof planCommandCatalog>, receipt) {
  const report = readReceipt(receipt);
  const rejected = [...plan.rejected, ...report.rows];
  if (report.denied.some(d => d.name === '*')) return rejectedCatalog(plan, rejected);

  const { routes, renamed } = buildRoutes(plan.bindings, report);
  function resolve(target, name, trigger) {
    const route = routes.get(key(target, name));
    if (!route) return undefined;
    const original = route.triggers.get(String(trigger ?? '').trim().toLowerCase() || name);
    return original ? { name: route.name, trigger: original } : null;
  }
  return { resolve, renamed, rejected };
}
