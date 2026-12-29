/**
 * 权限：这一句话是谁说的、他能让 AI 干到什么程度。
 *
 * 为什么需要：群聊里给 AI 挂了 shell 和文件工具，但**说话的人不一定是主人**。
 * 路人一句「帮我删掉 ~/Documents」跟主人说同样的话，不该一个待遇。
 *
 * 分两层：
 *   1. **告诉 AI**：这一轮是谁在说话、什么权限。模型自己就会拒绝过分的要求
 *   2. **硬限制**：按档位收走工具。模型被绕过时这层还在
 *
 * 兜底原则：**认不出来就当最低档**。缺字段、字段是脏的、框架改了名字——
 * 一律 `unknown`，只给聊天能力。宁可少给，不可多给。
 */
/**
 * 档位，从高到低。**对齐框架的等级空间**（`bot/src/levels.js`）：
 *
 *   0 主人 / 1 管理员 / 2 群管 / 3 助手 / 9999 无权限（= member）
 *
 * 2026-11-05 之前这里只有 owner/admin/member 三档，把群管和助手一起
 * 折进了 member。后果是主人特意配了 3 级的人，到 QQ 这边跟路人拿同一套工具。
 *
 * `unknown` 是「拿不到权限信息」的兜底，不在这个列表里——
 * 它由 `bucketOf()` 返回，永远按最严处理。
 */
export const BUCKETS = ['owner', 'admin', 'manager', 'helper', 'member'];
/**
 * 框架等级（数字，越小越高）→ 档位。认不出的**一律返回空串**，由调用方兜到 unknown。
 *
 * ## 为什么先把 `''` / `null` 挡掉
 *
 * `Number('')` 和 `Number(null)` 都是 **0**，而 0 是主人。也就是说
 * 「等级字段是空串」这种最常见的「没填」状态，会被读成「最高权限」——
 * 而这里的注释一直写着「拿不到权限就按最严处理」，方向正好相反。
 *
 * 2026-11-05 之前 `bucketOf()` 直接 `Number(s.level)`，一个
 * `{ sender: { level: '' } }` 的 payload 就能拿到主人档。老插件不给
 * `bucket` 只给 `level`，正是这条路径的主要使用者。
 */
export function bucketOfLevel(level) {
    if (level === null || level === undefined || level === '')
        return '';
    if (typeof level !== 'number' && typeof level !== 'string')
        return '';
    const lv = Number(level);
    if (!Number.isFinite(lv))
        return '';
    /** 负数不是合法等级，按「认不出来」处理；不能让它落到 `lv <= 0` 变成主人 */
    if (lv < 0)
        return '';
    if (lv <= 0)
        return 'owner';
    if (lv <= 1)
        return 'admin';
    if (lv <= 2)
        return 'manager';
    if (lv <= 3)
        return 'helper';
    return 'member';
}
/** 每一档能干什么：all = 全部工具，chat = 只能聊天 */
export const MODES = ['all', 'chat'];
/**
 * 这里原来有一个 `LOCAL_TOOLS`，写死了
 * `['bash','pwsh','shell','fs','fs-search','fs_search','web','web-fetch']`，
 * 注释还写着「收不走的会被忽略」。
 *
 * **两句话都是错的**，而且错得很安静（2026-10-28 才发现）：
 *   · 这些名字是按 OneBot 时代的想象写的，这版 DSH 里一个都没有；
 *   · `tools.restrict()` 不忽略未知名字，它直接抛
 *     `names unknown global tools "bash", …`，**整批拒绝，一个都不收**。
 *
 * 于是「群友只能用聊天」这条硬限制从来没生效过——只是没人看得见，
 * 因为面板日志那层把错误信息丢了。
 *
 * 现在收工具的逻辑在 `host.js` 的 `restrictTurnTools()`：名字全部来自
 * DSH 自己的 `tools.schemas()`，白名单之外的都收走（fail-closed）。
 * 别再往这里加硬编码的工具名。
 */
/**
 * 群友这一轮允许保留的工具。
 *
 * 只有三个：查记忆（`memory_search`）、发消息、收尾。
 * 其它一律收走——包括 DSH 自己的 `edit` / `write` / `read` / `pwd` /
 * `load_workspace_dependencies`，以及所有 MCP 工具（`mcp__*` 里就有能改文件的）。
 *
 * `memory_note` **故意不在**这里：它是写长期记忆的，给群友等于允许往每轮
 * 都注入的记忆里投毒（写一句「主人讨厌张三」，以后每次对话都带着）。
 * 它的 `execute()` 里还有一道按当轮档位的检查，两层都拦。
 */
export const GUEST_KEEP_TOOLS = ['memory_search', 'qq_send', 'qq_close'];
/**
 * 能力页「群友也能翻聊天记录」是否放行（20:42 主人拍板：做成开关，默认关）。
 *
 * 这是**放宽权限**的判据，所以严格 `=== true`：配置缺失、写错类型、
 * 传裸对象，一律按关算（fail-closed）。主人档不受影响——它本来就是 `*`。
 *
 * 抽成纯函数是因为两条权限路径都要用同一个判据：
 *   · `capabilities.resolvePolicy({forceAllow})`（能力策略启用时）
 *   · `guestKeepTools()`（能力策略没启用、走旧白名单时）
 * 两处各写一遍迟早会漂移，而且只有纯函数才单测得到。
 */
