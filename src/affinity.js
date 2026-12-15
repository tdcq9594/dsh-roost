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
/** 一天的毫秒数。衰减只按**整日**走，不足一天一律不动 */
const DAY = 86_400_000;
/** 观测环形缓冲：最近多少轮（面板顶部那句「最近 20 轮」） */
const TURN_WINDOW = 20;
/** 观测里存的原文片段上限（只给主人面板看，不落盘） */
const TURN_SNIPPET = 160;
/** 默认九档的区间口径：`min <= score < max`，最高档含 100 */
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
 * 校验一份自定义档位表（044 的「九档可改」）。
 *
 * 四条硬要求，任一条不满足就**整份**回退内置（不静默截断某一档）：
 *   · 至少 3 档（2 档等于「好 / 差」，面板画不出意义）；
 *   · 最低档从 `-100` 起、最高档到 `100` 止（否则极端分数没有归属）；
 *   · 每档 `min < max`；
 *   · 首尾相接、无重叠无空档（重叠时同一分落进两个档，`labelOf` 只能按顺序撞）。
 *
 * 排序由这里做：面板允许用户乱序编辑，`labelOf` 从高往低扫，表必须有序。
 *
 * @param {unknown} list 用户填的 `affinity.levels`
 * @returns {{ok:boolean, levels?:{min:number,max:number,name:string}[], issue?:string}}
 */
export function validateLevels(list) {
    if (!Array.isArray(list))
        return { ok: false, issue: '不是一个数组' };
    if (list.length < 3)
        return { ok: false, issue: `只有 ${list.length} 档，至少要 3 档` };
    const rows = [];
    for (const raw of list) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
            return { ok: false, issue: '有一档不是对象' };
        const min = Number(raw.min);
        const max = Number(raw.max);
        const name = String(raw.name ?? '').trim();
        if (!Number.isFinite(min) || !Number.isFinite(max))
            return { ok: false, issue: '有一档的 min/max 不是数字' };
        if (!name)
            return { ok: false, issue: '有一档没有名字' };
        if (!(min < max))
            return { ok: false, issue: `「${name}」的区间写反了（min ≥ max）` };
        rows.push({ min, max, name });
    }
    rows.sort((a, b) => a.min - b.min);
    if (rows[0].min !== AFFINITY_MIN)
        return { ok: false, issue: `最低档要从 ${AFFINITY_MIN} 起` };
    if (rows[rows.length - 1].max !== AFFINITY_MAX)
        return { ok: false, issue: `最高档要止于 ${AFFINITY_MAX}` };
    for (let i = 1; i < rows.length; i++) {
        const prev = rows[i - 1];
        const cur = rows[i];
        if (cur.min !== prev.max) {
            const how = cur.min < prev.max ? '重叠' : '留了空档';
            return { ok: false, issue: `「${prev.name}」与「${cur.name}」${how}（${prev.max} / ${cur.min}）` };
        }
    }
    return { ok: true, levels: rows };
}
/**
 * 总预算的**生效**上限（纯函数，面板和实例共用一份判据）。
 *
 * 为什么要下限「人数 × 10」：用户把 `maxTotal` 填成 100 时，200 个人每人起始 60
 * 就已经 12000 分，功能一开就是全库拒绝——他填的是「别超过 100」，得到的是
 * 「考试不许加分」。所以至少留出每人 10 分的活动空间，再怎么填也不会把所有人
 * 锁死在起始分上。
 *
 * @param {object} budget `config.affinity.budget`
 * @param {number} peopleCount 当前记过分的**人数**（不是分数总和）
 */
export function budgetMaxTotal(budget, peopleCount) {
    const raw = Number(budget?.maxTotal);
    const want = Number.isFinite(raw) && raw > 0 ? raw : 200 * 60;
    const count = Math.max(0, Math.trunc(Number(peopleCount) || 0));
    return Math.max(want, count * 10);
}
/**
 * 分数 → 等级名。**模型读的是这个名字，不是数字**——中文等级词比数字稳，
 * 写「亲近」不会像写「78」那样让它开始演。
 *
 * @param {unknown} score
 * @param {{min:number,max:number,name:string}[]} [levels] 自定义档位（省略 = 内置九档）
 */
