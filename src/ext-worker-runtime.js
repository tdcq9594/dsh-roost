/**
 * 扩展/脚本 worker 侧运行时（C1b PR1）
 * ============================================================
 *
 * 由 `ext-worker-host.ts` 用
 *   `new Worker(new URL('./ext-worker-runtime.js', import.meta.url), …)`
 * 起起来（**必须 `./` 相对**：`build:ts` 把 `ts-src` 平铺到 `src/`）。
 *
 * 这里只做四件事：
 *   1. 从 `workerData` 取结构化克隆过来的参数（**不许塞宿主对象/闭包**）；
 *   2. 按内容 sha256 指纹 `import()` 脚本入口；
 *   3. 复用 `ext-script-perms.js` 的 `buildScriptApi` 造 `api`，其中
 *      `api.fs` / `api.http` 在 worker 内直接可用，`llm` / `action` /
 *      `memory` / `history` 换成 RPC 代理回宿主；
 *   4. 收 `action` / `context` / `config` / `ping` 消息并回结果。
 *
 * 两条协议红线：
 *   · `__context` 结果**只从 ctxPort 发**，绝不走 parentPort；
 *   · 顶层错误发 `{ type: 'fatal', phase, error }` 后**不退出**（等宿主
 *     terminate，避免「自己退出」被记成崩溃）。
 *
 * 日志：worker 内自己造（`console.error`），不回传 `{ type: 'log' }` 消息
 * —— `log` 是宿主对象，不能跨线程塞进 `workerData`。
 */
import { parentPort, workerData } from 'node:worker_threads';
import { statSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCRIPT_MAX_BYTES, buildScriptApi } from './ext-script-perms.js';
const data = (workerData || {});
const { id, root, entry, config = {}, secrets = {}, env = {}, perms = null, script = false, dataDir = '', limits = {}, } = data;
/** 单次 `__context` 上限（053b）：超时只放弃本轮、发空串，不退出不杀 worker */
const contextMs = Number(limits?.contextMs) > 0 ? Number(limits.contextMs) : 2000;
const port = parentPort;
if (!port) {
    throw new Error('ext-worker-runtime 只能在 worker_threads 中运行');
}
/** worker 内自造日志（选 console.error，不回传 log 消息）。 */
const log = (m) => {
    try {
        console.error(`[ext-worker:${id}] ${String(m ?? '')}`);
    }
    catch { /* 忽略 */ }
};
/**
 * 工厂持有的三个引用：`config` / `secrets` / `env`。
 * `config` 消息必须**原地清空再赋值**，换引用等于面板改了没反应。
 */
const ctx = {
    config: config && typeof config === 'object' ? config : {},
    secrets: secrets && typeof secrets === 'object' ? secrets : {},
    env: env && typeof env === 'object' ? env : {},
};
/** worker → 宿主的 RPC（`api.llm` / `action` / `memory` / `history`）。 */
let rpcSeq = 0;
const pendingRpc = new Map();
const call = (method, args) => new Promise((resolveCall, rejectCall) => {
    const rid = ++rpcSeq;
    pendingRpc.set(rid, { resolve: resolveCall, reject: rejectCall });
    try {
        port.postMessage({ type: 'rpc', rid, method, args });
    }
    catch (e) {
        pendingRpc.delete(rid);
        rejectCall(e);
    }
});
/**
 * 宿主窄接口的 RPC 代理。
 * 方法名对齐宿主 `scriptHostOf(id)` 返回的 `scriptLlm` / `scriptAction` /
 * `scriptMemory` / `scriptHistory`；权限判定只在宿主那一处，这里不重判。
 */
