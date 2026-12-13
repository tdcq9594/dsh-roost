/**
 * 好感度内核（B1a / 043）
 * =====================
 *
 * 她对**每个人**的好感度：模型在回复里写一个标记，宿主剥离并记分，下一轮把
 * 「这个人跟她什么关系」注入提示词。**数值只是内部量，模型读的是等级名与态度。**
 *
 * ## 为什么独立成文件、不进 `profiles.json`
 *
 * `profiles.ts` 的 `PROFILE_MAX = 50` 是硬上限，好感度要覆盖到 200 人；
 * 而且 `profiles.text()` 按天缓存（保 prompt cache），数值天天变的东西混进去，
 * 等于每天早上白等一次缓存失效。所以独立 `affinity.json`、独立 200 人上限。
 *
 * ## 数值模型逐字对齐 aurabot v2
 *
 * 参考实现 `dsh-aurabot-qq-v2/packages/modules/memory/engine/affinity.ts`。
 * 最值钱的是 `asymptoticFactor`：`<=70` 不阻尼，`70~90` 线性降到 `0.25`，
 * `>=90` 走 `0.25*((100-abs)/10)^1.6`。**只在向外推时阻尼**——
 * 一句「夸」推不到 100，真闹翻后一次道歉也回不到满分。
 *
 * ## 两条落盘纪律
 *
 * 1. **钳制只写在 `save()` 里**。`nudge` / `set` / 手改盘 / 以后的面板编辑
 *    都走同一处收口，任何入口都不各写一遍（写两遍必然有一天两边不一致）。
 * 2. **超 200 人按 `lastAt` 淘汰最旧的，并且留一行日志**。静默丢人是排查噩梦：
 *    用户问「怎么她的好感没了」，日志里得能查到「那天被挤掉了」。
 */
import { readFileSync } from 'node:fs';
import { writeJsonAtomic } from './atomic.js';
export const AFFINITY_DEFAULT = 60;
export const AFFINITY_MIN = -100;
export const AFFINITY_MAX = 100;
/** 每人留多少条变动历史（面板画曲线用，多了纯占盘） */
export const AFFINITY_HISTORY = 100;
/** 覆盖多少人。比 profiles 的 50 大：群里活跃的人远不止 50 个 */
export const AFFINITY_MAX_PEOPLE = 200;
/** 九档的区间口径：`min <= score < max`，最高档含 100 */
const LEVELS = [
    { min: -100, max: -90, name: '极度排斥' },
    { min: -90, max: -70, name: '厌恶' },
    { min: -70, max: -30, name: '讨厌' },
    { min: -30, max: 0, name: '反感' },
    { min: 0, max: 30, name: '冷淡' },
    { min: 30, max: 55, name: '熟识' },
    { min: 55, max: 75, name: '友善' },
    { min: 75, max: 90, name: '亲近' },
    { min: 90, max: 100, name: '挚爱' },
];
/**
 * 夹到 `-100 ~ 100` 并保留 1 位小数。
 *
 * 小数位不是洁癖：`applyDelta` 一步一分、阻尼系数是小数，不收敛就会在盘上
 * 留下 `62.300000000000004` 这种数字，面板显示出来像 bug。
 *
 * @param {unknown} v
 * @param {number} [fallback] 非数值时用它（读坏数据时调用方给默认分）
 */
export function clampScore(v, fallback = AFFINITY_DEFAULT) {
    /**
     * `null` / `undefined` / 空串当**没有值**，不是 0。
     *
     * `Number(null) === 0` 是 JS 的经典坑：盘上某个字段被写成 `null` 时，
     * 直接用 `Number()` 会把它读成「0 分（冷淡）」，而用户看到的是「这个人
     * 从没聊过」。这里显式拦一道。
     */
    const n = (v === null || v === undefined || v === '') ? NaN : Number(v);
    if (!Number.isFinite(n))
        return fallback;
    const clamped = Math.max(AFFINITY_MIN, Math.min(AFFINITY_MAX, n));
    return Math.round(clamped * 10) / 10;
}
/**
 * 越靠近极值越推不动的系数。**逐字照 aurabot v2**，别自己调：
 *
 * ```
 * <= 70        1                     中间区段一步一分
 * 70 ~ 90      1 - 0.75*((abs-70)/20) 线性降到 0.25
 * >= 90        0.25*((100-abs)/10)^1.6 幂函数，100 时归零
 * ```
 *
 * @param {number} absScore 当前分的绝对值（传负数也按绝对值算）
 */
