/**
 * 167 · 工具定义折叠 B1（`tool-loader` 核心，默认关）
 *
 * 路线 B（160 §4.3）：宿主启动时只注册 always 核心与 `load_tools`，其余工具
 * 按组暂存定义；模型调用 `load_tools({ groups })` 时，按当前轮的权限档位 /
 * 人格 / 能力策略复核通过后，再用同一个注册器把该组工具动态注册进去。
 * DSH 侧由 AgentLoop 比较相邻请求的工具集差异自动生成 `tool-addition`。
 *
 * 本模块是**纯逻辑 + 可注入注册器**：不 import host，不碰网络，不建定时器；
 * `now` / `register` / 权限策略都从外面注入，单测可以直接把时间拨快、把注册
 * 动作换成假 registry。B1 默认 `enabled:false`：`host.ts` 在关闭时走原注册
 * 路径，行为逐字节不变。
 *
 * 状态保留（对齐 aura `chat-tools.ts` 的 3 轮 / 5 分钟语义，但按「会话 + 发言人」
 * 隔离）：每个 (room, user) 记录已加载组、加载时的回合序号与时间；新回合由
 * `bumpTurn` 推进并在 `pruneExpired` 中清掉超期项。**不主动卸载已加载工具**
 * （addition-only 路由下移除会触发 rebase 重写基线，缓存代价大），会话结束 /
 * agent 回收时由 `dispose()` 统一收回。
 */
import { matchPattern, resolvePolicy } from './capabilities.js';
import { NO_TOOLS_KEEP, guestKeepTools, planGuestTools, planPersonaTools, } from './permissions.js';
import { GROUP_TOOL_LEGACY, GROUP_TOOL_AGGREGATE } from './group-tools.js';
export { GROUP_TOOL_LEGACY, GROUP_TOOL_AGGREGATE };
export const LOAD_TOOL_NAME = 'load_tools';
/** 默认配置（enabled 必须默认 false；B1 不改变默认注册集合） */
export const TOOL_LOADER_DEFAULTS = {
    enabled: false,
    maxGroups: 3,
    ttlTurns: 3,
    ttlMinutes: 5,
};
/**
 * always 核心 8 个（160 §0.5 / §4.3；183 补入 roost_task）：发消息 / 退场 / 发文件 /
 * 撤回 / 翻记录 / 记忆检索 / 记忆记事 / 任务委派。这一组在开启折叠后仍无条件注册，
 * 保证「先说话、能记事、能派活」不依赖额外一轮 load。
 *
 * `roost_task` 自 174 起 `chat.subagent.enabled` 默认 true，由 host `ensureTaskTool`
 * 直接挂到 agent；放进 always 后折叠开启时它照常注册，不会被 deferringAgent 暂存。
 */
export const TOOL_LOADER_ALWAYS = [
    'qq_send',
    'qq_close',
    'qq_send_file',
    'qq_retract',
    'chat_look',
    'memory_search',
    'memory_note',
    'roost_task',
];
/**
 * 历史兼容导出：`roost_task` 已并入 `TOOL_LOADER_ALWAYS`，本表不再承载任何判断，
 * 只为旧引用保留（保持冻结空数组）。
 */
export const TOOL_LOADER_RESERVED_ALWAYS = Object.freeze([]);
/** 某工具是否必须常驻（只看 `TOOL_LOADER_ALWAYS`，当前 8 个） */
export function isAlwaysTool(name) {
    const n = String(name ?? '');
    return TOOL_LOADER_ALWAYS.includes(n);
}
/**
 * 可折叠分组（B1 只建 manifest 与加载机制；B2 才把默认注册集合切到 deferred）。
 * 名称对应宿主当前真实注册工具：always 8 + 8 组 40 = 48（详见 buildToolLoaderManifest）。
 * DSH 预设 6 个（read/read_image/write/edit/apply_patch/pwsh）与 `mcp__*` 扩展
 * 工具不在本表内（160 §5.3 明确不做）。
 */
