/**
 * 进程内扩展模块（`ui.runtime: "inprocess"`）
 * ============================================================
 *
 * MCP 扩展是独立子进程，宿主没有它的句柄，按钮动作只能「排队 + 扩展来取」。
 * 这条路径对「刷新热门」「检查登录」这种点击即用的小动作太重了。
 *
 * 所以给扩展第二种形态：提供一个 `.mjs`，宿主 `import()` 进来，直接调它
 * 导出的 `createActions({ config, log, id })` 返回的函数。零 IPC，返回值
 * 原样回给面板，点了就有结果。
 *
 * ## 第三种用途：每轮上下文（2026-12-04）
 *
 * MCP 子进程**收不到用户消息**（宿主只给它 API 地址与令牌，没有任何入站通道），
 * 所以「这一轮该给模型补什么资料」它算不出来 —— `/v1/prompt.context` 注册进去
 * 的只是一段静态文本，扩展改不了它。
 *
 * 而 `systemPrompt.context` 的 `text()` 是**同步**的，异步检索也塞不进去。
 *
 * 唯一能同时满足「知道本轮问了什么」和「同步返回」的位置，就是宿主进程内。
 * 于是约定：`createActions()` 返回的对象里可以带一个保留键
 * `__context({ chatId, userText })`，返回字符串即参与每轮注入。
 *
 * 因为加载是 `await import()`（异步）而读取必须同步，拆成两步：
 * `warmInProcess()` 预热（扩展启用/宿主启动时调一次），
 * `readInProcessContext()` 每轮读缓存（同步，没预热过就返回空串）。
 *
 * 对现有扩展零影响：不实现 `__context` 就是「这个扩展不提供上下文」。
 *
 * 边界（与 `ext-ui.js` 的声明式界面不同，这里**真的会执行扩展代码**）：
 *   · 只在扩展目录内找入口，`../` 一律拒；
 *   · 模块缓存按内容指纹失效，改完文件不需要重启宿主；
 *   · 动作超时兜底，避免一个死循环把面板请求挂住；
 *   · 入口文件有 256 KB 上限（见 `SCRIPT_MAX_BYTES`）；
 *   · 模块跑在宿主进程里，能拿到 `process` / `fs` —— 这是形态本身的代价，
 *     靠上架审核兜，不是这里能「校验」掉的。
 *
 * ## 单文件脚本（任务 032）
 *
 * 「脚本」是这条路径上的第二个形态：一个 `index.mjs`，权限写在声明里，
 * 宿主按声明**只挂它要到的能力**（`api.fs` / `api.http` / `api.llm` /
 * `api.action` / `api.memory` / `api.history`），没声明就是 `undefined`。
 *
 * 两条兼容口径，别改：
 *   · **清单里没有 `permissions` 字段 = 存量扩展**，按全量旧行为跑
 *     （工厂参数一个不多、一个不少，也不注入 `api`）；
 *   · 判断靠「有没有 permissions 字段」，不靠 `runtime` —— 两者正交，
 *     存量 inprocess 扩展照样是 inprocess。
 *
 * 权限声明**不是**安全边界（进程内拦不住 `import('node:fs')`），
 * 它是可审计约定 + 安装确认 + 面板上默认可见的权限清单。真隔离见 C1b。
 */
import { statSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCRIPT_MAX_BYTES, buildScriptApi, hasPerm, normalizePerms, scriptsEnabled, } from './ext-script-perms.js';
import { createWorkerHost } from './ext-worker-host.js';
import { getScopeRegistry, resolveScopeConfig } from './ext-scope.js';
/**
 * 单段上限从 `ext-prompt.js` 借过来，而不是在这儿写个 2000。
 *
 * 两道注入（扩展自己注册的静态段 / 每轮现算的 `__context`）最后拼进**同一段**
 * system prompt，上限必须同源；两处各写一个数，改了一处另一处就悄悄不一致了。
 * `ext-prompt.js` 零 import，不会构成循环依赖。
 */
import { MAX_CONTEXT_CHARS } from './ext-prompt.js';
/** id -> { stamp, mod, actions, actionsStamp, permKey, perms, script, ctx, scope, scopeGen } */
const cache = new Map();
/**
 * `text()` 那侧与预取那侧必须用同一个 key，否则永远命不中（053b）。
 */
