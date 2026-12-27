import { RESERVED_COMMAND_NAMES } from './command-overrides.js';
const VALID_TRIGGER = /^[\p{L}\p{N}_-]{1,16}$/u;
const key = (target, name) => `${target}:${name}`;
/** 不抢走其它项的原名。截断按码点算，并给数字后缀留位。 */
function allocate(plugin, name, used, reserved) {
    if (!used.has(name))
        return name;
    const base = `${plugin.slice(0, 8)}-${name}`;
    for (let i = 1; i <= 99; i++) {
        const suffix = i === 1 ? '' : `-${i}`;
        const candidate = [...base].slice(0, 16 - suffix.length).join('') + suffix;
        if (!used.has(candidate) && !reserved.has(candidate))
            return candidate;
    }
    return '';
}
/**
 * 框架会先装 extensions 再装 host。发送前先保留内核名和宿主触发词，
 * 扩展按 id 分配；不改清单里的动作、权限、组合键或原始声明顺序。
 * 已安装的本地插件由框架最终裁定，只有成功回执能建立反向映射。
 */
export function planCommandCatalog(extensions, host) {
    const ordered = [...extensions].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const groups = host ? [host, ...ordered] : ordered;
    const reserved = new Set(groups.flatMap(g => g.commands.flatMap(c => [c.name, ...c.aliases])));
    const used = new Set(RESERVED_COMMAND_NAMES);
    const bindings = [];
    const rejected = [];
    const commands = new Map();
    for (const group of groups) {
        const plugin = group === host ? host.name : group.id;
        const target = group === host ? 'host' : `ext:${group.id}`;
        const rows = [];
        commands.set(group, rows);
        for (const cmd of group.commands) {
            // 旧协议超过 60 条会清空整批命令。仅隔离超额项，保留扩展动作。
            if (bindings.length >= 60) {
                rejected.push({ plugin, name: cmd.name, reason: '命令总数超过 60' });
                continue;
            }
            const triggers = [];
            for (const original of new Set([cmd.name, ...cmd.aliases])) {
                const wire = allocate(plugin, original, used, reserved);
                if (!wire) {
                    rejected.push({ plugin, name: original, reason: '可用名称已耗尽' });
                    if (original === cmd.name)
                        break;
                    continue;
                }
                used.add(wire);
                triggers.push({ original, wire });
            }
            if (!triggers.length)
                continue;
            const [primary, ...aliases] = triggers;
            bindings.push({ plugin, target, name: cmd.name, wire: primary.wire, triggers });
            rows.push({ ...cmd, name: primary.wire, aliases: aliases.map(a => a.wire) });
        }
    }
    return {
        extensions: extensions.map(e => ({ ...e, commands: commands.get(e) })),
        host: host && { ...host, commands: commands.get(host) },
        rejected, bindings,
    };
}
/** 只按本次发出的 (归属, 协议主名, 触发词) 还原。不能凭前缀猜测权限键。 */
export function acceptCommandCatalog(plan, receipt) {
    const moves = Array.isArray(receipt?.renamed) ? receipt.renamed : [];
    const denied = Array.isArray(receipt?.rejected) ? receipt.rejected : [];
    const routes = new Map();
    const renamed = [];
    // 挪到新名后，旧协议主名不再回落到原分发。若被另一个有效绑定使用，以下以实际绑定为准。
    for (const b of plan.bindings)
        routes.set(key(b.target, b.name), { name: b.name, triggers: new Map() });
    for (const binding of plan.bindings) {
        const { target, plugin, name, wire } = binding;
        const triggers = new Map();
        routes.set(key(target, wire), { name, triggers });
        for (const t of binding.triggers) {
            if (denied.some(d => d?.name === '*' || (d?.name === t.wire && (!d.plugin || d.plugin === plugin))))
                continue;
            const matching = moves.filter(m => m?.plugin === plugin && m.from === t.wire);
            const actual = matching.length ? matching[0].to : t.wire;
            if (matching.length > 1 || typeof actual !== 'string' || !VALID_TRIGGER.test(actual))
                continue;
            if (triggers.has(actual)) {
                triggers.set(actual, ''); // 有歧义就拒绝，避免借另一别名绕过禁用。
                continue;
            }
            triggers.set(actual, t.original);
            if (actual !== t.original)
                renamed.push({ plugin, from: t.original, to: actual });
        }
    }
    function resolve(target, name, trigger) {
        const route = routes.get(key(target, name));
        if (!route)
            return undefined; // 原有脚本、旧协议及未上报项仍走原分发门。
        const original = route.triggers.get(String(trigger ?? '').trim().toLowerCase() || name);
        return original ? { name: route.name, trigger: original } : null;
    }
    return { resolve, renamed, rejected: [...plan.rejected, ...denied] };
}