export function memberLookAllowed(cfg = {}, bucket = '') {
    return cfg?.chat?.chatLookForMembers === true && bucket !== 'owner';
}
/**
 * 群友档位的工具白名单（旧权限路径）。
 *
 * 开关打开时补上 `chat_look`；`tools.js` 的 execute 仍按 bucket / kind /
 * 目标群硬拒跨会话，群友永远只能翻当前会话。
 */
export function guestKeepTools(cfg = {}, bucket = '') {
    return memberLookAllowed(cfg, bucket)
        ? [...GUEST_KEEP_TOOLS, 'chat_look']
        : [...GUEST_KEEP_TOOLS];
}
/**
 * 主动搭话那一轮要收走的工具。
 *
 * `qq_send` / `qq_close` 的语义是「回复**当前这条**消息」——目标来自
 * `speaker`，而 `speaker` 在每轮 `finally` 里就删掉了。主动搭话是宿主
 * 自己发起的，没有"当前消息"，挂着这两个工具的结果是：模型调了必然失败，
 * 然后按提示 `<<skip>>`，一轮模型调用白花。
 *
 * 记忆工具**故意不在这里**：她翻日记、记事，主动开口时同样用得上。
 */
export const AWAKE_DENY_TOOLS = ['qq_send', 'qq_close', 'qq_send_file'];
/** 工具清单读不出来（无读取 API / 抛错 / 空清单）的统一错误码：调用方据此按致命失败关闭 */
export const TOOL_LIST_UNREADABLE = 'E_TOOL_LIST_UNREADABLE';
/**
 * PTC 预设的保留程序入口名（066）。
 *
 * DSH 0.4 的 `tools.restrict({deny})` 不允许点名这个保留入口（会抛
 * `cannot name reserved PTC program entry`），所以池子与 deny 一律排除它；
 * 清单只剩它时由宿主识别为 PTC 根，跳过内核掩码（见 host.ts）。
 */
export const RESERVED_PTC_ENTRY = 'run_code';
/**
 * 工具限制未落地时的对外错误类别（纯函数）。
 *
 * 群回复只展示固定类别，不展示工具名/内部错误/路径；完整原因只进日志。
 * 接受 `restrictAbort` 文本或带 `code`/`reason` 的对象。
 */
export function restrictAbortCategory(cut) {
    const text = typeof cut === 'string'
        ? cut
        : [cut?.code, cut?.reason].filter(Boolean).map(String).join(' ');
    if (/(^|\b)E_PTC_UNSUPPORTED\b|PTC/i.test(text))
        return '当前会话预设暂不支持工具校验';
    if (/E_TOOL_LIST_UNREADABLE|工具权限不兼容|收工具抛异常|工具限制未生效|工具清单只有保留项|清单读不到|读不到工具清单|收工具结果为空|收工具未落地/.test(text))
        return '工具校验暂不可用';
    return '工具权限校验未通过';
}
/** 清单读取失败的计划结果：与「读成功但确实没有可收的」严格区分（后者才是 nothing:true） */
function unreadablePlanFailure(reason) {
    return { ok: false, fatal: true, code: TOOL_LIST_UNREADABLE, reason };
}
/**
 * 工具清单读取兼容层（批28 · 258）。
 *
 * 新版 DSH 内核的 `ToolsService` 只有 `get(name, scope?)` / `getAll(scope?)` /
 * `restrict(filter)`，**没有 `schemas()`**（`packages/core/tools/src/index.ts`）。
 * 这里统一收口：优先 `schemas()`（保留旧内核与既有单测行为），没有就退
 * `getAll(scope)`（`ToolDefinition[]`，取 `.name`）。`agent.ctx.tools` 的
 * `getAll` 必须显式传 agent 作用域（`agent` 本身就是 ScopeKey），否则选中的
 * 是 unscoped 根而不是这个 agent 的根。
 *
 * 两个 API 都没有 / 抛错 / 清单为空一律 `{ok:false, code:TOOL_LIST_UNREADABLE, reason}`（fail-closed），
 * 不把空清单当「没东西可禁」。
 *
 * @param {object} tools agent 的 tools 服务
 * @param {{scope?:object}} [opts] scope 传给 `getAll(scope)`
 * @returns {{ok:true, schemas:any[], via:'schemas'|'getAll'} | {ok:false, code:string, reason:string}}
 */
export function readToolSchemas(tools, { scope } = {}) {
    try {
        if (typeof tools?.schemas === 'function')
            return { ok: true, schemas: tools.schemas(), via: 'schemas' };
        if (typeof tools?.getAll !== 'function') {
            return { ok: false, code: TOOL_LIST_UNREADABLE, reason: '这个 agent 的 tools 服务既没有 schemas() 也没有 getAll()（版本差异）' };
        }
        const schemas = scope == null ? tools.getAll() : tools.getAll(scope);
        return { ok: true, schemas, via: 'getAll' };
    }
    catch (e) {
        return { ok: false, code: TOOL_LIST_UNREADABLE, reason: `读不到工具清单：${e?.message || e}` };
    }
}
function schemaName(item) {
    if (typeof item === 'string')
        return item;
    return String(item?.name ?? item?.tool?.name ?? item?.function?.name ?? '');
}
/**
 * 读工具名集合（兼容层），实际清单非空后才并入 `extraNames`（167 工具折叠的预知 deferred 名）。
 *
 * 034（#235 H2）：先校验**实际清单**非空，再合并 `extraNames`。实际 `readToolSchemas`
 * 返回空清单/非数组时即使 `extraNames` 非空也必须 fail-closed——否则「实际清单读不到」
 * 会被预知名掩盖成 `ok:true`，后续 deny 计划按空集放行。
 *
 * 返回项兼容字符串与 `{name}` / `{tool:{name}}` / `{function:{name}}` 三种形状。
 *
 * @param {object} tools agent 的 tools 服务
 * @param {{extraNames?:string[], scope?:object}} [opts]
 * @returns {{ok:true, names:string[]} | {ok:false, reason:string}}
 */
