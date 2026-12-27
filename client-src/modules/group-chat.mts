import { h, useCallback, useEffect, useState } from './runtime.mjs'
import { Dropdown, Sec } from './controls.mjs'
import { indexTab, registerSettingRow, settingRowId } from './search.mjs'
import { PageModal, Switch } from './dialogs.mjs'
import { get, post } from './requests.mjs'

/* ---------------- 群管 ---------------- */

/**
 * 群管：禁言 / 解禁、踢人、入群审批。
 *
 * 和「身份」页不重复：那边是「QQ 会话 ↔ DSH 会话」的映射，这边是**对群动手**。
 * 协议侧 `group.*` 的 scope 是 `message`（装了就能用），所以这里没有
 * 「先去开权限」这一步；真管不了只有两种——机器人不是管理员、踢人缺
 * 群管内邀。两种情况后端都把 reason 翻成了人话，页面上照着显示。
 *
 * 群只能从「它待过的会话」里选：官方没有群列表接口，群是消息事件发现的。
 */
/* ── 群聊策略页的卡片骨架 ─────────────────────────────────────
 *
 * 形态借 aurabot beta 的 `Group` 页（client.js:2111）：一张卡 = 一句
 * desc + 若干 Row，Row 左边「标题 + 小字解释」、右边控件，总开关挂卡片
 * 右上。这里套我们的 `Sec` 外壳，编号、折叠、进入动画和别的页一致；
 * 配色走 --accent / --surface / --line，不用它的海蓝 --ab-sea。
 *
 * 只露已经有、面板却看不见的配置键（config.js:574 merge / :594 decide
 * / :156 chat），一个算法都不新增。真缺的插话概率、按群覆写留在 2.2b。
 */
function GCard({ n, title, desc, right, children, defaultOpen = true }) {
  return h(Sec, { n, title, right, defaultOpen },
    h('div', { className: 'roost-g-card' },
      desc ? h('p', { className: 'roost-g-desc' }, desc) : null,
      children,
    ))
}

function GRow({ label, hint, children }) {
  /** 查找索引：行标签 + 说明一起收，命中后锚点就落在这一行 */
  useEffect(() => { registerSettingRow({ label, desc: hint, tab: indexTab }) }, [label, hint])
  return h('div', {
    className: 'roost-g-row',
    'data-roost-setting': label ? settingRowId(indexTab, label) : undefined,
  },
    h('div', { className: 'roost-g-label' },
      h('b', null, label),
      hint ? h('small', null, hint) : null),
    h('div', { className: 'roost-g-ctl' }, children))
}

/** 失焦 / 回车才写盘：每敲一个字符都保存，会把配置写成半截数字 */
function GNum({ value, onSave, min = 0, max = 99999, step = 1, unit, disabled }) {
  return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
    h('input', {
      type: 'number', className: 'roost-g-num',
      min: String(min), max: String(max), step: String(step),
      /** 后端回读后同步显示；否则保存成功界面还停在上一个值 */
      key: 'v:' + String(value),
      defaultValue: String(value ?? ''),
      disabled: !!disabled,
      onKeyDown: (e) => { if (e.key === 'Enter') e.target.blur() },
      onBlur: (e) => {
        const raw = String(e.target.value ?? '').trim()
        const n = raw === '' ? min : Number(raw)
        if (!Number.isFinite(n)) { e.target.value = String(value ?? ''); return }
        const v = Math.min(max, Math.max(min, n))
        if (v === Number(value)) { e.target.value = String(v); return }
        onSave(v)
      },
    }),
    unit ? h('span', { className: 'roost-g-unit' }, unit) : null)
}

/** 群响应模式三档：正常 / 仅扩展模块 / 不回复（仍旁听） */
const RESPONSE_MODE_OPTIONS: [string, string][] = [
  ['chat', '正常'],
  ['modules', '仅扩展模块'],
  ['off', '不回复（仍旁听）'],
]
const RESPONSE_MODE_LABELS = { chat: '正常', modules: '仅扩展模块', off: '不回复（仍旁听）' }

/** 群聊策略页的三个页签；默认「单个群」——日常最常调的就是某一个群 */
const PAGE_TABS = [
  ['single', '单个群'],
  ['all', '所有群默认'],
  ['decisions', '最近判定'],
]

/** 触发方式五个开关（与 `decide.triggers` 一一对应） */
const TRIGGER_FIELDS = [
  { key: 'private', label: '私聊消息', hint: '私聊里正常接话；关掉后私聊也不回' },
  { key: 'mention', label: '被 @ 时', hint: '群里有人 @ 她就算明确在叫她' },
  { key: 'quote', label: '引用她的消息时', hint: '直接看有没有引用她的消息，不再有「最近几条」窗口' },
  { key: 'name', label: '叫到唤醒词时', hint: '正文里包含唤醒词就当她被叫到；人格卡里的唤醒词优先' },
  { key: 'poke', label: '戳一戳', hint: '官方通道暂无此事件，开启后待通道支持生效' },
]

/**
 * 按群 / 按频道覆写只允许 4 个键（与后端 `decide.overrides` 白名单一致）：
 * 主动接话 / 继续回应 / 插话概率 / 响应模式。未覆写 = 跟随默认。
 */
const OV_FIELDS = [
  { key: 'proactiveEnabled', label: '主动接话', kind: 'switch', options: [] },
  { key: 'engagedEnabled', label: '继续回应', kind: 'tri', options: [] },
  { key: 'interjectChance', label: '插话概率', kind: 'pct', min: 0, max: 100, options: [] },
  { key: 'responseMode', label: '响应模式', kind: 'select', options: RESPONSE_MODE_OPTIONS },
]
/** 覆写字段的说明文案（群 / 频道共用，scope 传「群」或「频道」） */
function ovHintOf(field, scope) {
  if (field.kind === 'switch') return `关 = 跟随默认；开 = 只改这个${scope}`
  if (field.kind === 'tri') return `跟随默认 = 不覆写；开 / 关 = 只改这个${scope}`
  if (field.kind === 'pct') return '留空 = 跟随默认'
  return '选「跟随默认」= 不覆写这一项'
}
/** 频道页只读展示用的当前全局摘要（避免把分支都堆在组件里） */
function decidePolicySummary(decide) {
  const policy = decide?.policy || {}
  const mode = decide?.responseMode || 'chat'
  return {
    proactive: `${policy.proactiveEnabled !== false ? '主动接话开' : '主动接话关'} · ${RESPONSE_MODE_LABELS[mode] || mode}`,
    quota: `${policy.cooldownSec ?? 60}s / ${policy.maxPerHour ?? 10} 条`,
  }
}

/** 决策链枚举 → 中文标签；未知值原样显示，不报错 */
const DECISION_LABELS = {
  kind: {
    direct: '直接叫她', continue: '接着聊', candidate: '群友在聊',
    ambiguous: '没太看懂', background: '背景闲聊',
  },
  tier: { direct: '必回', continue: '连聊', interject: '插话' },
  decision: {
    reply: '接', skip: '不接', observe: '旁听',
    blocked: '被拦下', throttled: '被限流',
  },
}
function decideEnumLabel(group: string, value: unknown): string {
  const table = (DECISION_LABELS as any)[group] || {}
  const k = value === undefined || value === null ? '' : String(value)
  return table[k] || k
}

/**
 * 覆写专用数值框：和 GNum 的差别是**允许留空**。
 * 空 = 这一项不覆写、跟全局；GNum 会把空串压成 min，那样永远删不掉覆写。
 */
