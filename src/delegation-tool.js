/**
 * 170 · 统一异步任务与子智能体委派 B2：delegation-tool（模型工具 `roost_task`）。
 *
 * 职责（159 子方案 §5）：
 *   · 注册唯一工具 `roost_task`（8 action：start/status/steer/cancel/resume/retry/accept/rework）；
 *   · actor 解析：必须来自本轮经核验的文字消息（或 review token），不信任参数/自报档位；
 *   · 权限/开关/降级/容量/去重 gate（执行层复验，不只靠工具被 deny）；
 *   · round guard 包装：每轮最多 1 次 start，status 同轮去重最多 3 次，撞关固定提示，
 *     blocked>=2 触发 onRoundStop；异常统一 INTERNAL 不泄露堆栈；
 *   · 强制委派主会话工具白名单（planForcedMainDeny / keepReadOnly）与系统提示短句。
 */
import { loadDefineTool, shapeTool } from './tools.js';
import { TASK_TOOL_NAME, TASK_TOOL_DESCRIPTION, TASK_ACTIONS, createRoundGuard, roundBefore, roundAfter, roundStep, } from './delegation-model.js';
import { resolveTaskScope } from './delegation-runtime.js';
import { normalizeChatSubagent, fail, SUBAGENT_DISABLED, SUBAGENT_UNAVAILABLE, FORBIDDEN, HOST_UNAVAILABLE, INVALID_ACTION, REVIEW_ONLY, ROUND_CLOSED, INTERNAL, RAW_SUBAGENT_DENY, } from './subagent-bridge.js';
export { TASK_TOOL_NAME, TASK_TOOL_DESCRIPTION, resolveTaskScope, };
/** 强制委派时主会话保留的 QQ/记忆/图库/只读框架/任务工具白名单 */
export const MAIN_ALLOW_RE = /^(?:qq_|memory_|persona_|chat_look$|sticker_|gallery_|lookup_meme$|subscription_|ext_memory_|roost_)/;
/** keepReadOnly=true 时额外放回的只读探索工具（仍受拒绝其它工具约束） */
export const READ_ONLY_KEEP = Object.freeze([
    'read', 'glob', 'grep', 'list_files', 'list_directory', 'search_files',
]);
/** 即使名字碰巧命中正则也永不给主会话的本机执行类工具 */
export const ALWAYS_DENY_MAIN = Object.freeze([
    'autotelic_run_python', 'autotelic_write_module',
    ...RAW_SUBAGENT_DENY,
]);
/**
 * 强制委派（显式 forceDelegate:true）主轮短提示：仅 forced 轮注入，默认非强制轮不注入。
 * 强制模式语义：主会话本机/联网工具已被收走，耗时多步任务只能派给后台子会话。
 */
export const TASK_TURN_HINT = '【后台任务·强制委派】主会话已无本机/联网/MCP 工具：脚本、文件读写、长命令、多步任务一律用 roost_task start 派给后台子会话，不要自己尝试调用本机/联网/MCP 工具；'
    + '先用一句普通回复告诉用户已安排，goal 只传必要目标、材料与验收标准；接单成功或失败都结束本轮，不轮询、不重派、不换工具试探；'
    + '闲聊和能直接回答的问题不要派活。宿主不支持时会自动退回直接处理。';
/**
 * 强制委派 + 保留只读探索工具（keepReadOnly=true）时的主轮短提示（047 P3-2）：
 * 不得再宣称「已无本机工具」，只说明保留只读、写入/命令/联网/MCP/多步仍须派活。
 */
export const TASK_TURN_HINT_KEEP_READ_ONLY = '【后台任务·强制委派】主会话只保留只读探索工具（读文件/列目录/搜索等）：写入、命令、联网、MCP 与多步任务仍须用 roost_task start 派给后台子会话，不要自己尝试写文件、跑命令或调用联网/MCP 工具；'
    + '先用一句普通回复告诉用户已安排，goal 只传必要目标、材料与验收标准；接单成功或失败都结束本轮，不轮询、不重派、不换工具试探；'
    + '闲聊和能直接回答的问题不要派活。宿主不支持时会自动退回直接处理。';
/** 按本轮实际权限选择强制委派提示（仅 forced 轮注入；默认非强制轮不注入） */
export function taskTurnHintOf(turn = {}) {
    return turn?.keepReadOnly === true ? TASK_TURN_HINT_KEEP_READ_ONLY : TASK_TURN_HINT;
}
export const TASK_TOOL_OUTPUT = {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) => [{
            type: 'text',
            text: value && value.ok
                ? String(value.message ?? '')
                : `[任务失败 ${String(value?.code ?? 'ERROR')}] ${String(value?.message ?? '')}`,
        }],
};
/** 档位 → 数值等级（0 主人 … 5 成员），用于任务台账/通知资格快照 */
export function rankOfBucket(bucket) {
    switch (String(bucket ?? '')) {
        case 'owner': return 0;
        case 'admin': return 1;
        case 'manager': return 2;
        case 'helper': return 3;
        default: return 5;
    }
}
/**
 * 主会话工具是否允许保留（强制委派生效时）。
 * fail-closed：白名单外一律收走；本机执行/MCP/raw subagent 永不在白名单。
 */
