/**
 * 接话判定内核（028：整体换成 aurabot V2 形态）。
 * ================================================
 *
 * 两阶段：
 *   1. 场景归属 `group-scene.ts`（移植自 aurabot V2，MIT）：5 类场景
 *      direct / continue / candidate / ambiguous / background + 并行对话 + 期望 + 自适应等待；
 *   2. 策略裁决 `decideGroupReply()`（照 V2 `src/chat/policy/rules/group.ts` 的分支与顺序）：
 *      对外静默 → 机器人降权 → direct(mustMaxPerHour，主人豁免) → ambiguous/background →
 *      continuing(engaged，**在静默时段之前**) → quietHours → directFollowup →
 *      burst → continue(engagedEnabled/engagedMax) → joined → proactiveEnabled/chance →
 *      interject 预算/冷却 → 概率抽签 → interject。
 *
 * 判定顺序（同步 `check(evt)`，返回 verdict）：
 *   总开关/私聊开关/静音 → ignoreWords（**我方扩展，V2 无**）→ responseMode(off/modules 旁听)
 *   → triggers(@ / 引用 / 唤醒词 / 戳一戳 20s 去抖) → 场景归属 → decideGroupReply
 *   → 排队中的 interject 计入冷却/小时配额 → hooks.groupDecide（fail-open）→ verdict。
 *
 * 与 V2 的差异只有 `ignoreWords`（QQ 插件指令前缀安全边界）；其余顺序照搬。
 */
import { isOff } from './features.js';
import { createGroupScenes } from './group-scene.js';
/** 默认忽略词：别的插件靠这些前缀干活，别抢（我方保留项，V2 无） */
export const DEFAULT_IGNORE = ['/'];
/**
 * `/active` 加入话题后的有效期：3 分钟。
 * 对齐 aurabot V2 `packages/modules/chat/hub.ts:1160-1185` 的 `ENGAGE_MS = 3 * 60_000`
 * （`joinTopic` 写 `groupEngaged.set(room, now + ENGAGE_MS)`，`leaveTopic` 删掉它并
 * `scenes.forgetRoom(room)`；`events/message.ts:439` 用 `now < groupEngaged` 判 `joined`）。
 */
export const ENGAGE_MS = 3 * 60_000;
/** 按会话覆写只接受这 4 个键（与 config.ts `DECIDE_OVERRIDE_KEYS`、029 面板共用） */
export const OVERRIDE_KEYS = Object.freeze([
    'proactiveEnabled', 'engagedEnabled', 'interjectChance', 'responseMode',
]);
/** 响应模式三档：chat 正常 / modules 仅扩展模块 / off 不回复（消息仍进旁听） */
export const GROUP_RESPONSE_MODES = Object.freeze(['chat', 'modules', 'off']);
/** V2 `DEFAULT_GROUP_POLICY` 的有效 12 键 + 对外静默两键（已删的话题/冷清四键不在此） */
export const DEFAULT_POLICY = Object.freeze({
    proactiveEnabled: true,
    engagedEnabled: null,
    interjectChance: 0.22,
    cooldownSec: 60,
    maxPerHour: 10,
    quietHours: Object.freeze([1, 8]),
    engagedMax: 4,
    burstMax: 8,
    burstWindowSec: 120,
    mustMaxPerHour: 100,
    ignoreAtOthers: false,
    guestQuietFrom: null,
    guestQuietTo: null,
});
const THROTTLED_REASONS = new Set([
    '静默时段', '对外静默窗口', '机器人普通发言降权', '本小时被叫次数已达上限',
    '旁听预算或间隔', '短时间发言已达上限', '群聊续接关闭或已达连续次数上限',
    '本次旁听', '戳一戳太频繁',
]);
const SKIP_REASONS = new Set([
    '对方也收到了另一段对话的请求', '同一人有多个未完成的回应', '主动旁听关闭',
]);
function plainObj(v) {
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
/** 全局 policy + 该 chatId 覆写（群/频道共用白名单；频道键 `guild:<id>` 优先 guild.overrides） */
function overrideFor(cfg, chatId) {
    const id = String(chatId ?? '');
    if (!id)
        return {};
    const decideOv = plainObj(cfg?.roostHost?.decide?.overrides)[id];
    const base = decideOv && typeof decideOv === 'object' && !Array.isArray(decideOv) ? decideOv : {};
    if (id.startsWith('guild:')) {
        const guildOv = plainObj(cfg?.guild?.overrides)[id];
        if (guildOv && typeof guildOv === 'object' && !Array.isArray(guildOv))
            return guildOv;
    }
    return base;
}
/**
 * 解析某个会话真正生效的策略：`{ ...policy, responseMode, overridden }`。
 * 只读新结构 `roostHost.decide.policy` / `overrides`，旧键不再作为读取路径。
 */
export function resolvePolicy(cfg, chatId = '') {
    const decide = plainObj(cfg?.roostHost?.decide);
    const policy = { ...DEFAULT_POLICY, ...plainObj(decide.policy) };
    const ov = overrideFor(cfg, chatId);
    if (typeof ov.proactiveEnabled === 'boolean')
        policy.proactiveEnabled = ov.proactiveEnabled;
    if (typeof ov.engagedEnabled === 'boolean')
        policy.engagedEnabled = ov.engagedEnabled;
    if (ov.interjectChance !== undefined && ov.interjectChance !== null && ov.interjectChance !== '') {
        const n = Number(ov.interjectChance);
        if (Number.isFinite(n))
            policy.interjectChance = Math.min(1, Math.max(0, n));
    }
    const globalMode = GROUP_RESPONSE_MODES.includes(decide.responseMode) ? decide.responseMode : 'chat';
    const responseMode = GROUP_RESPONSE_MODES.includes(ov.responseMode) ? ov.responseMode : globalMode;
    return { ...policy, responseMode, overridden: Object.keys(ov).length > 0 };
}
/** 兼容旧调用名：返回 `{ decide, policy, chance, overridden }`（chance 为百分数，仅供展示） */
export function resolveGroupPolicy(cfg, chatId = '') {
    const merged = resolvePolicy(cfg, chatId);
    const { responseMode, overridden, ...policy } = merged;
    return {
        decide: { ...policy, responseMode },
        policy,
        chance: Math.round((Number(policy.interjectChance) || 0) * 100),
        overridden,
    };
}
/** 某个会话当前响应模式：`chat / modules / off`（缺省 chat） */
export function responseModeOf(cfg, chatId = '') {
    return resolvePolicy(cfg, chatId).responseMode;
}
/** 静默时段：`quietHours = [起, 止)`，整点；两值相等 / 非法 = 关；跨零点也要对 */
export function inQuietHours(quiet, hour = new Date().getHours()) {
    const arr = Array.isArray(quiet) ? quiet : Array.isArray(quiet?.quietHours) ? quiet.quietHours : null;
    if (!arr || arr.length !== 2)
        return false;
    const a = Number(arr[0]);
    const b = Number(arr[1]);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a === b)
        return false;
    const h = Number(hour);
    if (!Number.isFinite(h))
        return false;
    return a < b ? h >= a && h < b : h >= a || h < b;
}
/**
 * 对外静默窗口是否生效：`[from, to)`，`HH:mm`，支持跨夜。
 * 解析不出来 / 起止相同，一律当「没设」（fail-open，宁可多回一句）。
 */
