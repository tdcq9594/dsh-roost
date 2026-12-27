import { createHash } from 'node:crypto';
import { inWindow } from './awake.js';
import { appendLedger, readLedger, verifyChain, localDayOf } from './autotelic-ledger.js';
import { parseConstraintRules, check } from './autotelic-constraint.js';
const source = 'autotelic_revisit';
const HOUR = 3600_000;
const digest = (...v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
function permitted(plan, cfg, t) {
    if (plan?.enabled !== true || !Array.isArray(plan.groups) || !cfg.enabled || !cfg.allowAct || !cfg.heartbeatMin)
        return [];
    if (!Number.isSafeInteger(plan.pauseUntil) || plan.pauseUntil < 0 || plan.pauseUntil > t)
        return [];
    if (!inWindow(new Date(t).getHours(), cfg.awakeFrom, cfg.awakeTo))
        return [];
    return plan.groups.slice(0, 20).filter(id => typeof id === 'string' && id.trim() && !/^(private|guild):/.test(id));
}
function readHistory(file) {
    const { rows, badLines } = readLedger(file, { limit: 0 });
    if (badLines || !verifyChain(rows).ok)
        throw Error('invalid ledger');
    return rows;
}
function withinBudget(rows, cfg, t) {
    const actions = rows.filter(r => r.kind === 'step' || r.kind === 'ticket');
    if (actions.filter(r => t - r.at < HOUR).length >= cfg.budgetActionsPerHour)
        return false;
    const today = localDayOf(t);
    if (cfg.maxPerDay && actions.filter(r => r.kind === 'step' && localDayOf(r.at) === today).length >= cfg.maxPerDay)
        return false;
    return !actions.some(r => r.source === source && t - r.at < cfg.igniteCooldownMinutes * 60_000);
}
function safeText(cfg, text, hideText) {
    if (hideText?.(text))
        return false;
    const { rules, skipped } = parseConstraintRules(cfg.constraintRules);
    return !skipped && !check(rules, { title: text, tag: '群回访' }).vetoed;
}
/** 仅把同群真人日记转为 216 观察窗，不搬运主人私聊、本地计划、机器人回复或扩展代发。 */
function candidate(ctx, chatId, seed, t) {
    if (!ctx.roomAllowed(chatId))
        return null;
    const entries = ctx.revisit.rowsOf(chatId)
        .filter(r => r?.chatId === chatId && r.kind === 'chat' && ['user', 'member'].includes(r.role)
        && r.id && !/^api-/i.test(r.id) && typeof r.text === 'string' && r.text.trim()
        && r.at <= t && t - r.at <= 7 * 24 * HOUR && !ctx.hideText?.(r.text))
        .map(r => ({ id: r.id, at: r.at, text: r.text.slice(0, 200), source: 'chat', chatId, tag: '好奇' }));
    const w = ctx.windows(entries)[0];
    if (!w || t - w.latestAt < ctx.cfg().igniteCooldownMinutes * 60_000 || ctx.waiting(w.signature))
        return null;
    const last = w.rows.slice(-2);
    if (!last.some(r => r.text.includes(seed)))
        return null;
    const context = last.map(r => r.text).join('\n');
    if (!safeText(ctx.cfg(), context, ctx.hideText))
        return null;
    return { chatId, context, signature: w.signature, key: digest(chatId, seed) };
}
/** 先落 step 预占，再生成。即使进程在发送之后、终态落盘之前退出，也不补发。 */
export async function tryRevisit(ctx) {
    const { revisit, cfg, file, now, feedback, state } = ctx;
    const seed = state.project?.text;
    if (!revisit || !seed)
        return null;
    const groups = () => permitted(revisit.settings(), cfg(), now());
    const ready = () => cfg().seeds.includes(seed) && state.project?.text === seed && !feedback?.isSilent?.()
        && (!feedback?.weightOf || (feedback.weightOf(seed) > 0 && feedback.weightOf('好奇') > 0));
    if (!groups().length || !ready())
        return null;
    const history = readHistory(file);
    if (!withinBudget(history, cfg(), now()))
        return null;
    const seen = new Set(history.filter(r => r.source === source && r.kind === 'step').map(r => r.payload.key));
    let plan;
    for (const id of groups()) {
        if (seen.has(digest(id, seed)))
            continue;
        plan = candidate(ctx, id, seed, now());
        if (plan)
            break;
    }
    if (!plan)
        return null;
    const { key, signature, chatId, context } = plan;
    let claimSeq = 0;
    const allowed = () => {
        if (!ready() || !groups().includes(chatId) || ctx.quiet() || state.stuckUntil > now())
            return false;
        if (candidate(ctx, chatId, seed, now())?.signature !== signature)
            return false;
        const rows = readHistory(file);
        if (claimSeq && !rows.some(r => r.seq === claimSeq && r.payload.key === key))
            return false;
        const others = rows.filter(r => r.seq !== claimSeq);
        return withinBudget(others, cfg(), now()) && !others.some(r => r.kind === 'step' && r.payload.key === key);
    };
    const claim = () => {
        if (claimSeq || !allowed())
            return false;
        const r = appendLedger(file, {
            kind: 'step', at: now(), source, tag: '回访', note: '回访占用一次推进额度',
            payload: { key, signature, status: 'reserved' },
        });
        claimSeq = r.entry?.seq || 0;
        return r.ok && claimSeq > 0;
    };
    let outcome = 'error';
    try {
        const r = await revisit.run({
            source, chatId, context, requestId: key, reason: '回访本群原有话题，询问是否有进展，不猜测结果',
            allowed, claim, outputAllowed: text => safeText(cfg(), text, ctx.hideText),
        });
        outcome = r.body.state || r.body.error;
    }
    catch { /* 不保留异常正文，不重试 */ }
    const ok = ['sent', 'skipped', 'review', 'dry'].includes(outcome);
    const verdict = ok ? 'pass' : 'reject';
    const payload = { key, signature, claimSeq, outcome };
    const review = appendLedger(file, {
        kind: claimSeq ? 'review' : 'deny', at: now(), source, tag: '回访', verdict, payload,
        note: `回访结果 ${outcome}`,
    });
    await ctx.noteDecision('review', { source, ...payload, verdict });
    state.lastTickAt = now();
    if (claimSeq && !ok) {
        state.failures += 1;
        if (state.failures >= cfg().failLimit)
            state.stuckUntil = now() + cfg().stuckHours * HOUR;
    }
    else if (outcome === 'sent')
        state.failures = 0;
    ctx.saveState();
    return { ok: ok && review.ok, outcome, recorded: review.ok };
}