export const TOOL_LOADER_GROUPS = [
    {
        id: 'group',
        title: '群管',
        summary: '查群信息与成员、处理加群申请、禁言/解除/状态、全体禁言、撤回他人消息、群聊摘要',
        tools: [
            'qq_group_info', 'qq_mute', 'qq_group_members', 'qq_mute_status',
            'qq_retract_other', 'qq_ban_all', 'qq_join_request', 'qq_group_brief',
        ],
    },
    {
        id: 'sticker-gallery',
        title: '表情与图库',
        summary: '按分类挑表情包；查看/展示/保存/编辑/删除图库里的编号表情图',
        tools: ['sticker_pick', 'gallery_list', 'gallery_show', 'gallery_save', 'gallery_edit', 'gallery_remove'],
    },
    {
        id: 'autotelic',
        title: '自驱工具',
        summary: '写提案与笔记、写用户模块、运行 Python、提议主动发言、列出自写模块',
        tools: [
            'autotelic_propose', 'autotelic_run_python', 'autotelic_write_module',
            'autotelic_propose_say', 'autotelic_note', 'autotelic_modules',
        ],
    },
    {
        id: 'subscribe',
        title: '订阅中心',
        summary: '查询订阅播报记录、取消订阅、合并去重重复订阅',
        tools: ['subscription_records', 'subscription_cancel', 'subscription_deduplicate'],
    },
    {
        id: 'qq-extra',
        title: 'QQ 扩展',
        summary: '搜索历史聊天记录、设置/关闭周期性小闹钟、发帖子、查当前发送者身份',
        tools: ['qq_who', 'qq_search', 'qq_set_reminder', 'qq_close_reminder', 'qq_post_thread'],
    },
    {
        id: 'memory-extra',
        title: '记忆扩展',
        summary: '查梗库、人格现场补全与参考图、扩展记忆检索与记事、按需整理记忆（仅主人；记忆整理开关开时可用）',
        tools: [
            'lookup_meme', 'persona_supplement', 'persona_view_reference_images',
            'ext_memory_search', 'ext_memory_note', 'memory_review',
        ],
    },
    {
        /**
         * 171 B2 核对实际注册工具时补上的缺口：168 的 `bg_list` / `bg_cancel`
         * 会随记忆工具无条件注册（默认逐轮被 `BG_TOOLS` 收走）。不纳入 manifest
         * 的话开启折叠后它们仍会常驻注册，「可见 ≤8」不成立。
         */
        id: 'background',
        title: '后台任务',
        summary: '查看后台任务列表、取消后台任务（仅主人；后台任务开关打开时可用）',
        tools: ['bg_list', 'bg_cancel'],
    },
    {
        /**
         * 171 B2 另一处实际注册缺口：菜单（`qq_menu`）与资料（`qq_sign` /
         * `qq_name` / `qq_avatar`）四个工具无条件注册、开关在 execute 内现判
         * （见 host 注释）。纳入 manifest 并在 host 改走 `regAgent`，默认关时
         * 仍原样注册。
         */
        id: 'self-expression',
        title: '自我表达',
        summary: '改私聊菜单那一行字、改简介 / 昵称 / 头像（执行时按开关与主人身份现判）',
        tools: ['qq_menu', 'qq_sign', 'qq_name', 'qq_avatar'],
    },
];
/** 群管组摘要：legacy（旧 8 名）与 aggregate（U64 聚合 2 名）两态 */
const GROUP_SUMMARY_LEGACY = '查群信息与成员、处理加群申请、禁言/解除/状态、全体禁言、撤回他人消息、群聊摘要';
const GROUP_SUMMARY_AGGREGATE = '群管聚合：qq_group 只读（群信息/成员/禁言状态/群聊摘要），qq_group_admin 主人写（禁言/撤回他人消息/全员禁言/入群审批）';
/** 聚合模式 group 组工具名单（legacyAlias 时再附旧 8 名薄壳，默认不附） */
function groupToolsOf(groupTools, legacyAlias = false) {
    if (groupTools === 'aggregate') {
        return legacyAlias
            ? [...GROUP_TOOL_AGGREGATE, ...GROUP_TOOL_LEGACY]
            : [...GROUP_TOOL_AGGREGATE];
    }
    /** legacy 必须沿用旧常量的顺序，保证 buildToolLoaderManifest() 与旧常量逐字段相等 */
    return [...(TOOL_LOADER_GROUPS.find((g) => g.id === 'group')?.tools || [])];
}
/**
 * 构造 manifest 副本（每次返回新数组，调用方不会污染常量）。
 *
 * U64：`groupTools` 可选 `'legacy'`（默认/未传，输出与旧常量逐字段相等）或
 * `'aggregate'`（`group` 组换成 `qq_group` / `qq_group_admin` 2 名，deferred 由 40→34、
 * 总 48→42）。`legacyAlias:true` 只在 aggregate 时附加旧 8 名薄壳（deferred 48、总 56）。
 */
