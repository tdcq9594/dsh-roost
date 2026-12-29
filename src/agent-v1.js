/**
 * `/v1/agent.*` 独立 Agent 会话（方案 §6.3 / 实施阶段 3.3）。
 *
 * 与 QQ 会话完全隔离：**不写 `sessions.json`**、不按 chatId 找身份、不受 quota
 * 与能力页拦截（§9-#4 主人决策）。用 `ctx.agents.create()` 开会话，在该会话的
 * `agent.ctx` 上注册自带 name 的 sections，并接线阶段 2.1 选定的 **B 过滤模块**。
 *
 * 关会话 / 插件 teardown 时整组 disposer 撤销；官方 practices 要求把 per-agent
 * 注册包在 `agent.ctx.effect()` 里（插件卸载不会自动 dispose agent.ctx 上的注册），
 * 这里在可用的情况下包一层，同时自己保存 disposer 作兜底。
 *
 * `agents`（`ctx.agents` 服务）与 `promptFn` 可注入：官方 `create()` 是 async、
 * handle 形状在不同版本是 `{agent, dispose}` 或 `{ctx, dispose}`，两种都兼容；
 * 不把 API 形状写死，夹具能完整验接线，真机差异留 G3 复验。
 */
import fs from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { dataDir } from './config.js';
import { writeJsonAtomic as writeJsonAtomicShared } from './atomic.js';
import { mountInstructionFilter, invokeDisposer } from './ext-usage.js';
export const SESSIONS_FILE = 'agent-sessions.json';
function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    catch {
        return null;
    }
}
/** 原子写：实现统一在 `atomic.js`（随机 tmp 名 + 失败清 tmp + 不可序列化直接抛错） */
function writeJsonAtomic(file, value) {
    return writeJsonAtomicShared(file, value, { newline: true });
}
const chunkText = (c) => {
    if (typeof c === 'string')
        return c;
    if (c && typeof c === 'object') {
        for (const k of ['text', 'delta', 'content', 'message']) {
            if (typeof c[k] === 'string')
                return c[k];
        }
    }
    return '';
};
/** 旧会话不可恢复时最多尝试的确定性新 id 数（`-v2` … `-v9`，之后再加短随机后缀） */
const MAX_REBUILD_SUFFIX = 9;
/**
 * 只认「会话不存在 / 无 cwd」类恢复失败；IPC 超时、权限、provider/model/preset
 * not found、普通 no such file 等不能当成旧会话不可恢复（否则会无脑换新 id 丢上下文）。
 */
