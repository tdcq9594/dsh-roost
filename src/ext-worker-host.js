/**
 * 扩展/脚本 worker 宿主侧（C1b PR1）
 * ============================================================
 *
 * 职责（PR1 最小集，不写退避/心跳/停用）：
 *   · 起 `worker_threads.Worker`，路径必须 `'./ext-worker-runtime.js'` 相对
 *     （产物平铺在 `src/`）；
 *   · `execArgv: []` 不许省：否则宿主的 `--inspect` / `--max-old-space-size`
 *     会被继承进 worker；`resourceLimits` 96 / 16 / 4 写死（配置键在 PR2）；
 *   · 双端口：主通道 `worker.on('message')` 走 RPC / 生命周期；context 走
 *     单独的 `MessageChannel`，宿主侧 `port1` **只准 `receiveMessageOnPort`**
 *     同步捞，绝不注册 message 监听（`receiveMessageOnPort` 与事件监听会争抢
 *     同一队列，混用会让命中率看运气）；
 *   · 启动 10s 超时、动作 30s 超时后 `terminate()`、`stop()` 关端口并
 *     markClosed；
 *   · RPC 回调不在这里实现，由 `ext-inprocess.ts` 注入（复用 `scriptHostOf`）。
 *
 * 日志：worker 的 `'error'` / `'exit'` 都要 `log.warn` 一行留痕。
 */