export function buildToolLoaderManifest(opts = {}) {
    const groupTools = opts?.groupTools === 'aggregate' ? 'aggregate' : 'legacy';
    const legacyAlias = groupTools === 'aggregate' && opts?.legacyAlias === true;
    const groups = TOOL_LOADER_GROUPS.map((g) => ({
        id: g.id,
        title: g.title,
        summary: g.id === 'group' && groupTools === 'aggregate' ? GROUP_SUMMARY_AGGREGATE : g.summary,
        tools: g.id === 'group' ? groupToolsOf(groupTools, legacyAlias) : [...g.tools],
    }));
    const groupOf = {};
    for (const g of groups)
        for (const t of g.tools)
            groupOf[t] = g.id;
    const deferred = groups.flatMap((g) => g.tools);
    return {
        always: [...TOOL_LOADER_ALWAYS],
        groups,
        groupIds: groups.map((g) => g.id),
        groupOf,
        deferred,
    };
}
export const TOOL_LOADER_MANIFEST = buildToolLoaderManifest();
/**
 * U64：按配置选择实例 manifest。
 *   · `chat.groupTools.aggregate !== true` → legacy（与 `TOOL_LOADER_MANIFEST` 逐字段相等）；
 *   · `aggregate === true` → aggregate；`legacyAlias === true` 时含旧 8 名薄壳。
 */
export function manifestForCfg(cfg) {
    const gt = cfg?.chat?.groupTools || {};
    const aggregate = gt.aggregate === true;
    if (!aggregate)
        return buildToolLoaderManifest();
    return buildToolLoaderManifest({ groupTools: 'aggregate', legacyAlias: gt.legacyAlias === true });
}
/**
 * 每个宿主工具的 estTokens 近似（对齐 160 §2.4 的 `estimateText` 口径：
 * `ceil((字符数 + 非 ASCII 字符数) / 4)`，零依赖；不是真实 BPE tokenizer）。
 *
 * 基础项取自 160 §2.4 明细表；`bg_list` / `bg_cancel`（168 新增）、
 * `qq_menu` / `qq_sign` / `qq_name` / `qq_avatar`（B2 核对的菜单/资料工具）与
 * `memory_review` / `roost_task`（183 补入）按同一公式对真实定义（`buildToolDefs` /
 * `createTaskTool`）现场测得。D5 调整的工具按默认关闭语音时的原生参数表重测，
 * 见 context-cost-tools.test.js。仅用于面板展示与日志估算，不参与权限判定。
 */
export const TOOL_LOADER_TOKEN_ESTIMATES = Object.freeze({
    // always 8（常驻，不计入 savedTokens）
    qq_send: 211, qq_close: 78, qq_send_file: 71, qq_retract: 77,
    chat_look: 313, memory_search: 102, memory_note: 99, roost_task: 381,
    // group（8）
    qq_group_info: 102, qq_mute: 169, qq_group_members: 108, qq_mute_status: 76,
    qq_retract_other: 126, qq_ban_all: 150, qq_join_request: 173, qq_group_brief: 142,
    // group 聚合（U64；按 buildGroupAggregateToolDefs 真实描述 estimateToolTokens 实测）
    qq_group: 179, qq_group_admin: 478,
    // sticker-gallery（6）
    sticker_pick: 126, gallery_list: 133, gallery_show: 71, gallery_save: 153,
    gallery_edit: 191, gallery_remove: 72,
    // autotelic（6）
    autotelic_propose: 81, autotelic_run_python: 73, autotelic_write_module: 95,
    autotelic_propose_say: 84, autotelic_note: 79, autotelic_modules: 42,
    // subscribe（3）
    subscription_records: 165, subscription_cancel: 109, subscription_deduplicate: 105,
    // qq-extra（5）
    qq_who: 64, qq_search: 407, qq_set_reminder: 202, qq_close_reminder: 54, qq_post_thread: 121,
    // memory-extra（6）
    lookup_meme: 109, persona_supplement: 113, persona_view_reference_images: 90,
    ext_memory_search: 117, ext_memory_note: 72, memory_review: 67,
    // background（2）
    bg_list: 89, bg_cancel: 58,
    // self-expression（4）
    qq_menu: 121, qq_sign: 97, qq_name: 133, qq_avatar: 149,
});
/** 按 160 口径估算单个工具定义的 estTokens（`name + description + parameters`） */
export function estimateToolTokens(def) {
    if (!def || typeof def !== 'object')
        return 0;
    const name = String(def.name ?? '');
    if (!name)
        return 0;
    let text = '';
    try {
        text = JSON.stringify({ name, description: def.description ?? '', parameters: def.parameters ?? {} });
    }
    catch {
        text = name;
    }
    const chars = [...text].length;
    let nonAscii = 0;
    for (const ch of text)
        if (ch.codePointAt(0) > 127)
            nonAscii += 1;
    return Math.ceil((chars + nonAscii) / 4);
}
/**
 * 折叠后当前估算节省的 tokens：把所有**还没加载**的 deferred 工具估算相加。
 *
 * `loadedGroups` 传当前已加载组（如 `['group']`）；加载过的组不再算节省。
 * 纯函数：不读全局、不改入参；未知组名忽略。
 */