export function asymptoticFactor(absScore) {
    const abs = Math.max(0, Math.min(100, Number(absScore) || 0));
    if (abs <= 70)
        return 1;
    if (abs < 90)
        return 1 - 0.75 * ((abs - 70) / 20);
    return 0.25 * Math.pow(Math.max(0, (100 - abs) / 10), 1.6);
}
/**
 * 算一次变动：**按 1 分一步走**，每步都看当时的位置要不要阻尼。
 *
 * 为什么要一步一分而不是一次乘完：阻尼系数依赖当前分位，一次乘完等于拿
 * 起点算全程；95 往上推 15 时起点系数只有 0.08，一次乘完会给出「涨 1.2」，
 * 但真实过程是越推越推不动——差得不远，却会让面板上的曲线和实际手感对不上。
 *
 * **只有向外推才阻尼**：`95 - 15` 一路走回中间，一分不打折；`-95 + 15` 同理。
 * 这是 v2 的规则，也是「闹翻了道歉能回来、但回不到满分」那条体验的来源。
 *
 * @param {number} score 当前分
 * @param {number} rawDelta 模型想推多少（解析层已夹过 ±15，这里不再夹）
 */
export function applyDelta(score, rawDelta) {
    const from = clampScore(score);
    const raw = Number(rawDelta);
    if (!Number.isFinite(raw) || raw === 0)
        return { from, to: from, delta: 0, rawDelta: 0 };
    const sign = raw > 0 ? 1 : -1;
    let remaining = Math.abs(raw);
    let cur = from;
    while (remaining > 1e-6) {
        const step = Math.min(1, remaining);
        remaining -= step;
        /** 向外 = 顺着当前这一侧继续远离 0。跨过 0 之后就不再是「向外」了 */
        const pushingOutward = (sign > 0 && cur >= 0) || (sign < 0 && cur <= 0);
        const factor = pushingOutward ? asymptoticFactor(Math.abs(cur)) : 1;
        cur = Math.max(AFFINITY_MIN, Math.min(AFFINITY_MAX, cur + sign * step * factor));
    }
    const to = clampScore(cur);
    return { from, to, delta: Math.round((to - from) * 10) / 10, rawDelta: Math.round(raw * 10) / 10 };
}
/**
 * 分数 → 等级名。**模型读的是这个名字，不是数字**——中文等级词比数字稳，
 * 写「亲近」不会像写「78」那样让它开始演。
 */
export function labelOf(score) {
    const s = clampScore(score);
    for (let i = LEVELS.length - 1; i >= 0; i--) {
        const lv = LEVELS[i];
        if (s >= lv.min)
            return lv.name;
    }
    return LEVELS[0].name;
}
/** 九档区间表（面板画档位、提示词写「多少分算什么」都用它，别再手抄一份） */
export function levelsOf() {
    return LEVELS.map((lv) => ({ ...lv }));
}
/**
 * @param {object} opts
 * @param {string} opts.file `affinity.json` 的绝对路径
 * @param {number} [opts.maxPeople] 覆盖多少人，超了按 lastAt 淘汰
 * @param {number} [opts.historyMax] 每人留多少条变动
 * @param {() => number} [opts.now]
 * @param {(msg:string)=>void} [opts.log]
 * @param {() => object} [opts.cfgOf] 现读 `config.affinity`（开关 / 初始分）
 */
