import { h, useEffect, useState } from './runtime.mjs'
import { API, get } from './requests.mjs'
import { Dropdown, Sec } from './controls.mjs'

/**
 * 数据库页（266）：列宽 / 单元格样式 / 表格最小宽度抽成纯函数，组件与单测共用。
 * 短列定宽（table-layout: fixed 下按 col 宽渲染，超长省略 + title 悬停看全文）；
 * 长文本列不给 col 宽，由 fixed 表格分剩余宽度，并限制最多 3 行防撑爆行高。
 */
const DB_EPOCH_COLS = ['at', 'first_seen', 'last_seen', 'last_hit', 'valid_from',
  'valid_to', 'keep_until', 'last_access', 'invalid_at']
const DB_LONG_COLS = ['text', 'evidence', 'why', 'aliases_json', 'digest']
const dbIsLongCol = (key) => DB_LONG_COLS.includes(key)
function dbColWidth(key) {
  if (dbIsLongCol(key)) return null
  if (key === 'id') return 128
  if (key === 'chat_id') return 120
  if (DB_EPOCH_COLS.includes(key)) return 104
  if (key === 'day') return 94
  if (key === 'role') return 60
  if (['kind', 'level', 'status'].includes(key)) return 76
  if (['sender', 'name', 'key'].includes(key)) return 100
  return 110
}
/** 长文本 clamp 纯文本样式：不带 td 内边距，挂在内层 div 上时不会把第 4 行漏进 padding 区 */
function dbLongTextStyle() {
  return {
    whiteSpace: 'normal', overflowWrap: 'anywhere', wordBreak: 'break-word', lineHeight: 1.5,
    display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden',
  }
}
function dbCellStyle(key) {
  const base = { padding: '5px 8px', verticalAlign: 'top', fontVariantNumeric: 'tabular-nums' }
  if (dbIsLongCol(key)) return { ...base, ...dbLongTextStyle() }
  return { ...base, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }
}
/** 长文本列按 260 保底；纯短列表格最小宽度就是各短列宽之和 */
function dbTableMinWidth(columns) {
  return (columns || []).reduce((sum, key) => sum + (dbIsLongCol(key) ? 260 : dbColWidth(key)), 0)
}

/**
 * 数据页（031 → 041）：只读浏览两个 SQLite 库。
 *
 * 记忆页给的是**加工结果**（事实 / 摘要 / TopK），这页给的是**原始行**：
 * 日记库是「她记下了哪句话」，图谱库是「她记住了谁、什么关系、什么时候开始的」。
 * 出了问题（记错了 / 记漏了 / 关系不对）能自己核对，不用开终端。
 *
 * 五条硬约束（与宿主 `db-readonly.ts` 同源）：
 *   · 没有写入口，也没有 SQL 输入框——筛选只给结构化条件；
 *   · 库与表都只能从白名单里选（日记库 1 张、图谱库 4 张），前端不发明表名；
 *   · **列头按后端给的 `columns` 渲染**，不写死日记那套：换库换表就换列，
 *     后端加一列这里不用改；
 *   · 列表里正文最多显示 3 行，点开一行再取全文；
 *   · 全文一律当**纯文本**渲染（`h('div', null, text)`），不碰 `innerHTML`。
 */
