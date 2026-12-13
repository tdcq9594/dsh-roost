/**
 * 情绪：**三维内部状态 + 语气指令**。
 *
 * 两个关键设计（都是被实证逼出来的）：
 *
 * 1. **三维只做内部决策，不注入数字**
 *    valence（心情好坏 -1~1）/ energy（精力 0~1）/ sociability（社交意愿 0~1）
 *    这些用来算：主动概率、接话门槛。
 *    **注入给模型的是自然语言语气指令**，不是 `0.35 / 0.80 / 0.60`。
 *    实测带数字"像在演"，去掉反而自然。
 *
 * 2. **必须能自己回中性**
 *    只增不减 = 永远生气，是这类系统最常见的死法。
 *    所以按时间差做指数衰减，外加上下界 clamp。
 *
 * 情绪怎么变：
 *   · 被点赞/点踩（interaction type 13）→ valence
 *   · 聊得多、被 @ → energy / sociability 回升
 *   · 长时间没人理 → 慢慢回中性（**不会低于中性**，见下）
 *   · 模型自己也能改（`<<mood: ...>>` 标记）
 *
 * ## 三个数值的语义（2026-10-28 修过一轮，之前的实现自相矛盾）
 *
 *   NEUTRAL = 0.5  —— 衰减的落点，也是面板上「一般」那一档
 *   LOW     = 0.4  —— 低于它才算「低」，才会说"不想搭话 / 有点累"
 *   HIGH    = 0.8  —— 高于它才算「高」
 *
 * **关键约束：衰减只能把数值拉回 0.5，永远到不了 0.4 以下。**
 * 这是有意的——「没人理她」应该是慢慢平静，不是越晾越抑郁。
 * 所以「低情绪」只能由**事件**造成（被踩、模型自己写 `<<mood:>>`），
 * 而且会自己衰减回来。
 *
 * 以前这里是个真 bug：衰减目标写 0.5、低阈值写 0.3，
 * 数学上 0.3 永远够不到 → 「有点累」「不想搭话」和 ai-chat 的
 * 低情绪闸门**全是死分支**，跑一年也触发不了一次。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir, normalizeMoodEmotions } from './config.js';
import { writeJsonAtomic } from './atomic.js';
/** 3.5：回中性的半衰期与衰减落点可调（`config.mood.halfLifeHours` / `baseline`），默认 4h / 0.5 */
/** 衰减落点 / 面板「一般」那一档 */
export const NEUTRAL = 0.5;
/** 低于它才算「低」。**衰减到不了这里**，只能由事件造成 */
export const LOW = 0.4;
/** 高于它才算「高」 */
export const HIGH = 0.8;
/**
 * 心情历史最多留多少条（039 · 1.7）。
 *
 * 200 条 × 约 60 字节 ≈ 12 KB，跟 `mood.json` 一起整文件重写也不心疼。
 * 再多就不是「这一周怎么变的」，而是一份没人看的日志。
 */
export const MOOD_HISTORY_MAX = 200;
/**
 * 有人说话时，精力和社交意愿往哪儿靠、靠多快。
 *
 * 为什么不是线性 `+0.1 / +0.15`：那样**三条消息就顶满 1.0**，
 * 然后要 12 小时才掉回 0.56——聊天时永远显示"很想说"，
 * 情绪就成了装饰。改成「向目标渐近」，聊再久也只稳定在目标附近，
 * 真正的极端值只能靠明确事件（点赞/被凶）到达。
 */
const TOUCH_TARGET = { energy: 0.8, sociability: 0.75 };
const TOUCH_RATE = { energy: 0.25, sociability: 0.3 };
/**
 * 两次「有人说话」之间至少隔这么久才算一次。
 *
 * 没有这个冷却的话，一场 10 分钟的对话会调几十次 `touched()`，
 * 不管每次加多小都会顶到天花板。
 */
const TOUCH_COOLDOWN = 5 * 60 * 1000;
/**
 * `reason` 的保质期。
 *
 * 以前它永不过期：一次点赞之后，每轮都往语气指令里追加「（原因：被夸了）」，
 * 过了三天还在因为三天前那句夸奖而"心情好"。
 */
