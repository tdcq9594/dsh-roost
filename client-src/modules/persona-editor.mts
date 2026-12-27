import { h, useCallback, useEffect, useState } from './runtime.mjs'
import { get, post } from './requests.mjs'
import { Dropdown, Sec } from './controls.mjs'

/* ---------------- 人格（页签 key 仍是 her） ---------------- */

/**
 * `repoSeed` 只为渲染测试注入一份仓库快照。
 *
 * 生产路径不传：清单由下面的 `loadRepo()` 在挂载时拉一次。
 * 测试环境的 useEffect 不跑（要避免真打网络），没有这个口子就没法断言
 * 「未安装的行长什么样」——而这正是合并清单最关键的一段。
 */
/** 5.5：四段定义与后端 src/persona-sections.js 的 PERSONA_SECTIONS 对齐 */
const PERSONA_SECTIONS = [
  { key: 'body', label: '性格与设定', hint: '正文骨架、小节标题都留在这里；不用写「## 性格」。' },
  { key: 'firstMes', label: '开场白', hint: '主动搭话时直接用的第一句。' },
  { key: 'demos', label: '说话示例', hint: '两三轮真实对话，校准长度、语气词和标点习惯。' },
  { key: 'lore', label: '世界书', hint: '一行一条：触发词1, 触发词2 | 内容（命中才注入）。' },
]

/**
 * 5.5 分节编辑器：四个文本框 + 本地草稿恢复。
 *
 * 草稿写 localStorage 而不是内存 state：弹窗一关、面板一刷新，state 就没了，
 * 而人格正文是用户手敲的，丢一次就不想再写第二遍。只在「草稿与服务端
 * 内容不同」时才问要不要恢复，免得每次打开都弹一条。
 */
