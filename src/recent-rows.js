/**
 * 【刚才说到】的取数合并。
 *
 * 这块要同时满足两个要求，任何一个没做到都会在真机上看得见：
 *
 *   ① **条数要够**。`recall.recentLimit` 默认 8，指的是「应该给她 8 条」，
 *      不是「最多 8 条」。2026-11-25 实测：群里这一轮只缺 1 条，注入块就
 *      真的只有 1 条——模型看到一行「· 某某：【表情: 惊讶】」，根本不知道
 *      上下文是什么，「那个」「上面说的」全成了空指代。
 *
 *   ② **不许和本轮正文重复**。写日记在前（`host.js` 的 `journalAdd`）、
 *      拼注入在后（`memoryDynamic`），所以「日记最近 8 条」的第一条**永远**
 *      是本轮刚写进去的那句；合并批还有个更糟的：一次进来两条消息，日记只
 *      记到最后一条的 eventId，另一条被当成缺口又补一遍。
 *
 * 两条来源的分工：
 *   · `gap`（账本有、日记 eventIds 没有）——她真没见过的。**优先**，因为
 *     这部分模型上下文里确实没有。
 *   · `journalRows`（日记最近几条）——已经见过，只用来把条数补到 `limit`，
 *     顺带给指代锚点。
 *
 * 合并后按时间正序返回：注入块读起来必须是时间顺序，否则「刚才」就成了乱的。
 */
/** 压掉空白再比：账本原文与拼进正文的那份，只差渲染出来的换行和缩进 */
export const normText = (s) => String(s ?? '').replace(/\s+/g, '');
/**
 * 少于这个字数不参与原文去重。
 *
 * 「在」「？」「好」这类撞上纯属巧合——群里十个人都发「好」，拿它去剔
 * 只会把真正的上下文剔掉。宁可多重复一条短语，也别丢一条有用的。
 */
export const DEDUP_MIN_CHARS = 4;
/**
 * 这句是不是已经在本轮正文里了。
 *
 * @param {string} text 候选行的原文
 * @param {string} bodyNorm **已经压过空白**的本轮正文（见 `normText`）
 */
export function inBody(text, bodyNorm) {
    if (!bodyNorm)
        return false;
    const t = normText(text);
    if (t.length < DEDUP_MIN_CHARS)
        return false;
    return bodyNorm.includes(t);
}
function rowTime(row) {
    return Number(row.at) || 0;
}
function rowList(rows) {
    return Array.isArray(rows) ? rows : [];
}
/**
 * 日记和账本没有共同的 eventId，按时间和原文匹配。
 * 同一次合并共用 seen，先取的缺口行优先于日记行。
 */
function recentRowFilter(bodyText) {
    const bodyNorm = normText(bodyText);
    const seen = new Set();
    return (row) => {
        if (!row || inBody(row.text, bodyNorm))
            return false;
        const key = `${rowTime(row)}|${normText(row.text)}`;
        if (seen.has(key))
            return false;
        seen.add(key);
        return true;
    };
}
/**
 * 合并缺口与日记，凑到 `limit` 条。
 *
 * @param {object[]} [gap] 缺口行，**正序**（`ledgerRead.gap()` 的原样）
 * @param {object[]} [journalRows] 日记行，**倒序**（`journal.recent()` 的原样）
 * @param {number} [limit] 目标条数（`recall.recentLimit`，0 = 整块不要）
 * @param {string} [bodyText] 本轮要投喂的正文，用来剔重复
 * @returns {object[]} 正序（老的在前），最多 `limit` 条
 */
