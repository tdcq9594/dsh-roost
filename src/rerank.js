/**
 * 重排候选（Reranker）——对齐 aurabot 记忆页的「重排候选（可选）」。
 *
 * ## 为什么要重排
 *
 * 召回是 RRF 名次融合：哪一路排前面就算赢，但它**不知道这句话跟内容到底
 * 有多贴**。典型翻车是「短句 + 同一个人名」：三路各推一条，融合后的第一名
 * 可能只是恰好在那一路排第一。
 *
 * 重排就是拿 query 和候选正文再算一次相关性，按「原名次 + 相关性」混排。
 *
 * ## 两种模式（有向量优先）
 *
 *   · vector：配置了 embedding 就用余弦相似度（语义级，能认出「搬家」≈「换住处」）
 *   · rule  ：没配向量就退化成确定性规则——字符二元组命中率 + 时间新鲜度
 *
 * 规则模式**不调模型**，所以它是可测的、每轮零成本的；但它只看字面，
 * 语义改口抓不到。面板上要写清楚这个区别，不能让人以为「开了就是语义重排」。
 *
 * ## 默认关
 *
 * 重排会改变注入顺序，等于改变她「先想起什么」。默认关着，
 * 升级前后召回结果逐字一致。
 */
const DAY_MS = 86_400_000;
/**
 * 失败退避的默认时长（分钟）。
 *
 * 为什么要退避：本地模型没装好 / onnx 加载失败 / embedding 服务挂了，抛错是
 * **确定性**的——每一轮召回都再试一次、再抛一次、再回落一次，白付一次失败开销，
 * 而面板上看起来「重排开着」，实际一直悄悄走规则。
 */
export const RERANK_BACKOFF_DEFAULT_MIN = 5;
/**
 * 失败退避：`mode → { until, ref }`。
 *
 * `until` 是解禁时间戳（毫秒）；`ref` 是**当时失败的那个实例**
 * （`localReranker` / `embedder`）。
 *
 * 为什么带上实例：失败是**某个模型句柄**的属性，不是「local 这种模式」的属性。
 * 换了一个实例（模型重载、用户改了向量端点、测试里新建的桩）就是一次新的机会，
 * 不该被上一个实例的失败牵连。只用 `mode` 做键的话，同一进程里先失败的实例
 * 会把后一个正常实例一起压住——`test/rerank.test.js` 就是这种写法（每个用例
 * 新建一个桩），会被上一条用例的失败污染。
 *
 * 不落盘：重启即清，符合「运行期状态不新增持久文件」的既有约定。
 */
const backoffUntil = new Map();
/** 该模式还要等多久（毫秒）；0 = 没在退避。热路径：一次 Map.get + 一次比较 */
function backoffLeft(mode, ref, now) {
    const b = backoffUntil.get(mode);
    if (!b)
        return 0;
    /**
     * 过期就当作没退避，但**不在这里删**：删掉的时机只有「成功」那一处，
     * 这样「成功有没有清零」才是可观察的（见 `rerankBackoffSnapshot`）。
     * 表最多两个键（模式数固定），过期条目不会攒成泄漏。
     */
    if (b.until <= now)
        return 0;
    if (b.ref !== ref)
        return 0;
    return b.until - now;
}
/**
 * 仅供测试 / 诊断：退避表快照（**含已经过期但没被删掉的条目**）。
 *
 * 为什么要能看见过期条目：退避判断按时间戳做，过期条目不改变任何对外行为，
 * 所以「成功时忘了 delete」只能从表里看出来——它会让一个已经没用的条目
 * 一直挂着，也会掩盖「成功分支根本没走到」这种回归。不要在召回热路径里调它。
 */