function SectionEditor({ id, toast, onSaved }) {
  const DRAFT_KEY = 'roost.persona.draft.' + id
  const [blocks, setBlocks] = useState(null)
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pendingDraft, setPendingDraft] = useState(null)
  const [err, setErr] = useState('')
  /**
   * 5.5 可选：AI 润色。`polishFor` 是当前展开的那一段的 key（不是索引——
   * 删段之后索引会错位，key 不会）。`polishDraft` 是**待用户确认**的改写，
   * 点「采用」才写进 blocks，绝不自动替换。
   */
  const [polishPresets, setPolishPresets] = useState([])
  const [polishFor, setPolishFor] = useState('')
  const [polishPreset, setPolishPreset] = useState('concise')
  const [polishNote, setPolishNote] = useState('')
  const [polishBusy, setPolishBusy] = useState(false)
  const [polishDraft, setPolishDraft] = useState(null)

  const clearDraft = () => { try { localStorage.removeItem(DRAFT_KEY) } catch {} }
  const load = useCallback(async () => {
    setErr('')
    const r = await get('/personas/sections?id=' + encodeURIComponent(id))
    if (r?.ok === false) { setErr(r.message || '读不到分节'); return }
    /** 段名与内容由服务端自动识别，前端只负责改 / 加 / 删 */
    const fresh = r?.blocks || []
    setBlocks(fresh)
    /** 预设清单只有服务端一份，别在前端另抄 */
    setPolishPresets(Array.isArray(r?.polishPresets) ? r.polishPresets : [])
    setDirty(false)
    try {
      const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null')
      if (d && Array.isArray(d.blocks) && JSON.stringify(d.blocks) !== JSON.stringify(fresh)) {
        setPendingDraft(d)
      }
    } catch {}
  }, [id])
  useEffect(() => { load() }, [load])

  const apply = (next) => {
    setBlocks(next)
    setDirty(true)
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify({ at: Date.now(), blocks: next })) } catch {}
  }
  const put = (i, field, value) => {
    apply((blocks || []).map((b, j) => j === i ? { ...b, [field]: value } : b))
  }
  const removeBlock = (i) => apply((blocks || []).filter((_, j) => j !== i))
  const addBlock = () => apply([...(blocks || []), {
    key: 'custom:' + Date.now(), title: '', titleLine: '', text: '', builtin: false, custom: true,
  }])
  /**
   * 跑一次润色。**只发这一段正文**，服务端也不写盘——拼回去是这里的事。
   * 失败只 toast，不动 blocks：润色是锦上添花，不能因为它坏了编辑。
   */
  const runPolish = async (b) => {
    const text = String(b?.text || '').trim()
    if (!text) return toast('这段是空的，没什么可改')
    setPolishBusy(true)
    const r = await post('/personas/polish', {
      id,
      text,
      preset: polishPreset,
      instruction: polishNote,
      section: b.title || '',
    })
    setPolishBusy(false)
    if (r?.ok === false) return toast(r.reason || r.message || '润色失败')
    setPolishDraft({ key: b.key, text: r.text, warnings: r.warnings || [] })
  }

  const save = async () => {
    if (!blocks) return
    setBusy(true)
    try {
      const r = await post('/personas/sections/save', { id, blocks })
      if (r?.ok === false) return toast(r.message || '没存上')
      clearDraft()
      setPendingDraft(null)
      setDirty(false)
      toast('分节已存好')
      onSaved?.()
      await load()
    } finally { setBusy(false) }
  }
  const discard = async () => {
    clearDraft()
    setPendingDraft(null)
    await load()
  }

  return h('div', null,
    h('div', { className: 'roost-note', style: { marginTop: 0 } },
      '段名和内容从原文自动识别，--- 头部原样保留；段名留空 = 无标题正文，'
      + '改名或新增的段写成 ## 段名。段数不限，可任意加删。'),
    pendingDraft
      ? h('div', { className: 'pv-warn', style: { marginTop: 8 } },
          h('span', null, `这份有一份没保存的草稿（${new Date(pendingDraft.at || 0).toLocaleString()}）。`),
          h('button', {
            type: 'button', className: 'roost-btn',
            onClick: () => { setBlocks(pendingDraft.blocks || []); setDirty(true); setPendingDraft(null) },
          }, '恢复草稿'),
          h('button', {
            type: 'button', className: 'roost-btn',
            onClick: () => { clearDraft(); setPendingDraft(null) },
          }, '删掉草稿'),
        )
      : null,
    err ? h('div', { className: 'roost-note', style: { color: 'var(--bad)', marginTop: 8 } }, err) : null,
    blocks
      ? h('div', null,
          h('div', { className: 'roost-note', style: { marginTop: 6 } },
            `自动识别出 ${blocks.length} 段；段名和内容都能改，也能加新的段。`),
          blocks.map((b, i) => {
            const spec = PERSONA_SECTIONS.find((x) => x.key === b.key)
            return h('div', {
              key: b.key || i,
              style: { borderTop: '1px solid var(--line-soft)', marginTop: 10, paddingTop: 8 },
            },
              h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                h('span', {
                  className: 'roost-note',
                  style: { margin: 0, minWidth: 88, flex: '0 0 auto' },
                }, spec ? spec.label : '自定义段'),
                h('input', {
                  className: 'roost-input', style: { flex: '1 1 190px' },
                  placeholder: '段名（留空 = 无标题正文）',
                  value: b.title || '',
                  onChange: (e) => put(i, 'title', e.target.value),
                }),
                h('button', {
                  type: 'button', className: 'roost-btn', title: '删掉这一段',
                  onClick: () => removeBlock(i),
                }, '删掉这段'),
              ),
              spec?.hint
                ? h('div', { className: 'roost-note', style: { marginTop: 2 } }, spec.hint)
                : null,
              h('textarea', {
                className: 'roost-input', spellCheck: false,
                style: {
                  width: '100%', minHeight: b.key === 'body' ? 200 : 90, marginTop: 4,
                  fontFamily: 'ui-monospace,Menlo,Consolas,monospace', fontSize: 12,
                  lineHeight: 1.7, resize: 'vertical',
                },
                value: b.text || '',
                onChange: (e) => put(i, 'text', e.target.value),
              }),

              /**
               * 5.5 可选：AI 润色。默认收起——多数时候人是自己写的，
               * 按钮常驻会让人以为「不点一下就写不好」。
               * 改写结果只做对比展示，点「采用」才替换正文。
               */
              h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 4, flexWrap: 'wrap' } },
                h('button', {
                  type: 'button', className: 'roost-btn',
                  disabled: polishBusy || !String(b.text || '').trim(),
                  onClick: () => {
                    setPolishFor(polishFor === b.key ? '' : b.key)
                    setPolishDraft(null)
                  },
                }, polishFor === b.key ? '收起润色' : '润色'),
                polishFor === b.key && polishPresets.length
                  ? h(Dropdown, {
                    className: 'roost-input', style: { width: 'auto' },
                    value: polishPreset, onChange: (e) => setPolishPreset(e.target.value),
                  }, polishPresets.map((x) => h('option', { key: x.id, value: x.id }, x.label)))
                  : null,
                polishFor === b.key
                  ? h('input', {
                    className: 'roost-input', style: { flex: '1 1 180px' },
                    placeholder: '额外要求（可不填），如「别用感叹号」',
                    value: polishNote, onChange: (e) => setPolishNote(e.target.value),
                    onKeyDown: (e) => { if (e.key === 'Enter') runPolish(b) },
                  })
                  : null,
                polishFor === b.key
                  ? h('button', {
                    type: 'button', className: 'roost-btn', disabled: polishBusy,
                    onClick: () => runPolish(b),
                  }, polishBusy ? '改着…' : '开始润色')
                  : null),

              polishFor === b.key && polishDraft && polishDraft.key === b.key
                ? h('div', {
                  className: 'roost-note',
                  style: { marginTop: 6, padding: '8px 10px', borderRadius: 8, background: 'rgba(120,120,255,.08)' },
                },
                  (polishDraft.warnings || []).map((w, wi) =>
                    h('div', { key: wi, style: { color: 'var(--warn)', fontSize: 11.5, marginBottom: 4 } }, w)),
                  h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(200px,1fr))', gap: 8 } },
                    h('div', null,
                      h('div', { className: 'roost-muted', style: { fontSize: 10.5 } }, '原文'),
                      h('div', { style: { fontSize: 11.5, lineHeight: 1.7, whiteSpace: 'pre-wrap', opacity: .75 } }, b.text)),
                    h('div', null,
                      h('div', { className: 'roost-muted', style: { fontSize: 10.5 } }, '改写'),
                      h('div', { style: { fontSize: 11.5, lineHeight: 1.7, whiteSpace: 'pre-wrap' } }, polishDraft.text))),
                  h('div', { style: { display: 'flex', gap: 6, marginTop: 8 } },
                    h('button', {
                      type: 'button', className: 'roost-btn roost-primary',
                      onClick: () => {
                        put(i, 'text', polishDraft.text)
                        setPolishDraft(null)
                        setPolishFor('')
                        toast('已采用改写（还没保存，记得点下面的「保存分节」）')
                      },
                    }, '采用改写'),
                    h('button', {
                      type: 'button', className: 'roost-btn',
                      onClick: () => setPolishDraft(null),
                    }, '扔掉')))
                : null,
            )
          }),
          h('button', {
            type: 'button', className: 'roost-btn', style: { marginTop: 10 },
            onClick: addBlock,
          }, '加一段'),
        )
      : h('div', { className: 'roost-note', style: { marginTop: 8 } }, '读着…'),
    h('div', { style: { display: 'flex', gap: 8, marginTop: 10, alignItems: 'center', flexWrap: 'wrap' } },
      h('button', {
        type: 'button', className: 'roost-primary', disabled: busy || !dirty || !blocks, onClick: save,
      }, busy ? '保存中…' : dirty ? '保存分节（有未保存改动）' : '保存分节'),
      h('button', {
        type: 'button', className: 'roost-btn', disabled: !dirty && !pendingDraft, onClick: discard,
      }, '放弃改动'),
      h('span', { className: 'roost-note', style: { margin: 0 } },
        dirty ? '改动已自动存成本地草稿，刷新或关掉弹窗也不会丢。' : '改动会自动存成本地草稿。'),
    ),
  )
}