export function estimateSavedTokens(loadedGroups = [], opts = {}) {
    const manifest = opts?.manifest || TOOL_LOADER_MANIFEST;
    const estimates = opts?.estimates || TOOL_LOADER_TOKEN_ESTIMATES;
    const loaded = new Set((Array.isArray(loadedGroups) ? loadedGroups : [loadedGroups])
        .filter((g) => typeof g === 'string' && g)
        .map((g) => g.trim()));
    let saved = 0;
    for (const g of manifest.groups || []) {
        if (loaded.has(g.id))
            continue;
        for (const n of g.tools || [])
            saved += Number(estimates[n]) || 0;
    }
    return saved;
}
/**
 * 目录摘要：只给组名、短标题、一句摘要与工具短名，**不放任何完整定义 /
 * 参数 schema**（否则折叠省下的 token 又原样塞回 `load_tools` 描述里）。
 */
export function buildCatalogText(manifest = TOOL_LOADER_MANIFEST) {
    const lines = ['可用工具组（需要时调用 load_tools，传 groups 数组加载对应组）：'];
    for (const g of manifest.groups || []) {
        lines.push(`- ${g.id}（${g.title}）：${g.summary}［${(g.tools || []).join('、')}］`);
    }
    return lines.join('\n');
}
/** 校验 `groups` 入参；去重、拒绝非数组 / 空 / 非字符串 / 未知组 / 超上限 */
export function validateLoaderGroups(groups, manifest = TOOL_LOADER_MANIFEST, maxGroups = 3) {
    if (!Array.isArray(groups) || !groups.length) {
        return { ok: false, message: 'groups 必须是非空数组（要加载的工具组名）' };
    }
    const ids = new Set(manifest.groupIds || []);
    const out = [];
    const unknown = [];
    for (const raw of groups) {
        if (typeof raw !== 'string' || !raw.trim()) {
            return { ok: false, message: 'groups 里只能放工具组名字符串' };
        }
        const g = raw.trim();
        if (!ids.has(g)) {
            unknown.push(g);
            continue;
        }
        if (!out.includes(g))
            out.push(g);
    }
    if (unknown.length)
        return { ok: false, message: `未知工具组：${[...new Set(unknown)].join('、')}` };
    const cap = Number.isFinite(Number(maxGroups)) ? Math.max(1, Math.floor(Number(maxGroups))) : 3;
    if (out.length > cap)
        return { ok: false, message: `一次最多加载 ${cap} 个工具组（收到 ${out.length} 个）` };
    return { ok: true, groups: out };
}
/**
 * 构造 `load_tools` 工具定义（纯参数校验 + 调 onLoad）。
 * onLoad 由宿主注入（通常是 `loader.loadGroups`），返回 `{ok, count, message}`。
 */
