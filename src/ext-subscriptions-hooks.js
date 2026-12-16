/**
 * 订阅中心 S5 · 扩展 API `/v1/subscriptions/*` 的 hook 实现。
 *
 * 宿主在 `createHost()` 里把已有的 `subscriptionHub` 以闭包 `hubOf` 注入
 * （hub 的构造位置在本函数之后，与 `embedderOf` / `proactiveQueueOf` 同一口径，
 * 只有请求真的到来时才求值），本模块不建任何全局单例、不碰磁盘。
 *
 * 写死的原则：
 *   · **归属只认令牌**：`client.extId` 是唯一身份来源，请求体自报的 extId 无效；
 *     来源 id → 拥有者 extId 的映射只存内存（`owners`），重启后扩展需重新注册。
 *   · **防冒名**：同名来源已被别的扩展或宿主注册时 register 回 403；publish /
 *     unregister 只能操作自己名下的来源；list 只列自己的来源与播报摘要。
 *   · **不存/不返回正文**：播报台账行本身不含 `notice.content`，list 只回摘要。
 *   · **回调不支持**：宿主没有「宿主→扩展」的调用通道，`callbacks.cancel` /
 *     `callbacks.deduplicate` 一律回 `unsupported`，`SubSource` 不挂回调。
 *   · **别名归宿主解析（S4b）**：本模块不写死任何别名值；只调注入的
 *     `resolveOriginAlias({ type, id })`，返回非 null 对象就用它覆盖 `type/id/platform/botId/selfId`
 *     并按既有 identity 口径补齐；返回 null / 抛错 / 非对象 = 「解析不到」。解析不到时
 *     **register 丢弃该条 origin**（全丢 → origins 为空数组，合法）、**publish 的 `notice.source` 仍拒绝（400）**；
 *     非别名由宿主原值直通，绝不被丢。未注入该依赖时行为与 S4 完全一致。
 */
import { isValidOrigin, normalizeOrigin, roomKeyOf } from './subscriptions.js';
/**
 * 把扩展给的会话（允许只写 `{ type, id }`）与宿主当前机器人身份合并成一个**新对象**。
 *
 * `platform` / `botId` / `selfId` 显式非空值永远优先，缺省才按 `identity` 补齐；
 * 其余字段（`type` / `id` / `binding` / `mode` / `memberId`）原样带上，由后续
 * `isValidOrigin` / `normalizeOrigin` 校验与规范化。不改入参。
 */