/**
 * 5.10 说话方式提炼：只统计主人私聊，产出一段能校准语气的描述。
 *
 * 界面上刻意**不给选会话**：语料固定是主人私聊（服务端定），给了下拉反而
 * 让人以为能选群聊——那正是这个功能要避免的跑偏。
 */
function SpeechStyleBlock({ toast }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [res, setRes] = useState(null)
  const [saved, setSaved] = useState('')

  const run = async () => {
    setBusy(true)
    const r = await get('/speech-style')
    setBusy(false)
    setRes(r)
    if (r.ok === false) toast(r.message || '提炼不出来')
  }

  const save = async () => {
    setBusy(true)
    const r = await post('/speech-style/save', {})
    setBusy(false)
    toast(r.message || (r.ok ? '已记下' : '没存上'))
    if (r.ok) setSaved(r.text || '')
  }

  const pct = (v) => `${Math.round((Number(v) || 0) * 100)}%`

  return h(Sec, {
    title: '说话方式',
    right: h('button', {
      type: 'button', className: 'roost-btn',
      onClick: () => { setOpen((v) => !v); if (open) setRes(null) },
    }, open ? '收起' : '从私聊里提炼'),
  },
    h('div', { className: 'roost-note', style: { marginBottom: open ? 10 : 0 } },
      open
        ? '只统计**你本人的私聊**：群聊语料一律不进来，免得把群友的口头禅学成她的口音。提炼结果不会自动生效，你点了「记进记忆」才算。'
        : '她说话像不像你，取决于句长、标点、口头禅这些细节。可以从你的私聊里统计出来，校准语气。'),
    open
      ? h('div', null,
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('button', {
            type: 'button', className: 'roost-btn roost-btn-primary',
            disabled: busy, onClick: run,
          }, busy ? '算着…' : '开始提炼'),
          res?.ok === true
            ? h('button', {
              type: 'button', className: 'roost-btn', disabled: busy, onClick: save,
            }, '记进记忆')
            : null),

        res?.ok === false
          ? h('div', { className: 'roost-note', style: { marginTop: 8, color: 'var(--warn)' } }, res.message)
          : null,

        res?.ok === true
          ? h('div', { style: { marginTop: 10 } },
            h('div', { className: 'roost-note', style: { marginBottom: 6 } },
              `样本 ${res.samples} 条（会话里共 ${res.totalRows} 条）· 平均 ${res.avgLen} 字 · 短句 ${pct(res.shortRatio)}`,
              res.ownerFrom ? ` · 主人身份来源：${res.ownerFrom === 'config' ? '面板填写' : res.ownerFrom === 'roost' ? '框架配置' : '从消息学到'}` : ''),
            (res.warnings || []).length
              ? h('div', { style: { fontSize: 11.5, color: 'var(--warn)', marginBottom: 6 } }, res.warnings.join('；'))
              : null,
            h('div', {
              className: 'roost-note',
              style: { padding: '8px 10px', borderRadius: 8, background: 'rgba(120,120,255,.08)', lineHeight: 1.7 },
            }, res.styleText),
            h('div', { style: { display: 'flex', gap: 14, flexWrap: 'wrap', marginTop: 8, fontSize: 11.5 } },
              h('span', null, `口头禅：${(res.particles || []).map((x) => `${x.w}(${x.n})`).join('、') || '—'}`),
              h('span', null, `句号 ${pct(res.punct?.periodRatio)} · 波浪号 ${pct(res.punct?.tildeRatio)} · 省略号 ${pct(res.punct?.ellipsisRatio)}`),
              h('span', null, `表情：${(res.emoji || []).map((x) => x.e).join(' ') || '—'}`)),
            saved
              ? h('div', { className: 'roost-note', style: { marginTop: 8, fontSize: 11.5 } }, `已写入记忆：${saved}`)
              : null,
          )
          : null,
      )
      : null,
  )
}