const REASON_TTL = 6 * 60 * 60 * 1000;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
/**
 * 配置里的自定义情绪项（V2 借鉴 4c）。
 *
 * ## 为什么这一版**不进提示词**
 *
 * 三条核心维度各有真实事件源：点赞点踩推 valence、有人说话拉 energy/sociability、
 * 长时间没人理靠衰减回中性。自定义维度**没有**事件源——它们只能被模型写
 * `<<mood: 烦躁=0.8>>` 或被用户在面板上拖。给一个没有事件源推动的数值接上
 * 注入，等于让语气凭空漂：今天 0.8、明天还是 0.8，因为没人会去动它。
 *
 * 所以先只做「落盘 + 面板 + 标记可写」，等看得见它到底会不会被用到，
 * 再决定要不要让 effects 层（表情 / 语音概率）读它。对方 aurabot 的
 * `contextLine` 也只注入标量 label+style，向量主要供面板——收益不该被夸大。
 *
 * ## 值域为什么统一 0..1
 *
 * 不做双向量纲：「烦躁」高是好是坏只有使用者知道，代码替它选一个量纲，
 * 面板左右两边的含义就变成猜的了。
 *
 * @returns {Array<{key:string, label:string, default:number}>}
 */
function emotionItemsOf(cfgOf) {
    const c = (typeof cfgOf === 'function' ? cfgOf() : cfgOf) || {};
    /** 过一遍归一化：面板刚存进来、手改过的配置都可能有重复键或超界值 */
    const box = { emotions: Array.isArray(c.emotions) ? c.emotions : [] };
    normalizeMoodEmotions(box);
    return box.emotions;
}
/** 向目标渐近：离得远就多走一点，快到了就少走一点 */
const rise = (cur, target, rate) => cur + (target - cur) * rate;
/**
 * 把各种写法归一成 `LIKE` / `UNLIKE`。
 *
 * 为什么需要：面板按钮发的是 `up` / `down`，QQ 官方 `feedback_opt` 的
 * 大小写也没保证，而这里原来只认全大写的 `LIKE` / `UNLIKE`——
 * 结果**面板上那个赞/踩按钮点了完全没反应**，还照样弹"记了个赞"。
 */
export function normalizeFeedback(kind) {
    const s = String(kind ?? '').trim().toLowerCase();
    if (!s)
        return '';
    if (['like', 'up', 'good', 'thumb_up', '点赞', '赞'].includes(s))
        return 'LIKE';
    if (['unlike', 'down', 'bad', 'thumb_down', '点踩', '踩', '嫌弃'].includes(s))
        return 'UNLIKE';
    return '';
}
/**
 * C3：官方点赞点踩 → `awake.feedback()` 的参数。
 *
 * `/mood` 路由以前直接写 `{ positive: normalizeFeedback(raw) === 'LIKE' }`，
 * 这一行埋路由里没有单测。抽出来之后「raw 到底算不算正反馈」可以单独测，
 * 也保证全仓只有 `normalizeFeedback` 一份判方向逻辑。
 *
 * @returns {{positive:boolean}|null} 认不出来返回 null（调用方别结算）
 */
export function feedbackArgsOf(raw) {
    const dir = normalizeFeedback(raw);
    if (!dir)
        return null;
    return { positive: dir === 'LIKE' };
}
/**
 * 解析 `<<mood: ...>>` 里的参数。
 *
 * 支持 `valence=-0.3, reason=被凶了`；只有一段文字时整段当原因。
 *
 * **为什么不用「按逗号切」**：`reason=被凶了，有点难受` 会被切成两段，
 * 第二段没有 key，而 reason 已经有值了 → 直接丢掉，
 * 结果原因只剩「被凶了」。这里改成「按 key 定位、值取到下一个 key 之前」，
 * 原因里带逗号也不怕。
 *
 * `extraKeys` 是配置里声明的自定义情绪项（`config.mood.emotions[].key`）。
 * **只认传进来的键**，不是「任意 `a=b` 都当情绪」：那样 `reason=她说 a=b`
 * 会被拆成 `reason=她说` + `a=b`，原因被截断。键名按长度从长到短排，
 * 否则配置了一个 `rea` 就会在 `reason=` 里抢先命中。
 *
 * @param {string} raw
 * @param {string[]} [extraKeys]
 * @returns {{valence?:number, energy?:number, sociability?:number, reason?:string}}
 */