const SESSION_NOT_FOUND_RE = /\bsession\s+(?:(?:"[^"]*"|'[^']*'|\S+)\s+)?(?:was\s+|is\s+)?not\s+found\b/i;
function isSessionNotFoundError(err) {
    const s = String(err?.message ?? err ?? '');
    return /no[-_ ]cwd|_no-cwd/i.test(s) || SESSION_NOT_FOUND_RE.test(s);
}
/** DSH 0.4 `agents.create()` 只读 sessionId / meta / agentOptions / setup / signal */
function buildCreateOpts(sessionId, state) {
    const { preset, choice, cwd } = state;
    const opts = { sessionId };
    const meta = {};
    if (cwd)
        meta.cwd = cwd;
    if (preset)
        meta.agentPreset = preset;
    if (Object.keys(meta).length)
        opts.meta = meta;
    if (choice)
        opts.agentOptions = { provider: choice.provider, model: choice.model };
    return opts;
}
/**
 * 兜底流式：优先 prompt()，其次 run()；支持 string / async iterable / 普通返回值。
 *
 * ⚠️ 真实运行时不走这里：`ctx.agents.create()` 给的 handle 只提供
 * `followup()`，没有 `prompt()/run()`，这个函数必然抛错（曾导致
 * `/v1/agent.prompt` 恒 502）。宿主 `host.js` 会注入 `turns.run` 作为
 * `promptFn`，走的是 `src/turn.js` 那套会话窗口投递。这里只留给不接宿主
 * 的单测（fake agent 提供 prompt()）和未来独立复用本模块的场景。
 */
async function defaultPromptFn(handle, text, onChunk) {
    const agent = handle?.agent ?? handle;
    const fn = typeof agent?.prompt === 'function' ? agent.prompt.bind(agent)
        : (typeof agent?.run === 'function' ? agent.run.bind(agent) : null);
    if (!fn)
        throw new Error('DSH agent 未提供 prompt()/run()，无法流式输出');
    const out = await fn(text);
    if (out && typeof out[Symbol.asyncIterator] === 'function') {
        for await (const chunk of out)
            onChunk(chunkText(chunk));
    }
    else if (out && typeof out !== 'string' && typeof out[Symbol.iterator] === 'function') {
        // 有些实现一次返回分片数组；string 也有 iterator，必须排除否则会按字符吐。
        for (const chunk of out)
            onChunk(chunkText(chunk));
    }
    else {
        onChunk(chunkText(out));
    }
}
export function createAgentV1({ dir = dataDir(), ctx = null, agents = null, log = () => { }, promptFn = defaultPromptFn,
/** 宿主注入：返回 {provider, model} —— 独立会话没有 chatId，不显式套模型就会崩 */
modelOf = () => null,
/** 宿主注入：会话级模型选择 (sessionId, choice) => boolean|void；只写目标会话，不碰全局默认 */
selectModelOf = null,
/** 宿主注入：拿活 agent（ctx.agents.get → controller.resolveAgent），复用残留会话用 */
resolveAgentOf = null, now = () => Date.now(), cwdOf = null, // 宿主注入：独立会话工作目录（0.4 会话必须带 meta.cwd，否则落 _no-cwd 且后续不可恢复）
 } = {}) {
    const file = join(dir, SESSIONS_FILE);
    const sessions = new Map();
    let disposed = false; // teardown 后拦住延迟到达的 restore()，避免会话残留
    const agentsOf = () => agents ?? (typeof ctx?.get === 'function' ? ctx.get('agents') : null);
    /** 统一告警出口：把 `log?.warn?.()` 的嵌套可选链收在一处，避免每个调用点都加分支复杂度 */
    const warn = (msg) => log?.warn?.(msg);
    /** 上层按原请求 id 或重建后的实际 id 都能找到会话（`sessions` 的 key 始终是原请求 id） */
    function findRecByRequestedId(id) {
        return sessions.get(String(id ?? '')) || null;
    }
    /** 只按实际 sessionId 找（prompt/close/resolveSessionId 用，不与 createOne 的 prev 判断混用） */
    function findRecBySessionId(id) {
        const key = String(id ?? '');
        for (const rec of sessions.values())
            if (rec.sessionId === key)
                return rec;
        return null;
    }
    function findRec(id) {
        return findRecByRequestedId(id) || findRecBySessionId(id);
    }
    /** 该 sessionId 是否已被**别的**逻辑会话占用（requestedId 不同即算别人） */
    function ownerRecOfSessionId(sid, excludeRequestedId = '') {
        const key = String(sid ?? '');
        for (const rec of sessions.values()) {
            if (rec.closed)
                continue;
            if (rec.sessionId === key && (rec.requestedId ?? '') !== excludeRequestedId)
                return rec;
        }
        return null;
    }
    function readSnapshotRows() {
        try {
            const rows = readJson(file)?.sessions;
            return Array.isArray(rows) ? rows : [];
        }
        catch {
            return [];
        }
    }
    /** 能证明属于本逻辑会话的实际 id：本 rec 的 sessionId + 快照里同 requestedId 的 actualSessionId */
    function ownedActualIds(requestedId) {
        const owned = new Set();
        const key = String(requestedId ?? '');
        const rec = sessions.get(key);
        if (rec?.sessionId)
            owned.add(String(rec.sessionId));
        for (const row of readSnapshotRows()) {
            if (String(row?.sessionId ?? '') === key && row?.actualSessionId)
                owned.add(String(row.actualSessionId));
        }
        return owned;
    }
    /** 内存表 + 持久化快照里所有已占用的 id（requestedId / sessionId / actualSessionId） */
    function occupiedIds() {
        const occupied = new Set();
        const add = (v) => { if (v)
            occupied.add(String(v)); };
        for (const rec of sessions.values()) {
            add(rec.requestedId);
            add(rec.sessionId);
        }
        for (const row of readSnapshotRows()) {
            add(row?.sessionId);
            add(row?.actualSessionId);
        }
        return occupied;
    }
    function snapshotPresetFor(requestedId, actualId) {
        const req = String(requestedId ?? '');
        const actual = String(actualId ?? '');
        for (const row of readSnapshotRows()) {
            if (String(row?.sessionId ?? '') !== req)
                continue;
            const rowActual = String(row?.actualSessionId ?? row?.sessionId ?? '');
            if (rowActual === actual)
                return { preset: row?.preset ?? null };
        }
        return null;
    }
    /** 从单个 ctx 取 agentPresets 服务；读不到/抛错返回 null */
    function presetServiceFrom(c) {
        try {
            if (!c)
                return null;
            if (typeof c.get === 'function') {
                const fromGet = c.get('agentPresets');
                if (fromGet)
                    return fromGet;
            }
            return c.agentPresets || null;
        }
        catch {
            return null;
        }
    }
    function agentPresetService(agent) {
        const fromHost = presetServiceFrom(ctx);
        if (fromHost)
            return fromHost;
        return presetServiceFrom(agent ? agent.ctx : null);
    }
    function presetOfSession(svc, agent) {
        const session = agent ? agent.session : null;
        if (!session || typeof svc.presetForSession !== 'function')
            return null;
        return nonEmptyString(svc.presetForSession(session));
    }
    function presetOfComposition(svc, agent) {
        const actx = agent ? agent.ctx : null;
        if (!actx || typeof svc.composedPreset !== 'function')
            return null;
        return nonEmptyString(svc.composedPreset(actx));
    }
    function presetFromRegistry(agent) {
        const svc = agentPresetService(agent);
        if (!svc)
            return null;
        const recorded = presetOfSession(svc, agent);
        if (recorded !== null)
            return recorded;
        return presetOfComposition(svc, agent);
    }
    function nonEmptyString(v) {
        if (v === undefined)
            return null;
        if (v === null)
            return null;
        return String(v);
    }
    /**
     * 读已有会话的 preset：优先 DSH `agentPresets`（presetForSession / composedPreset），
     * 其次 agent 自带字段，最后退回内存 rec / 快照记录。读不到返回 null（不武断判冲突）。
     */
    function readPresetOf(agent, rec = null) {
        try {
            const fromRegistry = presetFromRegistry(agent);
            if (fromRegistry !== null)
                return fromRegistry;
        }
        catch { /* 读不到就退回字段/快照 */ }
        const direct = nonEmptyString(agent?.preset ?? agent?.session?.agentPreset);
        if (direct !== null)
            return direct;
        return nonEmptyString(rec?.preset);
    }
    function presetMismatch(existingPreset, requestedPreset) {
        if (!requestedPreset)
            return false;
        if (existingPreset == null)
            return false;
        return String(existingPreset) !== String(requestedPreset);
    }
    function resolveSessionId(id) {
        const rec = findRec(id);
        return rec ? rec.sessionId : String(id ?? '');
    }
    function cwdForCreate() {
        try {
            const raw = typeof cwdOf === 'function' ? cwdOf() : cwdOf;
            const cwd = String(raw ?? '');
            if (!cwd)
                return '';
            try {
                fs.mkdirSync(cwd, { recursive: true });
            }
            catch { /* 建目录失败交给 create 报错 */ }
            return cwd;
        }
        catch {
            return '';
        }
    }
    function snapshot() {
        const rows = [];
        for (const [key, s] of sessions) {
            if (!s.persist)
                continue;
            const requestedId = s.requestedId ?? key;
            rows.push({
                sessionId: requestedId,
                ...(s.sessionId && s.sessionId !== requestedId ? { actualSessionId: s.sessionId } : {}),
                clientId: s.clientId, sections: s.sections.map((x) => ({ ...x })),
                preset: s.preset ?? null, createdAt: s.createdAt,
            });
        }
        writeJsonAtomic(file, { sessions: rows });
    }
    function ctxOf(handle) {
        return handle?.agent?.ctx ?? handle?.ctx ?? null;
    }
    function listRow(s) {
        return {
            sessionId: s.sessionId,
            ...(s.requestedId && s.requestedId !== s.sessionId ? { requestedSessionId: s.requestedId } : {}),
            clientId: s.clientId,
        };
    }
    function pickChoiceOf() {
        try {
            const sel = modelOf?.();
            if (sel?.provider && sel?.model)
                return { provider: String(sel.provider), model: String(sel.model) };
        }
        catch { /* 取不到就退回宿主默认，别让建会话失败 */ }
        return null;
    }
    async function getLiveBySvc(svc, id) {
        if (typeof svc.get !== 'function')
            return { live: null, err: null };
        let err = null;
        try {
            const one = await svc.get(id);
            if (one)
                return { live: one, err: null };
        }
        catch (e) {
            err = e;
        }
        try {
            return { live: (await svc.get('session-' + id)) || null, err };
        }
        catch (e2) {
            return { live: null, err: err || e2 };
        }
    }
    async function resolveLiveByHost(id) {
        if (typeof resolveAgentOf !== 'function')
            return { live: null, err: null };
        try {
            return { live: await resolveAgentOf(id), err: null };
        }
        catch (e2) {
            log?.warn?.(`恢复会话 ${id} 失败：${e2?.message ?? e2}`);
            return { live: null, err: e2 };
        }
    }
    /**
     * 只尽力拿活 agent，拿不到**也不报错**：宿主注入的 `promptFn` 会
     * 自己走 `resolveAgent(sid)`（`ctx.agents.get` →
     * `controller().resolveAgent`），那是宿主里最完整的会话恢复路径。
     * 以前这里一拿不到就抛，结果就是 400。
     */
    async function recoverLive(svc, id) {
        const first = await getLiveBySvc(svc, id);
        if (first.live)
            return first;
        const second = await resolveLiveByHost(id);
        return second.live ? second : { live: null, err: second.err || first.err };
    }
    /**
     * 旧会话不可恢复时换稳定可复现的新 id：`<原 id>-v2` 起递增，全撞满再加短随机后缀。
     * 已被其他逻辑会话/快照占用的 id 直接跳过；本逻辑会话自己的 actualId 允许尝试（便于复用）。
     */
    function rebuildIds(requestedId, primaryId) {
        const tried = new Set([primaryId]);
        const owned = ownedActualIds(requestedId);
        const occupied = occupiedIds();
        const blocked = (id) => occupied.has(id) && !owned.has(id);
        const ids = [];
        for (let n = 2; n <= MAX_REBUILD_SUFFIX; n++) {
            const id = `${requestedId}-v${n}`;
            if (tried.has(id))
                continue;
            if (blocked(id)) {
                warn(`重建候选 ${id} 已被其他逻辑会话/快照占用，跳过`);
                continue;
            }
            tried.add(id);
            ids.push(id);
        }
        const rand = `${requestedId}-${randomUUID().slice(0, 8)}`;
        if (!tried.has(rand) && !blocked(rand))
            ids.push(rand);
        return ids;
    }
    async function rebuildSession(svc, requestedId, primaryId, state) {
        const rctx = { requestedId, primaryId, state, owned: ownedActualIds(requestedId) };
        for (const id of rebuildIds(requestedId, primaryId)) {
            const got = await tryRebuildOne(svc, id, rctx);
            if (got)
                return got;
        }
        return null;
    }
    async function createRebuildHandle(svc, id, state) {
        try {
            return await svc.create(buildCreateOpts(id, state));
        }
        catch (e) {
            if (!/already exists/i.test(String(e?.message ?? e)))
                throw e;
            return null;
        }
    }
    /**
     * `already exists` 不能直接 recoverLive adopt：候选 id 可能是另一逻辑会话
     * （requestedId 自带 -v2 / 上次重建 / 别的会话占用），共享同一活 agent 会串话。
     * 只有能证明属于本逻辑会话（本 rec / 快照映射的 actualId）才复用。
     */
    async function reuseOwnedRebuildCandidate(svc, id, rctx) {
        const { requestedId, primaryId, state, owned } = rctx;
        if (!owned.has(String(id))) {
            warn(`候选会话 ${id} 已存在但无法证明属于本逻辑会话，跳过不复用`);
            return null;
        }
        const rec = await recoverLive(svc, id);
        if (!rec.live)
            return null;
        const existingPreset = readPresetOf(rec.live, snapshotPresetFor(requestedId, id));
        if (presetMismatch(existingPreset, state.preset)) {
            warn(`候选会话 ${id} preset 不一致（现有 ${existingPreset}，请求 ${state.preset}），跳过不复用`);
            return null;
        }
        warn(`旧会话 ${primaryId} 不可恢复，复用已有新会话 ${id}`);
        return { handle: { agent: rec.live, dispose: null }, id, reused: true };
    }
    async function tryRebuildOne(svc, id, rctx) {
        const handle = await createRebuildHandle(svc, id, rctx.state);
        if (handle) {
            warn(`旧会话 ${rctx.primaryId} 不可恢复，改用新会话 ${id} 重建`);
            return { handle, id, reused: false };
        }
        return await reuseOwnedRebuildCandidate(svc, id, rctx);
    }
    async function adoptExistingLive(svc, { requestedId, actualId, state, live }) {
        const existingPreset = readPresetOf(live, snapshotPresetFor(requestedId, actualId));
        if (!presetMismatch(existingPreset, state.preset)) {
            return { handle: { agent: live, dispose: null }, actualId, reused: true, actualPreset: existingPreset };
        }
        warn(`会话 ${actualId} 已存在但 preset 不一致（现有 ${existingPreset}，请求 ${state.preset}），不静默复用，换新 id 重建`);
        const rebuilt = await rebuildSession(svc, requestedId, actualId, state);
        if (rebuilt)
            return { handle: rebuilt.handle, actualId: rebuilt.id, reused: rebuilt.reused };
        return { handle: null, actualId, reused: true, presetMismatch: true, actualPreset: existingPreset };
    }
    async function resolveExisting({ svc, requestedId, actualId, state, err }) {
        const other = ownerRecOfSessionId(actualId, requestedId);
        if (other) {
            throw new Error(`会话 id ${actualId} 已被逻辑会话 ${other.requestedId ?? other.sessionId} 占用，拒绝共享`);
        }
        const rec = await recoverLive(svc, actualId);
        if (rec.live)
            return await adoptExistingLive(svc, { requestedId, actualId, state, live: rec.live });
        /**
         * 只有「会话不存在 / 无 cwd」类失败（0.4 拒绝旧 `_no-cwd` 会话）才换新 id 重建。
         * IPC 超时、权限、provider/model/preset not found、临时不可用等错误保留原 id 交给
         * promptFn 后续重试，避免旧版可恢复会话被无脑改名、丢失上下文并掩盖真实错误。
         */
        if (isSessionNotFoundError(rec.err)) {
            const rebuilt = await rebuildSession(svc, requestedId, actualId, state);
            if (rebuilt)
                return { handle: rebuilt.handle, actualId: rebuilt.id, reused: rebuilt.reused };
        }
        warn(`会话 ${requestedId} 在 DSH 里已存在，暂由 promptFn 自行恢复（${err?.message ?? err}）`);
        return { handle: null, actualId, reused: true };
    }
    async function openHandle(svc, requestedId, actualId, { state }) {
        try {
            return { handle: await svc.create(buildCreateOpts(actualId, state)), actualId, reused: false };
        }
        catch (e) {
            if (!/already exists/i.test(String(e?.message ?? e)))
                throw e;
            return await resolveExisting({ svc, requestedId, actualId, state, err: e });
        }
    }
    /** 拿到该 agent 可用的会话级模型选择入口（0.4 内核 agent.model.select 只写本会话） */
    function modelEntryOf(agent) {
        if (typeof agent?.model?.select === 'function')
            return (choice) => agent.model.select(choice);
        if (typeof agent?.session?.append === 'function')
            return (choice) => agent.session.append('model/selection', choice);
        return null;
    }
    async function dispatchAgentChoice(agent, choice, sessionId = '') {
        if (typeof selectModelOf === 'function' && sessionId) {
            const applied = await selectModelOf(String(sessionId), choice);
            if (applied !== false)
                return applied;
        }
        /**
         * 0.4 内核 `agent.model.select` 只把 `model/selection` 追加到本会话日志
         * （dsh-agent/lib/index.js:198-200），是会话级入口、不写全局默认；
         * 真正会 `agentDefaultModel.saveSelection` 改写全局默认的是
         * `sessionController.selectModel`，所以这里刻意不退回它。
         */
        const entry = modelEntryOf(agent);
        if (entry)
            return await entry(choice);
        warn('独立会话没有可用的模型选择入口，第一轮可能报 no provider/model');
    }
    async function applyAgentChoice(agent, choice, sessionId = '') {
        try {
            await dispatchAgentChoice(agent, choice, sessionId);
        }
        catch (e) {
            warn(`独立会话套用模型失败：${e?.message ?? e}`);
        }
    }
    async function prepareAgent(handle, actualId, choice) {
        const agent = handle?.agent ?? handle;
        if (!agent)
            return;
        if (!agent.session?.id && !agent.sessionId) {
            try {
                Object.defineProperty(agent, 'sessionId', { value: actualId, configurable: true });
            }
            catch { /* 只读对象就交给后续报错 */ }
        }
        /** flush(agent.session) 要一个真对象；宿主给了就绝不覆盖（可能带 session- 前缀） */
        if (!agent.session) {
            try {
                Object.defineProperty(agent, 'session', { value: { id: actualId }, configurable: true });
            }
            catch { /* 同上 */ }
        }
        if (choice)
            await applyAgentChoice(agent, choice, actualId);
    }
    function requireSectionName(one) {
        if (!one || typeof one.name !== 'string' || !one.name)
            throw new Error('section 缺 name');
        return one.name;
    }
    function sectionPromptOf(agentCtx) {
        const sp = agentCtx.systemPrompt ?? agentCtx.get?.('systemPrompt');
        if (typeof sp?.section !== 'function')
            throw new Error('会话 ctx 上没有 systemPrompt.section()');
        return sp;
    }
    function sectionSpec(one) {
        return {
            name: requireSectionName(one),
            order: Number.isFinite(one.order) ? one.order : 900,
            interpolate: false,
            text: typeof one.text === 'function' ? one.text : () => String(one.text ?? ''),
        };
    }
    function mountSections(agentCtx, sections) {
        const offs = [];
        const names = [];
        if (!agentCtx)
            return { offs, names };
        const sp = sectionPromptOf(agentCtx);
        for (const one of sections) {
            offs.push(sp.section(sectionSpec(one)));
            names.push(one.name);
        }
        // 独立会话**一律**做 instructions 过滤，不接受客户端传入、也不注册 usage。
        // 直接用底层注册函数：disposer 只归本会话的 rec.offs 管，撤销路径唯一，
        // 不经聚合入口的全局 Set（那样关会话后会留条目、还会重复 dispose）。
        offs.push(mountInstructionFilter(agentCtx));
        return { offs, names };
    }
    function mountEffect(agentCtx, requestedId) {
        if (!agentCtx || typeof agentCtx.effect !== 'function')
            return null;
        try {
            return agentCtx.effect(() => () => { void closeOne(requestedId, { skipEffect: true }); });
        }
        catch {
            return null;
        }
    }
    function snapshotSections(sections) {
        return sections.map((x) => ({
            name: x.name,
            order: Number.isFinite(x.order) ? x.order : 900,
            text: typeof x.text === 'function' ? String(x.text()) : String(x.text ?? ''),
        }));
    }
    function reuseResult(prev, clientId, overrides = {}) {
        return {
            ok: true, sessionId: prev.sessionId,
            ...(prev.sessionId !== prev.requestedId ? { requestedSessionId: prev.requestedId } : {}),
            clientId, preset: prev.preset, persist: prev.persist,
            registeredSections: prev.sections.map((x) => x.name),
            filtered: ['mcp:*'], usageRegistered: false, reused: true,
            ...overrides,
        };
    }
    function createResult({ actualId, requestedId, clientId, preset, persist, names, reused, presetMismatch }) {
        return {
            ok: true, sessionId: actualId,
            ...(actualId !== requestedId ? { requestedSessionId: requestedId } : {}),
            ...(reused ? { reused: true } : {}),
            clientId, preset, persist: !!persist,
            ...(presetMismatch ? { presetMismatch: true } : {}),
            registeredSections: names, filtered: ['mcp:*'], usageRegistered: false,
        };
    }
    /** 内存 rec 复用（ensure 语义）：preset 不一致时标记并回报实际 preset，不谎报请求值 */
    function reusePrevRec(prev, requestedId, preset, clientId) {
        const prevAgent = prev.handle?.agent ?? prev.handle ?? null;
        const existingPreset = readPresetOf(prevAgent, prev);
        if (!presetMismatch(existingPreset, preset))
            return reuseResult(prev, clientId);
        warn(`会话 ${requestedId} 复用但 preset 不一致（现有 ${existingPreset}，请求 ${preset}），不谎报`);
        return reuseResult(prev, clientId, { preset: existingPreset ?? prev.preset, presetMismatch: true });
    }
    function assertIdNotOwnedByOther(id, excludeRequestedId) {
        const owner = ownerRecOfSessionId(id, excludeRequestedId);
        if (owner)
            throw new Error(`会话 id ${id} 已被逻辑会话 ${owner.requestedId ?? owner.sessionId} 占用，拒绝共享`);
    }
    async function registerOpened({ opened, requestedId, clientId, preset, persist, sections, choice }) {
        const { actualId, handle, reused } = opened;
        const reportedPreset = opened.presetMismatch ? (opened.actualPreset ?? preset) : preset;
        const agentCtx = ctxOf(handle);
        if (!agentCtx && !reused)
            throw new Error('agents.create() 返回的 handle 上没有会话 ctx');
        /** 复用 `get()` 兜底路径时可能没有 per-agent ctx：跳过注册，但仍让 prompt 走通 */
        if (!agentCtx)
            warn(`复用会话 ${actualId} 拿不到 agent.ctx，跳过 sections 与指令过滤注册`);
        /**
         * `src/turn.js` 的 `run()` 靠 `agent.session.id ?? agent.sessionId` 认会话，
         * 还要 `ctx.sessions.flush(agent.session)`。多数 DSH 版本的 handle 本来就带，
         * 这里只在缺的时候补一个 id，不覆盖宿主给的值。
         */
        await prepareAgent(handle, actualId, choice);
        const { offs, names } = mountSections(agentCtx, sections);
        // 官方 practices：per-agent 注册要包在 agent.ctx.effect() 里，插件卸载时
        // 才不会把 listener 留在活着的 agent 上。老版本没有 effect 就跳过，靠自己
        // 保存的 disposer 兜底（teardown 会调 dispose()）。
        const effectOff = mountEffect(agentCtx, requestedId);
        // persist 快照必须存**规则正文**（§6.3「规则快照」）。只存 name/order 会让
        // 还原后的 section 文本恒为空 —— 裁判规则静默丢失且没有任何报错。
        const rec = {
            sessionId: actualId, requestedId, clientId, preset: reportedPreset, persist: !!persist,
            sections: snapshotSections(sections), createdAt: now(),
            handle, agentCtx, offs, effectOff, closed: false,
        };
        sessions.set(requestedId, rec);
        if (persist)
            snapshot();
        return createResult({
            actualId, requestedId, clientId, preset: reportedPreset, persist, names, reused,
            presetMismatch: !!opened.presetMismatch,
        });
    }
    async function createOne({ clientId = '', persist = false, preset = null, sections = [], sessionId: given = '', actualSessionId: givenActual = '', } = {}) {
        const svc = agentsOf();
        if (!svc || typeof svc.create !== 'function')
            throw new Error('ctx.agents 服务不可用');
        const requestedId = given || `agent-${randomUUID()}`;
        /**
         * `/v1/agent.new` 是 **ensure 语义**，不是「建一次就得关一次」。
         *
         * 扩展（bili）每轮都拿固定 `bili-duty` 调它，上一轮没关掉时不该报错；
         * aurabot 的 `agentFor()` 就是先查映射、有就复用、没有才建。以前这里
         * 无条件抛「会话已存在」，扩展的 `ensure()` 又把 already exists 吞成
         * 成功，于是会话没真建好却继续 /agent.prompt —— 必然 404。
         */
        const prev = findRecByRequestedId(requestedId);
        if (prev && !prev.closed)
            return reusePrevRec(prev, requestedId, preset, clientId);
        if (prev)
            sessions.delete(prev.requestedId ?? requestedId);
        /** 请求 id 撞上别的逻辑会话的实际 id：拒绝共享，不再反向命中旧 rec */
        assertIdNotOwnedByOther(requestedId, requestedId);
        const choice = pickChoiceOf();
        const state = { preset, choice, cwd: cwdForCreate() };
        const initialId = typeof givenActual === 'string' && givenActual ? givenActual : requestedId;
        if (initialId !== requestedId)
            assertIdNotOwnedByOther(initialId, requestedId);
        // 官方 create 是 async；同步调用只会拿 Promise。已有会话由 already exists 兜底恢复。
        const opened = await openHandle(svc, requestedId, initialId, { state });
        return await registerOpened({ opened, requestedId, clientId, preset, persist, sections, choice });
    }
    async function closeOne(sessionId, { skipEffect = false } = {}) {
        const rec = findRec(sessionId);
        if (!rec || rec.closed)
            return { ok: false, error: 'not_found', message: '会话不存在或已关闭' };
        rec.closed = true;
        for (const off of [...rec.offs].reverse())
            await invokeDisposer(off);
        if (!skipEffect)
            await invokeDisposer(rec.effectOff);
        await invokeDisposer(rec.handle?.dispose);
        sessions.delete(rec.requestedId ?? String(sessionId ?? ''));
        if (rec.persist)
            snapshot();
        return { ok: true, sessionId: rec.sessionId, disposed: rec.offs.length };
    }
    function sse(res, sessionId) {
        if (!res?.writeHead || !res?.write)
            throw new Error('SSE 需要真实的 ServerResponse');
        res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
        });
        res.write(`event: start\ndata: ${JSON.stringify({ sessionId })}\n\n`);
        return (chunk) => {
            if (chunk)
                res.write(`event: chunk\ndata: ${JSON.stringify({ text: chunk })}\n\n`);
        };
    }
    /** `/v1/agent.*` 的统一 hook（`api-v1.js` 的 `hooks.agent`）。 */
    async function handleHook({ key, body = {}, req, res, send } = {}) {
        if (key === 'GET /v1/agent.list') {
            const rows = [...sessions.values()].filter((s) => !s.closed).map((s) => ({
                ...listRow(s), persist: s.persist,
                sections: s.sections.map((x) => x.name), createdAt: s.createdAt,
            }));
            return { status: 200, body: { ok: true, sessions: rows } };
        }
        if (key === 'POST /v1/agent.new') {
            try {
                const out = await createOne({
                    clientId: String(body.clientId ?? ''),
                    persist: !!body.persist,
                    preset: body.preset ?? null,
                    sections: Array.isArray(body.sections) ? body.sections : [],
                    sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
                });
                return { status: 200, body: out };
            }
            catch (e) {
                return { status: 400, body: { ok: false, error: 'agent_create_failed', message: String(e?.message ?? e) } };
            }
        }
        if (key === 'POST /v1/agent.close') {
            return { status: 200, body: await closeOne(String(body.sessionId ?? '')) };
        }
        if (key === 'POST /v1/agent.prompt') {
            const rec = findRec(body.sessionId);
            if (!rec || rec.closed)
                return { status: 404, body: { ok: false, error: 'not_found', message: '会话不存在' } };
            const text = String(body.text ?? '');
            if (!text)
                return { status: 400, body: { ok: false, error: 'empty_text' } };
            const wait = new URL(req?.url ?? '/', 'http://127.0.0.1').searchParams.get('wait') === '1';
            const chunks = [];
            try {
                if (!wait) {
                    const emit = sse(res, rec.sessionId);
                    await promptFn(rec.handle, text, (c) => { chunks.push(c); emit(c); }, { sessionId: rec.sessionId });
                    res.write(`event: done\ndata: ${JSON.stringify({ ok: true, chunks: chunks.length })}\n\n`);
                    res.end();
                    return { streamed: true }; // api-v1 看到 headersSent 会直接 return
                }
                await promptFn(rec.handle, text, (c) => chunks.push(c), { sessionId: rec.sessionId });
                return { status: 200, body: { ok: true, text: chunks.join('') } };
            }
            catch (e) {
                if (res?.headersSent) {
                    res.write(`event: error\ndata: ${JSON.stringify({ message: String(e?.message ?? e) })}\n\n`);
                    res.end();
                    return { streamed: true };
                }
                return { status: 502, body: { ok: false, error: 'prompt_failed', message: String(e?.message ?? e) } };
            }
        }
        return { status: 404, body: { ok: false, error: 'not_found' } };
    }
    async function restoreRow(row) {
        const actual = String(row?.actualSessionId ?? '');
        if (actual) {
            const owner = ownerRecOfSessionId(actual, String(row?.sessionId ?? ''));
            if (owner) {
                warn(`恢复会话 ${row?.sessionId} 跳过：实际 id ${actual} 已被逻辑会话 ${owner.requestedId ?? owner.sessionId} 占用`);
                return false;
            }
        }
        await createOne({
            ...row, persist: true,
            sessionId: row.sessionId, actualSessionId: row.actualSessionId,
        });
        return true;
    }
    return {
        handleHook,
        createOne,
        /**
         * 在已建好的独立会话里跑一轮，返回收集到的文本。
         *
         * 给自驱引擎用（`src/autotelic.js` 的 `run`）：它需要「建会话 → 跑一轮」
         * 但不需要 HTTP/SSE 那套。会话不存在时抛错，由调用方决定要不要先 createOne。
         */
        async prompt(sessionId, text, onChunk = () => { }) {
            const rec = findRec(sessionId);
            if (!rec || rec.closed)
                throw new Error(`会话不存在：${sessionId}`);
            const chunks = [];
            await promptFn(rec.handle, String(text ?? ''), (c) => { chunks.push(c); onChunk(c); }, { sessionId: rec.sessionId });
            return chunks.join('');
        },
        closeOne,
        resolveSessionId,
        list: () => [...sessions.values()].filter((s) => !s.closed).map(listRow),
        snapshot,
        /** 备份还原后按快照重新注册 section（会话本身由 DSH 按 id 拉回）。 */
        restore: async () => {
            if (disposed)
                return { restored: 0, reason: 'disposed' };
            const rows = readJson(file)?.sessions;
            if (!Array.isArray(rows))
                return { restored: 0 };
            let n = 0;
            for (const row of rows) {
                try {
                    if (await restoreRow(row))
                        n++;
                }
                catch (e) {
                    warn(`恢复会话 ${row.sessionId} 失败：${e?.message ?? e}`);
                }
            }
            return { restored: n };
        },
        dispose: async () => {
            disposed = true;
            for (const id of [...sessions.keys()])
                await closeOne(id);
        },
    };
}
