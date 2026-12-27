/**
 * 自驱引擎（实验，默认关）
 * ======================
 *
 * 一句话：给她**一间自己的屋子**（独立会话）、**一本别人代记的账**
 * （`autotelic-ledger.js` 的哈希链）、**一条自己想做的事**（立项），
 * 以及**一道动手前的闸**（频率 / 时段 / 是否允许动手 / 连续失败自动卡住）。
 *
 * ## 为什么默认全关
 *
 * 这是本项目里唯一「没人叫她、她自己决定要做事」的模块。和「授权分级」铁律
 * 的冲突点很具体：无人值守时的工具调用，出了事没有人在场喊停。所以：
 *
 *   · `enabled` 默认 false —— 不开就一行代码都不跑；
 *   · `allowAct` 默认 false —— 开了也只是「想」，不调工具；
 *   · `maxPerDay` 默认 2、连续失败 `failLimit` 次自动卡住 `stuckHours` 小时；
 *   · **绝不往主人私聊推**：所有产物只落账本与面板，发消息仍走主动搭话那条
 *     有人工开关的路（C3）。
 *
 * ## 和 aurabot 那份方案（AUTOTELIC-PLAN v3）的关系
 *
 * 借的是**形态**：机械账本、独立会话、立项 → 推进 → 复盘、失败两次卡住。
 * 不照搬的是实现：那份方案跑在 Cordis 上（`hub.js` / `cordis.patch.yml` /
 * `presetId`），我们是 DSH 插件，会话走 `ctx.agents.create()`，
 * 工具收放走能力页那套。所以这里只有我们自己用得上的那部分。
 *
 * 另有两条**刻意不做**：
 *   · 不做「她自己改频率」的自动调参（`tune` 这个 kind 留着给以后，
 *     现在只有账本能记，没有代码会自己调）；
 *   · 不做「自己写代码 / 跑 Python」。那两件要单独设计沙箱，不该顺手带进来。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { writeJsonAtomic } from './atomic.js';
import { normalizeObserveChatId } from './autotelic-observe.js';
import { tryRevisit } from './autotelic-revisit.js';
import { parseConstraintRules, check as constraintCheck } from './autotelic-constraint.js';
import { appendLedger, readLedger, verifyChain, dayStats, localDayOf, ledgerPath, } from './autotelic-ledger.js';
import { readDreamSeeds } from './dream.js';
export const STATE_FILE = 'autotelic-state.json';
/** 216：按房间切窗的硬上限与等待名单口径 */
export const WINDOW_MAX_ROWS = 40;
export const SEEN_MAX = 64;
export const WAITING_MAX = 256;
export const WAITING_FILE = 'waiting-observations.json';
/** 216 游标归一：新格式 { seen: string[] }；兼容旧字符串（单个 signature）与裸数组 */
export function normalizeCursor(raw) {
    let list = [];
    if (typeof raw === 'string')
        list = [raw];
    else if (Array.isArray(raw))
        list = raw;
    else if (raw && typeof raw === 'object') {
        if (Array.isArray(raw.seen))
            list = raw.seen;
        else if (typeof raw.seen === 'string')
            list = [raw.seen];
    }
    const seen = [];
    for (const item of list) {
        const s = String(item ?? '').trim();
        if (!s)
            continue;
        const at = seen.indexOf(s);
        if (at >= 0)
            seen.splice(at, 1);
        seen.push(s);
    }
    return { seen: seen.slice(-SEEN_MAX) };
}
/** 216 窗口内容签名（行 id/时间/正文；含来源与 tag，窗口内任一条变化即变） */
export function windowSignatureOf(rows = []) {
    const body = rows.map((r) => `${String(r?.id ?? '')}\t${Number(r?.at) || 0}\t${String(r?.source ?? '')}\t${String(r?.tag ?? '')}\t${String(r?.text ?? '')}`).join('\n');
    return createHash('sha256').update(body).digest('hex').slice(0, 32);
}
/**
 * 216 按房间切窗（纯函数）：
 *   · source==='chat' 的行必须带 chatId 才进房间窗口；无 chatId 的旧 chat 行不得进入任何窗口；
 *   · 本地来源（source !== 'chat'）单独合成一个本地窗口（chatId 空串）；
 *   · 每窗取最近 maxRows 条（按 at 升序）；少于 2 条或不足 2 个不同时间戳 → 该窗本轮不存在；
 *   · 候选窗口按最新一条时间倒序（同一时间按房间键稳定）。
 * @returns {Array<{kind:'room'|'local', chatId:string, rows:object[], signature:string, latestAt:number}>}
 */
export function buildObservationWindows(rows = [], { maxRows = WINDOW_MAX_ROWS } = {}) {
    const groups = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
        if (!row)
            continue;
        const source = String(row.source ?? '');
        const chatId = normalizeObserveChatId(row.chatId);
        if (source === 'chat') {
            if (!chatId)
                continue; // 旧 chat 行（无 chatId）不进任何房间窗口/本地窗口
            const key = `room:${chatId}`;
            if (!groups.has(key))
                groups.set(key, { kind: 'room', chatId, rows: [] });
            groups.get(key).rows.push(row);
        }
        else {
            const key = 'local';
            if (!groups.has(key))
                groups.set(key, { kind: 'local', chatId: '', rows: [] });
            groups.get(key).rows.push(row);
        }
    }
    const out = [];
    for (const g of groups.values()) {
        const sorted = [...g.rows].sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
        const tail = sorted.slice(-Math.max(1, Number(maxRows) || WINDOW_MAX_ROWS));
        if (tail.length < 2)
            continue;
        const times = new Set(tail.map((r) => Number(r.at) || 0));
        if (times.size < 2)
            continue;
        out.push({
            kind: g.kind, chatId: g.chatId, rows: tail,
            signature: windowSignatureOf(tail),
            latestAt: Number(tail[tail.length - 1].at) || 0,
        });
    }
    out.sort((a, b) => (b.latestAt - a.latestAt) || a.chatId.localeCompare(b.chatId));
    return out;
}
/** 216 证据不可变快照（选中行 id/时间/文本摘要 + 窗口 signature） */
export function makeEvidenceSnapshot(window) {
    const items = (Array.isArray(window?.rows) ? window.rows : []).map((r) => Object.freeze({
        id: String(r?.id ?? ''),
        at: Number(r?.at) || 0,
        source: String(r?.source ?? ''),
        text: String(r?.text ?? '').slice(0, 120),
    }));
    return Object.freeze({
        signature: String(window?.signature ?? ''),
        kind: window?.kind === 'room' ? 'room' : 'local',
        chatId: window?.kind === 'room' ? String(window?.chatId ?? '') : '',
        items: Object.freeze(items),
    });
}
/** 216 等待名单（blocked 签名）：读盘容忍损坏/旧形状，最多 WAITING_MAX 条（裁最旧） */
export function readWaitingObservations(file) {
    try {
        if (!file || !existsSync(file))
            return [];
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        const arr = Array.isArray(raw) ? raw : (Array.isArray(raw?.blocked) ? raw.blocked : []);
        const out = [];
        for (const item of arr) {
            if (typeof item === 'string') {
                const signature = item.trim();
                if (signature)
                    out.push({ signature, at: 0, chatId: '', why: '' });
                continue;
            }
            if (!item || typeof item !== 'object')
                continue;
            const signature = String(item.signature ?? item.sig ?? '').trim();
            if (!signature)
                continue;
            out.push({
                signature,
                at: Number(item.at) || 0,
                chatId: normalizeObserveChatId(item.chatId),
                why: String(item.why ?? '').slice(0, 200),
            });
        }
        const dedup = [];
        const seen = new Set();
        for (const item of out.reverse()) {
            if (seen.has(item.signature))
                continue;
            seen.add(item.signature);
            dedup.push(item);
        }
        return dedup.reverse().slice(-WAITING_MAX);
    }
    catch {
        return [];
    }
}
/** 216 写入等待名单：同签名不重复加（返回 added:false），上限 256 裁旧，坏文件容忍重写 */
export function recordWaitingObservation(file, { signature, chatId = '', why = '', at = Date.now() } = {}) {
    const sig = String(signature ?? '').trim();
    if (!sig)
        return { ok: false, added: false, reason: 'empty-signature' };
    try {
        const list = readWaitingObservations(file);
        if (list.some((x) => x.signature === sig))
            return { ok: true, added: false, signature: sig, total: list.length };
        list.push({ signature: sig, at: Number(at) || Date.now(), chatId: normalizeObserveChatId(chatId), why: String(why ?? '').slice(0, 200) });
        const kept = list.slice(-WAITING_MAX);
        if (file) {
            const dir = join(file, '..');
            try {
                mkdirSync(dir, { recursive: true });
            }
            catch { /* 目录已存在 */ }
            writeJsonAtomic(file, { version: 1, blocked: kept }, { newline: true });
        }
        return { ok: true, added: true, signature: sig, total: kept.length };
    }
    catch (e) {
        return { ok: false, added: false, reason: String(e?.message || e) };
    }
}
/**
 * 配置默认值。**每一项的默认都是「不动」**：
 * 关着、不动手、一天最多两次、失败两次停半天、安静时段 0–0（= 不设）。
 */