/**
 * 人格记忆继承（V2 借鉴 4b）：把来源人格记得的事**复制**给目标人格。
 *
 * 为什么单独一个组件：这里要用 useState，而 HerTab 的 hooks 都在函数体
 * 顶部；拆成子组件才能既拿到 get/post/toast，又不破坏 hooks 调用顺序。
 *
 * 界面上不给人称改写：改写要调模型，花钱且结果不可复现，"她/我"指代
 * 判错会把事实改反。改成每条**行内可编辑**，这一步交给使用者自己判断。
 */
function MemoryInheritBlock({ toast, personas = [], enabled = false }) {
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [plan, setPlan] = useState(null)
  const [sel, setSel] = useState({})
  const [edits, setEdits] = useState({})
  const [busy, setBusy] = useState(false)

  const list = Array.isArray(personas) ? personas : []

  const loadPlan = async () => {
    if (!from || !to) return toast('先选「从哪个人格」和「给哪个人格」')
    if (from === to) return toast('来源和目标不能是同一个人格')
    setBusy(true)
    /** 单引号拼接，不用模板串：`routes.test.js` 的「前后端对齐」按 `'/路径` 字面比对 */
    const r = await get('/memory/inherit/plan?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to))
    setBusy(false)
    if (r?.ok === false) return toast(r.message || '读不出来')
    setPlan(r)
    /** 默认勾「目标里还没有的」：已有的提交也只会被跳过，勾着纯属噪音 */
    const next = {}
    for (const g of r.groups || []) {
      ;(g.facts || []).forEach((f, i) => { if (!f.inTarget) next[`${g.chatId}|${i}`] = true })
    }
    setSel(next)
    setEdits({})
  }

  /** 勾了哪些（带上行内改过的正文），按钮上的数字和提交的内容都从这里来 */
  const picked = (() => {
    const out = []
    for (const g of plan?.groups || []) {
      ;(g.facts || []).forEach((f, i) => {
        const k = `${g.chatId}|${i}`
        if (sel[k]) out.push({ key: k, group: g, fact: f, text: String(edits[k] ?? f.text) })
      })
    }
    return out
  })()

  const commit = async () => {
    const items = picked
      .map((x) => ({
        chatId: x.group.chatId,
        text: String(x.text).trim(),
        w: x.fact.w, tier: x.fact.tier, status: x.fact.status,
        tags: x.fact.tags, about: x.fact.about, at: x.fact.at,
      }))
      .filter((x) => x.text)
    if (!items.length) return toast('一条都没勾')
    setBusy(true)
    const r = await post('/memory/inherit/commit', { from, to, items })
    setBusy(false)
    if (r?.ok === false) return toast(r.message || '没写进去')
    /**
     * `dropped` 必须说出来。后端注释明写「容量挤掉的要如实说」——
     * 写盘成功 ≠ 这条还在库里：目标会话满了会按分数挤掉最低的那几条，
     * 而面板如果只说「已写入 5 条」，用户会以为 5 条都在。
     */
    const dropN = Array.isArray(r.dropped) ? r.dropped.length : 0
    toast(`已写入 ${r.added} 条${r.skipped ? `，跳过 ${r.skipped} 条` : ''}${dropN ? `，${dropN} 条因容量被挤掉` : ''}`)
    await loadPlan()
  }

  const toggle = (k) => setSel((s) => {
    const n = { ...s }
    if (n[k]) delete n[k]
    else n[k] = true
    return n
  })

  return h(Sec, {
    title: '记忆继承',
    right: plan
      ? h('button', { type: 'button', className: 'roost-btn', disabled: busy, onClick: loadPlan }, '重新读')
      : null,
  },
    h('div', { className: 'roost-note', style: { marginBottom: 8 } },
      '换人格后，旧人格记得的事可以复制给新人格。复制不搬家：来源一条都不会少，目标里已有的会自动跳过，重复提交也不会加权重。',
      '只复制「会话里的记忆」——全局事实本来就所有人格共享，不需要复制。',
      /**
       * 这句是**实话**，不是免责声明：继承过来的事实保留原来的记录时间（`at`），
       * 而注入只取排名前 6（全局）/ 3（本会话）条。所以一条 60 天前的普通事实
       * 带过来之后大概率永远排不进注入队列——不提前说，用户会以为「继承了就等于她知道了」。
       */
      '继承过来的事保留原来的记录时间，所以很旧的可能排在注入队列后面；想让它们先被想起来，在星图里给它们提高「重要度」或「层级」。'),
    enabled
      ? null
      : h('div', { className: 'roost-note roost-warn', style: { marginBottom: 8 } },
          '人格隔离没开，所有人格共用一份记忆，这时继承没有意义。先在上面开启人格隔离。'),
    h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
      h('span', { className: 'roost-muted', style: { fontSize: 11.5 } }, '从'),
      h(Dropdown, {
        className: 'roost-input',
        style: { width: 150, padding: '3px 8px', fontSize: 11.5 },
        value: from,
        onChange: (e) => { setFrom(e.target.value); setPlan(null) },
      },
        h('option', { value: '' }, '选人格…'),
        list.map((x) => h('option', { key: x.id, value: x.id }, x.name))),
      h('span', { className: 'roost-muted', style: { fontSize: 11.5 } }, '给'),
      h(Dropdown, {
        className: 'roost-input',
        style: { width: 150, padding: '3px 8px', fontSize: 11.5 },
        value: to,
        onChange: (e) => { setTo(e.target.value); setPlan(null) },
      },
        h('option', { value: '' }, '选人格…'),
        list.map((x) => h('option', { key: x.id, value: x.id }, x.name))),
      h('button', {
        type: 'button', className: 'roost-btn', disabled: busy || !enabled || !from || !to, onClick: loadPlan,
      }, busy ? '读取中…' : '看能继承什么')),
    plan
      ? h('div', { style: { marginTop: 10 } },
          (plan.groups || []).length
            ? h('div', null,
                h('div', { className: 'roost-muted', style: { fontSize: 11.5, marginBottom: 6 } },
                  `共 ${plan.total} 条，其中 ${plan.alreadyInTarget} 条目标里已有（默认不勾）。`),
                (plan.groups || []).map((g) => h('div', { key: g.chatId, style: { marginBottom: 10 } },
                  h('div', { style: { fontSize: 12, fontWeight: 500, marginBottom: 4 } },
                    `${g.title || g.chatId.slice(0, 12) + '…'}（${(g.facts || []).length} 条）`),
                  (g.facts || []).map((f, i) => {
                    const k = `${g.chatId}|${i}`
                    return h('div', { key: k, style: { display: 'flex', gap: 6, alignItems: 'center', marginBottom: 3 } },
                      h('input', { type: 'checkbox', checked: Boolean(sel[k]), onChange: () => toggle(k) }),
                      h('input', {
                        className: 'roost-input',
                        style: { flex: '1 1 auto', padding: '2px 6px', fontSize: 11.5, opacity: sel[k] ? 1 : 0.6 },
                        value: String(edits[k] ?? f.text),
                        onChange: (e) => setEdits((m) => ({ ...m, [k]: e.target.value })),
                      }),
                      f.inTarget
                        ? h('span', { className: 'roost-muted', style: { fontSize: 10.5, whiteSpace: 'nowrap' } }, '已有')
                        : null,
                      f.fromLegacy
                        ? h('span', { className: 'roost-muted', style: { fontSize: 10.5, whiteSpace: 'nowrap' } }, '共享')
                        : null)
                  }))),
                h('button', {
                  type: 'button', className: 'roost-primary', disabled: busy || !picked.length, onClick: commit,
                }, busy ? '写入中…' : `写入 ${picked.length} 条`))
            : h('div', { className: 'roost-note', style: { margin: 0 } }, '没有可继承的条目。'))
      : null,
  )
}

