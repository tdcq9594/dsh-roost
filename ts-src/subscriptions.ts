/**
 * 订阅中心内核（PR-S1 · 060）
 * ============================================================
 *
 * 纯逻辑：来源注册 / 目标展开 / 幂等账本 / 退避重试 / one 抽签 /
 * 播报台账 / cancel·deduplicate 代理 / 串行队列。
 *
 * 写死的原则：
 *   · **零 IO**：不 import 文件系统模块、不读环境变量、不 import 本仓任何模块；
 *     只用 `node:crypto` 的 sha256。状态由调用方通过 `initial` 注入，落盘由
 *     `onSave(name, data)` 回调完成（宿主 S2 接 `subscriptions.json` /
 *     `subscription-dispatch.json` / `subscription-reports.json`）。
 *   · **不存正文**：播报台账每行只有
 *     `{ at, ids, room, source, feature, name, ref, binding }`，不含 `notice.content`。
 *   · **one 抽签**：同一 `(source, feature, event)` 在**本轮全部 mode='one' 的目标**里
 *     按 `digest(oneKey, roomKey)` 字典序最小者当选（不依赖 random），`chosen`
 *     持久化在 `dispatch.one[oneKey]`、TTL 1 天；同事件后续只认这个 `chosen`。
 *   · **重试上限**：连续失败 6 次放弃；退避 `5s * 2^(n-1)` 封顶 120s；
 *     已完成 / 退避期内不调 `send`；过期（`≤ notice.expiresAt` 或首次 +24h）丢弃。
 *   · **串行**：所有 `publish` 进单条 Promise 链，`send` 并发恒 ≤ 1；
 *     任何异常都收成 `{ ok: false, receipts: [] }`，不断队列。
 *   · **onSave**：只在本轮数据有变化时调（dispatch 先、reports 后），回调抛错被吞。
 */
import { createHash } from 'node:crypto';

/** 播报台账保留时长：30 天 */
export const REPORTS_TTL_MS = 30 * 24 * 3600 * 1000;
/** 播报台账最多条数（先按时间过滤再截尾） */
export const REPORTS_MAX = 5000;
/** 连续失败尝试上限：达到后不再重试 */
export const RETRY_MAX = 6;
/** 退避基数：第 1 次失败等 5s */
export const RETRY_BASE_MS = 5000;
/** 退避封顶：120s */
export const RETRY_CAP_MS = 120000;
/** 投递账本项默认存活时长：1 天 */
export const DISPATCH_TTL_MS = 24 * 3600 * 1000;
/** one 抽签结果存活时长：1 天 */
export const ONE_TTL_MS = 24 * 3600 * 1000;

type SubMode = 'all' | 'one';

export type SubOrigin = {
  platform: string;
  botId: string;
  selfId: string;
  type: 'group' | 'private' | 'channel';
  id: string;
  binding?: string;
  mode?: SubMode;
  memberId?: string;
};

export type SubFeature = {
  id: string;
  name: string;
  identity?: string;
  description?: string;
  origins?: SubOrigin[];
};

export type SubSource = {
  id: string;
  name: string;
  emptyHint?: string;
  features: (id?: string) => Promise<SubFeature[]> | SubFeature[];
  cancel?: (args: {
    feature: string;
    target: string;
    binding: string;
    valid: () => boolean;
  }) => Promise<{ ok: boolean; message?: string }> | { ok: boolean; message?: string };
  deduplicate?: (args: {
    feature: string;
    target: string;
    bindings: string[];
    valid: () => boolean;
  }) => Promise<{ ok: boolean; removed: number }> | { ok: boolean; removed: number };
};

export type SubNotice = {
  feature: string;
  /** 同事件幂等键（必填、trim 非空） */
  key: string;
  /** 平台消息载荷（不落 reports） */
  content: any;
  /** 触发来源的真实订阅会话（必须 isValidOrigin） */
  source: SubOrigin;
  /** 可选：now > expiresAt 后不再投 */
  expiresAt?: number;
  distribution?: { event: string; candidates: string[] };
};

export type SubReceipt = { target: SubOrigin; ids: string[] };
export type SubDelivery = { ok: boolean; receipts: SubReceipt[] };

export type SubReportRow = {
  at: number;
  ids: string[];
  room: string;
  source: string;
  feature: string;
  name: string;
  ref: string;
  binding: string;
};

export type SubRoutesFile = {
  plans: Record<
    string,
    {
      custom?: boolean;
      retired?: boolean;
      routes: Array<{ mode: SubMode; targets: string[]; chance?: number }>;
      bindings?: Record<string, string>;
    }
  >;
};