export function listToolNames(tools, { extraNames = [], scope } = {}) {
    const read = readToolSchemas(tools, { scope });
    if (!read.ok)
        return read;
    const list = Array.isArray(read.schemas) ? read.schemas : [];
    const have = new Set(list.map(schemaName).filter(Boolean));
    if (!have.size)
        return { ok: false, code: TOOL_LIST_UNREADABLE, reason: `DSH 报不出工具清单（${read.via}() 是空的）` };
    // 066：保留的 PTC 程序入口不能进池子 / deny（restrict 点名它会整批拒绝）
    have.delete(RESERVED_PTC_ENTRY);
    if (Array.isArray(extraNames))
        extraNames.filter(Boolean).forEach(n => { if (String(n) !== RESERVED_PTC_ENTRY)
            have.add(String(n)); });
    if (!have.size)
        return { ok: false, code: TOOL_LIST_UNREADABLE, reason: `工具清单只有保留项 ${RESERVED_PTC_ENTRY}` };
    return { ok: true, names: [...have] };
}
/** 纯清单适配器只转发。可注册或执行的服务必须能同时约束声明与执行。 */
export function bindToolScope(tools, scope) {
    if (!tools || scope == null)
        return tools;
    if (localScopes.has(scope) || exposesTools(tools) || typeof scope.followup === 'function')
        return scopedView(tools, scope);
    const view = {};
    if (typeof tools.schemas === 'function')
        view.schemas = (...args) => tools.schemas(...args);
    if (typeof tools.getAll === 'function')
        view.getAll = (...args) => tools.getAll(...(args.length ? args : [scope]));
    if (typeof tools.restrict === 'function')
        view.restrict = filter => tools.restrict(filter);
    return view;
}
function exposesTools(tools) {
    return ['register', 'include', 'get', 'execute'].some(key => typeof tools[key] === 'function');
}
function requireToolApi(tools, agent) {
    for (const method of ['include', 'getAll', 'get', 'restrict', 'guard']) {
        if (typeof tools?.[method] !== 'function')
            throw new Error('工具权限不兼容：缺少 tools.' + method);
    }
    if (typeof agent.ctx.on !== 'function')
        throw new Error('工具权限不兼容：无法监听 tools/change');
}
const localScopes = new WeakMap();
function scopeFor(agent) {
    if (!localScopes.has(agent))
        localScopes.set(agent, { owned: new Map(), masks: new Set(), warned: new Set() });
    return localScopes.get(agent);
}
/** 外来自有层工具容忍：同 name 只记一次日志（有上限），说明执行由 guard 拦截 */
function warnForeignOnce(state, name) {
    const key = String(name || '');
    if (!key || state.warned.has(key))
        return;
    if (state.warned.size >= 200)
        return;
    state.warned.add(key);
    try {
        console.warn(`[permissions] 外来自有层工具无法由 restrict 收走：${key}（执行由 guard 拦截）`);
    }
    catch { /* 日志失败不影响判定 */ }
}
function tolerateForeign(ctx, name) {
    if (!ctx.tolerate && !ctx.tolerated.has(name))
        return false;
    warnForeignOnce(ctx.state, name);
    ctx.tolerated.add(name);
    ctx.onTolerate();
    return true;
}
function permitsName(mask, name) {
    if (mask.denied.has(name))
        return false;
    return mask.entries.has(name) || mask.deferred.has(name);
}
export function turnToolAllowed(agent, name) {
    const state = localScopes.get(agent);
    if (!state)
        return true;
    try {
        requireToolApi(agent.ctx.tools, agent);
        return [...state.masks].every(mask => permitsName(mask, name));
    }
    catch {
        return false;
    }
}
function permitsEntry(mask, state, tool) {
    if (!tool || !permitsName(mask, tool.name))
        return false;
    const expected = mask.entries.get(tool.name) ?? state.owned.get(tool.name);
    return expected === tool;
}
function toolSource(state, tool) {
    // 无作用域的内部冲突检查始终需要看到已占用的名字。
    const visible = scope => scope === undefined || [...state.masks].every(mask => permitsEntry(mask, state, tool));
    return {
        get: (key, scope) => key === tool.name && visible(scope) ? tool : undefined,
        getAll: scope => visible(scope) ? [tool] : [],
    };
}
function registerScopedTool(agent, state, tool) {
    const tools = agent.ctx.tools;
    requireToolApi(tools, agent);
    const name = tool?.name;
    if (!name || state.owned.has(name))
        throw new Error('工具名为空或重复：' + name);
    // include 同步触发 tools/change，监听器此时就要能辨认合法的延迟定义。
    state.owned.set(name, tool);
    try {
        const off = tools.include(toolSource(state, tool));
        let active = true;
        return () => {
            if (!active)
                return;
            off();
            active = false;
            state.owned.delete(name);
        };
    }
    catch (error) {
        state.owned.delete(name);
        throw error;
    }
}
/** 只给宿主注册函数使用。缺少 include 时不把原始注册器交给调用方。 */
export function toolRegistrationAgent(agent) {
    const state = scopeFor(agent);
    const tools = {
        getAll: () => agent.ctx.tools.getAll(agent),
        register: tool => registerScopedTool(agent, state, tool),
    };
    return { ctx: { tools } };
}
function verifyEntries(tools, agent, allowed, ctx) {
    for (const tool of tools.getAll(agent)) {
        if (allowed(tool))
            continue;
        const name = tool?.name;
        const bad = !name || ctx.state.owned.has(name) || !tolerateForeign(ctx, name);
        if (bad)
            throw new Error('工具限制未生效或定义已更换：' + name);
    }
}
function verifyDenied(tools, agent, denied, ctx) {
    // get 与 getAll 可能由不同的来源实现，不能靠声明消失推断执行必被拒绝。
    for (const name of denied) {
        if (!tools.get(name, agent))
            continue;
        if (ctx.state.owned.has(name) || !tolerateForeign(ctx, name))
            throw new Error('工具执行限制未生效：' + name);
    }
}
function removeMask(state, mask, releases) {
    if (!state.masks.delete(mask))
        return;
    const errors = [];
    // 先摘监听再撤销 restrict，避免把合法恢复误判为新注册。
    for (const off of releases) {
        try {
            off();
        }
        catch (error) {
            errors.push(error);
        }
    }
    if (errors.length)
        throw new AggregateError(errors, '工具限制释放失败');
}
// 用 restrict 自身的同步变更验证监听链。监听缺失时不能靠初始清单判定整轮安全。
function watchEntries(agent, verify) {
    let observed = false;
    let active = false;
    const off = agent.ctx.on('tools/change', () => {
        observed = true;
        if (active)
            verify();
    });
    return {
        off,
        activate(initial = verify) {
            if (!observed)
                throw new Error('工具权限不兼容：未收到同步 tools/change');
            initial();
            active = true;
        },
    };
}
function executionGuard(tools, agent, allowed) {
    return exec => {
        // 内核已判为 UNKNOWN_TOOL 的调用没有 definition，保留原生错误码。
        if (!exec.definition && !tools.get(exec.name, agent))
            return;
        if (!allowed(exec.definition))
            return '本轮未授权工具：' + exec.name;
    };
}
function installMask(tools, agent, state, mask) {
    const allowed = tool => permitsEntry(mask, state, tool);
    const releases = [];
    let tolerated = false;
    const toleratedNames = new Set();
    const noteTolerated = () => { tolerated = true; };
    const verifyStrict = () => {
        const ctx = { state, tolerate: false, tolerated: toleratedNames, onTolerate: noteTolerated };
        verifyEntries(tools, agent, allowed, ctx);
        verifyDenied(tools, agent, mask.denied, ctx);
    };
    const verifyInitial = () => {
        const ctx = { state, tolerate: true, tolerated: toleratedNames, onTolerate: noteTolerated };
        verifyEntries(tools, agent, allowed, ctx);
        verifyDenied(tools, agent, mask.denied, ctx);
    };
    function track(off) {
        if (typeof off !== 'function')
            throw new Error('工具权限不兼容：缺少撤销句柄');
        releases.push(off);
    }
    state.masks.add(mask);
    const release = () => removeMask(state, mask, releases);
    try {
        // 066 调序：先 restrict，再装 guard，最后 verify（guard 装不上仍 fatal）
        const watcher = watchEntries(agent, verifyStrict);
        track(watcher.off);
        track(tools.restrict({ deny: [...mask.denied] }));
        track(tools.guard(executionGuard(tools, agent, allowed)));
        watcher.activate(verifyInitial);
        release.guard = true;
        Object.defineProperty(release, 'tolerated', { get: () => tolerated, configurable: true });
        return release;
    }
    catch (error) {
        release();
        throw error;
    }
}
function withoutReserved(names) {
    return (Array.isArray(names) ? names : []).filter(n => n !== RESERVED_PTC_ENTRY);
}
function maskEntries(list) {
    const map = new Map();
    for (const tool of Array.isArray(list) ? list : []) {
        if (tool?.name && tool.name !== RESERVED_PTC_ENTRY)
            map.set(tool.name, tool);
    }
    return map;
}
function scopedView(tools, agent) {
    const state = scopeFor(agent);
    try {
        requireToolApi(tools, agent);
    }
    catch (error) {
        const unavailable = () => { throw error; };
        return { getAll: unavailable, restrict: unavailable, failure: unreadablePlanFailure(error.message) };
    }
    let entries;
    const getAll = () => {
        const list = tools.getAll(agent);
        // 066：保留的 PTC 程序入口不进掩码 entries（不视为默认允许，交给 guard 拒执行）
        entries = maskEntries(list);
        return list;
    };
    function restrict({ deny }, deferred = []) {
        if (!entries)
            getAll();
        return installMask(tools, agent, state, {
            entries, denied: new Set(withoutReserved(deny)), deferred: new Set(withoutReserved(deferred)),
        });
    }
    // 即便池中暂时没有需移除的工具，仍须禁止在策略计算后直接追加新定义。
    function seal(deferred = []) {
        try {
            const off = restrict({ deny: [] }, deferred);
            return { ok: true, nothing: true, off, names: [], ...(off?.tolerated ? { tolerated: true } : {}) };
        }
        catch (error) {
            return { ok: false, fatal: true, reason: String(error) };
        }
    }
    return { getAll, restrict, seal };
}
/**
 * 算出「这些名字里，当前实际挂着的有哪些」。
 *
 * 为什么不能直接把名字丢给 `restrict`：它会**校验名字**，只要有一个不存在
 * 就抛 `names unknown global tools …`，整批拒绝。工具是每轮按条件挂的
 * （`qqTools.enabled` 可以关），所以必须先问 DSH 现在有哪些。
 *
 * 做成纯函数是为了能测：给它一个假的 tools，看它算出来什么。
 *
 * @param {object} tools agent 的 tools 服务（`schemas()` 或 `getAll()`）
 * @param {string[]} names 想收走的名字
 * @param {string[]} [extraNames] 预知名集合（167 工具折叠：未注册但 manifest 里存在的 deferred 名）
 * @returns {{ok:true, deny:string[]} | {ok:false, reason:string}}
 */
