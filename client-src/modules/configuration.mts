import { h, useEffect, useRef, useState } from './runtime.mjs'
import { PageModal } from './dialogs.mjs'
import { Dropdown, Sec } from './controls.mjs'
import { CommandCard } from './commands.mjs'
import { JSON_SECTIONS } from './settings-index.mjs'

// 浏览器可能在 SyntaxError.message 中嵌入配置片段。只提取数字，避免把密钥显示到错误提示。
function parseConfigDraft(text) {
  try {
    const value = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return { value, issue: '', offset: 0 }
    }
    return { issue: '配置必须是一个 JSON 对象，最外层请使用 { }。', offset: 0 }
  } catch (e) {
    const position = /position (\d+)/i.exec(e.message)
    const coords = /line (\d+) column (\d+)/i.exec(e.message)
    const offset = position ? Number(position[1])
      : coords ? text.split('\n').slice(0, Number(coords[1]) - 1).join('\n').length
        + Number(coords[2]) - (Number(coords[1]) === 1 ? 1 : 0)
      : /end of/i.test(e.message) ? text.length : 0
    const lines = text.slice(0, offset).split('\n')
    const place = offset || position || coords ? '（第 ' + lines.length + ' 行，第 ' + (lines.at(-1).length + 1) + ' 列）' : ''
    return { issue: 'JSON 不合法' + place + '，请检查引号、括号和逗号。', offset }
  }
}

function useDraftGuard(guard, active, toast) {
  useEffect(() => {
    if (!active) return
    const stay = () => {
      toast('有未保存的配置，请先保存或还原后再离开')
      return false
    }
    if (guard) guard.current = stay
    const warn = e => { e.preventDefault(); e.returnValue = true }
    window.addEventListener?.('beforeunload', warn)
    return () => {
      if (guard?.current === stay) guard.current = null
      window.removeEventListener?.('beforeunload', warn)
    }
  }, [guard, active, toast])
}

