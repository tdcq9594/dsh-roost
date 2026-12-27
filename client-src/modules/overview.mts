import { resourceNotice } from './resources.mjs'
import { h, useEffect, useState } from './runtime.mjs'
import { get, post } from './requests.mjs'
import { UsageCompositionChart, UsageModelChart, UsageSourceChart, UsageTrendChart, usageModelShares, usageSeriesOf, usageSliceDays, usageSlices, usageSourceShares, usageTableRows, usageTotalsOf } from './usage.mjs'
import { Banner, Stat, UpdateBanner, portView } from './summary-ui.mjs'
import { Dropdown, Sec } from './controls.mjs'
import { ago } from './format.mjs'

function OverviewTab({ st, setupSt, statusErr = '', toast, reload, busy, onGo, logs, logError = '', logBusy = false, refreshLogs = null }) {
  /** 「重新打开向导」按钮的忙碌态，和外面的 busy（自测）分开 */
  const [wizardBusy, setWizardBusy] = useState(false)
  const reopenWizard = async () => {
    setWizardBusy(true)
    try {
      const r = await post('/setup/wizard/reopen', {})
      toast(r?.ok === false ? (r.message || '没打开') : '向导已重新打开')
      reload()
    } finally { setWizardBusy(false) }
  }
  /** 洞察区数据：/usage 按日历天补齐（56 天够画 7 天柱状图 + 8 周活跃度），
   *  /chats 是我们自己创建并持有的 QQ↔DSH 会话清单。
   *  两份都只读 dsh-roost 的账本，不会把宿主 DSH 里手动开的会话算进来。
   *  只在挂载时拉一次，不加定时器；切回概览页会重拉，但两次请求都很轻。 */
  const [usage, setUsage] = useState(null)
  const [usageErr, setUsageErr] = useState(false)
  /** P4：一次拉 90 天，7/30/90 只是本地切片——切换范围不重新请求 */
  const [usageRange, setUsageRange] = useState(7)
  const [myChats, setMyChats] = useState(null)
  useEffect(() => {
    let alive = true
    Promise.all([get('/usage?days=90'), get('/chats')])
      .then(([u, c]) => {
        if (!alive) return
        if (!u || u.ok === false) {
          setUsage(null)
          setUsageErr(true)
        } else {
          setUsage(u)
          setUsageErr(false)
        }
        setMyChats(c && c.ok !== false && Array.isArray(c.chats) ? c.chats : null)
      })
      .catch(() => {
        if (!alive) return
        setUsage(null)
        setUsageErr(true)
      })
    return () => { alive = false }
  }, [])
  /** 会话筛选（对方洞察页下半部分）：搜索 / 群私聊 / 时间范围 / 排序 / 分页 */
  const [qText, setQText] = useState('')
  const [qKind, setQKind] = useState('all')
  const [qRange, setQRange] = useState('all')
  const [qSort, setQSort] = useState('recent')
  const [qPage, setQPage] = useState(0)
  const [starting, setStarting] = useState(false)
  const perms = st?.permissions || {}
  const toolable = ['owner', 'admin', 'member'].filter((k) => perms[k] === 'all')
  const lt = st?.lastTurn
  /** 后端还没重启时这几个字段都不存在，一律给兜底，不能让概览整页白掉 */
  const capsOn = Boolean(st?.capabilitiesEnabled)
  const q = st?.queue || { busy: 0, pending: 0, lanes: 0 }
  const today = st?.today || null
  const tools = st?.qqTools || null
  /** token 只给量级，别在数字格里塞一长串；过了百万就换 M，别写出 1162.5k */
  const tokens = today ? (today.uncached + today.cacheRead + today.cacheWrite + today.output) : 0
  const fmtNum = (v) => {
    const n = Number(v) || 0
    if (!Number.isFinite(n)) return '—'
    return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M`
      : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
  }
  const tokenText = fmtNum(tokens)
  /** 命中率直接用后端 `usage.summary().total.cacheHit`（三个计费桶做分母），
      不在前端另算一遍：自算的两桶口径会和上下文页的「命中率」差出一截。 */
  const cacheHit = today && Number.isFinite(today.cacheHit) ? today.cacheHit : null

  /** 一天的四类 Token 合计。/usage 的 days 是日历天补齐的，空天全是 0 */
  const sumDay = (d) => (Number(d?.uncached) || 0) + (Number(d?.cacheRead) || 0)
    + (Number(d?.cacheWrite) || 0) + (Number(d?.output) || 0)
  const usageDays = Array.isArray(usage?.days) ? usage.days : []
  const last7 = usageDays.slice(-7)
  const heatDays = usageDays.slice(-56)
  /** 193：范围切片与图形数据（全在前端算，切换范围不触发请求） */
  const usageRangeDays = usageSliceDays(usage, usageRange)
  const usageSeries = usageSeriesOf(usage, usageRange)
  const usageTotals = usageTotalsOf(usageRangeDays)
  const usageSliceList = usageSlices(usageRangeDays)
  const usageSources = usageSourceShares(usageRangeDays)
  const usageModels = usageModelShares(usage || {})
  const usageModelPricedOnly = Boolean((usageModels as any).pricedOnly)
  const usageTable = usageTableRows(usageRangeDays)
  /** 3.1：金额。后端已经按峰/谷分别折价；未定价的 token 如实报数量不猜价 */
  const costToday = usageDays.length ? usageDays[usageDays.length - 1]?.cost : null
  const cost7 = last7.reduce((a, d) => a + (Number(d?.cost?.yuan) || 0), 0)
  const unpriced7 = last7.reduce((a, d) => a + (Number(d?.cost?.unpricedTokens) || 0), 0)
  const costText = costToday?.priced ? `¥${Number(costToday.yuan).toFixed(2)}` : null
  const cost7Text = cost7 > 0 ? `近 7 天 ¥${cost7.toFixed(2)}` : ''
  const unpricedText = unpriced7 > 0 ? `未定价 ${fmtNum(unpriced7)} tokens` : ''
  /** 最近一轮的结论：ok 字段缺失是「没读到」，不能当成「失败」报红 */
  const turnWord = !lt ? '本次启动暂无记录'
    : lt.ok === false ? '最近一轮失败'
      : lt.ok ? `回了 ${lt.len ?? 0} 字` : '本轮状态未知'

  /** 占比别用整数百分比：输出只占万分之四，Math.round 会把它显示成 0%，
      看着像没统计。零值留空，非零但不到 0.1% 显示 <0.1%。 */
  const pctText = (v, total) => {
    if (!Number.isFinite(v) || !Number.isFinite(total)) return '—'
    if (!(total > 0) || !(v > 0)) return '—'
    const p = v / total * 100
    return p < 0.1 ? '<0.1%' : `${p.toFixed(1)}%`
  }

  /** 环形图：SVG 描边拼接，不引图表库。parts = [{k, v, c}] */
  const donut = (parts, center, cap, ariaLabel = '') => {
    const total = parts.reduce((a, p) => a + (Number(p.v) || 0), 0)
    const C = 2 * Math.PI * 38
    let off = 0
    return h('div', { className: 'ov-donut-row' },
      h('svg', { className: 'ov-donut', viewBox: '0 0 100 100', role: 'img', 'aria-label': ariaLabel || '构成图' },
        h('title', null, ariaLabel || '构成图'),
        h('circle', { cx: 50, cy: 50, r: 38, fill: 'none', stroke: 'var(--field)', 'stroke-width': 12 }),
        total > 0 ? parts.filter((p) => p.v > 0).map((p) => {
          const len = p.v / total * C
          const el = h('circle', {
            key: p.k, className: 'ov-seg', cx: 50, cy: 50, r: 38, fill: 'none', stroke: p.c,
            'stroke-width': 12, 'stroke-dasharray': `${len} ${C - len}`,
            'stroke-dashoffset': -off, transform: 'rotate(-90 50 50)',
          }, h('title', null, `${p.k} · ${fmtNum(p.v)} tokens · ${pctText(p.v, total)}`))
          off += len
          return el
        }) : null,
        h('text', { x: 50, y: 52, 'text-anchor': 'middle', 'font-size': 12,
          fill: 'var(--dsw-alias-label-primary, inherit)' }, center),
      ),
      h('div', { className: 'ov-legend' },
        parts.map((p) => h('div', {
          key: p.k, title: `${p.k} · ${fmtNum(p.v)} tokens`,
        },
          h('i', { style: { background: p.c } }),
          h('span', { className: 't' }, p.k),
          h('span', { className: 'v' }, pctText(p.v, total)),
        )),
        cap ? h('div', { className: 'ov-empty' }, cap) : null,
      ),
    )
  }

  /** 对应 dsh-context 底部「技能加载 / 工具调用 / 命令执行」那三格的位置；
      只给 280px 下限，内容由 grid 拉齐，不锁死高度裁内容 */
  const mini = (title, cap, rows) => h('div', { className: 'ov-panel ov-tile' },
    h('h4', null, title),
    h('div', { className: 'ov-cap' }, cap),
    rows.length
      ? rows.map(([k, v], i) => h('div', { key: i, className: 'ov-rowline' },
          h('span', { className: 't' }, k), h('span', { className: 'v' }, v)))
      : h('div', { className: 'ov-empty' }, '暂无数据'),
  )

  /** 对方 .lc-heat-0..4 的五档蓝；没有用量的日子用最低档灰 */
  const heatColor = (v, max) => {
    if (!v) return null
    const p = v / max
    const a = p > .8 ? 92 : p > .55 ? 72 : p > .3 ? 50 : p > .1 ? 28 : 16
    return a === 16
      ? 'color-mix(in srgb,var(--dsw-alias-label-secondary,inherit) 16%,transparent)'
      : `color-mix(in srgb,#3b82f6 ${a}%,transparent)`
  }
  /** 会话筛选与卡片：只在我们创建并持有的会话里筛，用量只认自己的账本 */
  const chatRow = (cid) => usage?.chats?.[cid] || null
  const chatToken = (cid) => {
    const v = chatRow(cid)
    return v ? (Number(v.uncached) || 0) + (Number(v.cacheRead) || 0)
      + (Number(v.cacheWrite) || 0) + (Number(v.output) || 0) : 0
  }
  const chatTurns = (cid) => Number(chatRow(cid)?.turns) || 0
  /** 单个会话的命中率：和后端 summary 一样用三个计费桶做分母 */
  const chatHit = (cid) => {
    const v = chatRow(cid)
    if (!v) return null
    const billed = (Number(v.uncached) || 0) + (Number(v.cacheRead) || 0)
      + (Number(v.cacheWrite) || 0)
    return billed ? Math.round((Number(v.cacheRead) || 0) / billed * 1000) / 10 : null
  }
  /** 卡里的 64px 圆环：对方画上下文组成，我们画四个计费桶 */
  const chatParts = (cid) => {
    const v = chatRow(cid) || {}
    return [
      { k: '未缓存输入', v: Number(v.uncached) || 0, c: '#4d6bfe' },
      { k: '缓存读取', v: Number(v.cacheRead) || 0, c: '#3fa7d6' },
      { k: '缓存写入', v: Number(v.cacheWrite) || 0, c: '#e0a23c' },
      { k: '模型输出', v: Number(v.output) || 0, c: '#e8799f' },
    ]
  }
  const dstr = (t) => {
    if (!Number.isFinite(Number(t)) || !(Number(t) > 0)) return '—'
    const d = new Date(Number(t))
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  }
  const relTime = (at) => {
    const t = Number(at) || 0
    if (!t) return '—'
    const diff = Date.now() - t
    if (diff < 0) return dstr(t)
    if (diff < 60000) return '刚刚'
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`
    if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`
    if (diff < 30 * 86400000) return `${Math.floor(diff / 86400000)} 天前`
    return dstr(t)
  }
  /** 对方 Donut 的 42 格 viewBox + 15.9155 半径：周长正好 100，直接按百分比拼接 */
  const ring = (parts, center) => {
    const total = parts.reduce((a, p) => a + (p.v > 0 ? p.v : 0), 0)
    let off = 0
    return h('div', { className: 'ovc-ring' },
      h('svg', { viewBox: '0 0 42 42', 'aria-hidden': 'true' },
        h('circle', {
          cx: 21, cy: 21, r: 15.9155, fill: 'none',
          stroke: 'var(--field)', 'stroke-width': 4,
        }),
        total > 0 ? parts.filter((p) => p.v > 0).map((p) => {
          const len = p.v / total * 100
          const el = h('circle', {
            key: p.k, className: 'ov-seg', cx: 21, cy: 21, r: 15.9155,
            fill: 'none', stroke: p.c, 'stroke-width': 4,
            'stroke-dasharray': `${len} ${100 - len}`, 'stroke-dashoffset': 125 - off,
          }, h('title', null, `${p.k} · ${fmtNum(p.v)} tokens · ${pctText(p.v, total)}`))
          off += len
          return el
        }) : null,
      ),
      h('div', { className: 'ovc-mid' }, h('b', null, center)),
    )
  }
  const RANGE_DAYS = { today: 1, '7d': 7, '30d': 30, all: 0 }
  const filteredChats = (myChats || []).filter(Boolean).filter((c) => {
    if (qKind === 'group' && c.kind !== 'group') return false
    if (qKind === 'c2c' && c.kind !== 'c2c') return false
    const days = RANGE_DAYS[qRange] || 0
    if (days && Date.now() - (Number(c.at) || 0) > days * 86400000) return false
    const text = `${c.title || ''} ${c.chatId ?? ''} ${c.sessionId ?? ''} ${c.preset ?? ''}`
      .toLowerCase()
    return !qText.trim() || text.includes(qText.trim().toLowerCase())
  }).sort((a, b) => qSort === 'tokens'
    ? chatToken(b.chatId) - chatToken(a.chatId)
    : qSort === 'turns'
      ? chatTurns(b.chatId) - chatTurns(a.chatId)
      : (Number(b.at) || 0) - (Number(a.at) || 0))
  const PAGE_SIZE = 6
  const pageCount = Math.max(1, Math.ceil(filteredChats.length / PAGE_SIZE))
  const page = Math.max(0, Math.min(qPage, pageCount - 1))
  const pageChats = filteredChats.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
  const chip = (label, val, cur, set, n) => h('button', {
    type: 'button', className: 'ov-chip', 'data-on': cur === val ? '1' : '0',
    onClick: () => { set(val); setQPage(0) },
  }, label, h('span', { className: 'n' }, String(n)))

  /** 接入进度上的直达按钮：后端 /setup/start、/setup/stop 与 /setup/webui 都已存在 */
  const startRoost = async () => {
    setStarting(true)
    try {
      const r = await post('/setup/start', {})
      toast(r?.ok === false ? `启动失败：${r.message || '未知'}` : (r?.message || 'Roost 已启动'))
      reload()
    } finally { setStarting(false) }
  }
  /** 在跑的时候同一颗按钮要把 Roost 关掉，别让人只能去别的页找停止 */
  const stopRoost = async () => {
    setStarting(true)
    try {
      const r = await post('/setup/stop', {})
      toast(r?.ok === false ? `关闭失败：${r.message || '未知'}` : (r?.message || 'Roost 已关闭'))
      reload()
    } finally { setStarting(false) }
  }
  const openRoostPanel = async () => {
    const r = await get('/setup/webui')
    const url = r.ok !== false ? r.url : ''
    if (url || s.webui) window.open(url || s.webui, '_blank', 'noopener')
    else toast('还没装好 Roost，没有面板可开')
  }

  /**
   * 接入进度用**真实字段**推，不再靠一个后端不存在的 `steps`。
   * 移除 ai-chat 后链路只剩四段：装好 → 有机器人凭证 → 在跑 → 外接协议连上。
   * **不包含「主人」**——主人是「谁能指挥她」，不是「链路通不通」。
   */
  const s = setupSt || {}
  const checks = [
    ['Roost 装好', s.installed],
    ['机器人凭证', s.hasCreds],
    ['Roost 在跑', s.running],
    ['外接协议已连上', st?.roost?.state === 'online'],
  ]
  const doneCount = checks.filter(([, v]) => v).length
  const allReady = doneCount === checks.length

  const selftest = async () => {
    toast('正在自测…')
    const r = await post('/selftest', {})
    toast(r.ok ? `自测通过（${r.ms}ms）：${String(r.reply || '').slice(0, 40)}` : `自测失败：${r.message || '未知'}`)
    reload()
  }

  /**
   * 端口那一段的结论全部来自 `portView`——这里不再自己拼「我们监听 …」，
   * 免得又出现「拿配置端口冒充实际端口」那种假红字。
   */
  const pv = portView(st)
  /** 跳过了向导也要一直催：不重接就是哑的，不能让「暂时跳过」变成静默 */
  const wizardPending = Boolean(st?.wizard && !st.wizard.completed)

  return h('div', null,
    h(Banner, { st, setupSt, err: statusErr }),

    /**
     * 有新版就顶一条横幅（后台查到的，不在这里发请求）。
     * 放在故障横幅下面、接入进度上面：故障先看，更新其次。
     */
    h(UpdateBanner, { toast }),

    /** 01 接入进度放最上面（主人 2026-11-11 指定），并把两个直达按钮放这里 */
    h(Sec, { n: '01', title: '接入进度',
      right: h('span', { className: 'roost-note', style: { margin: 0 } }, `${doneCount} / ${checks.length}`) },
      h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 } },
        checks.map(([label, ok]) =>
          h('span', { key: label, className: 'roost-pill' + (ok ? ' ok' : '') },
            (ok ? '✓ ' : '· ') + label),
        ),
      ),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 } },
        /** 一颗按钮两种含义：没跑就是「启动」，在跑就是「关闭」 */
        s.running
          ? h('button', { type: 'button', className: 'roost-btn', disabled: starting,
              title: '停掉 Roost 主进程；插件与配置都保留，下次点「一键启动」再起来',
              onClick: stopRoost },
              starting ? '关闭中…' : '关闭 Roost')
          : h('button', { type: 'button', className: 'roost-primary', disabled: starting, onClick: startRoost },
              starting ? '启动中…' : '一键启动 Roost'),
        h('button', { type: 'button', className: 'roost-btn', onClick: openRoostPanel }, '打开 Roost 面板 ↗'),
        /** 向导入口不能随「五项全绿」消失：组件版本、重新检查、二维码都只在那一页 */
        h('button', { type: 'button', className: 'roost-btn', onClick: () => onGo('setup') },
          allReady ? '接入向导 / 组件版本' : '去接入'),
      ),
      h('div', { className: 'roost-note' },
        allReady
          ? '链路这五项都齐了。剩下两件手工做：请群主在手机 QQ 里给群开「接收所有消息」、把机器人拉进群。'
          : '缺哪一步在那一页有单独说明和按钮。'),
    ),

    /** 02 洞察区：网格严格按 dsh-context 的 .lc-ov-first / .lc-ov-stats / .lc-ov-tiles。
        指标仍用我们自己的（四类 Token、三段耗时、我们创建的会话）。 */
    h(Sec, { n: '02', title: '现在这样',
      right: h('button', { type: 'button', className: 'roost-btn', onClick: reload }, '刷新') },
      // 第一行：六格 KPI + 近 7 天用量
      h('div', { className: 'ov-first' },
        h('div', { className: 'roost-grid' },
          h(Stat, {
            k: '托管会话',
            n: st ? (st.chats ?? 0) : '—',
            sub: st ? `正在等 DSH 回复 ${st.waiting ?? 0}` : '读不到宿主状态',
            hint: '只统计 dsh-roost 创建并持有的会话（含面板自测那一条），'
              + '不含你在 DSH 里手动开的会话；下面几格的用量、排队、工具挂载也是同一批会话。',
          }),
          h(Stat, {
            k: '今日 Token', n: today ? tokenText : '—',
            sub: today
              ? `${today.turns ?? 0} 轮 · 输出 ${fmtNum(today.output)}`
              : '今日暂无用量',
          }),
          h(Stat, {
            k: '今日花费', n: costText ?? '未定价',
            sub: costText
              ? [cost7Text, unpricedText].filter(Boolean).join(' · ') || '按峰/谷价分别折算'
              : '没有能折算的模型',
            hint: '只折算价目表里的模型（内置 DeepSeek，官方价已核；其余标未定价不猜折扣）。'
              + '价格会过期，以官网为准；要换价目改设置里的 usage.pricing。'
              + '升级前的历史没分峰/谷档，不计入金额，token 数在「未定价」里如实报。',
          }),
          h(Stat, {
            k: '排队并发', n: q.pending ?? 0,
            sub: `正在跑 ${q.busy ?? 0} 条 · ${q.lanes ?? 0} 车道`,
          }),
          h(Stat, {
            k: '缓存命中', n: cacheHit === null ? '—' : `${cacheHit}%`,
            sub: today
              ? `读取 ${fmtNum(today.cacheRead)} · 写入 ${fmtNum(today.cacheWrite)}`
              : '暂无输入用量',
            hint: '命中率 = 缓存读取 ÷（未缓存输入 + 缓存读取 + 缓存写入），按宿主回报的用量算。',
          }),
          h(Stat, {
            k: '她现在', n: (() => {
              const v = Number(st?.sheNow?.mood?.valence) || 0
              return v > 0.4 ? '心情不错' : v < -0.4 ? '有点烦' : '平静'
            })(),
            sub: (() => {
              const sn = st?.sheNow
              const total = sn?.journal?.total
              const persona = sn?.persona?.label || sn?.persona?.id || '默认'
              return `记忆 ${total ? fmtNum(total) : 0} 条 · 人格 ${persona}`
            })(),
            hint: (() => {
              const sn = st?.sheNow || {}
              const last = sn.lastSpeakUpAt ? `上次主动 ${ago(sn.lastSpeakUpAt)}` : '还没主动找过人'
              const pure = sn.pure?.enabled === false
                ? '全局记忆关着'
                : sn.pure?.offCount
                  ? `${sn.pure.offCount} 个会话纯净模式`
                  : '纯净模式没开（全都在记）'
              return `${last} · ${pure}`
            })(),
          }),
          h(Stat, {
            k: '最近一轮', n: lt && lt.ms != null ? `${lt.ms}ms` : '—',
            sub: turnWord,
            hint: lt
              ? turnWord
                + (lt.trace ? ` · 本轮编号 ${lt.trace}` : '')
                + (lt.seg
                  ? ` · 排队 ${lt.seg.queue ?? '—'}ms / 准备 ${lt.seg.prep ?? '—'}ms / 生成 ${lt.seg.gen ?? '—'}ms`
                  : '')
              : '',
            tone: lt ? (lt.ok === false ? 'bad' : lt.ok ? 'ok' : null) : null,
          }),
          h(Stat, {
            k: '工具挂载',
            n: !tools || !tools.sessionCount ? '—' : (tools.ok ? '已挂' : '未挂'),
            sub: !tools || !tools.sessionCount
              ? '等第一条消息挂载'
              : `${tools.sessionCount} 个会话 · 失败 ${tools.failedCount ?? 0}`,
            tone: tools && tools.sessionCount ? (tools.ok ? 'ok' : 'bad') : null,
          }),
        ),
        h('div', { className: 'ov-panel' },
          h('h4', null, `近 ${usageRange} 天用量`),
          h('div', { className: 'ov-cap' }, '每天用掉的 Token 总量 · 只统计我们创建的会话 · 可切 7/30/90 天'),
          usageErr
            ? h('div', { className: 'ov-empty', role: 'status' }, '用量暂时读不到（刷新重试）')
            : !usage
              ? h('div', { className: 'ov-empty' }, '读取中…')
              : h(UsageTrendChart, {
                  series: usageSeries, rows: usageTable,
                  range: usageRange, onRange: setUsageRange,
                }),
        ),
      ),
      // 第二行：两个环形图
      h('div', { className: 'ov-stats' },
        h('div', { className: 'ov-panel' },
          h('h4', null, 'Token 构成'),
          h('div', { className: 'ov-cap' },
            `近 ${usageRange} 天 · 悬停看具体数值 · 缓存写入这项上游没回报`),
          usageErr
            ? h('div', { className: 'ov-empty', role: 'status' }, '用量暂时读不到（刷新重试）')
            : !usage
              ? h('div', { className: 'ov-empty' }, '读取中…')
              : h(UsageCompositionChart, { totals: usageTotals, slices: usageSliceList }),
        ),
        h('div', { className: 'ov-panel ov-tipbox', 'data-tip': '最近一轮的排队 / 准备 / 生成耗时' },
          h('h4', null, '耗时拆分'),
          h('div', { className: 'ov-cap' }, '最近一轮 · 排队 / 准备 / 生成'),
          lt?.seg
            ? donut([
                { k: '排队', v: Number(lt.seg.queue) || 0, c: '#3b82f6' },
                { k: '准备', v: Number(lt.seg.prep) || 0, c: '#8b5cf6' },
                { k: '生成', v: Number(lt.seg.gen) || 0, c: '#14b8a6' },
              ], lt.ms != null ? `${lt.ms}ms` : '—', lt.trace ? `本轮编号 ${lt.trace}` : '', '耗时拆分')
            : h('div', { className: 'ov-empty' }, '最近一轮还没有耗时明细。'),
        ),
      ),
      // 用量维度：来源构成 / 模型构成（窄屏容器查询自动单列）
      h('div', { className: 'ov-stats ov-usage-grid' },
        h('div', { className: 'ov-panel' },
          h('h4', null, '来源构成'),
          h('div', { className: 'ov-cap' }, `近 ${usageRange} 天 · 只统计 token，不折算金额`),
          usageErr
            ? h('div', { className: 'ov-empty', role: 'status' }, '用量暂时读不到（刷新重试）')
            : !usage
              ? h('div', { className: 'ov-empty' }, '读取中…')
              : h(UsageSourceChart, { shares: usageSources }),
        ),
        h('div', { className: 'ov-panel' },
          h('h4', null, '模型构成'),
          h('div', { className: 'ov-cap' }, '按模型汇总 token（含未定价模型）'),
          usageErr
            ? h('div', { className: 'ov-empty', role: 'status' }, '用量暂时读不到（刷新重试）')
            : !usage
              ? h('div', { className: 'ov-empty' }, '读取中…')
              : h(UsageModelChart, { shares: usageModels, pricedOnly: usageModelPricedOnly }),
        ),
      ),
      // 第三行：四张 280px 卡（对方 .lc-ov-tile）
      h('div', { className: 'ov-tiles' },
        h('div', { className: 'ov-panel ov-tile' },
          h('h4', null, '活跃度'),
          h('div', { className: 'ov-cap' }, '近 8 周每天的用量 · 颜色越深越高'),
          heatDays.length
            ? h('div', { className: 'ov-heat' },
                heatDays.map((d, i) => {
                  const v = sumDay(d)
                  const max = Math.max(1, ...heatDays.map(sumDay))
                  return h('i', {
                    key: d?.day || i, className: 'ov-tipbox',
                    'data-tip': `${d?.day || ''} · ${fmtNum(v)} tokens`,
                    title: `${d?.day || ''} · ${fmtNum(v)} tokens`,
                    style: heatColor(v, max) ? { background: heatColor(v, max) } : null,
                  })
                }),
              )
            : h('div', { className: 'ov-empty' }, usageErr ? '用量暂时读不到（刷新重试）' : '读取中…'),
        ),
        mini('会话构成', '只统计我们创建并持有的会话', [
          ['群会话', String((myChats || []).filter((c) => c.kind === 'group').length)],
          ['私聊', String((myChats || []).filter((c) => c.kind === 'c2c').length)],
          ['合计', String((myChats || []).length)],
        ]),
        mini('用量最高', '近 8 周各会话的用量',
          Object.entries(usage?.chats || {})
            .map(([cid, v]: [string, any]) => [cid, (Number(v?.uncached) || 0) + (Number(v?.cacheRead) || 0)
              + (Number(v?.cacheWrite) || 0) + (Number(v?.output) || 0)])
            .sort((a, b) => (b[1] as number) - (a[1] as number)).slice(0, 4)
            .map(([cid, v]) => [String(cid).slice(0, 10), fmtNum(v)])),
        mini('最近更新', '按映射写入时间',
          (myChats || []).slice().sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0)).slice(0, 4)
            .map((c) => [c.title || String(c.chatId ?? '').slice(0, 10),
              c.at ? new Date(c.at).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) : '—'])),
      ),
      /**
       * 权限说明不占数字格：七格会在窄面板里单独换行，而这格是文字、
       * 长短和其他格差得多，会把整排撑歪（2026-11-10 面板截图实测）。
       * 能力策略接管后旧权限只是历史值，这里也不拿它冒充当前档位。
       */
      h('div', { className: 'roost-note', style: { marginTop: 8 } },
        capsOn
          ? '权限：策略已接管，档位与工具在「权限」页配置。'
          : toolable.length
            ? `权限：能用本地工具的档位 ${toolable.join(' / ')}（共 ${toolable.length} 档）。`
            : '权限：没有档位开放全部工具。'),
    ),

    /** 03 会话筛选：对应 dsh-context 洞察页下半部分的搜索 / 范围 / 排序 / 卡片 / 分页。
        只在我们创建并持有的 QQ↔DSH 会话里筛，用量也只读我们自己的账本。
        卡片尺寸与读法照对方 .lc-ov-session，指标换成四类 Token 与 DSH 会话号。 */
    h(Sec, { n: '03', title: '会话',
      right: h('span', { className: 'ov-count' }, String(filteredChats.length)) },
      /**
       * 2.6：整张表加一层折叠。
       * 不许压成「一行摘要」——搜索、时间范围、排序、分类、分页一个不少；
       * details 的 children 常驻 DOM，收起时筛选条件和页码都还在，
       * 展开回来还是刚才那一页。Sec 右上那个「−」是收起整节，两码事。
       */
      h('details', { open: true },
        h('summary', { className: 'roost-muted', style: { fontSize: 12, cursor: 'pointer', marginBottom: 8 } },
          '折叠 / 展开整张表（搜索、时间范围、排序、分类、分页都在里面，收起后条件不丢）'),
      h('div', { className: 'ov-filter' },
        h('input', {
          className: 'roost-input ov-search', type: 'search',
          placeholder: '搜名称、QQ 会话号或 DSH 会话号',
          value: qText,
          onChange: (e) => { setQText(e.target.value); setQPage(0) },
        }),
        h(Dropdown, {
          className: 'roost-input ov-cover', value: qRange,
          onChange: (e) => { setQRange(e.target.value); setQPage(0) },
        },
          h('option', { value: 'all' }, '全部时间'),
          h('option', { value: 'today' }, '近 24 小时'),
          h('option', { value: '7d' }, '近 7 天'),
          h('option', { value: '30d' }, '近 30 天'),
        ),
        h('div', { className: 'ov-gran', role: 'group' },
          [['recent', '最近更新'], ['tokens', 'Token 用量'], ['turns', '轮次']]
            .map(([v, label]) => h('button', {
              key: v, type: 'button', 'data-on': qSort === v ? '1' : '0',
              onClick: () => { setQSort(v); setQPage(0) },
            }, label)),
        ),
      ),
      h('div', { className: 'ov-groups' },
        chip('全部', 'all', qKind, setQKind, (myChats || []).length),
        chip('群', 'group', qKind, setQKind,
          (myChats || []).filter((c) => c.kind === 'group').length),
        chip('私聊', 'c2c', qKind, setQKind,
          (myChats || []).filter((c) => c.kind === 'c2c').length),
      ),
      h('div', { className: 'ov-sessions' },
        pageChats.length
          ? pageChats.map((c, i) => {
              const total = chatToken(c.chatId)
              const hit = chatHit(c.chatId)
              const at = Number(c.at) || 0
              const delta = Date.now() - at
              /** at 是映射写入时间，不是最后一条消息时间：文案一律按「更新」说。
                  「今日」用日历日判定，别把昨天 23 点算成今天。 */
              const todayCard = at > 0 && delta >= 0 && dstr(at) === dstr(Date.now())
              const fresh = at > 0 && delta >= 0 && delta < 300000
              return h('div', {
                key: c.chatId || i, className: 'ov-card ov-tipbox',
                role: 'button', tabIndex: 0,
                'data-today': todayCard ? '1' : '0',
                'data-tip': `${c.title || '未命名'} · ${c.kind === 'group' ? '群' : '私聊'}`
                  + ` · QQ 会话 ${String(c.chatId ?? '')} · DSH 会话 ${String(c.sessionId ?? '—')}`,
                onClick: () => onGo('chats'),
                onKeyDown: (e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onGo('chats')
                  }
                },
              },
                h('div', { className: 'ovc-head' },
                  fresh ? h('i', { className: 'ovc-dot', title: '5 分钟内更新过映射' }) : null,
                  h('span', { className: 'ovc-title', title: c.title || '' },
                    (c.kind === 'group' ? 'QQ · 群 ' : 'QQ · 私聊 ')
                      + (c.title || String(c.chatId ?? '').slice(0, 12))),
                  todayCard ? h('span', { className: 'ovc-tag', title: '今天更新过映射' }, '今日') : null,
                  h('span', { className: 'ovc-times' },
                    h('span', null, relTime(c.at)),
                    h('span', null, at ? dstr(at) : '—')),
                ),
                h('div', { className: 'ovc-crumb',
                  title: `预设 ${c.preset || '默认'} · DSH 会话 ${String(c.sessionId ?? '—')}` },
                  h('span', null, c.kind === 'group' ? '群会话' : '私聊'),
                  h('span', { className: 'ovc-proj' },
                    c.preset || (c.sessionId ? String(c.sessionId).slice(0, 8) : '未命名')),
                ),
                total > 0
                  ? h('div', { className: 'ovc-body' },
                      /** 圆环中心就是四类合计，不再塞「占近 8 周 x%」：
                          我们没有上下文窗口这种分母，那行既没口径又会溢出 64px 环。 */
                      ring(chatParts(c.chatId), fmtNum(total)),
                      h('div', { className: 'ovc-mini' },
                        h('div', null,
                          h('span', { className: 'l' }, '轮次'),
                          h('span', { className: 'v' }, `${chatTurns(c.chatId)} 轮`)),
                        h('div', null,
                          h('span', { className: 'l' }, '模型输出'),
                          h('span', { className: 'v' },
                            fmtNum(Number(chatRow(c.chatId)?.output) || 0))),
                        h('div', null,
                          h('span', { className: 'l' }, '缓存命中'),
                          h('span', { className: 'v' }, hit === null ? '—' : `${hit}%`)),
                      ),
                    )
                  : h('div', { className: 'ov-empty' },
                      usage === null ? '用量暂时读不到' : '还没有用量记录'),
                h('div', { className: 'ovc-preview',
                  title: `QQ 会话 ${String(c.chatId ?? '')} · DSH 会话 ${String(c.sessionId ?? '—')}` },
                  h('span', { className: 'l' }, 'DSH 会话'),
                  h('span', { className: 'v' },
                    c.sessionId ? String(c.sessionId).slice(0, 12) : '—')),
              )
            })
          : h('div', { className: 'ov-empty' }, myChats === null ? '读取中…' : '没有匹配的会话。'),
      ),
      pageCount > 1
        ? h('div', { className: 'ov-pager' },
            h('button', {
              type: 'button', disabled: page <= 0,
              onClick: () => setQPage(page - 1),
            }, '‹'),
            h('span', { className: 'roost-note', style: { margin: 0 } }, `${page + 1} / ${pageCount}`),
            h('button', {
              type: 'button', disabled: page >= pageCount - 1,
              onClick: () => setQPage(page + 1),
            }, '›'),
          )
        : null,
      ),
    ),

    h(Sec, { n: '04', title: '快捷',
      right: h('span', { className: 'roost-note', style: { margin: 0 } }, '自测不经过 QQ') },
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h('button', { type: 'button', className: 'roost-primary', disabled: busy, onClick: selftest },
          busy ? '跑着…' : '跑一次自测'),
        h('button', {
          type: 'button', className: 'roost-btn',
          onClick: async () => {
            // 现读一次，别用可能过期的 setupSt（Roost 刚起来时它是旧的）
            const r = await get('/setup/webui')
            const url = r.ok !== false ? r.url : ''
            if (url || s.webui) window.open(url || s.webui, '_blank', 'noopener')
            else toast('还没装好 Roost，没有面板可开')
          },
        }, '打开 Roost 面板 ↗'),
      ),
      h('div', { className: 'roost-note' },
        '自测直接跑一轮 DSH 对话，验「会话建得起来、AI 回得来」；QQ 那一段不在里面。'
        + '上面「01 接入进度」里也有一颗「打开 Roost 面板 ↗」，两颗开的是同一个面板，这里是顺手的快捷入口。'),
    ),

    h(Sec, { n: '05', title: '直连状态' },
      h('div', { className: 'roost-list' },
        [
          ['事件流 seq', pv.cell || '—', '停在同一个数字就是没在进消息'],
          ['Roost 面板', s.port || '—', 'Roost 自己的面板端口，和这里不是一回事'],
          ['通道', 'roost（框架外接协议）', '消息不经过任何中间层'],
        ].map(([k, v, why]) =>
          h('div', { key: k, className: 'roost-item' },
            h('span', { className: 't' }, k, h('span', { className: 'd' }, ' ' + why)),
            /** URL 可能很长：允许收缩并断行，别把左边的说明挤成一个字一行 */
            h('span', { className: 'roost-mono',
              style: { flex: '0 1 auto', minWidth: 0, overflowWrap: 'anywhere' } }, String(v)),
          ),
        ),
      ),
      h('div', {
        className: 'roost-note',
        style: pv.kind === 'ok' ? { color: 'var(--ok)' } : pv.kind === 'bad' ? { color: 'var(--bad)' } : null,
      },
        pv.text,
        /** 跳过向导的人要一直看得见这条：不重接就是哑的 */
        wizardPending
          ? h('button', {
              type: 'button', className: 'roost-btn',
              style: { marginLeft: 8, flex: '0 0 auto' },
              disabled: wizardBusy, onClick: reopenWizard,
            }, wizardBusy ? '打开中…' : '重新走接入向导')
          : null,
      ),
    ),

    h(Sec, { n: '06', title: '最近动态' },
      logError ? resourceNotice('日志', logError + (logs?.length ? '（下方保留上次结果）' : ''), refreshLogs, logBusy) : null,
      logs === null || (logError && !logs?.length)
        ? logError ? null : resourceNotice('日志', '', refreshLogs)
        : logs.length === 0
          ? h('div', { className: 'roost-empty' }, '还没有动静。群里说句话，或者跑一次自测。')
          : h('div', { className: 'roost-list' },
              logs.slice(-6).reverse().map((e, i) =>
                h('div', { key: i, className: 'roost-item' },
                  h('span', { className: 'roost-mono', style: { flex: '0 0 auto', opacity: 0.7 } }, e.time),
                  h('span', {
                    style: {
                      flex: '0 0 5px', height: 5, borderRadius: 3, marginTop: 7,
                      background: e.level === 'error' ? 'var(--bad)' : e.level === 'warn' ? 'var(--warn)' : 'var(--ok)',
                    },
                  }),
                  h('span', { className: 't', style: { opacity: e.level === 'error' ? 1 : 0.86 } }, e.text),
                ),
              ),
            ),
    ),
  )
}

export { OverviewTab }