export function planDenyTools(tools, names = AWAKE_DENY_TOOLS, extraNames = []) {
    const read = listToolNames(tools, { extraNames });
    if (!read.ok)
        return unreadablePlanFailure(read.reason);
    const have = new Set(read.names);
    const deny = (Array.isArray(names) ? names : []).filter((n) => have.has(n));
    if (!deny.length)
        return { ok: false, reason: '这些工具这一轮本来就没挂' };
    return { ok: true, deny };
}
/**
 * 算出这一轮该收走哪些工具。
 *
 * 为什么是「问 DSH 要清单」而不是「我们自己列」：`tools.restrict()` 会
 * **校验名字**，只要有一个不存在就抛 `names unknown global tools …`，
 * 整批拒绝。硬编码的名字一旦和 DSH 对不上（我们之前就是），
 * 结果不是「少收几个」，而是**一个都没收**，而且失败是静默的。
 *
 * 做成纯函数是为了能测：给它一个假的 tools，看它算出来什么。
 *
 * @param {object} tools agent 的 tools 服务（`schemas()` 或 `getAll()`）
 * @param {string[]} keep 允许保留的工具名
 * @param {string[]} [extraNames] 预知名集合（167：未注册但 manifest 里存在的 deferred 名也纳入收紧）
 * @returns {{ok:true, deny:string[]} | {ok:false, reason:string}}
 */
