/**
 * 用量记账
 * ========
 *
 * 面板原来只有「当前会话的缓存命中率」——那是调压缩阈值用的，回答不了
 * 用户真正会问的两个问题：**这个群这个月花了多少**、**哪个群最费**。
 *
 * 这里按「天 × 会话」累计 token，落 JSON。只记数字，不记内容。
 *
 * ## 为什么要自己算增量
 *
 * DSH 的 `tokenUsage` 是**整个会话累计**的，不是单次请求。直接累加会把
 * 累计值当增量用，数字会指数级膨胀。所以这里记住每个会话上一次的读数，
 * 只累加差值。
 *
 * 会话被压缩（换新 sessionId）后累计会归零——差值变负。这时**这一轮按全量算**：
 * 宁可多记一次，也不要因为负数把整段抹掉。
 *
 * ## 为什么按天拆文件（048）
 *
 * 原来只有一本 `usage.json`，每记一轮就把**整本**序列化重写：写盘量随历史
 * 天数线性增长（365 天约 1.8 MB），而且是主线程同步写，多群并发时其它请求
 * 一起等。`summary()` 本来就只按天取（`m.days[d]`）——按天拆文件是顺着现有
 * 语义走，不是改语义。
 *
 * ```
 * <dataDir>/usage/days/<YYYY-MM-DD>.json   一天一份，内容 = 原来的 days[那天]
 * <dataDir>/usage/last.json                只有 last（每个会话上次读数）
 * <dataDir>/usage.json                     旧账本；迁移后改名 usage.json.migrated-<stamp>
 * ```
 *
 * `last` 必须单独一份：它决定「重启后首轮不会把整个会话累计再记一遍」
 * （见 `load()` 里那段注释）。和按天文件混在一起，就变成「每天写两次全量」，
 * 等于白改。
 *
 * `createUsage()` 的 `file` 参数语义变成「旧账本位置 + 目录基准」：目录由它推出来，
 * 宿主接线一个参数都不用改。
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './atomic.js';
import { costOfModels } from './pricing.js';
/** 一天一个桶，桶里按会话再分 */
const EMPTY = () => ({ uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, turns: 0 });
/** 计入的五个字段，`normalizeBucket()` 只认这些 */
const BUCKET_FIELDS = ['uncached', 'cacheRead', 'cacheWrite', 'output', 'turns'];
/**
 * 用量来源枚举（088-1）：固定 7 值，不接受外部自报字符串。
 * `unknown` 只作历史数据残差桶（`summary.bySource` 里出现），不在本枚举内。
 */
export const USAGE_SOURCES = ['chat', 'review', 'system', 'proactive', 'background', 'ext-llm', 'other'];
const SOURCE_SET = new Set(USAGE_SOURCES);
/** 归属扩展/脚本 id：字母数字开头，仅字母数字/下划线/连字符，最长 40 */
const EXT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/;
function normalizeExtId(x) {
    const s = String(x ?? '').trim();
    return EXT_ID_RE.test(s) ? s : '';
}
/**
 * 来源归一。
 * - 缺省/空 → `fallback`（`record()` 为 `chat` 向后兼容；`recordOnce()` 为 `other`）；
 * - 合法 7 值原样；
 * - 其它（含非法字符串、对象、数字、`__proto__`）一律 `other`。
 */