function ConfigTab({ config, save, saveCfg, toast, stickers, setupSt, reload, currentChatId, setTab, searchJump, leaveGuard = null }) {
  const cfgJson = JSON.stringify(config, null, 2)
  const [draft, setDraft] = useState(cfgJson)
  const [err, setErr] = useState('')
  const [saving, setSaving] = useState(false)
  const sending = useRef(false)
  const [conflict, setConflict] = useState(false)
  const [savedMessage, setSavedMessage] = useState('')
  /** 用户动过草稿没有。动过就别被外部变化覆盖，否则输入白丢 */
  const [dirty, setDirty] = useState(false)
  /** 上次与服务端对齐时的 JSON。和当前 cfgJson 不同 = 草稿已过期。用 state：改了要能触发重渲染 */
  const [baseline, setBaseline] = useState(cfgJson)
  const taRef = useRef(null)
  /**
   * 2026-11-26：整份 JSON 从「铺在页面上」改成**弹窗编辑**。
   *
   * 一屏 240px 高的 textarea 叠在设置页中间，页面看着像代码编辑器；
   * 而真正高频的只有上面那张「各段是干什么的」——点段名去改一个键。
   * 收进弹窗后：页面回到「看说明 + 一个入口」，弹窗打开就是全屏编辑。
   * 逻辑（draft / baseline / stale / doSave）一个字没改，只是换了宿主。
   */
  const [jsonOpen, setJsonOpen] = useState(false)
  /** 点段名时弹窗还没开：先记下要看哪段，等 textarea 挂上再定位 */
  const pendingJump = useRef('')
  /**
   * 好感度档位（044）：**整份编辑 + 保存前校验**，不做逐档即时写盘。
   *
   * 为什么整份：档位是一个整体（首尾相接、无重叠），单改一档必然短暂非法，
   * 逐档写盘等于把「非法状态」落在盘上；整份提交才能一次校验一次落。
   */
  const [levelsDraft, setLevelsDraft] = useState(null)
  /**
   * tiers 分层规则草稿（C5 / 069）：与档位表同一条规矩——整份编辑、
   * 保存前校验、一次落盘，不逐条即时写盘（单改一条时区间可能短暂不完整）。
   */
  const [tiersDraft, setTiersDraft] = useState(null)
  const [savingAff, setSavingAff] = useState('')
  const affLock = useRef(false)

  /**
   * 外部配置变了（比如上面刚保存了工作区）：没动过草稿就跟上，动过就保留。
   * 只在 !dirty 时同步，所以不会和 dirty 打转。
   */
  useEffect(() => {
    if (dirty) return
    setDraft(cfgJson)
    setBaseline(cfgJson)
  }, [cfgJson, dirty])

  /** 草稿是旧的、而且用户改过 → 直接保存会把别处的改动盖回去 */
  const stale = dirty && (conflict || baseline !== cfgJson)
  useDraftGuard(leaveGuard, dirty || saving || Boolean(savingAff) || tiersDraft !== null || levelsDraft !== null, toast)
  const validation = dirty ? parseConfigDraft(draft) : null
  const issue = validation?.issue || err
  const locate = (offset) => {
    const ta = taRef.current
    if (!ta) return
    ta.focus()
    ta.setSelectionRange(offset, Math.min(draft.length, offset + 1))
    ta.scrollTop = Math.max(0, (draft.slice(0, offset).split('\n').length - 1) * 18.4 - ta.clientHeight / 2)
  }

  /** 重新载入：丢掉自己的草稿，跟服务端对齐 */
  const reloadDraft = () => {
    if (sending.current) return
    setConflict(false)
    setErr('')
    setSavedMessage('')
    setDraft(cfgJson)
    setBaseline(cfgJson)
    setDirty(false)
  }
  /** 我知道别处改过，仍要用我的草稿：把基线挪过来，stale 就消了 */
  const keepMine = () => {
    setConflict(false)
    setErr('')
    setBaseline(cfgJson)
  }

  /**
   * 点段名跳到那一段。
   *
   * 以前提示「在下面的配置全文里搜 «x»」——但浏览器的页内查找**不搜 textarea
   * 的内容**（它只搜 DOM 文本节点，textarea 的 value 不算），用户按提示去搜
   * 根本搜不到。改成直接定位并选中。
   */
  const jumpTo = (k) => {
    const ta = taRef.current
    /**
     * 弹窗还没开（用户在「各段是干什么的」里点的）：
     * 先开弹窗并把目标段记下，等 textarea 挂载后由下面的 effect 完成定位。
     */
    if (!ta) {
      pendingJump.current = k
      setJsonOpen(true)
      return
    }
    const needle = '"' + k + '"'
    const i = draft.indexOf(needle)
    if (i < 0) {
      toast('当前配置里没有 «' + k + '» 这一段（可能被你删了）')
      return
    }
    ta.focus()
    ta.setSelectionRange(i, i + needle.length)
    // 11.5px × 1.6 ≈ 18.4px 行高；滚到中间偏上，前后都能看见
    const line = draft.slice(0, i).split('\n').length - 1
    ta.scrollTop = Math.max(0, line * 18.4 - ta.clientHeight / 2)
  }

  /** 弹窗挂载后再定位：`taRef` 要等 DOM 出来才有值 */
  useEffect(() => {
    if (!jsonOpen || !pendingJump.current) return undefined
    const k = pendingJump.current
    pendingJump.current = ''
    const t = setTimeout(() => jumpTo(k), 0)
    return () => clearTimeout(t)
  }, [jsonOpen])

  /**
   * 从查找弹窗点「配置段」过来：searchJump 每次都是新对象（带 n），
   * 连点同一段也会重新触发；没开编辑器时 jumpTo 自己会记 pendingJump。
   */
  useEffect(() => {
    if (!searchJump?.key) return undefined
    const t = setTimeout(() => jumpTo(searchJump.key), 0)
    return () => clearTimeout(t)
  }, [searchJump])

  /**
   * 关闭弹窗。
   *
   * 有未保存改动时**只提示、不关**（照人格页正文编辑弹窗的规矩）：
   * 遮罩一点就丢一整屏手工改的 JSON，比多问一句难受得多。
   */
  const closeJson = () => {
    if (sending.current) return toast('正在保存配置，请稍候')
    if (dirty) {
      toast('配置有未保存的改动：先「保存」，或点「还原」丢掉再关')
      return
    }
    setJsonOpen(false)
  }

  /**
   * 直接编辑 JSON，而不是给每个字段做表单。
   *
   * 为什么：上一版是逐字段表单，后端加一个配置项就得回来补一次 UI，
   * 补不及时就「后端有、面板没有」，用户只能去改文件。
   * 直接给 JSON 不会和后端漂移，代价是用户得看懂结构 ——
   * 所以上面配了分节说明，把常改的几段点出来。
   */
  const doSave = async () => {
    if (sending.current || !dirty || stale || !config || !validation?.value) return
    sending.current = true
    setSaving(true)
    setErr('')
    try {
      const r = await save(validation.value)
      if (r?.ok === false || r?.httpStatus === 409 || !r?.config) {
        // 父组件更新版本号与快照，但绝不把它写进未保存的编辑框。
        if (r?.httpStatus === 409) setConflict(true)
        const message = r?.message || '未能确认保存结果，草稿已保留，请重试'
        setErr(message)
        toast(message)
        return
      }
      const next = JSON.stringify(r.config, null, 2)
      setDraft(next)
      setBaseline(next)
      setDirty(false)
      setSavedMessage(r.message || '配置已保存')
      toast(r.message || '配置已保存')
    } catch {
      setErr('保存失败，草稿已保留，请重试')
    } finally {
      sending.current = false
      setSaving(false)
    }
  }

  /** 高级配置里的数字控件：域 + 键 + clamp + 分域保存，避免每段复制一遍 */
  const advNum = (domain, key, label, min, max, suffix) => h('label', {
    style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 },
  },
    label,
    h('input', {
      className: 'roost-input', type: 'number', min, max, style: { width: 64 },
      value: config?.[domain]?.[key] ?? '',
      onChange: (e) => {
        const n = Number(e.target.value)
        if (!Number.isFinite(n)) return toast(label + '要填数字')
        saveCfg({
          [domain]: {
            ...(config?.[domain] || {}),
            [key]: Math.min(max, Math.max(min, Math.round(n))),
          },
        })
      },
    }),
    suffix || '')

  /**
   * 好感度那组控件（044）。放进「高级配置」：改一次就长期不动的判断，
   * 与错峰 / 扩展市场同一个使用频率。
   */
  const aff = config?.affinity || {}
  /** 整段替换着存（`pruneTo` 会按 DEFAULTS 裁键，整段更直观也好回读） */
  const saveAff = (patch) => saveCfg({ affinity: { ...aff, ...patch } })
  const commitAff = async (label, submit, draftAtStart, setCurrent) => {
    if (affLock.current) return
    affLock.current = true
    setSavingAff(label)
    try {
      const result = await submit()
      if (result?.ok !== true) return toast(result?.message || label + '保存失败，草稿已保留')
      setCurrent(current => current === draftAtStart ? null : current)
      toast(result.message || label + '已保存')
    } catch {
      toast(label + '保存失败，草稿已保留')
    } finally {
      affLock.current = false
      setSavingAff('')
    }
  }
  /** 两级数值（`decay.idleDays` 这种）：`advNum` 只认一层 */
  const advNest = (section, key, label, min, max, suffix) => h('label', {
    style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 },
  },
    label,
    h('input', {
      className: 'roost-input', type: 'number', min, max, style: { width: 70 },
      value: aff?.[section]?.[key] ?? '',
      onChange: (e) => {
        const n = Number(e.target.value)
        if (!Number.isFinite(n)) return toast(label + '要填数字')
        saveAff({
          [section]: { ...(aff?.[section] || {}), [key]: Math.min(max, Math.max(min, n)) },
        })
      },
    }),
    suffix || '')
  /**
   * 档位草稿的校验：与 `affinity.validateLevels()` **同一条规则**。
   *
   * 前端必须自己判一次——保存前就拦下来，比等后端拒绝、再让用户猜
   * 「哪一档重叠了」好得多（后端那份注释里写了具体哪一档）。
   */
  const checkLevels = (txt) => {
    let rows
    try { rows = JSON.parse(txt) } catch (e) { return { ok: false, issue: '不是合法 JSON：' + e.message } }
    if (!Array.isArray(rows)) return { ok: false, issue: '要是一个数组' }
    if (rows.length < 3) return { ok: false, issue: `只有 ${rows.length} 档，至少要 3 档` }
    const list = []
    for (const r of rows) {
      const min = Number(r?.min)
      const max = Number(r?.max)
      const name = String(r?.name ?? '').trim()
      if (!Number.isFinite(min) || !Number.isFinite(max)) return { ok: false, issue: '有一档的 min/max 不是数字' }
      if (!name) return { ok: false, issue: '有一档没有名字' }
      if (!(min < max)) return { ok: false, issue: `「${name}」的区间写反了` }
      list.push({ min, max, name })
    }
    list.sort((a, b) => a.min - b.min)
    if (list[0].min !== -100) return { ok: false, issue: '最低档要从 -100 起' }
    if (list[list.length - 1].max !== 100) return { ok: false, issue: '最高档要止于 100' }
    for (let i = 1; i < list.length; i++) {
      if (list[i].min !== list[i - 1].max) {
        return {
          ok: false,
          issue: `「${list[i - 1].name}」与「${list[i].name}」${list[i].min < list[i - 1].max ? '重叠' : '留了空档'}`,
        }
      }
    }
    return { ok: true, levels: list }
  }
  /**
   * tiers 规则草稿的校验（C5 / 069）：与后端 `config.normalizeAffinity()`
   * / `affinity.tiersOf()` 同一组字段约束——min/max 有限且 min ≤ max、
   * idleDays 1–3650、step 1–20、floor -100–100，保存前就拦下来。
   */
  const checkTiers = (rows) => {
    if (!Array.isArray(rows) || !rows.length) return { ok: false, issue: '至少要有 1 条规则（或改用 linear）' }
    if (rows.length > 20) return { ok: false, issue: '最多 20 条规则' }
    const out = []
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] || {}
      const min = Number(r.min)
      const max = Number(r.max)
      const idleDays = Number(r.idleDays)
      const step = Number(r.step)
      const floor = Number(r.floor)
      if (![min, max, idleDays, step, floor].every(Number.isFinite)) {
        return { ok: false, issue: `第 ${i + 1} 条有非数字字段` }
      }
      if (min < -100 || min > 100 || max < -100 || max > 100) {
        return { ok: false, issue: `第 ${i + 1} 条的 min/max 要在 -100～100` }
      }
      if (min > max) return { ok: false, issue: `第 ${i + 1} 条的区间写反了（min > max）` }
      if (idleDays < 1 || idleDays > 3650) return { ok: false, issue: `第 ${i + 1} 条的 idleDays 要在 1～3650` }
      if (step < 1 || step > 20) return { ok: false, issue: `第 ${i + 1} 条的 step 要在 1～20` }
      if (floor < -100 || floor > 100) return { ok: false, issue: `第 ${i + 1} 条的 floor 要在 -100～100` }
      out.push({
        min: Math.round(min),
        max: Math.round(max),
        idleDays: Math.round(idleDays),
        step,
        floor: Math.round(floor),
      })
    }
    return { ok: true, rules: out }
  }
  /** tiers 逐条编辑器：草稿优先，没动过就显示已保存的规则 */
  const savedTiers = Array.isArray(aff?.decay?.rules) ? aff.decay.rules : []
  const tiersRows = tiersDraft ?? savedTiers
  const patchTier = (i, key, val) => {
    const base = (tiersDraft ?? savedTiers).map((r) => ({ ...r }))
    while (base.length <= i) base.push({ min: 0, max: 60, idleDays: 30, step: 1, floor: 30 })
    base[i] = { ...base[i], [key]: val }
    setTiersDraft(base)
  }
  const addTier = () => {
    const base = (tiersDraft ?? savedTiers).map((r) => ({ ...r }))
    base.push({ min: 0, max: 60, idleDays: 30, step: 1, floor: 30 })
    setTiersDraft(base)
  }
  const removeTier = (i) => {
    const base = (tiersDraft ?? savedTiers).map((r) => ({ ...r }))
    base.splice(i, 1)
    setTiersDraft(base)
  }
  const saveTiers = () => {
    const r = checkTiers(tiersDraft ?? savedTiers)
    if (!r.ok) return toast('tiers 规则不合法：' + r.issue)
    /** 整份保存：保留 `decay` 其它字段，只换 `rules`（`saveAff` 会合并整段 affinity） */
    return commitAff('规则', () => saveAff({ decay: { ...(aff?.decay || {}), rules: r.rules } }), tiersDraft, setTiersDraft)
  }

  return h('div', null,
    jsonOpen
      ? h(PageModal, { title: '配置全文', onClose: closeJson },
          h('div', {
            id: 'roost-config-feedback', className: 'roost-resource', role: issue ? 'alert' : 'status',
          },
            h('span', null, issue || (saving ? '正在保存配置…' : dirty ? '有未保存的改动' : savedMessage || '已载入当前配置')),
            validation?.issue ? h('button', {
              type: 'button', className: 'roost-btn', onClick: () => locate(validation.offset),
            }, '定位错误') : null),
          stale
            ? h('div', { className: 'roost-resource', role: 'alert' },
                h('span', null, '配置在别处改过了，直接保存会把它盖回去。'),
                h('button', { type: 'button', className: 'roost-btn', onClick: reloadDraft }, '重新载入'),
                h('button', { type: 'button', className: 'roost-btn', onClick: keepMine }, '仍用我的草稿'))
            : null,
          h('textarea', {
            ref: taRef,
            className: 'roost-input',
            style: {
              height: 'min(420px, 45vh)', minHeight: 120, width: '100%', boxSizing: 'border-box',
              fontFamily: 'ui-monospace,Menlo,Consolas,monospace',
              fontSize: 11.5, lineHeight: 1.6, resize: 'vertical',
            },
            value: draft,
            spellCheck: false,
            'aria-label': '配置全文 JSON', 'aria-describedby': 'roost-config-feedback',
            'aria-invalid': Boolean(validation?.issue), readOnly: saving,
            onChange: (e) => {
              if (sending.current) return
              const value = e.target.value
              setErr('')
              setSavedMessage('')
              setDraft(value)
              setDirty(value !== cfgJson)
              if (value === cfgJson) setConflict(false)
            },
          }),
          h('div', { className: 'roost-note' },
            '密钥显示成 ******。原样提交回来不会覆盖真密钥，只有填了新的才会改。'),
          h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 } },
            h('button', { type: 'button', className: 'roost-btn', disabled: saving || !dirty, onClick: reloadDraft }, '还原'),
            h('button', {
              type: 'button', className: 'roost-primary', onClick: doSave,
              disabled: stale || saving || !config || !dirty || Boolean(validation?.issue),
              title: stale ? '配置在别处改过了，先选「重新载入」或「仍用我的草稿」' : '',
            }, saving ? '保存中…' : '保存'),
          ),
        )
      : null,
    /**
     * 2026-11-12：模型 / 更新 / 反馈 / 语音 / 表情包各自独立成页，
     * 这里只剩「这台机器怎么配」——配置全文、各段说明。
     * 2.7：工作区卡片挪进「首次设置」，这里按原位置留一行链接（只增不减）。
     */
    h(Sec, { n: '01', title: '工作区',
      right: h('button', {
        type: 'button', className: 'roost-btn',
        onClick: () => setTab && setTab('setup'),
      }, '去首次设置页改'),
    },
      h('div', { className: 'roost-note', style: { margin: 0 } },
        '工作区目录和名字在「首次设置」页里改——那是装机时定一次的事，跟本页的配置全文不是一个使用频率。改完要重启会话才挂上新工作区。'),
    ),

    h(CommandCard, { config, saveCfg, toast, setTab }),

    h(Sec, { n: '03', title: '配置全文',
      right: h('button', {
        type: 'button', className: 'roost-primary',
        onClick: () => setJsonOpen(true),
      }, '编辑配置全文 ↗'),
    },
      h('div', { className: 'roost-note', style: { margin: 0 } },
        `整份 config.json 都在这里改${config ? `：${Object.keys(config).length} 个段` : ''}。`
        + '内容太长，已经收进弹窗；下面「各段是干什么的」点一下会直接开弹窗并跳到那一段。'),
      dirty
        ? h('div', { className: 'roost-note', style: { color: 'var(--warn, #b8860b)', margin: 0 } },
            '弹窗里还有未保存的改动。')
        : null,
      err
        ? h('div', { style: { color: 'var(--bad)', fontSize: 12, marginTop: 6 } }, err)
        : null,
    ),

    h(Sec, { n: '04', title: '各段是干什么的' },
      h('div', { className: 'roost-list' },
        JSON_SECTIONS.map(([k, label, desc]) =>
          h('div', { key: k, className: 'roost-item' },
            h('span', { className: 't' },
              h('button', { type: 'button', className: 'roost-btn roost-code', onClick: () => jumpTo(k), 'aria-label': '编辑配置段 ' + k }, k),
              ' ',
              h('span', null, label),
              h('span', { className: 'd' }, ' · ' + desc),
            ),
          ),
        ),
      ),
    ),

    /** 低频但后端真接线：收进折叠卡，不跟上面常改项抢视觉 */
    h(Sec, { n: '05', title: '高级配置（默认折叠）', defaultOpen: false },
      h('div', { className: 'roost-note', style: { margin: 0 } },
        '这几组平时不用动，改完下一轮生效。节假日覆盖表结构较复杂，仍在「编辑配置全文」里改。'),

      h('div', { className: 'roost-at-block' },
        h('div', { style: { fontSize: 12.5, fontWeight: 600, marginBottom: 5 } }, '上下文压缩'),
        /**
         * 自动换会话开关默认关：日常压缩由 DSH 摘要续聊负责（见上面 01 节文案）。
         * 留这个开关是给「摘要续聊不够用、想整段重开」的人一个出口，
         * 不必去改配置全文。
         */
        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, marginBottom: 6 } },
          h('input', {
            type: 'checkbox', checked: config?.compact?.autoSwap === true,
            disabled: !saveCfg,
            /**
             * 失败要吭一声：`saveCfg` 成功才会回写 `config`，失败时勾选框
             * 会被下一帧弹回原样——不提示的话用户只会觉得「点了没反应」。
             */
            onChange: async (e) => {
              const on = Boolean(e.target.checked)
              const r = await saveCfg({ compact: { ...(config?.compact || {}), autoSwap: on } })
              if (r && r.ok === false) toast(r.message || '没存上')
            },
          }), '占用到阈值时自动换会话（默认关，日常交给引擎摘要）'),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          advNum('compact', 'keepRecentUser', '开场带用户原话', 0, 30, '条'),
          advNum('compact', 'keepRecentBot', '开场带她自己原话', 0, 30, '条'))),

      h('div', { className: 'roost-at-block' },
        h('div', { style: { fontSize: 12.5, fontWeight: 600, marginBottom: 5 } }, '错峰'),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            '判据',
            h(Dropdown, {
              className: 'roost-input', style: { width: 130 },
              value: config?.offpeak?.mode ?? 'self',
              onChange: (e) => saveCfg({
                offpeak: { ...(config?.offpeak || {}), mode: e.target.value },
              }),
            },
              h('option', { value: 'self' }, '自定义谷时'),
              h('option', { value: 'official' }, '官方峰时'))),
          advNum('offpeak', 'startHour', '谷时从', 0, 23, '点'),
          advNum('offpeak', 'endHour', '到', 0, 23, '点'),
          advNum('offpeak', 'quietMinutes', '安静', 0, 240, '分钟'),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            h('input', {
              type: 'checkbox', checked: config?.offpeak?.deferHeavy === true,
              onChange: (e) => saveCfg({
                offpeak: { ...(config?.offpeak || {}), deferHeavy: Boolean(e.target.checked) },
              }),
            }), '重活限到谷时')),
        h('div', { className: 'roost-muted', style: { fontSize: 11, marginTop: 6 } },
          'official 按北京时间工作日 9–12 / 14–18 为高峰；自定义谷时只在 self 模式下生效。')),

      h('div', { className: 'roost-at-block' },
        h('div', { style: { fontSize: 12.5, fontWeight: 600, marginBottom: 5 } }, '扩展市场'),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            '数据源',
            h(Dropdown, {
              className: 'roost-input', style: { width: 130 },
              value: config?.extensions?.marketSource ?? 'github',
              onChange: (e) => saveCfg({
                extensions: { ...(config?.extensions || {}), marketSource: e.target.value },
              }),
            },
              h('option', { value: 'github' }, 'GitHub（官方）'),
              h('option', { value: 'gitee' }, 'Gitee（镜像）'),
              h('option', { value: 'custom' }, '自建源'))),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            '自建索引地址',
            h('input', {
              className: 'roost-input', type: 'text', style: { width: 220 },
              value: config?.extensions?.indexUrl ?? '', placeholder: 'custom 时填，需 https',
              onChange: (e) => saveCfg({
                extensions: { ...(config?.extensions || {}), indexUrl: e.target.value },
              }),
            })),
          advNum('extensions', 'backupKeepDays', '覆盖备份保留', 0, 365, '天')),
        h('div', { className: 'roost-muted', style: { fontSize: 11, marginTop: 6 } },
          '国内访问 GitHub 源常被重置可切 Gitee；0 天 = 永久保留备份。')),

      /**
       * 好感度（044）：六组控件——inject / 判定口径 / 自定义 / 衰减 / 预算 / 档位。
       *
       * 每改一项都**整段替换**着存（`saveAff`）：分段存会让「面板改 A、文件里 B 丢了」
       * 这种事有一半概率发生。档位是例外——它必须整份编辑后一次校验（见 `checkLevels`）。
       */
      h('div', { className: 'roost-at-block' },
        h('div', { style: { fontSize: 12.5, fontWeight: 600, marginBottom: 5 } }, '好感度'),
        h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' } },
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            h('input', {
              type: 'checkbox', checked: aff?.inject !== false, disabled: !saveCfg,
              onChange: (e) => saveAff({ inject: Boolean(e.target.checked) }),
            }), '提示词里带一行「好感 62（友善）」（关掉也照样记分）'),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            '判定口径',
            h(Dropdown, {
              className: 'roost-input', style: { width: 150 },
              value: aff?.mode ?? 'galgame',
              onChange: (e) => saveAff({ mode: e.target.value }),
            },
              h('option', { value: 'galgame' }, 'galgame（偏包容）'),
              h('option', { value: 'realistic' }, 'realistic（有边界）'),
              h('option', { value: 'custom' }, 'custom（自己写）')))),
        h('label', { style: { display: 'block', marginTop: 6, fontSize: 12 } },
          '自定义判定（仅 custom 生效；单段，最多 800 字；空则回退 galgame）',
          h('textarea', {
            className: 'roost-input', rows: 2,
            style: { display: 'block', width: '100%', marginTop: 2, resize: 'vertical', fontSize: 12 },
            placeholder: '例：只认事实，不认撒娇；越界一次扣到底',
            value: aff?.customPrompt ?? '',
            onBlur: (e) => {
              const v = String(e.target.value ?? '').trim()
              if (v !== String(aff?.customPrompt ?? '')) saveAff({ customPrompt: v })
            },
          })),
        h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 } },
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            h('input', {
              type: 'checkbox', checked: aff?.decay?.enabled === true,
              onChange: (e) => saveAff({ decay: { ...(aff?.decay || {}), enabled: Boolean(e.target.checked) } }),
            }), '衰减（太久没互动慢慢掉分）'),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            '口径',
            h(Dropdown, {
              className: 'roost-input', style: { width: 130 },
              value: aff?.decay?.mode === 'tiers' ? 'tiers' : 'linear',
              disabled: tiersDraft !== null,
              title: tiersDraft !== null ? '请先保存或还原分层规则' : '衰减口径',
              onChange: (e) => saveAff({ decay: { ...(aff?.decay || {}), mode: e.target.value } }),
            },
              h('option', { value: 'linear' }, 'linear（统一）'),
              h('option', { value: 'tiers' }, 'tiers（分层）'))),
          advNest('decay', 'idleDays', '多少天没互动开始掉', 1, 3650, '天'),
          advNest('decay', 'step', '每天掉', 1, 20, '分'),
          advNest('decay', 'floor', '掉到', -100, 100, '停住')),
        h('div', { className: 'roost-muted', style: { fontSize: 11, marginTop: 4 } },
          tiersDraft !== null ? '规则尚未保存。保存或还原后可切换衰减口径。' : 'tiers 模式按当前分命中第一条规则（min～max）；「立即衰减」在人物页。'),
        tiersDraft !== null && aff?.decay?.mode !== 'tiers'
          ? h('button', { type: 'button', className: 'roost-btn', onClick: () => setTiersDraft(null) }, '放弃分层规则草稿')
          : null,
        aff?.decay?.mode === 'tiers'
          ? h('div', { style: { marginTop: 8, paddingTop: 6, borderTop: '1px solid var(--line-soft)' } },
              h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 4 } },
                'tiers 分层规则（逐条编辑，整份校验后保存）'),
              ...tiersRows.map((r, i) => h('div', {
                key: i, style: { display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center', marginBottom: 4 },
              },
                h('span', { style: { fontSize: 11.5, minWidth: 42 } }, `第 ${i + 1} 条`),
                ['min', 'max', 'idleDays', 'step', 'floor'].map((k) => h('input', {
                  key: k, className: 'roost-input', type: 'number', style: { width: 64 },
                  title: k, placeholder: k, value: r?.[k] ?? '',
                  onChange: (e) => patchTier(i, k, e.target.value),
                })),
                h('button', {
                  type: 'button', className: 'roost-btn', style: { color: 'var(--bad)' },
                  onClick: () => removeTier(i),
                }, '删除'))),
              h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginTop: 4 } },
                h('button', { type: 'button', className: 'roost-btn', onClick: addTier }, '添加一条规则'),
                h('button', {
                  type: 'button', className: 'roost-btn roost-primary', disabled: !saveCfg || Boolean(savingAff), onClick: saveTiers,
                }, savingAff === '规则' ? '保存中…' : '保存规则'),
                h('button', { type: 'button', className: 'roost-btn', onClick: () => setTiersDraft(null) }, '还原为已保存的'),
                h('span', { className: 'roost-muted', style: { fontSize: 11 } },
                  '字段：min / max / idleDays / step / floor；整份保存，不逐条写盘。')))
          : null,
        h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 } },
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            h('input', {
              type: 'checkbox', checked: aff?.budget?.enabled === true,
              onChange: (e) => saveAff({ budget: { ...(aff?.budget || {}), enabled: Boolean(e.target.checked) } }),
            }), '总预算（全库分数到顶后不再加，扣分照常）'),
          advNest('budget', 'maxTotal', '上限合计', 10, 1_000_000, '分')),
        h('label', { style: { display: 'block', marginTop: 8, fontSize: 12 } },
          '档位（JSON，整份编辑；保存前校验：含 -100 与 100、首尾相接、至少 3 档）',
          h('textarea', {
            className: 'roost-input', rows: 5,
            style: { display: 'block', width: '100%', marginTop: 2, resize: 'vertical', fontSize: 11.5, fontFamily: 'ui-monospace,Menlo,Consolas,monospace' },
            value: levelsDraft ?? JSON.stringify(aff?.levels?.length ? aff.levels : [{ min: -100, max: 0, name: '疏远' }, { min: 0, max: 60, name: '普通' }, { min: 60, max: 100, name: '亲近' }], null, 1),
            onChange: (e) => setLevelsDraft(e.target.value),
          }),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 4 } },
            h('button', {
              type: 'button', className: 'roost-btn roost-primary', disabled: !saveCfg || Boolean(savingAff),
              onClick: () => {
                const r = checkLevels(levelsDraft ?? '')
                if (!r.ok) return toast('档位不合法：' + r.issue)
                return commitAff('档位', () => saveAff({ levels: r.levels }), levelsDraft, setLevelsDraft)
              },
            }, savingAff === '档位' ? '保存中…' : '保存档位'),
            h('button', {
              type: 'button', className: 'roost-btn',
              onClick: () => setLevelsDraft(null),
            }, '还原为已保存的'),
            h('span', { className: 'roost-muted', style: { fontSize: 11 } },
              '默认九档下 62 分是「友善」；改档不迁移已有分数。')))),
    ),
  )
}

export { ConfigTab }