export function isMainAllowedTool(name, { keepReadOnly = false } = {}) {
    const n = String(name ?? '');
    if (!n)
        return false;
    if (n === TASK_TOOL_NAME)
        return true;
    if (ALWAYS_DENY_MAIN.includes(n))
        return false;
    if (READ_ONLY_KEEP.includes(n))
        return keepReadOnly === true;
    return MAIN_ALLOW_RE.test(n);
}
/** 主会话强制委派要收走的工具清单（只返回 pool 里真有的名字） */
export function planForcedMainDeny(pool, { keepReadOnly = false } = {}) {
    const list = Array.isArray(pool) ? pool : [];
    const out = [];
    const seen = new Set();
    for (const raw of list) {
        const n = String(raw ?? '');
        if (!n || seen.has(n))
            continue;
        seen.add(n);
        if (!isMainAllowedTool(n, { keepReadOnly }))
            out.push(n);
    }
    return out;
}
/** 权限门：owner 私聊（或放开的群主人）/ allowAdmin 的管理员；来源必须是本轮真实文字消息 */
export function canDelegateActor(actor, cfg = {}) {
    if (!actor || typeof actor !== 'object')
        return false;
    if (actor.fromVerifiedTextMessage !== true)
        return false;
    const user = String(actor.user ?? '').trim();
    if (!user)
        return false;
    const sub = normalizeChatSubagent(cfg?.chat?.subagent);
    const bucket = String(actor.bucket ?? '');
    const allowedBucket = bucket === 'owner'
        || (sub.allowAdmin === true && bucket === 'admin');
    if (!allowedBucket)
        return false;
    const kind = String(actor.kind ?? '');
    return kind === 'c2c' || (kind === 'group' && sub.allowInGroup === true);
}
/**
 * 强制委派是否生效：
 * `enabled && forceDelegate && canDelegateActor && supported`，
 * 系统轮/review 轮/降级/不支持时不生效（恢复/保留本机工具）。
 */
export function isForcedDelegationActive(input = {}) {
    const { cfg, actor, supported, kind, review } = input || {};
    const sub = normalizeChatSubagent(cfg?.chat?.subagent);
    if (sub.enabled !== true || sub.forceDelegate !== true)
        return false;
    if (supported !== true)
        return false;
    if (review === true)
        return false;
    if (String(kind ?? actor?.kind ?? '') === 'system')
        return false;
    return canDelegateActor(actor, cfg);
}
/**
 * 解析本轮 actor：优先 review token（验收轮专用），否则必须是本轮可核验的文字消息。
 * @returns {object|null} {sid, room, sessionKey, kind, chatKind, user, bucket, rank, fromVerifiedTextMessage, agent, review}
 */
