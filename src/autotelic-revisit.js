import { createHash } from 'node:crypto';
import { inWindow } from './awake.js';
import { appendLedger, readLedger, verifyChain, localDayOf } from './autotelic-ledger.js';
import { parseConstraintRules, check } from './autotelic-constraint.js';
const source = 'autotelic_revisit';
const HOUR = 3600_000;
const digest = (...v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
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
function permitted(ctx) {
    const plan = ctx.revisit.settings();
    if (plan?.enabled !== true || !Array.isArray(plan.groups))
        return [];
    const cfg = ctx.cfg();
    if (!cfg.enabled || !cfg.allowAct)
        return [];
    if (!cfg.heartbeatMin || !scheduleOpen(plan, cfg, ctx.now()))
        return [];
    return plan.groups.slice(0, 20).filter(groupId);
}
function seedActive(ctx, seed) {
    if (!ctx.cfg().seeds.includes(seed) || ctx.state.project?.text !== seed)
        return false;
    const { feedback } = ctx;
    if (feedback?.isSilent?.())
        return false;
    if (!feedback?.weightOf)
        return true;
    return feedback.weightOf(seed) > 0 && feedback.weightOf('好奇') > 0;
}
function readHistory(file) {
    const { rows, badLines } = readLedger(file, { limit: 0 });
    if (badLines || !verifyChain(rows).ok)
        throw Error('invalid ledger');
    return rows;
}
function withinBudget(rows, cfg, t) {
    const actions = rows.filter(r => r.kind === 'step' || r.kind === 'ticket');
    const recent = actions.filter(r => t - r.at < HOUR);
    if (recent.length >= cfg.budgetActionsPerHour)
        return false;
    const today = localDayOf(t);
    const steps = actions.filter(r => r.kind === 'step' && localDayOf(r.at) === today);
    if (cfg.maxPerDay && steps.length >= cfg.maxPerDay)
        return false;
    const cooldown = cfg.igniteCooldownMinutes * 60_000;
    return !actions.some(r => r.source === source && t - r.at < cooldown);
}
function safeText(cfg, text, hideText) {
    if (hideText?.(text))
        return false;
    const { rules, skipped } = parseConstraintRules(cfg.constraintRules);
    return !skipped && !check(rules, { title: text, tag: '群回访' }).vetoed;
}
function humanChat(row, chatId) {
    if (row?.chatId !== chatId || row.kind !== 'chat')
        return false;
    if (!['user', 'member'].includes(row.role))
        return false;
    return row.id && !/^api-/i.test(row.id);
}
function recentText(row, t, hideText) {
    if (typeof row.text !== 'string' || !row.text.trim())
        return false;
    const age = t - row.at;
    const inRange = age >= 0 && age <= 7 * 24 * HOUR;
    return inRange && !hideText?.(row.text);
}
/** 仅把同群真人日记转为 216 观察窗，不搬运主人私聊、本地计划、机器人回复或扩展代发。 */
function observationWindow(ctx, chatId, t) {
    if (!ctx.roomAllowed(chatId))
        return null;
    const entries = ctx.revisit.rowsOf(chatId)
        .filter(r => humanChat(r, chatId) && recentText(r, t, ctx.hideText))
        .map(r => ({ id: r.id, at: r.at, text: r.text.slice(0, 200), source: 'chat', chatId, tag: '好奇' }));
    const [window] = ctx.windows(entries);
    if (!window || t - window.latestAt < ctx.cfg().igniteCooldownMinutes * 60_000)
        return null;
    if (ctx.waiting(window.signature))
        return null;
    return window;
}
function matchingWindow(ctx, chatId, seed) {
    const window = observationWindow(ctx, chatId, ctx.now());
    if (!window)
        return null;
    const last = window.rows.slice(-2);
    if (!last.some(r => r.text.includes(seed)))
        return null;
    const context = last.map(r => r.text).join('\n');
    if (!safeText(ctx.cfg(), context, ctx.hideText))
        return null;
    return { context, signature: window.signature };
}
/** 冷却与总额度决定能否回访，历史预占决定可以选哪些群。 */
function claimedKeysWithinBudget(ctx) {
    const history = readHistory(ctx.file);
    if (!withinBudget(history, ctx.cfg(), ctx.now()))
        return null;
    const claims = history.filter(r => r.source === source && r.kind === 'step');
    return new Set(claims.map(r => r.payload.key));
}
function selectPlan(ctx, seed) {
    const groups = permitted(ctx);
    if (!groups.length || !seedActive(ctx, seed))
        return null;
    const claimed = claimedKeysWithinBudget(ctx);
    if (!claimed)
        return null;
    for (const chatId of groups) {
        const key = digest(chatId, seed);
        if (claimed.has(key))
            continue;
        const window = matchingWindow(ctx, chatId, seed);
        if (window)
            return { chatId, seed, key, ...window };
    }
    return null;
}
function currentEvidence(ctx, { seed, chatId, signature }) {
    if (!seedActive(ctx, seed) || !permitted(ctx).includes(chatId))
        return false;
    if (ctx.quiet() || ctx.state.stuckUntil > ctx.now())
        return false;
    return matchingWindow(ctx, chatId, seed)?.signature === signature;
}
/** 生成后须能找回自己的预占；复算额度和查重时仅排除该条。 */
function claimAllowed(ctx, key, claimSeq) {
    const rows = readHistory(ctx.file);
    if (claimSeq && !rows.some(r => r.seq === claimSeq && r.payload.key === key))
        return false;
    const others = rows.filter(r => r.seq !== claimSeq);
    if (!withinBudget(others, ctx.cfg(), ctx.now()))
        return false;
    return !others.some(r => r.kind === 'step' && r.payload.key === key);
}
function reservation(ctx, plan) {
    const { key, signature } = plan;
    let claimSeq = 0;
    const allowed = () => currentEvidence(ctx, plan) && claimAllowed(ctx, key, claimSeq);
    function claim() {
        if (claimSeq || !allowed())
            return false;
        const r = appendLedger(ctx.file, {
            kind: 'step', at: ctx.now(), source, tag: '回访', note: '回访占用一次推进额度',
            payload: { key, signature, status: 'reserved' },
        });
        claimSeq = r.entry?.seq || 0;
        return r.ok && claimSeq > 0;
    }
    return { allowed, claim, sequence: () => claimSeq };
}
async function requestRevisit(ctx, plan, lock) {
    try {
        const { body } = await ctx.revisit.run({
            source, chatId: plan.chatId, context: plan.context, requestId: plan.key,
            reason: '回访本群原有话题，询问是否有进展，不猜测结果',
            allowed: lock.allowed, claim: lock.claim,
            outputAllowed: text => safeText(ctx.cfg(), text, ctx.hideText),
        });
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
async function recordOutcome(ctx, { key, signature }, claimSeq, outcome) {
    const ok = ['sent', 'skipped', 'review', 'dry'].includes(outcome);
    const verdict = ok ? 'pass' : 'reject';
    const payload = { key, signature, claimSeq, outcome };
    const review = appendLedger(ctx.file, {
        kind: claimSeq ? 'review' : 'deny', at: ctx.now(), source, tag: '回访', verdict, payload,
        note: `回访结果 ${outcome}`,
    });
    await ctx.noteDecision('review', { source, ...payload, verdict });
    ctx.state.lastTickAt = ctx.now();
    updateFailures(ctx, claimSeq > 0 && !ok, outcome);
    ctx.saveState();
    return { ok: ok && review.ok, outcome, recorded: review.ok };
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