export function contextKeyOf(chatId, userText) {
    return `${String(chatId ?? '')}\x1f${createHash('sha1').update(String(userText ?? '')).digest('hex')}`;
}
/** `${id}\x1f${key}` -> 发出时刻（ms），上限 200 条，LRU */
const ctxSentAt = new Map();
const CTX_SENT_MAX = 200;
/** 预取观测（模块级，整进程一份） */
const stats = { sent: 0, hit: 0, miss: 0, cold: 0, samples: [] };
/** 命中延迟样本只留最近 50 个（就是「预取 → text() 读」的时间窗） */
export function scriptContextStats() {
    const s = stats.samples.slice();
    const pct = (p) => (s.length ? s.slice().sort((a, b) => a - b)[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : 0);
    return {
        sent: stats.sent, hit: stats.hit, miss: stats.miss, cold: stats.cold,
        hitRate: stats.sent + stats.miss ? stats.hit / (stats.sent + stats.miss) : 0,
        p50: pct(50), p95: pct(95), samples: s.length,
    };
}
/**
 * 入站即预取（宿主在 `onInbound` 里调）。
 * - 只对 worker 形态且已热的脚本发；
 * - 同一 key 在 8 s 内只发一次（天然去重，用户连发同一句不会打满 worker）；
 * - 同步返回，任何异常都吞掉——这是一条旁路，不许影响消息链路。
 */
export function prefetchInProcessContext(id, { chatId = '', userText = '' } = {}) {
    try {
        const rec = cache.get(String(id ?? ''));
        if (!rec?.worker || !rec.worker.isWarm())
            return false;
        const key = contextKeyOf(chatId, userText);
        const k = `${String(id)}\x1f${key}`;
        const at = ctxSentAt.get(k);
        const now = Date.now();
        if (at && now - at < 8000)
            return false; // 去重：同一句 8 s 内不重发
        if (rec.worker.readContextSync(key))
            return false; // 已有未过期命中，也不用发
        /** LRU 淘汰 */
        if (ctxSentAt.size >= CTX_SENT_MAX) {
            const oldest = ctxSentAt.keys().next().value;
            if (oldest !== undefined)
                ctxSentAt.delete(oldest);
        }
        ctxSentAt.set(k, now);
        rec.worker.requestContext(key, String(chatId ?? ''), String(userText ?? ''));
        stats.sent++;
        return true;
    }
    catch {
        return false;
    }
}
/**
 * 被 `forgetInProcess` 明确遗忘过的 id（C1b PR1）。
 * 遗忘 = 卸载语义：在重新 `warmInProcess` 之前，不允许 `runInProcessAction`
 * 为它懒启动新的 worker（避免「删掉的脚本又自己活过来」）。
 */
const forgotten = new Set();
/**
 * worker 崩溃 / 卡住回调（054）：模块级注册一次，避免三层透传。
 * 宿主启动时 `setWorkerCrashHandler(fn)`；解绑传 null。
 */
let crashHandler = null;
export function setWorkerCrashHandler(fn) {
    crashHandler = typeof fn === 'function' ? fn : null;
}
export function clearInProcessCache(id, reason = 'unload') {
    if (id) {
        const rec = cache.get(id);
        releaseRecHooks(rec);
        /** U68：先释放该实例的资源作用域（幂等；dispose 同步置 disposing，后续动作被守卫拒绝） */
        if (rec?.scope) {
            try {
                void rec.scope.dispose(String(reason ?? 'unload'));
            }
            catch { /* 释放失败不阻塞清理 */ }
        }
        if (rec?.worker) {
            /**
             * 同步签名不变，不等 terminate；但不会泄漏线程与 96 MB 上限：
             * `stop()` 内部先同步 markClosed，再异步 terminate + 关两个端口。
             */
            void rec.worker.stop('clearInProcessCache');
        }
        cache.delete(id);
        /** 预取时刻表按 id 清掉（LRU 顶掉之外，卸载后不再残留该脚本的 key） */
        const prefix = `${String(id)}\x1f`;
        for (const k of [...ctxSentAt.keys()]) {
            if (k.startsWith(prefix))
                ctxSentAt.delete(k);
        }
    }
    else {
        for (const rec of cache.values()) {
            releaseRecHooks(rec);
            if (rec?.scope) {
                try {
                    void rec.scope.dispose(String(reason ?? 'unload'));
                }
                catch { /* 同上 */ }
            }
            if (rec?.worker)
                void rec.worker.stop('clearInProcessCache');
        }
        cache.clear();
        ctxSentAt.clear();
    }
}
/**
 * 忘掉一个 id 的模块缓存（任务 035：脚本卸载后调一次）。
 *
 * 为什么需要单独一个名字：`clearInProcessCache(id)` 的语义是「缓存维护」，
 * 而这里要表达的是「这个东西已经不在了，别再拿旧动作表当它还活着」。
 * 卸载脚本后不清的话，`isInProcessWarm(id)` 仍是 true、`readInProcessContext(id)`
 * 还会从旧模块里读出 `__context` 并注入进 system prompt —— 用户看到的是
 * 「删掉的脚本还在影响她的说话方式」，直到重启进程。
 *
 * 实现上直接复用 `clearInProcessCache`：只有一份删除逻辑，不复制。
 */
export function forgetInProcess(id, reason = 'unload') {
    /** 记下遗忘标记：之后 `runInProcessAction` 不再为它懒启动 worker，直到重新预热 */
    if (id)
        forgotten.add(String(id));
    clearInProcessCache(id, reason);
}
/**
 * 每个扩展一份**活对象**：配置与密钥都写进同一个引用里。
 *
 * 为什么不能每次新建：`createActions()` 只在文件内容指纹变化时调用一次
 * （重建 api 客户端要重新握手，不能每点一次按钮就建一遍）。如果工厂
 * 拿的是「创建那一刻的 config」，面板上改了设置，按钮用的还是旧值——
 * 表现就是「设置改了没反应，得重启」。
 *
 * 所以工厂拿到的是引用，之后每次调用前原地更新内容。扩展代码里
 * 只要写 `config.xxx`（而不是在创建时把值抠出来存成局部变量），
 * 读到的就永远是最新值。
 */
/**
 * 037：释放该实例已注册的扩展事件钩子（同步、幂等）。
 * 动作表重建 / 停用 / 卸载 / 重载 / 清缓存时都走这里，避免旧钩子继续否决判定。
 */
function releaseRecHooks(rec) {
    if (!rec)
        return;
    /** 048：清理时同时封口本次未提交的暂存钩子，晚到的 hooks.on 一律拒绝 */
    if (rec.pending) {
        discardPendingHooks(rec.pending);
        rec.pending = null;
    }
    if (!rec.hookOffs || !rec.hookOffs.size)
        return;
    for (const off of [...rec.hookOffs]) {
        try {
            off();
        }
        catch { /* 反注册失败不阻塞清理 */ }
    }
    rec.hookOffs.clear();
}
/**
 * 048（P2-11）：本次构建的钩子暂存区。
 * `hooks.on` 只登记到这里；工厂成功 resolve 且扩展仍可用后才一次性提交全局注册表。
 */
function createPendingHooks() {
    return { entries: [], closed: false, aborted: false };
}
/** 048：丢弃本次待提交钩子（尚未写入全局注册表，只需清空并封口；封口后晚到的 hooks.on 一律拒绝）。 */
function discardPendingHooks(pending) {
    if (!pending)
        return;
    pending.closed = true;
    pending.aborted = true;
    for (const entry of pending.entries)
        entry.active = false;
    pending.entries.length = 0;
}
/** 048：把一条待提交钩子写入全局注册表并登记清理句柄。 */
function registerPendingEntry(hookRegistry, id, rec, entry) {
    const r = hookRegistry.register(entry.name, entry.fn, { id, owner: id, token: entry.token });
    if (!r?.ok)
        throw new Error(r?.reason || '钩子注册失败');
    entry.committed = true;
    entry.registryToken = r.token ?? entry.token;
    rec.hookOffs = rec.hookOffs || new Set();
    rec.hookOffs.add(entry.off);
}
/** 048：提交暂存钩子；任一注册失败回滚本次已插入项，不碰上一代 prevHookOffs。 */
function commitPendingHooks(hookRegistry, id, rec, pending) {
    if (!pending)
        return { ok: true };
    pending.closed = true;
    const added = [];
    try {
        for (const entry of pending.entries) {
            if (!entry.active)
                continue;
            registerPendingEntry(hookRegistry, id, rec, entry);
            added.push(entry);
        }
        pending.entries.length = 0;
        return { ok: true };
    }
    catch (e) {
        releaseOffs(added.map((entry) => entry.off));
        discardPendingHooks(pending);
        return { ok: false, reason: String(e?.message ?? e) };
    }
}
let fallbackHookTokenSeq = 0;
function validateHookFor(hookRegistry, name, fn) {
    return typeof hookRegistry.validate === 'function'
        ? hookRegistry.validate(name, fn)
        : { ok: typeof fn === 'function', reason: '钩子必须是函数' };
}
function nextHookToken(hookRegistry) {
    return typeof hookRegistry.allocateToken === 'function'
        ? hookRegistry.allocateToken()
        : ++fallbackHookTokenSeq;
}
/** 048：初始化成功后（或后续动作里）立即注册钩子的兼容路径。 */
function registerHookNow({ hookRegistry, id, rec, entry, isActive }) {
    if (!isExtActiveNow(isActive, id))
        return { ok: false, reason: '扩展已停用或撤回，不能注册钩子' };
    const r = hookRegistry.register(entry.name, entry.fn, { id, owner: id, token: entry.token });
    if (!r?.ok)
        return r || { ok: false, reason: '钩子注册失败' };
    entry.committed = true;
    entry.registryToken = r.token ?? entry.token;
    rec.hookOffs = rec.hookOffs || new Set();
    rec.hookOffs.add(entry.off);
    return { ...r, off: entry.off };
}
/** 048：生成一条钩子的注销句柄（可从暂存区或全局注册表移除本次注册）。 */
function makeHookOff({ hookRegistry, id, rec, list, entry }) {
    return () => {
        if (entry.committed) {
            entry.committed = false;
            try {
                hookRegistry.unregister(entry.name, id, entry.registryToken ?? entry.token);
            }
            catch { /* 旁路 */ }
        }
        entry.active = false;
        rec.hookOffs?.delete(entry.off);
        const at = list.indexOf(entry);
        if (at >= 0)
            list.splice(at, 1);
    };
}
/** 048：构造一条钩子条目（预分配稳定 token，off 可随时撤销）。 */
function makeHookEntry({ hookRegistry, id, rec, list, hookName, fn }) {
    const entry = { name: hookName, fn, token: nextHookToken(hookRegistry), active: true, committed: false };
    entry.off = makeHookOff({ hookRegistry, id, rec, list, entry });
    return entry;
}
/** 048：hooks.on 的实现——工厂期间暂存，初始化成功后（或后续动作里）立即注册。 */
function hookOn({ hookRegistry, id, rec, pending, list, isActive }, name, fn) {
    if (pending?.aborted)
        return { ok: false, reason: '扩展初始化失败或已取消，不能再注册钩子' };
    const spec = validateHookFor(hookRegistry, name, fn);
    if (!spec?.ok)
        return spec || { ok: false, reason: '钩子注册失败' };
    const entry = makeHookEntry({ hookRegistry, id, rec, list, hookName: String(spec.name ?? name), fn });
    if (pending && !pending.closed) {
        list.push(entry);
        return { ok: true, id, token: entry.token, off: entry.off };
    }
    return registerHookNow({ hookRegistry, id, rec, entry, isActive });
}
/**
 * 037 / 048：交给扩展的 `hooks` 最小 API（绑定扩展 id）。
 * 工厂执行期间只登记到本次构建的 pending（不直接写全局注册表），
 * 提交成功后才把 off 句柄记入 rec.hookOffs 由停用/卸载/重载统一反注册。
 * 只有宿主传入 hookRegistry 的进程内扩展才有；脚本与旧调用方不传，参数与改动前一致。
 */
function makeHooksApi(opts) {
    if (!opts?.hookRegistry || typeof opts.hookRegistry.register !== 'function')
        return null;
    const ctx = { ...opts, list: opts.pending?.entries || [] };
    return {
        /** 注册事件钩子；同 id 重复注册会替换旧钩子。返回 `{ok,id,token,off}`。 */
        on(name, fn) { return hookOn(ctx, name, fn); },
    };
}
/** 037：动作表工厂的钩子参数（仅进程内扩展、且宿主传了注册表）。 */
function hookArgsOf({ hookRegistry, id, rec, script, pending, isActive }) {
    if (!hookRegistry || script === true)
        return {};
    return { hooks: makeHooksApi({ hookRegistry, id, rec, pending, isActive }) };
}
/** 037：快照当前钩子注销句柄，供动作表重建后结算。 */
function snapshotHookOffs(rec) {
    return new Set(rec.hookOffs || []);
}
/** 037：逐个执行钩子注销句柄（异常吞掉，不阻塞其余清理）。 */
function releaseOffs(offs) {
    for (const off of offs) {
        try {
            off();
        }
        catch { /* 旁路 */ }
    }
}
/** 原地更新扩展持有的 config/secrets/env 引用（删掉的键同步消失）。 */
function syncCtxRefs(ctx, config, secrets, env) {
    for (const k of Object.keys(ctx.config))
        delete ctx.config[k];
    Object.assign(ctx.config, config || {});
    for (const k of Object.keys(ctx.secrets))
        delete ctx.secrets[k];
    Object.assign(ctx.secrets, secrets || {});
    for (const k of Object.keys(ctx.env))
        delete ctx.env[k];
    Object.assign(ctx.env, env || {});
}
function ctxOf(id) {
    let c = cache.get(id);
    if (!c) {
        c = {
            stamp: '', mod: null, actions: null, actionsStamp: '', ctx: { config: {}, secrets: {}, env: {} },
            /** 权限指纹：权限集合一变，动作表必须重建（见 ensureActions） */
            permKey: '', perms: null, script: false,
            /** 正在建的 actions（Promise）：预热与面板动作可能同时到，靠它去重 */
            building: null,
            /** B2：worker 入口指纹（`entry|sha256前16`），用于「入口内容变了 → 先起新后停旧」 */
            workerStamp: '',
            /** U68：该实例的资源作用域（enabled=false 时恒为 null，退回旧行为） */
            scope: null,
            /** U68：动作表是在哪一代 scope 上建的（代变 → 重建 actions，避免闭包拿着已释放的旧 scope） */
            scopeGen: 0,
            /** 037：该扩展经 hooks.on 注册的注销句柄（停用/卸载/重载/重建时统一反注册） */
            hookOffs: new Set(),
            /** 048：正在构建的钩子暂存区（初始化成功才提交，失败/超时/清理时丢弃） */
            pending: null,
        };
        cache.set(id, c);
    }
    return c;
}
/**
 * 取/建该实例当前活跃的资源作用域（U68）。
 *
 * `resourceScope.enabled=false` 时返回 null 并释放残留旧作用域（一键回退旧行为）；
 * 已有活跃 scope 直接复用，否则新建一代（gen 由注册表递增）。
 */
function ensureRecScope(id, rec, cfg) {
    const sc = resolveScopeConfig(cfg);
    if (!sc.enabled) {
        if (rec.scope) {
            const old = rec.scope;
            rec.scope = null;
            rec.scopeGen = 0;
            try {
                void old.dispose('disable');
            }
            catch { /* 旁路 */ }
        }
        return null;
    }
    if (rec.scope && rec.scope.state === 'active')
        return rec.scope;
    const made = getScopeRegistry().create(String(id), cfg);
    rec.scope = made || null;
    return rec.scope;
}
function safeJoin(root, entry) {
    const base = resolve(root);
    const abs = resolve(base, entry);
    const back = relative(base, abs);
    if (!back || back === '..' || back.startsWith(`..${sep}`)) {
        throw new Error('入口文件必须在扩展目录内');
    }
    return abs;
}
async function loadModule({ id, root, entry, maxBytes = SCRIPT_MAX_BYTES }) {
    const abs = safeJoin(root, entry);
    let st;
    let bytes;
    try {
        st = statSync(abs);
        if (!st.isFile())
            throw new Error(`${entry} 不是文件`);
        /**
         * **先看大小再读内容**：`readFileSync` 一个几百 MB 的文件会把宿主内存
         * 吃掉一截，而这里只需要知道「超了没有」。stat 已经拿到 size，用它判。
         */
        if (Number(maxBytes) > 0 && st.size > Number(maxBytes)) {
            throw new Error(`入口文件超过 ${Math.round(Number(maxBytes) / 1024)}KB（实际 ${Math.round(st.size / 1024)}KB），拒绝加载`);
        }
        bytes = readFileSync(abs);
    }
    catch (e) {
        throw new Error(`读不到入口文件 ${entry}：${e?.message ?? e}`);
    }
    /**
     * 读完之后再判一次：`stat` 与 `readFile` 之间文件可能被换掉（换成一个更大的）。
     * 这一道是给「刚写完 stat 就被替换」的竞态兜底，正常路径不会命中。
     */
    if (Number(maxBytes) > 0 && bytes.length > Number(maxBytes)) {
        throw new Error(`入口文件超过 ${Math.round(Number(maxBytes) / 1024)}KB（实际 ${Math.round(bytes.length / 1024)}KB），拒绝加载`);
    }
    /**
     * 版本指纹用**内容 hash 而不是 mtimeMs**：Windows 上同一毫秒内两次改写
     * 会得到相同 mtime，旧缓存命中后 ESM 仍返回旧模块，免重启就成了空话。
     * hash 同时驱动「要不要重 import」与「要不要重建 actions」，一处口径。
     * 读盘和 stat 收口在同一个 try：EACCES/ENOENT 给统一错误，不漏原始异常。
     */
    const stamp = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    const hit = cache.get(id);
    if (hit && hit.stamp === stamp)
        return { mod: hit.mod, stamp, hit };
    /**
     * **URL 上必须带版本号**，否则「改了文件不用重启」是假的。
     *
     * Node 的 ESM 缓存按 URL 认模块，同一个 `file://` 地址第二次 `import()`
     * 直接返回上次那个 module namespace —— 文件改了也不会重新求值。
     * 指纹判断只决定「要不要再 import 一次」，可那次 import 拿回来的
     * 还是旧模块（2026-11-29 实测：改完文件，面板按钮仍是旧逻辑）。
     *
     * 加上 `?v=<内容hash>`，文件一变 URL 就变，Node 才会重新求值。
     *
     * 两点边界：
     *   · 只 bust 入口这一层。入口再 `import './lib/x.mjs'` 的相对导入仍按
     *     原 URL 走缓存 —— 改了依赖模块还是得重启宿主。彻底解决要自定义
     *     loader 或镜像目录，代价远大于收益（镜像还会改掉 `import.meta.url`，
     *     把扩展算出来的数据目录带偏）。
     *   · 每次文件变化都会多留一份模块实例（ESM 无法卸载）。开发期改几十次
     *     无所谓，不该在运行期反复重写入口文件。
     *
     * `fileURLToPath()` 会忽略 search，扩展按 `import.meta.url` 算目录不受影响
     * （`new URL('..', import.meta.url)` 也会丢掉 query，已在 Node 22 实测）。
     */
    const mod = await import(`${pathToFileURL(abs).href}?v=${stamp}`);
    return { mod, stamp, hit };
}
/**
 * 把日志适配成**函数**再交给扩展。
 *
 * 宿主内部的 `log` 是对象（`{ info, warn, debug }`），但扩展作者看到
 * `createActions({ log })` 只会当函数用（`log('xxx')`）。这个边界两侧的
 * 约定不一致，2026-11-14 因此连犯两次同样的错：动作一提交就
 * `log is not a function`，面板显示「没提交上」。
 *
 * 与其在每个调用点记得包一层，不如在**唯一的入口**处适配一次——
 * 扩展永远拿到函数，宿主内部继续用对象。
 */
function asLog(v) {
    if (typeof v === 'function')
        return v;
    if (v && typeof v.warn === 'function')
        return (m) => v.warn(m);
    if (v && typeof v.info === 'function')
        return (m) => v.info(m);
    return () => { };
}
/**
 * worker 内 `api.llm` / `action` / `memory` / `history` 的宿主侧落点（C1b PR1）。
 *
 * 唯一真相是调用方传进来的 `host`（宿主里就是 `scriptHostOf(id)` 那一套：
 * `scriptLlm` / `scriptAction` / `scriptMemory` / `scriptHistory`）——
 * 这里只做方法名分派，**不重判权限**。
 */
function workerRpcOf(host) {
    const h = host && typeof host === 'object' ? host : {};
    return async (method, args) => {
        const a = Array.isArray(args) ? args : [];
        const name = String(method ?? '');
        switch (name) {
            case 'llm':
                if (typeof h.llm !== 'function')
                    throw new Error('宿主未提供 llm 接口');
                return await h.llm(a[0], a[1]);
            case 'action':
                if (typeof h.action !== 'function')
                    throw new Error('宿主未提供 action 接口');
                return await h.action(a[0], a[1]);
            case 'memory.search':
            case 'memory.recent':
            case 'memory.byDay': {
                const fn = h.memory && h.memory[name.slice('memory.'.length)];
                if (typeof fn !== 'function')
                    throw new Error('宿主未提供 memory 接口');
                return await fn.apply(h.memory, a);
            }
            case 'history.recent':
            case 'history.search':
            case 'history.around': {
                const fn = h.history && h.history[name.slice('history.'.length)];
                if (typeof fn !== 'function')
                    throw new Error('宿主未提供 history 接口');
                return await fn.apply(h.history, a);
            }
            default:
                throw new Error(`未知 RPC 方法：${name}`);
        }
    };
}
/**
 * worker 入口内容指纹（B2 · 104 子方案 §Q3）：`entry|sha256 前 16 位`。
 *
 * 只在宿主侧读一次文件（上限同 `loadModule` / worker 运行时），读不到返回
 * `!<reason>` —— 与正常指纹必然不同，于是会触发一次「起新 worker」尝试，
 * 新 worker 启动失败时保留旧 worker（写坏入口的语义由启动结果兜底）。
 */
function entryStampOf({ root, entry }) {
    try {
        const abs = safeJoin(root, entry);
        const st = statSync(abs);
        if (!st.isFile())
            return { ok: false, stamp: `!${entry} 不是文件` };
        if (Number(SCRIPT_MAX_BYTES) > 0 && st.size > Number(SCRIPT_MAX_BYTES)) {
            return { ok: false, stamp: `!${entry} 超过 ${Math.round(Number(SCRIPT_MAX_BYTES) / 1024)}KB` };
        }
        const bytes = readFileSync(abs);
        if (Number(SCRIPT_MAX_BYTES) > 0 && bytes.length > Number(SCRIPT_MAX_BYTES)) {
            return { ok: false, stamp: `!${entry} 超过 ${Math.round(Number(SCRIPT_MAX_BYTES) / 1024)}KB` };
        }
        const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
        return { ok: true, stamp: `${entry}|${hash}` };
    }
    catch (e) {
        return { ok: false, stamp: `!读不到入口文件 ${entry}：${e?.message ?? e}` };
    }
}
/**
 * worker 形态的 `ensureActions` 分支（C1b PR1；B2 加指纹换新）。
 *
 * 动作表不在宿主进程里：`rec.worker` 是 worker 宿主句柄，`rec.remoteActions`
 * 是 worker 报回来的动作名集合；**不设 `rec.actions`**。
 *
 * B2 热重载口径（104 子方案 §Q3 / §7）：
 *   · 权限集合变 → 旧行为：先停旧再起新；
 *   · 入口内容（或入口路径）变 → **先起新 worker，ready 后才停旧**，新起失败
 *     则保留旧 worker（旧动作表仍可用）并返回失败；
 *   · 指纹没变 → 只刷新配置，不重启。
 */
async function ensureWorkerActions({ id, root, entry, config, secrets, env, log, script, perms, dataDir, host, limits, checkStamp = false, }) {
    if (forgotten.has(String(id)))
        return { ok: false, reason: 'worker 已停止' };
    const rec = ctxOf(id);
    const normPerms = perms === null || perms === undefined ? null : normalizePerms(perms).perms;
    const permKey = normPerms === null ? '~legacy' : `~${normPerms.slice().sort().join(',')}`;
    const stampInfo = entryStampOf({ root, entry });
    const stamp = stampInfo.stamp;
    const startWorker = async () => {
        const whost = createWorkerHost({
            id,
            root,
            entry,
            dataDir: dataDir || '',
            log,
            limits,
            onRpc: workerRpcOf(host),
            /** 054：worker 侧崩溃 / 心跳超时 / 动作超时统一回传宿主监督层 */
            onCrash: (info) => {
                try {
                    crashHandler?.(info);
                }
                catch { /* 旁路 */ }
            },
        });
        const started = await whost.start({
            config: config || {},
            secrets: secrets || {},
            env: env || {},
            perms: perms === undefined ? null : perms,
            script: script === true,
        });
        return { whost, started };
    };
    if (rec.worker) {
        if (!rec.worker.isWarm())
            return { ok: false, reason: 'worker 已终止' };
        const permChanged = Boolean(rec.permKey && rec.permKey !== permKey);
        /** B2：指纹只在显式预热 / 重载路径比较（普通动作调用不触发重启，缺口证明靠 reload） */
        const stampChanged = Boolean(checkStamp && rec.workerStamp && rec.workerStamp !== stamp);
        if (!permChanged && !stampChanged) {
            rec.script = script === true;
            rec.perms = normPerms;
            rec.permKey = permKey;
            rec.worker.refreshConfig(config || {}, secrets || {}, env || {});
            return { ok: true };
        }
        if (permChanged) {
            await rec.worker.stop('permissions-changed');
            rec.worker = null;
            rec.remoteActions = null;
            rec.hasContext = false;
            rec.workerStamp = '';
        }
        else {
            /** B2：先起新后停旧；新 worker 起不来就保留旧 worker（旧动作仍可跑） */
            const old = rec.worker;
            const { whost, started } = await startWorker();
            if (!started?.ok) {
                try {
                    old.refreshConfig(config || {}, secrets || {}, env || {});
                }
                catch { /* 旁路 */ }
                return { ok: false, reason: started?.reason || 'worker 启动失败' };
            }
            rec.worker = whost;
            rec.remoteActions = new Set(Array.isArray(started.actionNames) ? started.actionNames : []);
            rec.hasContext = started.hasContext === true;
            rec.script = script === true;
            rec.perms = normPerms;
            rec.permKey = permKey;
            rec.workerStamp = stamp;
            rec.actions = null;
            try {
                await old.stop('reload');
            }
            catch { /* 旧 worker 停失败不影响新 worker 已接管 */ }
            return { ok: true };
        }
    }
    const { whost, started } = await startWorker();
    if (!started?.ok) {
        return { ok: false, reason: started?.reason || 'worker 启动失败' };
    }
    rec.worker = whost;
    rec.remoteActions = new Set(Array.isArray(started.actionNames) ? started.actionNames : []);
    rec.hasContext = started.hasContext === true;
    rec.script = script === true;
    rec.perms = normPerms;
    rec.permKey = permKey;
    rec.workerStamp = stamp;
    /** worker 形态动作表不在宿主进程：不设 rec.actions */
    rec.actions = null;
    return { ok: true };
}
/** 048：扩展可用性判据安全求值（未注入按可用；判据抛错按不可用）。 */
function isExtActiveNow(isActive, id) {
    if (typeof isActive !== 'function')
        return true;
    try {
        return isActive(String(id)) !== false;
    }
    catch {
        return false;
    }
}
/** 048：工厂初始化超时归一（非法/非正回落 10 秒）。 */
function factoryTimeoutOf(v) {
    const n = Number(v);
    return n > 0 ? n : 10_000;
}
/** 048：工厂参数（hooks 在工厂执行期间只暂存，成功后才提交）。 */
function factoryArgsOf(opts) {
    const { id, rec, scope, log, systemTurn, perms, dataDir, host, hookRegistry, script, pendingHooks, isActive } = opts;
    return {
        config: rec.ctx.config,
        /** 明文密钥只在这个边界内出现：模块跑在宿主进程里，本来就读得到存储文件 */
        secrets: rec.ctx.secrets,
        env: rec.ctx.env,
        log: asLog(log),
        id,
        systemTurn,
        /** U68：追加参数（旧工厂忽略多余实参）；enabled=false 时 scope 为空，不追加键 */
        ...(scope ? { scope } : {}),
        /**
         * **声明过权限才给 `api`**（任务 032）。
         *
         * 存量扩展（清单里没有 `permissions`）拿到的工厂参数与改动前**完全一样**，
         * 一个键都不多 —— 收紧它们的 `ctx.fs` 挡不住任何东西（它们本来就
         * `import('node:fs')`），只会让在跑的扩展突然报错。
         *
         * 脚本形态按声明拼：没声明 `fs:data` 就没有 `api.fs`（`undefined`，
         * 不是「能用但警告」）。见 `ext-script-perms.js` 的 `buildScriptApi`。
         */
        ...(Array.isArray(perms) ? {
            api: buildScriptApi({ id, perms, dataDir, host, scope }),
        } : {}),
        /** 037 / 048：进程内扩展可经 `hooks.on(name, fn)` 注册事件钩子（先暂存，成功才提交） */
        ...hookArgsOf({ hookRegistry, id, rec, script, pending: pendingHooks, isActive }),
    };
}
/** 048：跑工厂并与超时竞争；抛错/非对象/超时统一归一为失败结果。 */
async function runFactoryOnce(factory, args, timeoutMs) {
    let timer = null;
    try {
        return await Promise.race([
            /**
             * 先 `.catch` 再参与 race：工厂如果**在超时之后**才抛错，race 已经 settle，
             * 那个拒绝就没人接了 —— Node 22 会因此把进程带下去。
             */
            (async () => {
                const made = await factory(args);
                if (!made || typeof made !== 'object')
                    return { ok: false, reason: 'createActions 没返回对象' };
                return { ok: true, actions: made };
            })().catch((e) => ({ ok: false, reason: String(e?.message ?? e) })),
            /**
             * 工厂卡死（返回永不 settle 的 Promise）会让这个扩展**永久**占着
             * `building`，之后每次预热和动作都在 await 同一个死 Promise。
             * 2026-12-04 第二轮对抗测试实测：连续两次预热都卡满超时、动作也卡住。
             * 定时器不 unref：工厂挂起时它是唯一存活的 handle，Node 22 提前抽空事件循环会
             * 把等待中的测试判成「Promise 永远 pending」；race settle 后由 finally 清掉。
             */
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`createActions 超过 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒没返回`)), timeoutMs);
            }),
        ]);
    }
    catch (e) {
        /** 048：超时等 race reject 也走统一失败路径，必须回滚本次暂存钩子 */
        return { ok: false, reason: String(e?.message ?? e) };
    }
    finally {
        clearTimeout(timer);
    }
}
/** 048：构建结算——成功且仍可用才提交钩子并释放上一代；任一失败丢弃本次暂存。 */
function settleFactoryBuild(opts) {
    const { id, rec, built, pendingHooks, prevHookOffs, buildGen, hookRegistry, isActive } = opts;
    if (!built?.ok) {
        discardPendingHooks(pendingHooks);
        return built;
    }
    if (cache.get(id) !== rec) {
        discardPendingHooks(pendingHooks);
        return { ok: false, reason: '扩展已卸载或清理，放弃本次初始化' };
    }
    if ((rec.gen || 0) !== buildGen) {
        discardPendingHooks(pendingHooks);
        return { ok: false, reason: '扩展已卸载或清理，放弃本次初始化' };
    }
    if (!isExtActiveNow(isActive, id)) {
        discardPendingHooks(pendingHooks);
        return { ok: false, reason: '扩展已停用或撤回，钩子未提交' };
    }
    const committed = commitPendingHooks(hookRegistry, id, rec, pendingHooks);
    if (!committed.ok) {
        discardPendingHooks(pendingHooks);
        return { ok: false, reason: `钩子提交失败：${committed.reason}` };
    }
    /** 提交成功后才释放上一代仍有效的钩子 */
    releaseOffs(prevHookOffs);
    return built;
}
/** 048：启动一次构建（并发调用共享同一个 Promise），成功提交钩子、失败完整回滚。 */
function startFactoryBuild(opts) {
    const { id, rec, factory, timeoutMs, ...rest } = opts;
    /** 037：记下上一代注销句柄；新动作表建成后才释放，失败时上一代仍有效。 */
    const prevHookOffs = snapshotHookOffs(rec);
    /** 048（P2-11）：本次构建的钩子先暂存，成功且仍可用才提交 */
    const pendingHooks = createPendingHooks();
    rec.pending = pendingHooks;
    const buildGen = rec.gen || 0;
    const args = factoryArgsOf({ ...rest, id, rec, pendingHooks });
    const buildOwner = (async () => {
        const built = await runFactoryOnce(factory, args, timeoutMs);
        try {
            return settleFactoryBuild({ id, rec, built, pendingHooks, prevHookOffs, buildGen, hookRegistry: rest.hookRegistry, isActive: rest.isActive });
        }
        finally {
            if (rec.pending === pendingHooks)
                rec.pending = null;
        }
    })();
    const tracked = buildOwner.finally(() => {
        if (rec.building === tracked)
            rec.building = null;
    });
    rec.building = tracked;
    return tracked;
}
/**
 * 加载（或复用缓存里的）inprocess 动作表。
 *
 * 抽出来是因为现在有三个调用方：跑面板动作、预热、读每轮上下文。
 * 三处必须走**同一份缓存**，否则预热出来的 actions 和动作用的是两份实例，
 * 扩展里那些「第一次调用才建客户端」的状态就白热了。
 *
 * @returns {Promise<{ok:true, actions:object}|{ok:false, reason:string}>}
 */
