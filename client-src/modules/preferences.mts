/* ---------------- 页面 ---------------- */

/**
 * 页签顺序固定；「概览」永远第一个——它是首屏。
 *
 * `her` 这一页叫「人格」：本地人格 + 仓库（原「市场」）。
 * 表情包、语音条。以前页签名只有一个「她」字，用户得点进去才知道
 * 这页能改人格——名字写清楚比省两个字重要。key 仍是 `her`，
 * 不动它是因为 `localStorage` 里存着上次停留的页签，改 key 会让
 * 老用户回来时落空、退回概览。
 */
/**
 * 2026-11-11 大重排：11 → 8 个可见页签。
 *
 *  「排障」（原 logs）里同时放 日志 / 上下文 / 会话清理 —— 机器人不回消息
 *    时不用再跨 5 个页签找；
 *  接入整页收进弹窗（概览「去接入」打开）；
 *  扩展独立成「扩展」页：档位 / 说明编辑 / 客户端令牌一处走完，
 *    不跟工具白名单挤在「能力」里，也不用跨三页。
 *
 * **2026-11-13 账号迁移提成正式页签**：原先它跟接入一样只在弹窗里，
 * 换机器人（换 AppID）是真实高频需求，藏在「设置 → 危险操作」底部等于没有入口。
 * 弹窗形态撤销，`tab key` 仍是 `account`（老 `localStorage['roost.tab']` 不受影响）。
 *
 * **隐藏页签仍可直接到达**：`context / setup` 保留为可直接进入的页，
 * 老 `localStorage['roost.tab']` 存着它们时照常渲染原页，功能与位置都不丢。
 * 2026-11-12：这一排不再直接铺 8 个按钮，改成「一级分组 + 二级页面」两层
 * （见下面的 `NAV_GROUPS`）。`TABS` 仍然是**唯一的页面清单**，两层只决定怎么分组、
 * 不决定有哪些页面——新增一页先加到这里，再决定归哪个组。
 */
const TABS = [
  ['overview', '概览'],
  /**
   * 设置总览（2026-11-26）：33 个功能开关的现状与直达。
   *
   * 为什么独立一页而不是概览里的第 7 节：概览答「我卡在哪一步」（运行状态），
   * 这页答「她都开着什么」（配置状态）。那张汇总卡本身有 6 行只读 + 按钮，
   * 比概览任何一节都长，塞进去会把概览压垮。
   */
  ['summary', '设置总览'],
  /**
   * 个性化（2026-11-19）：菜单顺序 / 显示隐藏 / 强调色 / 动效。
   *
   * 为什么不放「系统」组：系统组已经 11 页，是全站最重的一组；而这几项
   * 是「我每天看的界面怎么摆」，不是运维。放概览组还顺手补上「概览只有
   * 一页」那个唯一的单页组（二级行现在会出现，见 `groupTabs.length > 1`）。
   */
  ['personalize', '个性化'],
  /* 人设：她是谁、心情如何、什么时候开口、记得什么 */
  ['her', '人格'],
  /**
   * 聊天（2026-11-26）：她**怎么说话**——分段 / 撤回 / 引用 / 收尾，以及
   * 消息来不及回时的插话与排队。
   *
   * 为什么单开一页而不是塞进人格页：这些开关原来是权限页 Sec 02 的一坨，
   * 用户要关「引用回复」得先知道它归「权限」；而在语义上它们既不属于
   * 人格（不是她是谁），也不属于记忆（不是她记得什么），更没有别的页
   * 承接——是 33 个开关搬迁里唯一没有归属页的一域，所以新开一页。
   */
  ['talk', '聊天'],
  /**
   * 资料：她的名字 / 简介 / 头像 / 菜单，以及「她能不能自己改」。
   *
   * 归在「人设」而不是「系统 → 自身设置」：用户对这几项的直觉是
   * 「她长什么样、叫什么」，跟人格放在一起才找得到；`bot-self` 那页是
   * 给开发者用的接口操作台，两件事别混。
   */
  ['profile', '资料'],
  ['mood', '心情'],
  ['awake', '主动搭话'],
  /** 自驱引擎拆成独立页（对齐 aurabot：它不是日常操作，不该藏在主动搭话页尾） */
  ['autotelic', '自驱引擎（实验）'],
  ['memory', '记忆'],
  /* 2.3：人物是记忆页那三块（档案/关系/经历）的并列入口，不是搬家 */
  ['people', '人物'],
  /* 能力：她能干什么 */
  ['caps', '权限'],
  ['express', '语音'],
  ['stickers', '图库'],
  ['memes', '用词'],
  ['model', '模型'],
  /* 功能包：依赖是「能力」的前置条件，不是扩展（一个包可能被多个功能用） */
  ['deps', '功能包'],
  /* 扩展：独立成组，和 aurabot 的「模块」对齐 */
  ['ext', '已安装'],
  ['ext-market', '市场'],
  ['ext-api', '接口'],
  /** U56：聊天指令管理（别名 / 禁用触发名 / 冷却 / 权限覆盖），独立页签归「扩展」组 */
  ['commands', '指令管理'],
  /** U55 批 3：插件过滤器（自然语言生成 → 框架校验 → dry-run → 确认启用），归「扩展」组 */
  ['plugin-filters', '插件过滤'],
  /* 群聊：策略在前、动手管人在后 */
  ['groupchat', '群聊策略'],
  ['groupadmin', '群管'],
  /**
   * 频道：4 个二级页 —— 看状态 / 调策略 / 调接口 / 排障。
   *
   * 2026-11-15 收敛：原来「频道与子频道 / 消息与私信 / 内容与互动 / 成员与权限」
   * 是**同一个接口台的四个过滤器**（同一个组件、同一张卡，只有 group 不同），
   * 拆成四个页签等于「导航层级比内容还重」。现在并成一页「频道接口」，
   * 页内用分段切换；四个老 key 仍能深链打开对应段（见 LEGACY_CH_TABS）。
   */
  ['ch-home', '频道总览'],
  ['ch-policy', '频道策略'],
  /* 发帖是**新的一件事**（内容创作与发布），不是接口台的第五个过滤器，所以单开一页 */
  ['ch-post', '发帖'],
  ['ch-api', '频道接口'],
  ['ch-diag', '频道排障'],
  /* 系统：这台机器怎么跑。**书写顺序与 `NAV_GROUPS.system.tabs` 保持一致**——
     以前两处不一致，渲染被列表顺序盖掉（第三轮 A1）。现在渲染和 Alt+K 都
     改走 `NAV_GROUPS`，这里仍对齐是为了不让人被第二份顺序误导。 */
  /** A6：接入提成正式页签；setup 隐藏页、老深链、概览按钮一个不删 */
  ['connect', '接入'],
  /** 机器人身份能改的自身设置（菜单 / 指令面板）；开发者后台那套不在这条链上 */
  ['bot-self', '自身设置'],
  ['chats', '会话'],
  /** 账号迁移：原先是隐藏页 + 弹窗（低频整页）；换机器人是真实高频需求，提成正式页签 */
  ['account', '账号迁移'],
  /** 5.7 模拟测试：假身份发一句，看每层怎么处理（绝不真发） */
  ['sim', '模拟测试'],
  ['logs', '排障'],
  ['update', '更新'],
  ['config', '设置'],
  /* 2.3：备份从记忆页里长出一个正门，记忆页那块原地保留 */
  ['backup', '备份'],
  /** A6：安全防护同上，正式页签 */
  ['security', '安全防护'],
  /**
   * 订阅（065 · S3）：订阅中心的只读看板（来源 / 功能 / 投递目标）。
   * 增删改在聊天里由订阅工具完成，面板只看现状；归入「系统」组。
   */
  ['subscriptions', '订阅'],
  /**
   * 数据（031）：只读翻日记库。tab key 用 `db` 而不是 `data`——
   * 记忆页内部已经有一个叫 `data` 的子页签，同名会让深链和状态互相串。
   */
  ['db', '数据'],
  ['about', '关于'],
]
/**
 * `chats` 原来是隐藏页，2026-11-12 提升成「身份」：它本来就是
 * 「QQ 会话 ↔ DSH 会话」的映射表，不给入口只能从记忆页绕进去。
 */
