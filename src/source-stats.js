/**
 * G10 来源统计（对齐 aurabot `platformStats()`，用我方数据来源）。
 *
 * 对方按 `meta.platform`/`via` 统计 episodes/gists/seen 三类；我方记忆条目没有
 * platform 维度，但有 **`src`**（主记忆 `src:null|'tool'|...`，扩展记忆
 * `src:'ext:<extId>'`）。所以这里统计的是「记忆来自哪个来源（扩展 id / 面板 /
 * 聊天 / 主库）」，不是「来自哪个社交平台」——**语义不同，不冒充平台统计**。
 *
 * 用户目的：「看各来源记了多少条，确认扩展写进去的记忆真的进来了」。
 * 纯函数：host 传入已读好的数据，本模块不连库、不写盘、不注入。
 *
 * 对方口径继承：①多来源行在每个来源各计一次；②无来源兜底 'unknown'；
 * ③只读、按来源名排序；④已忘/失效内容不计（由调用方 visibleRows 过滤）。
 */
export const UNKNOWN_SOURCE = 'unknown';
/** 常见来源显示名。扩展 id 不在表里时原样显示（不编造中文名） */
export const SOURCE_LABELS = Object.freeze({
    qq: 'QQ',
    panel: '面板手记',
    tool: '工具写入',
    said: '聊天里记的',
    auto: '自动提炼',
    event: '经历过的事',
    gist: '摘要',
    [UNKNOWN_SOURCE]: '来源未知',
});
/** 显示名：ext:<id> → 扩展 id（若有 label 映射则用）；其它查表，兜底原样 */
export function sourceLabel(src, labels = {}) {
    const s = String(src ?? '').trim();
    if (!s)
        return SOURCE_LABELS[UNKNOWN_SOURCE];
    if (s.startsWith('ext:')) {
        const id = s.slice(4);
        return labels[id] || labels[s] || id || SOURCE_LABELS[UNKNOWN_SOURCE];
    }
    return labels[s] || SOURCE_LABELS[s] || s;
}
/**
 * 一行属于哪些来源。现在每行只有一个来源（src 或 extId），
 * 但返回数组以便将来多来源时每行各计一次（对齐对方 memoryPlatforms）。
 */
export function sourcesOf(row) {
    if (!row || typeof row !== 'object')
        return [UNKNOWN_SOURCE];
    const src = String(row.src ?? '').trim();
    if (src)
        return [src];
    const extId = String(row.extId ?? '').trim();
    if (extId)
        return [`ext:${extId}`];
    return [UNKNOWN_SOURCE];
}
/* ==========================================================================
 * 场景维度（039 · 1.3）
 *
 * 任务书原话是「加 platform 维度」，但那不成立：`journal` 表没有 platform /
 * channel 列，编一个出来就是假数据。真实可得的是 **`chat_id` 前缀**——
 * `guild:` / `dm:` / `group:` / `c2c:`（与 `inbound.ts` 的会话键同一套口径；`dm:` 是频道私信，归 `guild`）。
 * 用户真正会问的是「她记的群里的多还是私聊多」，那就是场景。
 *
 * **`guild:` 必须先判**：写成 `includes('group')` 会把频道吞进群聊。
 * 这里统一用 `startsWith`，且顺序写死（guild → dm → group → c2c）。
 * ======================================================================== */
/** 场景名（固定四档，面板按这个顺序排） */
export const SCENES = Object.freeze(['group', 'c2c', 'guild', 'unknown']);
/** 场景显示名 */
export const SCENE_LABELS = Object.freeze({
    group: '群聊',
    c2c: '私聊',
    guild: '频道',
    [UNKNOWN_SOURCE]: '未知',
});
/**
 * 从 chatId 前缀判场景。判不出（空串 / 无前缀 / `system:` 等）→ unknown。
 *
 * @param {string} chatId
 * @returns {'group'|'c2c'|'guild'|'unknown'}
 */
export function sceneOf(chatId) {
    const s = String(chatId ?? '').trim();
    /** 顺序不能换：`guild:` 若排在 `group:` 之后，虽然 startsWith 不会误吞，
     *  但有人把它改成 includes 时就会——先把最容易误吞的那条钉在最前 */
    if (s.startsWith('guild:'))
        return 'guild';
    /** `dm:` 是**频道私信**（`account.ts:70`），`account.ts:250` 也把它与 `guild:` 同归频道会话整类 */
    if (s.startsWith('dm:'))
        return 'guild';
    if (s.startsWith('group:'))
        return 'group';
    if (s.startsWith('c2c:'))
        return 'c2c';
    return UNKNOWN_SOURCE;
}
/**
 * 一行属于哪些场景。返回数组，为将来「一条记忆跨多个场景」留口
 * （与 `sourcesOf` 同形）。
 */