export function labelOf(score, levels = null) {
    const s = clampScore(score);
    const table = Array.isArray(levels) && levels.length ? levels : LEVELS;
    for (let i = table.length - 1; i >= 0; i--) {
        const lv = table[i];
        if (s >= lv.min)
            return lv.name;
    }
    return table[0].name;
}
/**
 * 档位区间表（面板画档位、提示词写「多少分算什么」都用它，别再手抄一份）。
 *
 * 传 `config.affinity` 就读它的 `levels`（校验不过则回退内置）；
 * 不传就是内置九档——`043` 的输出因此一字不差。
 *
 * @param {object} [cfg] `config.affinity`
 */
export function levelsOf(cfg = null) {
    const v = validateLevels(cfg?.levels);
    const src = v.ok ? v.levels : LEVELS;
    return src.map((lv) => ({ ...lv }));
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
    /** 现读配置里的档位表（面板改完下一轮生效，不用重启） */
    const lv = () => levelsOf(cfg());
    /** 分数 → 等级名，一律走配置里的档位 */
    const nameOf = (score) => labelOf(score, lv());
    /**
     * 文件根上的 `decayedAt`（毫秒）：衰减的**高水位线**，只按整日走。
     *
     * 为什么必须落盘：同一份盘重启后重算，如果只凭 `lastAt + idleDays` 判，
     * 每重启一次就会把「这 31 天」再扣一遍。有了它，新实例也知道「这一档扣过了」。
     */
    let decayedAt = 0;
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
            decayedAt = Number.isFinite(Number(raw?.decayedAt)) ? Number(raw.decayedAt) : 0;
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
            writeJsonAtomic(file, { people: all, decayedAt }, { indent: 0 });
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
        return { score, label: nameOf(score), events: row ? [...row.events] : [] };
    }
    /* ---------------- 衰减（044） ---------------- */
    /**
     * 校验 `decay.rules`：只留字段齐全的那些，按 `min` 从高到低排。
     *
     * 返回 `null` 表示「这一份规则用不了」，调用方按 `linear` 兜底并在日志里说明。
     * **不静默截断**：非法项直接丢弃，但丢弃这件事会体现在返回值上（null）。
     */
    function tiersOf(rules) {
        if (!Array.isArray(rules) || !rules.length)
            return null;
        const out = [];
        for (const r of rules) {
            if (!r || typeof r !== 'object' || Array.isArray(r))
                continue;
            const min = Number(r.min);
            const max = Number(r.max);
            if (!Number.isFinite(min) || !Number.isFinite(max) || min > max)
                continue;
            out.push({
                min,
                max,
                idleDays: Math.max(1, num(r.idleDays, 30)),
                step: Math.max(0.1, num(r.step, 1)),
                floor: clampScore(num(r.floor, 30)),
            });
        }
        return out.length ? out.sort((a, b) => b.min - a.min) : null;
    }
    /** 命中的第一档（已按 `min` 降序，所以「越亲近越宽容」写在前面的优先） */
    function matchTier(tiers, score) {
        for (const t of tiers)
            if (score >= t.min && score <= t.max)
                return t;
        return null;
    }
    /* ---------------- 观测（044） ---------------- */
    /**
     * 最近 20 轮的环形缓冲：**只在内存**。
     *
     * 治的是 aurabot v2 自曝的最高频故障「模型不写标签」——链路全通、模型不写，
     * 面板上就只能看到「一直没变」。有了这份窗口，主人能一眼看出是「模型没写」
     * 还是「写了没解析到」（`lastRaw` 就是那条写歪的原文）。
     */
    const turnLog = [];
    let lastTagAt = 0;
    let budgetRejected = 0;
    let skippedTotal = 0;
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
                return { ok: false, from: d, to: d, delta: 0, label: nameOf(d), event: null };
            }
            /**
             * **总预算闸门（044）**，判据放在 `applyDelta` 之前。
             *
             * 到顶时**只拒正向**：负向照常——扣分是本来的纠正手段，一起挡住等于
             * 「越到上限越不能管教」。求和用 `load()` 里现成的行（200 人可忽略成本）。
             *
             * 放在 `applyDelta` 之前还有一个原因：算完再判就白跑一趟多步阻尼，
             * 而且「拒了但其实动过」会让面板上的数字和事件对不上。
             */
            const budget = cfg().budget;
            if (Number(rawDelta) > 0 && budget?.enabled === true) {
                const all = load();
                const limit = budgetMaxTotal(budget, all.length);
                let total = 0;
                for (const r of all)
                    total += clampScore(r.score);
                if (total >= limit) {
                    budgetRejected += 1;
                    const d = readOf(k, bucket).score;
                    return { ok: false, reason: 'budget', from: d, to: d, delta: 0, label: nameOf(d), event: null };
                }
            }
            const row = ensureRow(k, bucket);
            const r = applyDelta(row.score, rawDelta);
            if (!r.delta) {
                return { ok: false, from: r.from, to: r.from, delta: 0, label: nameOf(r.from), event: null };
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
            return { ok: true, from: r.from, to: r.to, delta: r.delta, label: nameOf(r.to), event };
        },
        /**
         * 直接设分（面板手改）。**不走阻尼**——人改的意思是「就是这么多」。
         * 越界仍由 `save()` 收口。
         */
        set(key, score, reason = '') {
            const k = keyOf(key);
            if (!k)
                return { ok: false, to: AFFINITY_DEFAULT, label: nameOf(AFFINITY_DEFAULT) };
            const row = ensureRow(k, '');
            const to = clampScore(score, row.score);
            row.score = to;
            row.lastAt = now();
            row.lastReason = String(reason ?? '').slice(0, 80);
            save();
            return { ok: true, to, label: nameOf(to) };
        },
        /**
         * 面板列表，最近互动的在前。
         *
         * **不带 `events`**：200 人 × 100 条太大，列表只给「一眼能看懂的四个数」；
         * 因果链走 `detail(key)`。`lastDelta` 是给「趋势」用的（↑/↓/持平），
         * 免得为了一个箭头把整条历史搬过来。
         */
        list() {
            return load()
                .map((r, i) => ({ r, i }))
                .sort((a, b) => (b.r.lastAt - a.r.lastAt) || (b.i - a.i))
                .map(({ r }) => ({
                key: r.key,
                score: clampScore(r.score),
                label: nameOf(r.score),
                lastAt: r.lastAt,
                lastReason: r.lastReason,
                hits: r.hits,
                lastDelta: r.events.length ? (Number(r.events[r.events.length - 1].delta) || 0) : 0,
            }));
        },
        /**
         * 一个人 + 他的因果链（`/affinity/one`）。
         *
         * 没记过的人不建行、按首次分返回（与 `get()` 同口径），否则面板点一下
         * 就往盘上写一行。
         */
        detail(key) {
            const k = keyOf(key);
            const row = k ? load().find((r) => r.key === k) : null;
            if (!row) {
                const score = initialFor('');
                return { key: k, score, label: nameOf(score), lastAt: 0, lastReason: '', hits: 0, events: [] };
            }
            return {
                key: row.key,
                score: clampScore(row.score),
                label: nameOf(row.score),
                lastAt: row.lastAt,
                lastReason: row.lastReason,
                hits: row.hits,
                events: [...row.events],
            };
        },
        /**
         * 导出全量好感度（C6 / 069，`GET /affinity/export`）。
         *
         * 返回 `{ exportedAt, count, people }`：`people` 是**全量**（每人带
         * `score` / `label` / `lastAt` / `lastReason` / `hits` / `events`，口径与
         * `detail()` 一致），排序同 `list()`（最近互动在前）。只读：不写盘、
         * 不落服务端文件，直接由路由下发给浏览器。
         */
        exportData() {
            const all = load();
            const people = all
                .map((r, i) => ({ r, i }))
                .sort((a, b) => (b.r.lastAt - a.r.lastAt) || (b.i - a.i))
                .map(({ r }) => ({
                key: r.key,
                score: clampScore(r.score),
                label: nameOf(r.score),
                lastAt: r.lastAt,
                lastReason: r.lastReason,
                hits: r.hits,
                events: r.events.map((e) => ({ ...e })),
            }));
            return { exportedAt: new Date(now()).toISOString(), count: people.length, people };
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
        /**
         * 跑一次衰减（`timers.every` 每 6 小时一次，面板「立即衰减」也走它）。
         *
         * 四条纪律：
         *   · **开关在回调里现读**，不按开关动态建/删定时器（重载后两套定时器打架）；
         *     关着是纯 no-op：不写盘、不动 `decayedAt`。
         *   · **幂等**：只按整日走，起点取 `max(lastAt + idleDays, decayedAt)`——
         *     同一天跑多少次都只扣一次，重启后读同一份盘也不双扣。
         *   · `lastAt` **不许被改写**：它决定 200 人的淘汰顺序，衰减不是互动。
         *   · 只在真掉过分时 `save()`。
         *
         * `force` 是面板上「立即衰减」那个按钮：它按 `lastAt` 从零重算一次
         * （忽略高水位线），所以同一天连点会重复扣——这是显式操作，不是定时器路径。
         *
         * @param {{force?:boolean}} [opts]
         * @returns {{ok:boolean, changed:number, mode:string, skipped?:string}}
         */
        decayTick({ force = false } = {}) {
            const c = cfg();
            const d = (c.decay && typeof c.decay === 'object' && !Array.isArray(c.decay)) ? c.decay : {};
            if (d.enabled !== true)
                return { ok: true, changed: 0, mode: '', skipped: 'disabled' };
            /**
             * 模式先定：`tiers` 的规则用不了就当场退回 `linear` 并说明——
             * 这一步放在「同日短路」之前，否则今天已经跑过一轮时，
             * 回退说明永远打不出来，用户只会看到「配了 tiers 却像 linear」。
             */
            let mode = d.mode === 'tiers' ? 'tiers' : 'linear';
            let tiers = null;
            if (mode === 'tiers') {
                tiers = tiersOf(d.rules);
                if (!tiers) {
                    log('好感度衰减：tiers 规则为空或非法，本次按 linear 处理');
                    mode = 'linear';
                }
            }
            const t = now();
            if (!force && decayedAt > 0 && Math.floor(decayedAt / DAY) >= Math.floor(t / DAY)) {
                return { ok: true, changed: 0, mode, skipped: 'same-day' };
            }
            const all = load();
            let changed = 0;
            for (const row of all) {
                const score = clampScore(row.score);
                const rule = mode === 'tiers' ? matchTier(tiers, score) : null;
                const idleDays = rule ? rule.idleDays : Math.max(1, num(d.idleDays, 30));
                const step = rule ? rule.step : Math.max(0.1, num(d.step, 1));
                const floor = rule ? rule.floor : clampScore(num(d.floor, 30));
                /** 高水位线：这一档之前的空档已经算过了，不重复计 */
                const startAt = Math.max(num(row.lastAt, 0) + idleDays * DAY, force ? 0 : decayedAt);
                if (t <= startAt)
                    continue;
                const days = Math.floor((t - startAt) / DAY);
                if (days < 1)
                    continue;
                const to = clampScore(Math.max(floor, score - days * step));
                if (to < score) {
                    row.score = to;
                    changed += 1;
                }
            }
            if (changed > 0) {
                decayedAt = force ? Math.max(decayedAt, t) : t;
                save();
            }
            return { ok: true, changed, mode };
        },
        /**
         * 只读计算「下一次衰减什么时候到」（C6 / 069）。
         *
         * 口径与 `decayTick()` 逐行对齐：
         *   · 开关、模式回退（tiers 规则用不了 → linear）与 `decayTick` 一致；
         *   · 每个人的 `startAt = max(lastAt + idleDays * DAY, decayedAt)`，
         *     要跨过 `startAt + 1 天` 才真正掉分（`t > startAt` 且 `days >= 1`）；
         *   · 已经掉到 floor 及以下的人不会再掉，不参与下一次衰减时间的取值。
         * 只读：不写盘、不动 `decayedAt`、不改任何行。
         *
         * 返回：
         *   · `enabled`       —— 衰减是否开着（`decay.enabled === true`）；
         *   · `mode`          —— 实际生效口径（`tiers` 规则非法时已回退 `linear`）；
         *   · `nextDecayAt`   —— 下一次可衰减的时间戳（毫秒）；禁用 / 无记录 / 都已到底时为 `null`；
         *   · `daysUntilNext` —— 距下一次衰减的剩余天数（向上取整；已到点或已过为 `0`），无下一次时为 `null`。
         */
        nextDecayInfo() {
            const c = cfg();
            const d = (c.decay && typeof c.decay === 'object' && !Array.isArray(c.decay)) ? c.decay : {};
            if (d.enabled !== true)
                return { enabled: false, mode: '', nextDecayAt: null, daysUntilNext: null };
            let mode = d.mode === 'tiers' ? 'tiers' : 'linear';
            let tiers = null;
            if (mode === 'tiers') {
                tiers = tiersOf(d.rules);
                if (!tiers)
                    mode = 'linear';
            }
            const t = now();
            let nextDecayAt = null;
            for (const row of load()) {
                const score = clampScore(row.score);
                const rule = mode === 'tiers' ? matchTier(tiers, score) : null;
                const idleDays = rule ? rule.idleDays : Math.max(1, num(d.idleDays, 30));
                const step = rule ? rule.step : Math.max(0.1, num(d.step, 1));
                const floor = rule ? rule.floor : clampScore(num(d.floor, 30));
                /** 已经到 floor 的人再跑也不会掉分（`to < score` 不成立），不算下一次衰减 */
                if (score <= floor || !(step > 0))
                    continue;
                const startAt = Math.max(num(row.lastAt, 0) + idleDays * DAY, decayedAt);
                const dueAt = startAt + DAY;
                if (nextDecayAt === null || dueAt < nextDecayAt)
                    nextDecayAt = dueAt;
            }
            if (nextDecayAt === null)
                return { enabled: true, mode, nextDecayAt: null, daysUntilNext: null };
            const daysUntilNext = Math.max(0, Math.ceil((nextDecayAt - t) / DAY));
            return { enabled: true, mode, nextDecayAt, daysUntilNext };
        },
        /**
         * 喂一轮观测（两处 `applyMemoryMarkers` 调用点各喂一次）。
         *
         * `changed + skipped` 为 0 = 这一轮**没有可用标签**，原文片段留着当证据
         * （`diag().lastRaw`）；片段只截 160 字、只在内存、只给主人面板。
         *
         * @param {{changed?:number, skipped?:number, text?:string}} turn
         */
        noteTurn({ changed = 0, skipped = 0, text = '' } = {}) {
            const c = Math.max(0, Math.trunc(Number(changed) || 0));
            const s = Math.max(0, Math.trunc(Number(skipped) || 0));
            const tagged = c > 0 || s > 0;
            const at = now();
            skippedTotal += s;
            if (tagged)
                lastTagAt = at;
            turnLog.push({
                at,
                tagged,
                changed: c,
                skipped: s,
                /** 带标签的轮次不需要原文，省内存 */
                raw: tagged ? '' : String(text ?? '').slice(0, TURN_SNIPPET),
            });
            while (turnLog.length > TURN_WINDOW)
                turnLog.shift();
            return { tagged };
        },
        /**
         * 观测快照（`/affinity/diag` 与面板顶部那句）。
         *
         * `lastRaw` 是**最近一条解析到 0 条**的原始片段——这才是排查「写歪了」的证据；
         * 只看 `noTag` 分不清「模型没写」和「写了没认出来」。
         */
        diag() {
            let withTag = 0;
            let noTag = 0;
            let lastRaw = '';
            for (const turn of turnLog) {
                if (turn.tagged)
                    withTag += 1;
                else {
                    noTag += 1;
                    if (turn.raw)
                        lastRaw = turn.raw;
                }
            }
            return {
                turns: turnLog.length,
                withTag,
                noTag,
                lastRaw,
                lastTagAt,
                budgetRejected,
                skippedTotal,
            };
        },
    };
}
