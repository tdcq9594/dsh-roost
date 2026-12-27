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
    if (typeof ch?.listImages !== 'function')
        return incomplete(0, '当前通道不支持查官方素材池');
    const first = await readImagePage(ch, '');
    if (!first.page)
        return incomplete(0, first.error);
    const remaining = firstPageQuota(first.page.remaining);
    const alive = new Set();
    let cursor = collectPage(alive, first.page);
    const seen = new Set();
    let pages = 1;
    while (cursor) {
        // 到达上限但末页没有后续游标时仍算完整。失败只统计已读成功的页数。
        if (seen.has(cursor) || pages >= maxPages)
            return incomplete(pages, '素材池分页异常（游标重复或页数过多）');
        seen.add(cursor);
        const next = await readImagePage(ch, cursor);
        if (!next.page)
            return incomplete(pages, next.error);
        cursor = collectPage(alive, next.page);
        pages++;
    }
    return { ok: true, alive, remaining, pages, message: '' };
}
function incomplete(pages, message) {
    return { ok: false, alive: null, remaining: null, pages, message };
}
async function readImagePage(ch, cursor) {
    try {
        const page = await ch.listImages({ cursor });
        if (!page || page.ok === false)
            return { error: page?.message ?? '查不了官方素材池' };
        return { page };
    }
    catch (e) {
        return { error: e?.message ?? String(e) };
    }
}
function firstPageQuota(raw) {
    if (raw == null)
        return null;
    const quota = Number(raw);
    return Number.isFinite(quota) ? quota : null;
}
// 零可以是有效编号，只有 null / undefined 表示缺值。
function mediaText(value) {
    return String(value ?? '');
}
function collectPage(alive, page) {
    const { images } = page;
    for (const image of Array.isArray(images) ? images : []) {
        const id = mediaText(image?.imageId).trim();
        if (id)
            alive.add(id);
    }
    return mediaText(page.nextCursor).trim();
}
function canReconcile(gallery, alive) {
    if (typeof gallery?.onlineRows !== 'function')
        return false;
    if (typeof gallery.dropRemote !== 'function')
        return false;
    return alive instanceof Set;
}
/**
 * 用在线清单对账图库映射：线上已经没了的（被清空/过期回收）清掉 `remote`。
 *
 * `ensureMediaQuota` 与发送前探活（出站动作层）共用同一套日志口径：
 * `#N 的线上副本已不在（可能被清空/过期）`。返回清掉的条数。
 */
export function reconcileOnlineMedia(galleryApi, alive, log = null) {
    if (!canReconcile(galleryApi, alive))
        return 0;
    let dropped = 0;
    for (const row of galleryApi.onlineRows()) {
        const id = row?.imageId;
        if (!id || alive.has(id))
            continue;
        galleryApi.dropRemote(id);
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
    let snapshot;
    let inflight;
    async function refresh() {
        const result = await probeChannel(listImagesOf);
        if (!result.ok)
            return { ok: false, alive: null, message: result.message };
        snapshot = { at: Date.now(), alive: result.alive };
        return { ok: true, alive: result.alive, remaining: result.remaining, cached: false };
    }
    async function fetchSnapshot() {
        if (snapshot && Date.now() - snapshot.at < ttlMs) {
            return { ok: true, alive: snapshot.alive, cached: true };
        }
        if (inflight)
            return inflight;
        const pending = refresh();
        inflight = pending;
        try {
            return await pending;
        }
        finally {
            if (inflight === pending)
                inflight = undefined;
        }
    }
    return { fetchSnapshot, reset() { snapshot = undefined; inflight = undefined; } };
}
async function probeChannel(listImagesOf) {
    try {
        const ch = typeof listImagesOf === 'function' ? listImagesOf() : null;
        return await fetchOnlineMediaIds(ch);
    }
    catch (e) {
        return incomplete(0, e?.message ?? String(e));
    }
}
// 权限错误优先于同一响应里的成功标志或 404 文案。
function deleteDenied(code, message) {
    if (code === 'NO_SCOPE')
        return true;
    return /拒绝删除非本进程|非本进程上传|NO_SCOPE|没有\s*manage|缺\s*manage/i.test(message);
}
/**
 * 面板删官方素材的结果该不该清本地映射：
 *   · 成功，或框架明确说「素材列表里没有」（已删/已过期/404）→ 该清；
 *   · 非本进程上传 / 权限不足（NO_SCOPE）/ 网络失败 → 保留，别误清别人素材的映射。
 */
export function mediaDeleteDropsRemote(r) {
    if (!r)
        return false;
    const code = mediaText(r.code).toUpperCase();
    const msg = mediaText(r.message);
    if (deleteDenied(code, msg))
        return false;
    if (r.ok === true)
        return true;
    if (code === 'NOT_FOUND')
        return true;
    return /素材列表里没有|已删除|已过期|not\s*found|\b404\b/i.test(msg);
}