export function createAffinity({ file, maxPeople = AFFINITY_MAX_PEOPLE, historyMax = AFFINITY_HISTORY, now = Date.now, log = () => { }, cfgOf = () => ({}), } = {}) {
    let rows = null;
    const cfg = () => {
        try {
            return cfgOf() || {};
        }
        catch {
            return {};
        }
    };
    const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
    /** 普通人首次 / 主人首次。主人给高一点，别让她对自己人一副公事公办 */
    function initialFor(bucket) {
        const c = cfg();
        const owner = num(c.ownerInitial, 85);
        const normal = num(c.initial, AFFINITY_DEFAULT);
        return clampScore(bucket === 'owner' ? owner : normal, normal);
    }
    const keyOf = (k) => String(k ?? '').trim().slice(0, 64);
    function normalizeRow(raw) {
        const events = Array.isArray(raw?.events)
            ? raw.events
                .filter((e) => e && typeof e === 'object' && Number.isFinite(Number(e.to)))
                .slice(-historyMax)
            : [];
        return {
            key: keyOf(raw.key),
            score: Number.isFinite(Number(raw.score)) ? clampScore(raw.score) : AFFINITY_DEFAULT,
            lastAt: num(raw.lastAt, 0),
            lastReason: String(raw.lastReason ?? '').slice(0, 80),
            hits: Math.max(0, Math.trunc(num(raw.hits, 0))),
            events,
        };
    }
    /** 读盘容错：非对象 / score 非数值 / events 非数组一律降级，**不抛** */
    function load() {
        if (rows)
            return rows;
        let list = [];
        try {
            const raw = JSON.parse(readFileSync(file, 'utf8'));
            const arr = Array.isArray(raw) ? raw : (Array.isArray(raw?.people) ? raw.people : []);
            list = arr
                .filter((r) => r && typeof r === 'object' && String(r.key ?? '').trim())
                .map(normalizeRow);
        }
        catch {
            list = [];
        }
        rows = list.slice(-maxPeople);
        return rows;
    }
    /**
     * 唯一写盘口。
     *
     * **钳制就在这儿**：所有入口（`nudge` / `set` / 以后的面板编辑 / 手改过的盘）
     * 都经过这里，别在上游各夹一次——两处夹取迟早有一处忘了改。
     */
    function save() {
        const all = load();
        for (const r of all)
            r.score = clampScore(r.score, initialFor(''));
        try {
            writeJsonAtomic(file, { people: all }, { indent: 0 });
        }
        catch (e) {
            log(`好感度写盘失败（不影响聊天）：${e?.message ?? e}`);
        }
    }
    /** 超上限就按 lastAt 淘汰最旧的，并留一行日志（不静默丢人） */
    function evictIfNeeded() {
        const all = load();
        const limit = Math.max(1, Number(maxPeople) || AFFINITY_MAX_PEOPLE);
        while (all.length > limit) {
            let oldest = 0;
            for (let i = 1; i < all.length; i++)
                if (all[i].lastAt < all[oldest].lastAt)
                    oldest = i;
            const [gone] = all.splice(oldest, 1);
            log(`好感度：人数超过 ${limit}，淘汰最久没互动的 ${gone?.key ?? '?'}（上次 ${gone?.lastAt || 0}）`);
        }
    }
    function ensureRow(key, bucket) {
        const all = load();
        const hit = all.find((r) => r.key === key);
        if (hit)
            return hit;
        const row = {
            key,
            score: initialFor(bucket),
            lastAt: now(),
            lastReason: '',
            hits: 0,
            events: [],
        };
        all.push(row);
        evictIfNeeded();
        return row;
    }
    /**
     * 读一个人。没记过的人**不建行**、按首次分返回——注入每轮都要读，
     * 不能因为「看了他一眼」就往盘上写 200 行。
     */
    function readOf(key, bucket = '') {
        const k = keyOf(key);
        const row = k ? load().find((r) => r.key === k) : null;
        const score = row ? clampScore(row.score) : initialFor(bucket);
        return { score, label: labelOf(score), events: row ? [...row.events] : [] };
    }
    return {
        /** 开关（`config.affinity.enabled`）。默认开，只有明确 `false` 才算关 */
        enabled() {
            return cfg().enabled !== false;
        },
        /**
         * 读一个人。没记过的人**不建行**、按首次分返回——注入每轮都要读，
         * 不能因为「看了他一眼」就往盘上写 200 行。
         *
         * @param {string} key 主 openid（调用方用 `aliasesOf()` 归一）
         * @param {string} [bucket] 档位，只影响「没记过时显示多少」
         */
        get(key, bucket = '') {
            return readOf(key, bucket);
        },
        /**
         * 记一笔变动。返回的 `event` 就是刚写进历史的那个对象（面板直接展示）。
         *
         * @param {string} key 主 openid
         * @param {number} rawDelta 解析层已夹过 ±15 的原始变动
         * @param {string} [reason] 模型给的原因（会截断，别让它塞整段）
         * @param {string} [chatId] 在哪个会话里发生的
         * @param {string} [bucket] 档位，只影响「第一次见到这个人时的初始分」
         */
        nudge(key, rawDelta, reason = '', chatId = '', bucket = '') {
            const k = keyOf(key);
            if (!k) {
                const d = initialFor(bucket);
                return { ok: false, from: d, to: d, delta: 0, label: labelOf(d), event: null };
            }
            const row = ensureRow(k, bucket);
            const r = applyDelta(row.score, rawDelta);
            if (!r.delta) {
                return { ok: false, from: r.from, to: r.from, delta: 0, label: labelOf(r.from), event: null };
            }
            row.score = r.to;
            row.lastAt = now();
            row.lastReason = String(reason ?? '').slice(0, 80);
            row.hits += 1;
            const event = {
                at: row.lastAt,
                from: r.from,
                to: r.to,
                delta: r.delta,
                rawDelta: r.rawDelta,
                reason: row.lastReason,
                chatId: String(chatId ?? ''),
            };
            row.events.push(event);
            if (row.events.length > historyMax)
                row.events.splice(0, row.events.length - historyMax);
            save();
            return { ok: true, from: r.from, to: r.to, delta: r.delta, label: labelOf(r.to), event };
        },
        /**
         * 直接设分（面板手改）。**不走阻尼**——人改的意思是「就是这么多」。
         * 越界仍由 `save()` 收口。
         */
        set(key, score, reason = '') {
            const k = keyOf(key);
            if (!k)
                return { ok: false, to: AFFINITY_DEFAULT, label: labelOf(AFFINITY_DEFAULT) };
            const row = ensureRow(k, '');
            const to = clampScore(score, row.score);
            row.score = to;
            row.lastAt = now();
            row.lastReason = String(reason ?? '').slice(0, 80);
            save();
            return { ok: true, to, label: labelOf(to) };
        },
        /** 面板列表，最近互动的在前 */
        list() {
            return load()
                .map((r, i) => ({ r, i }))
                .sort((a, b) => (b.r.lastAt - a.r.lastAt) || (b.i - a.i))
                .map(({ r }) => ({
                key: r.key,
                score: clampScore(r.score),
                label: labelOf(r.score),
                lastAt: r.lastAt,
                lastReason: r.lastReason,
                hits: r.hits,
            }));
        },
        /** 清一个人（给 `key`）或清全部（不给）。清完全部也写盘，别留旧数据在盘上 */
        clear(key = '') {
            const all = load();
            const k = keyOf(key);
            if (!k) {
                const removed = all.length;
                rows = [];
                save();
                return { ok: removed > 0, removed };
            }
            const at = all.findIndex((r) => r.key === k);
            if (at < 0)
                return { ok: false, removed: 0 };
            all.splice(at, 1);
            save();
            return { ok: true, removed: 1 };
        },
        /**
         * 注入用的那一行（只有当前说话人）。给宿主拼提示词，别在宿主里再拼一次格式，
         * 否则 044 改文案要改两处。
         *
         * **不依赖 `this`**：写成对象方法后一旦有人解构（`const { injectText } = affinity`），
         * `this` 就丢了。这里直接调闭包里的 `readOf`。
         */
        injectText(key, bucket = '') {
            const got = readOf(key, bucket);
            return `好感 ${got.score}（${got.label}）`;
        },
    };
}