/**
 * 204（G1-27 U40 残余）：补全面板「当前人格 / 本群」视角与 replace/clear 二次确认。
 *
 * 纯函数导出给单测：
 *   · 没有 chatId 不显示「本群」；私聊/类型不明时禁用并说明；只有群聊上下文可用；
 *   · persona 视角保持批 B 原参数（不带 chatId）；group 视角带 scope:'group' + chatId；
 *   · 确认文案明确覆盖/清空的范围，且说明不动另一视角。
 */
function supplementScopeView({ chatId, chatKind }: any = {}) {
  const cid = String(chatId || '').trim()
  if (!cid) {
    return { showSwitch: false, groupEnabled: false, groupReason: '当前没有会话上下文', label: '当前人格' }
  }
  if (chatKind === 'group') return { showSwitch: true, groupEnabled: true, groupReason: '', label: '本群' }
  return {
    showSwitch: true,
    groupEnabled: false,
    groupReason: chatKind === 'c2c' ? '当前是私聊，没有本群补全' : '当前会话类型不明，本群补全不可用',
    label: '本群',
  }
}
function supplementScopeTitle(scope) {
  return scope === 'group' ? '本群的补全' : '已教规则（补全）'
}
function supplementWriteBody({ action, id, scope = 'persona', chatId = '', line = '', content = '' }: any = {}) {
  const pid = String(id || '')
  const group = scope === 'group'
  if (action === 'remove') {
    return group ? { id: pid, scope: 'group', chatId, line } : { id: pid, scope: 'persona', line }
  }
  if (action === 'undo') {
    return group ? { id: pid, scope: 'group', chatId } : { id: pid, scope: 'persona' }
  }
  const extra = action === 'replace' ? { content } : {}
  return group
    ? { id: pid, scope: 'group', chatId, action, ...extra }
    : { id: pid, scope: 'persona', action, ...extra }
}
function supplementConfirmText({ kind, scope = 'persona', chatId = '', count = 0 }: any = {}) {
  const where = scope === 'group'
    ? `本群（${String(chatId || '').slice(0, 10)}${String(chatId || '').length > 10 ? '…' : ''}）`
    : '当前人格'
  const n = Number(count) > 0 ? `（当前 ${Number(count)} 条）` : ''
  if (kind === 'clear') {
    return `将清空${where}的全部补全${n}；只影响${where}，另一视角不动。`
  }
  return `将用输入内容整份覆盖${where}的补全${n}；只影响${where}，另一视角不动。`
}

function rowHasChatKey(row, key) {
  if (!row) return false
  if (row.chatId === key) return true
  return Boolean(row.originChatId) && row.originChatId === key
}

function byChatValOrEmpty(byChat, key) {
  return key ? byChat[key] || '' : ''
}

/** 当前查看会话在 byChat 里的覆盖：/chats 的 chatId 是 sessionKey、originChatId 是原始 chatId，两者兼容查 */
function personaViewTarget(byChat, chatId, chats) {
  const rows = Array.isArray(chats) ? chats : []
  const curChat = rows.find((c) => rowHasChatKey(c, chatId))
  const pick = byChatValOrEmpty(byChat, chatId)
    || byChatValOrEmpty(byChat, curChat && curChat.originChatId)
    || byChatValOrEmpty(byChat, curChat && curChat.chatId)
  return { curChat, pick: chatId ? pick : '' }
}

export { MemoryInheritBlock, SectionEditor, SpeechStyleBlock, personaViewTarget, supplementConfirmText, supplementScopeTitle, supplementScopeView, supplementWriteBody }