export function parseMoodMark(raw, extraKeys = []) {
    const s = String(raw ?? '').trim();
    if (!s)
        return {};
    const base = ['valence', 'energy', 'sociability', 'reason'];
    const extra = (Array.isArray(extraKeys) ? extraKeys : [])
        .filter((k) => typeof k === 'string' && k.trim() && !base.includes(k.trim()))
        .map((k) => k.trim());
    const names = [...new Set([...base, ...extra])].sort((a, b) => b.length - a.length);
    const canon = new Map(names.map((n) => [n.toLowerCase(), n]));
    const esc = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const KEY = new RegExp(`(${esc.join('|')})\\s*[=:：]\\s*`, 'gi');
    const hits = [...s.matchAll(KEY)];
    if (!hits.length)
        return { reason: s.slice(0, 60) };
    const out = {};
    for (let i = 0; i < hits.length; i++) {
        /** 用回配置里的原样键名：CJK 无所谓，但 `Angry` 被 toLowerCase 后就对不上配置了 */
        const key = canon.get(hits[i][1].toLowerCase()) ?? hits[i][1];
        const from = hits[i].index + hits[i][0].length;
        const to = i + 1 < hits.length ? hits[i + 1].index : s.length;
        // 值末尾可能拖着分隔符（`valence=0.3, reason=x` 里的那个逗号）
        const value = s.slice(from, to).replace(/[,，;；]\s*$/, '').trim();
        if (!value)
            continue;
        if (key === 'reason')
            out.reason = value.slice(0, 60);
        else {
            const n = Number(value);
            if (Number.isFinite(n))
                out[key] = n;
        }
    }
    return out;
}
/**
 * 3.5：半衰期与衰减落点可调。
 *
 * 两条数学不变量必须守住，调参不许把它们调坏：
 *   · 半衰期至少 0.5 小时——0 等于「聊完立刻归零」，情绪就成了噪声；
 *   · 基线夹在 [0.45, 0.9]——**必须高于 LOW(0.4)**，否则「衰减只能拉回
 *     中性、永远到不了低档」这条设计（见上）就被反过来打破了：
 *     衰减会把 energy/sociability 直接拖进低档，「有点累」从事件分支
 *     变成常态分支。0.45 留了半档余量，0.9 封顶防有人想让她「永远兴奋」。
 */
function paramsOf(cfgOf) {
    const c = (typeof cfgOf === 'function' ? cfgOf() : cfgOf) || {};
    const halfHours = Math.max(0.5, Number(c.halfLifeHours) || 4);
    const rawBase = Number(c.baseline);
    const baseline = Number.isFinite(rawBase) ? Math.min(0.9, Math.max(0.45, rawBase)) : NEUTRAL;
    return { halfMs: halfHours * 3_600_000, baseline };
}
/** 从盘上的原始对象里读自定义情绪值：只留 0..1 的有限数，脏数据直接丢 */
function readEmotions(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return out;
    for (const [k, v] of Object.entries(raw)) {
        const n = Number(v);
        if (Number.isFinite(n))
            out[k] = clamp(n, 0, 1);
    }
    return out;
}
/**
 * 读盘上的心情历史（039 · 1.7）。
 *
 * 三条硬规则：
 *   · **非法条目丢弃**——不是对象、没有可用 `at` 的一律不认（`at` 是排序键，
 *     没有它就等于一条永远排不上位置的行，留着只会污染面板）；
 *   · **字段缺失用当前值兜底**——老版本写下的行可能只有 valence，
 *     补上当前 energy/sociability 比显示 0 更接近真相；
 *   · **按 at 升序、只留最后 200 条**——裁最旧的。
 *
 * @param {any} rawHistory 盘上的 `history`
 * @param {{valence:number, energy:number, sociability:number}} fallback 当前值
 */