export function scenesOf(row) {
    if (!row || typeof row !== 'object')
        return [UNKNOWN_SOURCE];
    return [sceneOf(row.chatId ?? row.chat_id ?? '')];
}
/**
 * 一行是否可计入（有正文）。**与 `sourceStats` 共用**——这是口径一致的
 * 唯一保证：两个函数都只认这一个判据。
 */
function usableRow(row) {
    return Boolean(row) && Boolean(String(row?.text ?? '').trim());
}
/**
 * journal 行落哪个桶。**与 `sourceStats` 共用**。
 * @returns {'digest'|'episodes'|''} 空串 = 这类行不计
 */
function journalBucket(row) {
    const kind = String(row.kind ?? '');
    const role = String(row.role ?? '');
    if (kind === 'digest' || role === 'digest')
        return 'digest';
    if (kind === 'chat' || role === 'user' || role === 'bot')
        return 'episodes';
    return '';
}
/**
 * 按场景统计。**计数口径与 `sourceStats` 逐条相同**（同一套 `usableRow` /
 * `journalBucket`），只是分组键从 `src` 换成场景。
 *
 * 扩展记忆没有 chatId → 一律落 `unknown`（不编造场景）。
 *
 * @returns {Array<{scene,label,extFacts,episodes,digest,total}>} 按场景名排序，
 *          只回有数据的行（不产生 0 条的空行，与 `sourceStats` 同）
 */
export function sceneStats({ extRows = [], journals = [] } = {}) {
    const counts = new Map();
    const ensure = (scene) => {
        if (!counts.has(scene)) {
            counts.set(scene, { scene, label: SCENE_LABELS[scene] || scene, extFacts: 0, episodes: 0, digest: 0, total: 0 });
        }
        return counts.get(scene);
    };
    const count = (row, kind) => {
        for (const sc of scenesOf(row)) {
            const c = ensure(sc);
            c[kind]++;
            c.total++;
        }
    };
    for (const group of Array.isArray(extRows) ? extRows : []) {
        const extId = String(group?.extId ?? '');
        for (const row of Array.isArray(group?.rows) ? group.rows : []) {
            if (!usableRow(row))
                continue;
            count({ ...row, extId: row.extId || extId }, 'extFacts');
        }
    }
    for (const row of Array.isArray(journals) ? journals : []) {
        if (!usableRow(row))
            continue;
        const bucket = journalBucket(row);
        if (bucket)
            count(row, bucket);
    }
    return [...counts.values()].sort((a, b) => a.scene.localeCompare(b.scene));
}
/**
 * 纯统计。输入都是已读好的数据：
 *   extRows: extMemoryStore.listAll() 的 [{extId, rows:[{src,text,...}]}]
 *   journals: 可选，journal 行（按 kind/role 分类）
 *   labels: 可选，来源 id → 显示名
 * 输出 [{source, label, extFacts, episodes, digest, total}] 按 source 排序。
 */
export function sourceStats({ extRows = [], journals = [], labels = {} } = {}) {
    const counts = new Map();
    const ensure = (src) => {
        if (!counts.has(src)) {
            counts.set(src, { source: src, label: sourceLabel(src, labels), extFacts: 0, episodes: 0, digest: 0, total: 0 });
        }
        return counts.get(src);
    };
    const count = (row, kind) => {
        for (const src of sourcesOf(row)) {
            const c = ensure(src);
            c[kind]++;
            c.total++;
        }
    };
    for (const group of Array.isArray(extRows) ? extRows : []) {
        const extId = String(group?.extId ?? '');
        for (const row of Array.isArray(group?.rows) ? group.rows : []) {
            if (!usableRow(row))
                continue;
            count({ ...row, extId: row.extId || extId }, 'extFacts');
        }
    }
    for (const row of Array.isArray(journals) ? journals : []) {
        if (!usableRow(row))
            continue;
        const bucket = journalBucket(row);
        if (bucket)
            count(row, bucket);
    }
    return [...counts.values()].sort((a, b) => a.source.localeCompare(b.source));
}