export function guestQuietActive(ts, from, to) {
    const parse = (v) => {
        const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? '').trim());
        if (!m)
            return null;
        const h = Number(m[1]);
        const mi = Number(m[2]);
        if (!Number.isFinite(h) || !Number.isFinite(mi))
            return null;
        if (h > 23 || mi > 59)
            return null;
        return h * 60 + mi;
    };
    const a = parse(from);
    const b = parse(to);
    if (a === null || b === null || a === b)
        return false;
    const d = new Date(Number(ts) || Date.now());
    const cur = d.getHours() * 60 + d.getMinutes();
    return a < b ? cur >= a && cur < b : cur >= a || cur < b;
}
/** 单个主人来源展开为列表；函数来源抛错按空处理（容错空/异常） */
function ownerSourceOf(src) {
    try {
        const value = typeof src === 'function' ? src() : src;
        return Array.isArray(value) ? value : [value];
    }
    catch {
        return [];
    }
}
/** 追加一个主人 id：忽略非字符串/数字、去首尾空白、去空、去重 */
function addOwnerId(out, raw) {
    if (typeof raw !== 'string' && typeof raw !== 'number')
        return;
    const id = String(raw).trim();
    if (id && !out.includes(id))
        out.push(id);
}
/**
 * 汇总主人 openid 集合（047 P2-5）：接受多个来源（数组 / 单值 / 返回它们的函数），
 * 去首尾空白、去空、去重；单个来源抛错不影响其它来源（容错空/异常）。
 * 仅用于主人身份豁免（接话判定 / 对外静默），不改变其它权限口径。
 */
export function collectOwnerIds(...sources) {
    const out = [];
    for (const src of sources) {
        for (const raw of ownerSourceOf(src))
            addOwnerId(out, raw);
    }
    return out;
}
/** 第四参兼容：旧调用传 kind 字符串；需要解析后的主人身份时传 `{ kind, owner, ownerIds, senderId }` */
function ownerExtraOf(opts) {
    const o = opts || {};
    if (o.owner === true || o.isOwner === true)
        return true;
    const who = String(o.senderId ?? '').trim();
    if (!who)
        return false;
    const ids = Array.isArray(o.ownerIds) ? o.ownerIds : [];
    return ids.some((x) => String(x ?? '').trim() === who);
}
function quietOptsOf(kindOrOpts) {
    return kindOrOpts && typeof kindOrOpts === 'object' ? kindOrOpts : { kind: kindOrOpts };
}
/**
 * 这条消息要不要因为「对外静默」被拦下（不起轮次）。
 * 放在宿主拿到 payload（roles.resolve / ownerAliases 提升之后）调用：同步判定拿不到 bucket。
 * 第四参可传 `{ kind, owner, ownerIds, senderId }`（解析好的主人身份，含 ownerAliases / ownerId）；
 * 旧的 4 参字符串 kind 调用保持不变。
 */
export function guestQuietSkip(now, decide, bucket, kindOrOpts = 'group') {
    const opts = quietOptsOf(kindOrOpts);
    if (opts.kind === 'c2c' || opts.kind === 'dm')
        return { skip: false, reason: '' };
    const from = decide?.guestQuietFrom;
    const to = decide?.guestQuietTo;
    if (!guestQuietActive(now, from, to))
        return { skip: false, reason: '' };
    if (bucket === 'owner' || ownerExtraOf(opts))
        return { skip: false, reason: '' };
    return { skip: true, reason: `对外静默（${from}–${to}），只有主人叫得醒她` };
}
/** 这条消息「说了什么」：正文优先，没有正文就取附件里的语音转写（与旁听共用） */
export function saidOf(evt) {
    const said = String(evt?.content ?? '').trim();
    if (said)
        return said;
    const atts = Array.isArray(evt?.attachments) ? evt.attachments : [];
    return atts.map((a) => String(a?.asrText ?? '').trim()).filter(Boolean).join(' ');
}
/** 正文里有没有叫到唤醒词（子串、不区分大小写） */
function wakeHitOf(text, list) {
    const t = String(text ?? '').toLowerCase();
    if (!t)
        return '';
    const words = (Array.isArray(list) ? list : [])
        .map((w) => String(w ?? '').trim())
        .filter(Boolean);
    for (const w of words) {
        if (t.includes(w.toLowerCase()))
            return w;
    }
    return '';
}
/**
 * 解析模型输出里的 `<await-reply user kind>` 期望标记（照 V2 `deliver.ts` 的
 * `requestedFollowup`）。只认结尾（`</message>` 之后或全文末尾），`kind` 为
 * `image` / `message`，`user` 必须是本轮参与者。
 */
