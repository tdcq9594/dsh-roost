import { h, useCallback, useEffect, useState } from './runtime.mjs'
import { get, post } from './requests.mjs'
import { AtRow, Dropdown, Pill, Sec } from './controls.mjs'

/**
 * 自驱引擎（实验，默认关）。
 *
 * 这一页刻意**不把「开始」做成大按钮**：它是唯一「没人叫她、她自己做事」的
 * 功能，误触的代价是花钱 + 无人值守的动作。所以顺序是「先看候选 → 再立项 →
 * 再推进」，每一步都要人点。
 *
 * 账本那栏是重点：它显示链是否完整、断在第几条。她可以骗人，但不能骗账本。
 */
/**
 * 她在琢磨什么：主动搭话的「想法」一面，按主人要求统一叫法、不再用旧引擎名。
 * 只看不写：预览拿本地聊天现算一轮，不落账本、不投递。
 * 展示手法对齐 aurabot 同款卡：链路小卡 → 分区 → 中文驱力条 → 目标两行 → 按钮组。
 */
/**
 * 目的引擎总开关横条（页面最顶）：默认开，未显式 false 即开。
 * 后端 purposeEnabled() 同口径——关着时 /purpose/fire 409、朋友线不动。
 */
function PurposeEngineBanner({ config, saveCfg, toast, reload }) {
  const raw = config?.ext?.purpose?.enabled
  const on = raw !== false && String(raw).toLowerCase() !== 'false'
  const accent = on ? 'var(--ok)' : 'var(--warn)'
  return h('div', {
    style: {
      marginBottom: 14, padding: '12px 14px', borderRadius: 10,
      border: `1px solid ${accent}`, borderLeft: `4px solid ${accent}`,
    },
  },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
      h('span', { style: { width: 10, height: 10, borderRadius: '50', background: accent } }),
      h('b', { style: { fontSize: 14, color: accent } }, on ? '目的引擎：已开启（默认）' : '目的引擎：已关闭'),
      h('button', {
        type: 'button', className: 'roost-btn', style: { marginLeft: 'auto', fontWeight: 600 },
        onClick: async () => {
          const next = !on
          const r = await saveCfg({
            ext: { ...(config?.ext || {}), purpose: { ...(config?.ext?.purpose || {}), enabled: next } },
          })
          toast(r?.ok === false ? (r.message || '没存上') : (next ? '目的引擎开了' : '目的引擎关了'))
          await reload()
        },
      }, on ? '关掉' : '开启目的引擎')),
    h('div', { className: 'roost-muted', style: { fontSize: 11, marginTop: 8, lineHeight: 1.7 } },
      '这是主动搭话的总入口：开了她才会按自己的目的主动找你（到点跑一轮 → 选目的 → 生成 → 投递）。' +
      '「也可以主动搭话的朋友」也要开这个才生效。'))
}

