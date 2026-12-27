import { h, useCallback, useEffect, useState } from './runtime.mjs'
import { get } from './requests.mjs'
import { Sec } from './controls.mjs'
import { ago } from './format.mjs'

/**
 * 订阅中心（065 · S3）：只读看板 —— 来源 / 功能 / 投递目标。
 *
 * 为什么只读：订阅的增删改都在聊天里完成，面板只负责「现在订阅了什么、
 * 会发到哪儿」。数据两路：`GET /subscriptions/board` 给主体，
 * `GET /subscriptions/targets` 只用来把 roomKey 补成会话名；
 * targets 失败就按空映射降级，不阻塞主体显示。
 */
function SubscriptionsTab() {
  const [board, setBoard] = useState(null)
  const [targets, setTargets] = useState({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [b, t] = await Promise.all([
        get('/subscriptions/board'),
        get('/subscriptions/targets').catch(() => null),
      ])
      if (!b || b.ok === false) {
        setBoard(null)
        setError(String(b?.message || '读取订阅看板失败'))
        return
      }
      const map = {}
      if (t && t.ok !== false && Array.isArray(t.targets)) {
        for (const it of t.targets) {
          if (it && typeof it.roomKey === 'string' && typeof it.label === 'string' && it.label) {
            map[it.roomKey] = it.label
          }
        }
      }
      setBoard(b)
      setTargets(map)
    } catch (e) {
      setBoard(null)
      setError(String(e?.message || e || '读取订阅看板失败'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  /** 目标显示名：targets 的 label 非空优先，否则退回 roomKey 尾部（JSON 数组最后一项）或原串 */
  const targetLabel = (roomKey) => {
    const key = String(roomKey ?? '')
    const hit = targets[key]
    if (hit) return hit
    try {
      const arr = JSON.parse(key)
      if (Array.isArray(arr) && arr.length) return String(arr[arr.length - 1] ?? key)
    } catch {}
    const tail = key.split(/[:/]/).filter(Boolean).pop()
    return tail || key
  }

  const summary = board?.summary || {}
  const sources = Array.isArray(board?.sources) ? board.sources : []

  const featureCard = (f, fi) => {
    const mode = f?.mode === 'one' ? 'one' : 'all'
    const list = Array.isArray(f?.targets) ? f.targets : []
    return h('div', { key: String(f?.id ?? fi), className: 'roost-item', style: { display: 'block', padding: '8px 0' } },
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
        h('span', { className: 't' }, String(f?.name ?? f?.id ?? '')),
        h('span', { className: 'roost-pill' }, mode === 'one' ? '随机选一' : '每次推送'),
        f?.paused ? h('span', { className: 'roost-pill warn' }, '已暂停') : null,
        h('span', { className: 'roost-pill' }, f?.source === 'plan' ? '定制' : '来源默认'),
      ),
      f?.description ? h('div', { className: 'd', style: { marginTop: 4 } }, String(f.description)) : null,
      h('div', { className: 'd', style: { marginTop: 4 } },
        '投递目标：',
        list.length
          ? list.map((k) => h('span', { key: String(k), className: 'roost-pill', style: { marginRight: 4 } }, targetLabel(k)))
          : '—'),
    )
  }

  const sourceCard = (s, si) => {
    const name = String(s?.name ?? s?.id ?? '')
    const hint = String(s?.emptyHint ?? '')
    const features = Array.isArray(s?.features) ? s.features : []
    return h('div', { key: String(s?.id ?? si), className: 'roost-item', style: { display: 'block', padding: '8px 0' } },
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
        h('span', { className: 't' }, name || String(s?.id ?? '')),
        h('span', { className: 'roost-pill' }, `${features.length} 个功能`),
      ),
      hint ? h('div', { className: 'd', style: { marginTop: 4 } }, hint) : null,
      features.length
        ? h('div', { className: 'roost-list' }, features.map(featureCard))
        : h('div', { className: 'roost-empty' }, hint || '还没有功能'),
    )
  }

  return h('div', null,
    h(Sec, {
      n: '01',
      title: '订阅看板',
      right: h('button', {
        type: 'button', className: 'roost-btn', disabled: loading,
        onClick: () => load(),
      }, loading ? '刷新中…' : '刷新'),
    },
      h('div', { className: 'roost-note' },
        '只读看板：订阅的增删改在聊天里完成。这里只展示当前接入的来源、功能与投递目标。'),
      error
        ? h('div', { className: 'roost-empty', style: { color: 'var(--bad, #e5484d)' } },
            '读不到订阅看板：' + error,
            h('button', {
              type: 'button', className: 'roost-btn', style: { marginLeft: 8 },
              disabled: loading, onClick: () => load(),
            }, '重试'))
        : loading && !board
          ? h('div', { className: 'roost-empty' }, '正在读订阅看板…')
          : !board
            ? h('div', { className: 'roost-empty' }, '还没有来源接入')
            : h('div', null,
                h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap', margin: '6px 0 10px' } },
                  h('span', { className: 'roost-pill' }, `来源 ${Math.max(0, Number(summary.sources) || 0)}`),
                  h('span', { className: 'roost-pill' }, `功能 ${Math.max(0, Number(summary.features) || 0)}`),
                  h('span', { className: 'roost-pill' }, `播报 ${Math.max(0, Number(summary.reports) || 0)} 条`),
                  h('span', { className: 'roost-pill' },
                    '最近播报 ' + (summary.lastReportAt ? ago(summary.lastReportAt) : '—')),
                ),
                sources.length
                  ? h('div', { className: 'roost-list' }, sources.map(sourceCard))
                  : h('div', { className: 'roost-empty' }, '还没有来源接入')),
    ),
  )
}

export { SubscriptionsTab }