export const AUTOTELIC_DEFAULTS = {
    enabled: false,
    /** 允许调工具。false = 只能想（prompt 里也明确禁止动手） */
    allowAct: false,
    /** 到期跟进作独立主动候选（阶段 5），默认开；与 memory.followUp 的 prompt 注入开关互不联动 */
    followUpCandidate: true,
    /** 一天最多推进几次（立项不算次数，推进才算） */
    maxPerDay: 2,
    /** 连续失败几次自动卡住 */
    failLimit: 2,
    /** 卡住多久（小时） */
    stuckHours: 12,
    /** 心跳间隔（分钟）。0 = 不自动跑，只能手动 */
    heartbeatMin: 0,
    /** 安静时段：起止相同 = 不设 */
    quietStartHour: 0,
    quietEndHour: 0,
    /** 每次推进最多让它输出多少字（防止一口气写几千字烧钱） */
    maxOutputChars: 1200,
    /** 种子：她可以琢磨的方向。空 = 不立项 */
    seeds: [],
    /** 阶段 1：与 config.js DEFAULTS 同形状；normalizeCfg 的 clamp 默认值从这里取 */
    constraintRules: '',
    autoConfirmOwner: false,
    confirmWindowMinutes: 720,
    responseWindowHours: 48,
    chillParkThreshold: 3,
    /** 冷度半衰期（天）：多久忘掉一次「主人没理我」 */
    chillHalfLifeDays: 14,
    maxSteps: 8,
    /** 节奏预算（对齐 aurabot）：一轮最多立项 / 同时进行的任务数 / 动作数每小时。
     *  maxTasksActive 已接进任务账本（book.js），不再是假控件。 */
    maxCandidates: 3,
    maxTasksActive: 8,
    budgetActionsPerHour: 12,
    /** 定时复盘：几点做每日一页 + 攒够几条先做（先到者为准） */
    dailyReviewHour: 23,
    minBatchForReview: 3,
    /** 生活节奏（P1）：醒着窗口 + 随机间隔 + 点火冷却 */
    awakeFrom: 8,
    awakeTo: 23,
    minIntervalMinutes: 90,
    maxIntervalMinutes: 240,
    igniteCooldownMinutes: 45,
    /** 做梦窗口（HH:MM，安静时段最深处；空串=关） */
    dreamFrom: '03:00',
    dreamTo: '05:00',
    /** 她的手（批次3）：默认全关，开了等于允许执行自写代码（详见 config.js 注释） */
    allowPython: false,
    pythonBin: '',
    scriptTimeoutMs: 120000,
    allowUserModules: false,
    /** chat 组 token 预算（对话轮前缀段复用；对方 §9.3 四组之一） */
    chatMaxInputTokens: 4096,
    chatMaxOutputTokens: 1024,
    intentMaxInputTokens: 8192,
    intentMaxOutputTokens: 1024,
    gateMaxInputTokens: 4096,
    gateMaxOutputTokens: 512,
    reviewMaxInputTokens: 4096,
    reviewMaxOutputTokens: 512,
};
/** 允许出现在 `tune` 里的键（现在没有自动调参，留给以后收口） */
export const TUNABLE = Object.freeze(['awakeFrom', 'awakeTo', 'minIntervalMinutes', 'maxIntervalMinutes', 'maxPerDay', 'igniteCooldownMinutes']);
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const clampInt = (v, min, max, dflt) => {
    const n = Number(v);
    if (!Number.isFinite(n))
        return dflt;
    return Math.min(max, Math.max(min, Math.round(n)));
};
/** HH:MM 或空串（关）；非法值回落默认，不把坏配置排到错时刻 */
const clampTime = (v, dflt) => {
    const s = String(v ?? '').trim();
    if (!s)
        return '';
    const m = /^(\d{1,2}):(\d{2})$/.exec(s);
    if (!m)
        return dflt;
    const h = Number(m[1]), min = Number(m[2]);
    if (h > 23 || min > 59)
        return dflt;
    return `${String(h).padStart(2, '0')}:${m[2]}`;
};
/** 读配置段并夹紧到合法范围。配置写坏了不该让引擎崩，也不该让它跑飞 */
export function normalizeCfg(raw = {}) {
    const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const seeds = (Array.isArray(r.seeds) ? r.seeds : [])
        .map((s) => String(s ?? '').trim().slice(0, 200))
        .filter(Boolean)
        .slice(0, 20);
    return {
        enabled: r.enabled === true,
        allowAct: r.allowAct === true,
        maxPerDay: clampInt(r.maxPerDay, 0, 24, AUTOTELIC_DEFAULTS.maxPerDay),
        failLimit: clampInt(r.failLimit, 1, 10, AUTOTELIC_DEFAULTS.failLimit),
        stuckHours: clampInt(r.stuckHours, 1, 168, AUTOTELIC_DEFAULTS.stuckHours),
        heartbeatMin: clampInt(r.heartbeatMin, 0, 720, AUTOTELIC_DEFAULTS.heartbeatMin),
        quietStartHour: clampInt(r.quietStartHour, 0, 23, 0),
        quietEndHour: clampInt(r.quietEndHour, 0, 23, 0),
        maxOutputChars: clampInt(r.maxOutputChars, 100, 4000, AUTOTELIC_DEFAULTS.maxOutputChars),
        seeds,
        /** 阶段 1：约束 / 反馈 / 预算。默认仍全关，夹紧范围防止写坏配置让引擎跑飞 */
        constraintRules: String(r.constraintRules ?? '').slice(0, 2000),
        autoConfirmOwner: r.autoConfirmOwner === true,
        confirmWindowMinutes: clampInt(r.confirmWindowMinutes, 5, 10080, AUTOTELIC_DEFAULTS.confirmWindowMinutes),
        responseWindowHours: clampInt(r.responseWindowHours, 1, 168, AUTOTELIC_DEFAULTS.responseWindowHours),
        chillParkThreshold: clampInt(r.chillParkThreshold, 1, 10, AUTOTELIC_DEFAULTS.chillParkThreshold),
        chillHalfLifeDays: clampInt(r.chillHalfLifeDays, 1, 365, AUTOTELIC_DEFAULTS.chillHalfLifeDays),
        maxSteps: clampInt(r.maxSteps, 1, 32, AUTOTELIC_DEFAULTS.maxSteps),
        maxTasksActive: clampInt(r.maxTasksActive, 1, 40, AUTOTELIC_DEFAULTS.maxTasksActive),
        maxCandidates: clampInt(r.maxCandidates, 1, 5, AUTOTELIC_DEFAULTS.maxCandidates),
        budgetActionsPerHour: clampInt(r.budgetActionsPerHour, 1, 120, AUTOTELIC_DEFAULTS.budgetActionsPerHour),
        dailyReviewHour: clampInt(r.dailyReviewHour, 0, 23, AUTOTELIC_DEFAULTS.dailyReviewHour),
        minBatchForReview: clampInt(r.minBatchForReview, 1, 20, AUTOTELIC_DEFAULTS.minBatchForReview),
        /** HH:MM 严格校验，空串=关；非法回落默认，不让坏配置把做梦排到午夜 */
        awakeFrom: clampInt(r.awakeFrom, 0, 24, AUTOTELIC_DEFAULTS.awakeFrom),
        awakeTo: clampInt(r.awakeTo, 0, 24, AUTOTELIC_DEFAULTS.awakeTo),
        minIntervalMinutes: clampInt(r.minIntervalMinutes, 5, 2880, AUTOTELIC_DEFAULTS.minIntervalMinutes),
        maxIntervalMinutes: clampInt(r.maxIntervalMinutes, 5, 2880, AUTOTELIC_DEFAULTS.maxIntervalMinutes),
        igniteCooldownMinutes: clampInt(r.igniteCooldownMinutes, 1, 720, AUTOTELIC_DEFAULTS.igniteCooldownMinutes),
        dreamFrom: clampTime(r.dreamFrom, AUTOTELIC_DEFAULTS.dreamFrom),
        dreamTo: clampTime(r.dreamTo, AUTOTELIC_DEFAULTS.dreamTo),
        allowPython: r.allowPython === true,
        pythonBin: String(r.pythonBin ?? '').trim().slice(0, 500),
        scriptTimeoutMs: clampInt(r.scriptTimeoutMs, 5000, 600000, AUTOTELIC_DEFAULTS.scriptTimeoutMs),
        allowUserModules: r.allowUserModules === true,
        chatMaxInputTokens: clampInt(r.chatMaxInputTokens, 512, 65536, AUTOTELIC_DEFAULTS.chatMaxInputTokens),
        chatMaxOutputTokens: clampInt(r.chatMaxOutputTokens, 128, 8192, AUTOTELIC_DEFAULTS.chatMaxOutputTokens),
        intentMaxInputTokens: clampInt(r.intentMaxInputTokens, 512, 65536, AUTOTELIC_DEFAULTS.intentMaxInputTokens),
        intentMaxOutputTokens: clampInt(r.intentMaxOutputTokens, 128, 8192, AUTOTELIC_DEFAULTS.intentMaxOutputTokens),
        gateMaxInputTokens: clampInt(r.gateMaxInputTokens, 512, 65536, AUTOTELIC_DEFAULTS.gateMaxInputTokens),
        gateMaxOutputTokens: clampInt(r.gateMaxOutputTokens, 128, 8192, AUTOTELIC_DEFAULTS.gateMaxOutputTokens),
        reviewMaxInputTokens: clampInt(r.reviewMaxInputTokens, 512, 65536, AUTOTELIC_DEFAULTS.reviewMaxInputTokens),
        reviewMaxOutputTokens: clampInt(r.reviewMaxOutputTokens, 128, 8192, AUTOTELIC_DEFAULTS.reviewMaxOutputTokens),
    };
}
/** 安静时段：起止相同 = 关闭；跨零点（22→7）也要对 */
export function inQuietHours(cfg, hour = new Date().getHours()) {
    const h = Number(hour);
    if (!Number.isFinite(h))
        return false;
    const a = Number(cfg?.quietStartHour) || 0;
    const b = Number(cfg?.quietEndHour) || 0;
    if (a === b)
        return false;
    return a < b ? h >= a && h < b : h >= a || h < b;
}
/**
 * 每日一页的调度判定：该不该在这一刻生成。
 *
 * 判定本身原来写在宿主 `checkDailyReview`（`apply()` 闭包）里，测试够不到，
 * 于是「`.then` 挂在同步函数上」这个缺陷一直没人发现。抽成纯函数后可以单测：
 * 只吃 `enabled / rows / now / hour / batch`，不读配置、不写盘、**不调 `review()`**
 * （`review()` 有副作用，内部会 `appendLedger(kind:'review')`）。
 *
 * 口径：
 *   · 日期一律走 `localDayOf`（010 已统一），别再用 `toLocaleDateString('sv-SE')` 写第二套；
 *   · `rows` 是 `recent()` 的结果，**最新在前**，所以「上次复盘之后攒了几条」用
 *     `findIndex` 从头部数，语义依赖这个顺序（别改成 `findLast`）；
 *   · `batch = 0` 表示不按条数触发，只能等 `hour` 到点；
 *   · `hasPage` 由调用方查文件得到（`journal.exists('daily', day)`），本函数不碰磁盘。
 *
 * @returns {{run:boolean, why:string, day:string, pending:number}}
 *   `why` 取值：`disabled` / `already` / `not-due` / `hour` / `batch`
 */