const HIDDEN_TABS = ['context', 'setup']
/**
 * 频道接口台的四个老页签 key（2026-11-15 合并前各自是一页）。
 *
 * 只用来**接住老深链与老 localStorage**：打开时落到 `ch-api` 并选中对应段。
 * 它们不进导航、不进 Alt+K（`TABS` 里没有，`paletteTabs` 也就带不进来），
 * 否则页签又会变回四个。
 */
const LEGACY_CH_TABS = {
  'ch-channels': 'channels',
  'ch-message': 'messages',
  'ch-content': 'content',
  'ch-member': 'member',
}
const ALL_TABS = TABS.map(([id]) => id).concat(HIDDEN_TABS)
/**
 * 偏好校验专用：扩展页 `ext:<id>` 是运行时注册的，静态清单里没有，
 * 但隐藏/排序要能存住。只放行「形如 ext:xxx」的安全 key——不接受任意
 * 字符串，免得手改 JSON 塞一堆垃圾进 localStorage。真正存在哪些扩展页
 * 由渲染层的 `extPages` 决定：卸载后偏好里的残留 key 不会显示，也没危害。
 */
const isPrefTabId = (id) => typeof id === 'string'
  && (ALL_TABS.includes(id) || /^ext:[A-Za-z0-9_-]+$/.test(id))
/** 深链校验用：老 key 也放行，否则老书签会被当成无效值、静默退回概览 */
const KNOWN_TABS = ALL_TABS.concat(Object.keys(LEGACY_CH_TABS))

/* ---------------- 个性化：菜单显隐 / 顺序 / 外观 ---------------- */

/**
 * 不可隐藏的页（**恢复入口 + 唯一入口**）。
 *
 * 这份名单的每一条都有代价可算：
 *   · `overview` / `config` / `caps` —— 关了功能之后要能把开关找回来；
 *   · `ext-market` / `ext-api` —— 装扩展与控制面各只有这一个入口；
 *   · `express` —— 含「听语音（ASR）」全仓唯一入口，与 `tts.enabled` 无关
 *     （关语音藏整页会连带把 ASR 设置弄丢）；
 *   · `personalize` —— 它自己。藏了就再也进不来，连「全部显示」都点不到。
 */
const PROTECTED_TABS = Object.freeze([
  'overview', 'config', 'caps', 'ext-market', 'ext-api', 'express', 'personalize',
])

/**
 * 强调色预设：深/浅各一个值。
 *
 * 只给预设、不给任意 hex：这几个值都按 WCAG AA 算过（深色底 5.30–7.32，
 * 浅色底 5.01–6.04），用户自选很容易选出一个把下划线糊进背景的颜色。
 * 串里的 `id` 会存进偏好，改 id 等于让老用户的设置失效——只能加不能改。
 */
const ACCENT_PRESETS = Object.freeze([
  { id: 'host', label: '跟随宿主', dark: '', light: '' },
  { id: 'blue', label: '蓝', dark: '#4c8dff', light: '#2563eb' },
  { id: 'teal', label: '青', dark: '#2bb8b8', light: '#0e7c7c' },
  { id: 'green', label: '绿', dark: '#3fb950', light: '#1a7f37' },
  { id: 'purple', label: '紫', dark: '#a371f7', light: '#7c3aed' },
  { id: 'orange', label: '橙', dark: '#d29922', light: '#b45309' },
  { id: 'magenta', label: '洋红', dark: '#e85a8a', light: '#be185d' },
])
const accentOf = (id) => ACCENT_PRESETS.find((a) => a.id === id) || ACCENT_PRESETS[0]
/**
 * 扩展页主题快照（D1/D2）：`accent='host'`（或预设色为空）时解析宿主实际强调色，
 * 并附带一批宿主 `--dsw-alias-*` 令牌——沙箱 iframe 是 opaque origin，读不到
 * 父文档 CSS 变量，只能由宿主读好后随 `roost:theme` 递过去。
 *
 * 读 CSS 一律带 `document` / `getComputedStyle` 守卫 + try/catch：Node 渲染夹具
 * 没有真实 DOM，取不到时回退默认色（`#2563eb`，与宿主 `--accent` 兜底同源）或跳过。
 */
