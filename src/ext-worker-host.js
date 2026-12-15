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
export function createWorkerHost({ id, root, entry, dataDir = '', log = null, onRpc = null, limits = null, onCrash = null, } = {}) {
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
    /** 054：心跳窗口（宿主 ping → 空闲却无 pong 超过它判「卡住」） */
    const heartbeatMs = Number(limits?.heartbeatMs) > 0 ? Number(limits.heartbeatMs) : 6000;
    let worker = null;
    let ctxPort = null;
    let warm = false;
    let closed = false;
    /**
     * 054：宿主主动击杀（心跳 / 动作超时 / 启动失败 / stop）标记，先置它再 terminate。
     * 068：host 一次性使用 —— kill / 非预期退出后 `killing` 保持为真，`start()` 会直接拒绝
     * （不会重置后复用，避免旧 exit 回调误记新 worker 崩溃）。
     */
    let killing = false;
    let pingSeq = 0;
    let pingSentAt = 0;
    /** 已发 context 请求、尚未收到结果的条数（只用于 busy 判定） */
    let inflightCtx = 0;
    let heartbeatTimer = null;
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
    function stopHeartbeat() {
        if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
        }
    }
    /**
     * 054 心跳：只在**空闲**时判（附录 C）。
     * 有请求在途 → 交给 actionMs / contextMs 超时；空闲却不应答 ping → 才判卡住。
     */
    function startHeartbeat() {
        if (heartbeatTimer)
            return;
        const every = Math.max(200, Math.min(1000, Math.floor(heartbeatMs / 2)));
        heartbeatTimer = setInterval(() => {
            if (closed || killing || !worker || !warm)
                return;
            const busy = pendingActions.size + pendingRpc.size + inflightCtx > 0;
            if (busy) {
                pingSentAt = 0;
                return;
            }
            const t = Date.now();
            if (!pingSentAt) {
                pingSentAt = t;
                try {
                    worker.postMessage({ type: 'ping', n: ++pingSeq });
                }
                catch { /* 忽略 */ }
                return;
            }
            if (t - pingSentAt > heartbeatMs) {
                void kill('heartbeat');
            }
        }, every);
        heartbeatTimer.unref?.();
    }
    /**
     * 054 统一击杀。顺序红线：**先置 killing = true 再 terminate()** ——
     * 否则 exit 回调先到，会把宿主主动停记成崩溃（连续 3 次就被误停用）。
     */
    async function kill(kind, detail = '') {
        if (killing)
            return;
        killing = true;
        stopHeartbeat();
        warm = false;
        inflightCtx = 0;
        if (ctxPort) {
            try {
                ctxPort.close();
            }
            catch { /* 忽略 */ }
            ctxPort = null;
        }
        let reason = detail ? String(detail) : 'worker 崩溃';
        if (kind === 'heartbeat')
            reason = 'worker 心跳超时被终止';
        else if (kind === 'action-timeout')
            reason = '动作超时被终止';
        for (const [rid, p] of pendingActions) {
            clearTimeout(p.timer);
            pendingActions.delete(rid);
            try {
                p.resolve({ handled: false, reason });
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
            catch { /* 忽略 */ }
            if (worker === w)
                worker = null;
        }
        if (typeof onCrash === 'function') {
            try {
                onCrash({ id, kind: String(kind ?? 'crash'), reason });
            }
            catch { /* 旁路 */ }
        }
    }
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
            if (inflightCtx > 0)
                inflightCtx -= 1;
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
                startHeartbeat();
                break;
            }
            case 'fatal': {
                warn(`worker ${id} 致命错误（${String(msg.phase ?? '')}）：${String(msg.error ?? '')}`);
                warm = false;
                settleStart({ ok: false, reason: String(msg.error ?? 'worker 致命错误') });
                /** 054：脚本自身起不来 = 崩溃；由宿主 kill 收尾（先 killing 再 terminate） */
                void kill('crash', `worker 致命错误（${String(msg.phase ?? '')}）：${String(msg.error ?? '')}`);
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
                /** 054：应答到了，清在途 ping */
                pingSentAt = 0;
                break;
            }
            default:
                break;
        }
    }
    function onWorkerExit(w, code) {
        warn(`worker ${id} 退出（code=${String(code)}）`);
        stopHeartbeat();
        inflightCtx = 0;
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
        /** 主动停 / 切换 / 被测杀，不算崩溃 */
        if (killing || closed)
            return;
        killing = true;
        if (typeof onCrash === 'function') {
            try {
                onCrash({ id, kind: 'crash', reason: `worker 退出（code=${String(code)}）`, code });
            }
            catch { /* 旁路 */ }
        }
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
        /** 068：kill / 非预期退出后不复用（否则 killing 仍为真，新 worker 会静默跳过心跳与后续 kill） */
        if (killing)
            return Promise.resolve({ ok: false, reason: 'worker 已终止' });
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
            startCtl = null;
            startingPromise = null;
            warm = false;
            void (async () => {
                await kill('crash', 'worker 启动超时');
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
            inflightCtx += 1;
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
                done({ handled: false, reason: '动作超时被终止' });
                void kill('action-timeout');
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
        /** 054：主动停先置 killing，exit 回调不记崩溃、不再额外回调 */
        killing = true;
        stopHeartbeat();
        warm = false;
        inflightCtx = 0;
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
    /**
     * 054：在途动作数（maxQueue 拒绝判据）。
     * 068：口径保持「只算 pendingActions」—— pendingRpc 是动作内部 RPC 的副作用、
     * inflightCtx 只在 drain 时递减（计入会漏槽位），两者各有自己的超时，不占队列槽位。
     * 与心跳 busy 判据（三合一）刻意不同，勿合并。
     */
    function pendingCount() {
        return pendingActions.size;
    }
    return {
        start,
        runAction,
        readContextSync,
        requestContext,
        refreshConfig,
        stop,
        isWarm,
        pendingCount,
    };
}