export function planDailyReview({ enabled = false, rows = [], now = Date.now(), hour = 23, batch = 3, hasPage = false } = {}) {
    const day = localDayOf(now);
    if (enabled !== true)
        return { run: false, why: 'disabled', day, pending: 0 };
    /**
     * `already` = 「**这一天已经有一页**」，判据是**文件存在**（`hasPage`），
     * 不是「账本里有 `review` 行」。两者不是一回事：手动复盘路由
     * （`/autotelic/review`）会直接调 `review()`，它内部 `appendLedger(kind:'review')`
     * 写一条账本行，**却不写刊物**。拿账本行当判据，就会让「主人白天手动点过一次复盘」
     * 把当天的每日一页**永久跳过**（且跳过是静默的，连日志都不打）——越勤快越拿不到页面。
     *
     * 老账本行仍然参与下面 `pending` 的计算（那是「自上次复盘以来攒了几条」的口径），
     * 只是不再用来判 `already`。`hasPage` 缺省按 `false`：宁可多跑一次，不可永远判「已有」。
     * 别把它「优化」回 `rows.some(kind === 'review')`。
     */
    if (hasPage === true)
        return { run: false, why: 'already', day, pending: 0 };
    const list = Array.isArray(rows) ? rows : [];
    const sinceLast = list.findIndex((r) => String(r?.kind) === 'review');
    const pending = sinceLast <= 0 ? list.length : list.slice(0, sinceLast).length;
    const atHour = new Date(now).getHours() === Number(hour);
    if (!atHour && !(Number(batch) > 0 && pending >= Number(batch)))
        return { run: false, why: 'not-due', day, pending };
    return { run: true, why: atHour ? 'hour' : 'batch', day, pending };
}
/**
 * 能力状态条（阶段 0）：把「为什么现在跑不了 / 能跑到哪一步」翻成人话。
 *
 * 口径必须是真的，不能写成「授权门放行」——核对过宿主接线：
 *   · `allowAct` 只改 prompt 措辞（`buildStepPrompt`），不是工具闸门；
 *     `run()` 收到它也没转交给任何围栏，真正的工具门禁是宿主全局
 *     `tools.guard`（危险命令无 QQ 确认窗口时直接拒绝），那层不在本模块里。
 *   · 所以这里只说「prompt 允不允许用工具」，外加一句全局守卫仍生效的提醒。
 *   · 能否立项 / 推进看 `canRun`（总闸、卡住、时段、额度、种子）。
 *
 * @returns {{ok:boolean, headline:string, tool:string, note:string, lines:string[]}}
 */
export function describeCapability({ enabled = false, allowAct = false, canRun = {} } = {}) {
    const g = canRun && typeof canRun === 'object' ? canRun : {};
    const ready = Boolean(enabled && g.ok !== false);
    const headline = !enabled
        ? '总开关关着：这一轮不会跑'
        : g.ok === false
            ? String(g.reason || '现在不满足启动条件')
            : '可以立项 / 推进';
    const tool = allowAct
        ? 'prompt 允许用工具，但危险命令仍由宿主全局守卫拦截'
        : 'prompt 禁止用工具（只能想）';
    const note = '「允许动手」只是措辞开关，不是授权闸门；无人轮次不会往主人私聊推。';
    return {
        ok: ready,
        headline,
        tool,
        note,
        lines: [headline, tool, note],
    };
}
/**
 * 好奇分：**决定先琢磨哪一件**。
 *
 * 只看三个可解释的因子，不搞玄学权重：
 *   · 多久没碰过（越久越想）—— `ageDays`
 *   · 被搁置过几次（提过又放下说明它在心里挂着）—— `deferred`
 *   · 有没有做过（做过的降权，避免反复嚼同一件事）—— `doneCount`
 *
 * 结果夹在 0–1。分数只用来**排序**，不写进任何结论性描述——
 * 一个 0.73 分的项目不比 0.68 分的「更值得做」，只是先看它。
 */
export function scoreCuriosity({ ageDays = 0, deferred = 0, doneCount = 0 } = {}) {
    const age = Math.max(0, Number(ageDays) || 0);
    const def = Math.max(0, Number(deferred) || 0);
    const done = Math.max(0, Number(doneCount) || 0);
    /** 新鲜度：7 天内快速上升，之后饱和（1 - e^(-d/7)） */
    const fresh = 1 - Math.exp(-age / 7);
    const stuck = Math.min(1, def / 3);
    const fatigue = Math.min(0.6, done * 0.2);
    const raw = 0.55 * fresh + 0.45 * stuck - fatigue;
    return Math.round(Math.min(1, Math.max(0, raw)) * 100) / 100;
}
/**
 * 从种子里挑一个立项。
 *
 * @param {Array<{text:string, at?:number, deferred?:number, doneCount?:number}>} seeds
 * @param {{history?:Array, now?:number}} opts `history` 是账本里已有记录，用来看做过几次
 * @returns {{ok:boolean, project?:object, rejected:Array<{text:string, reason:string}>}}
 */