const EXT_THEME_FALLBACK_ACCENT = '#2563eb'
const EXT_THEME_TOKENS = Object.freeze([
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-label-tertiary',
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-l1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-border-secondary',
  '--dsw-alias-state-danger',
  '--dsw-alias-state-success',
  '--dsw-alias-button-primary-fill',
  '--dsw-alias-fill-secondary',
  '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-brand-primary',
  '--dsw-alias-label-primary-foreground',
  '--dsw-alias-markdown-code-block',
])
function hostThemeVar(name) {
  try {
    if (typeof document === 'undefined' || !document) return ''
    const root = document.documentElement
    if (!root || typeof getComputedStyle !== 'function') return ''
    const v = getComputedStyle(root).getPropertyValue(name)
    return String(v == null ? '' : v).trim()
  } catch { return '' }
}
function extThemeVarsOf(accent, cardFill) {
  const preset = accent && typeof accent === 'object' ? accent : {}
  const resolved = String(preset.dark || '').trim()
    || hostThemeVar('--dsw-alias-brand-primary')
    || EXT_THEME_FALLBACK_ACCENT
  /** 宿主没有单独的浅色变体 token：跟随宿主时浅色强调色与主色同值（合法 CSS） */
  const resolvedLight = String(preset.light || '').trim() || resolved
  const vars = {
    '--accent': resolved,
    '--accent-light': resolvedLight,
    '--card-fill': String(cardFill == null ? '' : cardFill).replace(/var\(--accent\)/g, resolved),
  }
  for (const name of EXT_THEME_TOKENS) {
    const v = hostThemeVar(name)
    if (v) vars[name] = v
  }
  return vars
}
/** 页签中文名（查不到就退回 key，`TABS` 是唯一来源） */
const tabLabel = (id) => (TABS.find(([x]) => x === id) || [])[1] || String(id)

/** 个性化偏好的键。**只存这台浏览器**：纯显示层，不进 config（进 config 要同步
 *  `DEFAULTS` + `JSON_SECTIONS`，还会让 JSON 编辑器多一段给人手改坏）。 */
const UI_PREF_KEY = 'roost.ui.v1'

/**
 * U65 B2 页签重命名：只改导航显示名，不改 TABS.id / 路由 / 权限。
 * 独立键 `roost.ui.labels.v1`，不动 `roost.ui.v1` 的 6 字段形状。
 */
const UI_LABELS_KEY = 'roost.ui.labels.v1'
const TAB_LABEL_MAX = 12
const TAB_LABEL_MAX_ENTRIES = 64
const TAB_LABEL_MAX_BYTES = 2048
const TAB_LABEL_RESERVED = ['（已隐藏）', '（已固定）', '（固定）']
const TAB_LABEL_BAD_CHAR = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/

const hasOwn = (obj, key) => Boolean(obj) && typeof obj === 'object'
  && Object.prototype.hasOwnProperty.call(obj, key)

/** 可改名范围：TABS 静态页 + 运行时 ext:<id>；context/setup 历史隐藏页不提供。 */
const isRenameableTabId = (id) => typeof id === 'string'
  && (TABS.some(([x]) => x === id) || /^ext:[A-Za-z0-9_-]+$/.test(id))

const defaultStaticTabLabel = (id) => {
  const hit = TABS.find(([x]) => x === id)
  if (hit) return hit[1]
  if (id === 'context') return '上下文'
  if (id === 'setup') return '接入'
  return ''
}

/** 校验显示名：≤12 Unicode 码点；trim；空/换行拒绝；控制符/bidi 拒绝；保留后缀拒绝。 */
function sanitizeTabLabel(raw) {
  if (typeof raw !== 'string') return { ok: false, value: '', reason: 'empty' }
  if (TAB_LABEL_BAD_CHAR.test(raw)) return { ok: false, value: '', reason: 'bad-char' }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, value: '', reason: 'empty' }
  const collapsed = trimmed.replace(/\s+/g, ' ')
  if (TAB_LABEL_RESERVED.some((word) => collapsed.includes(word))) {
    return { ok: false, value: '', reason: 'reserved' }
  }
  if ([...collapsed].length > TAB_LABEL_MAX) return { ok: false, value: '', reason: 'too-long' }
  return { ok: true, value: collapsed, reason: '' }
}

const jsonByteLength = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  try { return new TextEncoder().encode(text).length } catch { return text.length * 3 }
}

function normalizeTabLabels(rawMap) {
  const out = {}
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out
  let count = 0
  for (const key of Object.keys(rawMap)) {
    if (count >= TAB_LABEL_MAX_ENTRIES) break
    if (!isRenameableTabId(key)) continue
    const res = sanitizeTabLabel(rawMap[key])
    if (!res.ok) continue
    const def = defaultStaticTabLabel(key)
    if (def && res.value === def) continue
    const probe = { ...out, [key]: res.value }
    if (jsonByteLength(JSON.stringify({ v: 1, labels: probe })) > TAB_LABEL_MAX_BYTES) continue
    out[key] = res.value
    count += 1
  }
  return out
}

/**
 * U65 B3 页签固定（固定到组顶）：独立键、集合语义，不写 `roost.ui.v1`
 * （后者的 6 字段整对象被 `appearance-preview.test.js` 锁死；旧版本回退时
 * 也不会被旧代码的 `writeUiPref` 抹掉）。
 *
 * 只允许静态 `TABS` 页与运行时扩展页 `ext:<id>`；`context`/`setup` 历史隐藏页
 * 不参与固定（它们不在分组导航里）。固定块内顺序仍由既有 `orderTabs`
 * （`uiPref.order` + 组声明序）决定，pinned 只决定「谁进固定块」，不做第二套
 * 顺序源。坏 JSON / 错版本 / 非数组一律回落空；落盘前校验 ≤64 条且序列化
 * ≤2048 字节（UTF-8）。
 */
const PINS_KEY = 'roost.ui.pins.v1'
const PINS_MAX = 64
const PINS_MAX_BYTES = 2048
const PINNABLE_EXT_RE = /^ext:[A-Za-z0-9_-]+$/
const isPinnableTabId = (id) => typeof id === 'string'
  && (TABS.some(([x]) => x === id) || PINNABLE_EXT_RE.test(id))

function utf8ByteLength(s) {
  let n = 0
  for (const ch of String(s ?? '')) {
    const cp = ch.codePointAt(0)
    n += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
  }
  return n
}

function normalizePinnedIds(list) {
  const out = []
  const seen = new Set()
  if (!Array.isArray(list)) return out
  for (const id of list) {
    if (out.length >= PINS_MAX) break
    if (typeof id !== 'string' || !isPinnableTabId(id) || seen.has(id)) continue
    const next = out.concat([id])
    if (utf8ByteLength(JSON.stringify({ v: 1, pinned: next })) > PINS_MAX_BYTES) break
    seen.add(id)
    out.push(id)
  }
  return out
}

function readTabLabels() {
  let raw = null
  try { raw = JSON.parse(localStorage.getItem(UI_LABELS_KEY) || 'null') } catch { return {} }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.v !== 1) return {}
  if (!raw.labels || typeof raw.labels !== 'object' || Array.isArray(raw.labels)) return {}
  return normalizeTabLabels(raw.labels)
}

