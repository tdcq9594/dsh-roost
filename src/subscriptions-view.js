import { roomKeyOf, normalizeOrigin, isValidOrigin } from './subscriptions.js';
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
/** 字符串数组去重保序（非字符串跳过） */
function uniqStrings(list) {
    const out = [];
    const seen = new Set();
    for (const item of list) {
        if (typeof item !== 'string')
            continue;
        if (seen.has(item))
            continue;
        seen.add(item);
        out.push(item);
    }
    return out;
}
/** 入参已是「来源 → feature 列表」的纯数据（宿主负责调 source.features()） */
export function boardView(input) {
    const rawSources = Array.isArray(input?.sources) ? input.sources : [];
    const rawRoutes = input?.routes;
    const plans = isPlainObject(rawRoutes) && isPlainObject(rawRoutes.plans)
        ? rawRoutes.plans
        : {};
    const reports = Array.isArray(input?.reports) ? input.reports : [];
    const now = Number(input?.now);
    const sources = [];
    let featureCount = 0;
    for (const rawSrc of rawSources) {
        if (!isPlainObject(rawSrc))
            continue;
        const sourceId = String(rawSrc.id ?? '');
        const rawFeatures = Array.isArray(rawSrc.features) ? rawSrc.features : [];
        const features = [];
        for (const f of rawFeatures) {
            if (!isPlainObject(f))
                continue;
            const fid = typeof f.id === 'string' && f.id.trim() ? f.id : '';
            if (!fid)
                continue;
            const scope = `${sourceId}:${fid}`;
            const plan = isPlainObject(plans[scope]) ? plans[scope] : null;
            const paused = plan?.retired === true;
            const planRoutes = plan && Array.isArray(plan.routes) ? plan.routes : [];
            let source;
            let targets;
            let mode;
            if (plan && plan.retired !== true && planRoutes.length > 0) {
                source = 'plan';
                const flat = [];
                for (const r of planRoutes) {
                    if (isPlainObject(r) && Array.isArray(r.targets))
                        flat.push(...r.targets);
                }
                targets = uniqStrings(flat);
                mode = planRoutes[0]?.mode === 'one' ? 'one' : 'all';
            }
            else {
                source = 'origins';
                const origins = Array.isArray(f.origins) ? f.origins : [];
                const valid = origins.filter((o) => isValidOrigin(o));
                targets = uniqStrings(valid.map((o) => roomKeyOf(normalizeOrigin(o))));
                mode = targets.length && origins.every((o) => o && o.mode === 'one') ? 'one' : 'all';
            }
            features.push({
                id: fid,
                name: String(f.name ?? ''),
                description: String(f.description ?? ''),
                mode,
                targets,
                source,
                paused,
            });
        }
        featureCount += features.length;
        sources.push({
            id: sourceId,
            name: String(rawSrc.name ?? ''),
            emptyHint: String(rawSrc.emptyHint ?? ''),
            features,
        });
    }
    let lastReportAt = 0;
    for (const r of reports) {
        const at = Number(r?.at);
        if (Number.isFinite(at) && at > lastReportAt)
            lastReportAt = at;
    }
    return {
        generatedAt: Number.isFinite(now) ? now : 0,
        sources,
        summary: {
            sources: sources.length,
            features: featureCount,
            reports: reports.length,
            lastReportAt,
        },
    };
}
/** 从全部已知目标（routes + reports + origins）汇总去重 targets；labels 可选注入 */
export function targetsView(input) {
    const keys = [];
    const seen = new Set();
    const add = (k) => {
        if (typeof k !== 'string')
            return;
        if (seen.has(k))
            return;
        seen.add(k);
        keys.push(k);
    };
    const rawRoutes = input?.routes;
    const plans = isPlainObject(rawRoutes) && isPlainObject(rawRoutes.plans) ? rawRoutes.plans : null;
    if (plans) {
        for (const scope of Object.keys(plans)) {
            const plan = plans[scope];
            if (!isPlainObject(plan) || !Array.isArray(plan.routes))
                continue;
            for (const r of plan.routes) {
                if (!isPlainObject(r) || !Array.isArray(r.targets))
                    continue;
                for (const t of r.targets)
                    add(t);
            }
        }
    }
    const reports = Array.isArray(input?.reports) ? input.reports : [];
    for (const r of reports) {
        if (isPlainObject(r))
            add(r.room);
    }
    const origins = Array.isArray(input?.origins) ? input.origins : [];
    for (const o of origins) {
        if (!isValidOrigin(o))
            continue;
        add(roomKeyOf(normalizeOrigin(o)));
    }
    const rawLabels = input?.labels;
    const labels = isPlainObject(rawLabels) ? rawLabels : {};
    return {
        ok: true,
        targets: keys.map((roomKey) => {
            const l = labels[roomKey];
            return { roomKey, label: typeof l === 'string' ? l : '' };
        }),
    };
}