export function pickProject(seeds = [], { history = [], now = Date.now() } = {}) {
    const list = (Array.isArray(seeds) ? seeds : []).filter((s) => s && String(s.text ?? s).trim());
    if (!list.length) {
        return { ok: false, rejected: [], reason: '没有种子。先在面板上写几个想让她琢磨的方向' };
    }
    const rejected = [];
    const scored = [];
    for (const s of list) {
        const text = String(s.text ?? s).trim();
        const rows = (Array.isArray(history) ? history : []).filter((r) => String(r?.payload?.project ?? '') === text);
        const steps = rows.filter((r) => r.kind === 'step').length;
        /** 最近一次被碰的时间：种子自己的时间与账本里同名项目的记录取最大 */
        const times = [Number(s.at) || 0, ...rows.map((r) => Number(r.at) || 0)].filter(Boolean);
        const at = times.length ? Math.max(...times) : 0;
        const ageDays = at ? Math.max(0, (now - at) / DAY_MS) : 0;
        const score = scoreCuriosity({ ageDays, deferred: Number(s.deferred) || 0, doneCount: steps });
        /** 做满 3 次的先放着：不是不能做，是这一轮轮不到它 */
        if (steps >= 3) {
            rejected.push({ text, reason: `已经推进过 ${steps} 次，先放着` });
            continue;
        }
        scored.push({ text, score, steps });
    }
    if (!scored.length)
        return { ok: false, rejected, reason: '所有种子都推进过至少 3 次了，换点新的' };
    scored.sort((a, b) => b.score - a.score);
    const top = scored[0];
    return {
        ok: true,
        project: { id: `p-${randomUUID().slice(0, 8)}`, text: top.text, score: top.score, steps: top.steps },
        rejected,
    };
}
/** 立项后的推进 prompt。**明确禁止动手**（除非 allowAct） */
export function buildStepPrompt({ project, allowAct = false, lastNote = '', constraints = [] } = {}) {
    const lines = [
        '这是你自己的时间。没人跟你说话，你也不需要回谁。',
        `你在琢磨这件事：${String(project ?? '').trim()}`,
    ];
    if (lastNote)
        lines.push(`上一轮你想到了：${String(lastNote).slice(0, 400)}`);
    /**
     * 主人约束真正注入 prompt（阶段 3 B2）：此前 constraintLines 只被 status 展示，
     * 写了约束不拦任何东西。这里是**软约束**（模型应遵循），代码硬否决在阶段 4
     * 的三段决策里做——面板文案已如实标注，不再谎称「硬否决已生效」。
     */
    if (Array.isArray(constraints) && constraints.length) {
        lines.push('主人定下的硬规矩（违反即为错，宁可不做也别碰）：');
        for (const c of constraints.slice(0, 50))
            lines.push(`- ${String(c).slice(0, 200)}`);
    }
    lines.push('');
    if (allowAct) {
        lines.push('可以动手：需要查资料就用工具查，但**不要发任何 QQ 消息**，不要改主人的任何配置或记忆。');
    }
    else {
        lines.push('这一轮**只能想，不能动手**：不要调用任何工具，也不要假装自己查到了什么。');
    }
    lines.push('用三五句话说清：现在想到哪了、下一步打算做什么。不要客套，不要总结自己是谁。');
    return lines.join('\n');
}
/**
 * 会话隔离（阶段 1）：每个项目一个独立会话，不再全挤在 `autotelic-main`。
 *
 * 为什么必须拆：同一个 sessionId 下，上一个项目的心得会污染下一个项目，
 * 「她在想什么」变成一锅粥；账本记了不同的 project，会话却还是同一条，对不上账。
 * 用项目 id 派生，稳定可复现（同一个项目重启后仍回到自己的会话）。
 * 老项目没有 id 时回落到固定会话，保证旧 state 不会突然断片。
 */
export function sessionIdFor(projectId = '') {
    const id = String(projectId || '').trim().slice(0, 80);
    return id ? `autotelic-${id}` : 'autotelic-main';
}
/**
 * 约束前置（阶段 1）：把主人写的强制规则拆成逐行，交调用方在候选生成前
 * 做硬否决。这里只做**文本归一化**，不在 prompt 里让模型自己判断——
 * 模型自判等于没约束。真正的否决点在阶段 4 的三段决策，本阶段先把数据与
 * 入口备好，并让 gate 在约束存在时把它连同 canRun 一起报给面板。
 */