function writeTabLabels(labels) {
  const normalized = normalizeTabLabels(labels)
  try {
    if (!Object.keys(normalized).length) {
      if (typeof localStorage.removeItem === 'function') localStorage.removeItem(UI_LABELS_KEY)
      else localStorage.setItem(UI_LABELS_KEY, JSON.stringify({ v: 1, labels: {} }))
      return true
    }
    const text = JSON.stringify({ v: 1, labels: normalized })
    if (jsonByteLength(text) > TAB_LABEL_MAX_BYTES) return false
    localStorage.setItem(UI_LABELS_KEY, text)
    return true
  } catch { return false }
}

function setTabLabel(labels, id, value, defaultLabel) {
  const key = String(id == null ? '' : id)
  const base = labels && typeof labels === 'object' && !Array.isArray(labels) ? labels : {}
  if (!isRenameableTabId(key)) return base
  const cur = hasOwn(base, key) ? base[key] : undefined
  const def = defaultLabel === undefined ? defaultStaticTabLabel(key) : String(defaultLabel)
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
    if (cur === undefined) return base
    const next = { ...base }
    delete next[key]
    return next
  }
  if (typeof value !== 'string') return base
  const res = sanitizeTabLabel(value)
  if (!res.ok) return base
  if (def && res.value === def) {
    if (cur === undefined) return base
    const next = { ...base }
    delete next[key]
    return next
  }
  if (cur === res.value) return base
  return { ...base, [key]: res.value }
}

function tabDisplayName(id, defaultLabel, labels) {
  const key = String(id == null ? '' : id)
  const fallback = String(defaultLabel == null ? key : defaultLabel)
  if (!isRenameableTabId(key)) return fallback
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) return fallback
  if (!hasOwn(labels, key)) return fallback
  const res = sanitizeTabLabel(labels[key])
  return res.ok ? res.value : fallback
}

function hasCustomTabLabel(id, defaultLabel, labels) {
  const key = String(id == null ? '' : id)
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) return false
  if (!hasOwn(labels, key)) return false
  const res = sanitizeTabLabel(labels[key])
  return res.ok && res.value !== String(defaultLabel == null ? '' : defaultLabel)
}

/** 读固定清单：坏入口/坏版本/超长原文 fail-safe 回空；结果保证 ≤64 且 ≤2048 字节 */
function readTabPins() {
  const empty = { pinned: [] }
  let text = null
  try { text = localStorage.getItem(PINS_KEY) } catch { return empty }
  if (!text || utf8ByteLength(text) > PINS_MAX_BYTES) return empty
  let raw = null
  try { raw = JSON.parse(text) } catch { return empty }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.v !== 1) return empty
  return { pinned: normalizePinnedIds(raw.pinned) }
}

/** 写固定清单（仅显式用户动作调用）：失败返回 false，不抛；写盘内容始终过上限 */
function writeTabPins(pins) {
  const raw = Array.isArray(pins) ? pins : (pins && Array.isArray(pins.pinned) ? pins.pinned : [])
  const text = JSON.stringify({ v: 1, pinned: normalizePinnedIds(raw) })
  if (utf8ByteLength(text) > PINS_MAX_BYTES) return false
  try { localStorage.setItem(PINS_KEY, text); return true } catch { return false }
}

/** 切换固定（纯函数，返回新数组）：集合语义去重保留首次；非法 id / 满额不动 */
function togglePin(pins, id) {
  const raw = Array.isArray(pins) ? pins : (pins && Array.isArray(pins.pinned) ? pins.pinned : [])
  const cur = normalizePinnedIds(raw)
  if (typeof id !== 'string' || !isPinnableTabId(id)) return cur
  if (cur.includes(id)) return cur.filter((x) => x !== id)
  return normalizePinnedIds(cur.concat([id]))
}

/** 稳定分区（纯函数，不改入参）：固定成员在前、其余在后，各自保持 ids 原相对顺序 */
function applyPinnedOrder(ids, pinnedSet) {
  const list = Array.isArray(ids) ? ids.slice() : []
  const set = pinnedSet instanceof Set
    ? pinnedSet
    : new Set(Array.isArray(pinnedSet) ? pinnedSet : [])
  if (!set.size) return list
  const head = []
  const tail = []
  for (const id of list) (set.has(id) ? head : tail).push(id)
  return head.concat(tail)
}

/**
 * 读偏好：**逐字段校验，坏字段丢字段**。
 *
 * 不整份拒绝的理由：用户手改 JSON 时最容易错一个逗号或一个引号，
 * 整份拒掉等于「我改个颜色，顺序和隐藏全没了」。
 */
/**
 * 卡片背景偏好：颜色与透明度分开存。
 *
 * 颜色只收 `#rgb` / `#rrggbb`——这段值会拼进 CSS，收别的字符串等于给偏好
 * JSON 开了个 CSS 注入口。透明度限制在 0–100 的整数，默认 50（与改动前的
 * 卡片底一致）：0 = 完全不透明，100 = 全透明——越高越透明，符合直觉。
 * 空颜色 = 跟随主题底色 + 强调色淡混。
 */
function readCardBg(v) {
  const raw = String(v?.color ?? '').trim()
  const color = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(raw) ? raw : ''
  const n = Number(v?.alpha)
  const alpha = Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 50
  return { color, alpha }
}

/**
 * U65-2 外观预览：根节点自管的 3 个变量与 2 个类（`applyPreviewToRoot` 只碰这些）。
 * `appearanceVarsOf` 的输出与改造前 RoostPage 的 rootStyle/rootClass 逐字节一致。
 */
const APPEARANCE_VAR_KEYS = Object.freeze(['--roost-accent', '--roost-accent-light', '--roost-card-fill'])
const APPEARANCE_CLASS_KEYS = Object.freeze(['no-anim', 'card-transparent'])

/**
 * 卡片底色公式（唯一一份）：透明度越高越透明，CSS 拼的是不透明度。
 * 跟随主题时强调色以默认 50% 不透明度时的 4% 为基准按比例缩放；
 * 全透明直接给 transparent，避免浮点残留。颜色已由 readCardBg 限定为 hex。
 */
function cardFillOf(cardBg) {
  const cardPref = readCardBg(cardBg)
  const opacity = 100 - cardPref.alpha
  const fill = cardPref.alpha === 100
    ? 'transparent'
    : cardPref.color
      ? `color-mix(in srgb, ${cardPref.color} ${opacity}%, transparent)`
      : `color-mix(in srgb,var(--accent) ${Math.round(8 * opacity) / 100}%,color-mix(in srgb,var(--dsw-alias-bg-l1, color-mix(in srgb,currentColor 5%,transparent)) ${opacity}%,transparent))`
  return { cardPref, fill }
}

