import { h } from './runtime.mjs'

/* ---------------- 用量图形化（193 · U65-3） ----------------
   纯函数 + 无状态组件，全部 Node 可直测（不依赖 DOM）。
   ContextTab 的 8 个来源标签也引用这里这一份，避免两处漂移。 */

const USAGE_SOURCE_LABELS: Record<string, string> = {
  chat: '主对话',
  review: '发送前审核',
  system: '系统',
  proactive: '主动',
  background: '后台整理',
  'ext-llm': '扩展直调',
  other: '其它',
  unknown: '未分来源（旧数据）',
}
const USAGE_RANGES = [7, 30, 90]
const USAGE_SLICE_DEFS = [
  { key: 'uncached', label: '未缓存输入', color: '#3b82f6' },
  { key: 'cacheRead', label: '缓存读取', color: '#14b8a6' },
  { key: 'cacheWrite', label: '缓存写入', color: '#f59e0b' },
  { key: 'output', label: '模型输出', color: '#8b5cf6' },
]
/** 非负有限数；非法/缺失/负数一律按 0（与后端 normalizeBucket 同态度） */
const usageNum = (x: any) => {
  const n = Number(x)
  return Number.isFinite(n) && n > 0 ? n : 0
}
const usageFmtNum = (v: any) => {
  const n = Number(v)
  if (!Number.isFinite(n)) return '—'
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M`
    : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}
const usagePctText = (v: any, total: any) => {
  if (!Number.isFinite(v) || !Number.isFinite(total)) return '—'
  if (!(total > 0) || !(v > 0)) return '—'
  const p = v / total * 100
  return p < 0.1 ? '<0.1%' : `${p.toFixed(1)}%`
}
const usageBucketSums = (days: any) => {
  const out = { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, turns: 0 }
  const list = Array.isArray(days) ? days : []
  for (const d of list) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) continue
    out.uncached += usageNum(d.uncached)
    out.cacheRead += usageNum(d.cacheRead)
    out.cacheWrite += usageNum(d.cacheWrite)
    out.output += usageNum(d.output)
    out.turns += usageNum(d.turns)
  }
  return out
}
/** 取末尾 range 天；非法范围回退 7；缺 days/非数组 → []；非对象天桶忽略 */
const usageSliceDays = (usage: any, range: any) => {
  const r = Number(range)
  const n = USAGE_RANGES.includes(r) ? r : 7
  const raw = usage && typeof usage === 'object' && Array.isArray(usage.days) ? usage.days : []
  return raw.filter((d: any) => d && typeof d === 'object' && !Array.isArray(d)).slice(-n)
}
/** 按天序列：{ day, total, turns, 四类 token, costYuan, costPriced }；空天为 0 */
const usageSeriesOf = (usage: any, range: any) => usageSliceDays(usage, range).map((d: any) => {
  const uncached = usageNum(d.uncached)
  const cacheRead = usageNum(d.cacheRead)
  const cacheWrite = usageNum(d.cacheWrite)
  const output = usageNum(d.output)
  const cost = d.cost && typeof d.cost === 'object' && !Array.isArray(d.cost) ? d.cost : null
  const costPriced = Boolean(cost && cost.priced === true)
  return {
    day: d.day == null ? '' : String(d.day),
    total: uncached + cacheRead + cacheWrite + output,
    turns: usageNum(d.turns),
    uncached, cacheRead, cacheWrite, output,
    costYuan: costPriced ? Number((Number(cost!.yuan) || 0).toFixed(2)) : null,
    costPriced,
  }
})
/** 区间合计：billed=cacheRead 分母三桶；命中率与后端 same 一位小数；分母 0 → null；无价不出 ¥ */
const usageTotalsOf = (days: any) => {
  const s = usageBucketSums(days)
  const list = Array.isArray(days) ? days : []
  let costSum = 0
  let costPriced = false
  let unpricedTokens = 0
  for (const d of list) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) continue
    const c = d.cost && typeof d.cost === 'object' && !Array.isArray(d.cost) ? d.cost : null
    if (!c) continue
    if (c.priced === true) {
      costPriced = true
      costSum += Number(c.yuan) || 0
    }
    unpricedTokens += usageNum(c.unpricedTokens)
  }
  const total = s.uncached + s.cacheRead + s.cacheWrite + s.output
  const billed = s.uncached + s.cacheRead + s.cacheWrite
  return {
    total,
    turns: s.turns,
    billed,
    cacheHit: billed ? Number(((s.cacheRead / billed) * 100).toFixed(1)) : null,
    costYuan: costPriced ? Number(costSum.toFixed(2)) : null,
    costPriced,
    unpricedTokens,
  }
}
/** 四桶构成：{key,label,value,pct,color}；合计 0 时 pct 显 '—' */
const usageSlices = (days: any) => {
  const s = usageBucketSums(days)
  const total = s.uncached + s.cacheRead + s.cacheWrite + s.output
  return USAGE_SLICE_DEFS.map((def) => {
    const value = (s as any)[def.key] || 0
    return { key: def.key, label: def.label, value, pct: usagePctText(value, total), color: def.color }
  })
}
/** 来源份额：逐日 sources 累加 token（只有 token，无金额），降序；残差落 unknown；
    缺失/旧数据（没有任何合法来源明细）→ []；非法键忽略 */
const usageSourceShares = (days: any) => {
  const list = Array.isArray(days) ? days : []
  const acc: Record<string, number> = Object.create(null)
  const firstSeen: Record<string, number> = Object.create(null)
  let hasSource = false
  let seq = 0
  let totalTokens = 0
  let residual = 0
  for (const d of list) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) continue
    const daySum = usageBucketSums([d])
    const dayTotal = daySum.uncached + daySum.cacheRead + daySum.cacheWrite + daySum.output
    let daySrc = 0
    const srcs = d.sources && typeof d.sources === 'object' && !Array.isArray(d.sources) ? d.sources : null
    if (srcs) {
      for (const [k, v] of Object.entries<any>(srcs)) {
        if (!Object.prototype.hasOwnProperty.call(USAGE_SOURCE_LABELS, k)) continue
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue
        hasSource = true
        const sv = usageBucketSums([v])
        const tk = sv.uncached + sv.cacheRead + sv.cacheWrite + sv.output
        if (!(k in acc)) { acc[k] = 0; firstSeen[k] = seq++ }
        acc[k] += tk
        daySrc += tk
      }
    }
    totalTokens += Math.max(dayTotal, daySrc)
    const r = dayTotal - daySrc
    if (r > 0) residual += r
  }
  if (!hasSource) return []
  if (residual > 0) {
    if (!('unknown' in acc)) firstSeen.unknown = seq++
    acc.unknown = (acc.unknown || 0) + residual
  }
  return Object.keys(acc)
    .filter((k) => acc[k] > 0)
    .sort((a, b) => (acc[b] - acc[a]) || ((firstSeen[a] ?? 0) - (firstSeen[b] ?? 0)))
    .map((k) => ({
      key: k,
      label: USAGE_SOURCE_LABELS[k] || k,
      tokens: acc[k],
      pct: usagePctText(acc[k], totalTokens),
    }))
}
/** 占比条前 5 + 「其它」聚合（守恒：总和 === 全量） */
const usageTopWithOther = (items: any[], max = 5) => {
  const list = Array.isArray(items) ? items : []
  if (list.length <= max) return list.slice()
  const head = list.slice(0, max)
  const rest = list.slice(max)
  const tokens = rest.reduce((a, x) => a + usageNum(x.tokens), 0)
  const total = list.reduce((a, x) => a + usageNum(x.tokens), 0)
  let yuan = 0
  let hasYuan = false
  for (const x of rest) {
    if (x && x.yuan != null && Number.isFinite(Number(x.yuan))) {
      hasYuan = true
      yuan += Number(x.yuan)
    }
  }
  return head.concat([{ key: '__other__', label: '其它', tokens, pct: usagePctText(tokens, total), yuan: hasYuan ? Number(yuan.toFixed(2)) : null }])
}
/** 模型份额：优先 usage.byModel（全量含未定价）；无则回退 usage.cost.byModel 并标 pricedOnly；
    '' 显示「未记录模型」；top5 + 其它守恒 */
const usageModelShares = (usage: any) => {
  const u = usage && typeof usage === 'object' ? usage : {}
  const byModel = u.byModel && typeof u.byModel === 'object' && !Array.isArray(u.byModel) ? u.byModel : null
  const cost = u.cost && typeof u.cost === 'object' && !Array.isArray(u.cost) ? u.cost : null
  const costBy = cost && cost.byModel && typeof cost.byModel === 'object' && !Array.isArray(cost.byModel)
    ? cost.byModel : null
  let rows: any[] = []
  let i = 0
  if (byModel) {
    for (const [mk, mv] of Object.entries<any>(byModel)) {
      if (!mv || typeof mv !== 'object' || Array.isArray(mv)) continue
      let tokens = Number(mv.tokens)
      if (!Number.isFinite(tokens) || tokens <= 0) {
        tokens = usageNum(mv.uncached) + usageNum(mv.cacheRead) + usageNum(mv.cacheWrite) + usageNum(mv.output)
      }
      if (!(tokens > 0)) continue
      const c = costBy && Object.prototype.hasOwnProperty.call(costBy, mk) ? costBy[mk] : null
      const cy = c && c.yuan != null && Number.isFinite(Number(c.yuan)) ? Number(c.yuan) : null
      rows.push({ key: mk, label: mk === '' ? '未记录模型' : mk, tokens, yuan: cy, i: i++ })
    }
  }
  let pricedOnly = false
  if (!rows.length && costBy) {
    pricedOnly = true
    for (const [mk, mv] of Object.entries<any>(costBy)) {
      if (!mv || typeof mv !== 'object' || Array.isArray(mv)) continue
      const tokens = usageNum(mv.tokens)
      if (!(tokens > 0)) continue
      rows.push({
        key: mk,
        label: mk === '' ? '未记录模型' : mk,
        tokens,
        yuan: mv.yuan != null && Number.isFinite(Number(mv.yuan)) ? Number(mv.yuan) : 0,
        i: i++,
      })
    }
  }
  if (!rows.length) pricedOnly = false
  rows.sort((a, b) => (b.tokens - a.tokens) || (a.i - b.i))
  const total = rows.reduce((a, x) => a + usageNum(x.tokens), 0)
  const items = rows.map((x) => ({
    key: x.key,
    label: x.label,
    tokens: x.tokens,
    pct: usagePctText(x.tokens, total),
    yuan: x.yuan,
  }))
  const out: any = usageTopWithOther(items, 5).map((x: any) => ({
    key: x.key,
    label: x.label,
    tokens: x.tokens,
    pct: x.pct,
    yuan: x.yuan == null ? null : Number(x.yuan.toFixed(2)),
  }))
  out.pricedOnly = pricedOnly
  return out
}
/** 表格回退行：日期 / 四类 token / 合计 / 轮次 / 可选金额（costYuan=null 不显示 ¥） */
const usageTableRows = (days: any) => {
  const list = Array.isArray(days) ? days : []
  return list.filter((d) => d && typeof d === 'object' && !Array.isArray(d)).map((d: any) => {
    const uncached = usageNum(d.uncached)
    const cacheRead = usageNum(d.cacheRead)
    const cacheWrite = usageNum(d.cacheWrite)
    const output = usageNum(d.output)
    const cost = d.cost && typeof d.cost === 'object' && !Array.isArray(d.cost) ? d.cost : null
    const costPriced = Boolean(cost && cost.priced === true)
    return {
      day: d.day == null ? '' : String(d.day),
      uncached, cacheRead, cacheWrite, output,
      total: uncached + cacheRead + cacheWrite + output,
      turns: usageNum(d.turns),
      costYuan: costPriced ? Number((Number(cost!.yuan) || 0).toFixed(2)) : null,
    }
  })
}

/** 可访问数据表回退：<details> 里每天一行，读屏/复制都能拿到完整数字 */
const UsageTableFallback = ({ rows, label }: any = {}) => {
  const list = Array.isArray(rows) ? rows : []
  const hasCost = list.some((r) => r && r.costYuan != null)
  const th = (t: string) => h('th', { scope: 'col' }, t)
  return h('details', { className: 'usage-table' },
    h('summary', null, '查看数据表（可读屏/复制）'),
    h('table', { 'aria-label': label || '用量数据表' },
      h('thead', null,
        h('tr', null,
          th('日期'), th('未缓存输入'), th('缓存读取'), th('缓存写入'), th('模型输出'),
          th('合计'), th('轮次'), hasCost ? th('金额') : null),
      ),
      h('tbody', null,
        list.map((r, i) => h('tr', { key: r?.day || i },
          h('td', null, r?.day || '—'),
          h('td', null, usageFmtNum(r?.uncached || 0)),
          h('td', null, usageFmtNum(r?.cacheRead || 0)),
          h('td', null, usageFmtNum(r?.cacheWrite || 0)),
          h('td', null, usageFmtNum(r?.output || 0)),
          h('td', null, usageFmtNum(r?.total || 0)),
          h('td', null, String(r?.turns || 0)),
          hasCost ? h('td', null, r?.costYuan == null ? '—' : `¥${Number(r.costYuan).toFixed(2)}`) : null,
        )),
      ),
    ),
  )
}

/** 趋势图：范围按钮组 + CSS 柱图（role=img 每根柱可读）+ 数据表回退 */
const UsageTrendChart = ({ series, rows, range, onRange }: any = {}) => {
  const list = Array.isArray(series) ? series : []
  const active = USAGE_RANGES.includes(Number(range)) ? Number(range) : 7
  const total = list.reduce((a, s) => a + usageNum(s?.total), 0)
  const max = Math.max(1, ...list.map((s) => usageNum(s?.total)))
  const buttons = h('div', { className: 'usage-range', role: 'group', 'aria-label': '用量时间范围' },
    USAGE_RANGES.map((r) => h('button', {
      key: r, type: 'button', className: 'usage-range-btn',
      'aria-pressed': r === active ? 'true' : 'false',
      'data-on': r === active ? '1' : '0',
      onClick: () => { if (typeof onRange === 'function') onRange(r) },
    }, `${r} 天`)),
  )
  const tableRows = Array.isArray(rows) ? rows : list.map((s: any) => ({
    day: s?.day, uncached: s?.uncached, cacheRead: s?.cacheRead, cacheWrite: s?.cacheWrite,
    output: s?.output, total: s?.total, turns: s?.turns, costYuan: s?.costPriced ? s?.costYuan : null,
  }))
  return h('figure', { className: 'usage-figure', role: 'group', 'aria-label': `用量趋势（近 ${active} 天）` },
    h('div', { className: 'usage-figure-head' },
      h('figcaption', { className: 'usage-figcap' }, `每天用掉的 Token 总量 · 近 ${active} 天`),
      buttons,
    ),
    total > 0
      ? h('div', { className: 'usage-bars', style: { gridTemplateColumns: `repeat(${Math.max(1, list.length)}, minmax(0,1fr))` } },
          list.map((s: any, i: number) => {
            const v = usageNum(s?.total)
            const tip = `${s?.day || ''}：${usageFmtNum(v)} tokens，${Number(s?.turns) || 0} 轮`
              + (s?.costPriced && s?.costYuan != null ? `，¥${Number(s.costYuan).toFixed(2)}` : '')
            return h('div', { key: s?.day || i, className: 'usage-bar', title: tip },
              h('i', {
                role: 'img', 'aria-label': tip,
                style: { height: `${Math.max(2, Math.round(v / max * 100))}%` },
              }),
              list.length <= 7 ? h('span', null, String(s?.day || '').slice(5)) : null,
            )
          }),
        )
      : h('div', { className: 'ov-empty' }, '这段时间还没有用量'),
    total > 0 && list.length > 0
      ? h('div', { className: 'usage-axis' },
          h('span', null, String(list[0]?.day || '').slice(5)),
          list.length > 2 ? h('span', null, String(list[Math.floor((list.length - 1) / 2)]?.day || '').slice(5)) : null,
          list.length > 1 ? h('span', null, String(list[list.length - 1]?.day || '').slice(5)) : null,
        )
      : null,
    h(UsageTableFallback, { rows: tableRows, label: '用量数据表' }),
  )
}

/** 构成图：SVG 环形（role=img + title）+ 四桶图例 + 缓存命中率条 */
const UsageCompositionChart = ({ totals, slices }: any = {}) => {
  const t = totals && typeof totals === 'object' ? totals : {}
  const parts = Array.isArray(slices) ? slices : usageSlices([])
  const total = usageNum(t.total)
  const hit = t.cacheHit == null || !Number.isFinite(Number(t.cacheHit)) ? null : Number(t.cacheHit)
  const aria = `Token 构成，共 ${usageFmtNum(total)} tokens`
  const C = 2 * Math.PI * 38
  let off = 0
  const svg = h('svg', { className: 'ov-donut usage-donut', viewBox: '0 0 100 100', role: 'img', 'aria-label': aria },
    h('title', null, aria),
    h('circle', { cx: 50, cy: 50, r: 38, fill: 'none', stroke: 'var(--field)', 'stroke-width': 12 }),
    total > 0 ? parts.filter((p: any) => usageNum(p?.value) > 0).map((p: any) => {
      const v = usageNum(p.value)
      const len = v / total * C
      const el = h('circle', {
        key: p.key, className: 'ov-seg', cx: 50, cy: 50, r: 38, fill: 'none', stroke: p.color,
        'stroke-width': 12, 'stroke-dasharray': `${len} ${C - len}`,
        'stroke-dashoffset': -off, transform: 'rotate(-90 50 50)',
      }, h('title', null, `${p.label} · ${usageFmtNum(v)} tokens · ${p.pct}`))
      off += len
      return el
    }) : null,
    h('text', {
      x: 50, y: 52, 'text-anchor': 'middle', 'font-size': 12,
      fill: 'var(--dsw-alias-label-primary, inherit)',
    }, usageFmtNum(total)),
  )
  return h('figure', { className: 'usage-figure usage-composition', role: 'group', 'aria-label': 'Token 构成' },
    total > 0
      ? h('div', { className: 'ov-donut-row' },
          svg,
          h('div', { className: 'ov-legend' },
            parts.map((p: any) => h('div', { key: p.key, title: `${p.label} · ${usageFmtNum(p.value)} tokens` },
              h('i', { style: { background: p.color } }),
              h('span', { className: 't' }, p.label),
              h('span', { className: 'v' }, `${usageFmtNum(p.value)} · ${p.pct}`),
            )),
          ),
        )
      : h('div', { className: 'ov-empty' }, '这段时间还没有用量'),
    h('div', { className: 'usage-hit' },
      h('div', { className: 'usage-hit-head' },
        h('span', null, '缓存命中率'),
        h('b', null, hit == null ? '—' : `${hit}%`),
      ),
      h('div', {
        className: 'usage-track', role: 'img',
        'aria-label': `缓存命中率 ${hit == null ? '暂无数据' : `${hit}%`}`,
        title: '缓存读取 ÷（未缓存输入 + 缓存读取 + 缓存写入）',
      }, h('i', { style: { width: `${hit == null ? 0 : Math.max(0, Math.min(100, hit))}%` } })),
    ),
  )
}

/** 横向条：名称 / 轨道 / token / 占比（/ 可选金额） */
const usageHBarRows = (items: any[], showYuan = false) => {
  const list = Array.isArray(items) ? items : []
  const total = list.reduce((a, x) => a + usageNum(x?.tokens), 0)
  return list.map((x: any) => {
    const v = usageNum(x?.tokens)
    const w = total > 0 ? Math.max(0, Math.min(100, v / total * 100)) : 0
    return h('div', { key: x?.key, className: 'usage-hrow' },
      h('span', { className: 'usage-hlabel', title: x?.label }, x?.label),
      h('div', { className: 'usage-track' }, h('i', { style: { width: `${w}%` } })),
      h('span', { className: 'usage-hval' }, usageFmtNum(v)),
      h('span', { className: 'usage-hpct' }, x?.pct || '—'),
      showYuan ? h('span', { className: 'usage-hyuan' }, x?.yuan == null ? '' : `¥${Number(x.yuan).toFixed(2)}`) : null,
    )
  })
}

const UsageSourceChart = ({ shares }: any = {}) => {
  const rows = usageTopWithOther(Array.isArray(shares) ? shares : [], 5)
  const has = rows.length > 0 && rows.some((x: any) => usageNum(x?.tokens) > 0)
  return h('figure', { className: 'usage-figure usage-source', role: 'group', 'aria-label': '来源构成' },
    has ? usageHBarRows(rows) : h('div', { className: 'ov-empty' }, '旧记录没有来源明细'),
  )
}

const UsageModelChart = ({ shares, pricedOnly }: any = {}) => {
  const list = Array.isArray(shares) ? shares : []
  const has = list.some((x: any) => usageNum(x?.tokens) > 0)
  return h('figure', { className: 'usage-figure usage-model', role: 'group', 'aria-label': '模型构成' },
    pricedOnly ? h('div', { className: 'ov-cap usage-priced-note' }, '旧账本只含已定价模型') : null,
    has ? usageHBarRows(list, true) : h('div', { className: 'ov-empty' }, '这段时间还没有模型用量'),
  )
}

export { USAGE_RANGES, USAGE_SOURCE_LABELS, UsageCompositionChart, UsageModelChart, UsageSourceChart, UsageTableFallback, UsageTrendChart, usageModelShares, usageSeriesOf, usageSliceDays, usageSlices, usageSourceShares, usageTableRows, usageTotalsOf }
