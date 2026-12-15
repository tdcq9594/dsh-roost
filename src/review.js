/**
 * 发送前审核（B2a）：**每一条要发出去的话，先让模型看一眼**。
 *
 * ## 为什么要有这一层
 *
 * 出站层原本只有 `guardOutbound()` 一道**同步纯函数**闸（leak-guard，删复读句），
 * 它调不了模型。而「错别字 / 语气不对 / 把记忆里的事说串了 / 说出不该说的」
 * 这四类问题只有模型判得出来。所以这里补一个**异步**审核层，位置在
 * `guardOutbound` **之后**、真发送**之前**。
 *
 * ## 三条不能松的红线
 *
 * 1. **审核轮一个工具都不许有**（见 `host.js` 的 `reviewTurn`）：模型在审核轮
 *    里如果能调 `qq_send`，它一调就是**真发出去**——审核层反而成了外发通道。
 * 2. **不信任模型自觉**：`after` 必须过本地比对（数字 / 链接 / @对象 / 长度），
 *    越界一律回退原文。模型「顺手把日期改了」是最常见的越界形态。
 * 3. **失败不能变成哑巴**：`proofread` 失败走本地兜底照发；`tone` / `rewrite`
 *    失败拦下不发（宁可不发，不发错话），但配额超限**必须降级直发**——
 *    额度用完那一刻起她一个字都不说，用户完全不知道为什么。
 *
 * ## 本模块只做纯逻辑
 *
 * 模型回合由 `runTurn` 注入（宿主传的是 `systemTurn` 的包装），配额与落盘
 * 也是注入的。所以 `test/review.test.js` 全程不需要真模型，也不需要真网络。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeJsonAtomic } from './atomic.js';
/** 三档模式。`tone` 是默认档（主人 2026-12-13 定：不要最小版，也不要最激进版） */
export const REVIEW_MODES = ['proofread', 'tone', 'rewrite'];
/** 环形日志上限：200 条够面板翻，也不会把 `review-log.json` 撑爆 */
export const REVIEW_LOG_MAX = 200;
/** 单条 `before` / `after` 落盘时的截断长度（够看清，不把日志撑爆） */
export const REVIEW_TEXT_CLIP = 1000;
/** 模型自报维度的合法值。自报之外的词一律丢掉，免得面板被脏值污染 */
export const REVIEW_DIMS = ['typo', 'tone', 'fact', 'safety', 'length'];
/** 本地判据追加的维度（不是模型自报的） */
export const LOCAL_DIM_UNSAFE_REWRITE = 'unsafe_rewrite';
/**
 * 「排不上队」的维度（051b）。
 *
 * 与 `unsafe_rewrite` 同类：不是模型自报的，是本地事实。面板看到这一维
 * 就该知道「这条没审过，但照发了」，而不是「这条有问题」。
 */
export const LOCAL_DIM_BUSY = 'busy';
/** 排队等不到执行权时抛的错误码（`host.ts` 的 `reviewTurn` 抛，这里认） */
export const REVIEW_BUSY = 'REVIEW_BUSY';
/**
 * 063：审核模型规格。
 *  · `provider/model`（第一个 `/` 切；`model` 可再含 `/`）
 *  · `model`（provider 空，调用方用当前会话模型的 provider 补）
 *  · 空 / 非法（`/m`、`p/`）→ null
 */
export function parseReviewModel(spec) {
    const raw = String(spec ?? '').trim();
    if (!raw)
        return null;
    const i = raw.indexOf('/');
    if (i < 0)
        return { provider: '', model: raw };
    const provider = raw.slice(0, i).trim();
    const model = raw.slice(i + 1).trim();
    if (!provider || !model)
        return null;
    return { provider, model };
}
/** 各档的行为说明，直接进提示词 */
const MODE_RULES = {
    proofread: '只改错别字、标点、明显病句。语气、结构、信息量一律不动。',
    tone: '可以调整语气让这句话更像真人、更符合人设；不得删减任何信息，不得改变立场。',
    rewrite: '可以调整结构与措辞让表达更清楚；不得删减信息，不得改变立场。',
};
/**
 * 「不许动」清单（三档共用）。
 *
 * 写进提示词只是第一层，真正的保证是 `diffGuard()`——提示词永远是软约束。
 */
const FORBIDDEN_CHANGES = [
    '数字、金额、数量',
    '日期与时间',
    '链接（URL）',
    '@对象',
    '代码块',
    '`<<…>>` 这类标记',
].join('、');
/* ------------------------------------------------------------------ *
 * 跳过判据
 * ------------------------------------------------------------------ */