import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
/** 启动上限：`ready` 10s 未到 → terminate */
const START_TIMEOUT_MS = 10_000;
/** 动作默认上限（与进程内同档） */
const ACTION_TIMEOUT_MS = 30_000;
/** RPC 默认上限（与动作同档） */
const RPC_TIMEOUT_MS = 30_000;
/** context 缓存上限 32 条；TTL 8s 与预取一起在 PR2 接线，这里先按同口径落缓存 */
const CTX_CACHE_MAX = 32;
const CTX_TTL_MS = 8_000;
export function createWorkerHost({ id, root, entry, dataDir = '', log = null, onRpc = null, limits = null, } = {}) {
    const warn = (m) => {
        try {
            if (log && typeof log.warn === 'function')
                log.warn(m);
            else if (typeof log === 'function')
                log(m);
        }
        catch { /* 日志失败不影响主流程 */ }
    };
    /** 053b：资源上限与超时读 `config.scripts.limits`，缺省回落 PR1 常量 */
    const memMbRaw = Number(limits?.memMb);
    const memMb = Math.min(1024, Math.max(32, Number.isFinite(memMbRaw) && memMbRaw > 0 ? Math.round(memMbRaw) : 96));
    const youngMb = Math.max(4, Math.round(memMb / 6));
    const actionTimeoutMs = Number(limits?.actionMs) > 0 ? Number(limits.actionMs) : ACTION_TIMEOUT_MS;
    const contextMs = Number(limits?.contextMs) > 0 ? Number(limits.contextMs) : 2000;
    let worker = null;
    let ctxPort = null;
    let warm = false;
    let closed = false;
    let actionNames = [];
    let hasContext = false;
    let rpcHandler = onRpc;
    let actionSeq = 0;
    let ctxSeq = 0;
    let startingPromise = null;
    let startCtl = null;
    /** rid -> { timer, resolve } */
    const pendingActions = new Map();
    /** rid -> { timer } */
    const pendingRpc = new Map();
    /** key -> { text, at } */
    const ctxCache = new Map();
    function settleStart(v) {
        if (!startCtl)
            return;
        const ctl = startCtl;
        startCtl = null;
        startingPromise = null;
        clearTimeout(ctl.timer);
        ctl.finish(v);
    }
    function drainCtx() {
        if (!ctxPort)
            return;
        for (;;) {
            let got;
            try {
                got = receiveMessageOnPort(ctxPort);
            }
            catch {
                break;
            }
            if (!got)
                break;
            const msg = got.message;
            if (!msg || typeof msg !== 'object')
                continue;
            if (typeof msg.key !== 'string')
                continue;
            ctxCache.delete(msg.key);
            ctxCache.set(msg.key, { text: typeof msg.text === 'string' ? msg.text : '', at: Date.now() });
            while (ctxCache.size > CTX_CACHE_MAX) {
                const oldest = ctxCache.keys().next().value;
                ctxCache.delete(oldest);
            }
        }
    }
    function onWorkerMessage(w, msg) {
        if (!msg || typeof msg !== 'object')
            return;
        switch (msg.type) {
            case 'ready': {
                actionNames = Array.isArray(msg.actionNames) ? msg.actionNames.map(String) : [];
                hasContext = msg.hasContext === true;
                warm = true;
                settleStart({ ok: true, actionNames, hasContext });
                break;
            }
            case 'fatal': {
                warn(`worker ${id} 致命错误（${String(msg.phase ?? '')}）：${String(msg.error ?? '')}`);
                warm = false;
                settleStart({ ok: false, reason: String(msg.error ?? 'worker 致命错误') });
                /** worker 自己不退出（避免记成崩溃），由宿主 terminate 收尾 */
                void w.terminate().catch(() => { });
                break;
            }
            case 'actionResult': {
                const p = pendingActions.get(msg.rid);
                if (!p)
                    break;
                clearTimeout(p.timer);
                pendingActions.delete(msg.rid);
                if (msg.ok)
                    p.resolve({ handled: true, result: msg.value });
                else
                    p.resolve({ handled: false, reason: String(msg.error ?? '动作执行失败') });
                break;
            }
            case 'rpc': {
                handleRpc(msg);
                break;
            }
            case 'pong': {
                /** PR1 只收，不做判定（心跳判定在 PR3） */
                break;
            }
            default:
                break;
        }
    }
    function onWorkerExit(w, code) {
        warn(`worker ${id} 退出（code=${String(code)}）`);
        if (worker === w) {
            warm = false;
            worker = null;
        }
        if (ctxPort) {
            try {
                ctxPort.close();
            }
            catch { /* 忽略 */ }
            ctxPort = null;
        }
        for (const [rid, p] of pendingActions) {
            clearTimeout(p.timer);
            pendingActions.delete(rid);
            try {
                p.resolve({ handled: false, reason: 'worker 已退出' });
            }
            catch { /* 忽略 */ }
        }
        for (const [rid, r] of pendingRpc) {
            clearTimeout(r.timer);
            pendingRpc.delete(rid);
        }
        settleStart({ ok: false, reason: `worker 启动失败（exit ${String(code)}）` });
    }
    function replyRpc(rid, ok, payload) {
        if (closed || !worker)
            return;
        try {
            if (ok)
                worker.postMessage({ type: 'rpc-result', rid, ok: true, value: payload });
            else
                worker.postMessage({ type: 'rpc-result', rid, ok: false, error: String(payload ?? '') });
        }
        catch (e) {
            warn(`worker ${id} 回写 RPC 失败：${String(e?.message ?? e)}`);
        }
    }
    function handleRpc(msg) {
        const rid = msg.rid;
        const method = String(msg.method ?? '');
        const args = Array.isArray(msg.args) ? msg.args : [];
        const entry = { timer: null };
        entry.timer = setTimeout(() => {
            if (!pendingRpc.has(rid))
                return;
            pendingRpc.delete(rid);
            replyRpc(rid, false, `RPC ${method} 超时（${RPC_TIMEOUT_MS}ms）`);
        }, RPC_TIMEOUT_MS);
        pendingRpc.set(rid, entry);
        Promise.resolve()
            .then(() => {
            if (typeof rpcHandler !== 'function')
                throw new Error('宿主未注入 RPC 回调');
            return rpcHandler(method, args);
        })
            .then((value) => {
            const cur = pendingRpc.get(rid);
            if (!cur)
                return;
            clearTimeout(cur.timer);
            pendingRpc.delete(rid);
            replyRpc(rid, true, value);
        })
            .catch((e) => {
            const cur = pendingRpc.get(rid);
            if (!cur)
                return;
            clearTimeout(cur.timer);
            pendingRpc.delete(rid);
            replyRpc(rid, false, String(e?.message ?? e));
        });
    }
    function spawnWorker(opts) {
        const workerData = {
            id,
            root,
            entry,
            config: opts?.config && typeof opts.config === 'object' ? opts.config : {},
            secrets: opts?.secrets && typeof opts.secrets === 'object' ? opts.secrets : {},
            env: opts?.env && typeof opts.env === 'object' ? opts.env : {},
            perms: opts?.perms === undefined ? null : opts.perms,
            script: opts?.script === true,
            dataDir: dataDir || '',
            /** 只传 contextMs：动作超时在宿主侧，不进 workerData */
            limits: { contextMs },
        };
        const w = new Worker(new URL('./ext-worker-runtime.js', import.meta.url), {
            workerData,
            /** 红线：不继承宿主 --inspect / --max-old-space-size */
            execArgv: [],
            /** 053b：读 config.scripts.limits（memMb / 新生代取 memMb/6 / stackSizeMb 不变） */
            resourceLimits: { maxOldGenerationSizeMb: memMb, maxYoungGenerationSizeMb: youngMb, stackSizeMb: 4 },
        });
        worker = w;
        w.on('message', (msg) => onWorkerMessage(w, msg));
        w.on('error', (e) => {
            warn(`worker ${id} 错误：${String(e?.message ?? e)}`);
        });
        w.on('exit', (code) => onWorkerExit(w, code));
        w.on('messageerror', (e) => {
            warn(`worker ${id} messageerror：${String(e?.message ?? e)}`);
        });
        const { port1, port2 } = new MessageChannel();
        ctxPort = port1;
        /** 主通道与 ctx 通道分开；宿主侧 port1 只做同步捞，不注册 message 监听 */
        w.postMessage({ type: 'attach-ctx-port' }, [port2]);
    }
    function start(opts = {}) {
        if (closed)
            return Promise.resolve({ ok: false, reason: 'worker 已关闭' });
        if (warm && worker)
            return Promise.resolve({ ok: true, actionNames, hasContext });
        if (startingPromise)
            return startingPromise;
        if (opts && typeof opts.onRpc === 'function')
            rpcHandler = opts.onRpc;
        let resolveStart = () => { };
        startingPromise = new Promise((resolve) => { resolveStart = resolve; });
        const timer = setTimeout(() => {
            if (!startCtl)
                return;
            const w = worker;
            startCtl = null;
            startingPromise = null;
            warm = false;
            (async () => {
                if (w) {
                    try {
                        await w.terminate();
                    }
                    catch { /* 忽略 */ }
                }
                if (worker === w)
                    worker = null;
                if (ctxPort) {
                    try {
                        ctxPort.close();
                    }
                    catch { /* 忽略 */ }
                    ctxPort = null;
                }
                resolveStart({ ok: false, reason: 'worker 启动超时' });
            })();
        }, START_TIMEOUT_MS);
        startCtl = { timer, finish: resolveStart };
        try {
            spawnWorker(opts);
        }
        catch (e) {
            const ctl = startCtl;
            startCtl = null;
            startingPromise = null;
            if (ctl)
                clearTimeout(ctl.timer);
            resolveStart({ ok: false, reason: `worker 启动失败：${String(e?.message ?? e)}` });
        }
        return startingPromise;
    }
    function refreshConfig(config = {}, secrets = {}, env = {}) {
        if (closed || !worker)
            return;
        try {
            worker.postMessage({
                type: 'config',
                config: config || {},
                secrets: secrets || {},
                env: env || {},
            });
        }
        catch (e) {
            warn(`worker ${id} 更新配置失败：${String(e?.message ?? e)}`);
        }
    }
    function requestContext(key, chatId = '', userText = '') {
        if (closed || !worker || !warm)
            return;
        try {
            worker.postMessage({
                type: 'context',
                cid: ++ctxSeq,
                key: String(key ?? ''),
                chatId: String(chatId ?? ''),
                userText: String(userText ?? ''),
            });
        }
        catch (e) {
            warn(`worker ${id} 发送 context 请求失败：${String(e?.message ?? e)}`);
        }
    }
    function readContextSync(key) {
        const k = String(key ?? '');
        drainCtx();
        const hit = ctxCache.get(k);
        if (!hit)
            return '';
        if (Date.now() - hit.at > CTX_TTL_MS) {
            ctxCache.delete(k);
            return '';
        }
        return typeof hit.text === 'string' ? hit.text : '';
    }
    function runAction(name, payload = null, opts = {}) {
        if (closed)
            return Promise.resolve({ handled: false, reason: 'worker 已关闭' });
        if (!warm || !worker)
            return Promise.resolve({ handled: false, reason: 'worker 未就绪' });
        const action = String(name ?? '');
        if (!actionNames.includes(action))
            return Promise.resolve({ handled: false });
        const { timeoutMs, config, secrets, env } = opts || {};
        if (config !== undefined || secrets !== undefined || env !== undefined) {
            refreshConfig(config || {}, secrets || {}, env || {});
        }
        const rid = ++actionSeq;
        const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : actionTimeoutMs;
        return new Promise((resolve) => {
            let settled = false;
            const done = (v) => {
                if (settled)
                    return;
                settled = true;
                resolve(v);
            };
            const timer = setTimeout(() => {
                const p = pendingActions.get(rid);
                if (!p)
                    return;
                clearTimeout(p.timer);
                pendingActions.delete(rid);
                warm = false;
                const w = worker;
                (async () => {
                    if (w) {
                        try {
                            await w.terminate();
                        }
                        catch { /* 忽略 */ }
                    }
                    if (worker === w)
                        worker = null;
                    if (ctxPort) {
                        try {
                            ctxPort.close();
                        }
                        catch { /* 忽略 */ }
                        ctxPort = null;
                    }
                    done({ handled: false, reason: '动作超时被终止' });
                })();
            }, ms);
            pendingActions.set(rid, { timer, resolve: done });
            try {
                worker.postMessage({ type: 'action', rid, name: action, payload: payload ?? null });
            }
            catch (e) {
                const p = pendingActions.get(rid);
                if (p) {
                    clearTimeout(p.timer);
                    pendingActions.delete(rid);
                }
                done({ handled: false, reason: `动作发送失败：${String(e?.message ?? e)}` });
            }
        });
    }
    async function stop(why = '') {
        /** 先同步 markClosed：调用方 `void stop()` 不等它也立刻看到失败，且不会再起 worker */
        closed = true;
        warm = false;
        if (startCtl)
            settleStart({ ok: false, reason: 'worker 已停止' });
        if (ctxPort) {
            try {
                ctxPort.close();
            }
            catch { /* 忽略 */ }
            ctxPort = null;
        }
        for (const [rid, p] of pendingActions) {
            clearTimeout(p.timer);
            pendingActions.delete(rid);
            try {
                p.resolve({ handled: false, reason: 'worker 已停止' });
            }
            catch { /* 忽略 */ }
        }
        for (const [rid, r] of pendingRpc) {
            clearTimeout(r.timer);
            pendingRpc.delete(rid);
        }
        const w = worker;
        if (w) {
            try {
                await w.terminate();
            }
            catch (e) {
                warn(`worker ${id} 停止失败：${String(e?.message ?? e)}`);
            }
            if (worker === w)
                worker = null;
        }
        if (why) {
            /** 只留痕，不改变 stop 语义 */
            warn(`worker ${id} stop：${String(why)}`);
        }
    }
    function isWarm() {
        return !closed && warm && Boolean(worker);
    }
    return {
        start,
        runAction,
        readContextSync,
        requestContext,
        refreshConfig,
        stop,
        isWarm,
    };
}