export function buildLoadToolDef({ manifest = TOOL_LOADER_MANIFEST, maxGroups = 3, onLoad } = {}) {
    const def = {
        name: LOAD_TOOL_NAME,
        description: '按组加载更多工具定义。先用一次 load_tools 指定马上要用的工具组，下一步即可按已加载的工具定义调用；'
            + '不要一次加载用不上的组。\n' + buildCatalogText(manifest),
        parameters: {
            groups: {
                type: 'array',
                required: true,
                items: { type: 'string', enum: [...(manifest.groupIds || [])] },
                description: `要加载的工具组名（数组，去重后最多 ${maxGroups} 组）`,
            },
        },
        async execute(args = {}, toolCtx = null) {
            const v = validateLoaderGroups(args?.groups, manifest, maxGroups);
            if (!v.ok)
                return { ok: false, message: v.message };
            if (typeof onLoad !== 'function')
                return { ok: false, message: '加载器未接线（onLoad 缺失）' };
            try {
                const r = await onLoad(v.groups, toolCtx);
                if (!r || r.ok !== true)
                    return { ok: false, message: String(r?.message || r?.reason || '加载失败') };
                return {
                    ok: true,
                    count: Number(r.count ?? 0),
                    groups: r.groups ?? v.groups,
                    tools: Array.isArray(r.tools) ? r.tools : [],
                    message: r.message || `已加载 ${Number(r.count ?? 0)} 个，下一步按工具定义调用`,
                };
            }
            catch (e) {
                return { ok: false, message: `加载工具组失败：${e?.message || e}` };
            }
        },
    };
    return def;
}
/* ------------------------------------------------------------------ *
 * 展开状态：按 (room, user) 保存；3 轮 / 5 分钟 / 最多 3 组
 * ------------------------------------------------------------------ */
export function createExpansionState(opts = {}) {
    const maxGroups = Number.isFinite(Number(opts.maxGroups)) ? Math.max(1, Math.floor(Number(opts.maxGroups))) : TOOL_LOADER_DEFAULTS.maxGroups;
    const ttlTurns = Number.isFinite(Number(opts.ttlTurns)) ? Math.max(1, Math.floor(Number(opts.ttlTurns))) : TOOL_LOADER_DEFAULTS.ttlTurns;
    const ttlMinutes = Number.isFinite(Number(opts.ttlMinutes)) ? Math.max(1, Math.floor(Number(opts.ttlMinutes))) : TOOL_LOADER_DEFAULTS.ttlMinutes;
    return {
        rooms: new Map(),
        maxGroups,
        ttlTurns,
        ttlMinutes,
    };
}
function roomOf(state, room, create = true) {
    const key = String(room ?? '');
    let r = state.rooms.get(key);
    if (!r && create) {
        r = { turn: 0, users: new Map() };
        state.rooms.set(key, r);
    }
    return r;
}
/**
 * 新回合：推进该会话的回合序号并按当前 `now` 清理超期项。
 * host 在收到新消息（入站）或主动发起轮（出站）时调用；每次调用 = 一轮。
 */
export function bumpTurn(state, room, user, { now = Date.now() } = {}) {
    const r = roomOf(state, room, true);
    r.turn += 1;
    pruneExpired(state, { now });
    void user;
    return r.turn;
}
/** 清理：时间达到 ttlMinutes 或回合差超过 ttlTurns 的条目 */
export function pruneExpired(state, { now = Date.now() } = {}) {
    const ttlMinMs = Math.max(1, Number(state?.ttlMinutes) || TOOL_LOADER_DEFAULTS.ttlMinutes) * 60_000;
    const ttlTurns = Math.max(1, Number(state?.ttlTurns) || TOOL_LOADER_DEFAULTS.ttlTurns);
    let removed = 0;
    if (!state?.rooms)
        return 0;
    for (const room of state.rooms.values()) {
        for (const [user, entry] of room.users) {
            const timedOut = now - Number(entry.at || 0) >= ttlMinMs;
            const turnedOut = room.turn - Number(entry.turn || 0) > ttlTurns;
            if (timedOut || turnedOut) {
                room.users.delete(user);
                removed += 1;
            }
        }
    }
    return removed;
}
/** 标记某 (room,user) 已加载若干组；并集超过 maxGroups 时拒绝 */
export function markLoaded(state, { room, user, groups, now = Date.now() } = {}) {
    const incoming = (Array.isArray(groups) ? groups : [])
        .map((g) => String(g || '').trim())
        .filter(Boolean);
    if (!incoming.length)
        return { ok: false, reason: '没有要标记的组' };
    pruneExpired(state, { now });
    const r = roomOf(state, room, true);
    const uk = String(user ?? '');
    const prev = r.users.get(uk);
    const merged = [...(prev?.groups || [])];
    for (const g of incoming)
        if (!merged.includes(g))
            merged.push(g);
    const cap = Math.max(1, Number(state?.maxGroups) || TOOL_LOADER_DEFAULTS.maxGroups);
    if (merged.length > cap) {
        return { ok: false, reason: `一次最多加载 ${cap} 个工具组（已有 ${(prev?.groups || []).length} 组，本次新增后 ${merged.length} 组）` };
    }
    const entry = { groups: merged, turn: Number(r.turn || 0), at: Number(now) };
    r.users.set(uk, entry);
    return { ok: true, entry };
}
export function isLoaded(state, { room, user, group, now = Date.now() } = {}) {
    pruneExpired(state, { now });
    const r = state?.rooms?.get(String(room ?? ''));
    const entry = r?.users?.get(String(user ?? ''));
    return Boolean(entry && entry.groups.includes(String(group ?? '')));
}
export function loadedGroups(state, { room, user, now = Date.now() } = {}) {
    pruneExpired(state, { now });
    const r = state?.rooms?.get(String(room ?? ''));
    const entry = r?.users?.get(String(user ?? ''));
    return entry ? [...entry.groups] : [];
}
/* ------------------------------------------------------------------ *
 * 权限复核：与 host 的 restrictTurnTools / planByCapabilities 同判据
 * ------------------------------------------------------------------ */