export function constraintLines(rules = '') {
    return String(rules ?? '')
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean)
        .slice(0, 50);
}
function recordStepSuccess({ state, c, now, saveState, file, noteDecision, manual, sid }, text) {
    const out = String(text ?? '').slice(0, c.maxOutputChars).trim();
    state.failures = 0;
    state.lastNote = out.slice(0, 400);
    state.lastTickAt = now();
    saveState();
    appendLedger(file(), {
        kind: 'step',
        payload: {
            project: state.project.text,
            chars: out.length,
            allowAct: c.allowAct,
            by: manual ? 'manual' : 'tick',
        },
        note: out,
        at: now(),
        sessionId: sid,
        tag: '推进',
        verdict: 'pass',
        source: manual ? 'panel' : 'tick',
    });
    void noteDecision('review', {
        project: state.project.text, chars: out.length, verdict: 'pass',
        round: Number(state.project.steps) || 0,
    });
    return { ok: true, text: out, project: state.project };
}
function recordStepFailure({ state, c, now, saveState, file, manual, sid }, e) {
    state.failures += 1;
    const limit = c.failLimit;
    const stuck = state.failures >= limit;
    if (stuck)
        state.stuckUntil = now() + c.stuckHours * HOUR_MS;
    saveState();
    appendLedger(file(), {
        kind: stuck ? 'stuck' : 'step',
        payload: { project: state.project.text, failed: true, failures: state.failures, by: manual ? 'manual' : 'tick' },
        note: String(e?.message || e).slice(0, 500),
        at: now(),
        sessionId: sid,
        tag: '推进',
        verdict: stuck ? 'park' : 'reject',
        source: manual ? 'panel' : 'tick',
    });
    return {
        ok: false,
        reason: stuck
            ? `连续失败 ${state.failures} 次，卡住 ${c.stuckHours} 小时：${e?.message || e}`
            : `这一轮失败了（第 ${state.failures} 次）：${e?.message || e}`,
    };
}
function onWaitingList(path, signature) {
    return readWaitingObservations(path).some(r => r.signature === signature);
}
function selectDecisionWindow(rows, { waitingPath, state, manual }) {
    const windows = buildObservationWindows(rows, { maxRows: WINDOW_MAX_ROWS });
    if (!windows.length) {
        return {
            ok: false, outcome: 'skipped-no-observation',
            why: '没有可用的观察窗口（同一房间或本地来源需 ≥2 条且至少 2 个不同时间戳）',
            windows: 0,
        };
    }
    const waitingSet = new Set(readWaitingObservations(waitingPath()).map((x) => x.signature));
    const notBlocked = windows.filter((w) => !waitingSet.has(w.signature));
    if (!notBlocked.length) {
        return {
            ok: false, outcome: 'skipped-blocked', blocked: true,
            why: '可用窗口签名都在等待名单中（窗口未出现新观察，不重复尝试）',
            windows: windows.length,
        };
    }
    state.cursor = normalizeCursor(state.cursor);
    const seenSet = new Set(state.cursor.seen);
    const pool = manual ? notBlocked : notBlocked.filter((w) => !seenSet.has(w.signature));
    if (!pool.length) {
        return {
            ok: false, outcome: 'skipped-seen',
            why: '所有可用观察窗口都已规划过（定时决策不重复；窗口出现新观察后再试）',
            windows: windows.length,
        };
    }
    return { ok: true, window: pool[0] };
}
/** 行动单逐张落账，单张写失败不影响其余行动单。 */
function recordPlannedTickets(tickets, { round, file, now, log }) {
    for (const t of tickets) {
        try {
            appendLedger(file(), {
                kind: 'ticket',
                payload: {
                    id: t.id, intent: t.intent, tag: t.tag, round, status: 'pending',
                    chatId: t.chatId, windowKind: t.windowKind, windowSignature: t.windowSignature,
                },
                note: String(t.intent || '').slice(0, 200),
                at: now(),
            });
        }
        catch (e) {
            log(`行动单落账失败（不影响本轮）：${e?.message || e}`);
        }
    }
}
function validSnapshotShape(rawSnap) {
    if (!rawSnap || typeof rawSnap !== 'object' || Array.isArray(rawSnap))
        return false;
    if (typeof rawSnap.signature !== 'string' || !rawSnap.signature.trim())
        return false;
    return Array.isArray(rawSnap.items);
}
function freezeTicketSnapshot(rawSnap, kind, chatId) {
    const items = rawSnap.items
        .filter((i) => i && typeof i === 'object' && String(i.id ?? '').trim())
        .map((i) => Object.freeze({
        id: String(i.id),
        at: Number(i.at) || 0,
        source: String(i.source ?? ''),
        text: String(i.text ?? '').slice(0, 120),
    }));
    return Object.freeze({
        signature: rawSnap.signature,
        kind, chatId,
        items: Object.freeze(items),
    });
}
function rejectTicket(why) {
    return { ok: false, status: 'rejected', why };
}
function validateTicketSnapshot(ticket, rawSnap, rawEvidence) {
    if (!validSnapshotShape(rawSnap)) {
        return rejectTicket('行动单缺少不可变证据快照，拒绝执行（216）');
    }
    const kind = rawSnap.kind === 'room' ? 'room' : 'local';
    const chatId = kind === 'room' ? normalizeObserveChatId(rawSnap.chatId) : '';
    if (kind === 'room' && !chatId) {
        return rejectTicket('房间窗口证据快照缺少 chatId，拒绝执行（216）');
    }
    if (ticket?.windowSignature && String(ticket.windowSignature) !== rawSnap.signature) {
        return rejectTicket('行动单窗口签名与证据快照不一致，拒绝执行（216）');
    }
    if (ticket?.chatId && normalizeObserveChatId(ticket.chatId) !== chatId) {
        return rejectTicket('行动单房间与证据快照房间不一致，拒绝执行（216）');
    }
    const safeSnap = freezeTicketSnapshot(rawSnap, kind, chatId);
    const ids = new Set(safeSnap.items.map((i) => i.id));
    if (rawEvidence && !rawEvidence.every((id) => ids.has(id))) {
        return rejectTicket('证据 id 不在当前证据快照内（伪造/窗口外证据），拒绝执行（216）');
    }
    return { ok: true, safeSnap };
}
function verifyTicketWindow(safeSnap, { observe, observeRows, roomAllowedNow }) {
    if (!observe || typeof observe.list !== 'function') {
        return { ok: false, why: '观察层未接线，无法复核证据窗口（保守 blocked）' };
    }
    const rows = observeRows(500);
    const windows = buildObservationWindows(rows, { maxRows: WINDOW_MAX_ROWS });
    const cur = windows.find(w => w.kind === safeSnap.kind && w.chatId === safeSnap.chatId);
    if (!cur) {
        return { ok: false, why: '证据窗口已不存在（观察不足或被过滤），blocked 不执行' };
    }
    if (cur.signature !== safeSnap.signature) {
        return { ok: false, why: '证据窗口签名已变化（出现新观察或窗口内容变动），blocked 不执行旧证据' };
    }
    if (safeSnap.kind !== 'room')
        return { ok: true };
    const allow = roomAllowedNow(safeSnap.chatId);
    if (!allow.allowed) {
        return { ok: false, why: `房间 ${safeSnap.chatId} 不再允许（${allow.reason || '已关闭'}），blocked 不执行` };
    }
    return { ok: true };
}
function ticketBudgetDenial(c, recent) {
    /**
     * 动作数/小时（budgetActionsPerHour）：执行器之外的一道 mechanistic 闸，
     * 数账本近 1 小时的 ticket/step 行——面板手动触发也走这里，堵住绕过。
     * 只数已落账的动作，pending 的确认队列不算（还没真动手）。
     */
    const cap = Number(c.budgetActionsPerHour) || 12;
    const since = Date.now() - 3_600_000;
    const used = recent(500).rows.filter((r) => ['ticket', 'step'].includes(String(r?.kind)) && Number(r?.at || 0) > since).length;
    if (used >= cap) {
        return rejectTicket(`动作预算到顶（${used}/${cap}/小时），这一小时不再动手`);
    }
    return null;
}
function prepareTicket(ticket, cfg, recent) {
    /**
     * 216 证据快照硬校验：带快照/房间/证据的行动单一律只认不可变快照；
     * 伪造窗口外 id、窗口签名不一致、缺快照 → 直接拒绝（不执行任何一步）。
     *
     * 批24 · 239（231 B-08 边界固化）+ 批25 · 2C（收口）：以下五类触发字段
     * （evidenceSnapshot / chatId / windowSignature / windowKind / 非空 evidence）
     * 全缺/全空的「旧式 steps-only 工单」走 legacy 兼容路径：不校验证据快照、
     * 不注入 `verify`，**不受 216 房间/窗口签名/等待名单守卫保护**；仅受总开关
     * `masterOff()`、面板路由权限与执行器三级分级/硬禁区/确认队列保护。
     * 批25 起无快照旧式单**必须显式 `legacy: true`（严格布尔）**才放行，否则按缺快照
     * 同形状拒绝（`ok:false, status:'rejected'`）；`legacy:true` 仅代表这条无 216 守卫的
     * 兼容路径，needsSnapshot 为真时仍按 216 守卫校验（证据快照/窗口签名/房间），不能绕过。
     */
    const rawSnap = ticket?.evidenceSnapshot;
    const rawEvidence = Array.isArray(ticket?.evidence) ? ticket.evidence.map((x) => String(x)) : null;
    const scoped = Boolean(ticket?.chatId || ticket?.windowSignature || ticket?.windowKind);
    const needsSnapshot = Boolean(rawSnap) || scoped || Boolean(rawEvidence?.length);
    let safeSnap = null;
    if (needsSnapshot) {
        const checked = validateTicketSnapshot(ticket, rawSnap, rawEvidence);
        if (checked.ok === false)
            return checked;
        safeSnap = checked.safeSnap;
    }
    else if (ticket?.legacy !== true) {
        /**
         * 批25 · 2C（主人拍板）：无快照旧式 steps-only 工单不再默认放行——必须显式
         * `legacy: true`（严格布尔 true）才走 legacy 兼容路径；否则与缺快照同形状拒绝。
         * `legacy: true` 只对「五类触发字段全缺」生效；needsSnapshot 为真时上面的 216
         * 守卫照常执行，不能绕过证据快照/窗口签名/房间校验。
         */
        return rejectTicket('旧式无快照行动单需显式 legacy:true 才允许执行（216 证据快照校验）');
    }
    const c = cfg();
    const denial = ticketBudgetDenial(c, recent);
    if (denial)
        return denial;
    /** 约束全文带进行动单，执行器把它放进每步上下文头部（§3.7 注入位置二） */
    const withRules = {
        ...ticket,
        constraintRulesText: constraintLines(c.constraintRules).map((x) => `- ${x}`).join('\n'),
    };
    if (needsSnapshot) {
        withRules.evidenceSnapshot = safeSnap;
        if (rawEvidence)
            withRules.evidence = [...new Set(rawEvidence)];
    }
    return { ok: true, withRules, safeSnap };
}
function recordBlockedTicket(safeSnap, r, alreadyWaitingSeen, { waitingPath, now, log }) {
    const rec = recordWaitingObservation(waitingPath(), {
        signature: safeSnap.signature,
        chatId: safeSnap.chatId,
        why: r?.why || 'blocked',
        at: now(),
    });
    const already = rec.added === false || alreadyWaitingSeen;
    log(`自驱 blocked：${r?.why || ''}（等待名单${rec.added ? '已记录' : '已有该签名'}）`);
    return {
        ok: false, ...r, blocked: true,
        waitingAdded: rec.added === true && !alreadyWaitingSeen,
        alreadyWaiting: already,
        signature: safeSnap.signature,
    };
}
function ticketGuard(safeSnap, ctx) {
    /**
     * 216 执行前/异步步骤返回后复核：重读观察窗口（同 scope 窗口签名）、房间允许、等待名单。
     * 任一不符 → 守卫返回 ok:false，执行器按 blocked 收场且不再往下跑；执行器只拿快照证据。
     */
    let alreadyWaitingSeen = false;
    const verify = async () => {
        if (onWaitingList(ctx.waitingPath(), safeSnap.signature)) {
            alreadyWaitingSeen = true;
            return { ok: false, alreadyWaiting: true, why: '该证据签名已在等待名单中（窗口未出现新观察），blocked 不重复执行' };
        }
        return verifyTicketWindow(safeSnap, ctx);
    };
    return {
        verify,
        blocked: result => recordBlockedTicket(safeSnap, result, alreadyWaitingSeen, ctx),
    };
}
function decisionRequest(window, scope, c, round) {
    const observations = window.rows.map((r) => ({
        id: String(r.id), at: Number(r.at) || 0, source: String(r.source || 'observe'),
        text: String(r.text || '').slice(0, 200), tag: String(r.tag || ''),
    }));
    return {
        round,
        persona: { summary: '', instinctExtra: '' },
        constraintRulesText: constraintLines(c.constraintRules).map((x) => `- ${x}`).join('\n'),
        observations,
        /** 一轮最多立项数透传给 parseIntents（它原来硬截 4，配 5 不生效） */
        maxCandidates: c.maxCandidates ?? 3,
        ticketBudget: { maxSteps: c.maxSteps ?? 4, timeoutMs: 120_000 },
        /** 216 窗口范围：房间窗口下 planner 用房间前缀（不拼全局人格/技能）并在 prompt 标注房间 */
        scope,
    };
}
/** 心跳间隔为零是手动模式，不立项、不推进也不尝试回访。 */
function heartbeatGate(ctx) {
    const { enabled, heartbeatMin } = ctx.cfg();
    if (!enabled || heartbeatMin <= 0)
        return { ok: false, reason: '没开自动心跳' };
    const t = ctx.now();
    const { lastTickAt } = ctx.state;
    if (lastTickAt && t - lastTickAt < heartbeatMin * 60_000) {
        return { ok: false, reason: '还没到下一次心跳' };
    }
    return ctx.gate(t);
}
/** 没有回访候选才继续普通推进。读取或校验失败时本轮停在这里。 */
async function runHeartbeat(ctx) {
    const gate = heartbeatGate(ctx);
    if (!gate.ok)
        return { ok: false, reason: gate.reason };
    if (!ctx.state.project)
        return ctx.think({ manual: false });
    if (!ctx.revisit)
        return ctx.step({ manual: false });
    try {
        const result = await tryRevisit({
            ...ctx, file: ctx.file(), windows: buildObservationWindows,
            quiet: () => inQuietHours(ctx.cfg(), new Date(ctx.now()).getHours()),
            waiting: sig => onWaitingList(ctx.waitingPath(), sig),
        });
        if (result)
            return result;
    }
    catch {
        ctx.log('回访读取或校验失败，取消本轮');
        return { ok: false, outcome: 'revisit_error' };
    }
    return ctx.step({ manual: false });
}
/**
 * 引擎主体。
 *
 * `run(prompt, { sessionId })` 由宿主注入：建/复用独立会话跑一轮，返回文本。
 * 不注入就没法推进（`think` 仍可用），这样单元测试不需要真会话。
 */