async function ensureActions({ id, root, entry, config = {}, secrets = {}, env = {}, log = () => { }, systemTurn = null,
/**
 * 单文件脚本（任务 032）才传这三项：
 *   · `script` —— 这个 id 是脚本形态，受 `scripts.enabled` 总闸；
 *   · `perms`  —— 声明的权限数组；**`null` / 不传 = 存量扩展**（全量旧行为）；
 *   · `dataDir` —— 给 `fs:data` 拼 `<dataDir>/scripts-data/<id>/`；
 *   · `host`   —— 宿主窄接口（`llm` / `action` / `memory`），没给就不挂键。
 */
script = false, perms = null, dataDir = '', host = {}, cfg = null,
/** 执行形态（C1b PR1）：默认 'inprocess'；不传时下面的现有路径逐字不变 */
runtime = 'inprocess',
/** B2：仅显式预热 / 重载路径（warmInProcess）比较 worker 入口指纹，普通动作不自动重启 */
checkStamp = false,
/** 037：宿主扩展事件钩子注册表（仅进程内扩展传；不传则工厂参数与旧版完全一致） */
hookRegistry = null,
/** 048：扩展可用性判据（宿主注入：已安装 + 未停用 + 未撤回）；不传按可用处理 */
isActive = null,
/** 048：工厂初始化超时（毫秒）；默认 10 秒，测试可注入更短值 */
factoryTimeoutMs = 10_000, }) {
    /**
     * 总闸在**最前面**：停用之后连 import 都不做，缓存里已有的也不复用。
     * 只在脚本形态判 —— 存量扩展不受 `scripts.enabled` 影响（那是新功能的开关，
     * 不是「所有 inprocess 扩展」的开关）。
     */
    if (script === true && !scriptsEnabled(cfg)) {
        return { ok: false, reason: '脚本功能已停用（config.scripts.enabled = false）' };
    }
    /** 054：停用护栏（最早处，覆盖 inprocess 与 worker 两种形态） */
    if (cfg?.scripts?.perScript?.[String(id)]?.disabled === true) {
        return { ok: false, reason: '脚本已停用（面板可重试）' };
    }
    /** 048（P2-10）：停用 / 撤回 / 已卸载的扩展在预热与注册前直接拒绝 */
    if (!isExtActiveNow(isActive, id))
        return { ok: false, reason: '扩展已停用或撤回，跳过初始化' };
    if (runtime === 'worker') {
        return ensureWorkerActions({
            id, root, entry, config, secrets, env, log, script, perms, dataDir, host,
            limits: cfg?.scripts?.limits,
            checkStamp: checkStamp === true,
        });
    }
    const { mod, stamp } = await loadModule({ id, root, entry });
    const factory = mod?.createActions ?? mod?.default?.createActions;
    if (typeof factory !== 'function')
        return { ok: false, reason: '入口没有导出 createActions' };
    const rec = ctxOf(id);
    /** U68：该实例当前代的资源作用域（warmInProcess 已先建新代；懒加载动作在这里补建） */
    const scope = ensureRecScope(id, rec, cfg);
    /**
     * 权限指纹进缓存键（任务 032 的坑 4）：`actions` 只在「内容指纹没变」时复用，
     * 而 `api` 是**建动作表那一刻**按权限拼的。权限改了、内容没改的话，
     * 缓存命中旧 actions —— 表现是「面板上加了 `fs:data`，脚本里 `ctx.fs` 还是
     * undefined，重启才生效」。所以指纹必须把权限集合一起算进去。
     *
     * `~legacy` 与空权限集合（`~`）刻意区分开：前者是「没声明」（全量旧行为），
     * 后者是「声明了、一条都没有」（什么都不给）。两者行为不同，不能共用缓存键。
     */
    const permKey = perms === null || perms === undefined
        ? '~legacy'
        : `~${normalizePerms(perms).perms.slice().sort().join(',')}`;
    /**
     * **原地更新**，不是替换引用：工厂可能持有 `config` 这个对象，
     * 换引用等于它手里那个还是旧的。先清空再赋值，删掉的键也能同步消失
     * （否则「取消勾选某个项」之后旧值会一直留着）。
     * 一小撮宿主侧信息（`env`，如共享依赖路径）同样原地更新。
     */
    syncCtxRefs(rec.ctx, config, secrets, env);
    /** actions 也按内容指纹缓存：每次点击都重建 api 客户端会重复握手（U68：scope 换代也重建） */
    const scopeGen = scope ? scope.gen : 0;
    let actions = rec.actionsStamp === stamp && rec.permKey === permKey && rec.scopeGen === scopeGen
        ? rec.actions
        : null;
    if (!actions) {
        /**
         * **并发去重**：预热（每轮上下文）和面板动作可能同时到达——第一轮对话
         * 触发预热、用户恰好又点了按钮。没有这层的话 `factory` 会被调多次，
         * 扩展里「第一次调用才建客户端」的状态就分裂了（2026-12-04 对抗测试
         * 实测并发场景建了 3 次）。后来者直接等同一个 Promise。
         */
        if (!rec.building) {
            startFactoryBuild({
                id, rec, factory, scope, log, systemTurn, perms, dataDir, host,
                hookRegistry, script, isActive, timeoutMs: factoryTimeoutOf(factoryTimeoutMs),
            });
        }
        const built = await rec.building;
        if (!built.ok)
            return built;
        actions = built.actions;
    }
    rec.stamp = stamp;
    rec.mod = mod;
    rec.actions = actions;
    rec.actionsStamp = stamp;
    /** 记住这次的权限集合与形态：`readInProcessContext()` 同步读它判 `context:inject` */
    rec.permKey = permKey;
    rec.perms = perms === null || perms === undefined ? null : normalizePerms(perms).perms;
    rec.script = script === true;
    rec.scopeGen = scopeGen;
    return { ok: true, actions };
}
/**
 * 预热：把 inprocess 模块加载进来并建好动作表。
 *
 * 为什么需要它：`loadModule()` 里是 `await import()`，天生异步；而每轮注入
 * 走的是 `systemPrompt.context` 的 `text()`，那条路**必须同步**（见 `host.js`
 * 里那句「text() 是同步的」）。所以把「异步加载」和「同步读取」拆成两步：
 * 启动时预热一次，之后每轮只读缓存。
 *
 * 预热失败不抛：一个写坏的扩展不该让宿主起不来，也不该让别的扩展跟着失效。
 * 没预热成功时 `readInProcessContext` 返回空串，行为和「这个扩展不提供上下文」一致。
 */
