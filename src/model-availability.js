/**
 * 模型可用性探测与暂停调用（U03）
 * ================================
 *
 * 问题：模型服务不可用、没配模型、或凭据失效时，宿主每一轮入站 / 后台轮
 * 仍然照常建会话、`turns.run` 发请求，然后失败——每轮重复失败、日志刷屏。
 *
 * 口径对齐 aurabot V2 `src/core/llm/availability.ts`：
 *   · catalog：30 秒缓存（并发去重），只对同时暴露 `listProviders` /
 *     `listModels` 的宿主启用；每个 provider 的 `listModels` 带 8 秒超时。
 *   · blocked：凭据失败（`MISSING_CREDENTIAL` / `INVALID_CREDENTIAL` /
 *     `no API key for provider route`）记 5 分钟冷却。
 *   · `modelIssue(sel)` 给出当前不可用原因；`requireModel(sel)` 有原因就抛
 *     `ModelUnavailable`；`modelFailure(provider, e)` 把凭据错误翻译成
 *     `ModelUnavailable`。
 *
 * 状态按 host 闭包（工厂实例）隔离，**不落盘、无全局单例**；没有 discovery
 * 能力（`listProviders` / `listModels` 缺失）时不做「列不出就拦」，只保留
 * 凭据失败 block，绝不误伤正常用户。
 */
export const MODEL_UNAVAILABLE = 'MODEL_UNAVAILABLE';
/** 4 句人话文案（与 V2 同义，供面板 / 日志 / 抛错统一引用） */
export const MODEL_MESSAGES = Object.freeze({
    noModel: '暂无可用模型',
    noCredentials: '当前模型缺少有效凭据',
    unavailable: '当前模型服务暂不可用',
    listUnavailable: '暂时无法读取模型列表',
});
export class ModelUnavailable extends Error {
    code = MODEL_UNAVAILABLE;
    constructor(message = MODEL_MESSAGES.noModel) {
        super(message);
        this.name = 'ModelUnavailable';
    }
}
/** `listProviders()` 可能给字符串，也可能给 `{id|provider|name}`（与 model-catalog 同口径） */
function providerId(p) {
    if (typeof p === 'string')
        return p.trim();
    if (!p || typeof p !== 'object')
        return '';
    return String(p.id ?? p.provider ?? p.name ?? '').trim();
}
/** `listModels()` 正常给数组；容错 `{models:[...]}` 形态 */
function modelListOf(r) {
    if (Array.isArray(r))
        return r;
    if (Array.isArray(r?.models))
        return r.models;
    return [];
}
function modelIdOf(m) {
    if (typeof m === 'string')
        return m.trim();
    if (!m || typeof m !== 'object')
        return '';
    return String(m.id ?? m.model ?? '').trim();
}
/** 给 `listModels` 套超时：不用信号也能收敛（宿主接口没有取消参数） */
function withTimeout(promise, ms) {
    let timer = null;
    return new Promise((resolve, reject) => {
        timer = setTimeout(() => {
            const err = new Error(`listModels 超时（${ms}ms）`);
            err.code = 'LIST_TIMEOUT';
            reject(err);
        }, ms);
        Promise.resolve(promise).then((v) => { if (timer)
            clearTimeout(timer); resolve(v); }, (e) => { if (timer)
            clearTimeout(timer); reject(e); });
    });
}
/**
 * @param {object} [options]
 * @param {() => any} [options.getLlm] 现取 `ctx.get('llm')`（宿主晚就绪也能拿到）
 * @param {any} [options.llm] 直接给一个假 llm（单测用）
 * @param {() => number} [options.now] 可注入假时钟（单测用）
 * @param {(msg:string)=>void} [options.log]
 * @param {number} [options.ttlMs] catalog 缓存时长，默认 30 秒
 * @param {number} [options.blockMs] 凭据失败冷却，默认 5 分钟
 * @param {number} [options.listTimeoutMs] 单个 provider 列表超时，默认 8 秒
 */
