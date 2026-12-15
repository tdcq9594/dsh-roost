/**
 * 订阅中心 S2b · 聊天内三工具 + 文本/权限守卫（064）
 *
 * 纯逻辑 + 工具定义/注册：依赖全部注入（`hub` / `currentRoom` / `currentText` /
 * `permission`），不直接读 `dataDir` / `fs`，便于单测，也避免把宿主闭包拖进
 * 这个模块。
 *
 * 三条硬边界（不只靠「模型看不到工具」，执行层再验一遍）：
 *   1. 权限：群聊只认 owner/admin，私聊只认 owner 或主人 openid 本人；
 *   2. 会话：`hub.matchReport()` 是全局匹配，必须再校验 `row.room === 当前 room`，
 *      否则跨会话泄露 / 误取消；
 *   3. 去重必须用户**明确**说「去重 / 查重」等，文本守卫 `subscriptionAudit` 在
 *      执行层再判一次。
 */
import { loadDefineTool, shapeTool } from './tools.js';
/** 三个工具名：全仓唯一定义处（host 只引用这个常量） */
export const SUBSCRIPTION_TOOLS = [
    'subscription_records',
    'subscription_cancel',
    'subscription_deduplicate',
];
const PAGE_SIZE = 10;
/**
 * 文本审计（纯函数）：从用户原话里判「是不是在说订阅」以及「有没有明确要求
 * 去重 / 取消」。空串三项全 false。
 */
export function subscriptionAudit(text) {
    const s = String(text ?? '').trim();
    if (!s)
        return { mentionsSubscription: false, wantsDedupe: false, wantsCancel: false };
    const mentionsSubscription = /订阅|播报|推送|推送记录/.test(s);
    const wantsDedupe = /去重|查重|移除重复|清理重复|重复(?:推送|订阅|播报)/.test(s);
    const wantsCancel = mentionsSubscription && /取消|别推|不要推|退订|停掉|关掉/.test(s);
    return { mentionsSubscription, wantsDedupe, wantsCancel };
}
/**
 * 权限判据（纯函数）：
 *   · 群聊（kind !== 'c2c'）：bucket 为 owner / admin；
 *   · 私聊（kind === 'c2c'）：bucket 为 owner，或 senderId 命中 ownerIds；
 *   · 缺字段一律拒绝（fail-closed）。
 */
export function canManageSubscriptions({ kind, bucket, senderId, ownerIds, } = {}) {
    const b = String(bucket ?? '');
    if (kind === 'c2c') {
        if (b === 'owner')
            return true;
        const sid = String(senderId ?? '').trim();
        if (!sid)
            return false;
        const ids = Array.isArray(ownerIds)
            ? ownerIds.map((x) => String(x ?? '').trim()).filter(Boolean)
            : [];
        return ids.includes(sid);
    }
    return b === 'owner' || b === 'admin';
}
const outputShape = {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value ?? null) }],
};
const permDeny = (p) => ({
    ok: false,
    message: String(p?.message || '当前身份不能管理订阅'),
});
/** 同组键：source + feature */
const groupKeyOf = (r) => `${String(r?.source ?? '')}\u0000${String(r?.feature ?? '')}`;
/** 摘要键：source + feature + binding */
const summaryKeyOf = (r) => `${String(r?.source ?? '')}\u0000${String(r?.feature ?? '')}\u0000${String(r?.binding ?? '')}`;
/**
 * 构造三个工具定义。deps 全是函数，每次 execute 现取（注册一次、长期在，
 * 而「这一轮是谁、在哪个会话、说了什么」每轮都变）。
 */