function GOvNum({ value, onSave, min = 0, max = 99999, unit, disabled }) {
  return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
    h('input', {
      type: 'number', className: 'roost-g-num',
      min: String(min), max: String(max), step: '1',
      key: 'ov:' + String(value ?? ''),
      defaultValue: value === undefined || value === null ? '' : String(value),
      disabled: !!disabled,
      onKeyDown: (e) => { if (e.key === 'Enter') e.target.blur() },
      onBlur: (e) => {
        const raw = String(e.target.value ?? '').trim()
        if (raw === '') { onSave(undefined); return }
        const n = Number(raw)
        if (!Number.isFinite(n)) {
          e.target.value = value === undefined ? '' : String(value)
          return
        }
        const v = Math.min(max, Math.max(min, n))
        if (v === Number(value)) { e.target.value = String(v); return }
        onSave(v)
      },
    }),
    unit ? h('span', { className: 'roost-g-unit' }, unit) : null)
}

/**
 * 覆写字段的渲染分派：**单群页与频道页共用这一份**。
 *
 * 按 `kind` 决定控件与存储形态，五条一条都不能漏：
 *   · `num`   数字框，min / max / 单位用字段自己的
 *   · `pct`   面板显示百分数，**配置存 0–1**（换算只在这里做一次）
 *   · `tri`   三态下拉：不覆写 / 开 / 关 —— 存 `undefined` / `true` / `false`
 *   · `select` 下拉 + 旧档兜底（026）
 *   · `switch` 开关 —— 关 = 不覆写（`undefined`），与「跟全局」同形
 *
 * **为什么必须共用**：频道页原来只特判了 `select`，其余全落到 `GNum`——
 * `pct` 的阈值被存成 100 倍、`switch`/`tri` 被存成数字（`=== true` 判不出来），
 * `num` 的 min/max 被 0–100 顶掉。覆写一旦真正生效（027），那页就是
 * 「一碰就写坏配置」。
 *
 * `emptyLabel` 是「不覆写」那一项的文案：群页叫「跟全局」、频道页叫「跟随全局」，
 * 两页各自的既有说法都保留。
 */
function OvField({ field, value, disabled, onSave, emptyLabel = '跟随默认' }) {
  const f = field
  /**
   * `pct` 的显示：配置存 0–1，面板显示百分数。
   *
   * **旧值兼容**：027 之前频道页用 0–100 的数字框，用户填 30 写盘就是
   * `30`（合法值是 `0.3`）。判定层读时已折回（`resolveGroupPolicy` 的迁移
   * 兜底），这里显示也必须跟着认，否则那一行会显示成 **3000%**。
   * `n > 1` 才当旧值：`1` 是合法的 100%，乘出去还是 100。
   */
  const pctShow = (v) => {
    const n = Number(v)
    if (v === undefined || v === null || !Number.isFinite(n)) return undefined
    return n > 1 ? Math.round(n) : Math.round(n * 100)
  }
  return f.kind === 'num'
    ? h(GOvNum, {
        value, min: f.min, max: f.max, unit: f.unit, disabled,
        onSave,
      })
    : f.kind === 'pct'
      /** 面板用百分数、配置存 0–1；换算只在这一处做，别散到各处 */
      ? h(GOvNum, {
          value: pctShow(value),
          min: f.min, max: f.max, unit: '%', disabled,
          onSave: (v) => onSave(v === undefined ? undefined : Math.round(v) / 100),
        })
      : f.kind === 'tri'
        /**
         * 三态：`undefined`（不覆写）/ `true` / `false`。**不能存字符串**——
         * 后端 `engagedEnabledOf` 用 `typeof === 'boolean'` 判显式覆盖。
         */
        ? h(Dropdown, {
            className: 'roost-g-sel',
            value: typeof value === 'boolean' ? String(value) : '',
            disabled,
            onChange: (e) => onSave(e.target.value === ''
              ? undefined : e.target.value === 'true'),
          }, [
            h('option', { key: '', value: '' }, emptyLabel),
            h('option', { key: 'true', value: 'true' }, '开'),
            h('option', { key: 'false', value: 'false' }, '关'),
          ])
        : f.kind === 'select'
          ? h(Dropdown, {
              className: 'roost-g-sel', value: value || '', disabled,
              onChange: (e) => onSave(e.target.value || undefined),
            }, [
              h('option', { key: '', value: '' }, emptyLabel),
              ...(f.options as [string, string][]).map(([v, t]) => h('option', { key: v, value: v }, t)),
            ])
          : h(Switch, {
              on: value === true, label: f.label, disabled,
              onToggle: (v) => onSave(v ? true : undefined),
            })
}

/**
 * 单群「对外静默」三态。
 *
 * 后端的三个合法状态是：undefined（跟全局）/ ''（这个群关掉）/ HH:mm（自定义）。
 * 不能用数值框：空串会被压成 0，永远表达不出「跟全局」和「显式关」的区别。
 */
function OvGuestQuiet({ from, to, onSave, disabled }) {
  const current = from === undefined && to === undefined
    ? 'follow'
    : (from === '' && to === '' ? 'off' : 'custom')
  const [mode, setMode] = useState(current)
  const [a, setA] = useState(from || '')
  const [b, setB] = useState(to || '')
  useEffect(() => {
    setMode(current)
    setA(from || '')
    setB(to || '')
  }, [from, to])

  const pick = (next) => {
    setMode(next)
    if (next === 'follow') onSave(undefined, undefined)
    else if (next === 'off') onSave('', '')
    else if (a && b) onSave(a, b)
  }
  return h('span', { className: 'roost-g-time' },
    h(Dropdown, {
      className: 'roost-g-sel', value: mode, disabled: !!disabled,
      onChange: (e) => pick(e.target.value),
    }, [
      h('option', { key: 'follow', value: 'follow' }, '跟全局'),
      h('option', { key: 'off', value: 'off' }, '本群关掉'),
      h('option', { key: 'custom', value: 'custom' }, '自定义'),
    ]),
    mode === 'custom' ? h('span', { className: 'roost-g-time-pair' },
      h('input', {
        type: 'time', className: 'roost-g-num', value: a, disabled: !!disabled,
        onChange: (e) => setA(e.target.value),
        onBlur: () => { if (a && b) onSave(a, b) },
      }),
      h('span', { className: 'roost-g-unit' }, '到'),
      h('input', {
        type: 'time', className: 'roost-g-num', value: b, disabled: !!disabled,
        onChange: (e) => setB(e.target.value),
        onBlur: () => { if (a && b) onSave(a, b) },
      })) : null)
}

/**
 * 单群忽略词。
 *
 * `undefined` = 跟全局；`[]` = 这个群明确不忽略任何词。两者必须分开，
 * 不能像数值框那样「空 = 删键」，否则用户永远表达不出「本群不忽略」。
 */
function OvIgnoreWords({ value, onSave, disabled, placeholder = '一行一个；留空 = 这个群不忽略任何词' }) {
  const custom = value !== undefined
  const [draft, setDraft] = useState(custom && Array.isArray(value) ? value.join('\n') : '')
  useEffect(() => {
    setDraft(custom && Array.isArray(value) ? value.join('\n') : '')
  }, [value, custom])
  if (!custom) {
    return h('span', { className: 'roost-g-time' },
      h('span', { className: 'roost-g-unit' }, '跟全局'),
      h('button', {
        type: 'button', className: 'roost-btn', disabled: !!disabled,
        onClick: () => onSave([]),
      }, '改为自定义'))
  }
  return h('span', { className: 'roost-g-time' },
    h('textarea', {
      className: 'roost-g-area', value: draft, disabled: !!disabled,
      placeholder,
      onChange: (e) => setDraft(e.target.value),
      onBlur: () => onSave(draft.split('\n').map((s) => s.trim()).filter(Boolean)),
    }),
    h('button', {
      type: 'button', className: 'roost-btn', disabled: !!disabled,
      onClick: () => onSave(undefined),
    }, '跟全局'))
}

