type Inventory = {
  alive: Set<string>;
  remaining: number | null;
  pages: number;
  seen: Set<string>;
  maxPages: number;
};

/**
 * 官方素材池在线清单：`listImages` 循环翻页直到 `nextCursor` 为空。
 *
 * 只信最新完整清单——分页没拉全时「这一页没有」不等于「已经没了」，误判
 * 会让发送前探活把还在的线上副本当失效、白白重传。任何一页报错/游标重复
 * 都视为探测失败（`ok:false`），由调用方按保守策略处理。
 *
 * 返回 `{ ok, alive: Set<string>|null, remaining, pages, message }`；
 * `remaining` 取第一页（配额是机器人级总量，各页一致）。
 */
export async function fetchOnlineMediaIds(ch: any, { maxPages = 20 }: any = {}) {
  if (typeof ch?.listImages !== 'function') return incomplete(0, '当前通道不支持查官方素材池');
  const inventory: Inventory = { alive: new Set(), remaining: null, pages: 0, seen: new Set(), maxPages };
  let cursor = '';
  do {
    const { page, error } = await readImagePage(ch, cursor);
    if (!page) return incomplete(inventory.pages, error);
    cursor = collectPage(inventory, page);
    if (cursor === null) return incomplete(inventory.pages, '素材池分页异常（游标重复或页数过多）');
  } while (cursor);
  return complete(inventory);
}

// 空串是正常末页（即使刚好到达上限），null 表示无法安全地继续翻页。
function nextPageCursor(raw: unknown, { seen, pages, maxPages }: Inventory) {
  const cursor = mediaText(raw).trim();
  if (!cursor) return '';
  if (seen.has(cursor) || pages >= maxPages) return null;
  seen.add(cursor);
  return cursor;
}

function complete({ alive, remaining, pages }: Inventory) {
  return { ok: true, alive, remaining, pages, message: '' };
}

function incomplete(pages: number, message: string) {
  return { ok: false, alive: null, remaining: null, pages, message };
}

function probeError(error: any) {
  return error?.message ?? String(error);
}

// 兼容未带 ok 的旧响应，只有显式失败或空响应才放弃整份清单。
function checkedPage(page: any) {
  const fallback = '查不了官方素材池';
  if (!page) return { error: fallback };
  if (page.ok === false) return { error: page.message ?? fallback };
  return { page };
}

async function readImagePage(ch: any, cursor: string) {
  try {
    return checkedPage(await ch.listImages({ cursor }));
  } catch (e) {
    return { error: probeError(e) };
  }
}

function firstPageQuota(raw: unknown) {
  if (raw == null) return null;
  const quota = Number(raw);
  return Number.isFinite(quota) ? quota : null;
}

// 零可以是有效编号，只有 null / undefined 表示缺值。
function mediaText(value: unknown) {
  return String(value ?? '');
}

function collectPage(inventory: Inventory, page: any) {
  if (inventory.pages === 0) inventory.remaining = firstPageQuota(page.remaining);
  collectImageIds(inventory.alive, page.images);
  inventory.pages++;
  return nextPageCursor(page.nextCursor, inventory);
}

function collectImageIds(alive: Set<string>, images: unknown) {
  if (!Array.isArray(images)) return;
  for (const image of images) {
    const id = mediaText(image?.imageId).trim();
    if (id) alive.add(id);
  }
}

function canReconcile(gallery: any, alive: any) {
  if (typeof gallery?.onlineRows !== 'function') return false;
  if (typeof gallery.dropRemote !== 'function') return false;
  return alive instanceof Set;
}

function dropStaleCopy(gallery: any, row: any, alive: Set<string>, log: any) {
  const id = row?.imageId;
  if (!id || alive.has(id)) return 0;
  gallery.dropRemote(id);
  log?.warn?.(`#${row.seq} 的线上副本已不在（可能被清空/过期），已清掉映射`);
  return 1;
}