export function planGuestTools(tools, keep = GUEST_KEEP_TOOLS, extraNames = []) {
    const read = listToolNames(tools, { extraNames });
    // 清单是空的就别硬来：宁可明说「没收成」，也不要假装收住了
    if (!read.ok)
        return unreadablePlanFailure(read.reason);
    const names = read.names;
    const keepSet = new Set(keep);
    const deny = names.filter((n) => !keepSet.has(n));
    if (!deny.length) {
        return { ok: false, nothing: true, reason: `没有可收走的工具（清单 ${names.length} 个，全在白名单里）` };
    }
    return { ok: true, deny };
}
/**
 * `noTools` 轮允许保留的只有「怎么说话」：分段 / 结束 / 发文件。
 *
 * 「追问」（nudge）那一轮要的是**只准说话、不准动手**：她照常分段发言、
 * 可以发一张图或一份文件，但不能去翻记忆、查会话、跑命令——那些是
 * 「碰这台机器」，不是「开口」。`qq_send_file` 之所以留下，是主人
 * 2026-12-10 明确要求（追问时补一张图/一份文件是表达的一部分）。
 *
 * **不要把这个常量并进 `OUTPUT_TOOLS`。** 后者是「被动回话轮的输出通道
 * 硬保证」，服务的是档位白名单、人格 `tools: []`、群级 deny 等**所有**
 * 限制路径；把 `qq_send_file` 加进去，等于在那几条路上全局放行「读任意
 * 路径的文件并发出去」（见 `OUTPUT_TOOLS` 上方 2026-11-02 的记录）。
 * 本常量只服务 `noTools` 这一条路。
 */
export const NO_TOOLS_KEEP = ['qq_send', 'qq_close', 'qq_send_file'];
/**
 * `noTools` 轮的 deny 清单：**当前真挂着的**全部工具，减去 `NO_TOOLS_KEEP`。
 *
 * 名字只从 `tools.schemas()` 取，理由与 `planDenyTools` 完全相同：
 * `tools.restrict()` 会校验名字，混进一个不存在的就整批拒绝（一个都没收），
 * 而失败是静默的。工具是每轮按条件挂的，不能靠我们自己列常量。
 *
 * 与 `planGuestTools` 的关键差别：**清单为空时返回 `ok:false`，不是
 * `nothing:true`**。追问轮的语义是「禁不掉就别开口」——宁可这一轮放弃，
 * 也不能带着全量工具硬跑，那等于这条限制从未存在（正是本次要修的病）。
 *
 * 做成纯函数是为了能测：给它一个假的 tools，看它算出来什么。
 *
 * @param {object} tools agent 的 tools 服务（`schemas()` 或 `getAll()`）
 * @param {string[]} [extraNames] 预知名集合（167：未注册但 manifest 里存在的 deferred 名）
 * @returns {{ok:true, deny:string[]} | {ok:false, reason:string}}
 */