/**
 * 全局「忽略词」输入框 → 配置数组。
 *
 * **清空 = 恢复默认 `/`**，不是「什么都不忽略」：存 `[]` 会把默认的 `/` 一起关掉，
 * 群里任何人发 `/xxx` 都会当普通聊天进模型。想要逐群「不忽略」用 09 的三态覆写。
 * 抽成纯函数是为了能直接测——onBlur 里的分支在假 React 里跑不到。
 */
function parseGlobalIgnoreWords(text) {
  const arr = String(text ?? '').split('\n').map((s) => s.trim()).filter(Boolean)
  return arr.length ? arr : ['/']
}

/**
 * 「叫这些词就回」输入框 → 配置数组。
 *
 * 和忽略词**相反**：清空就是关（存 `[]`），不是恢复默认——这一项默认本来就是空。
 * 换行 / 逗号 / 顿号都当分隔（用户不会记得该用哪个），去空、去重（不区分
 * 大小写，和后端 `wakeHitOf` 的子串口径一致），上限 50 条。
 */
function parseWakeWords(text) {
  const arr = String(text ?? '')
    .split(/[\n,，、]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const seen = new Set()
  const out = []
  for (const w of arr) {
    const k = w.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(w)
    if (out.length >= 50) break
  }
  return out
}

/** 静默时段整点夹取（0–23）；起止相同照原样保留（判定层按「不启用」处理）。 */
function clampQuietHour(v, fallback) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(23, Math.max(0, Math.round(n)))
}

/**
 * 静默起止小时（040 / #237 M2）：本地草稿逐项编辑、保留另一项，点保存成对提交。
 * 逐项 onBlur 直接写盘会拿渲染闭包里的旧值覆盖另一项，保存回读重挂输入框，
 * 连续填两项就互相清空；草稿失败保留可重试，成功清空跟随已保存值。
 */
function QuietHoursRow({ value, disabled, onSave }) {
  const [draft, setDraft] = useState(null)
  const saved = Array.isArray(value) && value.length === 2 ? [clampQuietHour(value[0], 1), clampQuietHour(value[1], 8)] : [1, 8]
  const pair = draft !== null ? draft : saved
  const dirty = draft !== null && (draft[0] !== saved[0] || draft[1] !== saved[1])
  const setHour = (idx, v) => setDraft(pair.map((n, i) => (i === idx ? clampQuietHour(v, n) : n)))
  const save = async () => {
    if (!dirty || disabled) return
    const r = await onSave(pair)
    if (r && r.ok !== false) setDraft(null)
  }
  return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
    h(GNum, { value: pair[0], min: 0, max: 23, unit: '点', disabled, onSave: (v) => setHour(0, v) }),
    h('span', { className: 'roost-g-unit' }, '到'),
    h(GNum, { value: pair[1], min: 0, max: 23, unit: '点', disabled, onSave: (v) => setHour(1, v) }),
    dirty ? h('button', { type: 'button', className: 'roost-btn', disabled, onClick: save }, '保存静默时段') : null)
}

/**
 * 对外静默草稿归一（046 / #239 P2-4）：两栏都空 = 成对停用；都填且不同 = 生效；
 * 缺一栏 / 起止相同不可保存（后端会把不满足条件的成对置 null，单键提交永远存不上）。
 */
function guestQuietPair(pair) {
  const from = String(pair[0] || '').trim()
  const to = String(pair[1] || '').trim()
  if (!from && !to) return { ok: true, patch: { from: null, to: null }, hint: '' }
  if (!from || !to) return { ok: false, patch: null, hint: '两个都填才生效' }
  if (from === to) return { ok: false, patch: null, hint: '起止相同 = 不启用' }
  return { ok: true, patch: { from, to }, hint: '' }
}

/**
 * 对外静默起止（046）：与 QuietHoursRow 同范式的本地草稿编辑器。
 * 两栏 onChange 只改草稿、保留另一栏，点「保存对外静默」一次成对提交两键；
 * 失败保留草稿可重试，成功清空跟随已保存值。
 */
function guestQuietSaved(valueFrom, valueTo) {
  return [String(valueFrom || '').trim(), String(valueTo || '').trim()]
}

/** 草稿优先、否则跟随已保存值；dirty 只在草稿与已保存值不同时成立。 */
function guestQuietView(draft, saved) {
  const pair = draft !== null ? draft : saved
  const dirty = draft !== null && (draft[0] !== saved[0] || draft[1] !== saved[1])
  return { pair, dirty }
}

function guestQuietDraftWith(pair, idx, v) {
  return pair.map((x, i) => (i === idx ? v : x))
}

function guestQuietTimeInput(value, label, disabled, onChange) {
  return h('input', {
    type: 'time', className: 'roost-g-num', value, disabled, 'aria-label': label, onChange,
  })
}

/** 只有可保存时才调 onSave；成功后清草稿，失败保留。 */
async function guestQuietSubmit(norm, canSave, onSave, setDraft) {
  if (!canSave) return undefined
  const r = await onSave(norm.patch)
  if (r && r.ok !== false) setDraft(null)
  return r
}

function GuestQuietRow({ valueFrom, valueTo, disabled, onSave }) {
  const [draft, setDraft] = useState(null)
  const saved = guestQuietSaved(valueFrom, valueTo)
  const { pair, dirty } = guestQuietView(draft, saved)
  const norm = guestQuietPair(pair)
  const canSave = dirty && !disabled && norm.ok
  const setTime = (idx, v) => setDraft(guestQuietDraftWith(pair, idx, v))
  const save = () => guestQuietSubmit(norm, canSave, onSave, setDraft)
  return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
    guestQuietTimeInput(pair[0], '对外静默开始时间', disabled, (e) => setTime(0, e.target.value)),
    h('span', { className: 'roost-g-unit' }, '到'),
    guestQuietTimeInput(pair[1], '对外静默结束时间', disabled, (e) => setTime(1, e.target.value)),
    dirty ? h('button', {
      type: 'button', className: 'roost-btn', disabled: !canSave, onClick: save,
    }, '保存对外静默') : null,
    dirty && norm.hint ? h('span', { className: 'roost-g-note' }, norm.hint) : null)
}

/**
 * @param {object} props `decisions` / `loadDecisions` 由 `RoostPage` 预拉后传入。
 *   给默认值是为了 `exports.GroupChatTab` 被单独渲染时不炸（点「刷新」会调它）。
 */