function PurposeStatusCard({ toast, config, saveCfg }) {
  const [st, setSt] = useState(null)
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState(false)
  const [firing, setFiring] = useState(false)
  const load = useCallback(async () => {
    const r = await get('/purpose/status')
    if (r?.ok === false) return toast(r.message || '读不到目的状态')
    setSt(r)
  }, [toast])
  useEffect(() => { load() }, [load])

  /** 预览零副作用：不写状态、不投递，只让她「算一遍会想什么」 */
  const runPreview = async () => {
    setBusy(true)
    try {
      const r = await get('/purpose/preview')
      if (r?.ok === false) return toast(r.message || '预览失败')
      setPreview(r)
    } finally { setBusy(false) }
  }

  /** 立即试一次：真跑一轮（占次数 + 真发消息），与预览是两件事 */
  const runFire = async () => {
    setFiring(true)
    try {
      const r = await post('/purpose/fire', {})
      if (r?.ok === false) return toast(r.message || '没跑成')
      const o = r.outcome || ''
      toast(o === 'sent' ? '发出去了' : o === 'silent' ? '她这轮选择不说' : `这轮：${o}`)
      await load()
    } finally { setFiring(false) }
  }

  const counts = st?.counts || {}
  const driveRows = st?.drives || {}
  const goals = Array.isArray(st?.goals) ? st.goals : []
  /** 中文驱力标签，对齐 aurabot 的 DRIVE_LABELS；未收录的键原样显示 */
  const DRIVE_LABELS = {
    play: '玩闹', learn: '学习', install: '安装', connect: '陪伴', care: '关心',
    share: '分享', identity: '自我', create: '创作', consume: '体验',
  }
  const OWNER_LABELS = { self: '自己', owner: '主人', member: '群友', media: '媒体' }
  /** 顶部链路小卡：一眼看出「攒了多少 → 立了几个 → 回应几次」 */
  const chain = [
    ['观察到', counts.observations ?? 0],
    ['目标假设', counts.goals ?? 0],
    ['你的回应', counts.feedback ?? 0],
    ['算法', st?.algorithm === 'ready' ? '已就位' : '未就位'],
  ]
  /** 一个带标题 + 说明的分区，段间距比旧的 6–8px 松，读起来不挤 */
  const Block = ({ label, hint, children }) => h('div', { style: { marginBottom: 16 } },
    h('div', { style: { marginBottom: 6 } },
      h('span', { style: { fontSize: 12.5, fontWeight: 600 } }, label),
      hint ? h('span', { className: 'roost-muted', style: { fontSize: 11, marginLeft: 8 } }, hint) : null),
    children)
  return h(Sec, { n: '10', title: '她在琢磨什么', right: h('button', { type: 'button', className: 'roost-btn', onClick: load }, '刷新') },
    h('div', { className: 'roost-note', style: { marginBottom: 14, lineHeight: 1.7 } },
      '这是主动搭话的「想法」一面：她从聊天和记忆里攒线索、立目标假设，到点了才找你开口。'
      + '点「预览会想什么」拿本地聊天现算一轮（零副作用）；「立即试一次」会真发消息。'),

    /** 每日上限 + 节奏预设（开关已提到页顶，这里留配置） */
    h('div', { style: { marginBottom: 12, padding: '11px 12px', border: '1px solid var(--line-soft)', borderRadius: 8 } },
      h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', fontSize: 12 } },
        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
          '每天最多',
          h('input', {
            className: 'roost-input', type: 'number', min: 0, max: 20, style: { width: 52 },
            value: config?.ext?.purpose?.dailyMax ?? config?.ext?.purpose?.maxPerDay ?? st?.run?.dailyMax ?? 4,
            onChange: async (e) => {
              const n = Number(e.target.value)
              if (!Number.isFinite(n) || n < 0 || n > 20) return
              const np = { ...(config?.ext?.purpose || {}), dailyMax: n }; delete np.maxPerDay; const r = await saveCfg({ ext: { ...(config?.ext || {}), purpose: np } })
              toast(r?.ok === false ? (r.message || '没存上') : `每天最多 ${n} 次`)
              await load()
            },
          }), '次（0 = 不限）'),
        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
          '节奏：',
          h(Dropdown, {
            className: 'roost-input',
            value: config?.ext?.purpose?.pacing ?? 'default',
            onChange: async (e) => {
              const v = e.target.value
              /** 预设只改两个真读的键，不写一堆假配置 */
              const patch = v === 'calm' ? { dailyMax: 2, gapMinMs: 240 * 60000 }
                : v === 'active' ? { dailyMax: 6, gapMinMs: 90 * 60000 }
                  : { dailyMax: 4, gapMinMs: 150 * 60000 }
              const np = { ...(config?.ext?.purpose || {}), pacing: v, ...patch }; delete np.maxPerDay; const r = await saveCfg({ ext: { ...(config?.ext || {}), purpose: np } })
              toast(r?.ok === false ? (r.message || '没存上') : `节奏改成${{ calm: '保守', default: '默认', active: '活跃' }[v]}`)
              await load()
            },
          },
            h('option', { value: 'calm' }, '保守'),
            h('option', { value: 'default' }, '默认'),
            h('option', { value: 'active' }, '活跃'))),
      (st?.run?.countToday != null)
        ? h('div', { style: { fontSize: 11, marginTop: 6 } },
          `今天 ${st.run.countToday}/${st.run.dailyMax} 次 · `,
          st.run.nextFireAt ? `下次 ${new Date(st.run.nextFireAt).toLocaleTimeString('zh-CN')}` : '还没排程',
          st.run.lastOutcome ? ` · 上轮 ${st.run.lastOutcome}` : '')
        : null)),

    /** ① 链路计数：小卡成排，不是挤成一行文字 */
    h(Block, { label: '这一轮攒到哪了' },
      h('div', { className: 'roost-grid' },
        chain.map(([k, v]) => h('div', { key: k, className: 'roost-stat' },
          h('b', { style: st?.algorithm === 'ready' && k === '算法' ? { color: 'var(--ok)' } : null }, v),
          h('span', null, k))))),

    /** ② 操作按钮单独一行，跟读数分开 */
    h('div', { style: { display: 'flex', gap: 8, marginBottom: 16 } },
      h('button', { type: 'button', className: 'roost-btn', disabled: busy, onClick: runPreview },
        busy ? '算着…' : '预览会想什么'),
      /**
       * 立即试一次（P0 第六批）：绕过排程判定真跑一轮——占今日次数、会真发消息。
       * 与「预览」的区别就写在按钮上：预览零副作用，这个会真发。
       */
      h('button', {
        type: 'button', className: 'roost-btn',
        disabled: busy || firing,
        title: '会占今日次数，并且真发一条给主人（先预览确认再点）',
        onClick: runFire,
      }, firing ? '跑着…' : '立即试一次')),

    /** ③ 目标假设：两行（meta + 正文），对齐 aurabot 的 ab-li */
    h(Block, { label: '目标假设', hint: `${goals.length} 个` },
      goals.length
        ? h('div', { className: 'roost-list' },
          goals.slice(-8).map((g) => h('div', { key: g.id || g.intent, className: 'roost-item', style: { flexDirection: 'column', alignItems: 'stretch', gap: 3, padding: '9px 0' } },
            h('div', { className: 'roost-muted', style: { fontSize: 11 } },
              `${OWNER_LABELS[g.owner] || g.owner || '自己'} · ${g.status || '假设'} · 置信 ${g.confidence ?? 0}`),
            h('div', { style: { fontSize: 12.5 } }, String(g.intent || '').slice(0, 90)))))
        : h('div', { className: 'roost-empty' }, '还没有目标假设——点上面「预览会想什么」用本地聊天算一轮。')),

    /** ④ 预览：零副作用现算，候选 + 到期跟进分区呈现 */
    preview
      ? h(Block, { label: '这一轮会想什么', hint: `从 ${preview.materials ?? 0} 条本地素材算出，没写账本、没发消息` },
        h('div', { className: 'roost-note', style: { whiteSpace: 'pre-wrap', lineHeight: 1.75 } },
          (preview.goals || []).length
            ? (preview.goals.slice(0, 8).map((g) => `· ${g.goalOwnerLabel || OWNER_LABELS[g.goalOwner] || '我'} · ${g.need || ''}：${String(g.text || g.intent || '').slice(0, 70)}（置信 ${g.confidence ?? 0}）`).join('\n'))
            : '这批素材还没形成目标假设——正常，别硬找话。'),
        /** 到期跟进独立候选（阶段 5）：真实 memory 数据，不是塞进去的假数据 */
        h('div', { style: { marginTop: 12 } },
          h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 6 } },
            `到期该问的事 · ${(preview.followUps || []).length} 条${preview.followUpEnabled === false ? '（已关）' : ''}`),
          (preview.followUps || []).length
            ? h('div', { className: 'roost-list' },
              preview.followUps.map((f) => h('div', { key: f.id, className: 'roost-item' },
                h('span', { className: 't' }, `${f.text}：${f.question}`),
                h('span', { className: 'd' }, `已问 ${f.tries} 次`))))
            : h('div', { className: 'roost-muted', style: { fontSize: 11 } },
              preview.followUpEnabled === false ? '主动提起到期的事关着（去自驱面板打开）' : '没有到期该问的事——正常，别硬找话。')))
      : null,

    /** ⑤ 九维驱力：中文标签 + 现成 roost-mood-row / roost-bar，不再手写裸条 */
    h(Block, { label: '她惦记什么', hint: '越高越想说这类话题' },
      Object.keys(driveRows).length
        ? h('div', { className: 'roost-mood' },
          Object.entries(driveRows).sort((a, b) => ((b[1] as number) || 0) - ((a[1] as number) || 0)).map(([k, v]) => {
            const pct = Math.max(0, Math.min(100, Math.round(Number(v) * 100)))
            return h('div', { key: k, className: 'roost-mood-row' },
              h('span', { className: 'roost-mood-k' }, DRIVE_LABELS[k] || k),
              h('div', { className: 'roost-bar', style: { maxWidth: 260 } },
                h('i', { style: { width: `${pct}%` } })),
              h('span', { className: 'roost-mood-w' }, `${pct}%`))
          }))
        : h('div', { className: 'roost-muted', style: { fontSize: 11 } }, '还没有驱力数据——预览一次就有了。')),
  )
}

