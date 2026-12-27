/**
 * 008（002 §2.3 ⑦-1）：市场列表前端分页纯函数。
 *
 * 只切前端收到的 `market.rows` 切片，不改后端 `list()` 契约、不新增请求；
 * 页码用 1 基（默认第 1 页），越界 / 非法值一律 clamp 到 [1, totalPages]。
 */
const MARKET_PAGE_SIZE = 30
function marketRowCount(r) {
  return Array.isArray(r?.rows) ? r.rows.length : 0
}
/** 025：失败时保留已有列表；此前从未加载成功才落错误态（保留「索引没拉到」空态） */
function keepMarketOnFailure(prev, message) {
  return prev && Array.isArray(prev.rows) ? prev : { ok: false, message }
}
/** 025：清进度条 3 秒延时共用一个句柄（放组件外，避免巨型组件复杂度继续上涨） */
function clearMarketProgressTimer(clearRef) {
  if (clearRef.current) { clearTimeout(clearRef.current); clearRef.current = null }
}
function scheduleMarketProgressClear(clearRef, setProgress) {
  clearMarketProgressTimer(clearRef)
  clearRef.current = setTimeout(() => {
    clearRef.current = null
    setProgress(null)
  }, 3000)
}
/** 025：列表响应是否失败（ok:false / HTTP 异常），返回失败提示或空串 */
function marketListFailureMessage(r) {
  if (!r) return '市场索引拉取失败'
  if (r.ok === false) return r.message || '市场索引拉取失败'
  if (Number(r.httpStatus) >= 400) return r.message || '市场索引拉取失败'
  return ''
}
/** 025：市场列表请求与失败处理；失败保留旧列表与页码，只 toast */
async function loadMarketList(request, { setMarket, setMarketPage, toast }) {
  let r = null
  let failedMessage = ''
  try {
    r = await request()
    failedMessage = marketListFailureMessage(r)
  } catch (e) {
    failedMessage = e?.message || '市场索引拉取失败'
  }
  if (failedMessage) {
    setMarket((prev) => keepMarketOnFailure(prev, failedMessage))
    toast(failedMessage)
    return
  }
  setMarket(r)
  setMarketPage((p) => marketPageClamp(p, marketPageCount(marketRowCount(r))))
  if (r.stale) toast(r.message || '索引拉取失败，显示的是上次缓存')
}
function marketPageCount(total, size = MARKET_PAGE_SIZE) {
  const n = Math.max(0, Math.floor(Number(total) || 0))
  const s = Math.max(1, Math.floor(Number(size) || MARKET_PAGE_SIZE))
  return Math.max(1, Math.ceil(n / s))
}
function marketPageClamp(page, totalPages) {
  const tp = Math.max(1, Math.floor(Number(totalPages) || 1))
  const p = Math.floor(Number(page) || 1)
  return Math.max(1, Math.min(tp, p))
}
function marketPageSlice(rows, page = 1, size = MARKET_PAGE_SIZE) {
  const list = Array.isArray(rows) ? rows : []
  const s = Math.max(1, Math.floor(Number(size) || MARKET_PAGE_SIZE))
  const tp = marketPageCount(list.length, s)
  const p = marketPageClamp(page, tp)
  const start = (p - 1) * s
  return list.slice(start, start + s)
}
/** 省略号页码：总页 ≤6 全列；>6 且当前页靠前 / 靠后 / 居中三种窗口 */
function marketPageNumbers(page, totalPages) {
  const tp = Math.max(1, Math.floor(Number(totalPages) || 1))
  const p = marketPageClamp(page, tp)
  const out: any[] = []
  if (tp <= 6) {
    for (let i = 1; i <= tp; i++) out.push(i)
    return out
  }
  const push = (v: any) => { if (out[out.length - 1] !== v) out.push(v) }
  if (p <= 3) {
    for (let i = 1; i <= 4; i++) push(i)
    push('…')
    push(tp)
  } else if (p >= tp - 2) {
    push(1)
    push('…')
    for (let i = tp - 3; i <= tp; i++) push(i)
  } else {
    push(1)
    push('…')
    push(p - 1)
    push(p)
    push(p + 1)
    push('…')
    push(tp)
  }
  return out
}
/** 显示文案：「第 x/y 页 · 显示 a–b / 共 M 条」；M 为当前筛选后的 rows 总数 */
function marketPageSummary(totalRows, page = 1, size = MARKET_PAGE_SIZE) {
  const total = Math.max(0, Math.floor(Number(totalRows) || 0))
  const s = Math.max(1, Math.floor(Number(size) || MARKET_PAGE_SIZE))
  const tp = marketPageCount(total, s)
  const p = marketPageClamp(page, tp)
  const start = total ? (p - 1) * s + 1 : 0
  const end = total ? Math.min(total, p * s) : 0
  return `第 ${p}/${tp} 页 · 显示 ${start}–${end} / 共 ${total} 条`
}