/** 把策略对象转成允许集合；`store` 有值时走能力策略，否则走旧档位/人格路径 */
export function loaderPolicyFor(opts = {}) {
    const { bucket = 'member', chatId = '', personaTools = null, noTools = false, forceDeny = [], extraAllow = [], mode = 'all', cfg = {}, store = null, names = null, } = opts || {};
    const list = Array.isArray(names) ? [...new Set(names.map(String))] : [...TOOL_LOADER_MANIFEST.deferred];
    if (!list.length)
        return { ok: true, allowed: [], allow: new Set(), deny: [] };
    /** noTools 轮只准「说话」：deferred 里没有任何发言/收尾工具（都在 always），一律不许加载 */
    if (noTools) {
        const keep = new Set(NO_TOOLS_KEEP);
        const allowed = list.filter((n) => keep.has(n));
        const allowSet = new Set(allowed);
        return { ok: true, allowed, allow: allowSet, deny: list.filter((n) => !allowSet.has(n)) };
    }
    const deny = new Set();
    if (store && typeof store === 'object') {
        const r = resolvePolicy({
            pool: list,
            bucket: bucket || 'member',
            chatId: chatId || '',
            store,
            personaTools: Array.isArray(personaTools) ? personaTools : null,
            forceDeny: Array.isArray(forceDeny) ? forceDeny : [],
            forceAllow: Array.isArray(extraAllow) ? extraAllow : [],
        });
        if (!r.ok) {
            const all = new Set(list);
            return { ok: false, allowed: [], allow: new Set(), deny: list, reason: r.reason || '策略算不出来' };
        }
        for (const n of r.deny)
            deny.add(n);
    }
    else {
        const fake = { schemas: () => list.map((n) => ({ name: n })) };
        let plan = null;
        if (Array.isArray(personaTools)) {
            const keep = mode === 'chat' ? guestKeepTools(cfg, bucket) : null;
            plan = planPersonaTools(fake, personaTools, keep);
        }
        else if (mode === 'chat') {
            plan = planGuestTools(fake, guestKeepTools(cfg, bucket));
        }
        if (plan) {
            if (plan.ok)
                for (const n of plan.deny)
                    deny.add(n);
            else if (!plan.nothing) {
                return { ok: false, allowed: [], allow: new Set(), deny: list, reason: plan.reason || '策略算不出来' };
            }
        }
        for (const p of Array.isArray(forceDeny) ? forceDeny : []) {
            if (typeof p !== 'string' || !p)
                continue;
            for (const n of list)
                if (matchPattern(n, p))
                    deny.add(n);
        }
    }
    const allowed = list.filter((n) => !deny.has(n));
    const allow = new Set(allowed);
    return { ok: true, allowed, allow, deny: [...deny], ...(extraAllow?.length ? { extraAllow: [...extraAllow] } : {}) };
}
/* ------------------------------------------------------------------ *
 * 加载器实例：暂存定义、按权限复核、注册/收回
 * ------------------------------------------------------------------ */