/** 预览卡/根节点共用的外观变量与类增量；不传 enabled 项，默认全空 */
function appearanceVarsOf(pref, opts: any = null) {
  const p = pref && typeof pref === 'object' ? pref : {}
  const accent = accentOf(p.accent)
  const { cardPref, fill: cardFill } = cardFillOf(p.cardBg)
  const style: any = {}
  if (accent.dark) {
    style['--roost-accent'] = accent.dark
    style['--roost-accent-light'] = accent.light
  }
  /** 默认值（跟随主题 + 50%）不注入，让顶部 CSS 的 --card-fill 独自兜底 */
  if (cardPref.color || cardPref.alpha !== 50) style['--roost-card-fill'] = cardFill
  const classes: string[] = []
  if (p.anim === false) classes.push('no-anim')
  if (cardPref.alpha === 100) classes.push('card-transparent')
  const base = opts && opts.baseStyle && typeof opts.baseStyle === 'object' ? opts.baseStyle : null
  return { style: base ? { ...base, ...style } : style, classes }
}

/**
 * 直接向根节点增删自己管理的 3 个变量与 2 个类：
 * 不动宿主令牌/其他内联样式；无 DOM / rootEl 为空时静默跳过不抛。
 */
function applyPreviewToRoot(rootEl, vars, classes) {
  if (!rootEl) return
  try {
    const style = rootEl.style
    if (style) {
      const set = (k, v) => {
        if (typeof style.setProperty === 'function') style.setProperty(k, v)
        else style[k] = v
      }
      const del = (k) => {
        if (typeof style.removeProperty === 'function') style.removeProperty(k)
        else if (typeof style.setProperty === 'function') style.setProperty(k, '')
        else { try { delete style[k] } catch { style[k] = '' } }
      }
      const next = vars && typeof vars === 'object' ? vars : {}
      for (const k of APPEARANCE_VAR_KEYS) {
        if (Object.prototype.hasOwnProperty.call(next, k) && next[k] != null && next[k] !== '') set(k, String(next[k]))
        else del(k)
      }
    }
    const want = new Set(
      (Array.isArray(classes) ? classes : []).filter((c) => APPEARANCE_CLASS_KEYS.includes(c)),
    )
    const cl = rootEl.classList
    if (cl && typeof cl.add === 'function' && typeof cl.remove === 'function') {
      const add = APPEARANCE_CLASS_KEYS.filter((c) => want.has(c))
      const remove = APPEARANCE_CLASS_KEYS.filter((c) => !want.has(c))
      if (add.length) cl.add(...add)
      if (remove.length) cl.remove(...remove)
    } else if (typeof rootEl.className === 'string' || rootEl.className == null) {
      const cur = String(rootEl.className || '').split(/\s+/).filter(Boolean)
      const out = cur.filter((c) => !APPEARANCE_CLASS_KEYS.includes(c))
      for (const c of APPEARANCE_CLASS_KEYS) if (want.has(c)) out.push(c)
      rootEl.className = out.join(' ')
    }
  } catch { /* 无 DOM / 假 React 测试环境静默跳过 */ }
}

/** 卡片背景局部合并：与 readCardBg 同口径（hex 白名单、alpha 取整夹 0–100） */
function mergeCardBg(base, patch) {
  const cur = readCardBg(base)
  const p = patch && typeof patch === 'object' ? patch : {}
  const has = (k) => Object.prototype.hasOwnProperty.call(p, k)
  return readCardBg({
    color: has('color') ? p.color : cur.color,
    alpha: has('alpha') ? p.alpha : cur.alpha,
  })
}

/** 扩展自带页面是否跟随面板主题：默认关，存量页面样式一个不动 */
const readExtTheme = (v) => v === true

function readUiPref() {
  const empty = { hidden: [], order: {}, accent: 'host', anim: true, cardBg: { color: '', alpha: 50 }, extTheme: false }
  let raw = null
  try { raw = JSON.parse(localStorage.getItem(UI_PREF_KEY) || 'null') } catch { return empty }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty
  const hidden = Array.isArray(raw.hidden)
    ? raw.hidden.filter((id) => isPrefTabId(id) && !PROTECTED_TABS.includes(id))
    : []
  const order = {}
  if (raw.order && typeof raw.order === 'object' && !Array.isArray(raw.order)) {
    for (const [g, list] of Object.entries(raw.order)) {
      if (Array.isArray(list)) order[g] = list.filter(isPrefTabId)
    }
  }
  const accents = ['host', 'blue', 'teal', 'green', 'purple', 'orange', 'magenta']
  return {
    hidden,
    order,
    accent: accents.includes(raw.accent) ? raw.accent : 'host',
    anim: raw.anim !== false,
    cardBg: readCardBg(raw.cardBg),
    extTheme: readExtTheme(raw.extTheme),
  }
}

function writeUiPref(p) {
  try { localStorage.setItem(UI_PREF_KEY, JSON.stringify(p)) } catch { /* 存不了就只活这一页 */ }
}

/** 恢复默认用的全新 6 字段对象（与 readUiPref 的 empty 同形状，不改持久化口径） */
const defaultUiPrefs = () => ({
  hidden: [], order: {}, accent: 'host', anim: true, cardBg: { color: '', alpha: 50 }, extTheme: false,
})

/**
 * 要隐藏哪些页。**返回"要藏的"集合**，名字按语义取（旧方案曾叫
 * `visibleTabIds` 却返回隐藏集，容易写反，这里改掉）。
 *
 * 两个来源，都 fail-open：
 *   · 自动型 —— 功能关了（§11 白名单：只藏 `stickers`）；
 *   · 用户型 —— 个性化页里手动关掉的（保护名单除外）。
 * `featOn === null`（还没读到 / 接口失败）一律不藏。
 *
 * 已安装页（`ext`）不再自动藏（主人 2026-11-24 反馈）：以前一个扩展都没装
 * 时它直接消失，用户想找「怎么装 / 装到哪了」反而找不到入口。空列表时页面
 * 自己有空态说明，留着它才看得见「一个都没装」并顺着去市场。仍可在个性化
 * 页里手动隐藏。
 */
function hiddenTabIds(featOn, installedRows, installedReady, prefs) {
  const out = new Set()
  if (featOn && featOn.stickers === false) out.add('stickers')
  /** 保留 installedRows / installedReady 两个参数只为兼容调用签名与测试夹具 */
  for (const id of (prefs && prefs.hidden) || []) {
    if (!PROTECTED_TABS.includes(id)) out.add(id)
  }
  return out
}