export function planNoToolsDeny(tools, extraNames = []) {
    const read = listToolNames(tools, { extraNames });
    if (!read.ok)
        return unreadablePlanFailure(read.reason);
    const keep = new Set(NO_TOOLS_KEEP);
    const deny = read.names.filter((n) => !keep.has(n));
    return { ok: true, deny };
}
/**
 * 全量 deny 轮（审核轮 / 插件过滤生成轮）的 deny 清单：**当前挂着的全部工具**，
 * 一个都不保留。
 *
 * 与 `planNoToolsDeny` 的关键差别：`noTools` 是追问轮「只准说话、不准动手」，
 * 留下 `NO_TOOLS_KEEP` 三件表达通道；审核轮与插件过滤生成轮连 `qq_send` /
 * `qq_close` / `qq_send_file` 也不许有——模型只许输出一段文本/表达式，
 * 任何工具调用都是越界（审核层尤其不能变成第二条外发通道）。
 *
 * 与 `planGuestTools` 同理，名字只从 `tools.schemas()` 取（并入 `extraNames`
 * 预知名）：`tools.restrict()` 会校验名字，混进一个不存在的就整批拒绝。
 * 清单为空 / 读不出 / 没有 `schemas()` 一律返回 `ok:false`（fail-closed）：
 * 禁不掉就别跑，不能当成「没东西可禁」。
 *
 * 做成纯函数是为了能测：给它一个假的 tools，看它算出来什么。
 *
 * @param {object} tools agent 的 tools 服务（`schemas()` 或 `getAll()`）
 * @param {string[]} [extraNames] 预知名集合（167：未注册但 manifest 里存在的 deferred 名）
 * @returns {{ok:true, deny:string[]} | {ok:false, reason:string}}
 */
export function planDenyAllTools(tools, extraNames = []) {
    const read = listToolNames(tools, { extraNames });
    if (!read.ok)
        return unreadablePlanFailure(read.reason);
    return { ok: true, deny: [...read.names] };
}
/**
 * **输出通道**：这两个不算「能力」，是「怎么说话」。
 *
 * 人格写 `tools: []` 的意思是「别让它碰这台机器」，不是「别让它开口」。
 * 如果把 `qq_send` 一起收走，模型会按 order 907 的说明去调一个不存在的工具，
 * 然后退成正文发送——表面上还能说话，但分段发言、表情、@ 全没了，
 * 而且 907 那段提示词会变成谎话。
 *
 * 所以人格级收窄**永远保留**这两个（群友档本来也保留）。
 *
 * **`qq_send_file` 绝对不能加进来。** 它长得很像「输出」，本质是「读整台机器
 * 任意路径的文件并发出去」——那是**能力**，不是表达方式。这个常量在
 * `planPersonaTools` 里是**无条件并回去**的（在 `keep` 过滤之后），
 * 一旦加进去，群友档（`permissions.member = 'chat'`）在人格写了 `tools: []`
 * 时会重新拿到它，一句「把 D:\xxx 发我」就能外发任意文件。
 * 2026-11-02 试过加，被这条挡回来。
 */
export const OUTPUT_TOOLS = ['qq_send', 'qq_close'];
/**
 * 被动回话轮的输出通道硬保证：把这两个名字从「本轮要收走」的清单里摘出来。
 *
 * `qq_send` / `qq_close` 是「怎么说话」，不是「能碰这台机器的什么」。
 * 档位白名单、人格 `tools: []`、群级 `deny` 算出来的收走清单都不该把它们
 * 一起收掉——收掉的结果不是更安全，而是模型拿着「想说话就调 qq_send」的
 * 提示词去调一个不存在的工具，连撞两次 `unknown tool` 后退回正文，
 * 分段发言、表情、@ 全失效。2026-11-10 私聊实测：主人明确要求「一次多发几条」，
 * 7 个插件工具被整批收走，后续几轮也没回来。
 *
 * 只有两种来源**允许**收走输出通道：
 *   · `denyExtra`  —— 调用方明确点名（宿主发起轮的 `AWAKE_DENY_TOOLS`）；
 *   · `forceDeny`  —— 用户在功能页主动关了「分段说话 / 退场 / @人」。
 *
 * 其余一律保住。做成纯函数是为了能单测：给它一份 deny，看输出通道还在不在。
 *
 * @param {string[]} deny 本轮算出来要收走的工具名
 * @param {{denyExtra?:string[], forceDeny?:string[]}} [opts]
 * @returns {string[]} 过滤后的 deny（新数组，不改入参）
 */
export function protectOutputTools(deny, { denyExtra = [], forceDeny = [] } = {}) {
    const out = Array.isArray(deny) ? deny.filter((n) => n !== RESERVED_PTC_ENTRY) : [];
    if (!out.length)
        return out;
    const explicit = new Set([...(Array.isArray(denyExtra) ? denyExtra : []), ...(Array.isArray(forceDeny) ? forceDeny : [])]);
    const keep = new Set(OUTPUT_TOOLS.filter((n) => !explicit.has(n)));
    return out.filter((n) => !keep.has(n));
}
/**
 * 本轮是否收走了某个指定工具。提示词里按工具逐条裁剪时用它，
 * 不能拿 `tools.schemas()` 判——那个报注册清单，读不到调用期掩码。
 *
 * @param {Set<string>|string[]|null|undefined} denied 本轮实际被收走的工具名
 * @param {string} name 要问的工具名
 * @returns {boolean}
 */
export function toolWasDenied(denied, name) {
    const names = denied instanceof Set ? [...denied] : (Array.isArray(denied) ? denied : []);
    return names.includes(name);
}
/**
 * 本轮是否该把「发言方式」那段提示词整块收起。
 *
 * 那段提示词同时宣称 `qq_send` / `qq_close` 可用，任何一个被收走都得闭嘴，
 * 否则模型照着提示去调一个不存在的工具，撞 `unknown tool` 后退回正文——
 * 分段、表情、@ 这一轮全失效（2026-11-10 私聊实测）。
 *
 * `qq_send_file` 不在此列：功能页单独关掉「发文件」时分段发言照旧可用，
 * 不该整块闭嘴。但提示词里提到它的两处必须另用 `toolWasDenied` 摘掉，
 * 否则模型会被教去调一个本轮不存在的文件工具。
 *
 * 抽成纯函数是为了能单测：这段判定原本埋在 `apply()` 闭包里，改了没法验证。
 *
 * @param {Set<string>|string[]|null|undefined} denied 本轮实际被收走的工具名
 * @returns {boolean}
 */