export function rerankBackoffSnapshot() {
    return [...backoffUntil].map(([mode, b]) => ({ mode, until: b.until }));
}
export const RERANK_DEFAULTS = Object.freeze({
    enabled: false,
    /** 相关性在最终分里占多少；剩下给原名次 */
    weight: 0.6,
    /** 配了向量就用向量，配了但算不出来会回落规则 */
    useVector: true,
    /**
     * 某种模式失败后，多少分钟内不再尝试它（0 = 不退避）。
     * 本地 / 向量各自独立计时；成功一次立刻清掉。
     */
    backoffMin: RERANK_BACKOFF_DEFAULT_MIN,
});
/** 字符二元组（与 memory.js 的 bigramsOf 同一套思路，避免两处口径不一致） */
function bigramsOf(text) {
    const s = String(text ?? '').replace(/\s+/g, '');
    const out = new Set();
    for (let i = 0; i + 1 < s.length; i += 1)
        out.add(s.slice(i, i + 2));
    if (!out.size && s)
        out.add(s);
    return out;
}
/** query 的二元组有多少比例出现在正文里（0–1） */
export function keywordScore(query, text) {
    const q = bigramsOf(query);
    if (!q.size)
        return 0;
    const t = bigramsOf(text);
    if (!t.size)
        return 0;
    let hit = 0;
    for (const g of q)
        if (t.has(g))
            hit += 1;
    return hit / q.size;
}
/** 时间新鲜度：今天 1，7 天前 0.5，30 天前 ~0.19 */
export function freshness(at, now = Date.now()) {
    const t = Number(at) || 0;
    if (!t)
        return 0.3;
    const days = Math.max(0, (now - t) / DAY_MS);
    return 1 / (1 + days / 7);
}
/**
 * 余弦相似度。
 *
 * **必须接受 `Float32Array`**：本地 ONNX 出来的向量是 Float32Array，
 * 用 `Array.isArray` 判会一律返回 0——重排静默失效，永远回落规则。
 * 只要求"有 length、能按下标取"，普通数组和 typed array 都过。
 */
const cosine = (a, b) => {
    if (!a || !b || typeof a.length !== 'number' || typeof b.length !== 'number' || a.length !== b.length)
        return 0;
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i += 1) {
        dot += a[i] * b[i];
        na += a[i] * a[i];
        nb += b[i] * b[i];
    }
    if (!na || !nb)
        return 0;
    return dot / Math.sqrt(na * nb);
};
/** 按「原名次 + 相关性」混排；同分保留原顺序（稳定） */
function mix(hits, rel, weight) {
    const w = Math.max(0, Math.min(1, Number(weight) || 0));
    return hits
        .map((h, i) => ({
        h, i,
        final: (1 - w) * (1 / (i + 1)) + w * (Number(rel[i]) || 0),
    }))
        .sort((a, b) => b.final - a.final || a.i - b.i)
        .map((x) => x.h);
}
/**
 * 规则重排（纯函数，导出给测试）。
 * @param {string} query
 * @param {Array<{text?:string,digest?:string,at?:number}>} hits
 */
export function ruleRerank(query, hits, { now = Date.now(), weight = RERANK_DEFAULTS.weight } = {}) {
    const list = Array.isArray(hits) ? hits : [];
    if (list.length < 2)
        return list.slice();
    /** 没有检索词就没有相关性信号，别拿新鲜度瞎排（那会变成按时间重排） */
    if (!String(query ?? '').trim())
        return list.slice();
    const rel = list.map((h) => {
        const text = String(h?.text ?? h?.digest ?? '');
        /** 关键词占七成、新鲜度三成：宁可按内容相关，也不要把旧的全压下去 */
        return 0.7 * keywordScore(query, text) + 0.3 * freshness(h?.at, now);
    });
    return mix(list, rel, weight);
}
/**
 * 向量重排。embedder 没配 / 算不出来返回 null，让调用方回落规则。
 * @param {{enabled?:Function, one?:Function, many?:Function}} embedder
 */
export async function vectorRerank(query, hits, { embedder, weight = RERANK_DEFAULTS.weight } = {}) {
    const list = Array.isArray(hits) ? hits : [];
    if (list.length < 2 || !embedder || typeof embedder.many !== 'function')
        return null;
    if (typeof embedder.enabled === 'function' && !embedder.enabled())
        return null;
    const texts = list.map((h) => String(h?.text ?? h?.digest ?? '').slice(0, 800));
    const qv = await embedder.one(String(query ?? ''));
    /** 同 cosine：本地 embedder 返回 Float32Array，别用 Array.isArray 判 */
    if (!qv || typeof qv.length !== 'number' || !qv.length)
        return null;
    const vecs = await embedder.many(texts);
    if (!vecs || typeof vecs.length !== 'number' || vecs.length !== texts.length)
        return null;
    const rel = vecs.map((v) => Math.max(0, cosine(qv, v)));
    return mix(list, rel, weight);
}
/**
 * 本地 cross-encoder 重排。复用 embedding 那套 onnxruntime-node + tokenizers，
 * pair(query, doc) 直接打相关性分——比向量余弦准（它看的是两段的关系）。
 * 模型没装好 / 算不出来返回 null，让调用方回落向量或规则。
 * @param {{ready?:Function, score?:Function}} localReranker
 */
