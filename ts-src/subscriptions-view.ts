/**
 * 订阅中心 S2a · 看板 / 目标纯视图（061）
 *
 * 零 IO：不 import fs/config，只依赖 subscriptions.js 的类型与三个纯函数。
 * 宿主负责把已注册来源的 `features()` 结果取来传进来。
 */
import type { SubRoutesFile, SubDispatchFile, SubReportRow, SubOrigin } from './subscriptions.js';
import { roomKeyOf, normalizeOrigin, isValidOrigin } from './subscriptions.js';

export type BoardFeatureView = {
  id: string; name: string; description: string;
  mode: 'all' | 'one'; targets: string[];
  source: 'plan' | 'origins'; paused: boolean;
};
export type BoardSourceView = { id: string; name: string; emptyHint: string; features: BoardFeatureView[] };
export type BoardView = {
  generatedAt: number;
  sources: BoardSourceView[];
  summary: { sources: number; features: number; reports: number; lastReportAt: number };
};

const isPlainObject = (v: any): boolean =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** 字符串数组去重保序（非字符串跳过） */
function uniqStrings(list: any[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

/** 入参已是「来源 → feature 列表」的纯数据（宿主负责调 source.features()） */
export function boardView(input: {
  sources: Array<{ id: string; name?: string; emptyHint?: string; features: Array<{ id: string; name?: string; description?: string; origins?: SubOrigin[] }> }>;
  routes: SubRoutesFile; reports: SubReportRow[]; now: number;
}): BoardView {
  const rawSources: any[] = Array.isArray((input as any)?.sources) ? (input as any).sources : [];
  const rawRoutes: any = (input as any)?.routes;
  const plans: Record<string, any> = isPlainObject(rawRoutes) && isPlainObject(rawRoutes.plans)
    ? rawRoutes.plans
    : {};
  const reports: any[] = Array.isArray((input as any)?.reports) ? (input as any).reports : [];
  const now = Number((input as any)?.now);

  const sources: BoardSourceView[] = [];
  let featureCount = 0;

  for (const rawSrc of rawSources) {
    if (!isPlainObject(rawSrc)) continue;
    const sourceId = String(rawSrc.id ?? '');
    const rawFeatures: any[] = Array.isArray(rawSrc.features) ? rawSrc.features : [];
    const features: BoardFeatureView[] = [];

    for (const f of rawFeatures) {
      if (!isPlainObject(f)) continue;
      const fid = typeof f.id === 'string' && f.id.trim() ? f.id : '';
      if (!fid) continue;
      const scope = `${sourceId}:${fid}`;
      const plan = isPlainObject(plans[scope]) ? plans[scope] : null;
      const paused = plan?.retired === true;
      const planRoutes: any[] = plan && Array.isArray(plan.routes) ? plan.routes : [];

      let source: 'plan' | 'origins';
      let targets: string[];
      let mode: 'all' | 'one';

      if (plan && plan.retired !== true && planRoutes.length > 0) {
        source = 'plan';
        const flat: any[] = [];
        for (const r of planRoutes) {
          if (isPlainObject(r) && Array.isArray(r.targets)) flat.push(...r.targets);
        }
        targets = uniqStrings(flat);
        mode = planRoutes[0]?.mode === 'one' ? 'one' : 'all';
      } else {
        source = 'origins';
        const origins: any[] = Array.isArray(f.origins) ? f.origins : [];
        const valid = origins.filter((o: any) => isValidOrigin(o));
        targets = uniqStrings(valid.map((o: any) => roomKeyOf(normalizeOrigin(o))));
        mode = targets.length && origins.every((o: any) => o && o.mode === 'one') ? 'one' : 'all';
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
    if (Number.isFinite(at) && at > lastReportAt) lastReportAt = at;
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
export function targetsView(input: {
  routes: SubRoutesFile; reports: SubReportRow[];
  origins?: SubOrigin[]; labels?: Record<string, string>;
}): { ok: true; targets: Array<{ roomKey: string; label: string }> } {
  const keys: string[] = [];
  const seen = new Set<string>();
  const add = (k: any) => {
    if (typeof k !== 'string') return;
    if (seen.has(k)) return;
    seen.add(k);
    keys.push(k);
  };

  const rawRoutes: any = (input as any)?.routes;
  const plans = isPlainObject(rawRoutes) && isPlainObject(rawRoutes.plans) ? rawRoutes.plans : null;
  if (plans) {
    for (const scope of Object.keys(plans)) {
      const plan: any = plans[scope];
      if (!isPlainObject(plan) || !Array.isArray(plan.routes)) continue;
      for (const r of plan.routes) {
        if (!isPlainObject(r) || !Array.isArray(r.targets)) continue;
        for (const t of r.targets) add(t);
      }
    }
  }

  const reports: any[] = Array.isArray((input as any)?.reports) ? (input as any).reports : [];
  for (const r of reports) {
    if (isPlainObject(r)) add(r.room);
  }

  const origins: any[] = Array.isArray((input as any)?.origins) ? (input as any).origins : [];
  for (const o of origins) {
    if (!isValidOrigin(o)) continue;
    add(roomKeyOf(normalizeOrigin(o)));
  }

  const rawLabels: any = (input as any)?.labels;
  const labels: Record<string, any> = isPlainObject(rawLabels) ? rawLabels : {};
  return {
    ok: true,
    targets: keys.map((roomKey) => {
      const l = labels[roomKey];
      return { roomKey, label: typeof l === 'string' ? l : '' };
    }),
  };
}