export function createModelAvailability(options = {}) {
    const { getLlm, llm: fixedLlm, now = Date.now, log = () => { }, ttlMs = 30_000, blockMs = 5 * 60_000, listTimeoutMs = 8_000, } = options || {};
    const readLlm = () => {
        if (typeof getLlm === 'function') {
            try {
                return getLlm();
            }
            catch {
                return null;
            }
        }
        if (getLlm !== undefined)
            return getLlm;
        return fixedLlm ?? null;
    };
    const canDiscover = (l) => !!l
        && typeof l.listProviders === 'function'
        && typeof l.listModels === 'function';
    /** 当前 catalog 快照；`error` 非空表示整份列表不可用（空行时才有） */
    let catalog = null;
    let pending = null;
    /** reset 世代：在途 discovery 回来后若世代已变，不把旧结果写回 */
    let generation = 0;
    /** provider → 冷却截止时间 */
    const blocked = new Map();
    async function discover(llm) {
        const empty = new Set();
        const failed = new Set();
        const rows = [];
        let providers = [];
        try {
            const raw = await Promise.resolve().then(() => llm.listProviders());
            providers = Array.isArray(raw) ? raw : (raw ? Array.from(raw) : []);
        }
        catch (e) {
            log(`读取模型 provider 列表失败：${e?.message ?? e}`);
            return { at: now(), rows, empty, failed, error: MODEL_MESSAGES.listUnavailable };
        }
        for (const p of providers) {
            const provider = providerId(p);
            if (!provider)
                continue;
            let models = [];
            try {
                const r = await withTimeout(Promise.resolve().then(() => llm.listModels(provider)), listTimeoutMs);
                models = modelListOf(r);
            }
            catch (e) {
                failed.add(provider);
                log(`列 ${provider} 的模型失败：${e?.message ?? e}`);
                continue;
            }
            if (!models.length) {
                empty.add(provider);
                continue;
            }
            for (const m of models) {
                const model = modelIdOf(m);
                if (model)
                    rows.push({ provider, model });
            }
        }
        let error = '';
        if (!rows.length) {
            error = failed.size ? MODEL_MESSAGES.listUnavailable : MODEL_MESSAGES.noModel;
        }
        return { at: now(), rows, empty, failed, error };
    }
    async function ensureCatalog(llm) {
        const t = now();
        if (catalog && t - catalog.at < ttlMs)
            return catalog;
        if (pending)
            return pending;
        const gen = generation;
        const p = discover(llm)
            .then((c) => {
            if (gen === generation)
                catalog = c;
            return c;
        })
            .catch((e) => {
            log(`模型可用性探测失败：${e?.message ?? e}`);
            const c = { at: now(), rows: [], empty: new Set(), failed: new Set(), error: MODEL_MESSAGES.listUnavailable };
            if (gen === generation)
                catalog = c;
            return c;
        });
        pending = p;
        try {
            return await p;
        }
        finally {
            if (pending === p)
                pending = null;
        }
    }
    /**
     * 识别「凭据失败」并记 5 分钟冷却。
     * 只认明确的 code 或宿主原话 `no API key for provider route`，不猜别的错。
     */
    function credentialFailure(provider, error) {
        const p = String(provider ?? '').trim();
        if (!p)
            return false;
        const code = String(error?.code ?? '').trim();
        const message = String(error?.message ?? error ?? '');
        const hit = code === 'MISSING_CREDENTIAL'
            || code === 'INVALID_CREDENTIAL'
            || /no API key for provider route/i.test(message);
        if (!hit)
            return false;
        blocked.set(p, now() + blockMs);
        return true;
    }
    /**
     * 当前模型不可用的原因；可用 / 无判定依据时返回空串。
     * 顺序：整份 catalog 错 → 无 provider → provider 列表失败 → provider 无模型 → 凭据冷却。
     * 无 discovery 能力时只保留凭据冷却，不因「列不出」拦人。
     */
    async function modelIssue(sel = null) {
        const llm = readLlm();
        const provider = String(sel?.provider ?? '').trim();
        if (canDiscover(llm)) {
            const cat = await ensureCatalog(llm);
            if (cat?.error)
                return cat.error;
            if (!provider)
                return '';
            if (cat?.failed?.has(provider))
                return MODEL_MESSAGES.listUnavailable;
            if (cat?.empty?.has(provider))
                return MODEL_MESSAGES.unavailable;
            const until = Number(blocked.get(provider) ?? 0);
            if (until > now())
                return MODEL_MESSAGES.noCredentials;
            return '';
        }
        if (!provider)
            return '';
        const until = Number(blocked.get(provider) ?? 0);
        if (until > now())
            return MODEL_MESSAGES.noCredentials;
        return '';
    }
    /** 不可用就抛 `ModelUnavailable`；可用则原样返回 `sel` */
    async function requireModel(sel = null) {
        const issue = await modelIssue(sel);
        if (issue)
            throw new ModelUnavailable(issue);
        return sel;
    }
    /** 把凭据失败翻译成 `ModelUnavailable`，其余错误原样返回 */
    function modelFailure(provider, error) {
        if (credentialFailure(provider, error)) {
            return new ModelUnavailable(MODEL_MESSAGES.noCredentials);
        }
        return error;
    }
    /** 模型刷新 / 重配后清空 catalog 与 blocked */
    function reset() {
        generation += 1;
        catalog = null;
        pending = null;
        blocked.clear();
    }
    return {
        modelIssue,
        requireModel,
        credentialFailure,
        modelFailure,
        reset,
    };
}