/** 组内顺序：用户排过的在前（按排的次序），没排过的按声明顺序接后 */
function orderTabs(g, ids, prefs) {
  const order = (prefs && prefs.order && prefs.order[g.id]) || []
  const pos = (id) => {
    const i = order.indexOf(id)
    return i < 0 ? Number.MAX_SAFE_INTEGER : i
  }
  return ids.slice().sort((a, b) => {
    const pa = pos(a), pb = pos(b)
    if (pa !== pb) return pa - pb
    return g.tabs.indexOf(a) - g.tabs.indexOf(b)
  })
}

/**
 * 组内上移 / 下移一位：以「当前可见顺序」为基准重写这一组的 order，隐藏页接在后面。
 *
 * 个性化页的 ↑↓ 与导航右键菜单共用这一份（单一实现，防两处规则漂移）：
 * 到边界（首位上移 / 末位下移 / 不在本组）**不动并返回原引用**，
 * 便于调用方与测试直接判 `=== prefs`。
 *
 * U65 B3：第 6 参 `pinnedSet` 可选——不传/null 时逐字等价旧实现；
 * 传入时显示序 = `applyPinnedOrder(可见序)`，固定块与非固定块各自为连续段，
 * 只能与同段相邻项交换（未固定不能越过固定块，固定不能换进非固定区），
 * 到段边界同样返回原引用。写回的 order 结构仍是「可见新序 + 其余接后」。
 */
function moveTabInGroup(prefs, group, groupIds, id, dir, pinnedSet = null) {
  if (!prefs || !group || !Array.isArray(groupIds)) return prefs
  const step = dir < 0 ? -1 : dir > 0 ? 1 : 0
  if (!step) return prefs
  const h = new Set(prefs.hidden || [])
  const vis = orderTabs(group, groupIds.filter((x) => !h.has(x)), prefs)
  const pins = pinnedSet instanceof Set
    ? pinnedSet
    : (Array.isArray(pinnedSet) ? new Set(pinnedSet) : null)
  const shown = pins ? applyPinnedOrder(vis, pins) : vis
  const i = shown.indexOf(id)
  const j = i + step
  if (i < 0 || j < 0 || j >= shown.length) return prefs
  if (pins && pins.has(id) !== pins.has(shown[j])) return prefs
  const next = shown.slice()
  next.splice(i, 1)
  next.splice(j, 0, id)
  const rest = groupIds.filter((x) => !next.includes(x))
  return { ...prefs, order: { ...(prefs.order || {}), [group.id]: next.concat(rest) } }
}

/**
 * 导航右键菜单的项模型（纯函数，组件只按 id 分派动作）。
 *
 * - 可见当前页：refresh / up / down / copylink / opentab / rename / pin|unpin / hide / personalize；
 * - 可见非当前页：不含 refresh（「仅当前页」）；
 * - 隐藏页当前标记：unhide（若在 hidden）+ copylink / opentab + personalize（不提供刷新/固定/改名）；
 * - 保护页（PROTECTED_TABS）：hide 保留但 disabled，reason 说明「恢复入口，不能隐藏」；
 * - 单页组不出现 up/down，也未固定时不出现 pin；已固定恒可 unpin；
 * - `pinned`（数组或 Set，可选）参与 up/down 的禁用边界——固定块与非固定块
 *   各自连续，跨块方向 disabled 并写明原因；
 * - context/setup 等不在分组里的历史页：copylink / opentab + 去个性化管理（不给改名/固定）。
 *
 * copylink / opentab 由 `buildPanelLink(tabId, loc)` 决定可用性：不可链接
 * （扩展页、未知/空 tab、缺 loc、opaque origin）仍显示但 disabled 带 reason；
 * rename 仅对可改名页（静态 TABS 与 ext:<id>，不含 context/setup）出现。
 * 一级分组菜单见 `groupMenuItemsOf`。
 */
function navMenuItemsOf({ tabId, groupId, prefs, groupTabs, activeTab, loc, pinned = null }: any = {}) {
  const id = String(tabId || '')
  const linkItemsOf = () => {
    const built = buildPanelLink(id, loc)
    const code = built.ok ? '' : built.reason
    const reason = built.ok ? '' : linkReasonText(code)
    return [
      {
        id: 'copylink', label: '复制链接', disabled: !built.ok, reason, code,
        hint: '只复制页面链接，不带当前子页签/筛选',
      },
      {
        id: 'opentab', label: '在新标签页打开', disabled: !built.ok, reason, code,
        hint: '尽力而为：DSH 侧栏槽位可能不承载新窗口；失败可改用「复制链接」',
      },
    ]
  }
  const hiddenList = Array.isArray(prefs?.hidden) ? prefs.hidden : []
  const isHidden = hiddenList.includes(id)
  if (isHidden) {
    return [
      { id: 'unhide', label: '恢复显示', disabled: false, reason: '' },
      ...linkItemsOf(),
      { id: 'personalize', label: '去个性化管理', disabled: false, reason: '' },
    ]
  }
  const vis = (Array.isArray(groupTabs) ? groupTabs : [])
    .map((x) => (Array.isArray(x) ? x[0] : (x && typeof x === 'object' ? x.id : x)))
    .filter((x) => typeof x === 'string')
  const pinSet = pinned instanceof Set
    ? pinned
    : new Set(Array.isArray(pinned) ? pinned : [])
  const isPinned = pinSet.has(id)
  const shown = applyPinnedOrder(vis, pinSet)
  const idx = shown.indexOf(id)
  if (idx < 0) {
    return [
      ...linkItemsOf(),
      { id: 'personalize', label: '去个性化管理', disabled: false, reason: '' },
    ]
  }
  const items = []
  if (activeTab === id) items.push({ id: 'refresh', label: '刷新此页', disabled: false, reason: '' })
  if (vis.length > 1) {
    const prevPinned = idx > 0 && pinSet.has(shown[idx - 1])
    const nextPinned = idx < shown.length - 1 && pinSet.has(shown[idx + 1])
    const upBlocked = idx <= 0 || (!isPinned && prevPinned)
    const upReason = idx <= 0
      ? (isPinned ? '固定区内已在最前' : '已在组内可见首位')
      : (!isPinned && prevPinned ? '上面是固定页签' : '')
    const downBlocked = idx >= shown.length - 1 || (isPinned && !nextPinned)
    const downReason = idx >= shown.length - 1
      ? (isPinned ? '固定区内已在最后' : '已在组内可见末位')
      : (isPinned && !nextPinned ? '下面是未固定页签' : '')
    items.push({ id: 'up', label: '上移', disabled: upBlocked, reason: upReason })
    items.push({ id: 'down', label: '下移', disabled: downBlocked, reason: downReason })
  }
  items.push(...linkItemsOf())
  if (isRenameableTabId(id)) {
    items.push({ id: 'rename', label: '重命名…', disabled: false, reason: '' })
  }
  if (isPinned) {
    items.push({ id: 'unpin', label: '取消固定', disabled: false, reason: '' })
  } else if (vis.length > 1) {
    items.push({ id: 'pin', label: '固定到组顶', disabled: false, reason: '' })
  }
  const prot = PROTECTED_TABS.includes(id)
  items.push({
    id: 'hide', label: '隐藏此页', disabled: prot,
    reason: prot ? '恢复入口，不能隐藏' : '',
  })
  items.push({ id: 'personalize', label: '去个性化管理', disabled: false, reason: '' })
  return items
}