export async function warmInProcess(opts = {}) {
    if (!opts?.id || !opts?.root || !opts?.entry)
        return { ok: false, reason: '缺参数' };
    const id = String(opts.id);
    /** 重新预热 = 解除 forget 留下的停止标记（允许再次为它起 worker） */
    forgotten.delete(id);
    const cfg = opts.cfg || null;
    const sc = resolveScopeConfig(cfg);
    const rec = ctxOf(id);
    /**
     * U68 / D68-2：每次预热建新一代作用域（gen 自增）；新代 warm 成功后才 dispose 旧代，
     * 失败则保留旧代（对齐 worker「先起新后停旧」）。enabled=false 时不建 scope。
     */
    const oldScope = rec.scope && rec.scope.state === 'active' ? rec.scope : null;
    let newScope = null;
    if (sc.enabled) {
        try {
            newScope = getScopeRegistry().create(id, cfg);
        }
        catch {
            newScope = null;
        }
        if (newScope)
            rec.scope = newScope;
    }
    else if (rec.scope) {
        const stale = rec.scope;
        rec.scope = null;
        rec.scopeGen = 0;
        try {
            void stale.dispose('disable');
        }
        catch { /* 旁路 */ }
    }
    try {
        /** B2：预热 / 重载路径显式比较 worker 入口指纹（动作调用路径不传 checkStamp） */
        const r = await ensureActions({ ...opts, checkStamp: true });
        if (!r.ok) {
            if (newScope) {
                if (rec.scope === newScope)
                    rec.scope = oldScope || null;
                try {
                    void newScope.dispose('reload');
                }
                catch { /* 旁路 */ }
            }
            return r;
        }
        if (oldScope && oldScope !== newScope) {
            try {
                void oldScope.dispose('reload');
            }
            catch { /* 旧代释放失败不影响新代 */ }
        }
        return { ok: true };
    }
    catch (e) {
        if (newScope) {
            if (rec.scope === newScope)
                rec.scope = oldScope || null;
            try {
                void newScope.dispose('reload');
            }
            catch { /* 旁路 */ }
        }
        return { ok: false, reason: String(e?.message ?? e) };
    }
}
/**
 * B2 显式热重载（104 子方案 §Q3 / §4.3）：给 `extensions.dev.reload` 与面板
 * 「重载」按钮用，不改 `warmInProcess` 原有语义。
 *
 * 两种调用形态：
 *   · `reloadInProcess(id)` 或 `reloadInProcess({ id })` —— 只清模块缓存
 *     （`clearInProcessCache` + 清 `forgotten`），下次预热 / 动作重新 `import`；
 *   · `reloadInProcess({ id, root, entry, ...warmOpts })` —— 清缓存后立刻
 *     重新预热并返回 `warmInProcess` 的结果（附 `mode`）。
 *
 * 两条口径：
 *   · **worker 形态不清缓存**：交给 `ensureWorkerActions` 的入口指纹换新
 *     （先起新 worker、ready 后才停旧；新起失败保留旧 worker 可用）；
 *   · **停用门最先生效**：`perScript[id].disabled` 或 `script===true` 且
 *     `scripts.enabled=false` → 清掉旧缓存并返回
 *     `{ ok:false, disabled:true, reason:'disabled' }`，不重启。
 */