function DbTab({ toast }) {
  /** 每页固定 50；宿主侧上限 200，这里不给用户调 */
  const PAGE = 50
  const EMPTY = { dayFrom: '', dayTo: '', chatId: '', kind: '', q: '' }
  /** 库只有两个：两段按钮比下拉快，也不会多出一个「空选项」 */
  const DBS = [{ key: 'journal', label: '日记库' }, { key: 'graph', label: '图谱库' }]
  /** 表清单还没到手时先按这个跳，免得切库瞬间查了个空表名 */
  const FIRST_TABLE = { journal: 'journal', graph: 'entity' }
  const [tables, setTables] = useState(null)
  const [db, setDb] = useState('journal')
  const [table, setTable] = useState('journal')
  const [draft, setDraft] = useState(EMPTY)
  const [filters, setFilters] = useState(EMPTY)
  const [data, setData] = useState({
    rows: [], total: 0, limit: PAGE, offset: 0, message: '', columns: [],
  })
  const [openId, setOpenId] = useState('')
  const [detail, setDetail] = useState(null)
  const [busy, setBusy] = useState(false)

  /**
   * 空条件不拼进查询串（后端也会把空串当没填，少传一节省得看日志时分不清）。
   * `db` / `table` **每次都带**：后端缺省是日记库，但面板上切了库就得说清楚，
   * 靠「不传」表达状态迟早会和默认值错位。
   */
  const qsOf = (f, offset, d, t) => {
    const p = new URLSearchParams()
    p.set('db', d)
    p.set('table', t)
    for (const k of ['dayFrom', 'dayTo', 'chatId', 'kind', 'q']) if (f[k]) p.set(k, f[k])
    p.set('limit', String(PAGE))
    p.set('offset', String(offset))
    return p.toString()
  }

  const load = async (f, offset, d = db, t = table) => {
    setBusy(true)
    try {
      const r = await get('/db/query?' + qsOf(f || EMPTY, offset || 0, d, t))
      if (r?.ok === false) {
        setData({ rows: [], total: 0, limit: PAGE, offset: 0, message: r.message || '读库失败', columns: [] })
        return
      }
      setData({
        rows: Array.isArray(r?.rows) ? r.rows : [],
        total: Number(r?.total) || 0,
        limit: Number(r?.limit) || PAGE,
        offset: Number(r?.offset) || 0,
        message: r?.message || '',
        columns: Array.isArray(r?.columns) ? r.columns : [],
      })
    } finally {
      setBusy(false)
    }
  }

  const loadTables = async () => {
    const r = await get('/db/tables')
    setTables({
      list: Array.isArray(r?.tables) ? r.tables : [],
      total: Number(r?.total) || 0,
      message: r?.message || '',
    })
  }

  useEffect(() => { loadTables(); load(EMPTY, 0) }, [])

  /** 当前库里的表（后端每项都带 `db`，这里只按库过滤，不再假设只有日记） */
  const list = tables?.list || []
  const inDb = list.filter((t) => t.db === db)
  const rowsIn = (k) => list.filter((t) => t.db === k).reduce((n, t) => n + (Number(t.rows) || 0), 0)
  /** 表的中文名只为了好认；认不出来的直接显示表名 */
  const TABLE_LABELS = {
    journal: '日记', entity: '实体', episode: '片段', edge: '关系', suppress: '屏蔽',
  }

  /** 换库：表跟着换到该库第一张，条件清空（日记的日期条件套到图谱上没意义） */
  const pickDb = (d) => {
    if (d === db) return
    const first = (list.find((t) => t.db === d) || {}).table || FIRST_TABLE[d] || ''
    setDb(d)
    setTable(first)
    setDraft(EMPTY)
    setFilters(EMPTY)
    setOpenId('')
    setDetail(null)
    load(EMPTY, 0, d, first)
  }

  /** 换表：同理，列头由后端 `columns` 决定，这里不用知道有哪些列 */
  const pickTable = (t) => {
    if (!t || t === table) return
    setTable(t)
    setDraft(EMPTY)
    setFilters(EMPTY)
    setOpenId('')
    setDetail(null)
    load(EMPTY, 0, db, t)
  }

  /**
   * 展开一行：再点一次收起。
   *
   * 全文单独取（`?id=`），不把整页 50 行的正文都拉下来——
   * 一页 50 条 × 4,000 字是几百 KB 的无用负载。
   */
  const openRow = async (id) => {
    if (openId === id) { setOpenId(''); setDetail(null); return }
    setOpenId(id)
    setDetail(null)
    const r = await get('/db/query?db=' + encodeURIComponent(db)
      + '&table=' + encodeURIComponent(table)
      + '&id=' + encodeURIComponent(id))
    if (r?.ok === false) { toast?.(r.message || '这一行打不开'); return }
    setDetail(r?.row || null)
  }

  /**
   * 导出：先 fetch 再看 content-type。
   *
   * 成功是 `text/csv`（带 `Content-Disposition`），失败是 JSON——
   * 这样「还没有日记库」也能用一句人话告诉用户，而不是下载一个装着
   * `{"ok":false}` 的 .csv。
   *
   * 被截断（超过 5,000 行）由响应头 `x-db-truncated` 告知：CSV 里塞不下
   * 元数据，而「只导出 5,000 行」不说清楚，用户会以为库就这么点。
   */
  const exportCsv = async () => {
    setBusy(true)
    try {
      const res = await fetch(API + '/db/export?' + qsOf(filters, 0, db, table))
      const ct = String(res.headers.get('content-type') || '')
      if (ct.includes('json')) {
        const j = await res.json().catch(() => ({}))
        toast?.(j.message || '导出失败')
        return
      }
      const truncated = String(res.headers.get('x-db-truncated') || '') === 'true'
      const total = Number(res.headers.get('x-db-total') || 0)
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = table + '-' + new Date().toISOString().slice(0, 10) + '.csv'
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 2000)
      toast?.(truncated
        ? `已导出前 5,000 行（共 ${total} 行，超出部分未导出）`
        : '已导出当前筛选结果')
    } catch (e) {
      toast?.('导出失败：' + e.message)
    } finally {
      setBusy(false)
    }
  }

  /** 时间列：只到分钟。日记是按天分组看的，秒对用户没意义 */
  const stamp = (at) => new Date(Number(at) || 0).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })

  /**
   * 列头：**只从后端给的 `columns` 来**（041）。这里只负责两件事——
   * 给人话表头、把毫秒列渲染成时间；表里没有的列一律不显示。
   */
  const LABELS = {
    id: 'id', at: '时间', day: '日期', chat_id: '会话', sender: '谁', role: '角色',
    kind: '类型', level: '级别', text: '正文（前 200 字）', digest: '摘要',
    keep_until: '保留到', accessed: '读过', last_access: '上次读', vec_model: '向量',
    event_ids: '来源事件', evidence: '出处', invalid_at: '作废', superseded_by: '被推翻',
    status: '可信度', key: '键', name: '名字', aliases_json: '别名',
    first_seen: '首次', last_seen: '最近', last_hit: '上次命中',
    src_id: '主语 id', rel: '关系', dst_id: '宾语 id', valid_from: '生效',
    valid_to: '失效', episode_id: '片段 id', src_key: '主语', dst_key: '宾语',
    why: '理由', journal_id: '日记 id',
  }
  /** 毫秒时间戳列：渲染成「月-日 时:分」，其余原样显示 */
  const EPOCH_COLS = DB_EPOCH_COLS
  const COLS = (data.columns || []).map((key) => ({ key, label: LABELS[key] || key }))
  const textOfCell = (r, key) => {
    const v = r?.[key]
    if (v === null || v === undefined || v === '') return ''
    return EPOCH_COLS.includes(key) ? stamp(v) : String(v)
  }
  const cell = { padding: '5px 8px', verticalAlign: 'top', fontVariantNumeric: 'tabular-nums' }
  const head = {
    ...cell,
    position: 'sticky',
    top: 0,
    zIndex: 1,
    textAlign: 'left',
    fontWeight: 600,
    background: 'var(--dsw-alias-bg-l1, var(--surface))',
    borderBottom: '1px solid var(--line-soft)',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  }
  const cellOf = (key) => dbCellStyle(key)
  const tableMinWidth = dbTableMinWidth(data.columns)
  const rows = data.rows || []
  const from = rows.length ? data.offset + 1 : 0
  const to = data.offset + rows.length
  const setF = (k) => (e) => setDraft({ ...draft, [k]: e?.target?.value ?? '' })

  /**
   * 展开一行：通用键值视图，**不按日记的字段写死**。
   *
   * 长文本列（`text` / `evidence` / `why`）单独一大块，其余列走键值列表——
   * 这样日记、实体、关系、墓碑共用一套展开，后端加列也不用改这里。
   */
  const detailView = !openId
    ? null
    : !detail
      ? h('div', { className: 'roost-note' }, '读取全文…')
      : h('div', null,
          h('div', { className: 'roost-note' },
            table + ' · id ' + String(detail.id ?? '')),
          ...['text', 'evidence', 'why'].filter((c) => data.columns.includes(c) && detail[c]).map((c) =>
            h('div', { key: c },
              h('div', { className: 'roost-diag-h' }, LABELS[c] || c),
              h('div', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: '6px 0' } },
                String(detail[c])))),
          h('div', null, data.columns
            .filter((c) => !['text', 'evidence', 'why'].includes(c))
            .map((c) => h('div', { key: c, className: 'roost-note' },
              (LABELS[c] || c) + '：'
              + (detail[c] === null || detail[c] === undefined || detail[c] === ''
                ? '—'
                : textOfCell(detail, c))))))

  /** 搜什么要说清楚：图谱的表没有「正文」，写「正文关键词」会让人白搜 */
  const Q_HINT = {
    journal: '正文关键词', episode: '片段正文', entity: '名字 / 键',
    edge: '关系', suppress: '关系 / 理由',
  }

  return h('div', null,
    h(Sec, { n: '01', title: '数据库（只读）' },
      h('div', { className: 'roost-note' },
        '只读：能翻、能筛、能导出，没有写入口，也不能输入 SQL。'
        + '列表里正文最多显示 3 行，点开一行看全文。',
        tables
          ? h('span', null, '　共 ' + (tables.list.length || 0) + ' 张表、' + (tables.total || 0) + ' 行')
          : null),
      /** 库切换：只有两个值，两段按钮比下拉少一次点击 */
      h('div', { className: 'ov-filter db-lib-bar', style: { marginBottom: 4 } },
        DBS.map((d) => h('button', {
          key: d.key,
          type: 'button',
          className: 'roost-btn' + (db === d.key ? ' roost-primary' : ''),
          disabled: busy,
          onClick: () => pickDb(d.key),
        }, d.label + (tables ? `（${rowsIn(d.key)} 行）` : ''))),
        /** 表下拉随库变；表名后面带行数，一眼能看出哪张有数据 */
        inDb.length
          ? h(Dropdown, {
              className: 'roost-input', value: table, disabled: busy,
              title: '选表', 'aria-label': '表',
              wrapperStyle: { width: 220, maxWidth: '100%', flex: '0 1 220' },
              onChange: (e) => pickTable(e?.target?.value ?? ''),
            }, inDb.map((t) => h('option', { key: t.table, value: t.table },
              (TABLE_LABELS[t.table] || t.table) + '（' + t.rows + ' 行）')))
          : null),
      tables && tables.message ? h('div', { className: 'roost-empty' }, tables.message) : null,
      h('div', { className: 'ov-filter db-filter-bar' },
        h('input', {
          className: 'roost-input ov-search', type: 'search',
          placeholder: Q_HINT[table] || '关键词',
          value: draft.q, onChange: setF('q'), 'aria-label': '关键词',
        }),
        h('input', {
          className: 'roost-input db-date', type: 'date', value: draft.dayFrom,
          onChange: setF('dayFrom'), 'aria-label': '起始日期', title: '起始日期（含）',
        }),
        h('input', {
          className: 'roost-input db-date', type: 'date', value: draft.dayTo,
          onChange: setF('dayTo'), 'aria-label': '结束日期', title: '结束日期（含）',
        }),
        h('input', {
          className: 'roost-input db-chat-id', type: 'text', placeholder: '会话 chat_id',
          value: draft.chatId, onChange: setF('chatId'), 'aria-label': '会话',
        }),
        /** `kind` 只有日记和实体有：别的表不显示这个框，免得筛出 400 */
        data.columns.includes('kind')
          ? h('input', {
              className: 'roost-input db-kind', type: 'text', placeholder: '类型 kind',
              value: draft.kind, onChange: setF('kind'), 'aria-label': '类型',
            })
          : null,
        h('button', {
          type: 'button', className: 'roost-btn roost-primary', disabled: busy,
          onClick: () => {
            setFilters(draft)
            setOpenId('')
            setDetail(null)
            load(draft, 0)
          },
        }, '筛选'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: busy,
          onClick: () => {
            setDraft(EMPTY)
            setFilters(EMPTY)
            setOpenId('')
            setDetail(null)
            load(EMPTY, 0)
          },
        }, '清空'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: busy, onClick: exportCsv,
        }, '导出 CSV')),
      data.message ? h('div', { className: 'roost-empty' }, data.message) : null,
      rows.length
        ? h('div', {
            style: {
              maxHeight: 460, overflow: 'auto',
              border: '1px solid var(--line-soft)', borderRadius: 8,
            },
          },
            h('table', {
              style: {
                width: '100%', minWidth: tableMinWidth, tableLayout: 'fixed',
                borderCollapse: 'collapse', fontSize: 12,
              },
            },
              h('colgroup', null, COLS.map((c) => {
                const w = dbColWidth(c.key)
                return h('col', { key: c.key, style: w ? { width: w } : undefined })
              })),
              h('thead', null, h('tr', null, COLS.map((c) =>
                h('th', { key: c.key, style: head, title: c.label }, c.label)))),
              h('tbody', null, rows.map((r, i) => {
                const isOpen = openId === r.id
                return [
                  h('tr', {
                    key: r.id,
                    onClick: () => openRow(r.id),
                    style: {
                      cursor: 'pointer',
                      /** 斑马纹用行内样式：这一页不加 CSS，免得和主题变量打架 */
                      background: i % 2 ? 'transparent' : 'color-mix(in srgb, currentColor 4%, transparent)',
                    },
                  }, COLS.map((c) => {
                    const text = textOfCell(r, c.key)
                    /** 长文本列的 3 行 clamp 放内层 div 上，td 自身保持 table-cell 语义 */
                    const long = dbIsLongCol(c.key)
                    return h('td', {
                      key: c.key, style: long ? { ...cell, overflow: 'hidden' } : cellOf(c.key),
                      title: text ? text : undefined,
                    }, long && text ? h('div', { style: dbLongTextStyle() }, text) : text)
                  })),
                  isOpen
                    ? h('tr', { key: r.id + ':detail' },
                        h('td', {
                          colSpan: COLS.length,
                          style: { ...cell, background: 'var(--roost-card-fill)', borderTop: '1px solid var(--line-soft)' },
                        }, detailView))
                    : null,
                ]
              }))))
        : h('div', { className: 'roost-empty' },
            /** 首屏还没拿到表清单时别急着说「没有记录」——那会让人以为库是空的 */
            tables === null
              ? '读取中…'
              : (!inDb.length
                ? '这个库里还没有表（库可能还没建）'
                : (data.total ? '这一页没有记录' : '这个筛选下没有记录'))),
      h('div', { className: 'ov-filter', style: { marginTop: 8 } },
        h('button', {
          type: 'button', className: 'roost-btn', disabled: busy || data.offset <= 0,
          onClick: () => load(filters, Math.max(0, data.offset - PAGE)),
        }, '上一页'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: busy || data.offset + rows.length >= data.total,
          onClick: () => load(filters, data.offset + PAGE),
        }, '下一页'),
        h('span', { className: 'roost-note', style: { margin: 0 } },
          `第 ${from}–${to} 行 / 共 ${data.total} 行`)),
    ),
    h('div', { className: 'roost-note' },
      '写操作（记一条、改一条、删一条）这里一个都没有：日记与图谱的写入只走她说话那条路。'
      + '库里没有表或打不开时，这一页只给一句提示，不影响别的页。'),
  )
}

export { DbTab, dbCellStyle, dbColWidth, dbLongTextStyle, dbTableMinWidth }