const HAS_WORD = /[A-Za-z\u3400-\u4DBF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/;
const ONLY_URL = /^(?:https?:\/\/|www\.)\S+$/i;
const ONLY_AT = /^(?:@[^\s@]{1,32}[\s,，、]*)+$/;
/**
 * 这些内容调模型纯属烧钱，而且模型没事可做。
 *
 * 判据都取「去空白之后」的形态，避免 `'  。  '` 这种躲过去。
 */
export function shouldSkip(text) {
    const s = String(text ?? '').trim();
    /** 太短：`嗯` / `好` / `收到` —— 四个字以下没有可审的东西 */
    if (s.length < 4)
        return true;
    /** 纯表情 / 纯标点 / 纯数字：没有任何语言成分 */
    if (!HAS_WORD.test(s))
        return true;
    /** 整条就是一个链接 */
    if (ONLY_URL.test(s))
        return true;
    /** 整条只有 `@某某` */
    if (ONLY_AT.test(s))
        return true;
    return false;
}
/* ------------------------------------------------------------------ *
 * 本地防误改比对
 * ------------------------------------------------------------------ */
const NUM_RE = /\d+(?:[.,]\d+)*/g;
const URL_RE = /https?:\/\/[^\s<>"'）)】]+/gi;
const AT_RE = /@[^\s@，。！？、,:;；]{1,32}/g;
const setOf = (re, s) => new Set(String(s ?? '').match(re) || []);
const sameSet = (a, b) => {
    if (a.size !== b.size)
        return false;
    for (const v of a)
        if (!b.has(v))
            return false;
    return true;
};
/**
 * 改写越界检查（**不信任模型自觉**）。
 *
 * 四条判据，命中任意一条就回退原文：
 *   · 数字序列集合变了（`12 月 14 日` → `12 月 15 日` 是最常见的一类）；
 *   · 链接集合变了；
 *   · `@对象` 集合变了（改 @ 等于改对象）；
 *   · 长度掉到原来的 60% 以下（`rewrite` 档允许大幅重排，不判这条）。
 *
 * 只判「集合相等」不判顺序：模型把 `3 个` 和 `2 个` 换个位置不算越界，
 * 那是措辞调整，不是改事实。
 */
export function diffGuard(before, after, mode = 'tone') {
    const a = String(before ?? '');
    const b = String(after ?? '');
    if (!sameSet(setOf(NUM_RE, a), setOf(NUM_RE, b)))
        return { ok: false, why: '数字变了' };
    if (!sameSet(setOf(URL_RE, a), setOf(URL_RE, b)))
        return { ok: false, why: '链接变了' };
    if (!sameSet(setOf(AT_RE, a), setOf(AT_RE, b)))
        return { ok: false, why: '@对象变了' };
    if (mode !== 'rewrite' && a.length >= 8 && b.length < a.length * 0.6) {
        return { ok: false, why: '删得太多' };
    }
    return { ok: true, why: '' };
}
/* ------------------------------------------------------------------ *
 * proofread 的本地兜底
 * ------------------------------------------------------------------ */
/**
 * 常见错别字表（20 条，全部是**语义唯一**的替换）。
 *
 * 刻意不收「的/得/地」「在/再」这类：它们要看句子成分，规则替换必然误伤
 * （「他跑得快」改成「他跑的地」比不改更糟）。那两类只交给模型；
 * 模型失败时宁可原样发，也不猜。
 */
const TYPO_TABLE = [
    ['做为', '作为'],
    ['既使', '即使'],
    ['按耐不住', '按捺不住'],
    ['再接再励', '再接再厉'],
    ['迫不急待', '迫不及待'],
    ['一如继往', '一如既往'],
    ['不径而走', '不胫而走'],
    ['另人', '令人'],
    ['渡过难关', '度过难关'],
    ['莫明其妙', '莫名其妙'],
    ['谈笑风声', '谈笑风生'],
    ['走头无路', '走投无路'],
    ['自抱自弃', '自暴自弃'],
    ['穿流不息', '川流不息'],
    ['一股作气', '一鼓作气'],
    ['不容质疑', '不容置疑'],
    ['汗流夹背', '汗流浃背'],
    ['变本加利', '变本加厉'],
    ['原形必露', '原形毕露'],
    ['声色具厉', '声色俱厉'],
];
/**
 * 标点归一化：重复标点折叠、中文语境里的半角标点换全角。
 *
 * 只动「明显是笔误」的形态。`...` 与 `……` 都留（两种都有人用），
 * 半角括号也不动（代码、版本号里常见）。
 */
export function localProofread(text) {
    let s = String(text ?? '');
    for (const [from, to] of TYPO_TABLE)
        s = s.split(from).join(to);
    /** 重复标点：`！！` → `！`，`。。。` → `。` */
    s = s.replace(/([，。！？；：、])\1+/g, '$1');
    s = s.replace(/([!?])\1+/g, (m, ch) => (ch === '!' ? '！' : '？'));
    /** 中文之间的半角逗号 / 问号 / 感叹号 */
    s = s.replace(/([\u4E00-\u9FFF])\s*,\s*(?=[\u4E00-\u9FFF])/g, '$1，');
    s = s.replace(/([\u4E00-\u9FFF])\s*\?(?=[\u4E00-\u9FFF]?)/g, '$1？');
    s = s.replace(/([\u4E00-\u9FFF])\s*!(?=[\u4E00-\u9FFF]?)/g, '$1！');
    return s;
}
/* ------------------------------------------------------------------ *
 * 提示词
 * ------------------------------------------------------------------ */
/**
 * 固定 JSON 输出。
 *
 * **解析失败就是失败**（走 §D 分档），不许「猜一段文本当 after」——
 * 猜出来的文本没有任何约束，比不审更危险。
 *
 * 标题刻意**不用 `【】`**：那是「注入到对话上下文的块」的标记，会进
 * `inject-heads.js` 的三张表并被出站清洗认领；这段提示词只发给审核模型，
 * 从不出现在要发出去的正文里，用普通冒号更准确。
 */
export function buildPrompt(text, mode) {
    const rule = MODE_RULES[mode] || MODE_RULES.tone;
    return [
        '你在做发送前审核：下面这段话马上要发到 QQ 上，请判断要不要改。',
        `本档要求：${rule}`,
        `绝对不许动：${FORBIDDEN_CHANGES}。不得新增事实，不得替说话人表态。`,
        '如果不需要改，verdict 用 pass，text 原样返回（一个字都别动）。',
        '只输出一个 JSON 对象，不要解释、不要代码块、不要前后缀：',
        '{"verdict":"pass|fix","text":"改后的全文","dims":["typo","tone","fact","safety","length"],"reason":"一句话"}',
        'dims 只填真正命中的维度，没有就给空数组。',
        '原文如下：',
        String(text ?? ''),
    ].join('\n');
}
/**
 * 从模型输出里抠 JSON。
 *
 * 模型偶尔会在前后加一句「好的」，所以先整体试，再退到第一个 `{…}`。
 * 两个都失败就是 `bad_json`。
 */
export function parseReviewJson(raw) {
    const s = String(raw ?? '').trim();
    if (!s)
        return null;
    const tryParse = (t) => {
        try {
            const v = JSON.parse(t);
            return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
        }
        catch {
            return null;
        }
    };
    const direct = tryParse(s);
    if (direct)
        return direct;
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start >= 0 && end > start)
        return tryParse(s.slice(start, end + 1));
    return null;
}
/* ------------------------------------------------------------------ *
 * 观测数据层：review-log.json（环形 200）
 * ------------------------------------------------------------------ */
/**
 * 环形追加：返回**新数组**（不原地改，方便测试与并发读）。
 *
 * 抽成纯函数是为了 T18 能直接数——埋进 `createReviewLog` 里就只能靠
 * 「写 205 条再看文件」，一旦哪里抛错就说不清是环形错了还是落盘错了。
 */
export function reviewLogAppend(list, entry, max = REVIEW_LOG_MAX) {
    const arr = Array.isArray(list) ? list.slice() : [];
    arr.push(entry);
    const cap = Math.max(1, Number(max) || REVIEW_LOG_MAX);
    return arr.length > cap ? arr.slice(arr.length - cap) : arr;
}
const clipText = (s) => {
    const t = String(s ?? '');
    return t.length > REVIEW_TEXT_CLIP ? `${t.slice(0, REVIEW_TEXT_CLIP)}…` : t;
};
/**
 * `review-log.json` 的落盘层。
 *
 * 与路由分开（`createReviewRoutes` 只读它），是为了 T17 能拿一个假 store 测
 * 「放行真的发出去 + 幂等」，不必起宿主。
 */
export function createReviewLog({ dirOf, max = REVIEW_LOG_MAX, now = () => Date.now(), log = null } = {}) {
    const fileOf = () => join(String(dirOf?.() ?? ''), 'review-log.json');
    function read() {
        const file = fileOf();
        try {
            if (!existsSync(file))
                return [];
            const parsed = JSON.parse(readFileSync(file, 'utf8'));
            return Array.isArray(parsed) ? parsed : [];
        }
        catch (e) {
            /**
             * 读坏了不能连带把整条链路搞哑：审核本身照跑，只是没有历史。
             * 这里只 warn 一句，**不**清空文件（留证据比自愈重要）。
             */
            log?.warn?.(`review-log 读不出来（${e?.message ?? e}），本轮按空历史处理`);
            return [];
        }
    }
    function save(list) {
        const file = fileOf();
        try {
            mkdirSync(dirname(file), { recursive: true });
            writeJsonAtomic(file, list, { indent: 0 });
            return true;
        }
        catch (e) {
            log?.warn?.(`review-log 写不进去（${e?.message ?? e}）`);
            return false;
        }
    }
    function append(entry) {
        const row = {
            id: String(entry?.id || randomUUID()),
            at: Number(entry?.at) || now(),
            scene: String(entry?.scene ?? ''),
            chatId: String(entry?.chatId ?? ''),
            mode: String(entry?.mode ?? ''),
            decision: String(entry?.decision ?? ''),
            before: clipText(entry?.before),
            after: clipText(entry?.after),
            dims: Array.isArray(entry?.dims) ? entry.dims.map((d) => String(d)).slice(0, 8) : [],
            reason: String(entry?.reason ?? '').slice(0, 200),
            ms: Math.max(0, Math.round(Number(entry?.ms) || 0)),
            tokens: Math.max(0, Math.round(Number(entry?.tokens) || 0)),
            degraded: entry?.degraded === true,
        };
        save(reviewLogAppend(read(), row, max));
        return row;
    }
    function get(id) {
        const key = String(id ?? '');
        if (!key)
            return null;
        return read().find((r) => String(r?.id ?? '') === key) || null;
    }
    /** 就地更新一条（`release` 用）。找不到返回 null */
    function update(id, patch) {
        const key = String(id ?? '');
        const list = read();
        const i = list.findIndex((r) => String(r?.id ?? '') === key);
        if (i < 0)
            return null;
        const next = { ...list[i], ...(patch || {}) };
        list[i] = next;
        save(list);
        return next;
    }
    /**
     * 清空日志（052 面板页头的「清空日志」）。返回被删掉的条数。
     *
     * 为什么必须有这个入口：`review-log.json` 里是**全部外发正文的本地副本，
     * 含私聊**。只增不减等于把这些正文永久留在磁盘上，面板必须给一个明确的删除口。
     *
     * 读坏了也要能清：`read()` 对坏文件返回 `[]`，这里照样 `save([])` 覆盖，
     * 于是 `removed` 是 0 但文件被重置——「主人要求删」优先于「留证据」。
     */
    function clear() {
        const n = read().length;
        save([]);
        return n;
    }
    return { fileOf, read, append, get, update, clear };
}
/* ------------------------------------------------------------------ *
 * 三条路由的纯逻辑（052 面板直接消费）
 * ------------------------------------------------------------------ */
/**
 * 把 `GET /review/log`、`POST /review/release`、`POST /review/clear` 的逻辑抽出来。
 *
 * 不埋在 `api.route` 的闭包里，理由和 `reviewLogAppend` 一样：**要能测**。
 * T17 需要「造一条 blocked 记录 → 调 release → 假 channel 收到原文 → 再点一次
 * 返回 ok:false」，闭包里做这件事只能起宿主。
 *
 * @param {object} o
 * @param {object} o.store  `createReviewLog()` 的产物（只要 read/get/update/clear）
 * @param {(o:{scene:string,target:string,text:string})=>Promise<any>} o.send
 * @param {() => number} [o.now]
 */
export function createReviewRoutes({ store, send, now = () => Date.now() } = {}) {
    /** 倒序（新的在前），`limit` 夹在 1–200 */
    function list({ limit = 50 } = {}) {
        const n = Math.min(REVIEW_LOG_MAX, Math.max(1, Math.round(Number(limit) || 50)));
        const all = store.read();
        const items = all
            .slice()
            .sort((a, b) => (Number(b?.at) || 0) - (Number(a?.at) || 0))
            .slice(0, n);
        return { ok: true, items };
    }
    /**
     * 一键放行：**把被拦下的原文真发出去**。
     *
     * 只认 `decision === 'blocked'` 的记录——`fixed` / `pass` / `skipped` 放行
     * 没有任何语义（那几种本来就没被拦）。`released` 过的再点一次返回
     * `ok:false`（幂等），否则同一条会被群发两遍。
     */
    async function release({ id } = {}) {
        const rec = store.get(id);
        if (!rec)
            return { status: 404, ok: false, reason: 'not_found', message: '没有这条记录（可能已被环形淘汰）' };
        if (rec.decision === 'released')
            return { status: 200, ok: false, reason: 'already_released', message: '这条已经放行过了' };
        if (rec.decision !== 'blocked')
            return { status: 200, ok: false, reason: 'not_blocked', message: '这条不是被拦下的，没有放行的语义' };
        const target = String(rec.chatId ?? '');
        if (!target)
            return { status: 200, ok: false, reason: 'no_target', message: '这条没记下发给谁，放行不了' };
        if (typeof send !== 'function')
            return { status: 500, ok: false, reason: 'no_channel', message: '发送通道不可用' };
        let r;
        try {
            r = await send({ scene: String(rec.scene ?? 'c2c'), target, text: String(rec.before ?? '') });
        }
        catch (e) {
            return { status: 200, ok: false, reason: 'send_failed', message: `发送失败：${e?.message ?? e}` };
        }
        if (r?.ok === false) {
            return { status: 200, ok: false, reason: 'send_failed', message: String(r?.message || '发送失败') };
        }
        store.update(rec.id, { decision: 'released', releasedAt: now() });
        return { status: 200, ok: true, id: rec.id };
    }
    /**
     * 清空日志（面板页头的「清空日志」，二次确认在前端做）。
     *
     * **幂等**：空日志、读坏的文件都返回 `{ ok:true, removed:0 }`，绝不抛错——
     * 「点一下没反应」比「点一下 500」更让人以为面板坏了。
     * 只清 `review-log.json`，**不碰配置**（T7 守这一条）。
     */
    function clear() {
        const removed = Number(store?.clear?.() ?? 0);
        return { ok: true, removed: Number.isFinite(removed) && removed > 0 ? Math.round(removed) : 0 };
    }
    return { list, release, clear };
}
/* ------------------------------------------------------------------ *
 * 审核轮串行队列（051b）
 * ------------------------------------------------------------------ */
/**
 * 审核轮的串行队列：**前一轮审完才开下一轮，等不到就按「忙」降级**。
 *
 * ## 为什么需要它
 *
 * `turns.run` 对**同一会话并发是抛 `busy`，不是排队**（`turn.ts:581`），而
 * 所有审核共用 `system:review` 一个会话。两条外发文本在审核窗口（1–3 s）
 * 内重叠时，第二条直接失败 → 失败在 `tone` 档就是「拦下不发」→ **那条回复
 * 被静默吞掉**（051 验收退回项 ④，已最小复现）。
 *
 * ## 语义（主人 2026-12-14 裁定的 A+B）
 *
 * · **A 排队**：每次 `acquire()` 接在链尾，前一轮 `release()` 之后才轮到它；
 * · **B 忙即直发**：等待**有上限**（`waitMs`），等不到抛 `REVIEW_BUSY`，
 *   由 `review()` 归到 `skipped` 降级直发——资源类失败不该变哑巴；
 * · **超时预算不含排队**：队列只管排队，`timeoutMs` 由调用方在**拿到执行权
 *   之后**才传给模型回合。
 *
 * ## 两处必须小心的地方
 *
 * 1. **链要吞掉拒绝**：`tail` 永远是「已收尾」的 promise，否则一次失败会让
 *    后面每一次审核都跟着挂。
 * 2. **等超时也要放门**：没拿到执行权就抛错时，必须 `release()` 自己的门，
 *    否则后面全部堵在这道门上（比丢一条消息更糟）。
 */
export function createReviewQueue() {
    /** 链尾。`prev.then(() => mine)`：既等上一轮跑完，也等这一轮放行 */
    let tail = Promise.resolve();
    /**
     * 申请执行权。**成功返回释放函数**（调用方必须在 `finally` 里调）。
     *
     * @param waitMs 最多等多久（`host.ts` 传 `max(200, timeoutMs / 2)`）
     */
    function acquire(waitMs) {
        const prev = tail;
        let release;
        const mine = new Promise((res) => { release = res; });
        tail = prev.then(() => mine).catch(() => { });
        return new Promise((resolve, reject) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (settled)
                    return;
                settled = true;
                /** 没拿到执行权，但门已经排进链里了，必须自己放掉 */
                release();
                reject(Object.assign(new Error('审核排队超时'), { code: REVIEW_BUSY }));
            }, Math.max(1, Math.round(Number(waitMs) || 1)));
            prev.then(() => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                resolve(release);
            });
        });
    }
    return { acquire };
}
/* ------------------------------------------------------------------ *
 * 审核器
 * ------------------------------------------------------------------ */