export async function reloadInProcess(opts = {}) {
    const o = typeof opts === 'string' ? { id: opts } : (opts && typeof opts === 'object' ? opts : {});
    const id = String(o.id ?? '').trim();
    if (!id)
        return { ok: false, reason: '缺参数' };
    const cfg = o.cfg || null;
    const disabledByCfg = cfg?.scripts?.perScript?.[id]?.disabled === true;
    const disabledByGate = o.script === true && !scriptsEnabled(cfg);
    if (disabledByCfg || disabledByGate) {
        forgotten.delete(id);
        clearInProcessCache(id, 'disable');
        return {
            ok: false,
            id,
            disabled: true,
            reason: 'disabled',
            message: disabledByCfg ? '脚本已停用（面板可重试）' : '脚本功能已停用（config.scripts.enabled = false）',
        };
    }
    const mode = String(o.runtime ?? 'inprocess') === 'worker' ? 'worker' : 'inprocess';
    if (mode === 'worker') {
        if (!o.root || !o.entry) {
            clearInProcessCache(id, 'reload');
            forgotten.delete(id);
            return { ok: true, id, cleared: true, mode };
        }
        const r = await warmInProcess(o);
        return { ...r, id, mode };
    }
    if (!o.root || !o.entry) {
        clearInProcessCache(id, 'reload');
        forgotten.delete(id);
        return { ok: true, id, cleared: true, mode };
    }
    /**
     * U68：inprocess 重载不再「先清缓存再预热」——`warmInProcess` 先建新代作用域并
     * 重建动作表，成功后才 dispose 旧代（先起新后停旧）；失败时旧代仍可用。
     */
    forgotten.delete(id);
    const r = await warmInProcess(o);
    return { ...r, id, mode };
}
/**
 * 这个扩展的 inprocess 模块热过没有（动作表已建好）。
 *
 * 给宿主判断「要不要踢一次预热」用。不能靠 `readInProcessContext` 返回空串来
 * 判断——扩展完全可能热好了但这一轮就是不想注入（返回空串是合法结果）。
 */
