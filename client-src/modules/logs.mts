import { resourceNotice, useOnce } from './resources.mjs'
import { get } from './requests.mjs'
import { h, useState, useRef, useEffect, useCallback } from './runtime.mjs'
import { Dropdown, Sec } from './controls.mjs'

// 仅在概览和排障页轮询。每次进入页面新建请求键，离开时立即作废。
function usePanelLogs(tab) {
  const [logs, setLogs] = useState(null)
  const [logError, setLogError] = useState('')
  const [logBusy, setLogBusy] = useState(false)
  const [logAuto, setLogAuto] = useState(() => {
    try { return localStorage.getItem('roost.logs.auto') !== '0' } catch { return true }
  })
  const active = useRef(null)
  const once = useOnce()
  const refreshLogs = useCallback(() => {
    const key = active.current
    if (!key) return
    return once(key, async () => {
      if (active.current !== key) return
      setLogBusy(true)
      try {
        const r = await get('/logs')
        if (active.current !== key) return
        if (r.ok === false || r.httpStatus >= 400 || !Array.isArray(r.entries)) {
          setLogError(String(r.message || '没有收到日志列表'))
          return
        }
        setLogError('')
        setLogs(r.entries)
      } finally {
        if (active.current === key) setLogBusy(false)
      }
    })
  }, [once])

  useEffect(() => {
    if (tab !== 'overview' && tab !== 'logs') return
    active.current = Symbol('logs')
    refreshLogs()
    return () => { active.current = null }
  }, [tab, refreshLogs])
  useEffect(() => {
    if (!logAuto) return
    if (tab !== 'overview' && tab !== 'logs') return
    const t = setInterval(refreshLogs, 3000)
    return () => clearInterval(t)
  }, [tab, logAuto, refreshLogs])

  return { logs, logError, logBusy, logAuto, setLogAuto, refreshLogs }
}

/**
 * 排障页（5.2）：日志筛选 + 自动刷新开关。
 *
 * 以前只能一屏 400 条全看，出问题时真正的 error 埋在几十条 info 里。
 * 级别与模块都在前端筛（日志最多 400 条，全量已在内存），不额外打接口。
 */
function LogsTab({ logs, auto = true, onToggleAuto, onReload, logError = '', logBusy = false }) {
  const [lv, setLv] = useState('')
  const [area, setArea] = useState('')
  const tone = (x) => (x === 'error' ? 'var(--bad)' : x === 'warn' ? 'var(--warn)' : 'var(--ok)')
  const all = Array.isArray(logs) ? logs : []
  const areas = [...new Set(all.map((e) => e.area).filter(Boolean))].sort()
  const shown = all.filter((e) => (!lv || e.level === lv) && (!area || e.area === area))

  return h(Sec, {
    n: '01', title: '最近的动静',
    right: h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
      h(Dropdown, {
        className: 'roost-input', title: '按级别筛', style: { width: 'auto', padding: '2px 6px', fontSize: 11.5 },
        value: lv, onChange: (e) => setLv(e.target.value),
      },
        h('option', { value: '' }, '全部级别'),
        h('option', { value: 'debug' }, '调试'),
        h('option', { value: 'info' }, '信息'),
        h('option', { value: 'warn' }, '警告'),
        h('option', { value: 'error' }, '错误')),
      h(Dropdown, {
        className: 'roost-input', title: '按模块筛', style: { width: 'auto', padding: '2px 6px', fontSize: 11.5 },
        value: area, onChange: (e) => setArea(e.target.value),
      },
        h('option', { value: '' }, '全部模块'),
        areas.map((a) => h('option', { key: a, value: a }, a))),
      h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5 } },
        h('input', {
          type: 'checkbox', checked: auto !== false,
          onChange: (e) => onToggleAuto?.(Boolean(e.target.checked)),
        }), '自动刷新'),
      h('button', { type: 'button', className: 'roost-btn', disabled: logBusy, onClick: () => onReload?.() }, logBusy ? '刷新中…' : '刷新')),
  },
    logError ? resourceNotice('日志', logError + (all.length ? '（下方保留上次结果）' : ''), onReload, logBusy) : null,
    logs === null || (logError && !all.length)
      ? logError ? null : resourceNotice('日志', '', onReload)
      : shown.length === 0
        ? h('div', { className: 'roost-empty', role: 'status' },
            lv || area ? '当前筛选下没有日志' : '还没有日志。可开启自动刷新或稍后再试。',
            lv || area ? h('button', {
              type: 'button', className: 'roost-btn', onClick: () => { setLv(''); setArea('') },
            }, '清除筛选') : null)
        : h('div', { className: 'roost-list roost-scroll' },
            h('div', { className: 'roost-note', style: { margin: '0 0 6px' } },
              `显示 ${shown.length} / ${all.length} 条` + (auto === false ? ' · 自动刷新已关' : ' · 每 3 秒刷新')),
            shown.slice().reverse().map((e, i) =>
              h('div', { key: i, className: 'roost-item' },
                h('span', { className: 'd' }, e.time),
                h('span', { style: { flex: '0 0 4px', height: 4, borderRadius: 2, background: tone(e.level), marginTop: 7 } }),
                h('span', { className: 't', style: { opacity: e.level === 'error' ? 1 : 0.86 } },
                  e.area ? h('span', { className: 'roost-muted', style: { fontSize: 10.5, marginRight: 6 } }, `[${e.area}]`) : null,
                  e.text),
              ),
            ),
          ),
  )
}

