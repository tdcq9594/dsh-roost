/**
 * 扩展装载 / 预热失败健康表（批4 · U51 · 074）
 * ============================================================
 *
 * 零依赖纯逻辑：只记「哪个扩展最近一次预热失败、原因是什么」，**不读盘、不联网、
 * 不碰日志**。宿主在 `scheduleExtWarm` 的成功 / 失败分支里调 `recordOk` / `recordFail`，
 * 面板动作读 `list()` 把错因摆出来，`extensions.retry` 用 `clear()` 清掉旧记录再重踢。
 *
 * 每个实例各自一份 Map（不做模块级单例），时间可注入，便于测试与多宿主隔离。
 */

export interface ExtLoadError {
  id: string;
  at: number;
  phase: string;
  reason: string;
}

/**
 * 重试动作的纯判定（074 T8）：把「找不到 / 正在预热 / 可以踢一次」三档从 host
 * 路由里拆出来，避免只在源码里数 token。
 *
 * - `known === false`（或 id 为空）→ `{ ok: false, status: 404, reason: 'not_found' }`
 * - 已在 `warming` 里 → `{ ok: true, status: 200, waiting: true, kick: false }`（别重复踢）
 * - 否则 → `{ ok: true, status: 200, waiting: true, kick: true }`（调用方异步预热）
 */
export function retryDecision({ id, known, warming }: any = {}) {
  const key = String(id ?? '').trim();
  if (!key || known !== true) {
    return { ok: false, status: 404, reason: 'not_found' };
  }
  return { ok: true, status: 200, waiting: true, kick: warming !== true };
}

export function createExtHealth({ now = Date.now }: any = {}) {
  const clock = typeof now === 'function' ? now : Date.now;
  /** id -> ExtLoadError（最新一次失败，覆盖写） */
  const errors = new Map<string, ExtLoadError>();

  const keyOf = (id: any) => String(id ?? '').trim().slice(0, 64);

  const recordFail = (id: any, reason: any, phase?: any): void => {
    const key = keyOf(id);
    if (!key) return;
    let text = String(reason ?? '').trim();
    if (!text) text = '未知错误';
    if (text.length > 300) text = text.slice(0, 300);
    const ph = String(phase ?? '').trim() || 'warm';
    errors.set(key, { id: key, at: Number(clock()), phase: ph, reason: text });
  };

  const recordOk = (id: any): void => {
    const key = keyOf(id);
    if (!key) return;
    errors.delete(key);
  };

  const clear = (id: any): void => {
    recordOk(id);
  };

  const get = (id: any): ExtLoadError | null => {
    const key = keyOf(id);
    if (!key) return null;
    const e = errors.get(key);
    return e ? { ...e } : null;
  };

  const list = (): ExtLoadError[] =>
    Array.from(errors.values())
      .map((e) => ({ ...e }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const size = (): number => errors.size;

  return { recordFail, recordOk, clear, get, list, size };
}