/**
 * 一级分组右键菜单项模型（U65 B3，纯函数）：全部复用既有 `uiPref.order` /
 * `uiPref.hidden` 字段，零新持久化键。
 *
 * - `manage`「去个性化管理本组」：总可用；
 * - `resetOrder`「重置本组顺序」：仅当 `order[groupId]` 非空时可用，动作只删该组键；
 * - `hideGroup`「隐藏本组页签」：`hideable` = 组内当前可见非保护页；
 *   为空则禁用；若全部可见页都可隐藏（隐藏后本组将从导航消失）`willVanish=true`
 *   ——组件先走 `ConfirmModal` 确认。保护页（PROTECTED_TABS）永不纳入。
 * - `pinned` 仅为签名对齐保留：整组隐藏保留固定成员关系（隐藏优先），
 *   不改变本菜单可用性。
 */
function groupMenuItemsOf({ group, prefs, groupTabs, pinned = null }: any = {}) {
  void pinned
  const g = group && typeof group === 'object' ? group : {}
  const tabs = (Array.isArray(groupTabs) ? groupTabs : [])
    .map((x) => (Array.isArray(x) ? x[0] : (x && typeof x === 'object' ? x.id : x)))
    .filter((x) => typeof x === 'string')
  const order = prefs && prefs.order && Array.isArray(prefs.order[g.id]) ? prefs.order[g.id] : []
  const hideable = tabs.filter((id) => !PROTECTED_TABS.includes(id))
  const count = hideable.length
  return [
    { id: 'manage', label: '去个性化管理本组', disabled: false, reason: '' },
    {
      id: 'resetOrder', label: '重置本组顺序', disabled: order.length === 0,
      reason: order.length === 0 ? '本组尚未自定义顺序' : '',
    },
    {
      id: 'hideGroup', label: '隐藏本组页签', disabled: count === 0,
      reason: count === 0 ? '本组没有可隐藏的页签' : '',
      count, willVanish: count > 0 && count === tabs.length,
    },
  ]
}

/**
 * 右键菜单视口定位（纯函数）：point（鼠标 clientX/clientY）或 rect（键盘触发的
 * getBoundingClientRect）→ `{ left, top }`。靠右先翻到锚点左侧/右对齐，靠下翻到
 * 锚点上方，最后统一夹进视口内边距 8px；窄容器里也不会溢出到屏幕外。
 */
function menuPos(anchor, menuH, menuW, viewport) {
  const M = 8
  const vw = Math.max(0, Number(viewport?.width) || 0)
  const vh = Math.max(0, Number(viewport?.height) || 0)
  const mw = Math.max(0, Number(menuW) || 0)
  const mh = Math.max(0, Number(menuH) || 0)
  const a = anchor && typeof anchor === 'object' ? anchor : {}
  const isRect = typeof a.left === 'number' || typeof a.bottom === 'number'
    || typeof a.right === 'number' || typeof a.top === 'number'
  let x = isRect ? (Number(a.left) || 0) : (Number(a.x) || 0)
  let y = isRect ? ((Number(a.bottom) || 0) + 2) : (Number(a.y) || 0)
  if (vw > 0) {
    if (x + mw > vw - M) {
      x = isRect ? ((Number(a.right) || 0) - mw) : (x - mw)
    }
    x = Math.max(M, Math.min(x, Math.max(M, vw - mw - M)))
  }
  if (vh > 0) {
    if (y + mh > vh - M) {
      y = isRect ? ((Number(a.top) || 0) - 2 - mh) : (y - mh)
    }
    y = Math.max(M, Math.min(y, Math.max(M, vh - mh - M)))
  }
  return { left: Math.round(x), top: Math.round(y) }
}

/**
 * U65 B1：页签链接动作（复制链接 / 在新标签页打开）——纯函数，导出给单测。
 *
 * 设计约束（208 §1.2/§1.3）：
 *   · 只生成页面级深链：`origin + pathname + ?tab=<canonical>`，**丢掉原地址
 *     的全部 search 与 hash**（原始 URL 可能带 token/session/code/rkey/openid 等）；
 *   · 可链接白名单：KNOWN_TABS（含 context 等正式/隐藏页）但 setup 归一到 connect，
 *     老频道 key（LEGACY_CH_TABS）归一到 ch-api；扩展页 `ext:<id>` 拒绝；
 *   · 复制优先 navigator.clipboard，失败降级离屏 textarea + execCommand('copy')，
 *     再失败给明确 toast，不抛；
 *   · 新标签页打开只走 `win.open(url, '_blank', 'noopener,noreferrer')`，不改地址栏、
 *     不写 roost.tab、不改当前 tab；失败由调用方降级复制。
 */
const LINK_REASON_TEXT: any = {
  'ext-not-linkable': '扩展页没有可独立打开的页面链接（ext-not-linkable）',
  'unknown-tab': '未知页签，无法生成页面链接（unknown-tab）',
  'empty-tab': '缺少页签标识（empty-tab）',
  'no-location': '当前环境读不到页面地址（no-location）',
  'opaque-origin': '当前页面不是 http(s) 地址，无法生成可复制链接（opaque-origin）',
}
function linkReasonText(reason: any) {
  return LINK_REASON_TEXT[reason] || `无法生成页面链接（${reason || 'unknown'}）`
}
/**
 * 归一化可链接页签：`{ ok:true, tab }` 或 `{ ok:false, reason }`。
 * `setup` 是整页/弹窗入口，链接指向同一份内容的 `connect`；老频道四 key → `ch-api`。
 */