export async function localRerank(query, hits, { localReranker, weight = RERANK_DEFAULTS.weight } = {}) {
    const list = Array.isArray(hits) ? hits : [];
    if (list.length < 2 || !localReranker || typeof localReranker.score !== 'function')
        return null;
    if (typeof localReranker.ready === 'function' && !localReranker.ready())
        return null;
    const texts = list.map((h) => String(h?.text ?? h?.digest ?? '').slice(0, 2000));
    const scores = await localReranker.score(String(query ?? ''), texts);
    if (!Array.isArray(scores) || scores.length !== texts.length)
        return null;
    return mix(list, scores, weight);
}
/**
 * 统一入口：关着就原样返回，开着按可用能力选模式。
 * 优先级：本地 cross-encoder（最准）→ 向量 → 规则。
 *
 * 某种模式失败一次就退避 `backoffMin` 分钟（本地 / 向量各自独立计时），
 * 退避期内直接跳到下一优先级；成功一次立刻清掉该模式的退避。
 *
 * @returns {{hits:Array, mode:'off'|'rule'|'vector'|'local', backoff?:{local?:number,vector?:number}}}
 */
export async function rerankHits(query, hits, { cfg = {}, embedder = null, localReranker = null, now = Date.now(), log = null } = {}) {
    const c = { ...RERANK_DEFAULTS, ...(cfg?.recall?.rerank || {}) };
    const list = Array.isArray(hits) ? hits : [];
    /**
     * `useLocal: true` 本身就是"我要重排"的明确意图——面板文案也是这么写的
     * （装好模型开本地重排开关就生效）。不能要求用户再开一个 enabled 总闸，
     * 否则只开 useLocal 会静默不生效，面板却说已经开了。
     */
    const enabled = c.enabled === true || c.useLocal === true;
    if (!enabled || list.length < 2)
        return { hits: list, mode: 'off' };
    const backoffMs = Math.max(0, Number(c.backoffMin ?? RERANK_BACKOFF_DEFAULT_MIN) || 0) * 60_000;
    /** 退避可见性：剩余毫秒，只在非零时出现（既有调用方只读 hits / mode） */
    const seen = () => {
        const out = {};
        for (const mode of ['local', 'vector']) {
            const left = backoffLeft(mode, mode === 'local' ? localReranker : embedder, now);
            if (left)
                out[mode] = left;
        }
        return Object.keys(out).length ? out : undefined;
    };
    const ret = (out, mode) => {
        const r = { hits: out, mode };
        const left = seen();
        if (left)
            r.backoff = left;
        return r;
    };
    const arm = (mode, ref, err) => {
        if (!backoffMs)
            return;
        backoffUntil.set(mode, { until: now + backoffMs, ref });
        /** 只打一次；`log` 没传就静默，日志本身也绝不许把召回带崩 */
        if (typeof log === 'function') {
            try {
                log(`重排（${mode}）失败，退避 ${Math.round(backoffMs / 60_000)} 分钟：${err?.message || err}`);
            }
            catch { /* 忽略 */ }
        }
    };
    /** 本地 cross-encoder 优先：配了模型就用，没装/算不出来/退避中安静回落 */
    if (c.useLocal === true && !backoffLeft('local', localReranker, now)) {
        try {
            const out = await localRerank(query, list, { localReranker, weight: c.weight });
            if (out) {
                backoffUntil.delete('local');
                return ret(out, 'local');
            }
        }
        catch (err) {
            /* 本地模型抖了就退避 + 回落，别让召回整轮失败 */
            arm('local', localReranker, err);
        }
    }
    if (c.useVector !== false && !backoffLeft('vector', embedder, now)) {
        try {
            const out = await vectorRerank(query, list, { embedder, weight: c.weight });
            if (out) {
                backoffUntil.delete('vector');
                return ret(out, 'vector');
            }
        }
        catch (err) {
            /* 向量服务抖了就退避 + 回落规则 */
            arm('vector', embedder, err);
        }
    }
    return ret(ruleRerank(query, list, { now, weight: c.weight }), 'rule');
}
