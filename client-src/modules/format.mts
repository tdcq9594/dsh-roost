const ago = (t) => {
  if (!t) return '—'
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (s < 60) return s + ' 秒前'
  if (s < 3600) return Math.round(s / 60) + ' 分钟前'
  if (s < 86400) return Math.round(s / 3600) + ' 小时前'
  return Math.round(s / 86400) + ' 天前'
}

/**
 * 投递状态的中文名。
 *
 * 只有 `waiting`（还在等）和四个终态会落进 `delivery.json`——
 * `src/delivery.js` 的 `nextState` 把 `pending` / `audited` 都归成
 * `waiting`。所以这里不列那两个，免得读的人以为中间态会被存下来。
 *
 * 「没发出去」和「不确定」的区别是这一页最要讲清楚的事：
 * 前者可以再发一次，后者重发会让对方收到两条。
 */
const DELIV_STATE = {
  waiting: '等结果',
  sent: '送到了',
  failed: '没发出去',
  unknown: '不确定',
  gone: '查不到了',
}

/** 时间戳 → 本地日期（日记和图谱都按天看，别显示 ISO 串） */
const dayOf = (t) => {
  if (!t) return '—'
  const d = new Date(t)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export { DELIV_STATE, ago, dayOf }