function normalizeLinkTab(tabId: any): any {
  if (typeof tabId !== 'string' || !tabId.trim()) return { ok: false, reason: 'empty-tab' }
  const raw = tabId.trim()
  if (raw.startsWith('ext:')) return { ok: false, reason: 'ext-not-linkable' }
  if (raw === 'setup') return { ok: true, tab: 'connect' }
  const canonical = Object.prototype.hasOwnProperty.call(LEGACY_CH_TABS, raw)
    ? 'ch-api'
    : raw
  if (KNOWN_TABS.includes(canonical)) return { ok: true, tab: canonical }
  return { ok: false, reason: 'unknown-tab' }
}
/**
 * 构造页面级深链：严格 `${origin}${pathname || '/'}?tab=${encodeURIComponent(tab)}`。
 * 原地址的查询串与 hash 一个字节都不进结果；opaque origin（`'null'`）拒绝。
 */
function buildPanelLink(tabId: any, loc: any): any {
  const norm = normalizeLinkTab(tabId)
  if (!norm.ok) return norm
  if (!loc || typeof loc !== 'object') return { ok: false, reason: 'no-location' }
  const rawOrigin = typeof loc.origin === 'string' ? loc.origin.trim() : ''
  if (!rawOrigin) return { ok: false, reason: 'no-location' }
  if (rawOrigin === 'null') return { ok: false, reason: 'opaque-origin' }
  if (!/^https?:\/\/[^/?#\s]+$/i.test(rawOrigin)) return { ok: false, reason: 'opaque-origin' }
  const rawPath = typeof loc.pathname === 'string' && loc.pathname ? loc.pathname : '/'
  /** pathname 正常不带 ?/#；即便测试/异常值带了，也绝不借道注入查询或 hash */
  const pathOnly = rawPath.split(/[?#]/)[0] || '/'
  const pathname = pathOnly.startsWith('/') ? pathOnly : '/' + pathOnly
  return { ok: true, url: `${rawOrigin}${pathname}?tab=${encodeURIComponent(norm.tab)}` }
}
/**
 * 把页面深链写入剪贴板：clipboard API → 离屏 textarea + execCommand('copy') 降级。
 * env 可注入 `{ navigator, document, toast }`（Node 单测）；不读剪贴板，不抛异常。
 */
async function copyPanelLink(url: any, env: any = {}): Promise<any> {
  const toast = env && typeof env.toast === 'function' ? env.toast : null
  const hasOwn = (k: string) => env && Object.prototype.hasOwnProperty.call(env, k)
  const nav = hasOwn('navigator') ? env.navigator : (typeof navigator !== 'undefined' ? navigator : null)
  const doc = hasOwn('document') ? env.document : (typeof document !== 'undefined' ? document : null)
  const text = String(url == null ? '' : url)
  let ok = false
  let method = 'none'
  try {
    const clip = nav && nav.clipboard
    if (clip && typeof clip.writeText === 'function') {
      await clip.writeText(text)
      ok = true
      method = 'clipboard'
    }
  } catch { /* 降级到旧式 textarea 复制 */ }
  if (!ok && doc && typeof doc.createElement === 'function') {
    let ta = null
    try {
      ta = doc.createElement('textarea')
      if (ta) {
        ta.value = text
        if (typeof ta.setAttribute === 'function') ta.setAttribute('readonly', 'readonly')
        if (ta.style) {
          ta.style.position = 'fixed'
          ta.style.left = '-9999px'
          ta.style.top = '0'
          ta.style.opacity = '0'
        }
        const parent = doc.body || doc.documentElement || null
        if (parent && typeof parent.appendChild === 'function') parent.appendChild(ta)
        if (typeof ta.select === 'function') ta.select()
        if (typeof doc.execCommand === 'function' && doc.execCommand('copy')) {
          ok = true
          method = 'exec'
        }
      }
    } catch { /* 两级都失败：走明确失败提示 */ } finally {
      try {
        if (ta) {
          if (ta.parentNode && typeof ta.parentNode.removeChild === 'function') ta.parentNode.removeChild(ta)
          else if (typeof ta.remove === 'function') ta.remove()
        }
      } catch { /* 清理失败不影响结果 */ }
    }
  }
  if (toast) {
    try {
      toast(ok ? '链接已复制' : '复制失败：请手动复制页面地址并加上 ?tab=…')
    } catch { /* toast 回调异常不外抛 */ }
  }
  return ok ? { ok: true, method } : { ok: false, method: 'none' }
}
/**
 * 尝试在新标签页打开：只调用 `win.open(url, '_blank', 'noopener,noreferrer')`。
 * 返回值 `popup = result === null` 仅作提示依据（带 noopener 时浏览器可能恒为 null）。
 */
function openPanelLink(url: any, win: any, env: any = {}): any {
  const toast = env && typeof env.toast === 'function' ? env.toast : null
  let result: any = null
  let ok = false
  try {
    if (win && typeof win.open === 'function') {
      result = win.open(String(url), '_blank', 'noopener,noreferrer')
      ok = true
    }
  } catch { ok = false }
  if (!ok) return { ok: false }
  if (toast) {
    try {
      toast('已请求在新标签页打开；若没弹出，请允许弹窗或改用「复制链接」')
    } catch { /* toast 回调异常不外抛 */ }
  }
  return { ok: true, popup: result === null }
}
/** 取当前页面地址的最小副本（供菜单可用性 / 动作复用）；读不到返回 null */
function panelLocation() {
  try {
    const w: any = typeof window !== 'undefined' ? window : null
    const l: any = (w && w.location) ? w.location : (typeof location !== 'undefined' ? location : null)
    if (!l) return null
    return { origin: String(l.origin || ''), pathname: String(l.pathname || '') }
  } catch { return null }
}
/** 取注入的 window 供 openPanelLink 调用（Node 测试可换桩） */
function panelWindow(): any {
  try { return typeof window !== 'undefined' ? window : null } catch { return null }
}

export { ACCENT_PRESETS, EXT_THEME_TOKENS, HIDDEN_TABS, KNOWN_TABS, LEGACY_CH_TABS, PINS_KEY, PROTECTED_TABS, TABS, accentOf, appearanceVarsOf, applyPinnedOrder, applyPreviewToRoot, buildPanelLink, cardFillOf, copyPanelLink, defaultUiPrefs, extThemeVarsOf, groupMenuItemsOf, hasCustomTabLabel, hiddenTabIds, isPinnableTabId, isPrefTabId, isRenameableTabId, linkReasonText, menuPos, mergeCardBg, moveTabInGroup, navMenuItemsOf, normalizeLinkTab, openPanelLink, orderTabs, panelLocation, panelWindow, readCardBg, readExtTheme, readTabLabels, readTabPins, readUiPref, sanitizeTabLabel, setTabLabel, tabDisplayName, tabLabel, togglePin, writeTabLabels, writeTabPins, writeUiPref }