/**
 * 用在线清单对账图库映射：线上已经没了的（被清空/过期回收）清掉 `remote`。
 *
 * `ensureMediaQuota` 与发送前探活（出站动作层）共用同一套日志口径：
 * `#N 的线上副本已不在（可能被清空/过期）`。返回清掉的条数。
 */
export function reconcileOnlineMedia(galleryApi: any, alive: any, log: any = null) {
  if (!canReconcile(galleryApi, alive)) return 0;
  let dropped = 0;
  for (const row of galleryApi.onlineRows()) {
    dropped += dropStaleCopy(galleryApi, row, alive, log);
  }
  return dropped;
}

/**
 * 在线素材共享快照（发送前探活 + 配额对账共用）：
 *   · 默认 8 秒 TTL：一轮里 #14/#6/#19 多张图只查一次 `listImages` 往返；
 *   · 分页拉全（`fetchOnlineMediaIds`）：不信单页清单，避免误判失效；
 *   · 并发请求合并到同一个 inflight Promise，不重复打网络；
 *   · 探测失败不写缓存（下次重试），返回 `{ ok:false }` 由调用方走保守策略。
 */
export function createOnlineMediaProbe({ listImagesOf, ttlMs = 8_000 }: any = {}) {
  const state: ProbeState = { listImagesOf, ttlMs };
  return {
    fetchSnapshot: fetchSnapshot.bind(null, state),
    reset() {
      state.snapshot = undefined;
      state.inflight = undefined;
    },
  };
}

type ProbeState = {
  listImagesOf: any;
  ttlMs: number;
  snapshot?: { at: number; alive: Set<string> };
  inflight?: Promise<any>;
};

async function refresh(state: ProbeState) {
  const result = await probeChannel(state.listImagesOf);
  if (!result.ok) return { ok: false, alive: null, message: result.message };
  state.snapshot = { at: Date.now(), alive: result.alive };
  return { ok: true, alive: result.alive, remaining: result.remaining, cached: false };
}

function snapshotIsFresh({ snapshot, ttlMs }: ProbeState) {
  return snapshot && Date.now() - snapshot.at < ttlMs;
}

async function fetchSnapshot(state: ProbeState) {
  if (snapshotIsFresh(state)) return { ok: true, alive: state.snapshot.alive, cached: true };
  if (state.inflight) return state.inflight;
  const pending = refresh(state);
  state.inflight = pending;
  try { return await pending; }
  finally { if (state.inflight === pending) state.inflight = undefined; }
}

async function probeChannel(listImagesOf: any) {
  try {
    const ch = typeof listImagesOf === 'function' ? listImagesOf() : null;
    return await fetchOnlineMediaIds(ch);
  } catch (e) {
    return incomplete(0, probeError(e));
  }
}

// 权限错误优先于同一响应里的成功标志或 404 文案。
function deleteDenied(code: string, message: string) {
  if (code === 'NO_SCOPE') return true;
  return /拒绝删除非本进程|非本进程上传|NO_SCOPE|没有\s*manage|缺\s*manage/i.test(message);
}

function mediaAlreadyGone(code: string, message: string) {
  if (code === 'NOT_FOUND') return true;
  return /素材列表里没有|已删除|已过期|not\s*found|\b404\b/i.test(message);
}

/**
 * 面板删官方素材的结果该不该清本地映射：
 *   · 成功，或框架明确说「素材列表里没有」（已删/已过期/404）→ 该清；
 *   · 非本进程上传 / 权限不足（NO_SCOPE）/ 网络失败 → 保留，别误清别人素材的映射。
 */
export function mediaDeleteDropsRemote(r: any) {
  if (!r) return false;
  const code = mediaText(r.code).toUpperCase();
  const msg = mediaText(r.message);
  if (deleteDenied(code, msg)) return false;
  if (r.ok === true) return true;
  return mediaAlreadyGone(code, msg);
}