/**
 * A1 审计查询：对齐 Hindsight `/audit-logs` 的「谁在什么时候动了什么」。
 * 和上面的应用日志分开——那份是排查流程，这份是追责台账（白名单字段）。
 * 只读、按需拉，默认不查（打开排障页不该顺手翻审计）。
 */
function AuditPanel({ quick }) {
  const [op, setOp] = useState('')
  const [limit, setLimit] = useState(50)
  const [rows, setRows] = useState(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const load = async () => {
    setBusy(true)
    try {
      const r = await quick('audit.query', { op: op.trim(), limit: Number(limit) || 50 })
      setErr(r?.ok === false ? (r.message || '审计读取失败') : '')
      setRows(r?.ok === false ? [] : r)
    } catch (e) {
      setErr(e.message)
      setRows([])
    } finally {
      setBusy(false)
    }
  }
  /** 不参与编号（和记忆页的「记忆星图」同范式）：编号只给主流程，01 仍归「最近的动静」 */
  return h(Sec, { title: '操作审计', right: h('button', {
    type: 'button', className: 'roost-btn', disabled: busy, onClick: load,
  }, busy ? '查…' : '查询') },
    h('div', { className: 'roost-note', style: { marginBottom: 8 } },
      '只记面板写操作的时间、操作名、会话与身份摘要，**不记参数内容**。查自己不写日志（免自污染）。'),
    h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 } },
      h('input', {
        className: 'roost-input', placeholder: '操作名，如 memory.clear（留空=全部）',
        value: op, onChange: (e) => setOp(e.target.value), style: { flex: '1 1 200px' },
      }),
      h(Dropdown, {
        className: 'roost-input', value: limit, onChange: (e) => setLimit(Number(e.target.value)), style: { width: 'auto' },
      }, [20, 50, 100, 200].map((n) => h('option', { key: n, value: n }, `${n} 条`)))),
    err
      ? h('div', { className: 'roost-note', style: { color: 'var(--bad)' } }, err)
      : !rows
        ? h('div', { className: 'roost-empty' }, '点「查询」看最近的审计记录')
        : rows.rows?.length === 0
          ? h('div', { className: 'roost-empty' }, '还没有审计记录')
          : h('div', { className: 'roost-list roost-scroll' },
              h('div', { className: 'roost-note', style: { margin: '0 0 6px' } },
                `窗口内 ${rows.rows.length} / ${rows.total} 条` + (rows.truncated ? ' · 只扫了最近 256 KB，更早的看不到' : '')),
              rows.rows.map((r, i) => h('div', { key: i, className: 'roost-item' },
                h('span', { className: 'd' }, r.at ? new Date(r.at).toLocaleString() : ''),
                h('span', { className: 't' },
                  h('span', { style: { fontWeight: 600 } }, r.op || '?'),
                  r.chatId ? h('span', { className: 'roost-muted' }, ` · ${r.chatId}`) : null,
                  r.peer ? h('span', { className: 'roost-muted' }, ` · ${r.peer}${r.peerId ? ':' + r.peerId : ''}`) : null,
                  r.note ? h('span', { className: 'roost-muted' }, ` · ${r.note}`) : null))))
  )
}

export { AuditPanel, LogsTab, usePanelLogs }