function GroupChatTab({
  config, saveCfg, saveAll, toast, setTab, chats,
  decisions = null, loadDecisions = () => {},
  /** 三级跳转：权限页「引用 / 撤回」直达 `all`（所有群默认）页签 */
  subHint = null,
}) {
  const decide = config?.roostHost?.decide || {}
  const policy = decide.policy || {}
  const triggers = decide.triggers || {}
  const dmerge = decide.merge || {}
  const chat = config?.chat || {}
  const groupCfg = config?.group || {}
  /** 翻聊天记录 / 上下文补齐的那几个键（`recall.*`） */
  const recallCfg = config?.recall || {}
  /**
   * 引用 / 撤回（09 卡）。口径和 `src/quote-auto.js` 一致：概率非数字时
   * 退回 40，**不是**当成 0——写错一个字符就永远不引用、还不报错，太难查。
   */
  const qqTools = config?.qqTools || {}
  const qqQuote = qqTools.quote || {}
  const quoteOn = qqQuote.enabled !== false
  const retractOn = qqTools.retract !== false
  const rawQuotePct = Number(qqQuote.percent)
  const quotePercent = Number.isFinite(rawQuotePct) ? rawQuotePct : 40
  const overrides = decide.overrides || {}
  const groups = (chats || []).filter((c) => c.kind === 'group')
  const [busy, setBusy] = useState(false)
  /** 页签只控制显示，状态不进 URL / localStorage */
  const [pageTab, setPageTab] = useState('single')
  /** 三级跳转落地：只认 PAGE_TABS 里真实存在的页签，认不出就留在默认页 */
  useEffect(() => {
    if (subHint && PAGE_TABS.some(([id]) => id === subHint)) setPageTab(subHint)
  }, [subHint])
  /** null = 跟随后端值；编辑中才有内容，失焦提交后清空 */
  const [wordsDraft, setWordsDraft] = useState(null)
  /** 唤醒词（「叫这些词就回」）：同样「null = 跟随后端值，编辑中才有内容」 */
  const [wakeDraft, setWakeDraft] = useState(null)
  /** 按群覆写：选中的群 + 编辑草稿（null = 用盘上的值） */
  const [ovGid, setOvGid] = useState('')
  const [ovDraft, setOvDraft] = useState(null)
  /** 翻聊天记录设置弹窗：和「记忆星图」同范式，关掉就卸载 */
  const [lookOpen, setLookOpen] = useState(false)
  /** 174 B3b 卡 12：最近任务摘要（只读，来自 GET /tasks）。挂载即拉一次，不跟页签切换重复请求 */
  const [taskRows, setTaskRows] = useState([])
  useEffect(() => {
    let alive = true
    get('/tasks').then((r) => {
      if (alive) setTaskRows(Array.isArray(r?.rows) ? r.rows.slice(0, 5) : [])
    }).catch(() => { if (alive) setTaskRows([]) })
    return () => { alive = false }
  }, [])
  const pickOv = ovGid || groups[0]?.chatId || Object.keys(overrides)[0] || ''
  /** 临时安静（`<<silence:2h>>` 的手动版）：状态在框架暂停闸里、不在 config */
  const [quiet, setQuiet] = useState(null)
  const [quietBusy, setQuietBusy] = useState(false)
  const quietActive = Number(quiet?.mine) > Date.now()
  const [, setQuietTick] = useState(0)
  useEffect(() => {
    if (!quietActive) return undefined
    const t = setInterval(() => setQuietTick((n) => n + 1), 30_000)
    return () => clearInterval(t)
  }, [quietActive])
  useEffect(() => { setOvDraft(null) }, [ovGid])
  const loadQuiet = useCallback(async (chatId) => {
    if (!chatId) { setQuiet(null); return }
    const r = await get('/gate?chatId=' + encodeURIComponent(chatId))
    setQuiet(r?.ok === false ? { error: r.message || '读不到暂停闸' } : r)
  }, [])
  useEffect(() => { loadQuiet(pickOv) }, [pickOv, loadQuiet])
  const setQuietFor = async (minutes) => {
    if (!pickOv || quietBusy) return
    setQuietBusy(true)
    try {
      const r = await post('/gate/silence', { chatId: pickOv, minutes })
      if (r?.ok === false) toast(r.message || '没设上')
      else toast(minutes > 0 ? `已让这个群安静 ${minutes} 分钟` : '已经解除安静')
      await loadQuiet(pickOv)
    } finally { setQuietBusy(false) }
  }
  /**
   * 配置没到不渲染控件：在空对象上点保存，会把 roostHost 的 token /
   * url 一起冲掉（深合并只保证「没提交的键保留」，不保证提交的是全量）。
   */
  if (!config) return h('div', { className: 'roost-note' }, '读取配置…')

  const put = async (patch) => {
    if (!saveCfg || busy) return undefined
    setBusy(true)
    try {
      const r = await saveCfg(patch)
      toast(r?.ok === false ? (r.message || '没存上') : '已保存，下一轮生效')
      return r
    } finally { setBusy(false) }
  }
  const setDecide = (k, v) => put({ roostHost: { decide: { [k]: v } } })
  const setPolicy = (k, v) => put({ roostHost: { decide: { policy: { [k]: v } } } })
  const setTrigger = (k, v) => put({ roostHost: { decide: { triggers: { [k]: v } } } })
  const setMerge = (k, v) => put({ roostHost: { decide: { merge: { [k]: v } } } })
  const setChat = (k, v) => put({ chat: { [k]: v } })
  const setLongTask = (k, v) => put({ chat: { longTask: { ...(chat.longTask || {}), [k]: v } } })
  const setSubagent = (k, v) => put({ chat: { subagent: { ...(chat.subagent || {}), [k]: v } } })
  const setGroup = (k, v) => put({ group: { [k]: v } })

  const ov = ovDraft !== null ? ovDraft : { ...(overrides[pickOv] || {}) }
  const quietLeftMin = quietActive
    ? Math.ceil((Number(quiet.mine) - Date.now()) / 60000)
    : 0
  const setOv = (k, v) => {
    const next = { ...ov }
    if (v === undefined) delete next[k]
    else next[k] = v
    setOvDraft(next)
  }
  /**
   * 覆写增改删必须走整份保存（saveAll / ?mode=full）：局部 patch 的 merge
   * 只遍历提交的键，删掉一个键 / 一个群会静默失效。
   */
  const saveOverride = async (obj) => {
    if (!saveAll || !pickOv || busy) return
    setBusy(true)
    try {
      const rest = { ...overrides }
      if (Object.keys(obj).length) rest[pickOv] = obj
      else delete rest[pickOv]
      const r = await saveAll({
        ...config,
        roostHost: { ...(config.roostHost || {}), decide: { ...decide, overrides: rest } },
      })
      toast(r?.ok === false ? (r.message || '没存上') : '已保存，下一句生效')
      if (r?.httpStatus !== 409 && r?.ok !== false) setOvDraft(null)
    } finally { setBusy(false) }
  }

  const chatName = (id) => {
    const g = groups.find((x) => x.chatId === id)
    return g?.title || (id ? String(id).slice(0, 8) + '…' : '（未知会话）')
  }
  const hhmmss = (ms) => {
    try { return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false }) }
    catch { return '' }
  }
  const words = wordsDraft !== null
    ? wordsDraft
    : (Array.isArray(decide.ignoreWords) ? decide.ignoreWords.join('\n') : '/')
  const wake = wakeDraft !== null
    ? wakeDraft
    : (Array.isArray(decide.wakeWords) ? decide.wakeWords.join('\n') : '')
  const numOr = (v, d) => (v !== undefined && v !== null && Number.isFinite(Number(v)) ? Number(v) : d)
  const interjectPct = Math.round(Math.min(1, Math.max(0, numOr(policy.interjectChance, 0.22))) * 100)
  const responseMode = decide.responseMode || 'chat'
  const migratedCleared = Array.isArray(decide._migrated?.cleared) ? decide._migrated.cleared : []
  const dismissMigration = () => put({
    roostHost: { decide: { _migrated: { ...(decide._migrated || {}), cleared: [] } } },
  })

  return h('div', null,
    /** 迁移一次性提示：不弹窗打断，点「知道了」清空 cleared 后不再出现 */
    migratedCleared.length
      ? h('div', {
          className: 'roost-g-note',
          style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 0 },
        },
          h('span', null, '升级时已停用旧版的接话筛选（话题词/群冷清），这些旧设置不再生效'),
          h('button', {
            type: 'button', className: 'roost-btn', disabled: busy,
            onClick: dismissMigration,
          }, '知道了'))
      : null,
    h('div', { className: 'roost-subtabs' },
      PAGE_TABS.map(([id, label]) => h('button', {
        key: id, type: 'button', className: 'roost-subtab',
        'data-on': pageTab === id ? '1' : '0',
        onClick: () => setPageTab(id),
      }, label))),
    /**
     * 页签只控制显示。编号与 DOM 都留着，避免把已有测试和深链全打乱；
     * 隐藏用 display:none，控件不会进键盘 tab 顺序。
     */
    h('div', { style: { display: pageTab === 'all' ? '' : 'none' } },
    h(GCard, {
      n: '01', title: '什么时候接话',
      desc: '首屏只放常用的几项：主动接话、继续回应、响应模式；插话概率在 02、触发方式在 03，细项收在 04「高级」里。',
    },
      h(GRow, { label: '主动接话', hint: '关掉后她只回应明确叫到她的消息（@、引用、唤醒词等）' },
        h(Switch, {
          on: policy.proactiveEnabled !== false, label: '主动接话', disabled: busy,
          onToggle: (v) => setPolicy('proactiveEnabled', v),
        })),
      h(GRow, { label: '继续回应', hint: '她说完后还要不要接着回应：跟随插话概率 = 概率大于 0 就继续；开 / 关 = 强制' },
        h(Dropdown, {
          className: 'roost-g-sel',
          value: policy.engagedEnabled === true ? 'true' : policy.engagedEnabled === false ? 'false' : 'null',
          disabled: busy,
          onChange: (e) => setPolicy('engagedEnabled', e.target.value === 'null' ? null : e.target.value === 'true'),
        }, [
          h('option', { key: 'null', value: 'null' }, '跟随插话概率'),
          h('option', { key: 'true', value: 'true' }, '开'),
          h('option', { key: 'false', value: 'false' }, '关'),
        ])),
      h(GRow, { label: '响应模式', hint: '不回复时她仍会旁听记录；仅扩展模块时只允许扩展模块请求发言' },
        h('div', { className: 'roost-g-modes' },
          RESPONSE_MODE_OPTIONS.map(([value, label]) => h('button', {
            key: value, type: 'button', className: 'roost-chip',
            'data-on': responseMode === value ? '1' : '0',
            disabled: busy,
            onClick: () => setDecide('responseMode', value),
          }, label)))),
    ),

    h(GCard, {
      n: '02', title: '插话概率',
      desc: '群里没被明确叫她时，她主动接一句的概率。被 @、引用、唤醒词、戳一戳这些明确触发不受它影响。',
    },
      h(GRow, { label: '插话概率', hint: '100% = 句句都接，0% = 只在被叫到时才说话' },
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 8 } },
          h('input', {
            type: 'range', min: 0, max: 100, step: 1, value: interjectPct,
            disabled: busy, style: { width: 160 },
            onChange: (e) => setPolicy('interjectChance', Number(e.target.value) / 100),
          }),
          h('span', { className: 'roost-g-unit' }, `${interjectPct}%`))),
    ),

    h(GCard, {
      n: '03', title: '触发方式',
      desc: '哪些情况算「明确在叫她」。打开就按这个方式回应；戳一戳要等官方通道支持。',
    },
      ...TRIGGER_FIELDS.map((f) => h(GRow, { key: f.key, label: f.label, hint: f.hint },
        h(Switch, {
          on: f.key === 'poke' ? triggers.poke === true : triggers[f.key] !== false,
          label: f.label, disabled: busy,
          onToggle: (v) => setTrigger(f.key, v),
        }))),
    ),

    h(GCard, {
      n: '04', title: '高级（一般不用动）', defaultOpen: false,
      desc: '冷却、配额、静默、忽略词、唤醒词与自适应等待都在这里；平时不用改。',
    },
      h(GRow, { label: '冷却', hint: '两次主动接话至少隔多久；冷却期里的消息攒着，不丢；0 = 不冷却' },
        h(GNum, { value: numOr(policy.cooldownSec, 60), min: 0, max: 600, unit: '秒', disabled: busy,
          onSave: (v) => setPolicy('cooldownSec', v) })),
      h(GRow, { label: '每小时上限', hint: '每小时最多主动接几条；0 = 不限' },
        h(GNum, { value: numOr(policy.maxPerHour, 10), min: 0, max: 500, unit: '条', disabled: busy,
          onSave: (v) => setPolicy('maxPerHour', v) })),
      h(GRow, { label: '连聊次数', hint: '聊开了之后最多再连着回应几次；0 = 不连聊' },
        h(GNum, { value: numOr(policy.engagedMax, 4), min: 0, max: 30, unit: '次', disabled: busy,
          onSave: (v) => setPolicy('engagedMax', v) })),
      h(GRow, { label: '突发上限', hint: '这段时间内最多接几次；次数填 0 = 不限' },
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h(GNum, { value: numOr(policy.burstWindowSec, 120), min: 30, max: 600, unit: '秒', disabled: busy,
            onSave: (v) => setPolicy('burstWindowSec', v) }),
          h('span', { className: 'roost-g-unit' }, '内最多'),
          h(GNum, { value: numOr(policy.burstMax, 8), min: 0, max: 50, unit: '次', disabled: busy,
            onSave: (v) => setPolicy('burstMax', v) }))),
      h(GRow, { label: '必回每小时上限', hint: '被明确叫她时每小时最多回几条；主人不受限' },
        h(GNum, { value: numOr(policy.mustMaxPerHour, 100), min: 0, max: 1000, unit: '条', disabled: busy,
          onSave: (v) => setPolicy('mustMaxPerHour', v) })),
      h(GRow, { label: '静默时段', hint: '这段内不主动接话，但被叫到还是会回；两值相同 = 不启用' },
        h(QuietHoursRow, {
          value: policy.quietHours, disabled: busy,
          onSave: (pair) => setPolicy('quietHours', pair),
        })),
      h(GRow, { label: '对外静默', hint: '这段内只有主人叫得醒；两个都填才生效，留空 = 不启用' },
        h(GuestQuietRow, {
          valueFrom: policy.guestQuietFrom, valueTo: policy.guestQuietTo, disabled: busy,
          onSave: ({ from, to }) => put({
            roostHost: { decide: { policy: { guestQuietFrom: from, guestQuietTo: to } } },
          }),
        })),
      h(GRow, { label: '忽略 @ 别人时的名字唤醒', hint: '开启后消息里 @ 了别人时，就算正文里有唤醒词也不算在叫她' },
        h(Switch, {
          on: policy.ignoreAtOthers === true, label: '忽略 @ 别人时的名字唤醒', disabled: busy,
          onToggle: (v) => setPolicy('ignoreAtOthers', v),
        })),
      h(GRow, {
        label: '忽略词',
        hint: '一行一个；/ 开头的消息不接，避免抢指令（本插件保留项）；清空 = 恢复默认（以 / 开头）',
      },
        h('textarea', {
          className: 'roost-g-area', value: words, disabled: busy,
          onChange: (e) => setWordsDraft(e.target.value),
          onBlur: async () => {
            if (wordsDraft === null) return
            const blank = !wordsDraft.trim()
            const arr = parseGlobalIgnoreWords(wordsDraft)
            const r = await setDecide('ignoreWords', arr)
            if (r?.ok === false) return
            setWordsDraft(null)
            if (blank) toast('已恢复默认：以 / 开头的命令不接')
          },
        })),
      h(GRow, {
        label: '全局唤醒词',
        hint: '人格卡里的唤醒词优先；这里只是全局兜底；一行一个或逗号分隔，正文包含这个词就回；空 = 关',
      },
        h('textarea', {
          className: 'roost-g-area', value: wake, disabled: busy,
          placeholder: '大肥鱼\n米饭',
          onChange: (e) => setWakeDraft(e.target.value),
          onBlur: async () => {
            if (wakeDraft === null) return
            const arr = parseWakeWords(wakeDraft)
            const r = await setDecide('wakeWords', arr)
            if (r?.ok === false) return
            setWakeDraft(null)
          },
        })),
      h(GRow, { label: '自适应等待', hint: '根据群里说话间隔自动调整等她说完的时长；默认开' },
        h(Switch, {
          on: dmerge.adaptive !== false, label: '自适应等待', disabled: busy,
          onToggle: (v) => setMerge('adaptive', v),
        })),
    ),

    h(GCard, {
      n: '05', title: '群聊摘要',
      desc: '主人在私聊里问「某群刚聊了什么」时最多带回几条时间线；只读，不记任何东西。',
    },
      h(GRow, { label: '群聊摘要回几条', hint: '主人在私聊里问「某群刚聊了什么」时最多带回几条时间线；只读，不记任何东西' },
        h(GNum, {
          value: groupCfg.briefMaxItems ?? 20, min: 1, max: 50, unit: '条', disabled: busy,
          onSave: (v) => setGroup('briefMaxItems', v),
        })),
      h('div', { className: 'roost-g-note' },
        '群聊摘要只在主人私聊里可用，且只能查群——群里的回复所有人都看得见；别人的私聊任何情况下都不查。'),
    ),

    h(GCard, {
      n: '06', title: '连发合并',
      desc: '人常常一口气发好几句。等她说完再一起回，而不是一句一回，省调用也少刷屏。',
    },
      h(GRow, { label: '私聊停顿多久算说完', hint: '从最后一条消息算起；太短会把一句话劈成两半' },
        h(GNum, { value: numOr(dmerge.waitSec, 1.5), min: 0.5, max: 10, step: 0.5, unit: '秒', disabled: busy,
          onSave: (v) => setMerge('waitSec', v) })),
      h(GRow, { label: '私聊最多等多久', hint: '对方一直在发，从第一条算也最多等这么久' },
        h(GNum, { value: numOr(dmerge.maxSec, 10), min: 2, max: 30, unit: '秒', disabled: busy,
          onSave: (v) => setMerge('maxSec', v) })),
      h('div', { className: 'roost-g-note' },
        '群里的等待时长会按说话间隔自适应调整；想关掉自适应，去 01 卡的「高级 → 自适应等待」。'),
    ),

    h(GCard, {
      n: '07', title: '翻聊天记录',
      desc: '她能不能翻历史消息、一次翻几条、一轮最多翻几次，以及被叫到时自动补几句上下文。这些只影响「看到什么」，不改变她说话的风格。',
    },
      h(GRow, {
        label: '聊天记录与上下文',
        hint: `每次 ${chat.lookLimit ?? 5} 条 · `
          + `${Number(chat.lookMaxCalls) > 0 ? `一轮最多 ${chat.lookMaxCalls} 次` : '一轮不限次数'} · `
          + `${Number(recallCfg.recentLimit ?? 8) > 0 ? `自动补 ${recallCfg.recentLimit ?? 8} 条 / ${recallCfg.recentMax ?? 1800} 字` : '不自动补上下文'}`,
      },
        h('button', {
          type: 'button', className: 'roost-btn', onClick: () => setLookOpen(true),
        }, '打开设置'),
      ),
    ),

    h(GCard, {
      n: '08', title: '一轮与队列',
      desc: '模型或工具卡住时，超过一轮时限就强制放开，后面的消息正常开新一轮；不然会一直哑着。',
    },
      h(GRow, { label: '一轮最多等多久', hint: '从这一轮开始算；太短会打断正常的长回复' },
        h(GNum, { value: chat.turnTimeoutSec ?? 150, min: 10, max: 900, unit: '秒', disabled: busy,
          onSave: (v) => setChat('turnTimeoutSec', v) })),
      h(GRow, { label: '长程任务活动窗口', hint: '默认关：打开后不再按绝对时限截断；5 分钟内成功发过一次 qq_send 就顺延，硬上限到时收口' },
        h(Switch, {
          on: chat.longTask?.enabled === true, label: '开启', disabled: busy,
          onToggle: (v) => setLongTask('enabled', v),
        })),
      h(GRow, { label: '多久没发送就截断', hint: '从上次成功发送重新计时；到时前会先提醒汇报进度' },
        h(GNum, { value: chat.longTask?.idleSec ?? 300, min: 60, max: 3600, unit: '秒', disabled: busy,
          onSave: (v) => setLongTask('idleSec', Math.round(v)) })),
      h(GRow, { label: '提前多久提醒', hint: '必须小于上面的时长；提醒不打断当前思考，只请求用 qq_send 发真实进度' },
        h(GNum, { value: chat.longTask?.remindSec ?? 240, min: 30, max: Math.max(30, (chat.longTask?.idleSec ?? 300) - 30), unit: '秒', disabled: busy,
          onSave: (v) => setLongTask('remindSec', Math.round(v)) })),
      h(GRow, { label: '整轮硬上限', hint: '不可重置，防止一直发送把一轮无限续下去；到点强制收口' },
        h(GNum, { value: chat.longTask?.hardCapSec ?? 1800, min: Math.max(60, chat.longTask?.idleSec ?? 300), max: 14400, unit: '秒', disabled: busy,
          onSave: (v) => setLongTask('hardCapSec', Math.round(v)) })),
      h(GRow, {
        label: '空正文时从思考里捞定稿',
        hint: '整轮没吐正文、但思考里写了「定稿 / 最后 N 行」时，把那段发出去；没有这个标记就不发。默认关',
      },
        h(Switch, {
          on: chat.rescueFromThinking === true, label: '空正文时从思考里捞定稿', disabled: busy,
          onToggle: (v) => setChat('rescueFromThinking', v),
        })),
      h('div', { className: 'roost-g-note' },
        '她正忙时来的消息会攒着，等这一轮结束合在一起回，不会逐条刷「还在想」。私聊忙时直接插话进当前轮。',
        h('button', {
          type: 'button', className: 'roost-btn', style: { marginLeft: 8 },
          onClick: () => setTab && setTab('caps'),
        }, '去权限页')),
      h('div', { className: 'roost-g-note' },
        '「她刚才为什么没理我」：每条不接的消息都会把原因写进日志（比如「主动接话关着」「冷却中」），去「排障」页看；本页最后一张卡也按时间列了最近 20 条。',
        h('button', {
          type: 'button', className: 'roost-btn', style: { marginLeft: 8 },
          onClick: () => setTab && setTab('logs'),
        }, '去排障页')),
    ),

    h(GCard, {
      n: '09', title: '引用回复与撤回',
      desc: '回复时挂不挂「回复某某」的引用块，以及她能不能把说错的话收回去。'
        + '全局生效，私聊里也一样。',
    },
      h(GRow, { label: '引用回复', hint: '多人同时说话时，看得出她在接谁的话' },
        h(Switch, {
          on: quoteOn, label: '引用回复', disabled: busy,
          onToggle: (v) => put({ qqTools: { quote: { enabled: v } } }),
        })),
      h(GRow, {
        label: '引用概率',
        hint: '每轮掷一次骰子；命中只给这一轮的第一条消息挂，不是每条都挂。上面关掉时这个值不起作用',
      },
        h(GNum, {
          value: quotePercent, min: 0, max: 100, step: 10, unit: '%', disabled: busy || !quoteOn,
          onSave: (v) => put({
            qqTools: { quote: { percent: Math.min(100, Math.max(0, Math.round(v))) } },
          }),
        })),
      h(GRow, {
        label: '说错了能自己撤回',
        hint: '官方只给 2 分钟，撤不了别人的。关掉 = 工具整个不注册，提示词里也不再教她',
      },
        h(Switch, {
          on: retractOn, label: '说错了能自己撤回', disabled: busy,
          onToggle: (v) => put({ qqTools: { retract: v } }),
        })),
      h('div', { className: 'roost-g-note' },
        '对应 config.qqTools.quote 与 config.qqTools.retract。'
        + '0% = 永不引用，100% = 每轮第一条都引用。'
        + '引用的是她正在回的那条消息本身，不是那条消息所引用的更早的消息。'
        + '撤回工具的参数里没有消息号——她没法指向别人的消息，哪怕机器人在群里是管理员。'),
    ),
    ),
    h('div', { style: { display: pageTab === 'single' ? '' : 'none' } },
    h(GCard, {
      n: '10', title: '按群覆写',
      desc: '某个群想单独设（这个群安静点、那个群只被叫到时回），在这里给它一份例外。'
        + '只调主动接话 / 继续回应 / 插话概率 / 响应模式四项；改完要点下面的「保存这个群的例外」才生效；'
        + '留空 = 跟随默认；没列的群一律不受影响。',
    },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '这里管接话行为；「权限 → 分群例外」管谁能用（跟随默认 / 只能聊天），两边是同一份配置的两个入口。',
        h('button', {
          type: 'button', className: 'roost-btn', style: { marginLeft: 8 },
          onClick: () => { if (setTab) setTab('caps') },
        }, '去分群例外 ↗'),
      ),
      h(GRow, { label: '给哪个群设', hint: '群只能从它待过的会话里选；官方没有群列表接口' },
        groups.length
          ? h(Dropdown, {
              className: 'roost-g-sel', value: pickOv, disabled: busy,
              onChange: (e) => setOvGid(e.target.value),
            }, groups.map((g) => h('option', {
              key: g.chatId, value: g.chatId,
            }, g.title || String(g.chatId).slice(0, 10))))
          : h('span', { className: 'roost-g-unit' }, '还没有群会话')),
      ...OV_FIELDS.map((f) => h(GRow, {
        key: f.key, label: f.label,
        hint: ovHintOf(f, '群'),
      },
        h(OvField, {
          field: f, value: ov[f.key], disabled: busy,
          emptyLabel: '跟随默认',
          onSave: (v) => setOv(f.key, v),
        }))),
      h('div', { className: 'roost-g-ov' },
        h('button', {
          type: 'button', className: 'roost-btn', disabled: busy || !pickOv,
          onClick: () => saveOverride(ov),
        }, '保存这个群的例外'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: busy || !pickOv,
          onClick: () => saveOverride({}),
        }, '恢复成全局'),
        h('span', { className: 'roost-g-unit' }, '「恢复成全局」只清这个群的 4 项覆写'),
        h('span', { className: 'roost-g-unit' },
          Object.keys(ov).length ? `这个群已覆写 ${Object.keys(ov).length} 项` : '这个群目前跟默认一致'),
      ),
      h('div', { className: 'roost-g-note' },
        Object.keys(overrides).length
          ? '已经设了例外的群：' + Object.keys(overrides)
              .map((id) => `${chatName(id)}（${Object.keys(overrides[id] || {}).length} 项）`).join('、')
          : '目前没有群设了例外，所有群都用上面的默认设置。'),
      h('div', {
        style: {
          marginTop: 14, paddingTop: 10,
          borderTop: '1px solid rgba(128,128,128,.25)',
        },
      },
        h('div', { style: { fontWeight: 600, marginBottom: 2 } }, '临时安静（不写配置）'),
        h('div', { className: 'roost-g-unit', style: { marginBottom: 8 } },
          quiet === null
            ? '读取中…'
            : quiet.error
              ? quiet.error
              : quietLeftMin > 0
                ? `${chatName(pickOv)} 现在静默中，还剩 ${quietLeftMin} 分钟；到点自动恢复。`
                : `${chatName(pickOv)} 现在没静默。`),
        h('div', { className: 'roost-g-modes' },
          [[30, '安静 30 分钟'], [120, '安静 2 小时'], [1440, '安静 1 天']]
            .map(([m, label]) => h('button', {
              key: m, type: 'button', className: 'roost-chip',
              disabled: quietBusy || !pickOv,
              onClick: () => setQuietFor(m),
            }, label)),
          h('button', {
            key: 'off', type: 'button', className: 'roost-chip',
            'data-on': quietLeftMin > 0 ? '1' : '0',
            disabled: quietBusy || !pickOv || !(quietLeftMin > 0),
            onClick: () => setQuietFor(0),
          }, '解除')),
        h('div', { className: 'roost-g-note', style: { marginTop: 6 } },
          '静默期间这个群的消息她收不到、也不回（消息照样记进账本，恢复后能翻到），别人 @ 她也没用；'
          + '和她自己写 `<<silence: 2h>>` 是同一个闸、同一张表。'
          + '「暂停」（排障页）是另一级闸，连私聊一起停，两者互不覆盖。'),
      ),
    ),

    ),
    h('div', { style: { display: pageTab === 'decisions' ? '' : 'none' } },
    h(GCard, {
      n: '11', title: '刚才为什么回 / 不回',
      desc: '每条消息进来都会过一遍接话判定，这里按时间列出最近 20 条的判定和原因。'
        + '「场景」是她把这句话归成了哪类，「层级」是走哪一层放行，「结果」是接、不接、旁听、被拦下或被限流。只在内存里，不落盘。',
      right: h('button', { type: 'button', className: 'roost-btn', onClick: loadDecisions }, '刷新'),
    },
      h('div', { className: 'roost-g-log' },
        !decisions
          ? h('div', { className: 'roost-empty' }, '读取中…')
          : !decisions.length
            ? h('div', { className: 'roost-empty' }, '还没有消息进来。让它在群里说一句话，这里就会出现判定。')
            : decisions.map((d, i) => h('div', {
                key: String(d.at) + ':' + i, className: 'roost-g-log-row',
              },
                h('b', null, hhmmss(d.at)),
                d.kind ? h('span', { className: 'roost-g-tag' }, decideEnumLabel('kind', d.kind)) : null,
                d.tier ? h('span', { className: 'roost-g-tag' }, decideEnumLabel('tier', d.tier)) : null,
                d.decision ? h('span', { className: 'roost-g-tag' }, decideEnumLabel('decision', d.decision)) : null,
                typeof d.chance === 'number'
                  ? h('span', { className: 'roost-g-tag' }, `${Math.round(d.chance * 100)}%`)
                  : null,
                h('span', null, d.reason || '（没写原因）'),
                h('span', { style: { opacity: 0.72 } },
                  d.text ? '「' + d.text + '」' : chatName(d.chatId))))),
      h('div', { className: 'roost-g-note' },
        '看不到变化就点一下刷新；改了设置后，下一句消息才会按新规则判定。'),
    ),
    ),
    h(GCard, {
      n: '12', title: '后台任务',
      desc: '长任务才派子会话：仅耗时较长、需要多步/后台执行的任务交给后台子会话，主会话默认直接处理；宿主不支持时自动降级并提示一次。总开关（后台任务委派）在能力页；这里调的是它打开后的执行细节。',
    },
      h(GRow, { label: '强制委派（高级：开启后收走主会话本机/联网工具，默认关）', hint: '高级开关，默认关。开启后委派可用时主会话只留 QQ / 记忆 / 任务工具，本机文件/命令工具交给后台子会话；联网/MCP 等取决于子预设（默认 roost-subagent 未挂）；关掉则主会话保留本机/联网工具，仍可按需把长任务派给后台子会话' },
        h(Switch, {
          on: chat.subagent?.forceDelegate === true, label: '强制委派', disabled: busy,
          onToggle: (v) => setSubagent('forceDelegate', v),
        })),
      h(GRow, { label: '任务最长执行（分钟）', hint: '后台子任务的执行时限，默认 30 分钟；1–180' },
        h(GNum, { value: chat.subagent?.taskTimeoutMin ?? 30, min: 1, max: 180, unit: '分钟', disabled: busy,
          onSave: (v) => setSubagent('taskTimeoutMin', Math.round(v)) })),
      h(GRow, { label: '同时最多任务', hint: '全局在跑的后台任务上限，默认 6；1–12' },
        h(GNum, { value: chat.subagent?.maxActive ?? 6, min: 1, max: 12, unit: '个', disabled: busy,
          onSave: (v) => setSubagent('maxActive', Math.round(v)) })),
      h(GRow, { label: '每人最多同时任务', hint: '同一人同一会话的在跑上限，默认 2；1–4' },
        h(GNum, { value: chat.subagent?.maxActivePerUser ?? 2, min: 1, max: 4, unit: '个', disabled: busy,
          onSave: (v) => setSubagent('maxActivePerUser', Math.round(v)) })),
      h(GRow, { label: '群聊也允许委派（默认关，有本机命令风险）', hint: '默认只有主人私聊能派活；打开后群主也能在群里派，群成员仍不可用' },
        h(Switch, {
          on: chat.subagent?.allowInGroup === true, label: '群聊也允许', disabled: busy,
          onToggle: (v) => setSubagent('allowInGroup', v),
        })),
      h('div', { className: 'roost-g-note' },
        '总开关在能力页（后台任务委派）；这里的改动下一轮生效。'
        + '宿主不支持子智能体时自动降级为本机处理并一次性提示。'
        + `最近 5 条任务（只读摘要）：${taskRows.length ? taskRows.map((t) => `${String(t.id || '').slice(-6)} ${t.state || ''}`).join('、') : '暂无'}`),
    ),

    lookOpen
      ? h(PageModal, { title: '翻聊天记录', onClose: () => setLookOpen(false) },
          h(LookSettings, { config, put, busy }))
      : null,
  )
}