export function mergeRecentRows({ gap = [], journalRows = [], limit = 8, bodyText = '' } = {}) {
    const max = Math.max(0, Math.trunc(Number(limit) || 0));
    if (!max)
        return [];
    const take = recentRowFilter(bodyText);
    /**
     * 缺口先全过一遍再截断：`gap` 是正序，缺口比 `limit` 多时该丢的是**最老**
     * 那几条（模型对「刚才」最敏感），所以不能在攒够 `limit` 条时就提前返回。
     */
    const picked = rowList(gap).filter(take);
    /** 缺口自己就够数：日记不用再查（调用方据 `gap.length >= limit` 省一次查询） */
    if (picked.length >= max)
        return picked.slice(-max);
    /**
     * 补足：日记是**倒序**（新→旧），从最近的往回拿；已经被缺口拿走的同一条
     * 会被 `take` 的 seen 挡掉。
     */
    for (const r of rowList(journalRows)) {
        if (picked.length >= max)
            break;
        if (take(r))
            picked.push(r);
    }
    return picked.sort((a, b) => rowTime(a) - rowTime(b));
}
/** 缺口行可能来自账本，两端都要确认是本会话中有编号和时间的聊天记录。 */
function isJournalChat(row, chatId) {
    if (row?.kind !== 'chat' || row.chatId !== chatId)
        return false;
    return Boolean(row.id && row.at);
}
const ENTRY_FIELDS = ['id', 'at', 'role', 'sender', 'text'];
function sameEntry(row, hit) {
    return ENTRY_FIELDS.every(field => row[field] === hit[field]);
}
/** shown 只含已完整展示的行。带摘要的命中仍留给 memoryLine 渲染。 */
export function excludeShownHits(hits, shown, chatId) {
    if (!chatId || !shown.length || !Array.isArray(hits))
        return hits;
    const entries = shown.filter(row => isJournalChat(row, chatId));
    return hits.filter(hit => {
        if (!isJournalChat(hit, chatId) || hit.digest)
            return true;
        return !entries.some(row => sameEntry(row, hit));
    });
}
function eventId(value) {
    try {
        return String(value ?? '').trim();
    }
    catch {
        return ''; // 畸形对象（如 toString 非函数）不参与匹配
    }
}
function eventIdSet(values) {
    const ids = new Set();
    if (!Array.isArray(values) && !(values instanceof Set))
        return ids;
    for (const value of values) {
        const id = eventId(value);
        if (id)
            ids.add(id);
    }
    return ids;
}
function matchesCurrentEvent(hit, ids) {
    if (!ids.size || !Array.isArray(hit.eventIds))
        return false;
    for (const id of hit.eventIds) {
        if (ids.has(eventId(id)))
            return true;
    }
    return false;
}
function matchesCurrentBody(hit, bodyNorm) {
    try {
        return !!bodyNorm && inBody(hit.text, bodyNorm);
    }
    catch {
        return false; // 无法读取或转换原文时保留历史行
    }
}
/**
 * 从「可能有关的旧事」召回命中里剔除本轮消息自身（消除自我回声）。
 *
 * 写日记在检索之前，本轮刚入库的原话会被 `recallFor` 原样搜回来，注入成
 * 「当时：……」与下方正文重复。两条独立判据满足其一即剔：
 *   ① `eventIds` 与本轮入站 id 集合（`payload.id` + `payload.eventIds`）有交集——
 *      精确匹配，极短句（< DEDUP_MIN_CHARS，如「好」）也生效；`eventIds` 缺失或
 *      为空的行不因缺 id 被一刀切删光；
 *   ② `h.text` 出现在 `bodyText` 里（复用 `inBody`：压空白 + DEDUP_MIN_CHARS 门槛），
 *      兜住合并批 `eventIds` 不全或老行无 `eventIds` 的情况；`bodyText` 为空
 *      （面板预览 / `memoryStatic`）时这一路关闭。
 *
 * 纯函数、不改入参；与「撤回 7 天遗忘」的 `recalledStore` 无任何关系。
 *
 * @param {object[]} hits 召回命中行
 * @param {{ currentEventIds?: string[], bodyText?: string }} [opts]
 * @returns {object[]} 过滤后的命中行（保持原顺序）
 */
export function filterCurrentHits(hits, { currentEventIds = [], bodyText = '' } = {}) {
    if (!Array.isArray(hits))
        return [];
    const ids = eventIdSet(currentEventIds);
    let bodyNorm = '';
    try {
        bodyNorm = normText(bodyText);
    }
    catch { }
    return hits.filter((h) => {
        try {
            if (!h || typeof h !== 'object')
                return false;
            return !matchesCurrentEvent(h, ids) && !matchesCurrentBody(h, bodyNorm);
        }
        catch {
            return false; // 单行极端脏数据不拖垮整轮过滤
        }
    });
}