function normalizeSource(s, fallback) {
    if (s === undefined || s === null || s === '')
        return fallback;
    return typeof s === 'string' && SOURCE_SET.has(s) ? s : 'other';
}
/** 原型安全的自有键子对象（`__proto__`/`constructor` 类键不污染也不误命中） */
function ownChild(map, key, make) {
    if (Object.prototype.hasOwnProperty.call(map, key))
        return map[key];
    const v = make();
    map[key] = v;
    return v;
}
/** 日桶里 sources/sourceExts 两张表统一 null 原型，避免模型名/extId 撞原型键 */
function sanitizeSources(raw) {
    const out = Object.create(null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return out;
    for (const [src, sv] of Object.entries(raw)) {
        if (!SOURCE_SET.has(src))
            continue;
        if (!sv || typeof sv !== 'object' || Array.isArray(sv))
            continue;
        const models = Object.create(null);
        if (sv.models && typeof sv.models === 'object' && !Array.isArray(sv.models)) {
            for (const [mk, msv] of Object.entries(sv.models)) {
                if (!msv || typeof msv !== 'object' || Array.isArray(msv))
                    continue;
                const tiers = Object.create(null);
                for (const tier of ['idle', 'peak']) {
                    const tv = msv[tier];
                    if (tv && typeof tv === 'object' && !Array.isArray(tv))
                        tiers[tier] = normalizeBucket(tv);
                }
                if (Object.keys(tiers).length)
                    models[mk] = tiers;
            }
        }
        out[src] = { total: normalizeBucket(sv.total), models };
    }
    return out;
}
function sanitizeSourceExts(raw) {
    const out = Object.create(null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return out;
    for (const [k, v] of Object.entries(raw)) {
        const eid = normalizeExtId(k);
        if (!eid)
            continue;
        if (!v || typeof v !== 'object' || Array.isArray(v))
            continue;
        out[eid] = normalizeBucket(v);
    }
    return out;
}
/** 日文件名：只有严格的 `YYYY-MM-DD.json` 才算日文件（`.corrupt-` / `.migrated-` 不算） */
const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.json$/;
/**
 * 桶形状归一：只留五个数值字段，非有限数一律归零。
 *
 * 不归一的话，文件里出现字符串（`"123"`）会让 `out.total[k] += b.total[k]`
 * 变成**字符串拼接**——数字看起来变大几百倍，但没有任何报错。
 */
function normalizeBucket(b) {
    const out = EMPTY();
    for (const k of BUCKET_FIELDS) {
        const v = Number(b?.[k]);
        if (Number.isFinite(v) && v > 0)
            out[k] = v;
    }
    return out;
}
/**
 * 天桶形状校验。
 *
 * 正常形状是 `days[日期] = { total: {五个字段}, chats: {会话: 五个字段}, models }`。
 * `summary()` 的第二段循环直接取 `b.total[k]`，所以 `total` 缺失或不是对象
 * **必然抛 TypeError** —— 而 `/status` 里这一行没有 try，整个面板接口 500。
 *
 * 现实里出现过另一种格式（2026-11-29 真机）：另一个插件把
 * `days[日期]` 写成了**记录数组**（`[{at, module, in, out}]`）。那套计数口径
 * 与本模块不同，硬转只会把金额算错，所以**整桶丢弃并 warn**：
 * 少一段历史，好过整页「读不到宿主状态」。
 *
 * 048 之后它一次只洗一个天桶（`ensureDay()` 与迁移各调一次），但校验口径没变——
 * 迁移进来的旧数据、运行中读到的日文件，走的是同一份规则。
 *
 * @returns {{days:object, dropped:string[]}}
 */
function sanitizeDays(days) {
    const out = {};
    const dropped = [];
    for (const [day, b] of Object.entries(days || {})) {
        /** 只认 `YYYY-MM-DD`：`last` 之类的兄弟键不属于天桶 */
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day))
            continue;
        if (!b || typeof b !== 'object' || Array.isArray(b)
            || !b.total || typeof b.total !== 'object' || Array.isArray(b.total)) {
            dropped.push(day);
            continue;
        }
        const chats = {};
        for (const [cid, v] of Object.entries(b.chats && typeof b.chats === 'object' && !Array.isArray(b.chats) ? b.chats : {})) {
            if (v && typeof v === 'object' && !Array.isArray(v))
                chats[cid] = normalizeBucket(v);
        }
        /**
         * 4.5 人格分桶与 chats 同级：record() 在 day 桶上写 `personas`，
         * 这里漏带等于「重启后第一次 save 就把人格用量洗成 0」。按 chats 同款归一。
         */
        const personas = {};
        for (const [pid, v] of Object.entries(b.personas && typeof b.personas === 'object' && !Array.isArray(b.personas) ? b.personas : {})) {
            if (v && typeof v === 'object' && !Array.isArray(v))
                personas[pid] = normalizeBucket(v);
        }
        out[day] = {
            total: normalizeBucket(b.total),
            chats,
            personas,
            /** 分模型分档：`costOfModels()` 自己会对畸形结构兜底，原样带过 */
            models: b.models && typeof b.models === 'object' && !Array.isArray(b.models) ? b.models : undefined,
            /** 088-1：来源桶与扩展归属（整体畸形时忽略，不丢整天） */
            sources: sanitizeSources(b.sources),
            sourceExts: sanitizeSourceExts(b.sourceExts),
        };
    }
    return { days: out, dropped };
}
function dayOf(at) {
    const d = new Date(at);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
/** 汇总输出 `days[].sources`：当天来源桶只留五字段副本（无则 `{}`） */
function daySourcesOf(b) {
    const out = {};
    const srcs = b && b.sources && typeof b.sources === 'object' && !Array.isArray(b.sources) ? b.sources : {};
    for (const [src, sv] of Object.entries(srcs)) {
        if (!SOURCE_SET.has(src) || !sv || typeof sv !== 'object' || Array.isArray(sv))
            continue;
        out[src] = normalizeBucket(sv.total);
    }
    return out;
}
function addInto(bucket, delta) {
    for (const k of ['uncached', 'cacheRead', 'cacheWrite', 'output']) {
        const v = Number(delta[k]);
        if (Number.isFinite(v) && v > 0)
            bucket[k] += v;
    }
    bucket.turns += 1;
}
/**
 * @param {{file:string, log?:(m:string)=>void, keepDays?:number,
 *          tierOf?:(at:number)=>'peak'|'idle'}} o
 *   `file`（048）：**旧账本位置 + 目录基准**。`<dir>/usage.json` 推成
 *   `<dir>/usage/days/*.json` 与 `<dir>/usage/last.json`；宿主仍传原来那个路径。
 *   `tierOf`（3.1）：这轮 token 发生在峰还是谷。host 传 `priceTierOf` 包装；
 *   不传按空闲档记 —— 只影响金额拆分，不影响 token 记数。
 */
export function createUsage({ file, log = () => { }, keepDays = 400, tierOf = null } = {}) {
    /** 目录基准：`file` 只当旧账本位置，不再当写入目标 */
    const baseDir = path.dirname(file);
    const root = path.join(baseDir, 'usage');
    const daysDir = path.join(root, 'days');
    const lastFile = path.join(root, 'last.json');
    const legacyFile = file;
    let cache = null;
    /**
     * 日志入口归一：`log` 有两种形状。
     *
     * - 测试与插件传**函数** `(m) => void`；
     * - `host.ts`（7252 那处接线，本项不动宿主）传的是 **logger 对象**
     *   `{debug, info, warn, error}`。
     *
     * 原代码一律 `log(...)`，碰到对象就是 `TypeError: log is not a function`；
     * 而它恰好发生在 `load()` 的 try 里，被 catch 一口吞掉——结果是畸形天桶那条
     * warn **从来没真打出来过**，而且整个账本（连正常的那几天）一起被丢成空。
     * 048 把日志点从「加载出错时」扩到「迁移、单天损坏、落盘失败」，这个隐患
     * 必须先修掉：对象形态走 `warn`，函数形态原样调用。
     */
    const say = typeof log === 'function'
        ? log
        : (m) => { try {
            log?.warn?.(m);
        }
        catch { /* 日志通道坏掉不影响记账 */ } };
    /** 每个会话上一次的读数，用来算增量 */
    const last = new Map();
    /**
     * 盘上现存的日文件（`YYYY-MM-DD`）：`readdir` 一次，进程内缓存。
     *
     * 每轮都 `readdir` 也能跑，但那是把「少写」省下的开销又还回去一半；
     * 而 `prune()` / `record()` 都会同步维护它，不需要指盘上的真实状态以外的东西。
     */
    let dayIndex = new Set();
    /** 已判过坏的天：不必每次 `summary()` 都重读一遍、再复制一份 corrupt 副本 */
    let badDays = new Set();
    /** 文件名后缀用到的时刻戳（本地时分秒，排序即先后） */
    function stamp() {
        const d = new Date();
        const p = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    }
    function indexDays() {
        dayIndex = new Set();
        try {
            for (const name of fs.readdirSync(daysDir)) {
                const m = DAY_FILE_RE.exec(name);
                if (m)
                    dayIndex.add(m[1]);
            }
        }
        catch {
            /* 目录还不存在（首次启动 / 还没迁移）：空索引 */
        }
    }
    function readLast() {
        try {
            const raw = JSON.parse(fs.readFileSync(lastFile, 'utf8'));
            /**
             * 把上次的读数恢复回来。
             *
             * 不恢复的话，进程重启后第一个回合会把**整个会话的累计值**当成增量再记一遍
             * ——会话是活的、累计继续往上走，等于把重启前已经记过的又记一次。
             * 表现是"重启一次，用量翻一倍"，而面板上看起来只是数字大了点。
             */
            for (const [cid, v] of Object.entries(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {})) {
                if (v && typeof v === 'object' && !Array.isArray(v))
                    last.set(cid, v);
            }
        }
        catch {
            /* 首次启动 / 文件坏了：没有上次读数，从 0 起算 —— 比 return 掉整个账本安全 */
        }
    }
    /**
     * 把旧账本改名留档。
     *
     * **无条件留原件**：不管它结构认不认识、迁移成不成功，原件都原样改名保存，
     * 而不是删掉或覆盖。搬迁出过错时，这是唯一能拿回来的东西。
     */
    function renameLegacy(reason) {
        const target = `${legacyFile}.migrated-${stamp()}`;
        try {
            fs.renameSync(legacyFile, target);
            say(`用量记账：旧账本已改名为 ${path.basename(target)}（${reason}）`);
        }
        catch (e) {
            /**
             * 改名失败不阻断记账：日文件已经写好，只是旧文件还留在原地。
             * 下次启动会再走一次「收尾」分支（见 `migrate()`），不会重复拆数据。
             */
            say(`用量记账：旧账本改名失败（${e.message}），本次按已迁移的数据记账`);
        }
    }
    /**
     * 启动时一次的迁移：`usage.json` → `usage/days/*.json` + `last.json`。
     *
     * 两个分支：
     * 1. `usage/days` 不存在 + 旧账本存在 → 真的拆一遍；
     * 2. `usage/days` 已存在 + 旧账本还在 → 上次搬迁写完数据、改名那一步被打断，
     *    这里只补改名（**不重复拆**，否则每次启动都迁一遍）。
     */
    function migrate() {
        if (!fs.existsSync(legacyFile))
            return;
        if (fs.existsSync(daysDir)) {
            renameLegacy('迁移早已完成，补做改名');
            return;
        }
        let raw = null;
        try {
            raw = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
        }
        catch {
            /** 旧账本是坏 JSON：照样走完流程（迁出空账本 + 原件留档），不让它卡住启动 */
            raw = null;
        }
        const { days, dropped } = sanitizeDays(raw && typeof raw === 'object' ? raw.days : null);
        const lastObj = {};
        for (const [cid, v] of Object.entries(raw && typeof raw === 'object' ? raw.last || {} : {})) {
            if (v && typeof v === 'object' && !Array.isArray(v))
                lastObj[cid] = v;
        }
        if (dropped.length) {
            say(`用量记账：${dropped.length} 天的数据结构不认识，已跳过（${dropped.slice(0, 3).join('、')}${dropped.length > 3 ? '…' : ''}）`);
        }
        /**
         * 先写进一个暂存目录，整体 `rename` 成 `days/`。
         *
         * 直接往 `days/` 里逐天写的话，中途被杀会留下「半个历史 + 目录已存在」——
         * 下次启动按分支 2 只补改名，那一半历史就永久缺了。整目录 rename 是原子的，
         * 要么「一天都没有」，要么「全都在」。
         */
        const staging = path.join(root, `.migrating-${stamp()}`);
        fs.mkdirSync(staging, { recursive: true });
        const names = Object.keys(days).sort();
        for (const day of names)
            writeJsonAtomic(path.join(staging, `${day}.json`), days[day]);
        /**
         * `last.json` 先于 `days/` 落盘：若在两者之间被杀，`days/` 还不存在，
         * 下次启动整份重迁（幂等，`last.json` 被同值覆盖），不会留下残缺账本。
         */
        writeJsonAtomic(lastFile, lastObj);
        fs.renameSync(staging, daysDir);
        say(`用量记账：旧账本已按天迁移为 ${names.length} 个日文件 + last.json`);
        renameLegacy('旧账本内容已拆分完成');
    }
    /**
     * 读一天。返回 `null` = 这天没有数据（或结构不认识）。
     *
     * 只在 `dayIndex` 里有才读文件——`summary()` 会按日历补齐 400 天，
     * 逐天空转一次 `readFile` 是白费。
     */
    function ensureDay(m, day) {
        if (m.days[day])
            return m.days[day];
        if (!dayIndex.has(day) || badDays.has(day))
            return null;
        const f = path.join(daysDir, `${day}.json`);
        let text;
        try {
            text = fs.readFileSync(f, 'utf8');
        }
        catch {
            /** 文件被外部删了：从索引里摘掉，别每轮再试 */
            dayIndex.delete(day);
            return null;
        }
        let b = null;
        try {
            b = sanitizeDays({ [day]: JSON.parse(text) }).days[day] || null;
        }
        catch {
            b = null;
        }
        if (!b) {
            /**
             * **丢弃之前先原样留一份。**
             *
             * 那些天大概率是另一个插件按自己的口径写的（`{at, module, in, out}` 记录数组），
             * 硬转会把金额算错，所以不读它；但直接扔掉就再也找不回来了。
             * 副本用**读到的原文**写（不再二次读盘，免得拿到别人刚写一半的内容），
             * 后缀 `.corrupt-<时间>`，一个进程一天最多留一份。
             */
            badDays.add(day);
            say(`用量记账：${day} 的数据结构不认识，已跳过`);
            try {
                const backup = `${f}.corrupt-${stamp()}`;
                fs.writeFileSync(backup, text, 'utf8');
                say(`用量记账：原始文件已备份为 ${path.basename(backup)}`);
            }
            catch { /* 备份失败不影响主流程 */ }
            return null;
        }
        m.days[day] = b;
        return b;
    }
    function load() {
        if (cache)
            return cache;
        cache = { days: {} };
        badDays = new Set();
        try {
            /**
             * 形状校验放在读盘这一步，而不是在 `summary()` 里逐处兜底：
             * 一份畸形文件会在每个调用点各崩一次，清洗一次就够了。
             * 048 之后「读盘」= 迁移（首个进程一次）+ 建日索引 + 读 last，
             * 天桶本身等到 `ensureDay()` 被问到那一天才读。
             */
            migrate();
        }
        catch (e) {
            /** 迁移失败不能拖垮记账主流程：旧账本还在，按空账本先跑起来 */
            say(`用量记账迁移失败：${e.message}`);
        }
        indexDays();
        readLast();
        return cache;
    }
    /** 只留最近 keepDays 天：内存桶、日索引、盘上文件三处一起裁 */
    function prune(m, at) {
        const keys = [...new Set([...dayIndex, ...Object.keys(m.days)])].sort();
        if (keys.length <= keepDays)
            return;
        for (const k of keys.slice(0, keys.length - keepDays)) {
            delete m.days[k];
            dayIndex.delete(k);
            try {
                fs.unlinkSync(path.join(daysDir, `${k}.json`));
            }
            catch { /* 已经不在盘上（外部删过）：索引也一并摘掉了，不算错 */ }
        }
    }
    function saveLast() {
        try {
            writeJsonAtomic(lastFile, Object.fromEntries(last));
        }
        catch (e) {
            say(`用量记账落盘失败（last.json）：${e.message}`);
        }
    }
    function saveDay(day) {
        try {
            writeJsonAtomic(path.join(daysDir, `${day}.json`), cache.days[day]);
            dayIndex.add(day);
        }
        catch (e) {
            say(`用量记账落盘失败（${day}.json）：${e.message}`);
        }
    }
    /**
     * 把一份增量写进来源桶（`sources[src].total` / `sources[src].models[model][tier]`）
     * 与可选的 `sourceExts[extId]`。不碰 `chats` / `personas` / 顶层 `models`。
     */
    function writeSourceInto(bucket, src, delta, model, tier, eid) {
        const sources = (bucket.sources = bucket.sources && typeof bucket.sources === 'object' && !Array.isArray(bucket.sources)
            ? bucket.sources : Object.create(null));
        const sb = ownChild(sources, src, () => ({ total: EMPTY(), models: Object.create(null) }));
        if (!sb.total || typeof sb.total !== 'object')
            sb.total = EMPTY();
        addInto(sb.total, delta);
        const smodels = (sb.models = sb.models && typeof sb.models === 'object' && !Array.isArray(sb.models)
            ? sb.models : Object.create(null));
        const tiers = ownChild(smodels, model, () => Object.create(null));
        const stb = ownChild(tiers, tier, () => EMPTY());
        addInto(stb, delta);
        if (eid) {
            const exts = (bucket.sourceExts = bucket.sourceExts && typeof bucket.sourceExts === 'object' && !Array.isArray(bucket.sourceExts)
                ? bucket.sourceExts : Object.create(null));
            const eb = ownChild(exts, eid, () => EMPTY());
            addInto(eb, delta);
        }
    }
    /**
     * 记一轮。
     *
     * @param {{chatId:string, at?:number, model?:string,
     *          usage:{uncached?:number|null, cacheRead?:number|null,
     *          cacheWrite?:number|null, output?:number|null},
     *          personaId?:string, source?:string, extId?:string}} o
     *   `model`（3.1）：这轮用的模型名，供分模型计价；不传进空键（按未定价处理）。
     *   `source`（088-1）：来源枚举；缺省/空按 `chat`（旧调用兼容），显式非法归 `other`。
     * @returns {boolean} 有没有真的记上
     */
    function record({ chatId, at = Date.now(), model = '', usage, personaId = '', source, extId = '' } = {}) {
        if (!chatId || !usage)
            return false;
        const num = (x) => (Number.isFinite(Number(x)) && Number(x) >= 0 ? Number(x) : 0);
        const cur = {
            uncached: num(usage.uncached),
            cacheRead: num(usage.cacheRead),
            cacheWrite: num(usage.cacheWrite),
            output: num(usage.output),
        };
        // 一个数都没读到时不要记 —— 否则每轮都写盘却没意义
        if (!cur.uncached && !cur.cacheRead && !cur.cacheWrite && !cur.output)
            return false;
        /**
         * **必须先 load()**：它会顺手把上次的读数恢复进 `last`。
         * 放在算完差值之后，重启后的第一次记录就会把整个会话累计再记一遍。
         */
        const m = load();
        const prev = last.get(chatId) || { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
        let delta = {
            uncached: cur.uncached - prev.uncached,
            cacheRead: cur.cacheRead - prev.cacheRead,
            cacheWrite: cur.cacheWrite - prev.cacheWrite,
            output: cur.output - prev.output,
        };
        /**
         * 任何一个变负 = 会话被压缩过（累计归零）。
         * 这时把当前读数整份当成这一轮的增量，而不是丢掉。
         */
        if (Object.values(delta).some((x) => x < 0))
            delta = { ...cur };
        /**
         * 读数没动 = 这一轮没有模型调用（被跳过、被静默、或者纯本地动作）。
         * 不记——否则"轮数"会把没花钱的回合也算进去，看起来像每轮都在烧 token。
         */
        if (!Object.values(delta).some((x) => x > 0)) {
            last.set(chatId, cur);
            return false;
        }
        last.set(chatId, cur);
        const day = dayOf(at);
        /**
         * 当天那一个桶：盘上已有就先读进来再累加。
         * 直接新建会把这天已有的数据整段盖掉（原来的 `load()` 读全本，没有这个坑）。
         */
        const bucket = (m.days[day] = m.days[day] || ensureDay(m, day) || { total: EMPTY(), chats: {} });
        addInto(bucket.total, delta);
        const src = normalizeSource(source, 'chat');
        /**
         * 会话榜 `chats` 只收主对话轮（`source === 'chat'`，含不传 source 的旧式调用）。
         * 其它来源共用同一个 `chatId` / `last` 差分，但不进「哪个群最费」。
         */
        if (src === 'chat') {
            const chats = (bucket.chats = bucket.chats || {});
            const cb = (chats[chatId] = chats[chatId] || EMPTY());
            addInto(cb, delta);
        }
        /**
         * 4.5 流水层：按人格再分一桶（只增字段）。
         * 主键仍是逻辑 chatId —— 投递回查、主动搭话冷却都按它找，改成物理键
         * 会把幂等键和调度状态一起拆散。这里只加统计维度，不动功能键。
         */
        const pid = String(personaId || '').trim();
        if (pid) {
            const personas = (bucket.personas = bucket.personas || {});
            const pb = (personas[pid] = personas[pid] || EMPTY());
            addInto(pb, delta);
        }
        /**
         * 3.1：同一份 delta 再记进「分模型 × 分档」桶，供金额折算。
         * 只增不改：total / chats 的结构与升级前逐字一致，旧文件照读。
         * tier 现评（用这轮的 at，不是当前时刻）——凌晨跨档的轮次才不会记错档。
         */
        const tier = typeof tierOf === 'function' && tierOf(at) === 'peak' ? 'peak' : 'idle';
        const models = (bucket.models = bucket.models || {});
        const tiers = (models[String(model || '')] = models[String(model || '')] || {});
        const tb = (tiers[tier] = tiers[tier] || EMPTY());
        addInto(tb, delta);
        /** 088-1：来源桶 + 可选扩展归属（同一份 delta） */
        writeSourceInto(bucket, src, delta, String(model || ''), tier, normalizeExtId(extId));
        prune(m, at);
        /**
         * 落盘顺序：**先 `last.json`，再 `days/<天>.json`**，绝不能反。
         *
         * - 只写完 `last` 就被杀：这一轮的数字丢了（**少记**一次）；
         * - 反过来先写 day 再写 last，被杀时 `last` 还是旧读数，重启后这一轮的
         *   累计会被**再记一遍**（**多记**）。
         *
         * 两条都是错，但「少记一轮」是唯一可接受的错法：它只是少一个数，
         * 「多记」会把会话累计当成新用量灌进去，数字直接翻倍且无法回滚。
         *
         * 注意这和上面「宁可多记一次也不抹掉」那段取舍**方向相反**，不是同一件事：
         * 那里防的是「压缩后累计归零把历史抹掉」（宁可全量记一次），
         * 这里防的是「同一段用量被记两遍」，两者目标不同，所以顺序要求也不同。
         */
        saveLast();
        saveDay(day);
        return true;
    }
    /**
     * 记一次一次性直调（088-1，无会话投影、不走 `last` 差值）。
     *
     * 直调流拿到的 usage 本身就是「本次调用的量」，所以整份计入：
     * `total` + `sources[src].total` + `sources[src].models[model][tier]` + `sourceExts[extId]`；
     * 不写 `chats` / `personas` / 顶层 `models`（无会话投影，也不参与会话榜）。
     * 缺省/空 `source` → `other`（新接口无历史包袱），显式非法同样归 `other`。
     */
    function recordOnce({ source, extId = '', model = '', at = Date.now(), usage } = {}) {
        if (!usage || typeof usage !== 'object')
            return false;
        const num = (x) => (Number.isFinite(Number(x)) && Number(x) >= 0 ? Number(x) : 0);
        const cur = {
            uncached: num(usage.uncached),
            cacheRead: num(usage.cacheRead),
            cacheWrite: num(usage.cacheWrite),
            output: num(usage.output),
        };
        if (!cur.uncached && !cur.cacheRead && !cur.cacheWrite && !cur.output)
            return false;
        const src = normalizeSource(source, 'other');
        const eid = normalizeExtId(extId);
        const m = load();
        const day = dayOf(at);
        const bucket = (m.days[day] = m.days[day] || ensureDay(m, day) || { total: EMPTY(), chats: {} });
        addInto(bucket.total, cur);
        const tier = typeof tierOf === 'function' && tierOf(at) === 'peak' ? 'peak' : 'idle';
        writeSourceInto(bucket, src, cur, String(model || ''), tier, eid);
        prune(m, at);
        saveDay(day);
        return true;
    }
    /**
     * 汇总。
     * @param {{days?:number, now?:number, pricing?:object|null}} [o]
     *   `pricing`（3.1）：config.usage.pricing 覆盖表，透传给金额折算。
     */
    function summary({ days = 7, now = Date.now(), pricing = null } = {}) {
        const m = load();
        /**
         * 按**日历天**往回数，不是"最近 N 个有数据的天"。
         *
         * 后者在中间断更时会误导：面板写着「近 7 天」，实际横跨了半个月。
         * 没有数据的天补零，图表和时间轴才对得上。
         */
        const want = Math.max(1, Math.min(Number(days) || 7, 400));
        const keys = [];
        for (let i = want - 1; i >= 0; i--)
            keys.push(dayOf(now - i * 86400000));
        const out = {
            days: keys.map((d) => {
                /** 只读被问到的那几天：`ensureDay()` 会缓存，重复调用不重复读盘 */
                const b = m.days[d] || ensureDay(m, d);
                if (!b)
                    return { day: d, ...EMPTY(), cost: costOfModels(null, pricing), sources: {} };
                /**
                 * 升级前的旧数据没有分模型分档：按空模型名进「未定价」桶，
                 * token 数如实报，不猜价 —— 宁可少一个数字，不给假的。
                 */
                const models = b.models || { '': { idle: b.total } };
                return { day: d, ...b.total, cost: costOfModels(models, pricing), sources: daySourcesOf(b) };
            }),
            /** 区间内按会话合计（谁最费） */
            chats: {},
            total: { ...EMPTY() },
        };
        /** 088-1：按来源聚合的累加器（含模型金额；`unknown` 只收残差） */
        const srcAcc = Object.create(null);
        const touchSrc = (src) => (srcAcc[src] || (srcAcc[src] = {
            uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, turns: 0,
            yuan: 0, priced: false, unpricedTokens: 0,
        }));
        for (const d of keys) {
            const b = m.days[d] || ensureDay(m, d);
            if (!b)
                continue; // 那天没有任何数据（日历补齐的空白天）
            for (const [cid, v] of Object.entries(b.chats || {})) {
                const t = (out.chats[cid] = out.chats[cid] || EMPTY());
                for (const k of ['uncached', 'cacheRead', 'cacheWrite', 'output', 'turns'])
                    t[k] += v[k] || 0;
            }
            for (const k of ['uncached', 'cacheRead', 'cacheWrite', 'output', 'turns'])
                out.total[k] += b.total[k] || 0;
            /** 逐日累计来源桶；同时算当天残差 = total − Σ sources，非零落 unknown（不双计） */
            const srcSum = { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, turns: 0 };
            const srcs = b.sources && typeof b.sources === 'object' && !Array.isArray(b.sources) ? b.sources : {};
            for (const [src, sv] of Object.entries(srcs)) {
                if (!SOURCE_SET.has(src) || !sv || typeof sv !== 'object' || Array.isArray(sv))
                    continue;
                const t = sv.total && typeof sv.total === 'object' && !Array.isArray(sv.total) ? sv.total : {};
                const a = touchSrc(src);
                for (const k of BUCKET_FIELDS) {
                    const v = Number(t[k]);
                    const val = Number.isFinite(v) && v > 0 ? v : 0;
                    a[k] += val;
                    srcSum[k] += val;
                }
                const c = costOfModels(sv.models, pricing);
                a.yuan += c.yuan;
                a.priced = a.priced || c.priced;
                a.unpricedTokens += c.unpricedTokens;
            }
            for (const k of BUCKET_FIELDS) {
                const tv = Number(b.total?.[k]);
                const tvn = Number.isFinite(tv) && tv > 0 ? tv : 0;
                const resid = tvn - srcSum[k];
                if (resid > 0)
                    touchSrc('unknown')[k] += resid;
            }
        }
        const bySource = {};
        for (const [src, a] of Object.entries(srcAcc)) {
            if (BUCKET_FIELDS.every((k) => !a[k]))
                continue;
            const billedSrc = a.uncached + a.cacheRead + a.cacheWrite;
            bySource[src] = {
                uncached: a.uncached,
                cacheRead: a.cacheRead,
                cacheWrite: a.cacheWrite,
                output: a.output,
                turns: a.turns,
                cacheHit: billedSrc ? Number(((a.cacheRead / billedSrc) * 100).toFixed(1)) : null,
                cost: { yuan: Number(a.yuan.toFixed(2)), priced: a.priced, unpricedTokens: a.unpricedTokens },
            };
        }
        out.bySource = bySource;
        /** 命中率：和 compact.readUsage 同一口径（三个计费桶之和做分母） */
        const billed = out.total.uncached + out.total.cacheRead + out.total.cacheWrite;
        out.total.cacheHit = billed ? Number(((out.total.cacheRead / billed) * 100).toFixed(1)) : null;
        /**
         * 3.1：区间金额。汇总用各天的分桶（按峰/谷分别折价），
         * 而不是拿区间总量乘单一档位 —— 那会抹掉峰谷差，等于白做两档。
         */
        out.cost = (() => {
            const acc = { yuan: 0, priced: false, unpricedTokens: 0, byModel: {} };
            for (const d of out.days) {
                const c = d.cost;
                if (!c)
                    continue;
                acc.yuan += c.yuan;
                acc.priced = acc.priced || c.priced;
                acc.unpricedTokens += c.unpricedTokens;
                for (const [mk, mv] of Object.entries(c.byModel || {})) {
                    const bm = (acc.byModel[mk] = acc.byModel[mk] || { yuan: 0, tokens: 0 });
                    bm.yuan += mv.yuan;
                    bm.tokens += mv.tokens;
                }
            }
            acc.yuan = Number(acc.yuan.toFixed(2));
            for (const bm of Object.values(acc.byModel))
                bm.yuan = Number(bm.yuan.toFixed(2));
            return acc;
        })();
        return out;
    }
    return {
        record,
        recordOnce,
        summary,
        dayOf,
        /**
         * 测试用：把「进程内已读」全部丢掉，下一次调用重新按盘上的样子加载
         * ——日索引一起清，否则 `_reset()` 之后会以为自己读过了、其实没读。
         */
        _reset: () => {
            cache = null;
            dayIndex = new Set();
            badDays = new Set();
            last.clear();
        },
    };
}