function readHistory(rawHistory, fallback) {
    if (!Array.isArray(rawHistory))
        return [];
    const out = [];
    for (const it of rawHistory) {
        if (!it || typeof it !== 'object' || Array.isArray(it))
            continue;
        const at = Number(it.at);
        if (!Number.isFinite(at) || at <= 0)
            continue;
        const v = Number(it.valence);
        const e = Number(it.energy);
        const s = Number(it.sociability);
        out.push({
            at,
            valence: Number.isFinite(v) ? clamp(v, -1, 1) : fallback.valence,
            energy: Number.isFinite(e) ? clamp(e, 0, 1) : fallback.energy,
            sociability: Number.isFinite(s) ? clamp(s, 0, 1) : fallback.sociability,
            reason: String(it.reason ?? '').slice(0, 60),
        });
    }
    out.sort((a, b) => a.at - b.at);
    return out.length > MOOD_HISTORY_MAX ? out.slice(out.length - MOOD_HISTORY_MAX) : out;
}
export function createMood(opts = null) {
    /** 3.5：参数现读。两种传法都收：`createMood({ cfgOf })`（与其它模块一致）或直接传函数 */
    const cfgOf = opts && typeof opts === 'object' ? opts.cfgOf : opts;
    const file = () => join(dataDir(), 'mood.json');
    let cache = null;
    /** 上一次真正吃到 `touched()` 的时间（不落盘，重启后从头算） */
    let lastTouchAt = 0;
    function load() {
        if (cache)
            return cache;
        const base = paramsOf(cfgOf).baseline;
        try {
            const raw = JSON.parse(readFileSync(file(), 'utf8'));
            cache = {
                valence: clamp(Number(raw?.valence ?? 0), -1, 1),
                energy: clamp(Number(raw?.energy ?? base), 0, 1),
                sociability: clamp(Number(raw?.sociability ?? base), 0, 1),
                updatedAt: Number(raw?.updatedAt ?? Date.now()),
                /** 原因是什么时候写下的。老文件没有这个字段，当 0（= 已过期） */
                reasonAt: Number(raw?.reasonAt ?? 0),
                reason: String(raw?.reason ?? ''),
                /**
                 * 自定义情绪项的值。老文件没有这个字段 → 空对象。
                 * 空对象在 `save()` 里会被省掉，所以老文件在用户真的加了情绪项之前
                 * 一个字节都不会变。
                 */
                emotions: readEmotions(raw?.emotions),
                /**
                 * 心情历史（039 · 1.7）。老文件没有 → 空数组，`save()` 里同样省掉这个键，
                 * 所以「从没记过历史」的部署升级后 `mood.json` 逐字节不变。
                 * 必须排在最后：键序就是落盘顺序，挪位置会让老文件无谓地变一次。
                 */
                history: [],
            };
            cache.history = readHistory(raw?.history, cache);
        }
        catch {
            cache = {
                valence: 0,
                energy: paramsOf(cfgOf).baseline,
                sociability: paramsOf(cfgOf).baseline,
                updatedAt: Date.now(),
                reasonAt: 0,
                reason: '',
                emotions: {},
                history: [],
            };
        }
        return cache;
    }
    function save() {
        try {
            const m = load();
            /**
             * 配置里删掉的项，盘上的旧值也一起清掉。
             *
             * 不清的话：用户删掉「烦躁」→ 界面确实不显示了（`listEmotions()` 按配置过滤）
             * → 过几天又加回来，旧值直接复活，不是从缺省 0.5 开始。看着像「她一直记着」，
             * 其实是配置来回改留下的脏数据。
             *
             * 反过来，配置里还声明着的项一个都不动——`listEmotions()` 与 `decay()` 都按
             * 配置走，这里必须跟它们同一个口径。配置为空时 kept 为空，下面的分支会把
             * 整个键省掉，老部署依旧逐字节不变。
             */
            const allowed = new Set(emotionItemsOf(cfgOf).map((it) => it.key));
            const kept = {};
            for (const [k, v] of Object.entries(m.emotions || {})) {
                if (allowed.has(k))
                    kept[k] = v;
            }
            m.emotions = kept;
            /**
             * 历史同样按 `at` 升序只留最后 200 条。
             *
             * `pushHistory()` 已经裁过一次，这里再裁一次是防**从盘上读进来的**
             * 超长历史（手改过、或老版本上限更大）——写盘前必须夹住，
             * 否则文件会一直长下去。
             */
            m.history = readHistory(m.history, m);
            const out = { ...m };
            /**
             * 没有自定义情绪项就**不写这个键**：`mood.json` 是运行期状态，
             * 但老部署不该因为升级多出一个空字段（字节级「默认不变」）。
             * 历史同理——**从没记过就不写 `history` 键**。
             */
            if (!Object.keys(out.emotions).length)
                delete out.emotions;
            if (!out.history.length)
                delete out.history;
            writeJsonAtomic(file(), out);
        }
        catch {
            /* 存不下就算了，不能因为情绪把这一轮弄挂 */
        }
    }
    /**
     * 记一条历史（039 · 1.7）。
     *
     * **只由 `feedback` / `touched`（冷却外）/ `set` 调**，`decay()` 绝不调：
     * 衰减是每个 `get()` 都会跑的连续函数，记进去等于每次刷新都多一条，
     * 200 条上限会被噪声一天就吃满。
     */
    function pushHistory(m) {
        m.history.push({
            at: Date.now(),
            valence: m.valence,
            energy: m.energy,
            sociability: m.sociability,
            reason: String(m.reason ?? '').slice(0, 60),
        });
        if (m.history.length > MOOD_HISTORY_MAX)
            m.history.splice(0, m.history.length - MOOD_HISTORY_MAX);
    }
    /**
     * 对外形状：**不带 `history`**。
     *
     * `get()` 的返回值会进 `/mood` 快照、也会经 `moodOf()` 进提示词，
     * 带上 200 条历史等于每轮都往 prompt 里塞十几 KB。要历史走 `history()`。
     */
    function publicOf(m) {
        const { history, ...rest } = m;
        return rest;
    }
    /**
     * 按经过的时间往中性衰减。
     *
     * 为什么不是"直接归零"：隔一周没聊，真人是"有点生疏"，不是失忆。
     * 指数衰减正好——半衰期 4 小时，一天后还剩 ~1/6，一周后接近中性。
     *
     * 注意落点是 `NEUTRAL`（0.5）而不是 0：energy/sociability 是"程度"，
     * 0 等于"死了"，不是"平静"。
     */
    function decay() {
        const m = load();
        const dt = Date.now() - m.updatedAt;
        if (dt < 60_000)
            return m; // 一分钟内不动，省得频繁写盘
        const { halfMs, baseline } = paramsOf(cfgOf);
        const k = Math.pow(0.5, dt / halfMs);
        // 往各自的中性值靠（valence→0，energy/sociability→基线）
        m.valence = m.valence * k;
        m.energy = baseline + (m.energy - baseline) * k;
        m.sociability = baseline + (m.sociability - baseline) * k;
        /**
         * 自定义情绪项也往各自的 `default` 靠，用同一个半衰期。
         *
         * 不衰减的话，模型写一次 `烦躁=0.9` 就永久停在 0.9——比「忘了衰减」更糟：
         * 它看起来像持续情绪，其实只是再没人动过。
         */
        const items = emotionItemsOf(cfgOf);
        if (items.length) {
            const next = { ...m.emotions };
            for (const it of items) {
                const cur = Number(next[it.key]);
                const from = Number.isFinite(cur) ? cur : it.default;
                next[it.key] = clamp(it.default + (from - it.default) * k, 0, 1);
            }
            m.emotions = next;
        }
        m.updatedAt = Date.now();
        save();
        return m;
    }
    /** 原因还在保质期内吗 */
    const reasonFresh = (m) => Boolean(m.reason) && m.reasonAt > 0 && Date.now() - m.reasonAt < REASON_TTL;
    /** 把三维翻成人话。**这是注入给模型的东西**，不是数字。 */
    function toInstruction(m) {
        const parts = [];
        if (m.valence > 0.4)
            parts.push('你现在心情不错，说话轻快些');
        else if (m.valence < -0.4)
            parts.push('你现在有点烦，别勉强热情，句子短一点');
        /**
         * B3：中性时**什么都不注入**。
         * 以前恒定给一句「你心情一般」，每轮都进 system prompt，既是噪声、
         * 又会让模型照着「一般」演。没内容就返回空串，挂载点自己会跳过。
         */
        // else 故意留空
        if (m.energy < LOW)
            parts.push('有点累，不太想长篇大论');
        else if (m.energy > HIGH)
            parts.push('精神很好');
        if (m.sociability < LOW)
            parts.push('不太想主动搭话，别人不找你你就安静待着');
        else if (m.sociability > HIGH)
            parts.push('挺想聊天的');
        // 原因过期就别提了——三天前那句夸奖不该还在影响语气
        if (reasonFresh(m))
            parts.push(`（原因：${m.reason}）`);
        return parts.length ? `${parts.join('；')}。` : '';
    }
    return {
        /** 当前状态（先衰减再返回）。**不带历史**，见 `publicOf` */
        get() {
            return publicOf(decay());
        },
        /** 注入用的一句话 */
        text() {
            return toInstruction(decay());
        },
        /**
         * 被点赞/点踩（interaction type 13，面板也能手动喂）。
         *
         * `kind` 走 `normalizeFeedback`，`up` / `down` / `like` / `LIKE` 都认。
         * 认不出来就**原样返回、不改任何东西**——静默成功最坑人。
         */
        feedback(kind) {
            const k = normalizeFeedback(kind);
            const m = decay();
            if (!k)
                return { ...publicOf(m), applied: false };
            if (k === 'LIKE') {
                m.valence = clamp(m.valence + 0.25, -1, 1);
                m.sociability = clamp(m.sociability + 0.1, 0, 1);
                m.reason = '被夸了';
            }
            else {
                m.valence = clamp(m.valence - 0.3, -1, 1);
                m.sociability = clamp(m.sociability - 0.15, 0, 1);
                m.reason = '被嫌弃了';
            }
            m.reasonAt = Date.now();
            m.updatedAt = Date.now();
            /** 记录点 1/3：真被点赞/点踩了才记（认不出来的在上面已经返回） */
            pushHistory(m);
            save();
            return { ...publicOf(m), applied: true };
        },
        /**
         * 有人说话：精力和社交意愿回升。
         *
         * 带冷却 + 渐近，见文件头 `TOUCH_TARGET` / `TOUCH_COOLDOWN` 的说明。
         * 冷却期内直接返回当前值，**连 `updatedAt` 都不动**——
         * 否则等于每来一条消息就把衰减时钟重置一次，衰减永远跑不起来。
         */
        touched() {
            const now = Date.now();
            if (now - lastTouchAt < TOUCH_COOLDOWN)
                return publicOf(load());
            lastTouchAt = now;
            const m = decay();
            m.energy = clamp(rise(m.energy, TOUCH_TARGET.energy, TOUCH_RATE.energy), 0, 1);
            m.sociability = clamp(rise(m.sociability, TOUCH_TARGET.sociability, TOUCH_RATE.sociability), 0, 1);
            m.updatedAt = now;
            /**
             * 记录点 2/3：**必须在冷却判断之后**。
             * 冷却期内连 `updatedAt` 都不动，当然也不能留一条历史——
             * 否则一场 10 分钟的对话会往历史里塞几十条一样的行。
             */
            pushHistory(m);
            save();
            return publicOf(m);
        },
        /**
         * 模型自己改（`<<mood: valence=-0.3, reason=被凶了>>` 之类）。
         *
         * 自定义情绪项也走这里：`patch` 里凡是**配置声明过**的键都当情绪项写，
         * 没声明的一律忽略——否则模型随手写个 `<<mood: 随便=1>>` 就能往
         * `mood.json` 里塞没人认识的字段，而 `pruneTo` 管不到这个文件。
         */
        set(patch = {}) {
            const { valence, energy, sociability, reason } = patch || {};
            const m = decay();
            /** 真有值被写进去才记历史：空 patch / 全是非法值不该留下一条「什么都没变」 */
            let changed = false;
            if (Number.isFinite(valence)) {
                m.valence = clamp(Number(valence), -1, 1);
                changed = true;
            }
            if (Number.isFinite(energy)) {
                m.energy = clamp(Number(energy), 0, 1);
                changed = true;
            }
            if (Number.isFinite(sociability)) {
                m.sociability = clamp(Number(sociability), 0, 1);
                changed = true;
            }
            if (reason) {
                m.reason = String(reason).slice(0, 60);
                m.reasonAt = Date.now();
                changed = true;
            }
            const items = emotionItemsOf(cfgOf);
            if (items.length) {
                const next = { ...m.emotions };
                let hit = false;
                for (const it of items) {
                    const v = Number(patch?.[it.key]);
                    if (!Number.isFinite(v))
                        continue;
                    next[it.key] = clamp(v, 0, 1);
                    hit = true;
                }
                if (hit) {
                    m.emotions = next;
                    changed = true;
                }
            }
            m.updatedAt = Date.now();
            /** 记录点 3/3：真正改了值才记 */
            if (changed)
                pushHistory(m);
            save();
            return publicOf(m);
        },
        /**
         * 面板用：最近的心情变化（039 · 1.7）。
         *
         * **倒序（新→旧）**，最多 `limit` 条（默认 200 = 全量）。
         * 返回的是副本，调用方改了不会污染缓存。
         *
         * @param {{limit?:number}} [opts]
         * @returns {Array<{at:number, valence:number, energy:number, sociability:number, reason:string}>}
         */
        history({ limit = MOOD_HISTORY_MAX } = {}) {
            const all = [...load().history].sort((a, b) => a.at - b.at);
            const n = Number.isFinite(Number(limit)) ? Math.max(0, Math.floor(Number(limit))) : MOOD_HISTORY_MAX;
            const newestFirst = all.reverse();
            return n > 0 ? newestFirst.slice(0, n) : newestFirst;
        },
        /**
         * 清空历史，**不动当前心情**。
         *
         * 面板那个「清空心情历史」按钮调的就是它。`mood.json` 里的 `history` 键
         * 会被省掉（空数组不写键），文件回到「没有历史」的形态。
         */
        clearHistory() {
            const m = load();
            m.history = [];
            save();
            return { cleared: true };
        },
        /** 配置里声明了哪些自定义情绪项（键名）。`parseMoodMark` 靠它认标记里的键 */
        emotionKeys() {
            return emotionItemsOf(cfgOf).map((x) => x.key);
        },
        /**
         * 面板用：每一项带上标签、当前值、缺省落点。
         *
         * 只返回**配置里声明过**的项。`mood.json` 里可能还留着已经删掉的旧键
         * （用户把某项删了），那些不该再出现在界面上，也不该再参与衰减。
         */
        listEmotions() {
            const m = load();
            return emotionItemsOf(cfgOf).map((it) => {
                const cur = Number(m.emotions?.[it.key]);
                return {
                    key: it.key,
                    label: it.label,
                    default: it.default,
                    value: Number.isFinite(cur) ? clamp(cur, 0, 1) : it.default,
                };
            });
        },
        /**
         * 面板手动拖一个自定义情绪项。
         *
         * 为什么允许手动改：这些维度**没有事件源**，不给拖就永远是缺省值，
         * 等于加了个死字段。核心三维仍然只能靠事件变（面板上写着这句）。
         *
         * @returns {{applied:boolean, why?:string, key?:string, value?:number}}
         */
        setEmotion(key, value) {
            const k = String(key ?? '').trim();
            const item = emotionItemsOf(cfgOf).find((x) => x.key === k);
            if (!item)
                return { applied: false, why: '配置里没有这个情绪项' };
            const v = Number(value);
            if (!Number.isFinite(v))
                return { applied: false, why: '值要是数字' };
            const m = decay();
            m.emotions = { ...m.emotions, [k]: clamp(v, 0, 1) };
            m.updatedAt = Date.now();
            save();
            return { applied: true, key: k, value: m.emotions[k] };
        },
    };
}
