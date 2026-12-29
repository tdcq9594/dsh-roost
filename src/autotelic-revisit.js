import { createHash } from 'node:crypto';
import { inWindow } from './awake.js';
import { appendLedger, readLedger, verifyChain, localDayOf } from './autotelic-ledger.js';
import { parseConstraintRules, check } from './autotelic-constraint.js';
import { scopeKey, legacyKeysFor, unscopeKey } from './persona-scope.js';
const source = 'autotelic_revisit';
const HOUR = 3600_000;
const OBSERVATION_AGE = 7 * 24 * HOUR;
const actionKinds = new Set(['step', 'ticket']);
const passed = new Set(['sent', 'skipped', 'review', 'dry']);
function revisitKey(chatId, seed) {
    return createHash('sha256').update(JSON.stringify([chatId, seed])).digest('hex');
}
function groupId(id) {
    if (typeof id !== 'string' || !id.trim())
        return false;
    return !/^(private|guild):/.test(id);
}
function scheduleOpen(plan, cfg, t) {
    if (!Number.isSafeInteger(plan.pauseUntil))
        return false;
    if (plan.pauseUntil < 0 || plan.pauseUntil > t)
        return false;
    return inWindow(new Date(t).getHours(), cfg.awakeFrom, cfg.awakeTo);
}
function activeSchedule(ctx, plan) {
    const cfg = ctx.cfg();
    if (![cfg.enabled, cfg.allowAct, cfg.heartbeatMin].every(Boolean))
        return false;
    return scheduleOpen(plan, cfg, ctx.now());
}
function permitted(ctx) {
    const plan = ctx.revisit.settings();
    if (plan?.enabled !== true || !Array.isArray(plan.groups))
        return [];
    if (!activeSchedule(ctx, plan))
        return [];
    return plan.groups.slice(0, 20).filter(groupId);
}
function feedbackAllows(feedback, seed) {
    if (!feedback)
        return true;
    if (feedback.isSilent?.())
        return false;
    if (!feedback.weightOf)
        return true;
    return [seed, '好奇'].every(tag => feedback.weightOf(tag) > 0);
}
function seedActive(ctx, seed) {
    if (!ctx.cfg().seeds.includes(seed))
        return false;
    if (ctx.state.project?.text !== seed)
        return false;
    return feedbackAllows(ctx.feedback, seed);
}
function readHistory(file) {
    const { rows, badLines } = readLedger(file, { limit: 0 });
    if (badLines || !verifyChain(rows).ok)
        throw Error('invalid ledger');
    return rows;
}
/** 小时额度计 step 和 ticket，日额度只计 step。 */
function actionUsage(rows, t) {
    const today = localDayOf(t);
    const actions = rows.filter(r => actionKinds.has(r.kind));
    const steps = actions.filter(r => r.kind === 'step');
    return {
        hourly: actions.filter(r => t - r.at < HOUR).length,
        daily: steps.filter(r => localDayOf(r.at) === today).length,
        revisits: actions.filter(r => r.source === source),
    };
}
function withinBudget(rows, cfg, t) {
    const usage = actionUsage(rows, t);
    if (usage.hourly >= cfg.budgetActionsPerHour)
        return false;
    if (cfg.maxPerDay && usage.daily >= cfg.maxPerDay)
        return false;
    const cooldown = cfg.igniteCooldownMinutes * 60_000;
    return !usage.revisits.some(r => t - r.at < cooldown);
}
function safeText(cfg, text, hideText) {
    if (hideText?.(text))
        return false;
    const { rules, skipped } = parseConstraintRules(cfg.constraintRules);
    return !skipped && !check(rules, { title: text, tag: '群回访' }).vetoed;
}
function humanChat(row) {
    if (row.kind !== 'chat')
        return false;
    if (!['user', 'member'].includes(row.role))
        return false;
    if (!row.id || /^api-/i.test(row.id))
        return false;
    /** P3-11：旧版人工日记没有 kind 标记，按 id 前缀兼容排除 */
    if (/^cmd:/i.test(String(row.id)))
        return false;
    return true;
}
function pushIds(list, value) {
    if (Array.isArray(value))
        list.push(...value);
}
function messageIdsOf(row) {
    const list = [row?.msgId, row?.eventId, row?.id, row?.messageId];
    pushIds(list, row?.eventIds);
    pushIds(list, row?.msgIds);
    return [...new Set(list.map(v => String(v ?? '').trim()).filter(Boolean))];
}
function memoryOffAt(ctx, chatId) {
    try {
        return ctx.revisit?.memoryOff?.(chatId) === true;
    }
    catch {
        return false;
    }
}
function recalledAt(ctx, chatId, ids) {
    try {
        return ctx.revisit?.recalled?.(chatId, ids) === true;
    }
    catch {
        return false;
    }
}
const RECALL_FRAGMENT = 6;
function recalledTexts(ctx, chatId) {
    try {
        const rows = ctx.revisit?.rowsOf?.(chatId) || [];
        return rows
            .filter(r => unscopeKey(r?.chatId) === chatId)
            .filter(r => recalledAt(ctx, chatId, messageIdsOf(r)))
            .map(r => String(r?.text ?? ''))
            .filter(Boolean);
    }
    catch {
        return [];
    }
}
/** 输出兜底（064）：生成文本里出现当前仍被撤回行原文的 ≥6 字连续片段就拒绝 */
function echoesRecalled(ctx, chatId, text) {
    const out = String(text ?? '');
    if (!out)
        return false;
    for (const src of recalledTexts(ctx, chatId)) {
        for (let i = 0; i + RECALL_FRAGMENT <= src.length; i += 1) {
            if (out.includes(src.slice(i, i + RECALL_FRAGMENT)))
                return true;
        }
    }
    return false;
}
function recentText({ text, at }, t) {
    if (typeof text !== 'string' || !text.trim())
        return false;
    const age = t - at;
    return age >= 0 && age <= OBSERVATION_AGE;
}
function observationRow({ id, at, text, chatId }) {
    return { id, at, text: text.slice(0, 200), source: 'chat', chatId, tag: '好奇' };
}
function revisitReadKey(chatId, personaId, scope) {
    if (scope?.enabled !== true)
        return chatId;
    return scopeKey(chatId, personaId, true);
}
function revisitLegacyKeys(chatId, personaId, scope) {
    if (scope?.enabled !== true || !personaId)
        return [];
    return legacyKeysFor({
        chatId, personaId,
        policy: scope.policy, owner: scope.owner,
        byChat: scope.byChat, marks: scope.marks, enabled: true,
    });
}
/** 人格隔离物理键行归一为逻辑 chatId，与观察层口径一致（P2-4） */
function normalizeRevisitRow(row, chatId) {
    if (!row || row.chatId === chatId)
        return row;
    return unscopeKey(row.chatId) === chatId ? { ...row, chatId } : row;
}
/**
 * 回访读取 journal 的唯一入口（P2-4）。
 *
 * 按当前生效人格显式解析物理键与归属旧键，不依赖轮内 personaByChat 缓存；
 * 同时承担记忆开关（P1-1）与撤回过滤（P1-2），供宿主接线与单测共用。
 */