function AutotelicCard({ toast, config, saveCfg }) {
  const [st, setSt] = useState(null)
  const [busy, setBusy] = useState('')
  const [seeds, setSeeds] = useState('')
  const [seedsDirty, setSeedsDirty] = useState(false)
  const [preview, setPreview] = useState(null)
  const [decision, setDecision] = useState(null)
  const [ticketDraft, setTicketDraft] = useState('')
  const [correction, setCorrection] = useState('')
  const [feedbackState, setFeedbackState] = useState(null)
  const [skillState, setSkillState] = useState(null)
  const [pending, setPending] = useState(null)
  const [ledger, setLedger] = useState(null)
  /** 账本筛选/分页（P3）：纯本地 UI 状态，不碰后端 */
  const [ledgerFilter, setLedgerFilter] = useState('all')
  const [ledgerPage, setLedgerPage] = useState(0)
  /** 账本筛选/分页计算结果 */
  const ledgerRows = Array.isArray(ledger) ? ledger : []
  const ledgerPageRows = (ledgerFilter === 'all'
    ? ledgerRows
    : ledgerRows.filter((r) => String(r?.kind || '') === ledgerFilter)).slice(ledgerPage * 20, (ledgerPage + 1) * 20)
  const [decisions, setDecisions] = useState(null)
  /** 小闹钟（A1）：面板代设 + 待触发列表，与工具共用同一份 reminderStore */
  const [reminders, setReminders] = useState([])
  const [remindAt, setRemindAt] = useState('')
  const [remindNote, setRemindNote] = useState('')
  const [remindRepeat, setRemindRepeat] = useState('none')
  const [remindWeekdays, setRemindWeekdays] = useState('')
  const [remindInterval, setRemindInterval] = useState('60')
  const [remindUntil, setRemindUntil] = useState('')
  const reminderUntilText = (ts) => {
    const d = new Date(Number(ts))
    if (!Number(ts) || Number.isNaN(d.getTime())) return ''
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  }
  /** A3-A6：任务详情弹窗 / 某天复盘 / 提案列表 / 接管状态 */
  const [taskDetail, setTaskDetail] = useState(null)
  const [dayDetail, setDayDetail] = useState(null)
  const [dayDate, setDayDate] = useState('')
  /** 自驱刊物（daily/dreams）列表 */
  const [journal, setJournal] = useState(null)
  const [proposals, setProposals] = useState([])
  const [takeover, setTakeover] = useState(null)
  const [review, setReview] = useState('')
  const [env, setEnv] = useState(null)

  const load = useCallback(async () => {
    const r = await get('/autotelic/status')
    if (r?.ok === false) return
    setSt(r)
    if (!seedsDirty) setSeeds((r.cfg?.seeds || []).join('\n'))
    /** 只读环境 / 能力（阶段 2）：与 status 一起拉，不额外加按钮 */
    const e = await get('/autotelic/env').catch(() => null)
    if (e?.ok !== false) setEnv(e)
    /** 小闹钟列表（A1）：与状态一起拉，不额外加按钮 */
    const rem = await get('/autotelic/reminders').catch(() => null)
    if (rem?.ok !== false) setReminders(rem?.rows || [])
    /** A4/A5：接管状态与提案列表，与状态一起拉 */
    const tv = await get('/autotelic/takeover').catch(() => null)
    if (tv?.ok !== false) setTakeover(tv)
    const pr = await get('/autotelic/proposals').catch(() => null)
    if (pr?.ok !== false) setProposals(pr?.list || [])
  }, [seedsDirty])
  useEffect(() => { load() }, [load])

  const patch = async (p) => {
    const r = await saveCfg({ autotelic: p })
    if (r?.ok === false) return toast(r.message || '没存上')
    await load()
  }

  /**
   * 数字输入 clamp（阶段 6 第 1 项）：HTML 的 min/max 只是软约束，用户仍能
   * 输入越界值（或粘进来一串数字）。这里钳到合法区间并 toast 说明范围，
   * 不把坏值写进配置——「保存成功却越界」比直接拒绝更糟。
   */
  /** A3/A6/A5/A4：详情弹窗与治理操作 */
  const openTaskDetail = async (id) => {
    const r = await get('/autotelic/task-detail?id=' + encodeURIComponent(id))
    toast(r?.ok === false ? (r.message || '读不到') : '展开流水账')
    if (r?.ok !== false) setTaskDetail(r)
  }
  const openDayDetail = async () => {
    const d = String(dayDate || '').trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return toast('日期格式要 YYYY-MM-DD')
    const r = await get('/autotelic/day?date=' + d)
    toast(r?.ok === false ? (r.message || '读不到') : '展开这天的复盘')
    if (r?.ok !== false) setDayDetail(r)
  }
  const extractProposal = async () => {
    const d = String(dayDate || '').trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return toast('先填日期')
    const r = await post('/autotelic/proposals', { date: d })
    toast(r?.ok === false ? (r.message || '没提出来') : `提出 ${r.count} 条`)
    if (r?.ok !== false) load()
  }
  const toggleTakeover = async (on) => {
    const r = await post('/autotelic/takeover', { on })
    toast(r?.ok === false ? (r.message || '没成') : (on ? '她开始接管琢磨方向' : '接管已关'))
    if (r?.ok !== false) load()
  }

  /** 小闹钟（A1）：面板代设/关闭，走与工具同一份 store */
  const addReminder = async () => {
    const at = String(remindAt || '').trim()
    const note = String(remindNote || '').trim()
    if (!at || !note) return toast('填好时间和提醒内容')
    const repeat = String(remindRepeat || 'none')
    const weekdays = repeat === 'daily' ? String(remindWeekdays || '').trim() : ''
    const intervalMin = repeat === 'interval' ? Number(remindInterval) : undefined
    if (repeat === 'interval' && (!Number.isFinite(intervalMin) || intervalMin < 1 || intervalMin > 10080)) {
      return toast('间隔填 1–10080 之间的分钟数')
    }
    const until = repeat !== 'none' ? String(remindUntil || '').trim() : ''
    const r = await post('/autotelic/reminders', { at, note, repeat, weekdays, intervalMin, until })
    toast(r?.ok === false ? (r.message || '没记上') : (r.message || '记下了'))
    if (r?.ok !== false) { setRemindAt(''); setRemindNote(''); setRemindUntil(''); load() }
  }
  const closeReminder = async (id) => {
    const r = await post('/autotelic/reminders', { action: 'close', id })
    toast(r?.ok === false ? (r.message || '没关掉') : '小闹钟已关闭')
    if (r?.ok !== false) load()
  }

  const clampNum = (raw, min, max, label) => {
    const n = Number(raw)
    if (!Number.isFinite(n)) { toast(`${label}要填数字（${min}–${max}）`); return min }
    const v = Math.min(max, Math.max(min, Math.round(n)))
    if (v !== n) toast(`${label}已按 ${min}–${max} 调整`)
    return v
  }

  /** 节奏预算数字控件：label + 说明 + clamp + 即存，避免每条复制一大段 */
  const NumRow = ({ label, hint, k, min, max, suffix }) => h('label', {
    style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 },
    title: hint || '',
  },
    label,
    h('input', {
      className: 'roost-input', type: 'number', min, max, style: { width: 54 },
      value: c[k] ?? '',
      onChange: (e) => patch({ [k]: clampNum(e.target.value, min, max, label) }),
    }),
    suffix || '')

  /**
   * 节奏预设（阶段 6 第 2 项）：只用本仓真实存在的 autotelic 键，
   * 不抄对方 PRESETS（它们的排程键 quietFrom/quietTo 与本页排程键不对齐，
   * 套用后作息静默不生效——那是对方的坑，不是要对齐的能力）。
   */
  const RHYTHM_PRESETS = {
    conservative: { label: '保守', maxPerDay: 1, heartbeatMin: 0, stuckHours: 24, failLimit: 1, allowAct: false },
    normal: { label: '默认', maxPerDay: 2, heartbeatMin: 0, stuckHours: 12, failLimit: 2, allowAct: false },
    active: { label: '活跃', maxPerDay: 4, heartbeatMin: 30, stuckHours: 6, failLimit: 3, allowAct: false },
  }
  const applyPreset = async (key) => {
    const p = RHYTHM_PRESETS[key]
    if (!p) return
    const r = await saveCfg({ autotelic: { ...(config?.autotelic || {}), ...p } })
    toast(r?.ok === false ? (r.message || '没存上') : `已套用「${p.label}」预设，记得点保存种子才生效于立项`)
    if (r?.ok !== false) await load()
  }

  const saveSeeds = async () => {
    const list = seeds.split('\n').map((x) => x.trim()).filter(Boolean)
    const r = await post('/autotelic/seeds', { seeds: list })
    setSeedsDirty(false)
    toast(r.message || '已保存')
    await load()
  }

  const run = async (what) => {
    setBusy(what)
    /** 逐条写死路径：动态拼 `/autotelic/` + what 会让「路由对齐」检查找不到入口 */
    const r = what === 'review'
      ? await post('/autotelic/review', {})
      : what === 'preview'
        ? await get('/autotelic/preview')
        : what === 'decide'
          ? await post('/autotelic/decide', {})
          : what === 'think'
            ? await post('/autotelic/think', {})
            : await post('/autotelic/step', {})
    setBusy('')
    if (r?.ok === false) return toast(r.reason || r.message || '没成')
    if (what === 'decide') { setDecision(r); return }
    if (what === 'preview') { setPreview(r); return }
    if (what === 'review') { setReview(r.text || ''); await load(); return }
    if (what === 'think') toast(`立项：${r.project?.text || ''}`)
    if (what === 'step') toast('推进了一步')
    await load()
  }

  const showLedger = async () => {
    const r = await get('/autotelic/recent?limit=20')
    setLedger(ledger ? null : (r?.rows || []))
  }

  /** 决策链审计：链完整性 + 尾部 20 行（断点只标「开过新链段」，不判死） */
  const showDecisions = async () => {
    if (decisions) { setDecisions(null); return }
    const r = await get('/autotelic/decisions')
    if (r?.ok === false) return toast(r.message || '读不到决策链')
    setDecisions(r)
  }

  /** 让她自己调松节奏：只发 TUNABLE 里的键，其余后端会拒 */
  const tuneRhythm = async () => {
    const r = await post('/autotelic/tune', {
      patch: { minIntervalMinutes: 60, maxIntervalMinutes: 180, maxPerDay: Math.min(6, (config?.autotelic?.maxPerDay ?? 2) + 1) },
    })
    toast(r?.ok === false ? (r.message || '没调成') : (r.message || '调好了'))
    if (r?.ok !== false) await load()
  }

  const showPending = async () => {
    const r = await get('/autotelic/pending')
    setPending(pending ? null : (r?.rows || []))
  }

  const actPending = async (id, approve) => {
    const r = await post('/autotelic/confirm', { id, approve })
    if (r?.ok === false) return toast(r.message || '没成')
    /** 回显后端真实终态（阶段 6 第 9/14 项）：不拿固定文案假装执行成功 */
    const result = r.result || {}
    const status = String(result.status || '').toLowerCase()
    const why = String(result.why || '')
    const label = status === 'done' ? '执行完成'
      : status === 'aborted' ? '已作废'
        : status === 'queued' ? '仍排队等确认'
          : status === 'unknown' ? '这张单已不在队列' : (approve ? '已确认' : '已取消')
    toast(why ? `${label}：${why.slice(0, 60)}` : label)
    const fresh = await get('/autotelic/pending')
    setPending(fresh?.rows || [])
    await load()
  }

  const submitCorrection = async () => {
    const text = String(correction || '').trim()
    if (text.length < 2) return toast('先写点内容（如「别再做这种发链接的事」）')
    const r = await post('/autotelic/correct', { text })
    if (r?.ok === false) return toast(r.message || '没成')
    /** 回显实际入表结果（阶段 6 第 9 项）：抑制/偏好各记了什么 */
    const changes = []
    if (Array.isArray(r.suppressed) && r.suppressed.length) changes.push(`抑制 ${r.suppressed.length} 条`)
    if (Array.isArray(r.preferred) && r.preferred.length) changes.push(`偏好 ${r.preferred.length} 条`)
    toast(changes.length ? `纠偏已记下：${changes.join('、')}` : '纠偏已记下')
    setCorrection('')
    showFeedback()
  }

  const showFeedback = async () => {
    const r = await get('/autotelic/feedback')
    setFeedbackState(feedbackState ? null : (r?.state || null))
  }

  const showSkills = async () => {
    const r = await get('/autotelic/skills')
    setSkillState(skillState ? null : (r?.state || null))
  }

  const runTicket = async () => {
    let ticket
    try { ticket = JSON.parse(ticketDraft) } catch { return toast('行动单不是合法 JSON') }
    setBusy('execute')
    try {
      const r = await post('/autotelic/execute', ticket)
      if (r?.ok === false) return toast(r.message || r.why || '没成')
      toast(`执行结果：${r.status || 'done'}`)
      setTicketDraft('')
      await showPending()
    } finally { setBusy('') }
  }

  const c = config?.autotelic || {}
  const t = st?.today
  const chain = st?.ledger?.chain

  return h('div', { className: 'roost-at-page' },
    h(Sec, {
      n: '01', title: '总控与状态',
      right: h('button', {
        type: 'button', className: 'roost-btn',
        onClick: () => patch({ enabled: c.enabled !== true }),
      }, c.enabled ? '关掉' : '打开'),
    },
    h('div', { className: 'roost-note', style: { margin: 0 } },
      '给她一点自己的时间：自己挑一件事琢磨、记进哈希链账本。默认全关——'
      + '不开就一行代码都不跑；开了也默认只能想、不能动手，产物只进账本和这里，不会发到 QQ。'),

    h('div', { className: 'roost-at-status' },
      h(Pill, { tone: c.enabled ? 'ok' : '' }, c.enabled ? '已开' : '关着'),
      h(Pill, null, `今天：立项 ${t?.projects ?? 0} · 推进 ${t?.steps ?? 0} · 被拦 ${t?.denies ?? 0}`),
      h(Pill, { tone: chain?.ok ? 'ok' : 'bad' },
        chain?.ok ? `账本 ${st?.ledger?.total ?? 0} 条，链完整` : `账本断在第 ${st?.ledger?.brokenAt} 条`),
      st?.stuck ? h(Pill, { tone: 'warn' }, '连续失败后卡住了') : null),

    /** 能力状态条：被拦原因直接可见，别让人点了按钮才知道为什么没反应（阶段 0） */
    st?.capability
      ? h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        h('div', { style: { color: st.capability.ok ? 'var(--ok)' : 'var(--warn)' } },
          st.capability.headline),
        h('div', null, st.capability.tool),
        h('div', { className: 'roost-muted', style: { fontSize: 11 } }, st.capability.note),
        /** 阶段 2：只读环境接口带出真实闸门位置，让「允许动手」的边界可查 */
        env?.toolGate
          ? h('div', { className: 'roost-muted', style: { fontSize: 11, marginTop: 4 } },
            `工具闸门：${env.toolGate === 'host-global-guard' ? '宿主全局守卫（危险命令无确认窗口时直接拒）' : env.toolGate}`)
          : null,
        Array.isArray(st.constraints) && st.constraints.length
          ? h('div', { style: { fontSize: 11, marginTop: 4 } },
            `主人约束 ${st.constraints.length} 条（立项时代码硬校验，触犯直接否决，不靠模型自判）：${st.constraints.map((x) => x.slice(0, 40)).join('；')}`)
          : null)
      : null,

    st?.project
      ? h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        `当前在想：${st.project.text}（已推进 ${st.project.steps ?? 0} 次）`)
      : null,

    ),
    h(Sec, { n: '02', title: '节奏与预算' },
      h('div', { className: 'roost-at-rows' },
        h(AtRow, { label: '她能做什么', hint: '关着只能想；开了才允许执行行动单' },
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            h('input', {
              type: 'checkbox', checked: c.allowAct === true,
              onChange: (e) => patch({ allowAct: Boolean(e.target.checked) }),
            }), '允许动手（关着只能想）'),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            h('input', {
              type: 'checkbox', checked: c.followUpCandidate !== false,
              onChange: (e) => patch({ followUpCandidate: Boolean(e.target.checked) }),
            }), '到期的事可主动提起（默认开）')),
        h(AtRow, { label: '节奏预设与额度', hint: '预设一键填入，数字还能单独改；保存即生效' },
          ...Object.entries(RHYTHM_PRESETS).map(([k, p]) => h('button', {
            type: 'button', className: 'roost-btn', key: k,
            title: `一键套用${p.label}节奏（maxPerDay=${p.maxPerDay}、心跳=${p.heartbeatMin}分、卡住=${p.stuckHours}时）`,
            onClick: () => applyPreset(k),
          }, p.label)),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            '一天最多',
            /** 滑块 + 数字双联（阶段 6 第 4 项）：拖滑块或直接填数，同一处落盘 */
            h('input', {
              type: 'range', min: 0, max: 12, step: 1,
              style: { width: 80 }, value: Math.min(12, c.maxPerDay ?? 2),
              onChange: (e) => patch({ maxPerDay: Number(e.target.value) }),
            }),
            h('input', {
              className: 'roost-input', type: 'number', min: 0, max: 12,
              style: { width: 60 }, value: c.maxPerDay ?? 2,
              onChange: (e) => patch({ maxPerDay: clampNum(e.target.value, 0, 12, '一天最多次数') }),
            }), '次')),

    /**
     * 安静时段（阶段 6 第 5 项）：我方语义「起止相同 = 不设」，等价对方的
     * 「清空=关」；两个数字输入钳到 0–23 点。显示出来而不藏在 JSON 全文组里。
     */
        h(AtRow, { label: '安静时段', hint: '起止相同 = 不设；填 0–23 点' },
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 } },
            '从',
            h('input', {
              className: 'roost-input', type: 'number', min: 0, max: 23, style: { width: 52 },
              value: c.quietStartHour ?? 0,
              onChange: (e) => patch({ quietStartHour: clampNum(e.target.value, 0, 23, '安静起始小时') }),
            }), '点'),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 } },
            '到',
            h('input', {
              className: 'roost-input', type: 'number', min: 0, max: 23, style: { width: 52 },
              value: c.quietEndHour ?? 0,
              onChange: (e) => patch({ quietEndHour: clampNum(e.target.value, 0, 23, '安静结束小时') }),
            }), '点'),
          h('span', { className: 'roost-muted', style: { fontSize: 11 } },
            c.quietStartHour === c.quietEndHour ? '起止相同 = 不设' : '这段时间不自己琢磨事')),

        h('div', { className: 'roost-at-block' },
          h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 4 } }, '预算额度'),
          h('div', { className: 'roost-at-rows' },
            h(AtRow, { label: '立项 / 任务 / 步数 / 动作', hint: 'minCuriosity 不补——我方三段决策不是数值阈值' },
              h(NumRow, { label: '一轮最多立项', k: 'maxCandidates', min: 1, max: 5, hint: 'planner 产出的候选最多立几张单' }),
              /** 同时任务上限（P3）：接任务账本 book.js 的 maxActive，超了新任务会被拒 */
              h(NumRow, {
                label: '同时进行的任务', k: 'maxTasksActive', min: 1, max: 40,
                hint: '任务账本里同时挂几个 active；满了就不再立新任务，旧的让位或被拒',
              }),
              h(NumRow, { label: '单任务步数', k: 'maxSteps', min: 1, max: 32, hint: '一张行动单最多走几步' }),
              h(NumRow, { label: '动作数/小时', k: 'budgetActionsPerHour', min: 1, max: 120, hint: '执行器之外的硬闸，防一晚上狂动手' })),
            h(AtRow, { label: '输出上限', hint: '单步产出多少字封顶；只管长度，不管账本总大小' },
              h(NumRow, {
                label: '一步最多写', k: 'maxOutputChars', min: 200, max: 8000,
                suffix: '字', hint: '默认 1200；一步写太长会把账本和预览撑爆',
              })),
            h(AtRow, { label: '每日复盘', hint: '到点或攒够，先到者为准' },
              h(NumRow, { label: '每日一页几点', k: 'dailyReviewHour', min: 0, max: 23, suffix: '点', hint: '到点自动做一次每日复盘，与手动模式无关' }),
              h(NumRow, { label: '攒几件才评', k: 'minBatchForReview', min: 1, max: 20, suffix: '件', hint: '攒够账本行数就提前复盘，先到者为准' })),
            h(AtRow, { label: '做梦窗口', hint: '窗口外不自动做；面板手动点不受限。清空 = 关闭窗口限制' },
              h('input', {
                type: 'time', className: 'roost-input', style: { width: 88 },
                value: c.dreamFrom ?? '03:00',
                onChange: (e) => patch({ dreamFrom: e.target.value }),
              }), '–',
              h('input', {
                type: 'time', className: 'roost-input', style: { width: 88 },
                value: c.dreamTo ?? '05:00',
                onChange: (e) => patch({ dreamTo: e.target.value }),
              }))))),
    ),
    h(Sec, { n: '03', title: '她的手（高风险 · 默认全关）' },

    /**
     * 她的手（批次3）：两个高风险开关。开了等于允许模型在本机执行自己写的代码。
     * 风险必须写在界面上，不能只写代码注释——用户点之前要看见。
     */
    h('div', { className: 'roost-note', style: { margin: '0 0 8px' } },
      '开了等于允许她在这台机器上跑自己写的代码。沙箱只做三件事：不继承密钥环境变量、超时强杀、'
      + '只能写自己的数据目录——**不隔离运行时能力**。框架源码 src/ 永远碰不到。'),
    h('div', { className: 'roost-at-block' },
      h('div', { className: 'roost-at-rows' },
        h(AtRow, { label: '跑代码与写模块', hint: '两个开关都默认关，逐个确认再开' },
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            h('input', {
              type: 'checkbox', checked: c.allowPython === true,
              onChange: (e) => patch({ allowPython: Boolean(e.target.checked) }),
            }), '允许跑 Python'),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            h('input', {
              type: 'checkbox', checked: c.allowUserModules === true,
              onChange: (e) => patch({ allowUserModules: Boolean(e.target.checked) }),
            }), '允许写用户模块'),
          h(NumRow, { label: '脚本超时', k: 'scriptTimeoutMs', min: 5000, max: 600000, suffix: '毫秒', hint: '到点强杀（Windows 走 taskkill 连子进程一起杀）' })),
        h(AtRow, { label: 'Python 解释器', hint: '留空自动探测；探测结果缓存 24 小时' },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, flex: 1 } },
            'Python 解释器：',
            h('input', {
              className: 'roost-input', type: 'text', style: { flex: 1, minWidth: 160 },
              value: c.pythonBin ?? '', placeholder: '留空自动探测',
              onChange: (e) => patch({ pythonBin: e.target.value }),
            }),
          /** 重新检测（P3 前端对照补齐）：真起子进程探一次，结果写缓存 */
          h('button', {
            type: 'button', className: 'roost-btn', disabled: busy,
            title: '真起一次 python --version 探测解释器，结果缓存 24 小时',
            onClick: async () => {
              setBusy('env')
              try {
                const r = await post('/autotelic/env', {})
                const bin = r?.env?.pythonBin || ''
                toast(r?.ok === false ? (r.message || '没探到') : (bin ? `探到了：${bin}（${r.env?.version || ''}）` : '没探到可用 Python'))
                await load()
              } finally { setBusy('') }
            },
          }, busy === 'env' ? '检测中…' : '重新检测'))))),
    ),
    h(Sec, { n: '04', title: '预览与决策' },

    h('div', { style: { fontSize: 11.5, marginBottom: 6 } }, '她想琢磨的方向（一行一个，空着就不立项）：'),
    h('textarea', {
      className: 'roost-input', rows: 3, value: seeds,
      placeholder: '比如：怎么把话说得更像人 / 群里冷场时该说什么',
      style: { width: '100%', resize: 'vertical', fontSize: 12 },
      onChange: (e) => { setSeeds(e.target.value); setSeedsDirty(true) },
    }),
    h('div', { className: 'roost-at-actions' },
      h('button', { type: 'button', className: 'roost-btn', disabled: !seedsDirty, onClick: saveSeeds }, '保存种子'),
      h('button', { type: 'button', className: 'roost-btn', disabled: Boolean(busy), onClick: () => run('preview') },
        busy === 'preview' ? '算着…' : '看会选哪个'),
      h('button', { type: 'button', className: 'roost-btn', disabled: Boolean(busy), onClick: () => run('think') },
        busy === 'think' ? '想…' : '立项（想一轮）'),
      h('button', { type: 'button', className: 'roost-btn', disabled: Boolean(busy), onClick: () => run('step') },
        busy === 'step' ? '推进中…' : '推进一步'),
      h('button', { type: 'button', className: 'roost-btn', disabled: Boolean(busy), onClick: () => run('review') }, '今日复盘'),
      h('button', { type: 'button', className: 'roost-btn', disabled: Boolean(busy), onClick: () => run('decide') },
        busy === 'decide' ? '决策中…' : '三段决策'),
      h('button', { type: 'button', className: 'roost-btn', onClick: showSkills }, skillState ? '收起技能层' : '技能层'),
      h('button', { type: 'button', className: 'roost-btn', onClick: showFeedback }, feedbackState ? '收起反馈表' : '反馈表'),
      h('button', { type: 'button', className: 'roost-btn', onClick: showPending }, pending ? '收起确认队列' : '确认队列'),
      h('button', { type: 'button', className: 'roost-btn', onClick: showLedger }, ledger ? '收起账本' : '看账本'),
      /** P2：决策链审计（哈希链完整性 + 尾部 20 行） */
      h('button', { type: 'button', className: 'roost-btn', onClick: showDecisions }, decisions ? '收起决策链' : '决策链'),
      /** P2：她自己调节奏（只许动 TUNABLE 那几个键） */
      h('button', {
        type: 'button', className: 'roost-btn',
        title: '让她自己把醒着窗口/间隔/每日轮次调松或调紧（其余键主人面板改）',
        onClick: tuneRhythm,
      }, '让她调松一点')),

    preview
      ? h('div', { className: 'roost-at-block' },
        h('div', { className: 'roost-at-status', style: { marginBottom: 4 } },
          h(Pill, { tone: preview.ok ? 'ok' : 'warn' }, preview.ok ? '看会选这个' : '选不出来'),
          preview.ok
            ? h(Pill, null, `${preview.project.text} · 分 ${preview.project.score}`)
            : h(Pill, null, preview.reason || '没给原因')),
        (preview.rejected || []).length
          ? h('div', { className: 'roost-muted', style: { fontSize: 11 } },
            '先放着：' + preview.rejected.map((x) => `${x.text}（${x.reason}）`).join('；'))
          : null)
      : null,

    /** 三段决策结果：四态 verdict + 行动单 + 无出处作废原因，全链路可回查 */
    decision
      ? h('div', { className: 'roost-at-block' },
        h('div', { className: 'roost-at-status', style: { marginBottom: 4 } },
          h(Pill, {
            tone: decision.outcome === 'tickets' ? 'ok' : decision.outcome === 'all-dead' ? 'warn' : 'bad',
          }, decision.outcome === 'tickets'
            ? `立项 ${(decision.tickets || []).length} 张行动单`
            : decision.outcome === 'all-dead' ? '这一轮全灭' : `出错：${decision.error || ''}`),
          h(Pill, null, `候选 ${(decision.candidates || []).length} 个 · 把关 ${(decision.verdicts || []).length} 道`)),
        (decision.candidates || []).length
          ? h('div', { className: 'roost-muted', style: { fontSize: 11, marginTop: 4 } },
            '候选：' + decision.candidates.map((x) => `${x.title}（${x.tag}）`).join('；'))
          : null,
        (decision.verdicts || []).length
          ? h('div', { className: 'roost-muted', style: { fontSize: 11, marginTop: 4 } },
            '把关：' + decision.verdicts.map((v, i) => `${i + 1}:${v}`).join(' · '))
          : null,
        (decision.deadReasons || []).length
          ? h('div', { style: { fontSize: 11, marginTop: 4, color: 'var(--warn)' } },
            '无出处作废：' + decision.deadReasons.join('；'))
          : null,
        (decision.tickets || []).length
          ? h('div', { className: 'roost-muted', style: { fontSize: 11, marginTop: 4 } },
            '行动单：' + decision.tickets.map((t) => `${t.id}（${t.intent}）`).join('；'))
          : null)
      : null,

    /** 反馈与冷却（阶段 1 对齐）：没人回多久算负反馈、冷到多少先停一停 */
    h('div', { className: 'roost-at-block' },
      h('div', { style: { fontSize: 12.5, fontWeight: 600, marginBottom: 5 } }, '反馈与冷却'),
      h('div', { className: 'roost-muted', style: { fontSize: 11, marginBottom: 6 } },
        '主动投递后没人回，过这么久记一次负反馈；冷到阈值先 park，半衰期越短忘得越快。'),
      h('div', { className: 'roost-at-rows' },
        h(AtRow, { label: '没人回多久算负反馈', hint: '小时；默认 48' },
          h(NumRow, { label: '等', k: 'responseWindowHours', min: 1, max: 720, suffix: '小时' })),
        h(AtRow, { label: '冷到多少先 park', hint: '默认 3；到点先暂停这类方向' },
          h(NumRow, { label: '阈值', k: 'chillParkThreshold', min: 1, max: 20, suffix: '级' })),
        h(AtRow, { label: '冷度半衰期', hint: '默认 14 天；越小忘得越快' },
          h(NumRow, { label: '半衰期', k: 'chillHalfLifeDays', min: 1, max: 365, suffix: '天' })))),

    /** 执行区：贴一张行动单 JSON，走三级分级/硬禁区/确认队列（阶段 4） */
    h('div', { className: 'roost-note', style: { marginTop: 8 } },
      h('div', { style: { fontSize: 12, marginBottom: 4 } }, '执行行动单（贴 JSON；touch-owner 类会先排队等确认）'),
      h('div', { className: 'roost-muted', style: { fontSize: 11, marginBottom: 4 } },
        '旧式无快照单需写 "legacy": true；带 evidenceSnapshot 的行动单照常（216 守卫）'),
      h('textarea', {
        value: ticketDraft,
        onChange: (e) => setTicketDraft(e.target.value),
        placeholder: '{"id":"t1","intent":"整理笔记","tag":"未完成","steps":[{"desc":"读一遍","level":"read-only"}],"budget":{"maxSteps":4,"timeoutMs":120000},"ownerSide":false}',
        rows: 3,
        style: { width: '100%', fontFamily: 'monospace', fontSize: 11 },
      }),
      h('button', { type: 'button', className: 'roost-btn', disabled: busy === 'execute', onClick: runTicket, style: { marginTop: 4 } },
        busy === 'execute' ? '执行中…' : '执行这张单')),

    ),
    h(Sec, { n: '05', title: '方向与规矩' },
    /** 主人纠偏（阶段 4）：别做 X → 抑制表；多干这种 → 偏好表 */
    h('div', { className: 'roost-note', style: { marginTop: 0 } },
      h('div', { style: { fontSize: 12, marginBottom: 4 } }, '给她立规矩（「别再做…」会硬拦；「多干这种…」会加权）'),
      h('input', {
        type: 'text', value: correction,
        onChange: (e) => setCorrection(e.target.value),
        placeholder: '别再做这种发链接的事了',
        style: { width: '70%', fontSize: 12 },
      }),
      h('button', { type: 'button', className: 'roost-btn', style: { marginLeft: 6 }, onClick: submitCorrection }, '记下'),),

    h('div', { className: 'roost-at-block' },
      h('div', { style: { fontSize: 12.5, fontWeight: 600, marginBottom: 5 } }, '硬约束与确认（不由模型自判）'),
      h('div', { className: 'roost-muted', style: { fontSize: 11, marginBottom: 6 } },
        '硬约束在立项时由代码校验，触犯直接否决；默认碰主人侧要先确认。'),
      h('div', { className: 'roost-at-rows' },
        h(AtRow, { label: '主人硬约束', hint: '一行一条；触犯的候选直接否决' },
          h('textarea', {
            className: 'roost-input', rows: 2, value: c.constraintRules ?? '',
            placeholder: '一行一条，例如：别发外网链接',
            style: { width: '100%', resize: 'vertical', fontSize: 11 },
            onChange: (e) => patch({ constraintRules: e.target.value }),
          })),
        h(AtRow, { label: '碰主人侧先确认', hint: '默认要确认；关掉等于放弃这道闸' },
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            h('input', {
              type: 'checkbox', checked: c.autoConfirmOwner !== true,
              onChange: (e) => patch({ autoConfirmOwner: !e.target.checked }),
            }), '要主人确认（默认）'),
          h(NumRow, {
            label: '等', k: 'confirmWindowMinutes', min: 1, max: 10080,
            suffix: '分钟', hint: '默认 720；超时自动取消',
          })))),

    skillState
      ? h('div', { className: 'roost-note', style: { marginTop: 8, fontSize: 11 } },
        h('div', null, `技能层：记忆 ${(skillState.memory || []).length} · 技能 ${(skillState.skills || []).length} · 本能 ${(skillState.instinct || []).length}`),
        (skillState.instinct || []).length
          ? h('div', { style: { marginTop: 4 } }, '本能：' + skillState.instinct.map((x) => `${x.title}（${x.score}）`).join('；'))
          : h('div', { className: 'roost-muted', style: { marginTop: 4 } }, '还没有晋升到本能层的技能——真实复用攒够才会晋升'))
      : null,

    feedbackState
      ? h('div', { className: 'roost-note', style: { marginTop: 8, fontSize: 11 } },
        h('div', null, `抑制 ${Object.keys(feedbackState.suppress || {}).length} 条 · 偏好 ${Object.keys(feedbackState.prefer || {}).length} 条 · park ${Object.keys(feedbackState.park || {}).length} 条`),
        !Object.keys(feedbackState.suppress || {}).length
          && !Object.keys(feedbackState.prefer || {}).length
          && !Object.keys(feedbackState.park || {}).length
          ? h('div', { className: 'roost-muted', style: { marginTop: 4 } }, '还没立过规矩——上面写「别做 X」或「多干这种」就会记在这里。')
          : null,
        feedbackState.breaker?.needsReview ? h('div', { style: { color: 'var(--warn)', marginTop: 4 } }, '⚠ 熔断待检视：她连续全灭或被叫停，先看看是不是规矩太紧') : null)
      : null,

    /** 她的小闹钟（A1）：到点叫醒她，她真说的话投递到设闹钟的那个私聊，`<<skip>>` 不发 */
    h('div', { className: 'roost-at-block' },
      h('div', { style: { fontSize: 12.5, fontWeight: 600, marginBottom: 5 } }, '小闹钟：代她设一条 / 看待触发'),
      h('div', { className: 'roost-muted', style: { fontSize: 11, marginBottom: 8, lineHeight: 1.6 } },
        '这里是**操作**：替她记一条、看哪些还没触发、关掉某条。'
        + '开关（允许她自己设 / 问了没回会轻追 / 失败重试）和上限在「主动搭话 → 05 她的小闹钟与追问」页。'
        + '默认一次性；选重复方式后到点会续下一次。她决定说才发，回 <<skip>> 就不发。'),
      h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 } },
        h('input', {
          type: 'text', className: 'roost-input', value: remindAt,
          onChange: (e) => setRemindAt(e.target.value),
          placeholder: '2026-11-26 17:30 或 一分钟后', style: { width: 175, fontSize: 11 },
        }),
        h('input', {
          type: 'text', className: 'roost-input', value: remindNote,
          onChange: (e) => setRemindNote(e.target.value),
          placeholder: '提醒她做什么', style: { flex: 1, minWidth: 130, fontSize: 11 },
        }),
        h('button', { type: 'button', className: 'roost-btn', onClick: addReminder }, '设一条')),
      h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 6, fontSize: 11 } },
        h('span', { className: 'roost-muted' }, '重复：'),
        h(Dropdown, {
          className: 'roost-input', style: { width: 'auto', padding: '3px 8px', fontSize: 11 },
          value: remindRepeat, onChange: (e) => setRemindRepeat(e.target.value),
        },
          h('option', { value: 'none' }, '不重复（一次性）'),
          h('option', { value: 'daily' }, '每天 / 指定星期'),
          h('option', { value: 'weekdays' }, '工作日（周一至五）'),
          h('option', { value: 'interval' }, '每隔 N 分钟'),
        ),
        remindRepeat === 'daily'
          ? h('input', {
            type: 'text', className: 'roost-input', value: remindWeekdays,
            onChange: (e) => setRemindWeekdays(e.target.value),
            placeholder: '星期 0-6 逗号分隔，如 1,3,5；空=每天', style: { width: 210, fontSize: 11 },
          })
          : null,
        remindRepeat === 'interval'
          ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
            h('span', { className: 'roost-muted' }, '每'),
            h('input', {
              type: 'number', className: 'roost-input', value: remindInterval, min: 1, max: 10080,
              onChange: (e) => setRemindInterval(e.target.value), style: { width: 70, fontSize: 11 },
            }),
            h('span', { className: 'roost-muted' }, '分钟'))
          : null,
        remindRepeat !== 'none'
          ? h('input', {
            type: 'text', className: 'roost-input', value: remindUntil,
            onChange: (e) => setRemindUntil(e.target.value),
            placeholder: '截止（可选）2026-12-31 09:00', style: { width: 190, fontSize: 11 },
          })
          : null,
      ),
      reminders.length
        ? h('div', { className: 'roost-list' },
          reminders.map((r) => h('div', { key: r.id, className: 'roost-item' },
            h('span', { className: 't' }, `${r.atText} · ${r.note}${r.repeat && r.repeat !== 'none' ? ` · ⟳ ${r.repeat === 'daily' ? (r.weekdays?.length ? `周${r.weekdays.join('/')}` : '每天') : r.repeat === 'weekdays' ? '工作日' : `每${r.intervalMin}分`}${r.until ? ` 至 ${reminderUntilText(r.until)}` : ''}` : ''}`),
            h('button', { type: 'button', className: 'roost-btn', style: { marginLeft: 6 }, onClick: () => closeReminder(r.id) }, '关闭'))))
        : h('div', { className: 'roost-muted', style: { fontSize: 11 } }, '还没有待触发的小闹钟。')),

    ),
    h(Sec, { n: '06', title: '账本与复盘' },
    pending
      ? h('div', { className: 'roost-note', style: { marginTop: 0 } },
        pending.length
          ? pending.map((x) => h('div', { key: x.ticketId || x.id, className: 'roost-item', style: { marginBottom: 4 } },
            h('span', null, `${x.ticketId || x.id} · ${x.ticket?.intent || ''}（等主人确认）`),
            h('button', { type: 'button', className: 'roost-btn', style: { marginLeft: 6 }, onClick: () => actPending(x.ticketId || x.id, true) }, '确认'),
            h('button', { type: 'button', className: 'roost-btn', style: { marginLeft: 4 }, onClick: () => actPending(x.ticketId || x.id, false) }, '取消')))
          : h('div', { className: 'roost-muted', style: { fontSize: 11 } }, '确认队列是空的。'))
      : null,

    review
      ? h('div', { className: 'roost-note', style: { marginTop: 8, whiteSpace: 'pre-wrap' } }, review)
      : null,

    /** 账本筛选/分页（P3）：平级独立块，不与账本列表嵌套 */
    ledger
      ? h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginTop: 8 } },
        h('button', { type: 'button', className: 'roost-btn', onClick: () => { setLedgerFilter('all'); setLedgerPage(0) } }, '全部'),
        h('button', { type: 'button', className: 'roost-btn', onClick: () => { setLedgerFilter('project'); setLedgerPage(0) } }, '立项'),
        h('button', { type: 'button', className: 'roost-btn', onClick: () => { setLedgerFilter('step'); setLedgerPage(0) } }, '推进'),
        h('button', { type: 'button', className: 'roost-btn', onClick: () => { setLedgerFilter('ticket'); setLedgerPage(0) } }, '行动单'),
        h('button', { type: 'button', className: 'roost-btn', onClick: () => { setLedgerFilter('deny'); setLedgerPage(0) } }, '被拦'),
        h('span', { className: 'roost-muted', style: { fontSize: 11 } },
          `${ledgerPageRows.length} 条 · ${ledgerPage + 1}/${Math.max(1, Math.ceil(ledgerPageRows.length / 20))} 页`),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: ledgerPage <= 0,
          onClick: () => setLedgerPage((n) => Math.max(0, n - 1)),
        }, '上页'),
        h('button', {
          type: 'button', className: 'roost-btn',
          disabled: (ledgerPage + 1) * 20 >= ledgerPageRows.length,
          onClick: () => setLedgerPage((n) => n + 1),
        }, '下页'))
      : null,

    ledger
      ? h('div', { className: 'roost-list roost-scroll', style: { marginTop: 8, maxHeight: 220 } },
        ledgerPageRows.length === 0
          ? h('div', { className: 'roost-empty' }, '这个筛选下没有记录')
          : ledgerPageRows.map((r) => h('div', { key: r.seq, className: 'roost-item' },
            h('span', { className: 'd' }, `#${r.seq}`),
            h('span', { className: 't' },
              h('span', { className: 'roost-muted', style: { fontSize: 10.5, marginRight: 6 } }, r.kind),
              r.sessionId
                ? h('span', { className: 'roost-muted', style: { fontSize: 10, marginRight: 6 } },
                  `会话 ${String(r.sessionId).replace(/^autotelic-/, '').slice(0, 12)}`)
                : null,
              r.verdict
                ? h('span', { style: { fontSize: 10, marginRight: 6, color: r.verdict === 'pass' ? 'var(--ok)' : 'var(--warn)' } }, r.verdict)
                : null,
              Array.isArray(r.evidence) && r.evidence.length
                ? h('span', { className: 'roost-muted', style: { fontSize: 10, marginRight: 6 } }, `证据 ${r.evidence.length}`)
                : null,
              String(r.note || '').slice(0, 120),
              h('button', {
                type: 'button', className: 'roost-btn', style: { marginLeft: 6 },
                onClick: () => openTaskDetail(r.payload?.id || r.id || r.taskId || r.seq),
              }, '详情')))))
      : null,

    /** 决策链审计（P2）：链状态 + 尾部 20 行；断点只说明「开过新链段」，段内防篡改仍有效 */
    decisions
      ? h('div', { className: 'roost-note', style: { marginTop: 8 } },
        h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 4 } },
          `决策链：${decisions.chain?.total ?? 0} 行 · `,
          decisions.chain?.ok === false
            ? h('span', { style: { color: 'var(--danger)' } }, `第 ${decisions.chain.brokenAt?.line} 行被改过（${decisions.chain.brokenAt?.reason}）`)
            : h('span', { style: { color: 'var(--ok)' } }, '完整'),
          (decisions.chain?.breaks || []).length
            ? h('span', { className: 'roost-muted', style: { fontSize: 11 } }, `（${decisions.chain.breaks.length} 处新链段）`)
            : null),
        h('div', { className: 'roost-list roost-scroll', style: { maxHeight: 200 } },
          (decisions.tail || []).map((d, i) => h('div', { key: i, className: 'roost-item' },
            h('span', { className: 'd' }, String(d.phase || '?')),
            h('span', { className: 't' },
              h('span', { className: 'roost-muted', style: { fontSize: 10.5, marginRight: 6 } },
                d.ts ? new Date(d.ts).toLocaleTimeString('zh-CN') : ''),
              String(d.payload?.intentTitle || d.payload?.ticketId || d.payload?.next || '').slice(0, 80))))))
      : null,

    /** A3/A4/A5/A6 治理区：按日复盘 / 提案 / 收窄接管 */
    h('div', { className: 'roost-at-block' },
      h('div', { style: { fontSize: 12.5, fontWeight: 600, marginBottom: 6 } }, '复盘 · 提案 · 她自己调方向'),
      h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 } },
        h('input', {
          type: 'text', className: 'roost-input', value: dayDate,
          onChange: (e) => setDayDate(e.target.value), placeholder: 'YYYY-MM-DD', style: { width: 130, fontSize: 11 },
        }),
        h('button', { type: 'button', className: 'roost-btn', onClick: openDayDetail }, '看那天'),
        h('button', { type: 'button', className: 'roost-btn', onClick: extractProposal }, '从那天的梦提提案'),
        /** 自驱刊物（P3）：每日一页 + 梦，与上面的聊天日记不是一回事 */
        h('button', {
          type: 'button', className: 'roost-btn',
          onClick: async () => {
            const r = await get('/autotelic/journal').catch(() => null)
            setJournal(r?.ok ? r : { daily: [], dreams: [], empty: true })
          },
        }, '翻自驱刊物')),
      h('div', { className: 'roost-muted', style: { fontSize: 11, marginBottom: 6 } },
        proposals.length ? `提案 ${proposals.length} 篇：${proposals.slice(0, 5).join('、')}` : '还没有提案——填个有梦的日期点「提提案」'),
      h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, marginTop: 4 } },
        h('input', {
          type: 'checkbox', checked: takeover?.on === true,
          onChange: (e) => toggleTakeover(e.target.checked),
        }), '让她自己调整「琢磨方向」（只 seeds，改完要过 1 小时冷却；碰不到权限/配置/工具）')),

    /** 自驱刊物列表（P3）：平级独立块，与聊天日记分开 */
    journal
      ? h('div', { className: 'roost-note', style: { marginTop: 8 } },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 } },
          h('b', null, '她自己写的（每日一页 · 梦）'),
          h('button', { type: 'button', className: 'roost-btn', onClick: () => setJournal(null) }, '收起')),
        journal.empty
          ? h('div', { className: 'roost-muted', style: { fontSize: 11 } }, '还没有刊物——每天一页到点会写；做了梦也会存这里。')
          : h('div', { className: 'roost-list' },
            [...(journal.daily || []).map((x) => ({ ...x, kind: '每日一页' })),
              ...(journal.dreams || []).map((x) => ({ ...x, kind: '梦' }))]
              .slice(0, 10)
              .map((x, i) => h('div', { key: `${x.kind}-${x.day}-${i}`, className: 'roost-item' },
                h('span', { className: 'd' }, `${x.kind} ${x.day}`),
                h('span', { className: 't', style: { whiteSpace: 'pre-wrap' } }, String(x.text || '').slice(0, 300))))))
      : null,

    /** A3 任务详情弹窗 */
    taskDetail
      ? h('div', { className: 'roost-note', style: { marginTop: 8 } },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
          h('b', null, `这条任务的流水账 · ${taskDetail.rows.length} 条`),
          h('button', { type: 'button', className: 'roost-btn', onClick: () => setTaskDetail(null) }, '收起')),
        taskDetail.chainOk ? null : h('div', { style: { color: 'var(--warn)' } }, '⚠ 决策链校验没过'),
        h('div', { className: 'roost-list' },
          taskDetail.rows.map((r, i) => h('div', { key: i, className: 'roost-item' },
            h('span', { className: 'd' }, `#${r.seq ?? i} ${r.kind || ''}`),
            h('span', { className: 't' }, String(r.note || r.text || JSON.stringify(r)).slice(0, 160))))))
      : null,

    /** A6 某天复盘弹窗 */
    dayDetail
      ? h('div', { className: 'roost-note', style: { marginTop: 8 } },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
          h('b', null, `${dayDetail.date} 的复盘`),
          h('button', { type: 'button', className: 'roost-btn', onClick: () => setDayDetail(null) }, '收起')),
        dayDetail.chainOk ? null : h('div', { style: { color: 'var(--warn)' } }, '⚠ 决策链校验没过'),
        h('div', { style: { whiteSpace: 'pre-wrap', fontSize: 11.5, marginTop: 6 } },
          dayDetail.dream || '这天没做梦。',
          h('div', { className: 'roost-muted', style: { marginTop: 6 } }, `当天账本 ${dayDetail.rows.length} 条`)))
      : null,
    ),
  )
}

export { AutotelicCard, PurposeEngineBanner, PurposeStatusCard }