function fillOrigin(raw, identity) {
    const r = isPlainObject(raw) ? raw : {};
    const id = isPlainObject(identity) ? identity : {};
    const pick = (k) => String(r[k] ?? '').trim() || String(id[k] ?? '').trim();
    const out = {
        platform: pick('platform'),
        botId: pick('botId'),
        selfId: pick('selfId'),
        type: r.type,
        id: r.id,
    };
    if (r.binding !== undefined)
        out.binding = r.binding;
    if (r.mode !== undefined)
        out.mode = r.mode;
    if (r.memberId !== undefined)
        out.memberId = r.memberId;
    return out;
}
/** 来源 id：小写字母开头，2–48 位，只含小写字母数字与 `_` / `-`。 */
const SOURCE_ID_RE = /^[a-z][a-z0-9_-]{1,47}$/;
/** feature id：字母数字开头，1–64 位，可含 `_` / `-` / `.`。 */
const FEATURE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const MAX_FEATURES = 50;
const MAX_ORIGINS_PER_FEATURE = 200;
const MAX_LIST_REPORTS_PER_SOURCE = 20;
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
function cloneOrigin(o) {
    return { ...o };
}
function cloneFeature(f) {
    return {
        id: f.id,
        name: f.name,
        ...(f.identity !== undefined ? { identity: f.identity } : {}),
        ...(f.description !== undefined ? { description: f.description } : {}),
        origins: Array.isArray(f.origins) ? f.origins.map(cloneOrigin) : [],
    };
}
function cloneReportRow(r) {
    return {
        at: r?.at,
        ids: Array.isArray(r?.ids) ? r.ids.map(String) : [],
        room: r?.room,
        source: r?.source,
        feature: r?.feature,
        name: r?.name,
        ref: r?.ref,
        binding: r?.binding,
    };
}
export function createSubscriptionApiHooks({ hubOf = null, log = () => { }, identityOf = () => null, resolveOriginAlias = null, } = {}) {
    /** sourceId -> owner extId（只存内存；注销 / 卸载时清理） */
    const owners = new Map();
    const hub = () => (typeof hubOf === 'function' ? hubOf() : null);
    const bad = (message, status = 400, error = 'bad_request') => ({
        status,
        body: { ok: false, error, message },
    });
    const say = (m) => {
        try {
            if (typeof log === 'function')
                log(m);
        }
        catch { /* 日志失败不影响业务 */ }
    };
    const extIdOf = (client) => String(client?.extId ?? '').trim();
    /**
     * 每次请求现取一次宿主身份（不缓存：重启 / 重连换 bot 后身份会变）。
     * 取不到或抛错一律视为 `{}`，按「补不齐仍拒绝」处理，不让请求 500。
     */
    const resolveIdentity = () => {
        try {
            const got = typeof identityOf === 'function' ? identityOf() : null;
            return isPlainObject(got) ? got : {};
        }
        catch {
            return {};
        }
    };
    /**
     * 别名解析：把 `{ type, id }` 交给宿主注入的 `resolveOriginAlias` 解析成真实会话，
     * 返回非 null 对象就用其 `type/id/platform/botId/selfId` 覆盖后再按既有 identity 口径补齐。
     *
     * 返回 `null` **只**表示「别名解析不到」→ 调用方 register 丢弃该条 / publish 拒绝；
     * 以下情形一律视为「没有别名可解析」，原样返回补齐后的 origin（绝不丢弃）：
     *   · 未注入 `resolveOriginAlias`（S4 旧行为，逐字节不变）；
     *   · origin 不是 `{ type, id }` 均为字符串的普通对象（交给后续 isValidOrigin 判 400）；
     *   · 宿主对非别名原值直通（返回同样的 `{ type, id }`）。
     * 别名判据（哪些值算别名）只在宿主实现里，本模块不写死任何别名值。
     * 依赖抛错或返回非对象一律当解析不到——不 500、不抛。
     */
    const aliasOrigin = async (raw, identity, prefilled) => {
        const filled = prefilled !== undefined ? prefilled : fillOrigin(raw, identity);
        if (typeof resolveOriginAlias !== 'function')
            return filled;
        if (!isPlainObject(raw) || typeof raw.type !== 'string' || typeof raw.id !== 'string')
            return filled;
        let got = null;
        try {
            /** 传补齐后的 `{ type, id }`（宿主自己 trim / 判别名） */
            got = await resolveOriginAlias({ type: filled.type, id: filled.id });
        }
        catch {
            got = null;
        }
        if (!isPlainObject(got))
            return null;
        /** 平台身份字段以解析结果优先（显式非 null 时），缺失再走既有 identity 补齐 */
        const merged = { ...filled };
        for (const k of ['type', 'id', 'platform', 'botId', 'selfId']) {
            if (got[k] !== undefined && got[k] !== null)
                merged[k] = got[k];
        }
        return fillOrigin(merged, identity);
    };
    /** 校验并规范化 features；返回 `{ ok, features }` 或 `{ ok:false, message }`（S4b 起 async：别名要查宿主状态） */
    const parseFeatures = async (raw, identity) => {
        if (!Array.isArray(raw) || raw.length === 0) {
            return { ok: false, message: 'features 必须是非空数组' };
        }
        if (raw.length > MAX_FEATURES) {
            return { ok: false, message: `features 最多 ${MAX_FEATURES} 个` };
        }
        const seen = new Set();
        const features = [];
        for (const f of raw) {
            if (!isPlainObject(f))
                return { ok: false, message: 'features 的每一项必须是对象' };
            const fid = typeof f.id === 'string' ? f.id.trim() : '';
            if (!FEATURE_ID_RE.test(fid)) {
                return { ok: false, message: 'feature id 不合法（需 1–64 位字母数字，可含 _ - .）' };
            }
            if (seen.has(fid))
                return { ok: false, message: `feature id 重复：${fid}` };
            seen.add(fid);
            const fname = typeof f.name === 'string' ? f.name.trim() : '';
            if (!fname || fname.length > 80) {
                return { ok: false, message: `feature「${fid}」的 name 必填且不超过 80 字` };
            }
            if (f.identity !== undefined && (typeof f.identity !== 'string' || f.identity.length > 120)) {
                return { ok: false, message: `feature「${fid}」的 identity 必须是不超过 120 字的字符串` };
            }
            if (f.description !== undefined && (typeof f.description !== 'string' || f.description.length > 500)) {
                return { ok: false, message: `feature「${fid}」的 description 必须是不超过 500 字的字符串` };
            }
            const origins = [];
            if (f.origins !== undefined) {
                if (!Array.isArray(f.origins)) {
                    return { ok: false, message: `feature「${fid}」的 origins 必须是数组` };
                }
                if (f.origins.length > MAX_ORIGINS_PER_FEATURE) {
                    return { ok: false, message: `feature「${fid}」的 origins 最多 ${MAX_ORIGINS_PER_FEATURE} 个` };
                }
                for (const rawOrigin of f.origins) {
                    /**
                     * 别名解析不到（`aliasOrigin` → null）→ **丢弃该条**，不 400 整单：
                     * 其余 origin 照常注册；全部解析不到 → `origins: []`（合法，中心显示暂无目标）。
                     * 非别名（宿主原值直通）不会走到 continue。
                     */
                    const o = await aliasOrigin(rawOrigin, identity);
                    if (o === null)
                        continue;
                    const filled = fillOrigin(o, identity);
                    if (!isValidOrigin(filled)) {
                        return {
                            ok: false,
                            message: `feature「${fid}」的 origins 含非法会话（需 type / id 与 platform / botId / selfId；后三项宿主可补齐，由当前身份补不齐时仍拒绝）`,
                        };
                    }
                    origins.push(normalizeOrigin(filled));
                }
            }
            features.push({
                id: fid,
                name: fname,
                ...(f.identity !== undefined ? { identity: f.identity.trim() } : {}),
                ...(f.description !== undefined ? { description: f.description } : {}),
                origins,
            });
        }
        return { ok: true, features };
    };
    return {
        hooks: {
            /** 注册 / 更新当前扩展自己的订阅来源。 */
            async 'subscriptions.register'({ body, client }) {
                const owner = extIdOf(client);
                if (!owner)
                    return bad('这个令牌没有绑定扩展，不能注册订阅来源', 403, 'forbidden');
                const h = hub();
                if (!h)
                    return bad('订阅中心不可用', 500, 'internal');
                const id = typeof body?.id === 'string' ? body.id.trim() : '';
                if (!SOURCE_ID_RE.test(id)) {
                    return bad('来源 id 不合法（需小写字母开头，2–48 位，只含 a-z0-9_-）');
                }
                const name = typeof body?.name === 'string' ? body.name.trim() : '';
                if (!name || name.length > 80)
                    return bad('name 必填且不超过 80 字');
                if (body?.emptyHint !== undefined
                    && (typeof body.emptyHint !== 'string' || body.emptyHint.length > 200)) {
                    return bad('emptyHint 必须是不超过 200 字的字符串');
                }
                /**
                 * 回调本批不支持：宿主没有「宿主→扩展」的调用通道，不能自造 HTTP 回调协议。
                 * 只要请求体声明了 cancel / deduplicate 就明确回 unsupported，不静默忽略。
                 */
                if (body?.callbacks !== undefined && body?.callbacks !== null) {
                    if (!isPlainObject(body.callbacks))
                        return bad('callbacks 必须是对象');
                    const keys = Object.keys(body.callbacks).filter((k) => body.callbacks[k] !== undefined);
                    if (keys.length > 0) {
                        return {
                            status: 400,
                            body: {
                                ok: false,
                                error: 'unsupported',
                                message: 'callbacks（cancel / deduplicate）暂不支持：宿主尚无「宿主→扩展」回调通道，请省略该字段',
                            },
                        };
                    }
                }
                const parsed = await parseFeatures(body?.features, resolveIdentity());
                if (!parsed.ok)
                    return bad(parsed.message);
                const features = parsed.features;
                const prevOwner = owners.get(id);
                const existing = typeof h.sourceOf === 'function' ? h.sourceOf(id) : null;
                if ((prevOwner && prevOwner !== owner) || (!prevOwner && existing)) {
                    return bad(`来源 id「${id}」已被占用，不能注册或覆盖`, 403, 'forbidden');
                }
                const updated = prevOwner === owner;
                const source = {
                    id,
                    name,
                    ...(body?.emptyHint !== undefined ? { emptyHint: body.emptyHint } : {}),
                    features: () => features.map(cloneFeature),
                };
                h.register(source);
                owners.set(id, owner);
                say(`订阅 API：扩展 ${owner} ${updated ? '更新' : '注册'}来源 ${id}（${features.length} 个 feature）`);
                return {
                    status: 200,
                    body: {
                        ok: true,
                        id,
                        updated,
                        source: {
                            id,
                            name,
                            ...(source.emptyHint !== undefined ? { emptyHint: source.emptyHint } : {}),
                            features: features.map(cloneFeature),
                        },
                    },
                };
            },
            /** 投递一条播报：source 必须属于当前扩展；返回 SubDelivery。 */
            async 'subscriptions.publish'({ body, client }) {
                const owner = extIdOf(client);
                if (!owner)
                    return bad('这个令牌没有绑定扩展，不能投递订阅播报', 403, 'forbidden');
                const h = hub();
                if (!h)
                    return bad('订阅中心不可用', 500, 'internal');
                const sourceId = typeof body?.source === 'string' ? body.source.trim() : '';
                if (!sourceId)
                    return bad('source 必填');
                if (owners.get(sourceId) !== owner) {
                    return bad('只能投递自己注册的订阅来源', 403, 'forbidden');
                }
                if (typeof h.sourceOf === 'function' && !h.sourceOf(sourceId)) {
                    return bad('来源不存在或已注销', 403, 'forbidden');
                }
                const notice = body?.notice;
                if (!isPlainObject(notice))
                    return bad('notice 必须是对象');
                const feature = typeof notice.feature === 'string' ? notice.feature.trim() : '';
                if (!feature)
                    return bad('notice.feature 必填');
                const key = typeof notice.key === 'string' ? notice.key.trim() : '';
                if (!key || key.length > 200)
                    return bad('notice.key 必填且不超过 200 字');
                const filledSource = fillOrigin(notice.source, resolveIdentity());
                /**
                 * 群 / 私聊别名在 `notice.source` 同样生效（如 `{ type:'private', id:'owner' }`、
                 * `{ type:'group', id:'recent' }`）；**解析不到不静默丢弃，仍 400**（`notice.source` 必填）。
                 */
                const sourceOrigin = await aliasOrigin(notice.source, resolveIdentity(), filledSource);
                if (sourceOrigin === null || !isValidOrigin(sourceOrigin)) {
                    return bad('notice.source 必须是合法会话（type / id 必填，可写别名 owner / recent；platform / botId / selfId 可省略由宿主补齐，补不齐或别名解析不到仍拒绝）');
                }
                if (notice.content === undefined || notice.content === null
                    || (typeof notice.content !== 'object' && typeof notice.content !== 'string')
                    || Array.isArray(notice.content)) {
                    return bad('notice.content 必填（对象或字符串）');
                }
                if (notice.expiresAt !== undefined && !Number.isFinite(notice.expiresAt)) {
                    return bad('notice.expiresAt 必须是数字时间戳');
                }
                let distribution;
                if (notice.distribution !== undefined) {
                    if (!isPlainObject(notice.distribution))
                        return bad('notice.distribution 必须是对象');
                    const d = notice.distribution;
                    if (d.event !== undefined && (typeof d.event !== 'string' || !d.event.trim())) {
                        return bad('notice.distribution.event 必须是非空字符串');
                    }
                    if (d.candidates !== undefined
                        && (!Array.isArray(d.candidates) || d.candidates.some((x) => typeof x !== 'string'))) {
                        return bad('notice.distribution.candidates 必须是字符串数组');
                    }
                    distribution = {
                        ...(d.event !== undefined ? { event: d.event.trim() } : {}),
                        ...(d.candidates !== undefined ? { candidates: d.candidates.slice() } : {}),
                    };
                }
                const cleanNotice = {
                    feature,
                    key,
                    content: notice.content,
                    source: normalizeOrigin(sourceOrigin),
                    ...(notice.expiresAt !== undefined ? { expiresAt: notice.expiresAt } : {}),
                    ...(distribution !== undefined ? { distribution } : {}),
                };
                let delivery;
                try {
                    delivery = await h.publish(sourceId, cleanNotice);
                }
                catch (e) {
                    say(`订阅 API：publish 异常 ${sourceId}：${String(e?.message ?? e)}`);
                    return bad('投递失败', 500, 'internal');
                }
                const receipts = Array.isArray(delivery?.receipts)
                    ? delivery.receipts.map((r) => ({
                        target: cloneOrigin(r?.target ?? {}),
                        ids: Array.isArray(r?.ids) ? r.ids.map(String) : [],
                    }))
                    : [];
                return { status: 200, body: { ok: Boolean(delivery?.ok), receipts } };
            },
            /** 注销当前扩展自己的来源（幂等；别人的来源一律 403）。 */
            async 'subscriptions.unregister'({ body, client }) {
                const owner = extIdOf(client);
                if (!owner)
                    return bad('这个令牌没有绑定扩展，不能注销订阅来源', 403, 'forbidden');
                const h = hub();
                if (!h)
                    return bad('订阅中心不可用', 500, 'internal');
                const rawId = body?.id ?? body?.source;
                const id = typeof rawId === 'string' ? rawId.trim() : '';
                if (!id)
                    return bad('id 必填');
                const prevOwner = owners.get(id);
                if (prevOwner && prevOwner !== owner) {
                    return bad('不能注销其他扩展的订阅来源', 403, 'forbidden');
                }
                const existing = typeof h.sourceOf === 'function' ? h.sourceOf(id) : null;
                if (!prevOwner && existing) {
                    return bad('不能注销其他扩展或宿主的订阅来源', 403, 'forbidden');
                }
                if (prevOwner !== owner) {
                    return { status: 200, body: { ok: true, id, removed: false } };
                }
                h.unregister(id);
                owners.delete(id);
                say(`订阅 API：扩展 ${owner} 注销来源 ${id}`);
                return { status: 200, body: { ok: true, id, removed: Boolean(existing) } };
            },
            /** 只读：当前扩展自己的来源 / feature / 目标 / 最近播报摘要（不含正文）。 */
            async 'subscriptions.list'({ query, client }) {
                const owner = extIdOf(client);
                if (!owner)
                    return bad('这个令牌没有绑定扩展，不能查看订阅来源', 403, 'forbidden');
                const h = hub();
                if (!h)
                    return bad('订阅中心不可用', 500, 'internal');
                const room = typeof query?.room === 'string' ? query.room.trim() : '';
                const ownedIds = [...owners.entries()]
                    .filter(([, o]) => o === owner)
                    .map(([id]) => id);
                const reportsAll = typeof h.reportsSnapshot === 'function' ? h.reportsSnapshot() : [];
                const routesSnap = typeof h.routesSnapshot === 'function'
                    ? h.routesSnapshot()
                    : { plans: {} };
                const plans = isPlainObject(routesSnap?.plans) ? routesSnap.plans : {};
                const sources = [];
                for (const id of ownedIds) {
                    const src = typeof h.sourceOf === 'function' ? h.sourceOf(id) : null;
                    if (!src)
                        continue;
                    let feats = [];
                    try {
                        const got = await src.features();
                        feats = Array.isArray(got) ? got : [];
                    }
                    catch (e) {
                        say(`订阅 API：来源 ${id} 读取 features 失败：${String(e?.message ?? e)}`);
                        feats = [];
                    }
                    const featuresOut = [];
                    for (const f of feats) {
                        if (!isPlainObject(f))
                            continue;
                        const plan = plans[`${id}:${f.id}`];
                        let targets = [];
                        if (plan && plan.retired !== true && Array.isArray(plan.routes) && plan.routes.length > 0) {
                            for (const r of plan.routes) {
                                if (Array.isArray(r?.targets))
                                    targets.push(...r.targets.map(String));
                            }
                        }
                        else if (Array.isArray(f.origins)) {
                            for (const o of f.origins) {
                                if (isValidOrigin(o))
                                    targets.push(roomKeyOf(o));
                            }
                        }
                        targets = [...new Set(targets)];
                        if (room)
                            targets = targets.filter((t) => t === room);
                        featuresOut.push({
                            id: f.id,
                            name: f.name,
                            ...(f.identity !== undefined ? { identity: f.identity } : {}),
                            ...(f.description !== undefined ? { description: f.description } : {}),
                            origins: Array.isArray(f.origins) ? f.origins.map(cloneOrigin) : [],
                            targets,
                        });
                    }
                    const reports = reportsAll
                        .filter((r) => r && r.source === id && (!room || r.room === room))
                        .map(cloneReportRow)
                        .sort((a, b) => Number(b.at) - Number(a.at))
                        .slice(0, MAX_LIST_REPORTS_PER_SOURCE);
                    sources.push({
                        id: src.id || id,
                        name: src.name ?? '',
                        ...(src.emptyHint !== undefined ? { emptyHint: src.emptyHint } : {}),
                        features: featuresOut,
                        targets: [...new Set(featuresOut.flatMap((f) => f.targets))],
                        reports,
                    });
                }
                return {
                    status: 200,
                    body: {
                        ok: true,
                        ...(room ? { room } : {}),
                        sources,
                    },
                };
            },
        },
        /**
         * 扩展卸载时清理：把该扩展名下所有来源从 hub 注销并删掉归属记录。
         * 宿主在 `extensions.market.remove` 成功之后调用。
         */
        cleanupExt(extId) {
            const who = String(extId ?? '').trim();
            if (!who)
                return 0;
            const h = hub();
            let removed = 0;
            for (const [id, owner] of [...owners.entries()]) {
                if (owner !== who)
                    continue;
                try {
                    h?.unregister?.(id);
                }
                catch { /* 清理失败不拖垮卸载 */ }
                owners.delete(id);
                removed += 1;
            }
            return removed;
        },
        /** 仅供测试/诊断：当前归属快照（sourceId → extId）。 */
        ownersSnapshot() {
            return Object.fromEntries(owners.entries());
        },
    };
}