export function resolveTaskActor({ agent, speaker, reviewTokens, chatOf = null, fallbackChat = null } = {}) {
    const sid = String(agent?.session?.id ?? '');
    if (!sid)
        return null;
    const rv = reviewTokens && typeof reviewTokens.get === 'function' ? reviewTokens.get(sid) : null;
    if (rv && typeof rv === 'object') {
        return {
            sid,
            room: String(rv.room ?? ''),
            sessionKey: String(rv.sessionKey ?? rv.room ?? ''),
            kind: String(rv.kind ?? rv.chatKind ?? 'c2c'),
            chatKind: String(rv.chatKind ?? rv.kind ?? 'c2c'),
            user: String(rv.user ?? ''),
            bucket: String(rv.bucket ?? 'owner'),
            rank: Number.isFinite(Number(rv.rank)) ? Number(rv.rank) : rankOfBucket(rv.bucket),
            login: String(rv.login ?? ''),
            fromVerifiedTextMessage: true,
            agent,
            review: { taskId: String(rv.taskId ?? '') },
        };
    }
    const sp = speaker && typeof speaker.get === 'function' ? speaker.get(sid) : null;
    if (!sp || typeof sp !== 'object')
        return null;
    const payload = sp.payload || {};
    const user = String(payload?.sender?.id ?? '').trim();
    const text = String(payload?.text ?? '');
    if (!user || !text.trim())
        return null;
    let chat = sp.chat && typeof sp.chat === 'object' ? sp.chat : null;
    if (!chat && typeof chatOf === 'function') {
        try {
            chat = chatOf(payload);
        }
        catch {
            chat = null;
        }
    }
    if (!chat || typeof chat !== 'object')
        chat = fallbackChat || {};
    const room = String(sp.chatId || chat?.chatId || payload?.chat?.chatId || '').trim();
    if (!room)
        return null;
    const kind = String(sp.chatKind || chat?.kind || payload?.chat?.kind || '').trim();
    const bucket = String(sp.bucket ?? '').trim();
    if (!bucket || !kind)
        return null;
    return {
        sid,
        room,
        sessionKey: String(sp.sessionKey || chat?.sessionKey || payload?.chat?.sessionKey || room),
        kind,
        chatKind: kind,
        user,
        bucket,
        rank: rankOfBucket(bucket),
        login: String(sp.login ?? ''),
        fromVerifiedTextMessage: true,
        agent,
        review: null,
    };
}
function scopeOfActor(actor) {
    return {
        room: actor.room,
        sid: actor.sid,
        user: actor.user,
        login: actor.login || undefined,
    };
}
function pickText(a, ...keys) {
    for (const k of keys) {
        if (a && a[k] !== undefined && a[k] !== null)
            return String(a[k]);
    }
    return '';
}
/** 构造 roost_task 工具定义（纯构造，不注册；execute 内全部门禁复验） */
export function createTaskTool({ runtime, runtimeOf, cfgOf = () => ({}), actorOf = () => null, guardOf = () => null, onRoundStop = null, now = () => Date.now(), log = null, } = {}) {
    const getRuntime = () => (typeof runtimeOf === 'function' ? runtimeOf() : runtime);
    const warn = (m) => { try {
        log?.warn?.(m);
    }
    catch { } };
    async function dispatch(rt, actor, action, a, cfg) {
        const scope = scopeOfActor(actor);
        const id = String(a?.id ?? '').trim();
        if (action === 'start') {
            const goal = pickText(a, 'goal', 'task', 'requirement', 'extra');
            const taskScope = resolveTaskScope({ cfg, bucket: actor.bucket, kind: actor.kind });
            return rt.start({
                goal,
                room: actor.room,
                sid: actor.sid,
                user: actor.user,
                rank: actor.rank,
                bucket: actor.bucket,
                login: actor.login || '',
                platform: 'qq',
                chatKind: actor.chatKind || actor.kind,
                sessionKey: actor.sessionKey || actor.room,
                scope: taskScope.scope,
                agentPreset: taskScope.agentPreset,
                filename: String(a?.filename ?? ''),
                background: a?.background,
                longTask: a?.longTask,
                parent: actor.agent,
            });
        }
        if (action === 'status')
            return rt.status({ id, scope });
        if (action === 'steer') {
            return rt.steer({ id, goal: pickText(a, 'goal', 'requirement', 'extra'), scope });
        }
        if (action === 'cancel') {
            return rt.cancel({ id, reason: String(a?.reason ?? a?.goal ?? ''), scope });
        }
        if (action === 'resume') {
            return rt.resume({ id, extra: pickText(a, 'extra', 'goal', 'requirement'), scope, parent: actor.agent });
        }
        if (action === 'retry') {
            return rt.retry({ id, extra: pickText(a, 'extra', 'goal', 'requirement'), scope, parent: actor.agent });
        }
        if (action === 'accept')
            return rt.accept({ id, scope });
        if (action === 'rework') {
            return rt.rework({ id, goal: pickText(a, 'goal', 'requirement', 'extra'), scope, parent: actor.agent });
        }
        return fail(INVALID_ACTION, `未知操作：${action || '(空)'}`);
    }
    return {
        name: TASK_TOOL_NAME,
        description: TASK_TOOL_DESCRIPTION,
        parameters: {
            action: {
                type: 'string',
                required: true,
                enum: [...TASK_ACTIONS],
                description: 'start 派活 / status 查进度 / steer 补要求 / cancel 取消 / resume 继续 / retry 重做 / accept 验收 / rework 返工',
            },
            id: { type: 'string', description: '12 位任务编号（除 start/status 外必填）' },
            goal: { type: 'string', description: '任务要求/材料/验收标准；start/steer/rework 必填，resume/retry 可选作补充' },
            requirement: { type: 'string', description: 'goal 的别名（返工/补充要求）' },
            extra: { type: 'string', description: 'resume/retry 的补充说明（goal 的别名）' },
            filename: { type: 'string', description: '结果文件名（可选；纯文件名 ≤64 字，扩展名 txt/md/csv）。子任务成功时把最终文本落盘到 delegation/files/<taskId>/，只落盘不自动发送；可用 qq_send_file 或手动发送' },
            background: { type: 'string', description: '保留字段（后台执行提示，B2 忽略）' },
            longTask: { type: 'string', description: '保留字段（长任务提示，B2 忽略）' },
        },
        output: TASK_TOOL_OUTPUT,
        async execute(args = {}) {
            const started = Number(now()) || Date.now();
            try {
                const a = args && typeof args === 'object' ? args : {};
                const action = String(a.action ?? '').trim();
                if (!TASK_ACTIONS.includes(action)) {
                    return fail(INVALID_ACTION, `未知操作：${action || '(空)'}`);
                }
                const cfg = cfgOf() || {};
                if (cfg?.chat?.subagent?.enabled !== true) {
                    return fail(SUBAGENT_DISABLED, '后台任务未开启');
                }
                const rt = getRuntime();
                if (!rt)
                    return fail(SUBAGENT_DISABLED, '后台任务未开启');
                const actor = actorOf();
                if (!actor || typeof actor !== 'object') {
                    return fail(HOST_UNAVAILABLE, '本轮没有可核验的发起人');
                }
                const guard = guardOf();
                let gated = Boolean(guard);
                if (guard) {
                    const g = roundBefore(guard, action, String(a.id ?? ''));
                    if (!g.ok) {
                        if (guard.stopped && typeof onRoundStop === 'function') {
                            try {
                                onRoundStop(guard);
                            }
                            catch { }
                        }
                        return { ...fail(g.code || ROUND_CLOSED, g.message || ROUND_CLOSED_MESSAGE_TEXT()), id: String(a.id ?? '') };
                    }
                }
                let result;
                try {
                    if (actor.review && typeof actor.review === 'object') {
                        const reviewId = String(actor.review.taskId ?? '');
                        if ((action !== 'accept' && action !== 'rework') || String(a.id ?? '').trim() !== reviewId) {
                            result = fail(REVIEW_ONLY, '验收轮只能验收或返工当前任务');
                        }
                        else {
                            result = await dispatch(rt, actor, action, a, cfg);
                        }
                    }
                    else if (!canDelegateActor(actor, cfg)) {
                        result = fail(FORBIDDEN, '后台任务仅主人私聊可用（群聊需开启 allowInGroup）');
                    }
                    else {
                        let info;
                        try {
                            info = typeof rt.checkSupport === 'function' ? rt.checkSupport() : rt.supportInfo?.();
                        }
                        catch {
                            info = rt.supportInfo?.();
                        }
                        if (info && info.supported === false) {
                            result = fail(SUBAGENT_UNAVAILABLE, '当前宿主子任务服务不可用，已改由当前会话直接处理');
                        }
                        else {
                            result = await dispatch(rt, actor, action, a, cfg);
                        }
                    }
                }
                catch (e) {
                    warn(`任务工具执行异常（${String(e?.code || 'error')}）`);
                    result = fail(INTERNAL, '本次操作失败');
                }
                finally {
                    if (guard && gated) {
                        roundAfter(guard, action, result);
                        if (guard.stopped && typeof onRoundStop === 'function') {
                            try {
                                onRoundStop(guard);
                            }
                            catch { }
                        }
                    }
                }
                if (!result || typeof result !== 'object')
                    result = fail(INTERNAL, '本次操作失败');
                if (typeof result.ok !== 'boolean')
                    result = fail(INTERNAL, '本次操作失败');
                const ms = Math.max(0, (Number(now()) || Date.now()) - started);
                if (result.ok === false && result.ms === undefined)
                    result.ms = ms;
                return result;
            }
            catch (e) {
                warn(`任务工具外层异常（${String(e?.code || 'error')}）`);
                return fail(INTERNAL, '本次操作失败');
            }
        },
    };
}
/** round guard 固定关闭提示（避免循环 import model 常量时只用一次） */
function ROUND_CLOSED_MESSAGE_TEXT() {
    return '本轮到此结束。直接回复处理结果，不再派遣、查询状态或调用其他工具。';
}
/** 注册 `roost_task` 到 agent 工具表；仅 host 在 enabled 时调用 */
export async function registerTaskTool({ agent, runtime, runtimeOf, cfgOf, actorOf, guardOf, onRoundStop, log = () => { }, } = {}) {
    const registry = agent?.ctx?.tools;
    if (!registry?.register) {
        return { ok: false, names: [], reason: '这个 agent 的 tools 服务没有 register（版本差异）' };
    }
    const defineTool = await loadDefineTool();
    const def = createTaskTool({ runtime, runtimeOf, cfgOf, actorOf, guardOf, onRoundStop, log });
    try {
        const off = registry.register(shapeTool(def, defineTool));
        return {
            ok: true,
            names: [def.name],
            mode: defineTool ? 'defineTool' : 'plain',
            off: () => { try {
                off?.();
            }
            catch { } },
        };
    }
    catch (e) {
        log?.(`任务工具 ${def.name} 没装上：${e?.message ?? e}`);
        return { ok: false, names: [], reason: `${def.name} 注册失败：${e?.message ?? e}` };
    }
}
export { createRoundGuard, roundStep };