const rpcHost = {
    llm: (prompt, opts) => call('llm', [prompt, opts]),
    action: (name, payload) => call('action', [name, payload]),
    memory: {
        search: (opts) => call('memory.search', [opts]),
        recent: (n) => call('memory.recent', [n]),
        byDay: (day) => call('memory.byDay', [day]),
    },
    history: {
        recent: (opts) => call('history.recent', [opts]),
        search: (opts) => call('history.search', [opts]),
        around: (opts) => call('history.around', [opts]),
    },
};
let actions = null;
let actionNames = [];
let hasContext = false;
let ctxPort = null;
let readyResolve = null;
const readyPromise = new Promise((r) => { readyResolve = r; });
function clearAndAssign(target, source) {
    if (!target || typeof target !== 'object')
        return;
    for (const k of Object.keys(target))
        delete target[k];
    if (source && typeof source === 'object')
        Object.assign(target, source);
}
function applyConfig(nextConfig, nextSecrets, nextEnv) {
    clearAndAssign(ctx.config, nextConfig);
    clearAndAssign(ctx.secrets, nextSecrets);
    clearAndAssign(ctx.env, nextEnv);
}
function safeJoin(baseRoot, entryRel) {
    const base = resolve(String(baseRoot));
    const abs = resolve(base, String(entryRel));
    const back = relative(base, abs);
    if (!back || back === '..' || back.startsWith(`..${sep}`)) {
        throw new Error('入口文件必须在扩展目录内');
    }
    return abs;
}
async function loadScript() {
    const abs = safeJoin(root, entry);
    const st = statSync(abs);
    if (!st.isFile())
        throw new Error(`${entry} 不是文件`);
    if (Number(SCRIPT_MAX_BYTES) > 0 && st.size > Number(SCRIPT_MAX_BYTES)) {
        throw new Error(`入口文件超过 ${Math.round(Number(SCRIPT_MAX_BYTES) / 1024)}KB（实际 ${Math.round(st.size / 1024)}KB），拒绝加载`);
    }
    const bytes = readFileSync(abs);
    if (Number(SCRIPT_MAX_BYTES) > 0 && bytes.length > Number(SCRIPT_MAX_BYTES)) {
        throw new Error(`入口文件超过 ${Math.round(Number(SCRIPT_MAX_BYTES) / 1024)}KB（实际 ${Math.round(bytes.length / 1024)}KB），拒绝加载`);
    }
    /** 内容 sha256 破 ESM 缓存（照 ext-inprocess 现有做法） */
    const stamp = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    return import(`${pathToFileURL(abs).href}?v=${stamp}`);
}
async function handleAction(msg) {
    const rid = msg.rid;
    try {
        const fn = actions?.[msg.name];
        if (typeof fn !== 'function')
            throw new Error(`动作 ${String(msg.name ?? '')} 不存在`);
        const value = await fn(msg.payload ?? {});
        port.postMessage({ type: 'actionResult', rid, ok: true, value });
    }
    catch (e) {
        try {
            port.postMessage({ type: 'actionResult', rid, ok: false, error: String(e?.message ?? e) });
        }
        catch { /* 忽略 */ }
    }
}
async function handleContext(msg) {
    if (!hasContext)
        return;
    let text = '';
    let timer = null;
    try {
        const out = await Promise.race([
            Promise.resolve().then(() => actions.__context({ chatId: msg.chatId, userText: msg.userText })),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve(''), contextMs);
                timer?.unref?.();
            }),
        ]);
        text = typeof out === 'string' ? out : '';
    }
    catch {
        text = '';
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
    /** 红线：context 结果只从 ctxPort 发，绝不走 parentPort。 */
    if (ctxPort) {
        try {
            ctxPort.postMessage({ cid: msg.cid, key: msg.key, text });
        }
        catch { /* 忽略 */ }
    }
}
async function handleMessage(msg) {
    if (msg.type === 'config') {
        applyConfig(msg.config, msg.secrets, msg.env);
        return;
    }
    if (msg.type === 'action') {
        await handleAction(msg);
        return;
    }
    if (msg.type === 'context') {
        await handleContext(msg);
    }
}
/**
 * 用 `onmessage` 而不是 `on('message')`：转移过来的 `MessagePort` 在
 * `event.ports[0]` 里（`on('message')` 拿不到 transferred port）。
 */
port.onmessage = (ev) => {
    const msg = ev?.data;
    if (!msg || typeof msg !== 'object')
        return;
    if (msg.type === 'attach-ctx-port') {
        ctxPort = ev?.ports?.[0] || null;
        return;
    }
    if (msg.type === 'rpc-result') {
        const p = pendingRpc.get(msg.rid);
        if (!p)
            return;
        pendingRpc.delete(msg.rid);
        if (msg.ok)
            p.resolve(msg.value);
        else
            p.reject(new Error(String(msg.error ?? 'RPC 失败')));
        return;
    }
    if (msg.type === 'ping') {
        port.postMessage({ type: 'pong', n: msg.n });
        return;
    }
    void readyPromise.then(() => handleMessage(msg));
};
(async () => {
    let phase = 'import';
    try {
        const mod = await loadScript();
        phase = 'createActions';
        const factory = mod?.createActions ?? mod?.default?.createActions;
        if (typeof factory !== 'function')
            throw new Error('入口没有导出 createActions');
        const api = buildScriptApi({ id, perms, dataDir, host: rpcHost });
        const made = await factory({
            config: ctx.config,
            secrets: ctx.secrets,
            env: ctx.env,
            log,
            id,
            systemTurn: null,
            api,
        });
        if (!made || typeof made !== 'object')
            throw new Error('createActions 没返回对象');
        actions = made;
        /** `__context` 是保留键，不算动作 */
        actionNames = Object.keys(actions).filter((k) => k !== '__context' && typeof actions[k] === 'function');
        hasContext = typeof actions.__context === 'function';
        port.postMessage({ type: 'ready', actionNames, hasContext });
        if (readyResolve)
            readyResolve();
    }
    catch (e) {
        const error = String(e?.message ?? e);
        try {
            port.postMessage({ type: 'fatal', phase, error });
        }
        catch { /* 忽略 */ }
        /** 红线：顶层错误后不退出，等宿主 terminate。 */
    }
})();