export function readRevisitRows({ journal, chatId, persona = '', scope = null, limit = 40, memoryOff = false, recalled = null, }) {
    const cid = String(chatId ?? '').trim();
    if (!cid || memoryOff === true)
        return [];
    const pid = String(persona ?? '').trim();
    const key = revisitReadKey(cid, pid, scope);
    const raw = journal.listChat(key, limit, revisitLegacyKeys(cid, pid, scope)) || [];
    const rows = raw.map(r => normalizeRevisitRow(r, cid));
    return typeof recalled === 'function'
        ? rows.filter(r => !recalled(cid, messageIdsOf(r)))
        : rows;
}
/** 只将同群真人日记映射成 216 观察行，截断后再计算窗口签名。 */
function observationRows(ctx, chatId, t) {
    if (memoryOffAt(ctx, chatId))
        return [];
    const { hideText } = ctx;
    return ctx.revisit.rowsOf(chatId)
        .filter(r => unscopeKey(r?.chatId) === chatId)
        .filter(humanChat)
        .filter(r => !recalledAt(ctx, chatId, messageIdsOf(r)))
        .filter(r => recentText(r, t))
        .filter(r => !hideText?.(r.text))
        .map(r => observationRow({ ...r, chatId }));
}
function observationWindow(ctx, chatId, t) {
    if (!ctx.roomAllowed(chatId))
        return null;
    const [window] = ctx.windows(observationRows(ctx, chatId, t));
    if (!window)
        return null;
    if (t - window.latestAt < ctx.cfg().igniteCooldownMinutes * 60_000)
        return null;
    if (ctx.waiting(window.signature))
        return null;
    return window;
}
function windowContext(ctx, window, seed) {
    const last = window.rows.slice(-2);
    if (!last.some(r => r.text.includes(seed)))
        return null;
    const context = last.map(r => r.text).join('\n');
    if (!safeText(ctx.cfg(), context, ctx.hideText))
        return null;
    return { context, signature: window.signature };
}
function matchingWindow(ctx, chatId, seed) {
    const window = observationWindow(ctx, chatId, ctx.now());
    if (!window)
        return null;
    return windowContext(ctx, window, seed);
}
function claimedKeysWithinBudget(ctx) {
    const history = readHistory(ctx.file);
    if (!withinBudget(history, ctx.cfg(), ctx.now()))
        return null;
    const revisits = history.filter(r => r.source === source);
    const claims = revisits.filter(r => r.kind === 'step');
    return new Set(claims.map(r => r.payload.key));
}
/** 按配置顺序选首个有证据、未预占的群。找到后不再读取其余群的日记。 */
function firstMatch(ctx, groups, seed, claimed) {
    for (const chatId of groups) {
        const key = revisitKey(chatId, seed);
        if (claimed.has(key))
            continue;
        const window = matchingWindow(ctx, chatId, seed);
        if (window)
            return { chatId, seed, key, ...window };
    }
    return null;
}
function selectPlan(ctx, seed) {
    const groups = permitted(ctx);
    if (!groups.length)
        return null;
    if (!seedActive(ctx, seed))
        return null;
    const claimed = claimedKeysWithinBudget(ctx);
    if (!claimed)
        return null;
    return firstMatch(ctx, groups, seed, claimed);
}
function currentEvidence(ctx, { seed, chatId, signature }) {
    /** 发送前复核：记忆开关或撤回导致窗口签名变化都拒绝（P1-1/P1-2） */
    if (memoryOffAt(ctx, chatId))
        return false;
    if (!seedActive(ctx, seed))
        return false;
    if (!permitted(ctx).includes(chatId))
        return false;
    if (ctx.quiet() || ctx.state.stuckUntil > ctx.now())
        return false;
    return matchingWindow(ctx, chatId, seed)?.signature === signature;
}
/** 复核时只扣除本次预占，缺失或换键都拒绝。 */
function otherEntries(rows, key, claimSeq) {
    if (!claimSeq)
        return rows;
    const own = rows.find(r => r.seq === claimSeq);
    if (own?.payload.key !== key)
        return null;
    return rows.filter(r => r !== own);
}
function claimAllowed(ctx, key, claimSeq) {
    const others = otherEntries(readHistory(ctx.file), key, claimSeq);
    if (!others)
        return false;
    if (!withinBudget(others, ctx.cfg(), ctx.now()))
        return false;
    const steps = others.filter(r => r.kind === 'step');
    return !steps.some(r => r.payload.key === key);
}
function reserveStep(ctx, { key, signature }) {
    const r = appendLedger(ctx.file, {
        kind: 'step', at: ctx.now(), source, tag: '回访', note: '回访占用一次推进额度',
        payload: { key, signature, status: 'reserved' },
    });
    return r.ok ? r.entry.seq : 0;
}
function reservation(ctx, plan) {
    let claimSeq = 0;
    const allowed = () => currentEvidence(ctx, plan) && claimAllowed(ctx, plan.key, claimSeq);
    function claim() {
        if (claimSeq || !allowed())
            return false;
        claimSeq = reserveStep(ctx, plan);
        return claimSeq > 0;
    }
    return { allowed, claim, sequence: () => claimSeq };
}
function revisitRequest(ctx, plan, lock) {
    return {
        source, chatId: plan.chatId, context: plan.context, requestId: plan.key,
        reason: '回访本群原有话题，询问是否有进展，不猜测结果',
        allowed: lock.allowed, claim: lock.claim,
        outputAllowed: text => safeText(ctx.cfg(), text, ctx.hideText) && !echoesRecalled(ctx, plan.chatId, text),
    };
}
async function requestRevisit(ctx, plan, lock) {
    try {
        const { body } = await ctx.revisit.run(revisitRequest(ctx, plan, lock));
        return body.state || body.error;
    }
    catch {
        return 'error';
    } // 不保留异常正文，不重试
}
function updateFailures(ctx, failed, outcome) {
    const { state, now, cfg } = ctx;
    if (outcome === 'sent')
        state.failures = 0;
    if (!failed)
        return;
    state.failures += 1;
    if (state.failures >= cfg().failLimit)
        state.stuckUntil = now() + cfg().stuckHours * HOUR;
}
function appendReview(ctx, payload, verdict) {
    return appendLedger(ctx.file, {
        kind: payload.claimSeq ? 'review' : 'deny', at: ctx.now(), source, tag: '回访', verdict, payload,
        note: `回访结果 ${payload.outcome}`,
    });
}
function finishTick(ctx, { claimSeq, outcome }, ok) {
    ctx.state.lastTickAt = ctx.now();
    updateFailures(ctx, claimSeq > 0 && !ok, outcome);
    ctx.saveState();
}
async function recordOutcome(ctx, { key, signature }, claimSeq, outcome) {
    const ok = passed.has(outcome);
    const verdict = ok ? 'pass' : 'reject';
    const payload = { key, signature, claimSeq, outcome };
    const { ok: recorded } = appendReview(ctx, payload, verdict);
    await ctx.noteDecision('review', { source, ...payload, verdict });
    finishTick(ctx, payload, ok);
    return { ok: ok && recorded, outcome, recorded };
}
/** 先落 step 预占，再生成。即使进程在发送之后、终态落盘之前退出，也不补发。 */
export async function tryRevisit(ctx) {
    const seed = ctx.state.project?.text;
    if (!ctx.revisit || !seed)
        return null;
    const plan = selectPlan(ctx, seed);
    if (!plan)
        return null;
    const lock = reservation(ctx, plan);
    const outcome = await requestRevisit(ctx, plan, lock);
    return recordOutcome(ctx, plan, lock.sequence(), outcome);
}
