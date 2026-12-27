/**
 * 官方素材池在线清单：`listImages` 循环翻页直到 `nextCursor` 为空。
 *
 * 只信最新完整清单——分页没拉全时「这一页没有」不等于「已经没了」，误判
 * 会让发送前探活把还在的线上副本当失效、白白重传。任何一页报错/游标重复
 * 都视为探测失败（`ok:false`），由调用方按保守策略处理。
 *
 * 返回 `{ ok, alive: Set<string>|null, remaining, pages, message }`；
 * `remaining` 取第一页（配额是机器人级总量，各页一致）。
 */
export async function fetchOnlineMediaIds(ch, { maxPages = 20 } = {}) {
    if (!ch || typeof ch.listImages !== 'function') {
        return { ok: false, alive: null, remaining: null, pages: 0, message: '当前通道不支持查官方素材池' };
    }
    const alive = new Set();
    const seenCursors = new Set();
    let cursor = '';
    let remaining = null;
    let pages = 0;
    for (;;) {
        let r;
        try {
            r = await ch.listImages({ cursor });
        }
        catch (e) {
            return { ok: false, alive: null, remaining: null, pages, message: e?.message ?? String(e) };
        }
        if (!r || r.ok === false) {
            return { ok: false, alive: null, remaining: null, pages, message: r?.message ?? '查不了官方素材池' };
        }
        if (pages === 0) {
            const n = r.remaining;
            remaining = n != null && Number.isFinite(Number(n)) ? Number(n) : null;
        }
        if (Array.isArray(r.images)) {
            for (const it of r.images) {
                const id = String(it?.imageId ?? '').trim();
                if (id)
                    alive.add(id);
            }
        }
        pages += 1;
        const next = String(r.nextCursor ?? '').trim();
        if (!next)
            break;
        if (seenCursors.has(next) || pages >= maxPages) {
            return { ok: false, alive: null, remaining: null, pages, message: '素材池分页异常（游标重复或页数过多）' };
        }
        seenCursors.add(next);
        cursor = next;
    }
    return { ok: true, alive, remaining, pages, message: '' };
}
/**
 * 用在线清单对账图库映射：线上已经没了的（被清空/过期回收）清掉 `remote`。
 *
 * `ensureMediaQuota` 与发送前探活（出站动作层）共用同一套日志口径：
 * `#N 的线上副本已不在（可能被清空/过期）`。返回清掉的条数。
 */
export function reconcileOnlineMedia(galleryApi, alive, log = null) {
    if (!galleryApi || typeof galleryApi.onlineRows !== 'function' || typeof galleryApi.dropRemote !== 'function')
        return 0;
    if (!(alive instanceof Set))
        return 0;
    let dropped = 0;
    for (const row of galleryApi.onlineRows()) {
        if (!row?.imageId || alive.has(row.imageId))
            continue;
        galleryApi.dropRemote(row.imageId);
        dropped += 1;
        log?.warn?.(`#${row.seq} 的线上副本已不在（可能被清空/过期），已清掉映射`);
    }
    return dropped;
}
/**
 * 在线素材共享快照（发送前探活 + 配额对账共用）：
 *   · 默认 8 秒 TTL：一轮里 #14/#6/#19 多张图只查一次 `listImages` 往返；
 *   · 分页拉全（`fetchOnlineMediaIds`）：不信单页清单，避免误判失效；
 *   · 并发请求合并到同一个 inflight Promise，不重复打网络；
 *   · 探测失败不写缓存（下次重试），返回 `{ ok:false }` 由调用方走保守策略。
 */
export function createOnlineMediaProbe({ listImagesOf, ttlMs = 8_000 } = {}) {
    let cache = { at: 0, alive: null, inflight: null };
    const fetchSnapshot = async () => {
        if (cache.alive && Date.now() - cache.at < ttlMs) {
            return { ok: true, alive: cache.alive, cached: true };
        }
        if (cache.inflight)
            return await cache.inflight;
        const p = (async () => {
            let r;
            try {
                const ch = typeof listImagesOf === 'function' ? listImagesOf() : null;
                r = await fetchOnlineMediaIds(ch);
            }
            catch (e) {
                r = { ok: false, alive: null, message: e?.message ?? String(e) };
            }
            if (r.ok) {
                cache = { at: Date.now(), alive: r.alive, inflight: null };
                return { ok: true, alive: r.alive, remaining: r.remaining, cached: false };
            }
            cache = { ...cache, inflight: null };
            return { ok: false, alive: null, message: r.message };
        })();
        cache.inflight = p;
        try {
            return await p;
        }
        finally {
            if (cache.inflight === p)
                cache.inflight = null;
        }
    };
    return { fetchSnapshot, reset: () => { cache = { at: 0, alive: null, inflight: null }; } };
}
/**
 * 面板删官方素材的结果该不该清本地映射：
 *   · 成功，或框架明确说「素材列表里没有」（已删/已过期/404）→ 该清；
 *   · 非本进程上传 / 权限不足（NO_SCOPE）/ 网络失败 → 保留，别误清别人素材的映射。
 */
export function mediaDeleteDropsRemote(r) {
    if (!r)
        return false;
    const code = String(r.code ?? '').toUpperCase();
    const msg = String(r.message ?? '');
    if (/拒绝删除非本进程|非本进程上传|NO_SCOPE|没有\s*manage|缺\s*manage/i.test(msg))
        return false;
    if (code === 'NO_SCOPE')
        return false;
    if (r.ok === true)
        return true;
    if (code === 'NOT_FOUND')
        return true;
    return /素材列表里没有|已删除|已过期|not\s*found|\b404\b/i.test(msg);
}