export function createToolLoader(opts = {}) {
    const manifest = opts.manifest || TOOL_LOADER_MANIFEST;
    const maxGroups = Number.isFinite(Number(opts.maxGroups))
        ? Math.min(8, Math.max(1, Math.floor(Number(opts.maxGroups))))
        : TOOL_LOADER_DEFAULTS.maxGroups;
    const ttlTurns = Number.isFinite(Number(opts.ttlTurns))
        ? Math.min(20, Math.max(1, Math.floor(Number(opts.ttlTurns))))
        : TOOL_LOADER_DEFAULTS.ttlTurns;
    const ttlMinutes = Number.isFinite(Number(opts.ttlMinutes))
        ? Math.min(120, Math.max(1, Math.floor(Number(opts.ttlMinutes))))
        : TOOL_LOADER_DEFAULTS.ttlMinutes;
    const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const state = createExpansionState({ maxGroups, ttlTurns, ttlMinutes });
    const stashed = new Map();
    const registrations = new Map();
    const deferredSet = new Set(manifest.deferred || []);
    let curRoom = '';
    let curUser = '';
    const emit = (ev) => {
        try {
            if (typeof opts.onEvent === 'function')
                opts.onEvent(ev);
        }
        catch { /* 观测失败不影响加载/回收 */ }
    };
    const loader = {
        enabled: opts.enabled === true,
        manifest,
        state,
        maxGroups,
        ttlTurns,
        ttlMinutes,
        now: nowFn,
        deferredNames: () => [...deferredSet],
        isDeferred: (name) => deferredSet.has(String(name || '')),
        isAlways: (name) => isAlwaysTool(name),
        owns: (name) => deferredSet.has(String(name || '')),
        stash(name, tool, registerFn = null) {
            const n = String(name || tool?.name || tool?.function?.name || '');
            if (!n)
                return () => { };
            stashed.set(n, { name: n, tool, register: typeof registerFn === 'function' ? registerFn : null });
            return () => { };
        },
        stashCount: () => stashed.size,
        hasStash: (name) => stashed.has(String(name || '')),
        current() {
            return { room: curRoom, user: curUser };
        },
        bumpTurn(room, user) {
            curRoom = String(room ?? '');
            curUser = String(user ?? '');
            return bumpTurn(state, curRoom, curUser, { now: nowFn() });
        },
        isLoaded(room, user, group) {
            return isLoaded(state, {
                room: room ?? curRoom,
                user: user ?? curUser,
                group,
                now: nowFn(),
            });
        },
        loadedGroups(room, user) {
            return loadedGroups(state, {
                room: room ?? curRoom,
                user: user ?? curUser,
                now: nowFn(),
            });
        },
        async loadGroups({ groups, ctx = null, room = null, user = null, policy = null } = {}) {
            const v = validateLoaderGroups(groups, manifest, maxGroups);
            if (!v.ok)
                return { ok: false, message: v.message };
            const rk = room != null ? String(room) : curRoom;
            const uk = user != null ? String(user) : curUser;
            const now = nowFn();
            const current = loadedGroups(state, { room: rk, user: uk, now });
            // 并集上限预检（含已经加载过的组）
            const nextAll = [...current];
            for (const g of v.groups)
                if (!nextAll.includes(g))
                    nextAll.push(g);
            if (nextAll.length > maxGroups) {
                return {
                    ok: false,
                    message: `一次最多加载 ${maxGroups} 个工具组（已加载 ${current.length} 组，本次请求 ${v.groups.length} 组）`,
                };
            }
            const pol = policy != null ? policy : (typeof opts.getPolicy === 'function' ? opts.getPolicy() : {});
            const policyCache = (() => {
                if (typeof pol === 'function')
                    return null;
                if (Array.isArray(pol?.allowed))
                    return new Set(pol.allowed);
                if (pol?.allow instanceof Set)
                    return pol.allow;
                const r = loaderPolicyFor({ ...(pol || {}), names: manifest.deferred });
                if (!r.ok)
                    return new Set(); // fail-closed：算不出策略就不加载
                return new Set(r.allowed);
            })();
            const isAllowed = (name) => {
                try {
                    // 当前轮限制（包括临时收紧、审核轮、强制委派）只能再收窄，不能被缓存覆盖。
                    if (typeof opts.turnAllows === 'function' && !opts.turnAllows(name))
                        return false;
                    if (typeof opts.resolveAllowed === 'function')
                        return Boolean(opts.resolveAllowed(name, pol));
                    if (typeof pol === 'function')
                        return Boolean(pol(name));
                }
                catch {
                    return false;
                }
                return policyCache ? policyCache.has(name) : false;
            };
            const newGroups = [];
            const alreadyLoaded = [];
            const deniedGroups = [];
            const plan = [];
            for (const gid of v.groups) {
                const g = manifest.groups.find((x) => x.id === gid);
                const allowedNames = (g?.tools || []).filter((n) => isAllowed(n));
                if (!allowedNames.length) {
                    deniedGroups.push(gid);
                    continue;
                }
                if (current.includes(gid) && allowedNames.every((n) => registrations.has(n))) {
                    alreadyLoaded.push(gid);
                    continue;
                }
                newGroups.push(gid);
                plan.push({ group: gid, names: allowedNames });
            }
            if (deniedGroups.length) {
                return {
                    ok: false,
                    message: `当前权限不允许加载工具组：${deniedGroups.join('、')}`,
                    denied: deniedGroups,
                    alreadyLoaded,
                };
            }
            // 暂存定义缺失（宿主没把该名字交给 loader 拦截）——明说，不静默少加载
            for (const p of plan) {
                if (!p.names.length)
                    continue;
                for (const n of p.names) {
                    if (!stashed.has(n)) {
                        return { ok: false, message: `工具定义未暂存：${n}（不可用）`, groups: alreadyLoaded };
                    }
                }
            }
            const registry = ctx || (typeof opts.getRegistry === 'function' ? opts.getRegistry() : null);
            const made = [];
            try {
                for (const p of plan) {
                    for (const n of p.names) {
                        if (registrations.has(n))
                            continue;
                        const item = stashed.get(n);
                        const regFn = registry && typeof registry.register === 'function'
                            ? (tool) => registry.register(tool)
                            : (item?.register ? (tool) => item.register(tool) : null);
                        if (typeof regFn !== 'function') {
                            throw new Error(`没有可用的注册器（${n}）`);
                        }
                        const off = regFn(item.tool);
                        const wrapped = typeof off === 'function' ? off : () => { };
                        made.push({ name: n, off: wrapped });
                        registrations.set(n, wrapped);
                    }
                }
            }
            catch (e) {
                for (const m of made) {
                    try {
                        m.off();
                    }
                    catch { }
                    registrations.delete(m.name);
                }
                return { ok: false, message: `注册工具失败：${e?.message || e}` };
            }
            if (newGroups.length) {
                const m = markLoaded(state, { room: rk, user: uk, groups: newGroups, now });
                if (!m.ok) {
                    for (const m2 of made) {
                        try {
                            m2.off();
                        }
                        catch { }
                        registrations.delete(m2.name);
                    }
                    return { ok: false, message: m.reason || '记录展开状态失败' };
                }
            }
            const tools = made.map((m) => m.name);
            const status = loader.status();
            emit({ type: 'loaded', groups: newGroups, alreadyLoaded, tools, status });
            return {
                ok: true,
                groups: newGroups,
                alreadyLoaded,
                tools,
                count: tools.length,
                message: `已加载 ${tools.length} 个，下一步按工具定义调用`,
            };
        },
        buildLoadToolDef() {
            const def = buildLoadToolDef({ manifest, maxGroups, onLoad: (groups, toolCtx = null) => {
                    // 优先使用宿主提供的受限注册器，避免执行上下文绕开当前 agent 的注册层。
                    const ctx = typeof opts.getRegistry === 'function' ? opts.getRegistry() : (toolCtx?.tools || toolCtx?.ctx?.tools);
                    return loader.loadGroups({ groups, ctx });
                } });
            // 描述里补上当前实际上限（buildLoadToolDef 的默认参数也可能来自外部 manifest）
            def.parameters.groups.description = `要加载的工具组名（数组，去重后最多 ${maxGroups} 组）`;
            return def;
        },
        allLoadedGroups() {
            pruneExpired(state, { now: nowFn() });
            const out = [];
            for (const room of state.rooms.values()) {
                for (const entry of room.users.values()) {
                    for (const g of entry.groups || []) {
                        if (!out.includes(g))
                            out.push(g);
                    }
                }
            }
            return out;
        },
        /** 观测快照（面板 / /status / 日志共用）：常驻数、延迟数、当前已加载组与估算节省 */
        status() {
            const loaded = loader.allLoadedGroups();
            return {
                enabled: opts.enabled === true,
                resident: (manifest.always || []).length,
                deferred: (manifest.deferred || []).length,
                loadedGroups: loaded,
                savedTokens: estimateSavedTokens(loaded, { manifest }),
            };
        },
        dispose() {
            const released = registrations.size;
            for (const off of registrations.values()) {
                try {
                    off();
                }
                catch { }
            }
            registrations.clear();
            state.rooms.clear();
            emit({ type: 'disposed', released, status: loader.status() });
        },
        registrationCount: () => registrations.size,
    };
    return loader;
}