export function isInProcessWarm(id) {
    const rec = cache.get(String(id ?? ''));
    /** worker 形态看 host.isWarm()（PR1） */
    if (rec?.worker)
        return Boolean(rec.worker.isWarm());
    return Boolean(rec?.actions);
}
/**
 * 读一次 inprocess 上下文（**同步**）。
 *
 * 扩展在 `createActions()` 返回的对象里实现一个 `__context({ chatId, userText })`
 * 就能参与每轮注入——返回字符串，宿主拼进 system prompt 的 order 895 那段。
 *
 * 为什么用 `__context` 这个保留名而不是新开一个导出：动作表和上下文都从
 * 同一个 `createActions()` 出来，扩展只写一个入口、宿主只走一条加载路径，
 * 也就不存在「两个入口的 config 是不是同一份」这种问题。
 *
 * 三道防线：
 *   · 没预热过（或预热失败）→ 空串，不阻塞对话；
 *   · 扩展写成 async（返回 Promise）→ 也当空串，绝不让 Promise 混进同步链路；
 *   · 抛错 → 吞掉并返回空串，注入失败不该影响她正常回话。
 *
 * @returns {string} 已经按单段上限截断
 */
export function readInProcessContext(id, { chatId = '', userText = '' } = {}) {
    const rec = cache.get(id);
    /**
     * 脚本没声明 `context:inject` → **连调都不调**（任务 032）。
     *
     * 判据取自缓存里上次 `ensureActions` 记下的形态：这里是同步链路，
     * 没法现读清单。存量扩展 `rec.script === false`，这条路完全不走，
     * 行为与改动前一致。
     *
     * 为什么不「调用后丢弃返回值」：`__context` 是扩展代码，调用本身就可能
     * 有副作用（写文件、发请求）。没授权就不该让它跑。
     */
    if (rec?.script && !hasPerm(rec.perms, 'context:inject'))
        return '';
    /** worker 形态（C1b PR1/PR2）：只做同步捞，预取在 onInbound 里接线 */
    if (rec?.worker) {
        const key = contextKeyOf(chatId, userText);
        const out = rec.worker.readContextSync(key);
        const k = `${String(id)}\x1f${key}`;
        if (typeof out === 'string' && out) {
            stats.hit++;
            const at = ctxSentAt.get(k);
            if (at !== undefined) {
                stats.samples.push(Date.now() - at);
                while (stats.samples.length > 50)
                    stats.samples.shift();
            }
            return out.length > MAX_CONTEXT_CHARS ? out.slice(0, MAX_CONTEXT_CHARS) : out;
        }
        if (ctxSentAt.has(k))
            stats.miss++;
        else
            stats.cold++;
        return '';
    }
    try {
        // 读取访问器本身也会进入扩展代码。
        const fn = rec?.actions?.__context;
        if (typeof fn !== 'function')
            return '';
        const out = fn({ chatId: String(chatId ?? ''), userText: String(userText ?? '') });
        /**
         * 返回 thenable 说明扩展把 `__context` 写成了 async —— 这里**必须接住它的
         * rejection**。Node 22 默认 `--unhandled-rejections=throw`，一个异步抛错
         * 会把整个宿主进程带下去（2026-12-04 对抗测试实测：`node probe3b.mjs`
         * 直接 EXIT=1，而仓库里没有任何 `unhandledRejection` 监听）。
         * 光判断「不是字符串就返回空」是不够的——Promise 被丢弃时拒绝无人接。
         */
        if (out && typeof out.then === 'function') {
            try {
                out.then(() => { }, () => { });
            }
            catch { /* then 本身抛了也只能算了 */ }
            return '';
        }
        if (typeof out !== 'string')
            return '';
        return out.length > MAX_CONTEXT_CHARS ? out.slice(0, MAX_CONTEXT_CHARS) : out;
    }
    catch {
        return '';
    }
}
/**
 * Promise.race 只停止等待。按动作表实例隔离超时后仍在执行的动作，直至所有
 * 已超时调用结算；不把超时误作「没实现」再投递给 MCP。重建动作表自然换代。
 */