/**
 * 008（002 §2.3 ⑦-2）：批量更新结果分类与文案（纯函数，可单测）。
 *
 * 只基于后端既有字段：`ok / reason / skipped / confirm / message / warnings`，
 * 以及更新后那一次 `extensions.get` 的 `loadErrors / rows[].serviceState`。
 * 不等待、不轮询、不伪造 MCP 启动失败（DSH 管子进程，宿主无同步启动回调）。
 */
function describeUpdateReason(row) {
  if (!row || typeof row !== 'object') return '未更新'
  const reason = String(row.reason || '')
  const skipped = String(row.skipped || '')
  if (reason === 'needs_tier_confirm' || reason === 'tier-confirm'
    || skipped === 'tier-confirm' || row.confirm === 'type-name') return '需逐条确认'
  if (reason === 'needs_scope_confirm') return '需权限确认'
  if (reason === 'gate_failed' || reason === 'strict_required') return '严格模式缺必填'
  if (reason === 'verify_failed') return '清单校验未通过'
  return String(row.message || reason || '未更新')
}
/** 把 `extensions.get` 响应裁成健康快照（只保留结果区判断所需的两项） */
function extHealthSnap(fresh) {
  if (!fresh || fresh.ok === false) return null
  return {
    rows: Array.isArray(fresh.rows) ? fresh.rows : [],
    loadErrors: Array.isArray(fresh.loadErrors) ? fresh.loadErrors : [],
  }
}
/** 本次更新成功的 id 在健康快照里的加载/预热失败原因；没命中返回空串 */
function updateLoadFailureOf(health, id) {
  const key = String(id || '')
  if (!key || !health || typeof health !== 'object') return ''
  const errs = Array.isArray(health.loadErrors) ? health.loadErrors : []
  const hit = errs.find((e) => e && String(e.id) === key)
  if (hit) return String(hit.reason || '加载/预热失败')
  const rows = Array.isArray(health.rows) ? health.rows : []
  const row = rows.find((r) => r && String(r.id) === key)
  const svc = row?.serviceState
  if (svc && typeof svc === 'object' && svc.state === 'broken') {
    return String(svc.reason || '加载/预热失败')
  }
  return ''
}
function classifyUpdateResults(results, health) {
  const list = Array.isArray(results) ? results : []
  const out: any[] = []
  for (const x of list) {
    if (!x || typeof x !== 'object') continue
    const id = String(x.id || '')
    const name = String(x.name || x.id || '')
    if (x.ok !== true) {
      const tier = x.skipped === 'tier-confirm' || x.confirm === 'type-name'
      out.push({ kind: tier ? 'confirm' : 'unupdated', id, name, text: describeUpdateReason(x), row: x })
      continue
    }
    /** pin 等 `skipped` 行只是跳过，不算本次更新，也不进结果区 */
    if (x.skipped !== undefined) continue
    const broken = updateLoadFailureOf(health, id)
    if (broken) {
      out.push({ kind: 'load_failed', id, name, text: `已更新，但加载/预热失败：${broken}`, row: x })
      continue
    }
    const warnings = Array.isArray(x.warnings)
      ? x.warnings.filter((w) => (typeof w === 'string' ? w.trim() !== '' : Boolean(w)))
      : []
    if (warnings.length) {
      out.push({
        kind: 'warning', id, name,
        text: `已更新，但有 ${warnings.length} 项警告：${String(warnings[0])}`,
        row: x,
      })
    }
  }
  return out
}

export { MARKET_PAGE_SIZE, classifyUpdateResults, clearMarketProgressTimer, describeUpdateReason, extHealthSnap, loadMarketList, marketPageClamp, marketPageCount, marketPageNumbers, marketPageSlice, marketPageSummary, scheduleMarketProgressClear }