export function createAutotelic({ dir = '', cfgOf = () => ({}), run = null, log = () => { }, now = () => Date.now(),
/**
 * 决策审计日志（阶段 4，可选注入）：{ append(phase, round, payload) }。
 * 不注入就不写——老调用方/测试零影响；宿主注入 createDecisionLog 后，
 * 立项/推进会各落一行，模型回包作为 payload 原样进哈希链。
 */
decisionLog = null,
/**
 * 三段决策运行时（阶段 4，可选注入）：{ decideRound(opts) } = createPlanner()。
 * 不注入就没有 decide() 能力，老调用方零影响。
 */
planner = null,
/**
 * 按人遗忘（可选注入）：`hideText(text) === true` 的观察不进决策。
 * 闭包延迟取值——宿主里 `forgetFilter` 比 autotelic 建得晚。
 */
hideText = null,
/**
 * 行动单执行器（阶段 4，可选注入）：{ execute(ticket) } = createExecV5 实例。
 * 不注入就没有 execute() 能力，老调用方零影响。
 */
executor = null,
/**
 * 反馈回路（阶段 4，可选注入）：createFeedback 实例。用于熔断静默、立项权重过滤、
 * 主人纠偏入表。不注入就不启用，老调用方零影响。
 */
feedback = null,
/** 技能层（阶段 4，可选注入）：createSkillStore 实例，面板展示索引/各层条目 */
skills = null,
/**
 * 复盘回调（P0 修复）：`async (review) => artifact`。宿主注入后，
 * executor.run 终态会回调它 → reviewRound → skills.ingestReflection，
 * 「执行→复盘→沉淀」才真正闭环。不注入则执行器不回调（老行为）。
 */
reviewer = null,
/**
 * 观察层（P1 修复）：createObserve 实例。注入后 decide() 用**真实观察**
 * （她看到的/经历的）而不是账本行（她做过的）——立项依据才对。
 * 不注入退回老行为（账本行冒充观察），老调用方零影响。
 */
observe = null,
/**
 * 216 房间允许判定（宿主注入）：(chatId) => boolean | { allowed?:boolean, ok?:boolean, reason?:string }。
 * 未注入时默认放行（无法得知宿主群开关）；宿主接线后执行前重核房间是否仍允许。
 */
isChatAllowed = null,
/** 216 等待名单路径（默认 dataDir/waiting-observations.json；测试可注入） */
waitingFile = '', revisit = null, } = {}) {
    /** 决策阶段落账：写失败不阻断业务（审计是旁路，与主账本 appendLedger 的语义一致） */
    const noteDecision = async (phase, payload) => {
        if (!decisionLog || typeof decisionLog.append !== 'function')
            return;
        try {
            await decisionLog.append(phase, Number(payload.round) || 0, payload);
        }
        catch (e) {
            log(`决策审计写入失败（不影响本轮）：${e?.message || e}`);
        }
    };
    const stateFile = () => join(dir, STATE_FILE);
    const file = () => ledgerPath(dir);
    const waitingPath = () => waitingFile || join(dir, WAITING_FILE);
    let state = loadState();
    function loadState() {
        try {
            const raw = JSON.parse(readFileSync(stateFile(), 'utf8'));
            /** 216 游标：{ seen: string[] } 上限 64；旧字符串/旧裸 seen 字段兼容 */
            const cursorRaw = raw?.cursor !== undefined ? raw.cursor : raw?.seen;
            return {
                project: raw?.project && typeof raw.project === 'object' ? raw.project : null,
                failures: Number(raw?.failures) || 0,
                stuckUntil: Number(raw?.stuckUntil) || 0,
                lastTickAt: Number(raw?.lastTickAt) || 0,
                lastNote: String(raw?.lastNote ?? '').slice(0, 400),
                cursor: normalizeCursor(cursorRaw),
            };
        }
        catch {
            return { project: null, failures: 0, stuckUntil: 0, lastTickAt: 0, lastNote: '', cursor: { seen: [] } };
        }
    }
    function saveState() {
        try {
            writeJsonAtomic(stateFile(), state, { newline: true });
        }
        catch (e) {
            log(`自驱状态写盘失败：${e?.message || e}`);
        }
    }
    const cfg = () => normalizeCfg(cfgOf());
    const ledger = () => readLedger(file(), { limit: 5000 });
    /** 今天推进了几次（「今天」按本地日期，与账本/日记同口径） */
    function stepsToday(rows, t = now()) {
        const day = localDayOf(t);
        return rows.filter((r) => r.kind === 'step'
            && localDayOf(Number(r.at) || 0) === day).length;
    }
    /**
     * 现在能不能跑。
     *
     * 顺序本身就是语义：先看总开关，再看卡住，再看时段，再看额度。
     * 报错要带**具体原因**——「没反应」是最难查的状态。
     */
    function gate(t = now()) {
        const c = cfg();
        if (!c.enabled)
            return { ok: false, reason: '自驱引擎没开（默认关）' };
        if (state.stuckUntil && t < state.stuckUntil) {
            const left = Math.ceil((state.stuckUntil - t) / HOUR_MS);
            return { ok: false, reason: `连续失败后卡住了，还有约 ${left} 小时` };
        }
        if (inQuietHours(c, new Date(t).getHours()))
            return { ok: false, reason: '现在是安静时段' };
        const rows = ledger().rows;
        const today = stepsToday(rows, t);
        if (c.maxPerDay > 0 && today >= c.maxPerDay) {
            return { ok: false, reason: `今天已经推进 ${today} 次，上限 ${c.maxPerDay}` };
        }
        if (!c.seeds.length)
            return { ok: false, reason: '没有种子' };
        return { ok: true };
    }
    /** 面板：状态一眼看完 */
    function status() {
        const c = cfg();
        const { rows, badLines, total } = ledger();
        const chain = verifyChain(rows);
        const t = now();
        const canRun = gate(t);
        return {
            ok: true,
            enabled: c.enabled,
            allowAct: c.allowAct,
            cfg: c,
            /** 能力状态条：把「为什么现在跑不了 / 能跑到哪一步」说清楚，不谎称有授权闸门 */
            capability: describeCapability({ enabled: c.enabled, allowAct: c.allowAct, canRun }),
            /** 约束前置的数据已就位；真正的硬否决在阶段 4 的三段决策，这里先让条数可见 */
            constraints: constraintLines(c.constraintRules),
            project: state.project,
            lastNote: state.lastNote,
            failures: state.failures,
            stuckUntil: state.stuckUntil,
            stuck: Boolean(state.stuckUntil && t < state.stuckUntil),
            lastTickAt: state.lastTickAt,
            today: dayStats(rows, localDayOf(t)),
            ledger: {
                total,
                read: rows.length,
                badLines,
                chain,
                /** 断链时直接把断点说清楚，别只报「坏了」 */
                brokenAt: chain.ok ? 0 : chain.brokenAt,
                brokenReason: chain.ok ? '' : chain.reason,
            },
            canRun,
        };
    }
    /** 预览：会选哪个、哪些被否掉、为什么 */
    function preview() {
        const c = cfg();
        const { rows } = ledger();
        /**
         * 种子的两个来源：配置里手写的 + 最近几天梦里写的「明天想做的事」。
         * 梦那边默认关，关着时 `readDreamSeeds()` 恒为空——这里行为不变。
         * 只读，不改 autotelic 的任何开关：想让它真立项，还得自己把自驱打开。
         */
        const seeds = [...new Set([...(Array.isArray(c.seeds) ? c.seeds : []), ...readDreamSeeds(3)])];
        const picked = pickProject(seeds.map((text) => ({ text })), { history: rows, now: now() });
        return { ok: true, ...picked, seeds, canRun: gate(now()) };
    }
    /** 立项：只记账，不跑模型 */
    function think({ manual = false } = {}) {
        const g = gate(now());
        if (!g.ok) {
            appendLedger(file(), { kind: 'deny', payload: { by: manual ? 'manual' : 'tick' }, note: g.reason, at: now() });
            return { ok: false, reason: g.reason };
        }
        const p = preview();
        if (!p.ok) {
            appendLedger(file(), { kind: 'deny', payload: { by: manual ? 'manual' : 'tick' }, note: p.reason, at: now() });
            return { ok: false, reason: p.reason };
        }
        /**
         * 约束前置硬否决（阶段 4）：主人写的强制规则在代码层机械核对，触犯即 reject，
         * 不交给模型自判（§3.7 裁决二）。constraintCheck 读 title/reason/tag/want，
         * 这里把立项候选的 text 映射成 title。B2 的「硬否决」至此真正落地。
         */
        const c = cfg();
        const rules = parseConstraintRules(c.constraintRules || '').rules;
        if (rules.length) {
            const verdict = constraintCheck(rules, { title: p.project.text, reason: p.project.text, tag: '立项' });
            if (verdict.vetoed) {
                const why = `触犯主人约束：${verdict.hits.map((h) => h.text).join('；')}`;
                appendLedger(file(), {
                    kind: 'deny', payload: { by: manual ? 'manual' : 'tick', constraint: true },
                    note: why, at: now(), verdict: 'reject', tag: '立项',
                });
                return { ok: false, reason: why };
            }
        }
        state.project = p.project;
        state.lastNote = '';
        state.lastTickAt = now();
        saveState();
        appendLedger(file(), {
            kind: manual ? 'manual' : 'project',
            payload: { project: p.project.text, score: p.project.score, steps: p.project.steps },
            note: manual ? '面板手动立项' : '自动立项',
            at: now(),
            /** 阶段 1：立项就能追到会话与出处，梦种子也进账（此前梦种子只读不记） */
            sessionId: sessionIdFor(p.project.id),
            tag: '立项',
            verdict: 'pass',
            source: manual ? 'panel' : 'auto',
            evidence: [{ id: p.project.id, text: p.project.text, source: 'seed' }],
        });
        /** 决策审计：立项这一阶段原样落账（哈希链由注入方保证，模型改不了） */
        void noteDecision('intent', {
            project: p.project.text, score: p.project.score,
            rejected: p.rejected?.length || 0, round: Number(state.project?.steps) || 0,
        });
        return { ok: true, project: p.project, rejected: p.rejected };
    }
    /**
     * 推进一步。
     *
     * 失败不抛：计进 `failures`，达到上限记一条 `stuck` 并设卡住时间。
     * **失败也要进账本**——只记成功的话，账本会看起来一帆风顺，那是假账。
     */
    async function step({ manual = false } = {}) {
        const t0 = now();
        const g = gate(t0);
        if (!g.ok) {
            appendLedger(file(), { kind: 'deny', payload: { by: manual ? 'manual' : 'tick' }, note: g.reason, at: t0 });
            return { ok: false, reason: g.reason };
        }
        if (typeof run !== 'function')
            return { ok: false, reason: '宿主没接上会话，推不了' };
        if (!state.project) {
            const r = think({ manual });
            if (!r.ok)
                return r;
        }
        const c = cfg();
        const prompt = buildStepPrompt({
            project: state.project.text, allowAct: c.allowAct, lastNote: state.lastNote,
            constraints: constraintLines(c.constraintRules),
        });
        /** 每个项目一个会话：host.js 的 run() 已按传入的 sessionId 建/复用会话 */
        const sid = sessionIdFor(state.project.id);
        try {
            const text = await run(prompt, { sessionId: sid, allowAct: c.allowAct });
            return recordStepSuccess({ state, c, now, saveState, file, noteDecision, manual, sid }, text);
        }
        catch (e) {
            return recordStepFailure({ state, c, now, saveState, file, manual, sid }, e);
        }
    }
    // reload 会替换 state，每次心跳取当前引用。
    const tick = () => runHeartbeat({
        cfg, now, state, gate, think, step, log, revisit, file, saveState, noteDecision, feedback, hideText,
        waitingPath, roomAllowed: id => !!isChatAllowed && roomAllowedNow(id).allowed,
    });
    /** 每日复盘：把今天的账本收成一段人话（不调模型，纯统计）。「今天」按本地日期 */
    function review() {
        const t = now();
        const day = localDayOf(t);
        const { rows } = ledger();
        const st = dayStats(rows, day);
        const todayRows = rows.filter((r) => localDayOf(Number(r.at) || 0) === day);
        const projects = todayRows.filter((r) => r.kind === 'project' || r.kind === 'manual').map((r) => r.payload?.project).filter(Boolean);
        const notes = todayRows.filter((r) => r.kind === 'step' && !r.payload?.failed).map((r) => r.note).filter(Boolean);
        const lines = [
            `${day}：立项 ${st.projects} 次，推进 ${st.steps} 次，被拦 ${st.denies} 次。`,
        ];
        if (projects.length)
            lines.push(`今天想的是：${[...new Set(projects)].join('、')}`);
        if (notes.length)
            lines.push(`想到的：${notes.map((n) => n.slice(0, 120)).join(' / ')}`);
        if (!st.total)
            lines.push('今天什么都没做——没开、没到点，或者没种子。');
        const text = lines.join('\n');
        if (st.total)
            appendLedger(file(), { kind: 'review', payload: { day, ...st }, note: text.slice(0, 800), at: t });
        return { ok: true, day, stats: st, text };
    }
    /** 面板上的「最近账本」 */
    function recent(limit = 30) {
        const { rows } = ledger();
        const n = Math.min(200, Math.max(1, Number(limit) || 30));
        return { ok: true, rows: rows.slice(-n).reverse() };
    }
    /** 216 读观察并过滤（按人遗忘/抑制 tag）；无观察层时退回账本行（本地窗口） */
    function observeRows(maxObservations = 12) {
        let rows;
        if (observe && typeof observe.list === 'function') {
            let raw = [];
            try {
                raw = observe.list({ limit: 2000 }) || [];
            }
            catch (e) {
                log(`观察层读取失败（按空窗处理）：${e?.message || e}`);
                raw = [];
            }
            rows = raw.map((o) => ({
                id: String(o.id ?? o.ts),
                at: Number(o.ts ?? o.at) || 0,
                source: String(o.source || 'observe'),
                text: String(o.text || '').slice(0, 200),
                tag: String(o.tag || ''),
                chatId: normalizeObserveChatId(o.chatId),
            })).filter((o) => o.text);
        }
        else {
            /** recent() 返回 {ok, rows}，不是裸数组——面板 showLedger 也是取 .rows */
            rows = recent(maxObservations).rows.map((r) => ({
                id: String(r.id ?? r.at),
                at: Number(r.at) || 0,
                source: r.kind === 'deny' ? 'constraint' : 'ledger',
                text: String(r.note || r.payload?.project || r.payload?.text || '').slice(0, 200),
                tag: '',
                chatId: '',
            })).filter((o) => o.text);
        }
        return rows
            /**
             * 主人抑制/park 的 **tag** 权重 0 → 不进候选（对方 index.js:313 同款）。
             * 注意传的是 `tag` 不是 `source`：抑制表按 tag 记（「别再刷B站」抑制的是「B站」这类 tag），
             * 传 source（'ledger'/'observe'）永远匹配不上，抑制等于没生效。
             */
            .filter((o) => !feedback || typeof feedback.weightOf !== 'function' || feedback.weightOf(o.tag || o.source) > 0)
            /**
             * 按人遗忘：观察里提到已遗忘的人就当没看见。
             * 不过滤的话，她自驱时会一直围绕那个人立项（「问问他考试怎么样」），
             * 而这个决定**不进任何注入段**，用户只能从她的主动消息里发现。
             */
            .filter((o) => {
            if (typeof hideText !== 'function')
                return true;
            try {
                return hideText(o.text) !== true;
            }
            catch {
                return true;
            }
        });
    }
    /** 216 房间是否仍允许（宿主注入判定；未注入默认放行） */
    function roomAllowedNow(chatId) {
        const cid = normalizeObserveChatId(chatId);
        if (!cid || typeof isChatAllowed !== 'function')
            return { allowed: true, reason: '' };
        try {
            const r = isChatAllowed(cid);
            if (r === true)
                return { allowed: true, reason: '' };
            if (r && typeof r === 'object') {
                const ok = r.allowed === true || r.ok === true;
                return { allowed: ok, reason: String(r.reason ?? r.why ?? (ok ? '' : '房间不再允许')) };
            }
            return { allowed: false, reason: '房间允许判定未返回明确结果' };
        }
        catch (e) {
            return { allowed: false, reason: `房间允许判定出错：${e?.message || e}` };
        }
    }
    /** 216 游标：记录已规划窗口 signature（上限 64 裁旧） */
    function rememberSeen(signature) {
        const sig = String(signature ?? '').trim();
        if (!sig)
            return;
        const cur = normalizeCursor(state.cursor);
        const seen = cur.seen.filter((x) => x !== sig);
        seen.push(sig);
        state.cursor = { seen: seen.slice(-SEEN_MAX) };
        saveState();
    }
    /**
     * 三段决策（阶段 4）：意图生成 → 四态把关 → 行动单。
     * 216：观察按房间切窗（最近 40 条、≥2 条且 ≥2 个不同时间；本地来源独立窗）；
     * 候选窗口按最新时间倒序，一次只喂一个窗口；游标 seen[] 去重（定时只选未见过，
     * 手动可重选第一个窗口）；blocked 等待名单里的签名不重复尝试；产出行动单附不可变证据快照。
     * 没注入 planner 时明确说不可用，不静默退化成老立项（那会让人以为三段决策生效了）。
     */
    async function decide({ round = 0, maxObservations = 12, manual = false } = {}) {
        if (!planner || typeof planner.decideRound !== 'function') {
            return { ok: false, outcome: 'error', error: '三段决策未接线（planner 未注入）' };
        }
        /** 熔断静默期：一轮都不跑（对方 index.js:307 同款） */
        if (feedback && typeof feedback.isSilent === 'function' && feedback.isSilent()) {
            return { ok: false, outcome: 'silent', why: '反馈熔断静默期，先不琢磨事' };
        }
        const c = cfg();
        const rows = observeRows(maxObservations);
        const selected = selectDecisionWindow(rows, { waitingPath, state, manual });
        if (!selected.ok)
            return selected;
        const { window } = selected;
        const scope = { kind: window.kind, chatId: window.kind === 'room' ? window.chatId : '' };
        const request = decisionRequest(window, scope, c, round);
        const { observations } = request;
        const r = await planner.decideRound(request);
        /**
         * 216 证据不可变快照：绑定到每张行动单；执行器/复核轮只认快照里的证据 id，
         * 执行前重读窗口签名/房间允许/等待名单，不满足按 blocked 处理。
         */
        const snapshot = makeEvidenceSnapshot(window);
        const tickets = (Array.isArray(r.tickets) ? r.tickets : []).map((t) => ({
            ...t,
            chatId: scope.chatId,
            windowKind: scope.kind,
            windowSignature: snapshot.signature,
            evidenceSnapshot: snapshot,
        }));
        if (r.outcome !== 'error')
            rememberSeen(snapshot.signature);
        recordPlannedTickets(tickets, { round, file, now, log });
        return {
            ok: r.outcome !== 'error', ...r, tickets, persisted: tickets.length,
            window: { kind: window.kind, chatId: scope.chatId, signature: snapshot.signature, count: observations.length },
        };
    }
    /**
     * 主人纠偏（阶段 4）：「别做 X」→ 抑制表，「多干这种」→ 偏好表。
     * 走 feedback.ingestCorrection，tag 从文本里带出（可显式传）。
     */
    function correct(text, tags = []) {
        if (!feedback || typeof feedback.ingestCorrection !== 'function') {
            return { ok: false, reason: '反馈回路未接线（feedback 未注入）' };
        }
        const r = feedback.ingestCorrection(text, { tags: Array.isArray(tags) ? tags : [] });
        return { ok: true, ...r };
    }
    /** 阶段 4：反馈状态快照，面板展示抑制/偏好/冷度/park/熔断 */
    function feedbackStatus() {
        if (!feedback || typeof feedback.snapshot !== 'function')
            return null;
        return feedback.snapshot();
    }
    /** 阶段 4：技能层索引与各层条目，面板展示「她学会了什么」 */
    function skillStatus() {
        if (!skills || typeof skills.list !== 'function')
            return null;
        return {
            memory: (skills.list('memory') || []).map((d) => ({ id: d.id, title: d.meta?.title || '', score: d.meta?.score ?? 0.5 })),
            skills: (skills.list('skills') || []).map((d) => ({ id: d.id, title: d.meta?.title || '', score: d.meta?.score ?? 0.5, uses: d.meta?.uses || 0 })),
            instinct: (skills.list('instinct') || []).map((d) => ({ id: d.id, title: d.meta?.title || '', score: d.meta?.score ?? 0.5 })),
        };
    }
    /** 执行一张行动单。分级、硬禁区和确认队列由注入的 createExecV5 判定。 */
    async function execute(ticket) {
        if (!executor || typeof executor.run !== 'function') {
            return { ok: false, status: 'aborted', why: '执行器未接线（executor 未注入）' };
        }
        const prepared = prepareTicket(ticket, cfg, recent);
        if (prepared.ok === false)
            return prepared;
        const { safeSnap, withRules } = prepared;
        const guard = safeSnap && ticketGuard(safeSnap, { waitingPath, observe, observeRows, roomAllowedNow, now, log });
        const opts = {};
        if (reviewer)
            opts.plan = { reviewRound: reviewer };
        if (guard)
            opts.verify = guard.verify;
        const r = await executor.run(withRules, opts);
        if (guard && (r?.status === 'blocked' || r?.blocked === true))
            return guard.blocked(r);
        /**
         * 投递记账不在这里做——已下移到执行器 settle()（唯一终态出口），
         * 否则「排队→主人确认→真发出」这条默认路径永远记不到。
         */
        return { ok: r?.status === 'done', ...r };
    }
    return {
        status, preview, think, step, tick, review, recent, decide, execute, correct, feedbackStatus, skillStatus,
        /** 测试与「重新读配置」用 */
        reload: () => { state = loadState(); return status(); },
        gate,
    };
}