export function parseAwaitReply(raw, participants = []) {
    const text = String(raw ?? '');
    const end = text.toLowerCase().lastIndexOf('</message>');
    const trailer = end >= 0 ? text.slice(end + '</message>'.length) : text;
    const tag = trailer.match(/<\s*await-reply\b[^<>]*\/>/i)?.[0];
    if (!tag)
        return undefined;
    const uid = tag.match(/\buser\s*=\s*["']([^"'<>]+)["']/i)?.[1];
    const kind = String(tag.match(/\bkind\s*=\s*["'](image|message)["']/i)?.[1]).toLowerCase();
    if (!uid || !participants.map(String).includes(uid) || (kind !== 'image' && kind !== 'message')) {
        return undefined;
    }
    return { uid: String(uid), kind };
}
/** 成对写的 `<await-reply …>…</await-reply>`（非协议形态，保守整块移除） */
const AWAIT_REPLY_BLOCK_RE = /<\s*await-reply\b[^>]*>[\s\S]*?<\s*\/\s*await-reply\s*>/gi;
/**
 * 单个标记：大小写不敏感、属性顺序/空白任意、允许 `< await-reply … />`；
 * 未闭合（截断或漏写 `/>`）时保守删到下一个 `>` 或全文末尾，绝不把标记外发。
 */
const AWAIT_REPLY_TAG_RE = /<\s*\/?\s*await-reply\b[^>]*?(?:\/?>|$)/gi;
/**
 * 从待外发文本里彻底移除 `<await-reply .../>` 内部控制标记。
 *
 * 只给宿主解析期望状态用，任何对 QQ 的文本发送（主回复 / 主动 / `qq_send` /
 * Markdown / 扩展代发）都必须先过这一步。正文其它内容保持不变，仅整理移除
 * 标记后留下的尾随空格与多余空行；剥离后可能为空串，由调用方按无正文处理。
 */
export function stripAwaitReply(raw) {
    const text = String(raw ?? '');
    if (!/await-reply/i.test(text))
        return text;
    const t = text
        .replace(AWAIT_REPLY_BLOCK_RE, '')
        .replace(AWAIT_REPLY_TAG_RE, '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    return t;
}
/** noteReplied 的 expect 来源：优先原始模型文本 rawText，缺省回退入参正文 */
function rawExpectText(info, fallback) {
    return String(info?.rawText ?? fallback);
}
/** 049：等待更新的目标场景（显式 sceneId 优先；显式传空串时不回退，避免写错到上一批） */
function waitSceneIdOf(info, last) {
    if (info && Object.prototype.hasOwnProperty.call(info, 'sceneId')) {
        return String(info.sceneId ?? '');
    }
    return String(last?.sceneId ?? '');
}
/** 049：等待更新的参与者（显式传入优先，其次上一批投递参与者） */
function waitParticipantsOf(info, last) {
    if (Array.isArray(info?.participants))
        return info.participants.map(String);
    if (Array.isArray(last?.participants))
        return last.participants;
    return [];
}
/** 主动插话的每小时上限与冷却预算（0 值上限 / 冷却视为不限） */
function interjectOverBudget(policy, times, now) {
    if (policy.maxPerHour > 0 && times.length >= policy.maxPerHour)
        return true;
    if (!(policy.cooldownSec > 0))
        return false;
    return times.some((at) => now - at < policy.cooldownSec * 1000);
}
/** 必回每小时上限（主人豁免） / 主动插话的每小时与冷却预算；0 值上限视为不限 */
export function groupBudgetReason(mode, policy, times, now, exempt = false) {
    if (mode === 'must') {
        return !exempt && policy.mustMaxPerHour > 0 && times.length >= policy.mustMaxPerHour
            ? '本小时被叫次数已达上限'
            : '';
    }
    if (mode === 'interject' && interjectOverBudget(policy, times, now))
        return '旁听预算或间隔';
    return '';
}
/** 短时间发言上限（burstWindowSec 内达到 burstMax 次）；burstMax <= 0 视为不限 */
export function groupBurstReached(policy, times, now) {
    if (!(policy.burstMax > 0))
        return false;
    return times.filter((at) => now - at < policy.burstWindowSec * 1000).length >= policy.burstMax;
}
const MENTION_CQ_RE = /\[CQ:at,(?:[^\]]*?)qq=([^,\]]+)/gi;
const MENTION_AT_RE = /<@!?([^>\s]+)>/g;
const MENTION_ALL_IDS = new Set(['all', 'everyone', '全体', '全体成员']);
function mentionIdOf(m) {
    if (m === null || m === undefined)
        return '';
    if (typeof m === 'string' || typeof m === 'number')
        return String(m).trim();
    if (typeof m !== 'object')
        return '';
    return String(m.id ?? m.member_openid ?? m.user_openid ?? m.openid ?? m.userId ?? m.qq ?? '').trim();
}
function isAllMentionOf(m, id) {
    if (MENTION_ALL_IDS.has(String(id).toLowerCase()))
        return true;
    if (!m || typeof m !== 'object')
        return false;
    if (m.scope === 'all')
        return true;
    if (m.type === 'all')
        return true;
    if (m.atAll === true)
        return true;
    return m.isAll === true;
}
function isSelfMentionOf(m, id, selfIds) {
    if (id && selfIds.has(String(id)))
        return true;
    if (!m || typeof m !== 'object')
        return false;
    if (m.is_you === true)
        return true;
    if (m.isSelf === true)
        return true;
    if (m.is_me === true)
        return true;
    return m.self === true;
}
function addSelfId(out, v) {
    const s = String(v ?? '').trim();
    if (s)
        out.add(s);
}
function selfIdsOf(evt) {
    const out = new Set();
    const list = [
        evt?.selfId, evt?.botId, evt?.selfOpenid,
        evt?.self?.id, evt?.self?.openid, evt?.bot?.id,
    ];
    list.forEach((v) => addSelfId(out, v));
    return out;
}
function addMention(state, selfIds, raw, id) {
    const all = isAllMentionOf(raw, id);
    if (!id && !all)
        return;
    if (isSelfMentionOf(raw, id, selfIds)) {
        state.mentioned = true;
        return;
    }
    state.atOthers = true;
    const norm = all ? 'other' : String(id);
    if (state.seen.has(norm))
        return;
    state.seen.add(norm);
    state.atIds.push(norm);
}
function scanMentionList(list, selfIds, state) {
    if (!Array.isArray(list))
        return;
    for (const item of list) {
        const id = mentionIdOf(item);
        if (id || isAllMentionOf(item, id))
            addMention(state, selfIds, item, id);
    }
}
function mentionTextsOf(evt, text) {
    return [
        String(evt?.content ?? ''),
        typeof evt?.raw === 'string' ? evt.raw : '',
        typeof evt?.rawContent === 'string' ? evt.rawContent : '',
        String(text ?? ''),
    ];
}
function scanMentionText(txt, selfIds, state) {
    if (!txt)
        return;
    for (const m of txt.matchAll(MENTION_CQ_RE))
        addMention(state, selfIds, null, String(m[1] ?? '').trim());
    for (const m of txt.matchAll(MENTION_AT_RE))
        addMention(state, selfIds, null, String(m[1] ?? '').trim());
    if (txt.includes('@全体成员') || txt.includes('@所有人'))
        addMention(state, selfIds, null, 'all');
}
function collectMentionEntries(evt, text, selfIds, state) {
    for (const list of [evt?.mentions, evt?.allMentions, evt?.atTargets]) {
        scanMentionList(list, selfIds, state);
    }
    for (const txt of mentionTextsOf(evt, text))
        scanMentionText(txt, selfIds, state);
}
/**
 * 统一解析实际 mentions：结构化列表（`mentions` / `allMentions` / `atTargets`）为准，
 * 再规范化文本里的 CQ / `<@id>`；排除机器人自己，`@全体` 按他人处理。
 * 用同一结果计算 `mentioned` 与 `atOthers`，避免两套口径互相打架。
 */
export function parseMentions(evt, text = '') {
    const selfIds = selfIdsOf(evt);
    const state = {
        mentioned: evt?.mentioned === true,
        atOthers: false,
        atIds: [],
        seen: new Set(),
    };
    collectMentionEntries(evt, text, selfIds, state);
    if (evt?.atOthers === true && !state.atOthers) {
        state.atOthers = true;
        addMention(state, selfIds, null, 'other');
    }
    return { mentioned: state.mentioned, atOthers: state.atOthers, atIds: state.atIds };
}
function normalizeModeOf(v) {
    const m = String(v ?? '').trim();
    return m === 'must' || m === 'engaged' || m === 'interject' ? m : '';
}
/** 按真实触发模式结算限额（must/interject 计次并清零连聊；engaged 累加连聊） */
function recordReplyMode(s, mode, t, oneHourAgo) {
    s.botReplyTimes = [...(s.botReplyTimes || []), t].filter((x) => x >= oneHourAgo);
    if (mode === 'must') {
        s.mustTimes = [...(s.mustTimes || []), t].filter((x) => x >= oneHourAgo);
        s.engagedRun = 0;
        return;
    }
    if (mode === 'interject') {
        s.interjectTimes = [...(s.interjectTimes || []), t].filter((x) => x >= oneHourAgo);
        s.engagedRun = 0;
        return;
    }
    s.engagedRun = mode === 'engaged' ? (s.engagedRun || 0) + 1 : 0;
}
/** 049：同一条消息的各别名字段（msgId / messageId / id / eventId） */
function messageAliasesOf(evt) {
    return [...new Set([evt?.msgId, evt?.messageId, evt?.id, evt?.eventId]
            .map((v) => String(v ?? '').trim()).filter(Boolean))];
}
/** 049：撤回通知的 ID 是否命中 pending（主 mid 或任一别名） */
function pendingMatchesId(p, mid) {
    return String(p.mid ?? '') === mid || (Array.isArray(p.ids) && p.ids.includes(mid));
}
/** 049：从 pending 移除被撤回项并收集对应场景 ID，返回移除条数 */
function dropPendingByMid(s, mid, sceneIds) {
    const before = s.pending.length;
    const kept = [];
    for (const p of s.pending) {
        if (pendingMatchesId(p, mid)) {
            if (p.mid)
                sceneIds.add(String(p.mid));
            continue;
        }
        kept.push(p);
    }
    s.pending = kept;
    return before - kept.length;
}
/** 049：从 info 解析批次 pending 标识；未传标识返回 null（旧调用方走时间口径） */
function pendingIdsOf(info) {
    if (!info || typeof info !== 'object')
        return null;
    if (Array.isArray(info.pendingIds)) {
        return [...new Set(info.pendingIds.map((v) => String(v ?? '').trim()).filter(Boolean))];
    }
    const one = String(info.pendingId ?? '').trim();
    return one ? [one] : null;
}
/** 049：按批次消费 pending（同批多条全部消费，不动期间新到的下一批） */
function consumePending(s, matched) {
    if (!matched.length)
        return;
    const set = new Set(matched);
    s.pending = s.pending.filter((p) => !set.has(p));
}
/** 列表里某字段去重后的非空字符串 */
function uniqueField(list, key) {
    return [...new Set(list.map((p) => String(p?.[key] ?? '')).filter(Boolean))];
}
/** 按批次标识挑出本批 pending 与主条；无匹配返回空 */
function pendingForBatch(s, ids, explicitMode, sceneId) {
    const set = new Set(ids);
    const matched = s.pending.filter((p) => set.has(String(p.pid ?? '')));
    const primary = matched.length ? pickPending(matched, matched, explicitMode, sceneId) : undefined;
    return { matched, primary };
}
/** 旧调用方兼容：按时间口径消费 ≤ now 的 pending */
function pendingForLegacy(s, t, explicitMode, sceneId) {
    const due = s.pending.filter((p) => p.at <= t);
    const primary = pickPending(due, s.pending, explicitMode, sceneId);
    s.pending = s.pending.filter((p) => p.at > t);
    return { matched: due, primary };
}
/** 049：按批次标识只消费本批 pending；未传标识退回时间口径（旧调用兼容） */
function selectPending(s, info, ctx) {
    const { t, explicitMode, sceneId } = ctx;
    const ids = pendingIdsOf(info);
    if (!ids)
        return pendingForLegacy(s, t, explicitMode, sceneId);
    const picked = pendingForBatch(s, ids, explicitMode, sceneId);
    consumePending(s, picked.matched);
    return picked;
}
/** 投递场景：sceneId 优先取 info，其次主条，最后同批第一条带 sceneId 的 */
function deliverySceneIdOf(info, pending, list) {
    const fromInfo = String(info?.sceneId ?? '');
    if (fromInfo)
        return fromInfo;
    if (pending?.sceneId)
        return String(pending.sceneId);
    return String(list.find((p) => p?.sceneId)?.sceneId ?? '');
}
/** 这一批攒着的多条消息合成一次回复：按实际批次消费 pending 并回填场景引擎 */
function deliverReplyBatch(id, list, ctx) {
    const { mode, info, t, primary } = ctx;
    const pending = primary || list[0] || {};
    const uids = uniqueField(list, 'uid');
    const participants = uids.length ? uids : (pending.uid ? [String(pending.uid)] : []);
    /** 入场景的正文用剥离后的文本；expect 必须从原始模型文本（rawText）解析 */
    const rawSource = String(info?.text ?? '');
    const rawText = rawExpectText(info, rawSource);
    return {
        at: t,
        text: stripAwaitReply(rawSource),
        participants,
        sceneId: deliverySceneIdOf(info, pending, list),
        sourceIds: uniqueField(list, 'mid'),
        mode,
        expect: info?.expect ?? parseAwaitReply(rawText, participants),
    };
}
/** 结算时挑 pending：优先本轮 sceneId / 真实 mode，其次最早的未结算项，最后兜底末项 */
function pickPending(due, all, mode, sceneId) {
    const inScene = sceneId ? due.filter((p) => p.sceneId === sceneId) : [];
    if (inScene.length)
        return (mode && inScene.find((p) => p.mode === mode)) || inScene[0];
    if (mode) {
        const hit = due.find((p) => p.mode === mode);
        if (hit)
            return hit;
    }
    return due[0] || all[all.length - 1];
}
/**
 * 策略裁决（照 V2 `decideGroupReply` 的顺序与分支）。
 * 入参 `p`：policy / scene / continuing / now / hour / fromOwner / engagedRun /
 * joined / rand / interjectTimes / botReplyTimes / mustTimes / botSender / addressed。
 * 输出 `{ reply, mode, reason }`。
 */
export function decideGroupReply(p) {
    const pol = p.policy || DEFAULT_POLICY;
    const scene = p.scene;
    const quiet = (reason) => ({ reply: false, mode: 'none', reason });
    const accept = (mode) => ({ reply: true, mode, reason: scene.reason });
    if (!p.fromOwner && guestQuietActive(p.now, pol.guestQuietFrom, pol.guestQuietTo)) {
        return quiet('对外静默窗口');
    }
    const weight = p.botSender && !p.addressed && !p.fromOwner ? 0.1 : 1;
    if (weight < 1 && (p.rand || Math.random)() >= weight)
        return quiet('机器人普通发言降权');
    const called = scene.kind === 'direct';
    if (called) {
        const times = (p.mustTimes || []).filter((t) => p.now - t < 3600_000);
        const reason = groupBudgetReason('must', pol, times, p.now, p.fromOwner);
        if (reason)
            return quiet(reason);
        return accept('must');
    }
    if (scene.kind === 'ambiguous' || scene.kind === 'background')
        return quiet(scene.reason);
    if (p.continuing)
        return accept('engaged');
    if (inQuietHours(pol.quietHours, p.hour))
        return quiet('静默时段');
    if (scene.directFollowup && pol.engagedEnabled !== false && pol.engagedMax > 0) {
        return accept('engaged');
    }
    if (groupBurstReached(pol, p.botReplyTimes || [], p.now))
        return quiet('短时间发言已达上限');
    if (scene.kind === 'continue') {
        if (!(pol.engagedEnabled ?? pol.interjectChance > 0)
            || (scene.engagedRun || 0) >= pol.engagedMax)
            return quiet('群聊续接关闭或已达连续次数上限');
        return accept('engaged');
    }
    if (p.joined && (pol.engagedEnabled ?? true) && p.engagedRun < pol.engagedMax) {
        return accept('engaged');
    }
    if (!pol.proactiveEnabled || pol.interjectChance <= 0)
        return quiet('主动旁听关闭');
    const times = (p.interjectTimes || []).filter((t) => p.now - t < 3600_000);
    const reason = groupBudgetReason('interject', pol, times, p.now);
    if (reason)
        return quiet(reason);
    if (!scene.anchored && (p.rand || Math.random)() >= pol.interjectChance)
        return quiet('本次旁听');
    return accept('interject');
}
/**
 * @param {object} o
 * @param {() => object} o.cfg 现读配置（`roostHost.decide`）
 * @param {() => number} [o.now]
 * @param {() => number} [o.random] 0–1 随机数，注入给单测
 * @param {() => string[]} [o.ownerIds] 主人 openid（主人豁免 mustMaxPerHour / 对外静默）
 * @param {(chatId:string, msgId:string) => boolean} [o.isOwnMessage] 引用判定
 * @param {() => number} [o.moodChatty] mood.chatty（0.4–1.5），无状态返回 1.0
 * @param {(chatId:string) => boolean} [o.isMuted] 时长静音查询
 * @param {(chatId:string) => string|undefined} [o.paceOf] pace 临时档（quiet / chatty）
 * @param {(evt:object) => string[]} [o.wakeWordsOf] 人格级唤醒词（优先于 decide.wakeWords）
 * @param {(decision:object, info:object) => object|void} [o.groupDecide] 扩展钩子（fail-open）
 * @param {(evt:object) => boolean} [o.isBotSender] 机器人自己发的消息（V2 降权 0.1）
 * @param {(msg:string) => void} [o.log]
 */
export function createDecider({ cfg, now = () => Date.now(), random = Math.random, ownerIds = () => [], isOwnMessage = null, moodChatty = () => 1, isMuted = () => false, paceOf = () => undefined, wakeWordsOf = () => [], groupDecide = null, isBotSender = () => false, log = () => { }, } = {}) {
    const state = new Map();
    const scenes = createGroupScenes();
    const recent = [];
    /** 049：每批回复最终落入的场景与参与者，供后续正文段更新等待信息（不计次） */
    const lastDelivered = new Map();
    let pendingSeq = 0;
    function stOf(chatId) {
        let s = state.get(chatId);
        if (!s) {
            s = {
                botReplyTimes: [],
                interjectTimes: [],
                mustTimes: [],
                engagedRun: 0,
                engagedUntil: 0,
                pending: [],
                lastPokeAt: 0,
            };
            state.set(chatId, s);
        }
        return s;
    }
    function pushRecent(chatId, entry) {
        recent.push({ at: now(), chatId, ...entry });
        if (recent.length > 40)
            recent.shift();
    }
    function decisionTypeOf(verdict) {
        if (verdict.go === true)
            return 'reply';
        if (verdict.observe === true)
            return 'observe';
        const r = String(verdict.reason ?? '');
        if (THROTTLED_REASONS.has(r))
            return 'throttled';
        if (SKIP_REASONS.has(r))
            return 'skip';
        return 'blocked';
    }
    /**
     * 判定一条消息。同步（保持 `createDecider().check(evt)` 调用形态），返回 verdict：
     * `{ go, force?, cooling?, delayMs?, reason, observe?, mode, kind, tier, chance, waitMs? }`。
     */
    function check(evt) {
        const t = now();
        const chatId = String(evt?.chat?.chatId ?? '');
        const rawKind = evt?.chat?.kind;
        const isPrivate = rawKind === 'c2c' || rawKind === 'dm';
        const isPoke = evt?.trigger === 'poke' || evt?.kind === 'poke';
        const cfgNow = cfg() ?? {};
        const decideCfg = plainObj(cfgNow.roostHost?.decide);
        const triggers = {
            private: true, mention: true, quote: true, name: true, poke: false,
            ...plainObj(decideCfg.triggers),
        };
        const merged = resolvePolicy(cfgNow, chatId);
        const responseMode = merged.responseMode;
        const basePolicy = { ...merged };
        delete basePolicy.responseMode;
        delete basePolicy.overridden;
        const finish = (verdict, kind, tier, chance, observeOverride) => {
            const v = {
                ...verdict,
                kind,
                tier,
                chance: Number.isFinite(chance) ? chance : 0,
            };
            if (observeOverride !== undefined)
                v.observe = observeOverride;
            pushRecent(chatId, {
                kind,
                tier,
                decision: decisionTypeOf(v),
                reason: String(v.reason ?? ''),
                chance: Number.isFinite(chance) ? chance : 0,
            });
            return v;
        };
        const blocked = (reason, kind, tier, chance) => finish({ go: false, reason, mode: 'none' }, kind, tier, chance);
        /* 1. 总开关 / 私聊开关 / 静音 */
        if (isOff(cfgNow?.enabled))
            return blocked('总开关关着', 'none', 'direct', 0);
        if (!isPoke && isPrivate && triggers.private === false) {
            return blocked('私聊已关闭', 'direct', 'direct', 0);
        }
        if (isMuted(chatId))
            return blocked('静音中', 'none', isPrivate ? 'direct' : 'interject', 0);
        const text = saidOf(evt);
        const s = stOf(chatId);
        /* 2. ignoreWords（我方扩展，V2 无；必须在必回判定之前） */
        if (!isPrivate) {
            const ignore = Array.isArray(decideCfg.ignoreWords) ? decideCfg.ignoreWords : DEFAULT_IGNORE;
            for (const w of ignore) {
                if (w && text.startsWith(String(w))) {
                    return blocked(`以「${w}」开头，像是别的插件的指令`, 'none', 'interject', 0);
                }
            }
        }
        /* 3. 响应模式（off / modules 都只旁听，消息仍进旁听记录） */
        if (!isPrivate) {
            if (responseMode === 'off') {
                return finish({ go: false, observe: true, reason: '这个群设为不接话', mode: 'none' }, 'none', 'interject', 0);
            }
            if (responseMode === 'modules') {
                return finish({ go: false, observe: true, reason: '这个群只交给扩展模块', mode: 'none' }, 'none', 'interject', 0);
            }
        }
        /* 4. 触发：私聊 / 戳一戳 / @ / 引用 / 唤醒词 */
        let poke = false;
        if (isPoke) {
            if (triggers.poke !== true)
                return blocked('戳一戳触发已关闭', 'direct', 'direct', 0);
            if (t - (s.lastPokeAt || 0) < 20_000)
                return blocked('戳一戳太频繁', 'direct', 'direct', 0);
            s.lastPokeAt = t;
            poke = true;
        }
        if (isPrivate) {
            const chance = Math.min(1, Math.max(0, Number(basePolicy.interjectChance) || 0));
            return finish({ go: true, force: true, reason: '私聊', mode: 'must' }, 'direct', 'direct', chance);
        }
        const parsedMentions = parseMentions(evt, text);
        const mentioned = parsedMentions.mentioned;
        const atOthers = parsedMentions.atOthers;
        const replyTo = String(evt?.replyTo ?? '').trim();
        let quotedBot = false;
        if (!isPoke && replyTo && typeof isOwnMessage === 'function') {
            try {
                quotedBot = isOwnMessage(chatId, replyTo) === true;
            }
            catch {
                quotedBot = false;
            }
        }
        const personaWake = typeof wakeWordsOf === 'function' ? wakeWordsOf(evt) : [];
        const wakeList = Array.isArray(personaWake) && personaWake.length ? personaWake : decideCfg.wakeWords;
        const wakeWord = wakeHitOf(text, wakeList);
        const wake = Boolean(wakeWord) && !(basePolicy.ignoreAtOthers && atOthers && !mentioned);
        const called = mentioned || quotedBot || wake;
        const enabledCall = (mentioned && triggers.mention !== false)
            || (quotedBot && triggers.quote !== false)
            || (wake && triggers.name !== false);
        if (!poke && called && !enabledCall) {
            const reason = mentioned && triggers.mention === false
                ? '「被 @」触发已关闭'
                : quotedBot && triggers.quote === false
                    ? '「引用」触发已关闭'
                    : '「唤醒词」触发已关闭';
            return blocked(reason, 'direct', 'direct', 0);
        }
        /* pace 临时档（V2 数值语义） + mood.chatty 乘进 interjectChance */
        const pace = typeof paceOf === 'function' ? paceOf(chatId) : undefined;
        let policy = { ...basePolicy };
        if (pace === 'quiet') {
            policy = { ...policy, interjectChance: 0, proactiveEnabled: false, engagedEnabled: false };
        }
        else if (pace === 'chatty') {
            policy = { ...policy, interjectChance: 0.4, proactiveEnabled: true, engagedEnabled: true };
        }
        let chatty = 1;
        try {
            chatty = Number(moodChatty());
        }
        catch {
            chatty = 1;
        }
        if (!Number.isFinite(chatty) || chatty <= 0)
            chatty = 1;
        chatty = Math.min(1.5, Math.max(0.4, chatty));
        const chance = Math.min(1, Math.max(0, (Number(policy.interjectChance) || 0) * chatty));
        policy = { ...policy, interjectChance: chance };
        /* 5. 场景归属 */
        const atts = Array.isArray(evt?.attachments) ? evt.attachments : [];
        const hasImage = atts.some((a) => a?.type === 'image' || String(a?.contentType ?? '').startsWith('image/'));
        const uid = String(evt?.sender?.openid ?? evt?.sender?.id ?? '');
        const mid = String(evt?.msgId ?? evt?.messageId ?? evt?.id ?? evt?.eventId ?? '');
        /** 049：同一条消息的各别名字段，撤回按任一 ID 都能清到 pending/场景 */
        const midAliases = messageAliasesOf(evt);
        const atIds = parsedMentions.atIds;
        const scope = chatId || 'group';
        const pendingSceneIds = s.pending.map((p) => p.sceneId).filter(Boolean);
        const scene = scenes.observe(scope, {
            mid,
            uid,
            at: t,
            text,
            replyId: replyTo,
            atIds,
            called: Boolean(enabledCall || poke),
            quotedBot,
            hasImage,
            mediaOnly: !text && hasImage,
            pendingSceneIds,
            activeSceneId: undefined,
            retrySceneId: undefined,
        });
        if (scene.duplicate)
            return blocked('重复消息', scene.kind, 'interject', chance);
        const kind = scene.kind;
        const tierOf = () => (kind === 'direct' ? 'direct' : kind === 'continue' ? 'continue' : 'interject');
        const continuing = s.pending.some((p) => p.sceneId && p.sceneId === scene.sceneId);
        /* 6. 策略裁决（V2 顺序） */
        const owners = (Array.isArray(ownerIds()) ? ownerIds() : [ownerIds()]).map(String);
        const fromOwner = owners.includes(uid) || evt?.sender?.bucket === 'owner';
        const interjectTimes = [
            ...(s.interjectTimes || []),
            ...s.pending.filter((p) => p.mode === 'interject').map((p) => p.firstAt),
        ];
        const decision = decideGroupReply({
            policy,
            botSender: Boolean(isBotSender(evt)),
            addressed: Boolean(mentioned || quotedBot),
            scene,
            continuing,
            now: t,
            hour: new Date(t).getHours(),
            fromOwner,
            engagedRun: s.engagedRun || 0,
            joined: t < (s.engagedUntil || 0),
            recentCount: 0,
            rand: random,
            interjectTimes,
            botReplyTimes: s.botReplyTimes || [],
            mustTimes: s.mustTimes || [],
        });
        /* 7. 扩展钩子 hooks.groupDecide（fail-open：异常不改变原判定） */
        if (typeof groupDecide === 'function') {
            try {
                const next = groupDecide(decision, {
                    evt, policy, scene, chatId, now: t, kind, tier: tierOf(), chance,
                });
                if (next && typeof next.then === 'function') {
                    log('groupDecide 钩子返回了 Promise（同步判定链无法等待），按不改变原判定处理');
                }
                else if (next && typeof next === 'object') {
                    Object.assign(decision, next);
                }
            }
            catch (e) {
                log(`groupDecide 钩子出错（保持原判定）：${e?.message ?? e}`);
            }
        }
        /* 8. 输出 verdict */
        if (!decision.reply) {
            return finish({
                go: false,
                reason: String(decision.reason ?? ''),
                mode: 'none',
                observe: kind === 'background',
            }, kind, tierOf(), chance);
        }
        const mode = decision.mode === 'must' || decision.mode === 'engaged' ? decision.mode : 'interject';
        const tier = mode === 'must' ? 'direct' : mode === 'engaged' ? 'continue' : 'interject';
        const pid = `p${++pendingSeq}`;
        s.pending.push({
            pid,
            sceneId: scene.sceneId || '',
            mode,
            firstAt: t,
            at: t,
            uid,
            mid,
            ids: midAliases,
            text,
        });
        if (s.pending.length > 20)
            s.pending.shift();
        return finish({
            go: true,
            force: mode === 'must',
            reason: String(decision.reason ?? ''),
            mode,
            delayMs: 0,
            waitMs: Number(scene.waitMs) || 0,
            sceneId: scene.sceneId || '',
            /** 049：本条 pending 的稳定标识，宿主随事件带入批次按批结算 */
            pendingId: pid,
        }, kind, tier, chance);
    }
    /** 049：后续正文段只更新等待期望（不重复计次、不动 pending） */
    function updateWait(id, info, t) {
        const last = lastDelivered.get(id) || {};
        const sceneId = waitSceneIdOf(info, last);
        if (!sceneId)
            return '';
        const participants = waitParticipantsOf(info, last);
        const rawSource = String(info?.text ?? '');
        const expect = info?.expect ?? parseAwaitReply(rawExpectText(info, rawSource), participants);
        const ok = scenes.setExpect(id || 'group', { sceneId, participants, expect, at: t });
        return ok ? sceneId : '';
    }
    /** 049：投递本批并记下场景落点/参与者，供后续正文段更新等待 */
    function deliverReply(id, ctx) {
        const { matched, primary, mode, info, t } = ctx;
        const list = matched.length ? matched : [primary];
        const delivered = scenes.deliver(id || 'group', deliverReplyBatch(id, list, { mode, info, t, primary })) || '';
        const uids = uniqueField(list, 'uid');
        lastDelivered.set(id, {
            sceneId: delivered,
            participants: uids.length ? uids : (primary.uid ? [String(primary.uid)] : []),
        });
        return delivered;
    }
    return {
        check,
        /** 无入站消息的受控群回合：只准走旁听分支，不伪造 @、场景、主人或续接豁免。
         * 生成前后传回同一次随机数，复核期间不再抽签。真人批次始终先行。 */
        checkInitiative(chatId, roll = random()) {
            const root = cfg();
            const policy = resolvePolicy(root, chatId);
            const s = stOf(chatId);
            const t = now();
            const block = reason => ({ go: false, reason, roll });
            if (isOff(root.enabled) || policy.responseMode !== 'chat')
                return block('disabled');
            if (s.pending.length)
                return block('busy');
            if (isMuted(chatId) || paceOf(chatId) === 'quiet')
                return block('muted');
            let mood = Number(moodChatty());
            if (!Number.isFinite(mood) || mood <= 0)
                mood = 1;
            policy.interjectChance = Math.min(1, policy.interjectChance * Math.max(0.4, Math.min(1.5, mood)));
            const decision = decideGroupReply({
                policy, scene: { kind: 'interject', reason: '受控群回合' },
                now: t, hour: new Date(t).getHours(), rand: () => roll,
                interjectTimes: s.interjectTimes, botReplyTimes: s.botReplyTimes,
            });
            return { go: decision.reply, reason: decision.reason, roll };
        },
        /** 独立记群预算，绝不消费回合生成期间到达的用户 pending。 */
        noteInitiative(chatId) {
            const t = now();
            recordReplyMode(stOf(chatId), 'interject', t, t - 3_600_000);
        },
        /**
         * V2 `joinTopic(room)`：加入话题，3 分钟内 `joined = true`（普通群消息按 engaged 接话）。
         * 仅群聊生效：`kind` 显式传入且不是 `group` 时为空操作（默认按群聊调用）。
         * `/active` 成功后由宿主调用。
         */
        joinTopic(chatId, kind = 'group') {
            const id = String(chatId ?? '');
            if (!id)
                return;
            if (kind && kind !== 'group')
                return;
            stOf(id).engagedUntil = now() + ENGAGE_MS;
        },
        /**
         * V2 `leaveTopic(room)`：退出话题（清 `engagedUntil`、`scenes.forgetRoom(id)`，
         * 并清掉该会话的最近判定记录，场景状态不残留）。非群聊为空操作。
         * `/silent` 成功后由宿主调用。
         */
        leaveTopic(chatId, kind = 'group') {
            const id = String(chatId ?? '');
            if (!id)
                return;
            if (kind && kind !== 'group')
                return;
            const s = stOf(id);
            s.engagedUntil = 0;
            /** 049：退出话题清零连续接话计数，/active 重新加入后不受旧 engagedRun 限制 */
            s.engagedRun = 0;
            lastDelivered.delete(id);
            scenes.forgetRoom(id);
            for (let i = recent.length - 1; i >= 0; i -= 1) {
                if (recent[i].chatId === id)
                    recent.splice(i, 1);
            }
        },
        /**
         * 049：撤回按消息 ID 清理判定器状态：删 pending 中 mid 匹配项，
         * 并清场景引擎里该消息的 row / expectation / pending trial，返回移除条数。
         */
        forgetMessage(chatId, mid) {
            const id = String(chatId ?? '');
            const m = String(mid ?? '').trim();
            if (!id || !m)
                return 0;
            const s = state.get(id);
            const sceneIds = new Set([m]);
            const removed = s && Array.isArray(s.pending) ? dropPendingByMid(s, m, sceneIds) : 0;
            for (const one of sceneIds) {
                try {
                    scenes.forgetMessage(id || 'group', one);
                }
                catch { }
            }
            return removed;
        },
        /** 最近判定（决策链可视化）：新的在前，只在内存里，不落盘 */
        recent(limit = 20) {
            const n = Number(limit);
            const take = Number.isFinite(n) ? Math.min(Math.max(n, 1), 40) : 20;
            return recent.slice(-take).reverse();
        },
        /**
         * 真的发出去了才记（`onSent` 回调）——没发出去就记，冷却/配额会白白吃掉下一句。
         * 同时回填场景引擎（deliver）与 `<await-reply>` 期望标记。
         * `info.mode` 是本轮真实触发模式（合批取触发条），优先于 stale pending 的 mode；
         * 未传时保留旧的「从 pending 推断」口径（老调用方 / 单测兼容）。
         */
        noteReplied(chatId, info = {}) {
            const id = String(chatId ?? '');
            const s = stOf(id);
            const t = now();
            /** 049：count:false 只更新等待期望（后续正文段），不重复计次、不消费 pending */
            if (info?.count === false)
                return updateWait(id, info, t);
            const explicitMode = normalizeModeOf(info?.mode);
            const sceneId = String(info?.sceneId ?? '');
            const picked = selectPending(s, info, { t, explicitMode, sceneId });
            const mode = explicitMode || String(picked.primary?.mode ?? '');
            recordReplyMode(s, mode, t, t - 3_600_000);
            if (!picked.primary)
                return '';
            return deliverReply(id, { matched: picked.matched, primary: picked.primary, mode, info, t });
        },
        /** 049：独立等待更新入口（等价 noteReplied({ count:false })） */
        noteWaitUpdate(chatId, info = {}) {
            return updateWait(String(chatId ?? ''), info, now());
        },
        /**
         * 本轮跳过 / 未实际发送：释放这一批未发送的 pending，**不消费成已回**
         * （不动 mustTimes / interjectTimes / botReplyTimes / engagedRun），
         * 避免下一轮被当成连聊、也避免未发出的 pending interject 占着小时配额。
         */
        noteSkipped(chatId, info = {}) {
            const id = String(chatId ?? '');
            const s = stOf(id);
            const t = now();
            const sceneId = String(info?.sceneId ?? '');
            const ids = pendingIdsOf(info);
            const before = s.pending.length;
            if (ids) {
                /** 049：按批次标识只释放本批 pending */
                const set = new Set(ids);
                s.pending = s.pending.filter((p) => !set.has(String(p.pid ?? '')));
            }
            else {
                s.pending = s.pending.filter((p) => p.at > t || (sceneId && p.sceneId !== sceneId));
            }
            return before - s.pending.length;
        },
        /** 面板/测试用：当前状态快照 */
        snapshot() {
            const out = {};
            for (const [id, s] of state)
                out[id] = { ...s };
            return out;
        },
        /** 场景引擎透出（测试/扩展用） */
        scenes,
    };
}