/**
 * 翻聊天记录设置（弹窗内容）。
 *
 * 三组、8 个键，全部直写配置——没有中间草稿，改一个存一个
 * （和这一页其它控件一致，`put` 会 toast 并刷新回读值）。
 *
 * 为什么不做「保存 / 取消」：这些是开关和数字，用户期望点完立刻生效；
 * 攒一批再提交反而会出现「改了没存」的错觉。
 */
function LookSettings({ config, put, busy }) {
  const chat = config?.chat || {}
  const recall = config?.recall || {}
  const setChat = (k, v) => put({ chat: { [k]: v } })
  const setRecall = (k, v) => put({ recall: { [k]: v } })

  const group: any = (title, hint, children) => h('div', { style: { marginBottom: 20 } },
    h('div', { style: { fontWeight: 600, marginBottom: 3 } }, title),
    hint ? h('div', { className: 'roost-muted', style: { fontSize: 11.5, marginBottom: 9, lineHeight: 1.6 } }, hint) : null,
    children)

  return h('div', null,
    group('谁能翻',
      '关掉工具之后她这一轮就没有 chat_look，但被叫到时自动补的上下文照旧——这两件事互不影响。',
      h(GRow, { label: '给她翻聊天记录的工具', hint: '关掉不影响她说话，只是不能主动查' },
        h(Switch, {
          on: chat.tools !== false, label: '开启', disabled: busy,
          onToggle: (v) => setChat('tools', v),
        })),
      h(GRow, { label: '群友也能翻', hint: '打开后群友只能翻当前会话；查别的群、查别人的私聊仍然一律拒绝' },
        h(Switch, {
          on: chat.chatLookForMembers === true, label: '允许', disabled: busy,
          onToggle: (v) => setChat('chatLookForMembers', v),
        })),
      h(GRow, { label: '群里能查别的群', hint: '默认关：群里的回复大家都看得见，允许就等于把 B 群的话说给 A 群听' },
        h(Switch, {
          on: chat.crossChatInGroup === true, label: '允许', disabled: busy,
          onToggle: (v) => setChat('crossChatInGroup', v),
        })),
    ),

    group('一次翻几条',
      '「每次取几条」只是默认值：模型明确要多也可以，硬上限 50。真要限流用下面那个。',
      h(GRow, { label: '每次取几条', hint: '默认 5。设太大会一次把上下文挤满，它往往看前几条就下结论' },
        h(GNum, {
          value: chat.lookLimit ?? 5, min: 1, max: 50, unit: '条', disabled: busy,
          onSave: (v) => setChat('lookLimit', v),
        })),
      h(GRow, { label: '一轮最多翻几次', hint: '0 = 不限，能一直翻到账本边界（默认保留 7 天）' },
        h(GNum, {
          value: chat.lookMaxCalls ?? 0, min: 0, max: 20, unit: '次', disabled: busy,
          onSave: (v) => setChat('lookMaxCalls', v),
        })),
    ),

    group('被叫到时自动补上下文',
      '她每轮都会看到最近几条。有「群里说过但她没看到」的（潜水时刷的、之前没接话的），会从账本补齐；包括她自己的回复，渲染成「你：」。',
      h(GRow, { label: '补几条', hint: '0 = 这一段整个不注入' },
        h(GNum, {
          value: recall.recentLimit ?? 8, min: 0, max: 20, unit: '条', disabled: busy,
          onSave: (v) => setRecall('recentLimit', v),
        })),
      h(GRow, { label: '字数上限', hint: '这几条加起来最多占多少字；觉得每轮太重就调小' },
        h(GNum, {
          value: recall.recentMax ?? 1800, min: 200, max: 4000, step: 100, unit: '字', disabled: busy,
          onSave: (v) => setRecall('recentMax', v),
        })),
      h(GRow, { label: '缺口多时按相关度筛', hint: '默认关。关着时只取最近几条；打开后更早那部分会挑跟当前这句有关的' },
        h(Switch, {
          on: recall.recentRerank === true, label: '开启', disabled: busy,
          onToggle: (v) => setRecall('recentRerank', v),
        })),
    ),
  )
}

export { DECISION_LABELS, GCard, GNum, GRow, GroupChatTab, GuestQuietRow, OV_FIELDS, OvField, QuietHoursRow, decideEnumLabel, decidePolicySummary, ovHintOf, parseGlobalIgnoreWords, parseWakeWords }