const num = (v, fallback, lo, hi) => {
    const n = Number(v);
    if (!Number.isFinite(n))
        return fallback;
    return Math.min(hi, Math.max(lo, Math.round(n)));
};
/**
 * 建一个审核器。
 *
 * @param {object} o
 * @param {(prompt:string, opts:{timeoutMs:number})=>Promise<string>} o.runTurn
 *   模型回合（宿主注入 `systemTurn` 的包装，且**必须是 noTools 轮**）
 * @param {() => object} [o.cfg]        现读 `cfg.review`（不烤死，改配置下一轮生效）
 * @param {object|null} [o.quota]       `{ charge(o) }`
 * @param {object|null} [o.log]         `{ warn, info }`
 * @param {object|null} [o.store]       `createReviewLog()` 的产物；null 则不落盘
 * @param {() => number} [o.now]
 * @param {boolean} [o.waitsForStart]   `runTurn` 那层会不会先排队。默认 `false`
 *   ＝**调用即起算**（所有既有调用点与测试的路径）；`host.ts` 的 `reviewTurn`
 *   在 `turns.run` 之前要排 `reviewQueue`，所以它声明 `true`，超时预算从
 *   拿到执行权（`onStart`）那刻起算（051c）。
 */
export function createReviewer({ runTurn, cfg = () => ({}), quota = null, log = null, store = null, now = () => Date.now(), waitsForStart = false } = {}) {
    if (typeof runTurn !== 'function')
        throw new TypeError('createReviewer 缺 runTurn');
    /**
     * 连续失败计数。
     *
     * 只有「模型这一侧失败」（超时 / 抛错 / JSON 不合法）才加；`pass` / `fixed`
     * 清零。配额超限**不算失败**——那不是模型的问题，算进去会让降级提前触发。
     */
    let failStreak = 0;
    const modeOf = (conf, humanAuthored) => {
        /** 主人自己在面板写的话：强制降级成 proofread，只改错别字 */
        if (humanAuthored === true)
            return 'proofread';
        const m = String(conf?.mode ?? '').trim();
        return REVIEW_MODES.includes(m) ? m : 'tone';
    };
    const dimsOf = (raw) => {
        const list = Array.isArray(raw) ? raw : [];
        const out = [];
        for (const d of list) {
            const s = String(d ?? '').trim();
            if (REVIEW_DIMS.includes(s) && !out.includes(s))
                out.push(s);
            if (out.length >= 5)
                break;
        }
        return out;
    };
    async function review({ text, scene = 'c2c', chatId = '', humanAuthored = false } = {}) {
        const t0 = now();
        const conf = cfg() || {};
        const before = String(text ?? '');
        const base = { before, after: before, mode: '', dims: [], reason: '', tokens: 0, scene, chatId, degraded: false };
        const finish = (o) => {
            const out = { ...base, ...o, ms: Math.max(0, Math.round(now() - t0)) };
            /**
             * 只落**有意义**的记录：`pass` 与 `skipped` 每轮都会发生，
             * 全写进 200 条环形等于把真正要看的东西挤掉。`degraded` 例外——
             * 降级直发必须留痕，否则「她忽然不审了」没人查得到。
             */
            const worth = out.decision !== 'pass' && out.decision !== 'skipped';
            if (store && (worth || out.degraded === true)) {
                try {
                    const row = store.append({ ...out, at: now() });
                    out.id = row?.id;
                }
                catch (e) {
                    log?.warn?.(`review-log 落盘失败：${e?.message ?? e}`);
                }
            }
            if (out.decision === 'blocked')
                log?.warn?.(`发送前审核拦下（${out.mode}/${out.reason}）：${before.slice(0, 40)}`);
            if (out.degraded === true)
                log?.warn?.(`发送前审核连续失败 ${failStreak} 次，已按配置降级`);
            return out;
        };
        /** 失败分档：这是「不能变哑巴」与「不发错话」两条要求的分界点 */
        const fail = (kind, mode) => {
            failStreak += 1;
            const degraded = failStreak >= 3;
            const policy = conf?.onRepeatedFailure === 'passthrough' ? 'passthrough' : 'block';
            if (mode === 'proofread') {
                /** proofread 档：走本地兜底**照发**——这一档的语义就是「只改错别字」，改不了也得发 */
                return finish({ decision: 'fallback', mode, after: localProofread(before), reason: kind, degraded });
            }
            if (degraded && policy === 'passthrough') {
                return finish({ decision: 'pass', mode, reason: `${kind}（连续失败 ${failStreak} 次，已降级直发）`, degraded });
            }
            return finish({ decision: 'blocked', mode, reason: kind, degraded });
        };
        if (conf?.enabled === false)
            return finish({ decision: 'skipped', mode: modeOf(conf, humanAuthored), reason: 'disabled' });
        const mode = modeOf(conf, humanAuthored);
        const scopes = conf?.scopes && typeof conf.scopes === 'object' ? conf.scopes : {};
        /** 按场景关：`scopes.group=false` 就是「群里不审」 */
        if (scopes[scene] === false)
            return finish({ decision: 'skipped', mode, reason: 'scope_off' });
        if (shouldSkip(before))
            return finish({ decision: 'skipped', mode, reason: 'nothing_to_review' });
        const maxInputChars = num(conf?.maxInputChars, 2000, 200, 20000);
        /**
         * 超长**不截断再审**：截断之后模型看到的是半句话，判出来的语气与事实
         * 都是错的。宁可不审（原样发），也不带着错的判断去改。
         */
        if (before.length > maxInputChars)
            return finish({ decision: 'skipped', mode, dims: ['length'], reason: 'too_long' });
        if (quota && typeof quota.charge === 'function') {
            let q;
            try {
                q = quota.charge({ feature: 'review', per: 'chat', id: String(chatId ?? '') });
            }
            catch (e) {
                /** 配额系统自己出毛病不能堵死对话（与 `quota.js` 的口径一致） */
                log?.warn?.(`review 配额检查失败，按放行处理：${e?.message ?? e}`);
                q = { ok: true };
            }
            if (q?.ok === false) {
                /**
                 * **降级直发**：额度用完的那一刻她不能变哑巴，用户也看不到「为什么」。
                 * 这里记一条 `quota_exceeded`，面板上能看出「今天审核额度用光了」。
                 */
                return finish({ decision: 'quota_exceeded', mode, reason: 'quota' });
            }
        }
        const timeoutMs = num(conf?.timeoutMs, 4000, 1000, 30000);
        let raw;
        try {
            raw = await runWithTimeout(runTurn, buildPrompt(before, mode), timeoutMs, waitsForStart);
        }
        catch (e) {
            /**
             * **资源类失败**：`busy` 的意思是「审核排不上队」，不是「这话有问题」。
             * 与「配额超限降级直发」同一逻辑——排不上队就直发并记维度，绝不拦下。
             *
             * 这一档必须放在 `REVIEW_TIMEOUT` 判定**之前**：`REVIEW_BUSY` 一旦被归成
             * `timeout` / `model_error`，`tone` 档就会拦下，又回到「并发吞消息」的老路。
             * 两种形状都认：队列自己抛的 `code`，以及 `turns.run` 直接抛的 `kind`。
             *
             * 三档一致（`proofread` 也不走本地兜底）：**没审就是没审**，别假装审过。
             */
            if (e?.code === REVIEW_BUSY || e?.kind === 'busy') {
                return finish({ decision: 'skipped', mode, dims: [LOCAL_DIM_BUSY], reason: 'busy' });
            }
            return fail(e?.code === 'REVIEW_TIMEOUT' ? 'timeout' : 'model_error', mode);
        }
        const obj = parseReviewJson(raw);
        if (!obj)
            return fail('bad_json', mode);
        const verdict = obj.verdict === 'fix' ? 'fix' : (obj.verdict === 'pass' ? 'pass' : '');
        if (!verdict)
            return fail('bad_json', mode);
        const dims = dimsOf(obj.dims);
        const reason = String(obj.reason ?? '').slice(0, 200);
        if (verdict === 'pass') {
            failStreak = 0;
            return finish({ decision: 'pass', mode, dims, reason });
        }
        const after = String(obj.text ?? '');
        if (!after.trim())
            return fail('bad_json', mode);
        const guard = diffGuard(before, after, mode);
        if (!guard.ok) {
            /**
             * 越界就回退原文，`decision` 仍是 `fixed`（模型确实改过）但**不采用**。
             * 次数落日志——这是回头调提示词的唯一信号。
             */
            return finish({
                decision: 'fixed', mode, after: before,
                dims: [...dims, LOCAL_DIM_UNSAFE_REWRITE],
                reason: `改写越界（${guard.why}），已回退原话`,
            });
        }
        failStreak = 0;
        if (after === before)
            return finish({ decision: 'pass', mode, dims, reason: reason || '无需改动' });
        return finish({ decision: 'fixed', mode, after, dims, reason });
    }
    return { review };
}
/**
 * 跑一次模型回合，超时预算**不含排队时间**（051c）。
 *
 * ## 起算点
 *
 * `waitsForStart` 是显式声明的「我这层会不会先排队」，不是从 `runTurn` 上
 * 偷看出来的——函数对象上挂标记读不出「这个实现到底调不调 `onStart`」：
 *
 * · `false`（默认，所有既有调用点）→ **调用即起算**，行为与改前一致；
 * · `true`（只有 `host.ts` 的 `reviewTurn` 这么声明）→ **等 `onStart()`**，
 *   从拿到执行权那刻起算。排队时间白吃模型预算的根因就在这里。
 *
 * ## 为什么不用 `AbortSignal` 的 timeout 工厂
 *
 * 它**创建即起算**（排队也吃预算），且它的定时器是 **unref** 的——进程在别处
 * 没有活时事件循环会先散掉，abort 永不触发，这一轮就悬在那里（051 实测过）。
 * 所以改成 `AbortController` + 本地 ref 住的 `setTimeout`，`ctrl.signal` 照旧
 * 传给 `runTurn`（契约不变）。
 *
 * ## 两个定时器
 *
 * · `budgetTimer`：模型预算 `timeoutMs`，从 `onStart`（或调用时刻）起算；
 * · `guardTimer`：**兜底**，只在 `waitsForStart` 时用，从调用时刻起算
 *   `timeoutMs * 2`（≥ 排队上限 `timeoutMs/2` + 模型预算 `timeoutMs`）。
 *   调用方要是永远不调 `onStart`（它自己 bug），不能悬死。
 *
 * `onStart` 一到就清兜底、换预算定时器；两个定时器都在 `finally` 清。
 * `p.catch` 保留：超时后晚到的拒绝不许变成 unhandled。
 */