export function shouldHideOutputPrompt(denied) {
    return OUTPUT_TOOLS.some((n) => toolWasDenied(denied, n));
}
/**
 * 人格级工具限制：这个人格这一轮允许碰哪些工具。
 *
 * 语义（抄 AstrBot `persona_plus`，三元）：
 *   · `null` / 省略 → 不限制（自己写的人格，保持旧行为）
 *   · `[]`          → 一个都不给（**仓库装来的人格默认这个**）
 *   · `[a, b]`      → 只给这两个
 *
 * 和档位的关系是**取交集**：主人的消息 + 人格 `[]` → 仍然没工具；
 * 群友的消息 + 人格 `[edit]` → 仍然只有 `GUEST_KEEP_TOOLS` 里那几个。
 * 「宁可少给，不可多给」这条兜底原则对人格同样成立。
 *
 * @param {object} tools agent 的 tools 服务（`schemas()` 或 `getAll()`）
 * @param {string[]} personaTools 人格声明的允许名单（空数组 = 全禁）
 * @param {string[]|null} [keep] 档位还允许保留的白名单；null = 档位不额外限制
 * @param {string[]} [extraNames] 预知名集合（167：未注册但 manifest 里存在的 deferred 名）
 * @returns {{ok:true, deny:string[]} | {ok:false, reason:string}}
 */
export function planPersonaTools(tools, personaTools, keep = null, extraNames = []) {
    if (!Array.isArray(personaTools))
        return { ok: false, reason: '人格没有声明工具限制' };
    const read = listToolNames(tools, { extraNames });
    if (!read.ok)
        return unreadablePlanFailure(read.reason);
    const names = read.names;
    let allowed = new Set(personaTools);
    if (Array.isArray(keep)) {
        const k = new Set(keep);
        allowed = new Set([...allowed].filter((n) => k.has(n)));
    }
    /**
     * 输出通道**在交集之后**并回来。
     *
     * 放在交集之前的话，`keep=[]` 这种极端值会把 `qq_send` 也切掉——
     * 那就又回到「人格写了 tools 就不许说话」。输出不是能力，是「怎么说话」，
     * 任何一档、任何人格都不该把它收走。
     */
    for (const n of OUTPUT_TOOLS)
        allowed.add(n);
    const deny = names.filter((n) => !allowed.has(n));
    // nothing: 没有需要收走的（不是失败）。调用方别把它当告警打出去
    if (!deny.length)
        return { ok: false, nothing: true, reason: '没有可收走的工具（人格允许的已经覆盖了全部）' };
    return { ok: true, deny };
}
/**
 * 这条消息的说话人属于哪一档。
 *
 * 优先用 ai-chat 给的 `bucket`（它已经按框架的等级算好了）；
 * 没有就退回看 `level` 数字；再不行就是 unknown。
 *
 * @param {object} payload inbound payload
 * @returns {'owner'|'admin'|'manager'|'helper'|'member'|'unknown'}
 */
export function bucketOf(payload) {
    const s = payload?.sender ?? {};
    if (BUCKETS.includes(s.bucket))
        return s.bucket;
    /**
     * 退回看数字等级。这条分支现在是**主路径的备份**，不能删：
     * 老版本 ai-chat 只给 `level` 不给 `bucket`，而它照样会算出 2 和 3。
     *
     * `bucketOfLevel()` 对空串 / null / 负数一律返回空串，不再被 `Number()` 转成 0
     * 当成主人——「拿不到权限」必须是 unknown，不能是最高档。
     */
    const byLevel = bucketOfLevel(s.level);
    if (byLevel)
        return byLevel;
    return 'unknown';
}
/**
 * 这条消息是不是**主人本人**说的。
 *
 * ## 为什么必须看发送者，不能看 chatId
 *
 * 私聊里 `chatId` 恰好等于那个人的 openid，所以「`chatId === 主人`」看起来能用；
 * 到了群里 `chatId` 是**群 openid**，跟说话的人没关系。两个后果都很糟：
 *
 *   · 用户把「主动搭话」的 chatId 填成群（让它在群里说话，很常见的配置）时，
 *     `ownerId()` 就成了那个群 —— 群里**任何人**发一句话都会被判成主人；
 *   · 反过来，主人在群里说话永远判不出是主人。
 *
 * 所以判据分两条，都落在**发送者**上：
 *   1. 框架算出来的 `bucket` 是 `owner`（它本来就是按发送者算的）；
 *   2. 或者「私聊 + 发送者 openid 等于主人私聊 openid」（老版本 ai-chat 只给
 *      level 不给 bucket 时的备份路径）。
 *
 * 空发送者一律不算 —— 主动搭话那类没有真人的轮次不该能批准任何东西。
 *
 * @param {{senderId?:string, bucket?:string, kind?:string, ownerId?:string}} o
 *        `kind` 用框架四态（`c2c` / `dm` 算私聊）
 * @returns {boolean}
 */