const overdues = new WeakMap();
function trackOverdue(actions, action, pending) {
    const counts = overdues.get(actions) ?? new Map();
    overdues.set(actions, counts);
    counts.set(action, (counts.get(action) ?? 0) + 1);
    const release = () => {
        const remaining = counts.get(action) - 1;
        if (remaining)
            counts.set(action, remaining);
        else
            counts.delete(action);
    };
    void pending.then(release, release);
}
/**
 * 跑一个动作。
 *
 * @returns {Promise<{handled:boolean, result?:any, reason?:string}>}
 *   `handled:false` 表示这个动作模块没实现（或没导出 createActions），
 *   调用方应当回落到 MCP 队列 —— 两种形态可以混着用。
 */
export async function runInProcessAction({ id, root, entry, action, payload = null, config = {}, secrets = {}, env = {}, log = () => { }, timeoutMs = 0,
/** 宿主内部「系统会话轮次」：让进程内扩展像 aurabot 那样直接跑一轮模型 */
systemTurn = null,
/** 单文件脚本（任务 032）：见 `ensureActions` 的同名参数 */
script = false, perms = null, dataDir = '', host = {}, cfg = null,
/** 执行形态（C1b PR1）：默认 'inprocess'；不传时下面现有路径逐字不变 */
runtime = 'inprocess',
/** 037：扩展事件钩子注册表（宿主对进程内扩展传入；脚本不传） */
hookRegistry = null,
/** 048：扩展可用性判据 / 工厂初始化超时（透传给 ensureActions） */
isActive = null, factoryTimeoutMs = 10_000, } = {}) {
    if (!id || !root || !entry)
        return { handled: false, reason: '缺参数' };
    /** 054：停用护栏（与 ensureActions 同口径，返回 handled:false） */
    if (cfg?.scripts?.perScript?.[String(id)]?.disabled === true) {
        return { handled: false, reason: '脚本已停用（面板可重试）' };
    }
    /** U68：作用域已释放则拒绝（失败关闭，不悄悄重建） */
    const before = cache.get(id);
    if (before?.scope && before.scope.state !== 'active') {
        return { handled: false, reason: '扩展资源作用域已释放（E_SCOPE_DISPOSED）' };
    }
    if (runtime === 'worker') {
        const loaded = await ensureActions({
            id, root, entry, config, secrets, env, log, systemTurn,
            script, perms, dataDir, host, cfg, runtime, hookRegistry, isActive, factoryTimeoutMs,
        });
        if (!loaded.ok)
            return { handled: false, reason: loaded.reason };
        const rec = cache.get(id);
        if (!rec?.worker)
            return { handled: false };
        if (!rec.remoteActions || !rec.remoteActions.has(action))
            return { handled: false };
        /** 054：maxQueue 只做拒绝（不排队），在途 >= maxQueue 直接 handled:false */
        const maxQueueRaw = Number(cfg?.scripts?.limits?.maxQueue);
        const maxQueue = Number.isFinite(maxQueueRaw) && maxQueueRaw > 0 ? Math.floor(maxQueueRaw) : 4;
        if (rec.worker.pendingCount() >= maxQueue) {
            return { handled: false, reason: '队列已满' };
        }
        /** 没显式传 timeoutMs 时交给 worker 宿主按 `limits.actionMs` 兜底（053b） */
        return await rec.worker.runAction(action, payload, {
            ...(Number(timeoutMs) > 0 ? { timeoutMs: Number(timeoutMs) } : {}),
            config, secrets, env,
        });
    }
    const loaded = await ensureActions({
        id, root, entry, config, secrets, env, log, systemTurn,
        script, perms, dataDir, host, cfg, hookRegistry, isActive, factoryTimeoutMs,
    });
    if (!loaded.ok)
        return { handled: false, reason: loaded.reason };
    const rec = cache.get(id);
    if (rec?.scope && rec.scope.state !== 'active') {
        return { handled: false, reason: '扩展资源作用域已释放（E_SCOPE_DISPOSED）' };
    }
    if (overdues.get(loaded.actions)?.has(action)) {
        throw Object.assign(new Error(`动作 ${action} 上次超时后仍在执行`), { code: 'E_ACTION_STILL_RUNNING' });
    }
    const fn = loaded.actions[action];
    if (typeof fn !== 'function')
        return { handled: false };
    const waitMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 30_000;
    const pending = Promise.resolve().then(() => fn(payload ?? {}));
    let timer = null;
    try {
        const out = await Promise.race([
            pending,
            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    trackOverdue(loaded.actions, action, pending);
                    const error = new Error(`动作 ${action} 超过 ${Math.round(waitMs / 1000)} 秒没返回`);
                    reject(Object.assign(error, { code: 'E_ACTION_TIMEOUT' }));
                }, waitMs);
            }),
        ]);
        return { handled: true, result: out };
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