export type SubDispatchFile = {
  ledger: Record<
    string,
    { done?: boolean; ids?: string[]; attempts: number; retryAt?: number; expires?: number }
  >;
  one: Record<string, { chosen: string; expires: number }>;
};

export type SubHubDeps = {
  now?: () => number;
  random?: () => number;
  send?: (
    target: SubOrigin,
    content: any,
  ) => Promise<{ ok: boolean; ids?: string[] }> | { ok: boolean; ids?: string[] };
  canDeliver?: (target: SubOrigin) => boolean;
  log?: (msg: string) => void;
  initial?: { routes?: SubRoutesFile; dispatch?: SubDispatchFile; reports?: SubReportRow[] };
  onSave?: (name: 'routes' | 'dispatch' | 'reports', data: any) => void;
};

/** 幂等键 / 选择键：sha256(JSON.stringify(parts)) 前 24 位 hex */
export function digest(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
}

/** 会话键：JSON.stringify([platform, botId, selfId, type, id])（与框架/platform 口径一致） */
export function roomKeyOf(o: SubOrigin): string {
  const x: any = o || {};
  return JSON.stringify([x.platform, x.botId, x.selfId, x.type, x.id]);
}

/** roomKeyOf 的逆：解析回 {platform, botId, selfId, type, id}；格式不对返 null */
export function originFromKey(key: string): SubOrigin | null {
  if (typeof key !== 'string') return null;
  let parsed: any;
  try {
    parsed = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 5) return null;
  const [platform, botId, selfId, type, id] = parsed;
  const o: SubOrigin = { platform, botId, selfId, type, id };
  if (!isValidOrigin(o)) return null;
  return { platform, botId, selfId, type, id };
}

/**
 * 来源 / 会话合法性：platform / botId / selfId / id 为非空字符串（trim 后非空）；
 * type ∈ group|private|channel；mode 省略或 ∈ all|one；binding / memberId 可选（有则必须字符串）。
 */
export function isValidOrigin(o: any): boolean {
  if (!o || typeof o !== 'object') return false;
  for (const k of ['platform', 'botId', 'selfId', 'id']) {
    if (typeof o[k] !== 'string' || !o[k].trim()) return false;
  }
  if (o.type !== 'group' && o.type !== 'private' && o.type !== 'channel') return false;
  if (o.mode !== undefined && o.mode !== 'all' && o.mode !== 'one') return false;
  if (o.binding !== undefined && typeof o.binding !== 'string') return false;
  if (o.memberId !== undefined && typeof o.memberId !== 'string') return false;
  return true;
}

/** 退避：attempt ≤ 1 → 5000；第 n 次 → min(5000 * 2^(n-1), 120000)；非法值按 1 次算 */
export function backoffOf(attempt: number): number {
  const raw = Number(attempt);
  const n = Number.isFinite(raw) ? Math.floor(raw) : 1;
  if (n <= 1) return RETRY_BASE_MS;
  return Math.min(RETRY_BASE_MS * Math.pow(2, n - 1), RETRY_CAP_MS);
}

/** 播报引用键 = digest(room, source, feature, binding) */
export function reportRef(room: string, source: string, feature: string, binding: string): string {
  return digest(room, source, feature, binding);
}

/** 返回浅拷贝：字段 trim；mode 缺省 'all'；binding 缺省 ''；memberId 缺省 '' */
export function normalizeOrigin(o: SubOrigin): SubOrigin {
  const x: any = o || {};
  return {
    platform: String(x.platform ?? '').trim(),
    botId: String(x.botId ?? '').trim(),
    selfId: String(x.selfId ?? '').trim(),
    type: String(x.type ?? '').trim() as SubOrigin['type'],
    id: String(x.id ?? '').trim(),
    binding: String(x.binding ?? '').trim(),
    mode: x.mode === 'one' ? 'one' : 'all',
    memberId: String(x.memberId ?? '').trim(),
  };
}

/** 过滤 at > now - REPORTS_TTL_MS，再 slice(-REPORTS_MAX)；纯函数，不改入参 */
export function trimReports(rows: any[], now: number): any[] {
  const list = Array.isArray(rows) ? rows : [];
  const minAt = now - REPORTS_TTL_MS;
  return list.filter((r: any) => Number(r?.at) > minAt).slice(-REPORTS_MAX);
}

/** 深拷贝（状态快照 / 入参隔离用；只含 JSON 可表示的数据） */
function cloneJson<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