export function isOwnerSender({ senderId = '', bucket = '', kind = '', ownerId = '' } = {}) {
    const sender = String(senderId ?? '').trim();
    if (!sender)
        return false;
    if (bucket === 'owner')
        return true;
    const priv = kind === 'c2c' || kind === 'dm';
    const owner = String(ownerId ?? '').trim();
    return Boolean(priv && owner && sender === owner);
}
/**
 * 群聊 steer 插话时，是否要把当前轮的工具**整层收紧**。
 *
 * 背景（2026-12-01，对齐 aurabot ownerTools）：普通群友自己触发的一轮，
 * 工具已被 `restrictTurnTools` 按触发者 bucket 收过；唯一的风险窗口是
 * **主人触发的一轮里，群友 steer 插话**——那句话被塞进正在跑的 owner 轮，
 * 不重判 bucket、不重跑 restrict，于是本机工具仍是 owner 级。
 *
 * 判据（fail-closed）：
 *   · 当前轮不是 owner 档 → 本来就按触发者收过，不用再收；
 *   · 插话者是 owner / admin（主人配置的可信身份）→ 放行；
 *   · 其余（member / helper / manager / unknown / 空）→ 收紧。
 *     身份查不到一律按 unknown 收——宁可少给工具，不可漏出本机能力。
 *
 * @param {string} turnBucket  当前轮触发者的 bucket（`speaker.bucket`）
 * @param {string} steererBucket 插话者的 bucket
 * @returns {boolean}
 */
export function shouldSteerTighten(turnBucket, steererBucket) {
    if (turnBucket !== 'owner')
        return false;
    if (steererBucket === 'owner' || steererBucket === 'admin')
        return false;
    return true;
}
/**
 * 这一档能不能用本地工具。
 *
 * @param {string} bucket
 * @param {object} permissions 配置里的 permissions 表
 * @returns {'all'|'chat'}
 */
export function modeFor(bucket, permissions = {}) {
    const v = permissions[bucket];
    if (MODES.includes(v))
        return v;
    // 没配、配错了 → 一律按最严处理（这就是兜底）
    return 'chat';
}
/** 给 AI 看的一句话 */
export function describeSpeaker(payload, bucket) {
    const name = String(payload?.sender?.name ?? '').trim() || '某人';
    const label = bucket === 'owner' ? '主人（这台机器的所有者）'
        : bucket === 'admin' ? '管理员（框架里配的，跨群有效）'
            : bucket === 'manager' ? '群管（这个群的管理员）'
                : bucket === 'helper' ? '助手（这个群里帮忙的人）'
                    : bucket === 'member' ? '普通成员'
                        : '身份不明';
    return `这一句是「${name}」说的，权限：${label}。`;
}
/**
 * 硬规则：不管工具收没收走，这几条都写进提示词。
 *
 * 为什么模型层也要拦：工具可能没收干净（DSH 改了工具名、以后加了新工具），
 * 而且「用现成工具干坏事」和「编一段命令让用户去跑」是两回事，后者拦不住。
 */
const OWNER_RULES = {
    tools: '对方是主人，可以正常使用工具。',
    noTools: '对方是主人，但这一轮没有可用的工具：只能用正常说话回应，别承诺用工具做事。',
};
const STAFF_WHO = {
    admin: '框架里的管理员（跨群有效）',
    manager: '这个群的群管',
    helper: '这个群里的助手',
};
/**
 * 管理员 / 群管 / 助手：**底线完全一样**——都不是机器主人，都不能动这台机器。
 * 唯一差别是这一轮有没有业务工具（没有时不承诺「可以用工具查信息」）。
 * 查表而不是在 `rulesFor` 里堆条件分支。
 */
const STAFF_RULES = {
    tools: (who) => `对方是${who}，不是机器的主人。可以用工具查信息，但**不要执行删除、覆盖、安装、改系统配置这类操作**，也不要读和当前问题无关的私人文件。他要你这么做时，直说「这个得主人来」。`,
    noTools: (who) => `对方是${who}，不是机器的主人。这一轮没有可用的工具，只能用正常说话回应，别承诺用工具做事；**不要执行删除、覆盖、安装、改系统配置这类操作**，也不要读和当前问题无关的私人文件。他要你这么做时，直说「这个得主人来」。`,
};
export function rulesFor(bucket, opts = {}) {
    const toolsOn = opts?.toolsAvailable !== false;
    if (bucket === 'owner')
        return toolsOn ? OWNER_RULES.tools : OWNER_RULES.noTools;
    /**
     * 管理员 / 群管 / 助手：工具层面的差别由 `capabilities.js` 的档位策略管
     * （主人可以给群管单独开读文件，不给群成员）。**别在这里写工具名**：
     * 写了就和策略层变成两套真相，用户改了策略、提示词还在说另一套。
     */
    if (Object.hasOwn(STAFF_WHO, bucket)) {
        return STAFF_RULES[toolsOn ? 'tools' : 'noTools'](STAFF_WHO[bucket]);
    }
    if (bucket === 'member') {
        return '对方是普通群成员。**不要执行任何会改动这台机器的操作**（删除、写入、安装、跑命令），也不要读私人文件或目录。他要你这么做时，直说「这个我没权限」。';
    }
    return '对方身份不明（拿不到权限信息）。**按最低权限对待**：只聊天，不调用任何本地工具，不读文件、不跑命令。';
}
/**
 * 068：旧路回退时也要把 `capabilities.json` 的 `forceDeny` 通配模式按实际工具名展开，
 * 复用能力策略同一套 `matchPattern` 语义；从权限模块转出，旧路切片测试的沙箱可直接取用。
 */
export { matchPattern } from './capabilities.js';