export function buildSubscriptionToolDefs(deps = {}) {
    const { hub, currentRoom, currentText, permission, log = () => { } } = deps || {};
    const roomOf = () => String(currentRoom?.() ?? '');
    const permOf = () => permission?.() || { ok: false };
    const textOf = () => String(currentText?.() ?? '');
    const records = {
        name: 'subscription_records',
        description: '查看本会话的订阅播报记录（只读）：列出最近播报台账、按 source/feature/binding 去重后的订阅摘要、'
            + '重复绑定分组与不可取消的来源。只能看当前会话；普通群成员无权调用。'
            + 'messageId 传本轮引用消息的 ID 可以确认引用的那条播报是否属于本会话。',
        parameters: {
            messageId: {
                type: 'string',
                required: true,
                description: '本轮消息引用/回指的消息 ID（用来核对引用的播报是否属于本会话）',
            },
            mode: {
                type: 'string',
                enum: ['recent', 'duplicates'],
                description: 'recent（默认）看最近记录；duplicates 只看有重复绑定的分组',
            },
            page: {
                type: 'number',
                description: '页码，从 1 开始，每页 10 条',
            },
        },
        output: outputShape,
        async execute({ messageId, mode, page } = {}) {
            const p = permOf();
            if (!p?.ok)
                return permDeny(p);
            const room = roomOf();
            if (!room)
                return { ok: false, message: '拿不到当前会话' };
            const mid = String(messageId ?? '').trim();
            const hit = mid ? hub.matchReport(mid) : null;
            const quoted = hit && hit.room === room ? hit : null;
            const gotRows = hub.reportsOf(room);
            const allRows = Array.isArray(gotRows) ? gotRows : [];
            // 分组（source+feature）：只留 ≥2 的组
            const groups = new Map();
            for (const r of allRows) {
                const k = groupKeyOf(r);
                if (!groups.has(k))
                    groups.set(k, []);
                groups.get(k).push(r);
            }
            const duplicateGroups = [];
            let redundant = 0;
            for (const [k, list] of groups) {
                if (list.length < 2)
                    continue;
                const bindings = [];
                for (const r of list) {
                    const b = String(r?.binding ?? '');
                    if (!bindings.includes(b))
                        bindings.push(b);
                }
                const extra = list.length - 1;
                redundant += extra;
                duplicateGroups.push({
                    source: String(list[0]?.source ?? ''),
                    feature: String(list[0]?.feature ?? ''),
                    name: String(list[0]?.name ?? ''),
                    count: list.length,
                    bindings,
                    redundant: extra,
                });
            }
            // 摘要：source+feature+binding 去重
            const summaries = [];
            const summaryIdx = new Map();
            for (const r of allRows) {
                const k = summaryKeyOf(r);
                if (!summaryIdx.has(k)) {
                    summaryIdx.set(k, summaries.length);
                    summaries.push({
                        source: String(r?.source ?? ''),
                        feature: String(r?.feature ?? ''),
                        name: String(r?.name ?? ''),
                        binding: String(r?.binding ?? ''),
                        ref: String(r?.ref ?? ''),
                        count: 1,
                        lastAt: Number(r?.at) || 0,
                    });
                }
                else {
                    const item = summaries[summaryIdx.get(k)];
                    item.count += 1;
                    item.lastAt = Math.max(item.lastAt, Number(r?.at) || 0);
                }
            }
            // 不可取消：来源不存在 / 无 cancel 回调的 feature
            const unavailable = [];
            const seenFeature = new Set();
            for (const s of summaries) {
                const fk = `${s.source}\u0000${s.feature}`;
                if (seenFeature.has(fk))
                    continue;
                seenFeature.add(fk);
                const src = typeof hub.sourceOf === 'function' ? hub.sourceOf(s.source) : null;
                if (!src || typeof src.cancel !== 'function') {
                    unavailable.push({ source: s.source, feature: s.feature, name: s.name });
                }
            }
            const modeNorm = String(mode ?? '') === 'duplicates' ? 'duplicates' : 'recent';
            const dupKeys = new Set(duplicateGroups.map((g) => `${g.source}\u0000${g.feature}`));
            const baseRows = modeNorm === 'duplicates'
                ? allRows.filter((r) => dupKeys.has(groupKeyOf(r)))
                : allRows;
            const pageNum = Math.max(1, Math.floor(Number(page) || 1));
            const pageRows = baseRows.slice((pageNum - 1) * PAGE_SIZE, pageNum * PAGE_SIZE);
            return {
                ok: true,
                quoted: quoted || null,
                rows: pageRows,
                page: pageNum,
                total: baseRows.length,
                subscriptions: summaries,
                duplicateGroups,
                redundant,
                unavailable,
            };
        },
    };
    const cancel = {
        name: 'subscription_cancel',
        description: '取消/停止本会话里某个来源 feature 的订阅推送。需要传 messageId（引用播报的消息 ID）'
            + '或 ref（唯一引用键）。只能操作当前会话，且来源必须支持取消；普通群成员无权调用。',
        parameters: {
            messageId: {
                type: 'string',
                description: '引用播报的消息 ID（推荐：直接传本轮引用消息的 ID）',
            },
            ref: {
                type: 'string',
                description: '播报记录里的 ref（必须在本会话唯一匹配）',
            },
        },
        output: outputShape,
        async execute({ messageId, ref } = {}) {
            const p = permOf();
            if (!p?.ok)
                return permDeny(p);
            const room = roomOf();
            if (!room)
                return { ok: false, message: '拿不到当前会话' };
            const mid = String(messageId ?? '').trim();
            const refStr = String(ref ?? '').trim();
            let row = null;
            if (mid) {
                row = hub.matchReport(mid);
            }
            else if (refStr) {
                const list = Array.isArray(hub.reportsOf(room)) ? hub.reportsOf(room) : [];
                const matches = list.filter((r) => r && r.ref === refStr);
                if (matches.length !== 1) {
                    return { ok: false, message: matches.length === 0 ? '找不到该 ref 对应的播报' : '该 ref 在本会话匹配到多条播报，请改用 messageId' };
                }
                row = matches[0];
            }
            if (!row || row.room !== room) {
                return { ok: false, message: '找不到当前会话的这条播报' };
            }
            const src = typeof hub.sourceOf === 'function' ? hub.sourceOf(row.source) : null;
            if (!src || typeof src.cancel !== 'function') {
                return { ok: false, message: '该来源不支持取消' };
            }
            const r = await hub.cancel({
                source: row.source,
                feature: row.feature,
                target: row.room,
                binding: row.binding,
            });
            if (r && r.ok)
                return { ok: true, ...(r.message ? { message: String(r.message) } : {}) };
            return { ok: false, message: String(r?.message || '取消失败') };
        },
    };
    const deduplicate = {
        name: 'subscription_deduplicate',
        description: '合并本会话里同一来源 feature 的重复绑定。**只有用户明确说了「去重 / 查重 / 移除重复」等才可调用**；'
            + '只读查看请用 subscription_records。只能操作当前会话，且来源必须支持去重；普通群成员无权调用。',
        parameters: {
            messageId: {
                type: 'string',
                required: true,
                description: '本轮引用消息的 ID（用来定位要处理的那条播报/来源 feature）',
            },
        },
        output: outputShape,
        async execute({ messageId } = {}) {
            const p = permOf();
            if (!p?.ok)
                return permDeny(p);
            const audit = subscriptionAudit(textOf());
            if (!audit.wantsDedupe) {
                return { ok: false, skipped: 'no-explicit-dedupe', message: '用户未明确要求去重' };
            }
            const room = roomOf();
            if (!room)
                return { ok: false, message: '拿不到当前会话' };
            const mid = String(messageId ?? '').trim();
            const row = mid ? hub.matchReport(mid) : null;
            if (!row || row.room !== room) {
                return { ok: false, message: '找不到当前会话的这条播报' };
            }
            const rows = Array.isArray(hub.reportsOf(room)) ? hub.reportsOf(room) : [];
            const same = rows.filter((r) => r && r.source === row.source && r.feature === row.feature);
            const bindings = [];
            for (const r of same) {
                const b = String(r?.binding ?? '');
                if (!bindings.includes(b))
                    bindings.push(b);
            }
            if (bindings.length < 2) {
                return { ok: true, removed: 0, skipped: ['没有重复绑定'] };
            }
            const src = typeof hub.sourceOf === 'function' ? hub.sourceOf(row.source) : null;
            if (!src || typeof src.deduplicate !== 'function') {
                return { ok: true, removed: 0, skipped: ['该来源不支持去重'] };
            }
            const r = await hub.deduplicate({
                source: row.source,
                feature: row.feature,
                target: room,
                bindings,
            });
            return { ok: true, removed: Number(r?.removed) || 0, skipped: [] };
        },
    };
    try {
        log('订阅工具定义已构造');
    }
    catch {
        /* 日志失败不影响工具 */
    }
    return [records, cancel, deduplicate];
}
/**
 * 把三工具挂到一个 agent 上（形状与失败语义对齐 `registerQqTools`）。
 * 拿不到 `agent.ctx.tools.register` → `{ok:false, names:[], reason}`，不抛。
 */
export async function registerSubscriptionTools({ agent, deps, log = () => { } } = {}) {
    const defs = buildSubscriptionToolDefs(deps);
    const registry = agent?.ctx?.tools;
    if (!registry?.register) {
        return { ok: false, names: [], reason: '这个 agent 的 tools 服务没有 register（版本差异）' };
    }
    const defineTool = await loadDefineTool();
    const made = [];
    for (const def of defs) {
        try {
            const tool = shapeTool(def, defineTool);
            const off = registry.register(tool);
            made.push({ off, name: def.name });
        }
        catch (e) {
            log(`订阅工具 ${def.name} 没装上：${e?.message ?? e}`);
            return {
                ok: false,
                names: made.map((m) => m.name),
                reason: `${def.name} 注册失败：${e?.message ?? e}${defineTool ? '' : '（拿不到 @deepseek-ai/dsh-tools，交的是普通对象）'}`,
            };
        }
    }
    return {
        ok: true,
        names: made.map((m) => m.name),
        mode: defineTool ? 'defineTool' : 'plain',
        off: () => {
            for (const m of made) {
                try {
                    m.off?.();
                }
                catch { }
            }
        },
    };
}