async function runWithTimeout(runTurn, prompt, timeoutMs, waitsForStart = false) {
    const ctrl = new AbortController();
    let budgetTimer = null;
    let guardTimer = null;
    let armed = false;
    /** 超时拒绝的唯一出口：预算定时器与兜底定时器都从这里出去 */
    let fire = (_msg) => { };
    const timedOut = new Promise((_, reject) => {
        fire = (msg) => reject(Object.assign(new Error(msg), { code: 'REVIEW_TIMEOUT' }));
    });
    const arm = () => {
        if (armed)
            return;
        armed = true;
        /** 拿到执行权了，兜底就没意义了 */
        if (guardTimer) {
            clearTimeout(guardTimer);
            guardTimer = null;
        }
        budgetTimer = setTimeout(() => {
            /** 先中止（让认 signal 的实现有机会收尾），再自己拒——不能只靠 abort */
            ctrl.abort();
            fire(`审核超时（${timeoutMs}ms）`);
        }, timeoutMs);
    };
    const p = Promise.resolve().then(() => runTurn(prompt, {
        timeoutMs,
        signal: ctrl.signal,
        onStart: arm,
    }));
    /** 先挂一个空 catch：race 超时之后这条 promise 可能才拒绝，不挂就是 unhandled */
    p.catch(() => { });
    if (waitsForStart) {
        guardTimer = setTimeout(() => fire(`审核排队后仍无响应（${timeoutMs * 2}ms）`), timeoutMs * 2);
    }
    else {
        arm();
    }
    try {
        return await Promise.race([p, timedOut]);
    }
    finally {
        if (budgetTimer)
            clearTimeout(budgetTimer);
        if (guardTimer)
            clearTimeout(guardTimer);
    }
}