function copyRow(r: any): SubReportRow {
  return {
    at: r?.at,
    ids: Array.isArray(r?.ids) ? r.ids.map(String) : [],
    room: r?.room,
    source: r?.source,
    feature: r?.feature,
    name: r?.name,
    ref: r?.ref,
    binding: r?.binding,
  };
}

export function createSubscriptionHub(deps: SubHubDeps = {}) {
  const nowFn = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const randomFn = typeof deps.random === 'function' ? deps.random : () => Math.random();
  const sendFn = typeof deps.send === 'function' ? deps.send : null;
  const canDeliverFn = typeof deps.canDeliver === 'function' ? deps.canDeliver : null;
  const onSaveFn = typeof deps.onSave === 'function' ? deps.onSave : null;

  const log = (msg: string) => {
    try {
      if (typeof deps.log === 'function') deps.log(msg);
    } catch {
      /* 日志失败不影响业务 */
    }
  };

  /** id -> SubSource（注册表；重名后者覆盖） */
  const sources = new Map<string, SubSource>();

  /** 只读路由计划（S1 不主动改 routes，只按值读 initial.routes；不持有调用方引用） */
  const routes: SubRoutesFile =
    deps.initial && deps.initial.routes ? cloneJson(deps.initial.routes) : { plans: {} };
  if (!routes.plans || typeof routes.plans !== 'object' || Array.isArray(routes.plans)) {
    routes.plans = {};
  }

  /** 投递账本 + one 抽签（按值拷贝入参，不改调用方对象） */
  const dispatch: SubDispatchFile =
    deps.initial && deps.initial.dispatch
      ? cloneJson(deps.initial.dispatch)
      : { ledger: {}, one: {} };
  if (!dispatch.ledger || typeof dispatch.ledger !== 'object' || Array.isArray(dispatch.ledger)) {
    dispatch.ledger = {};
  }
  if (!dispatch.one || typeof dispatch.one !== 'object' || Array.isArray(dispatch.one)) {
    dispatch.one = {};
  }

  /** 播报台账（先 slice 拷贝，不改调用方数组；不存正文） */
  let reports: SubReportRow[] = Array.isArray(deps.initial?.reports)
    ? deps.initial!.reports!.slice()
    : [];

  /** 串行链：所有 publish 依次接到尾部 */
  let chain: Promise<any> = Promise.resolve();

  /** 本轮 publish 的变化标记（每轮开始重置；控制 onSave 只在有变化时调） */
  let dispatchDirty = false;
  let reportsDirty = false;

  const routesSnapshot = (): SubRoutesFile => cloneJson(routes);
  const dispatchSnapshot = (): SubDispatchFile => cloneJson(dispatch);
  const reportsSnapshot = (): SubReportRow[] => reports.map(copyRow);

  const emitSave = (name: 'dispatch' | 'reports', data: any) => {
    if (!onSaveFn) return;
    try {
      onSaveFn(name, data);
    } catch (e: any) {
      // 写盘失败不能改投递结果（S2 的 onSave 是写盘函数）
      log(`sub: onSave(${name}) 抛错已吞: ${String(e?.message ?? e)}`);
    }
  };

  const runPublish = async (sourceId: string, notice: SubNotice): Promise<SubDelivery> => {
    try {
      const source = sources.get(sourceId);
      if (!source) return { ok: false, receipts: [] };

      // feature 复查：同步/异步异常都视为空
      let feats: SubFeature[] = [];
      try {
        const got: any = await source.features(notice?.feature);
        feats = Array.isArray(got) ? got : [];
      } catch (e: any) {
        log(`sub: features(${sourceId}) 抛错: ${String(e?.message ?? e)}`);
        feats = [];
      }
      const feature = feats.find((f: any) => f && f.id === notice?.feature);
      if (!feature) return { ok: false, receipts: [] };

      if (typeof notice?.key !== 'string' || !notice.key.trim()) return { ok: false, receipts: [] };
      if (!isValidOrigin(notice?.source)) return { ok: false, receipts: [] };

      const now = nowFn();
      const featureId = String(feature.id);

      // 目标展开
      type Target = { origin: SubOrigin; mode: SubMode; chance: number };
      let targets: Target[] = [];
      const scope = `${sourceId}:${featureId}`;
      const plan = routes.plans[scope];
      const planUsable =
        plan && plan.retired !== true && Array.isArray(plan.routes) && plan.routes.length > 0;
      if (planUsable) {
        for (const r of plan!.routes) {
          const mode: SubMode = r && r.mode === 'one' ? 'one' : 'all';
          const chance = Number.isFinite(r?.chance) ? Number(r!.chance) : 100;
          const list = Array.isArray(r?.targets) ? r!.targets : [];
          for (const t of list) {
            const origin = originFromKey(String(t));
            if (origin) targets.push({ origin, mode, chance });
          }
        }
      } else {
        const origins = Array.isArray(feature.origins) ? feature.origins : [];
        for (const o of origins) {
          if (!isValidOrigin(o)) continue;
          const origin = normalizeOrigin(o);
          targets.push({
            origin,
            mode: origin.mode === 'one' ? 'one' : 'all',
            chance: 100,
          });
        }
      }

      // distribution.candidates 非空时：只留候选里的目标
      const cands = notice?.distribution?.candidates;
      if (Array.isArray(cands) && cands.length > 0) {
        const allowed = new Set(cands.map(String));
        targets = targets.filter((t) => allowed.has(roomKeyOf(t.origin)));
      }

      // chance：chance < 100 且 random()*100 >= chance → 跳过（chance <= 0 恒跳）
      targets = targets.filter((t) => {
        if (t.chance < 100 && randomFn() * 100 >= t.chance) return false;
        return true;
      });

      // one 抽签：仅在本轮 mode='one' 的目标里选
      let chosen: string | null = null;
      const oneTargets = targets.filter((t) => t.mode === 'one');
      if (oneTargets.length > 0) {
        const event = notice?.distribution?.event || notice.key;
        const oneKey = digest('one', sourceId, featureId, event);
        const row = dispatch.one[oneKey];
        if (row && row.expires > now) {
          chosen = row.chosen;
        } else {
          let bestRoom: string | null = null;
          let bestDigest = '';
          for (const t of oneTargets) {
            const rk = roomKeyOf(t.origin);
            const d = digest(oneKey, rk);
            if (bestRoom === null || d < bestDigest) {
              bestDigest = d;
              bestRoom = rk;
            }
          }
          chosen = bestRoom;
          if (chosen !== null) {
            const expires = Math.min(
              notice.expiresAt ?? now + ONE_TTL_MS,
              now + ONE_TTL_MS,
            );
            dispatch.one[oneKey] = { chosen, expires };
            dispatchDirty = true;
          }
        }
      }

      const receipts: SubReceipt[] = [];
      for (const t of targets) {
        const origin = t.origin;
        const room = roomKeyOf(origin);
        if (t.mode === 'one' && room !== chosen) continue;

        if (canDeliverFn && !canDeliverFn(origin)) {
          log(`sub: 目标不可投，跳过 ${sourceId}:${featureId} -> ${room}`);
          continue;
        }

        const lk = digest(sourceId, featureId, room, notice.key);
        const entry: any = dispatch.ledger[lk];
        const expires = Math.min(
          notice.expiresAt ?? Infinity,
          entry?.expires ?? now + DISPATCH_TTL_MS,
        );

        // 已完成 / 已过期
        if (entry?.done || now > expires) {
          if (entry && now > expires) {
            delete dispatch.ledger[lk];
            dispatchDirty = true;
          }
          continue;
        }
        // 退避中
        if (entry?.retryAt && now < entry.retryAt) continue;
        // 重试耗尽（到退避点也不再试，直接丢弃并删 entry）
        if ((entry?.attempts ?? 0) >= RETRY_MAX) {
          delete dispatch.ledger[lk];
          dispatchDirty = true;
          continue;
        }

        let res: any = null;
        try {
          res = sendFn ? await sendFn(origin, notice.content) : null;
        } catch (e: any) {
          log(`sub: send 抛错 ${sourceId}:${featureId} -> ${room}: ${String(e?.message ?? e)}`);
          res = null;
        }

        if (res && res.ok === true) {
          const ids: string[] = (Array.isArray(res.ids) ? res.ids : []).map(String);
          dispatch.ledger[lk] = {
            done: true,
            ids,
            attempts: (entry?.attempts ?? 0) + 1,
            expires,
          };
          dispatchDirty = true;
          const binding = normalizeOrigin(origin).binding ?? '';
          reports.push({
            at: now,
            ids,
            room,
            source: sourceId,
            feature: featureId,
            name: feature.name,
            ref: reportRef(room, sourceId, featureId, binding),
            binding,
          });
          reportsDirty = true;
          receipts.push({ target: origin, ids });
        } else {
          const attempts = (entry?.attempts ?? 0) + 1;
          dispatch.ledger[lk] = {
            attempts,
            retryAt: now + backoffOf(attempts),
            expires,
          };
          dispatchDirty = true;
        }
      }

      // 收尾清理
      const trimmed = trimReports(reports, now);
      if (trimmed.length !== reports.length) {
        reports = trimmed;
        reportsDirty = true;
      }
      for (const k of Object.keys(dispatch.ledger)) {
        const en: any = dispatch.ledger[k];
        if (
          !en ||
          (typeof en.expires === 'number' && en.expires <= now) ||
          ((en.attempts ?? 0) >= RETRY_MAX &&
            typeof en.retryAt === 'number' &&
            en.retryAt <= now) ||
          (!en.done && typeof en.expires === 'number' && en.expires <= now)
        ) {
          delete dispatch.ledger[k];
          dispatchDirty = true;
        }
      }
      for (const k of Object.keys(dispatch.one)) {
        const o: any = dispatch.one[k];
        if (!o || (typeof o.expires === 'number' && o.expires <= now)) {
          delete dispatch.one[k];
          dispatchDirty = true;
        }
      }

      if (dispatchDirty) emitSave('dispatch', dispatchSnapshot());
      if (reportsDirty) emitSave('reports', reportsSnapshot());
      return { ok: true, receipts };
    } catch (e: any) {
      log(`sub: publish 内部异常 ${sourceId}: ${String(e?.message ?? e)}`);
      return { ok: false, receipts: [] };
    }
  };

  async function publish(sourceId: string, notice: SubNotice): Promise<SubDelivery> {
    const run = () => {
      dispatchDirty = false;
      reportsDirty = false;
      return runPublish(sourceId, notice);
    };
    const p = chain.then(run, run);
    chain = p.then(
      () => {},
      () => {},
    );
    return p;
  }

  async function cancel(args: {
    source: string;
    feature: string;
    target: string;
    binding: string;
  }): Promise<{ ok: boolean; message?: string }> {
    const sourceId = String(args?.source ?? '');
    const src = sources.get(sourceId);
    if (!src) return { ok: false, message: '来源不存在' };
    if (typeof src.cancel !== 'function') return { ok: false, message: '该来源不支持取消' };
    try {
      const r: any = await src.cancel({
        feature: args?.feature,
        target: args?.target,
        binding: args?.binding,
        valid: () => sources.get(sourceId) === src,
      });
      return { ok: !!r?.ok, ...(r?.message ? { message: String(r.message) } : {}) };
    } catch (e: any) {
      return { ok: false, message: String(e?.message ?? e) };
    }
  }

  async function deduplicate(args: {
    source: string;
    feature: string;
    target: string;
    bindings: string[];
  }): Promise<{ ok: boolean; removed: number }> {
    const sourceId = String(args?.source ?? '');
    const src = sources.get(sourceId);
    if (!src) return { ok: false, removed: 0 };
    if (typeof src.deduplicate !== 'function') return { ok: false, removed: 0 };
    try {
      const bindings = Array.isArray(args?.bindings) ? args.bindings.map(String) : [];
      const r: any = await src.deduplicate({
        feature: args?.feature,
        target: args?.target,
        bindings,
        valid: () => sources.get(sourceId) === src,
      });
      const removedN = Number(r?.removed);
      return { ok: !!r?.ok, removed: Number.isFinite(removedN) ? removedN : 0 };
    } catch {
      return { ok: false, removed: 0 };
    }
  }

  function reportsOf(room: string): SubReportRow[] {
    return reports
      .filter((r) => r.room === room)
      .map(copyRow)
      .sort((a, b) => Number(b.at) - Number(a.at));
  }

  function matchReport(messageId: string): SubReportRow | null {
    const needle = String(messageId);
    for (let i = reports.length - 1; i >= 0; i--) {
      const r: any = reports[i];
      if (Array.isArray(r?.ids) && r.ids.includes(needle)) return copyRow(r);
    }
    return null;
  }

  async function dispose(): Promise<void> {
    try {
      await chain;
    } catch {
      /* 链上异常已在 runPublish 吞掉；这里只排空 */
    }
  }

  return {
    register(source: SubSource): void {
      if (!source || typeof source.id !== 'string' || !source.id.trim()) return;
      sources.set(source.id, source);
    },
    unregister(id: string): void {
      sources.delete(String(id));
    },
    sourceOf(id: string): SubSource | null {
      return sources.get(String(id)) ?? null;
    },
    sourceIds(): string[] {
      return [...sources.keys()];
    },
    publish,
    cancel,
    deduplicate,
    reportsOf,
    matchReport,
    routesSnapshot,
    dispatchSnapshot,
    reportsSnapshot,
    dispose,
  };
}
