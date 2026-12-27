import { CHANNEL_CHAT_TABS, CONFIG_TABS, resourceNotice, useOnce, usePanelConfig } from './resources.mjs'
import { useStyle } from './styles.mjs'
import { COARSE_POINTER, h, useCallback, useEffect, useRef, useState } from './runtime.mjs'
import { HIDDEN_TABS, KNOWN_TABS, LEGACY_CH_TABS, PROTECTED_TABS, TABS, accentOf, appearanceVarsOf, applyPinnedOrder, buildPanelLink, cardFillOf, copyPanelLink, extThemeVarsOf, groupMenuItemsOf, hasCustomTabLabel, hiddenTabIds, isPinnableTabId, isRenameableTabId, linkReasonText, menuPos, moveTabInGroup, navMenuItemsOf, openPanelLink, orderTabs, panelLocation, panelWindow, readTabLabels, readTabPins, readUiPref, sanitizeTabLabel, setTabLabel, tabDisplayName, tabLabel, togglePin, writeTabLabels, writeTabPins, writeUiPref } from './preferences.mjs'
import { buildSearchEntries, focusSettingRow, highlightText, matchSettings, rowEntries, scanSettingRows, searchNorm, setIndexTab } from './search.mjs'
import { get, post } from './requests.mjs'
import { NAV_GROUPS, RenderBoundary, SYSTEM_SEG, focusSiblingTab, navGroupOf, navIcon } from './navigation.mjs'
import { JSON_SECTIONS } from './settings-index.mjs'
import { Sec, viewportMetrics } from './controls.mjs'
import { SetupWizard } from './wizard.mjs'
import { OverviewTab } from './overview.mjs'
import { SetupTab, SummaryTab } from './setup.mjs'
import { PersonalizeTab } from './personalize.mjs'
import { SecurityTab } from './security.mjs'
import { SubscriptionsTab } from './subscriptions.mjs'
import { HerTab } from './personas.mjs'
import { TalkTab } from './talk.mjs'
import { CapsTab } from './permissions.mjs'
import { ExtMarketTab, ExtTab, UpdateTab } from './extensions.mjs'
import { ExtApiTab, ExtUiPage } from './extension-ui.mjs'
import { CommandsTab } from './commands.mjs'
import { PluginFiltersTab } from './plugin-filters.mjs'
import { MemoryTab } from './memory.mjs'
import { PeopleTab } from './people.mjs'
import { BackupTab } from './backup.mjs'
import { DbTab } from './database.mjs'
import { MoodTab } from './mood.mjs'
import { ExpressTab } from './expression.mjs'
import { MemesTab } from './memes.mjs'
import { AboutTab, ModelTab } from './about.mjs'
import { DepsTab } from './dependencies.mjs'
import { SimTab } from './simulation.mjs'
import { AwakeTab } from './awake.mjs'
import { AutotelicCard } from './autotelic.mjs'
import { ContextTab } from './context.mjs'
import { AccountTab, ChatsTab } from './accounts.mjs'
import { GroupChatTab } from './group-chat.mjs'
import { GroupAdminTab } from './group-admin.mjs'
import { ChannelApiTab, ChannelHomeTab, ChannelPolicyTab } from './channels.mjs'
import { ChannelDiagTab, ChannelPostTab } from './channel-post.mjs'
import { ProfileTab, SelfConfigTab } from './profile.mjs'
import { ConfigTab } from './configuration.mjs'
import { AuditPanel, LogsTab, usePanelLogs } from './logs.mjs'
import { ConfirmModal, PageModal } from './dialogs.mjs'
import { SupportModal } from './support.mjs'

function RoostPage() {
  useStyle()
  /**
   * 触屏下 tooltip 只能点出来：事件委托覆盖运行时创建的 DOM，
   * 同一时刻只留一个气泡展开，避免窄屏叠一屏说明。
   */
  useEffect(() => {
    if (!COARSE_POINTER || typeof document === 'undefined') return
    const onClick = (e) => {
      const tip = typeof e.target?.closest === 'function' ? e.target.closest('[data-tip]') : null
      const opened = typeof document.querySelectorAll === 'function'
        ? document.querySelectorAll('[data-tip-open="1"]') : []
      for (const el of opened) if (el !== tip) el.removeAttribute('data-tip-open')
      if (!tip) return
      if (tip.getAttribute('data-tip-open') === '1') tip.removeAttribute('data-tip-open')
      else tip.setAttribute('data-tip-open', '1')
    }
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [])
  /**
   * 页头开关的生效态（`features.get` 的 `on`，算过依赖）。
   *
   * **声明必须在这里、早于 `hiddenIds`**：导航显隐要读它，
   * 放在下面（页头那两个开关旁边）会撞 TDZ —— 渲染直接抛
   * 「Cannot access 'featOn' before initialization」。
   */
  const [featOn, setFeatOn] = useState(null)
  /**
   * 功能项定义（`features.get` 的 `features[]`）。以前 `loadFeatOn` 只留下
   * `on`，把 label / desc / home / kind 全丢了，查找弹窗就只能搜页名。
   * 这里留整份定义，索引现取现用，后端字段一变前端自动跟着变。
   */
  const [featDefs, setFeatDefs] = useState([])
  /** 配置段定位请求 `{ key, n }`；n 让同一段再点一次也会重新触发 */
  const [configJump, setConfigJump] = useState(null)
  /**
   * 个性化偏好：顺序 / 隐藏 / 强调色 / 动效。
   *
   * **必须放在这一层**：强调色与 `no-anim` 都注入 `.roost-root`，
   * 导航过滤也在这里算。放子组件里会出现「本页 UI 变了、导航和颜色没变」
   * ——这类设置页最常见的假成功。
   */
  const [uiPref, setUiPref] = useState(readUiPref)
  /** U65 B2：页签自定义显示名（独立键 `roost.ui.labels.v1`，仅用户动作才写盘） */
  const [tabLabels, setTabLabels] = useState(readTabLabels)
  /**
   * 必须支持函数式更新：快速连点 ↑↓ 时两次 `setPrefs` 会落在同一批里，
   * 用 `{...uiPref, ...}` 的快照写法会让第二次覆盖第一次（改动静默丢失）。
   */
  const setPrefs = useCallback((next) => {
    setUiPref((prev) => (typeof next === 'function' ? next(prev) : next))
  }, [])
  /** 持久化放 effect：`setUiPref` 里做副作用在 StrictMode 下会被执行两次 */
  useEffect(() => { writeUiPref(uiPref) }, [uiPref])
  /** 已装扩展清单：`null` = 还没读到；`ready` 区分「读到空」与「没读到」 */
  const [installedRows, setInstalledRows] = useState(null)
  const [installedReady, setInstalledReady] = useState(false)
  /**
   * 记住上次停在哪一页。
   *
   * 习惯上仪表盘会记位置：关掉再打开还回到刚才那页，
   * 而不是每次都弹回概览让人重新点。localStorage 不可用时静默退回概览。
   */
  const [tab, setTabState] = useState(() => {
    try {
      /**
       * 深链：`?tab=memory` 直达。界面上两句说明早就写着「老链接
       * ?tab=context 仍能单独打开」，但代码从来没有解析 location.search
       * —— 文案在撒谎。现在真的解析，且**优先于 localStorage**：
       * 点了一个深链，期望是去那一页，而不是回到上次停留。
       */
      const want = typeof location !== 'undefined'
        ? String(new URLSearchParams(location.search || '').get('tab') || '').trim()
        : ''
      if (want && KNOWN_TABS.includes(want)) return want
      const last = localStorage.getItem('roost.tab')
      /** 老用户存着 'market'：并进「人格」了，别让他打开就是概览 */
      const alias = last === 'market' ? 'her' : last
      return KNOWN_TABS.includes(alias) ? alias : 'overview'
    } catch {
      return 'overview'
    }
  })
  /** 当前页同步给行级索引：Sec / GRow 渲染时靠它标归属 */
  setIndexTab(tab)
  /** 接入是整页弹窗：不占页签，也不写「上次停留」 */
  const [pageModal, setPageModal] = useState(null)
  /** 打开试运行的二次确认：用面板同款 Modal，原生 confirm 在 webview 里常受限 */
  const [dryRunConfirm, setDryRunConfirm] = useState(false)
  /** 问题反馈弹窗：页头常驻按钮，任何页面都能打开（面板异常时最需要它） */
  const [supportOpen, setSupportOpen] = useState(false)
  /** 查找弹窗（5.1）：q 是关键词，filter 是「全部 / 设置项 / 配置段 / 页面」 */
  const [palette, setPalette] = useState({ open: false, q: '', idx: 0, filter: 'all' })
  /**
   * 二级页签右键菜单（U65-1）：null = 关闭。
   * `{ tabId, x, y, anchor, rect }`；anchor 是触发元素，Escape 关闭时把焦点还回去，
   * rect 只在键盘触发（getBoundingClientRect）时有值。
   */
  const [ctxMenu, setCtxMenu] = useState(null)
  /** U65 B2 重命名弹窗：`{ tabId, anchor, defaultLabel }`；关闭后焦点还给 anchor */
  const [renameTarget, setRenameTarget] = useState(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renameError, setRenameError] = useState('')
  const renameInputRef = useRef(null)
  /** 打开弹窗时聚焦并全选输入框；关闭后由 closeRenameDialog 归还焦点 */
  useEffect(() => {
    if (!renameTarget) return
    const el = renameInputRef.current
    try {
      if (el && typeof el.focus === 'function') el.focus()
      if (el && typeof el.select === 'function') el.select()
    } catch { /* 焦点失败不影响弹窗 */ }
  }, [renameTarget])
  /** 「刷新此页」计数：只改正文容器 key，强制当前页重新挂载（不改 tab） */
  const [refreshSeq, setRefreshSeq] = useState(0)
  /** U65 B3 固定到组顶：独立键 `roost.ui.pins.v1`；读失败按空，显式切换时才写盘 */
  const [pinned, setPinned] = useState(() => readTabPins().pinned)
  /** U65 B3 一级分组「隐藏本组」的确认：整组将消失时先弹 ConfirmModal，null=无 */
  const [groupConfirm, setGroupConfirm] = useState(null)
  const pinSet = new Set(pinned)
  const ctxMenuRef = useRef(null)
  const ctxItemRefs = useRef({})
  const ctxFocusedRef = useRef('')
  const scrollBodyRef = useRef(null)
  /** 根节点 ref：个性化页外观预览直接改它的 3 个变量/2 个类（不触发整页重渲染） */
  const rootRef = useRef(null)
  const leaveGuard = useRef(null)
  const setTab = useCallback((id) => {
    /** 切页时右键菜单自动关闭，避免菜单悬在已经换了的页上 */
    setCtxMenu(null)
    if (id === 'setup') { setPageModal(id); return }
    /** 老频道 key 一律归一到 ch-api：state 与 localStorage 只存正式页签 */
    const next = LEGACY_CH_TABS[id] ? 'ch-api' : id
    if (next !== 'config' && leaveGuard.current?.() === false) return
    setPageModal(null)
    setTabState(next)
    try { localStorage.setItem('roost.tab', next) } catch {}
  }, [])
  /**
   * 三级跳转：`goTab('talk', 'queue')` 直接落到聊天页的「排队与插话」页签。
   *
   * 为什么需要第二个参数：页内页签是组件**内部** state（聊天页的 `view`、
   * 群聊策略的 `pageTab`），`setTab` 只切二级页，落进去永远停在默认页签。
   * 权限页的指路牌、概览的「去调」都靠它一步到位，而不是「跳过去再自己找」。
   *
   * `sub` 只对声明了页内页签的页有意义；传了不认识的子页签，
   * 目标组件会自己忽略（各自 `VIEWS.some(...)` 校验），不会卡在空页。
   */
  const [tabHint, setTabHint] = useState(null)
  const goTab = useCallback((id, sub) => {
    setTabHint(sub ? { tab: LEGACY_CH_TABS[id] ? 'ch-api' : id, sub } : null)
    setTab(id)
  }, [setTab])
  /**
   * 提示只对「刚跳到的那一页」有效：用户随手切走再回来，
   * 不该莫名其妙落在上次那个页签上。
   */
  useEffect(() => {
    if (tabHint && tabHint.tab !== tab) setTabHint(null)
  }, [tab, tabHint])
  /**
   * 每组记住最后看的那页：点一级分组回到那页，而不是每次都跳组内第一页。
   *
   * 单独存一份、不塞进 `roost.tab`：全局的「上次停留」只有一个，
   * 再拆一层才记得住「上次在能力组看的是扩展」。
   */
  /**
   * 扩展声明的页面（6.1）。**面板不执行扩展的任何代码**——这里只拿到
   * 页名、分组、字段白名单，数据另外单独拉 `/extensions/ui/data`。
   */
  const [extPages, setExtPages] = useState([])
  /**
   * 装 / 卸扩展后要重拉一次扩展页清单。
   *
   * 以前只有挂载时拉一遍：市场里装完新扩展，导航里没有它的页、扩展索引卡
   * 也不显示，必须整页刷新才出现——用户看到的就是「页面挂载不及时」。
   * 服务端 `/extensions/ui` 是现读清单，不需要重启 DSH，前端补这一下即可。
   */
  const extPagesAlive = useRef(true)
  useEffect(() => () => { extPagesAlive.current = false }, [])
  const reloadExtPages = useCallback(async () => {
    try {
      const r = await get('/extensions/ui')
      if (extPagesAlive.current && Array.isArray(r?.pages)) setExtPages(r.pages)
    } catch {}
  }, [])
  useEffect(() => { reloadExtPages() }, [reloadExtPages])
  /** 静态页 + 扩展页。只用于渲染导航，不改 `TABS` 本身 */
  /**
   * 要藏起来的页（自动 + 用户手动），导航 / Alt+K / 一级组全读这一份。
   *
   * 只算一次、下面七处消费——分散判的话必然出现「导航没了但搜索还能跳进去」
   * 或「点一级分组落空」。
   */
  const hiddenIds = hiddenTabIds(featOn, installedRows, installedReady, uiPref)

  /** 默认显示名（TABS / 扩展页声明 / 隐藏页映射）；自定义名走 tabDisplayName */
  const defaultTabName = (id) => {
    const key = String(id ?? '')
    if (key === 'context') return '上下文'
    if (key === 'setup') return '接入'
    if (key.startsWith('ext:')) {
      const hit = (Array.isArray(extPages) ? extPages : [])
        .find((p) => p && `ext:${p.id}` === key)
      if (hit) return String(hit.nav?.label || hit.name || hit.id)
    }
    return tabLabel(key)
  }
  const tabDisplay = (id, fallback = undefined) => tabDisplayName(id, fallback ?? defaultTabName(id), tabLabels)

  /** 静态页 + 扩展页 + 已扣掉隐藏页 + 自定义显示名。只用于渲染导航，不改 `TABS` 本身 */
  const dynamicTabs = (extPages.length
    ? TABS.concat(extPages.map((p) => [`ext:${p.id}`, p.nav.label]))
    : TABS)
    .filter(([id]) => !hiddenIds.has(id))
    .map(([id, label]) => [id, tabDisplay(id, label)])

  /**
   * 某个一级分组里的页面，**按 `NAV_GROUPS[x].tabs` 声明的顺序**排，
   * 再叠加用户自定义的顺序（个性化页里 ↑↓ 排过的）。
   *
   * 为什么不能直接用 `dynamicTabs` 过滤：`TABS` 是「有哪些页」的清单，
   * 它的书写顺序只服务于 Alt+K 全站遍历；组内的主次是 `NAV_GROUPS`
   * 说了算。之前拿 `TABS` 顺序当组内顺序，等于让清单覆盖了声明——
   * `NAV_GROUPS.system` 把 `connect` 排在首位，实际渲染成倒数第二，
   * `SYSTEM_SEG` 的分段标记跟着错位（第三轮 A1）。
   *
   * 扩展页（`ext:*`）不在静态声明里，和静态页一起参与组内排序
   * （2026-11-24：个性化页已能排/藏扩展页，这里得跟着用同一份顺序，
   *  否则「排了没反应」）。卸载后偏好里的残留 id 不在 dynamicTabs 里，
   *  自然被 filter 掉。
   */
  const tabsOfGroup = (g) => {
    if (!g) return []
    const extIds = dynamicTabs
      .filter(([id]) => id.startsWith('ext:') && (navGroupOf(id, extPages)?.id || '') === g.id)
      .map(([id]) => id)
    const ids = g.tabs.filter((id) => dynamicTabs.some(([tid]) => tid === id)).concat(extIds)
    return applyPinnedOrder(orderTabs(g, ids, uiPref), pinSet)
      .map((id) => dynamicTabs.find(([tid]) => tid === id))
      .filter(Boolean)
  }

  /**
   * Alt+K 的候选清单：**按一级分组的顺序展开**，组内顺序等同导航里看到的顺序。
   *
   * 以前这里是 `ALL_TABS`（= `TABS` 的书写顺序），于是「接入」「安全防护」
   * 在搜索结果里排到最后，和导航里第一位对不上——第三轮 A1 只修了渲染，
   * 没修这一处。扩展页（`ext:<id>`）以前根本不在候选里，现在跟着组一起进来；
   * 隐藏页接在末尾，给它们一个人话页名（以前直接显示 key）。
   *
   * **被藏掉的页也要列出来**（§11 红线：导航隐藏但 Alt+K 仍可达），
   * 带「（已隐藏）」后缀——不然用户会以为设置把功能弄丢了。
   */
  const paletteTabs = () => {
    const ordered = NAV_GROUPS.flatMap((g) => tabsOfGroup(g))
    const seen = new Set(ordered.map(([id]) => id))
    const ext = dynamicTabs.filter(([id]) => !seen.has(id))
    const hidden = HIDDEN_TABS.filter((id) => !seen.has(id))
      .map((id) => [id, ({ context: '上下文', setup: '接入向导' })[id] || id])
    const off = TABS
      .filter(([id]) => hiddenIds.has(id) && !seen.has(id))
      .map(([id, label]) => [id, tabDisplay(id, label) + '（已隐藏）'])
    return ordered.concat(ext, hidden, off)
  }

  const [navLast, setNavLast] = useState(() => {
    try {
      const raw = JSON.parse(localStorage.getItem('roost.navlast') || '{}') || {}
      /**
       * 合组迁移：老 `group`（群聊）的落点继承给 `channel`，否则「上次停在群管」
       * 的人点一级组会掉回组内第一页（群聊策略），看着像设置丢了。
       * 已有 `channel` 就听新的，别覆盖。
       */
      if (raw.group && !raw.channel) raw.channel = raw.group
      return raw
    } catch { return {} }
  })
  useEffect(() => {
    const g = navGroupOf(tab, extPages)
    if (!g || navLast[g.id] === tab) return
    const next = { ...navLast, [g.id]: tab }
    setNavLast(next)
    try { localStorage.setItem('roost.navlast', JSON.stringify(next)) } catch {}
  }, [tab, navLast])
  /** 点分组：优先回该组上次那页；存着已下线的 key 时退回组内第一页 */
  const openGroup = useCallback((g) => {
    /**
     * 组内页面要算上扩展页：点「表达」时如果只有一个内置页 + 一个扩展页，也得能落到扩展页。
     * 顺序走 `tabsOfGroup`（= 分组声明顺序 + 用户自定义），这样「点一级分组」的
     * 默认落点和二级行第一个页签永远是同一页，不会指东落西。
     */
    const list = tabsOfGroup(g).map(([id]) => id)
    /**
     * 「概览」组恒回首屏。它现在有两页（概览 / 个性化），若沿用「上次那页」，
     * 用户从个性化出来再点一级「概览」就不回首屏了——与"概览是首屏"的定位冲突。
     */
    if (g.id === 'home' && list.includes('overview')) { setTab('overview'); return }
    const want = navLast[g.id]
    setTab(list.includes(want) ? want : (list[0] || ''))
  }, [navLast, setTab, extPages, dynamicTabs, tabsOfGroup, uiPref, pinned])
  const { logs, logError, logBusy, logAuto, setLogAuto, refreshLogs } = usePanelLogs(tab)

  const [st, setSt] = useState(null)
  /**
   * `/status` 请求级失败时的原话。
   *
   * `st` 为空只说明「没拿到」，为什么没拿到全在响应体的 `message` 里：
   * 以前直接丢成 null，面板就只剩一句「读不到宿主状态」。
   */
  const [statusErr, setStatusErr] = useState('')
  const [setupSt, setSetupSt] = useState(null)
  const { config, configError, loadConfig, saveAll, saveCfg, saveSetup } = usePanelConfig()
  const once = useOnce()
  const retryConfig = () => once('config', loadConfig)
  const [mem, setMem] = useState(null)
  /** 记忆页选中的会话；空串 = 跟随「最近说话的那个」 */
  const [memPick, setMemPick] = useState('')
  /**
   * 最新选中的会话。
   *
   * `loadMemory` 的依赖清空了（否则切会话时它的身份一变，加载 effect 又跑一次），
   * 但默认参数 `pick = memPick` 会**闭包住首帧的空串**——选中某个群再刷新，
   * 就会悄悄退回「最近说话的那个」。用 ref 取最新值。
   */
  const memPickRef = useRef(memPick)
  useEffect(() => {
    memPickRef.current = memPick
  }, [memPick])
  /**
   * 「人格」页一次要三份数据，合成**一个** state（情绪、表情包也在里面，别的页要用）。
   *
   * 原来三个独立 setState：接口回来时如果 React 没批处理，就是三次渲染、
   * 三次整页重排。这一页是唯一这样的页面（其余页最多两份，且多数是分开用），
   * 所以「切到这一页」更容易看到没画完的白块。
   */
  const [her, setHer] = useState(null)
  /** 市场：仓库清单 + 每个条目在本地的状态（`/personas/repo` 原样存） */
  const [aw, setAw] = useState(null)
  const [sp, setSp] = useState(null)
  const [ctxInfo, setCtxInfo] = useState(null)
  const [usageInfo, setUsageInfo] = useState(null)
  const [mind, setMind] = useState(null)
  const [chats, setChats] = useState(null)
  /** 会话列表读取失败的原话（011：目标选择器空态要区分「加载中/读失败/真没有」） */
  const [chatsErr, setChatsErr] = useState('')
  /**
   * 群聊页「最近判定」的数据。
   *
   * 放在这里而不是 `GroupChatTab` 内部：组件内 effect 测不到（夹具只渲染
   * `RoostPage`，函数组件不会被递归展开），只能靠源码正则兜底——那种断言
   * 「代码里还有这行」的测试拦不住「请求发出去了但没人渲染」。
   */
  const [decisions, setDecisions] = useState(null)
  /** 能力页：策略 + 本次观察到的变化 */
  const [caps, setCaps] = useState(null)
  /** 能力页：四个档位的试算结果（服务端 resolvePolicy 算的，前端只渲染） */
  const [capPreview, setCapPreview] = useState(null)
  /** 能力页：已知群列表（分群例外用） */
  const [capChats, setCapChats] = useState(null)
  /** 能力页：功能开关（哪些功能整个关着） */
  const [capFeat, setCapFeat] = useState(null)
  /** 能力页：D11 记忆淡出的 dry-run 预览（纯读，不动数据） */
  const [capRetention, setCapRetention] = useState(null)
  /** 能力页：次数配额（每个功能用了多少 / 上限多少） */
  const [capQuota, setCapQuota] = useState(null)
  /**
   * 页头两个开关的初值。
   *
   * **不复用 `capFeat`**：那个是「能力」页的内容，`loadCaps` 只在
   * `tab === 'caps'` 时才跑，首屏是 null。页头必须自己拉一次。
   * 存的是 `features.get` 返回的 `on`（算过依赖的**生效态**），不是 `raw`。
   */
  const [reg, setReg] = useState(null)
  const [busy, setBusy] = useState(false)
  const [toastMsg, setToastMsg] = useState('')
  const toastTimer = useRef(null)

  const toast = useCallback((m) => {
    setToastMsg(String(m || ''))
    clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToastMsg(''), 3600)
  }, [])
  useEffect(() => () => clearTimeout(toastTimer.current), [])

  const loadStatus = useCallback(async () => {
    const [a, b] = await Promise.all([get('/status'), get('/setup')])
    /** 失败原因必须留住，否则面板只剩一句通用文案，排查全靠猜 */
    setStatusErr(a.ok === false ? String(a.message || `HTTP ${a.httpStatus || '?'}`) : '')
    setSt(a.ok === false ? null : a)
    setSetupSt(b.ok === false ? null : b)
  }, [])

  /**
   * 只剩一种通道（roost 外接协议直连），页头那个「通道 roost」徽章
   * 是恒定值，零信息量，已随端口徽章一起删掉——这里不再拉 `/channels`。
   */
  const loadSetupMeta = useCallback(async () => {
    const a = await get('/registrations')
    setReg(a.ok === false ? null : a)
  }, [])

  /**
   * 记忆加载的单调序号：**只有最新那次允许落地**。
   *
   * 先选 A 再选 B 时，A 的请求可能比 B 晚回来：成功就把页面退回 A，
   * 失败更糟——`setMem(null)` 直接把 B 已经画好的内容清空，用户以为记忆丢了。
   * 取号必须在第一个 `await` 之前同步完成，否则并发两次会拿到同一个号。
   *
   * 不用 AbortController：`req()` 不支持取消，改整条请求链的收益不值这个风险；
   * 号只决定「这次结果要不要写」，不会误杀后发的请求。
   */
  const loadSeqRef = useRef(0)

  /**
   * `pick` 是记忆页上选中的会话（空 = 跟随「最近说话的那个」）。
   * 两个接口都带上它，否则切了会话看到的还是原来那个群的日记和图谱。
   */
  const loadMemory = useCallback(async (pick = memPickRef.current) => {
    /** 同步取号，晚到的结果在这里比对后丢弃 */
    const seq = ++loadSeqRef.current
    /**
     * 两个接口一起拉，合并成一份。
     *
     * `/memory` 给的是三层概览（facts + 日记 + 图谱的现在）；
     * `/graph` 额外带 `ended`（以前成立、现在不成立的关系）。
     * 只读 `/memory` 的话"她改过什么主意"那块永远是空的——
     * 字段缺失不会报错，只会静默少一块内容，这种最容易漏。
     */
    const qs = pick ? '?chatId=' + encodeURIComponent(pick) : ''
    /**
     * 三个接口一起拉。
     *
     * `/closing` 也在这儿拉：它是「这段聊到哪结束」的状态，跟记忆同页看最顺
     * （收尾是静默发生的，不摆在面板上就只能翻日志）。
     */
    const [r, g, c] = await Promise.all([get('/memory' + qs), get('/graph' + qs), get('/closing')])
    /**
     * 迟到了就一个字都别写。
     *
     * **两个出口都要判**：失败那条走 `setMem(null)`，不判的话迟到的失败
     * 会把用户当前看得好好的那份清空——比显示旧数据更糟。只守成功等于没修。
     */
    if (seq !== loadSeqRef.current) return
    if (r.ok === false) {
      setMem(null)
      return
    }
    setMem({
      ...r,
      graph: {
        ...(r.graph || {}),
        ...(g.ok === false ? {} : { stats: g.stats, entities: g.entities, edges: g.edges, ended: g.ended }),
      },
      closing: c.ok === false ? null : c,
    })
    /**
     * 依赖必须为空。
     *
     * 原来依赖 `memPick`：切会话时 `setMemPick` 让它换了个身份，
     * 而加载 effect 的依赖里有 `loadMemory` → effect 再跑一次 → 同一个会话拉两遍。
     * 用 ref 读最新值，身份就稳定了。
     */
  }, [])

  /** 切会话：记住选择，再拉一次（日记/图谱/授权都跟着换） */
  const pickChat = useCallback(async (chatId) => {
    setMemPick(chatId)
    await loadMemory(chatId)
  }, [loadMemory])

  const loadHer = useCallback(async () => {
    const [p, m, s] = await Promise.all([get('/personas'), get('/mood'), get('/stickers')])
    // 一次落地：三份数据合成一次 setState，只重排一次
    setHer({
      personas: p.ok === false ? null : p,
      mood: m.ok === false ? null : m,
      stickers: s.ok === false ? null : s,
    })
  }, [])

  const loadAwake = useCallback(async () => {
    const [a, s] = await Promise.all([get('/awake'), get('/speakup')])
    setAw(a.ok === false ? null : a)
    setSp(s.ok === false ? null : { state: s.state, cfg: s.cfg })
  }, [])

  const loadCtx = useCallback(async () => {
    const [c, m, u] = await Promise.all([get('/compact'), get('/mind'), get('/usage?days=7')])
    setCtxInfo(c.ok === false ? null : c)
    setMind(m.ok === false ? null : m)
    setUsageInfo(u.ok === false ? null : u)
  }, [])

  const loadChats = useCallback(async () => {
    const r = await get('/chats')
    if (r.ok === false) {
      setChats(null)
      setChatsErr(String(r.message || '读取失败'))
    } else {
      setChats(r.chats || [])
      setChatsErr('')
    }
  }, [])

  const loadDecisions = useCallback(async () => {
    try {
      const r = await get('/group/decisions?limit=20')
      setDecisions(Array.isArray(r?.items) ? r.items : [])
    } catch { setDecisions([]) }
  }, [])


  /** 首屏 + 切页时按需拉，不一次性全打一遍 */
  useEffect(() => {
    loadStatus()
    loadSetupMeta()
  }, [loadStatus, loadSetupMeta])

  useEffect(() => {
    if (CONFIG_TABS.has(tab) && !config) once('config', loadConfig)
    if (CHANNEL_CHAT_TABS.has(LEGACY_CH_TABS[tab] ? 'ch-api' : tab)) once('chats', loadChats)

    /**
     * 设置总览页只读 `features.get`（一次请求），不需要整份 `loadCaps`。
     * 用 `!capFeat` 判空：数据已经有了就不必重拉。
     */
    if (tab === 'summary' && !capFeat) once('feat', loadFeatOnly)
    /**
     * 聊天页与权限页共用 `features.get` 那一份快照：
     * 从聊天页直达也要能读到开关（否则页面会停在「正在读功能开关…」）。
     */
    if (tab === 'talk') once('caps', loadCaps)
    if (tab === 'caps') once('caps', loadCaps)
    /** 人物 / 备份共用 /memory 那一份快照；直接从这两页进也要拉一次 */
    if (tab === 'memory' || tab === 'people' || tab === 'backup') {
      once('memory', () => loadMemory())
      /**
       * 记忆页现在还承接 12 个功能开关与旧记忆淡出预览（2026-11-26 从权限页搬来），
       * 这两样都在 `loadCaps` 那一批里。不一起拉，页面会卡在「正在读功能开关…」。
       * 人物页只多一个 `profiles` 开关，`backup` 不需要，别为它多跑 6 个请求。
       */
      if (tab === 'memory' || tab === 'people') once('caps', loadCaps)
    }
    if (tab === 'her') {
      once('her', loadHer)
      // 名字输入框读 config；「本群」下拉要 mem.chatId——都主动拉一次
      if (!mem) once('memory', () => loadMemory())
      /** 人格页也给了会话选择器（「这个群」要能换），和记忆页共用 /chats 这一份 */
      once('chats', loadChats)
      /** 人格清单末尾承接 `personaCommand` 开关（2026-11-26 从权限页搬来） */
      once('caps', loadCaps)
    }
    /**
     * 心情页的数据**全部**来自 `/mood`，而它挂在 `her` 上。
     *
     * 少了这一支：直接进「心情」页（或上次停在那一页、刷新后恢复）
     * 一个数据请求都不发，页面永远停在「读不到情绪——插件刚起来时会空几秒」，
     * 而且不会自愈，除非切到人格 / 主动搭话 / 设置 / 排障任意一页再回来。
     * 拆分页签（a435957）时只加了渲染分支，忘了这里。
     */
    if (tab === 'mood') {
      if (!her?.mood) once('her', loadHer)
      /** 心情页 04 节承接 `moodEffects` 开关，数据在 loadCaps 那批里 */
      once('caps', loadCaps)
    }
    /**
     * 表达页：语音卡片读 `config.tts`、表情包卡片读 `/stickers`（挂在 `her` 上）。
     *
     * 更危险的是**写**：`config` 为 null 时 `TtsCard` 的草稿是空对象，
     * 此时点保存提交的 `tts` 只含三个默认值，等于在空数据上覆盖真实配置。
     * `TtsCard` 自己另有一道 `!config` 的硬拦（见 `save()`），这里是第一道。
     */
    if (tab === 'express' || tab === 'stickers') {
      if (!her?.stickers) once('her', loadHer)
      /** 语音页承接 `voice` 开关（2026-11-26 从权限页搬来）；图库页已有同名开关不用 */
      if (tab === 'express') once('caps', loadCaps)
    }
    /**
     * 模型页：「视觉能力」那一行读写 `config.roostHost.vision`。
     * 没拉配置时那一行只能显示「读取配置…」，改不了——所以进页先拉一次。
     * 清单（`model.list`）由卡片自己拉：它慢（要逐个 provider 问能力），
     * 卡在这儿会连页签都切不动。
     */
    /** 群聊策略页整页读写 config，进来先拉一次；没拉到时页面只显示「读取配置…」 */
    if (tab === 'groupchat') {
      /** 单群页签的群下拉来自 /chats；不预拉时永远只有「还没有群会话」 */
      once('chats', loadChats)
      /** 「最近判定」页签整页数据来自这里，进页就拉，别等用户点刷新 */
      once('decisions', loadDecisions)
    }
    if (tab === 'model') {
      /** 011：按会话选模型的目标选择器需要 /chats（复用已有只读接口，不新增路由） */
      once('chats', loadChats)
    }
    /** 04 节承接 `leakGuard` 开关（2026-11-26 从权限页搬来） */
    if (tab === 'security') once('caps', loadCaps)
    /** 扩展页末尾承接 `bridge` / `extensions` 两个开关（2026-11-26 从权限页搬来） */
    if (tab === 'ext') once('caps', loadCaps)
    if (tab === 'awake') {
      // 授权状态在 /memory 里、chatId 列表在 /chats 里，这一页两样都要用
      once('awake', loadAwake)
      /** 总开关那节承接 `speakUp` / `awake`（2026-11-26 从权限页搬来） */
      once('caps', loadCaps)
      /**
       * 判的是**字段**不是对象：`loadHer` 即使三个接口全失败也会 setHer，
       * 对象非空但里面全是 null。只看 `!her` 的话，插件刚起时一次 503
       * 就让它永远不再重试，页面永久停在「读不到」。
       */
      if (!her?.mood) once('her', loadHer)
      if (!mem) once('memory', () => loadMemory())
      if (!chats) once('chats', loadChats)
    }
    /** 排障页把 日志 / 上下文 / 会话清理 放一起，三份数据都得预拉 */
    if (tab === 'context' || tab === 'logs') {
      once('ctx', loadCtx)
      once('chats', loadChats)
      // 「表情包 order 901 · N 字」那行要 /stickers
      if (!her?.stickers) once('her', loadHer)
    }
    if (tab === 'chats') once('chats', loadChats)
    if (tab === 'config') {
      // 「表情包」卡片要读 /stickers
      if (!her?.stickers) once('her', loadHer)
    }
    /**
     * **不要**把 `mem` / `chats` / `her` 放进来。
     *
     * 它们每拉一次都会变成新对象（`setMem({ ...r })`），而这里又调 `loadMemory()`：
     * setMem → mem 变 → effect 重跑 → 再 setMem …… 自我驱动，永不停止。
     * 实测「记忆」页 30 轮渲染打了 30 次 /memory + /graph + /closing，
     * 「会话」页 30 轮打了 30 次 /chats；真实浏览器没有轮数上限，会一直转。
     *
     * 需要读它们的地方用 `if (!her)` 这种判空即可——判空读的是当次渲染的闭包值，够用。
     */
  }, [tab, loadMemory, loadHer, loadAwake, loadCtx, loadChats, loadConfig, loadDecisions, once])

  /** 通用动作 runner：按钮点下去 → 跑接口 → 提示 → 刷新 */
  const run = useCallback(async (path, label, body) => {
    setBusy(true)
    try {
      const r = await post(path, body || {})
      toast(r.ok === false ? (label + '失败：' + (r.message || '未知')) : (label + '完成'))
      await loadStatus()
      return r
    } finally {
      setBusy(false)
    }
  }, [toast, loadStatus])

  const quick = useCallback(async (op, arg) => {
    /**
     * 不再传 `actor`：身份由宿主（fence → connection.admit）判定，
     * 前端填什么都不会被采信。以前这里写死 `{bucket:'owner'}`，
     * 等于「谁打开面板谁是主人」——看着像鉴权，实际是自报家门。
     */
    const r = await post('/quick', { op, arg, chatId: mem?.chatId || '' })
    return r
    /**
     * 依赖只写 `chatId`，不写整个 `mem`。
     *
     * `loadMemory` 每次都 `setMem({ ...r })` 换新对象，依赖 `[mem]` 会让
     * `quick` 每次刷新都换身份 → 所有以 `quick` 为依赖的 effect 重跑。
     * 实测：刷一次记忆多打 2 次 `features.get` + 2 次 `extensions.get`，
     * 把「旧快照盖掉刚点的开关」那个窗口越开越大。
     */
  }, [mem?.chatId])

  /**
   * 页头两个开关的初值（异步，到了才渲染开关）。
   *
   * 与「能力」页同一个接口，所以两处永远看到同一个真相；取 `on` 而不是
   * `raw`——`on` 是算过 `requires` 的**生效态**，页头要显示的就是它。
   *
   * **不复用 `toggleFeat`**：那个定义在 `CapsTab` 内部，页头在主组件
   * 作用域里调不到；这里直接打 `features.patch`，成功后只更新自己这份
   * `featOn`（不 `reload()`——那是整页状态重拉）。
   */
  /**
   * 本地写入序号：**迟到的 `features.get` 不许盖掉刚点的开关**。
   *
   * 真实时序：进「能力」页会连打 `capabilities.get` + 5 个接口（几百毫秒），
   * 这期间点页头总开关 → PATCH 成功、开关变关 → 切换前的 `features.get`
   * 快照返回 → 开关自己弹回「开」。后端是关的，面板在撒谎。
   */
  const featSeq = useRef(0)
  const loadFeatOn = useCallback(async () => {
    const seq = featSeq.current
    const r = await quick('features.get')
    if (r.ok === false) return
    if (seq !== featSeq.current) return
    setFeatOn(r.on || null)
    /** 查找弹窗用的定义：同一次请求顺手留下，不多打接口 */
    setFeatDefs(Array.isArray(r.features) ? r.features : [])
  }, [quick])
  useEffect(() => { loadFeatOn() }, [loadFeatOn])

  /**
   * 「已安装」页的显隐判据：**真清单为空才藏**。
   *
   * 不能用 `/extensions/ui` 的 `pages`——那只收声明了合法 UI 的扩展，
   * 装了不带 UI 的扩展时它也是空，会把卸载/诊断入口一起藏掉。
   */
  useEffect(() => {
    let alive = true
    ;(async () => {
      const r = await quick('extensions.get')
      if (!alive || !r || r.ok === false) return
      if (!Array.isArray(r.rows)) return
      setInstalledRows(r.rows)
      setInstalledReady(true)
    })()
    return () => { alive = false }
  }, [quick])

  /**
   * 页头开关：总开关 / 试运行。
   *
   * 失败时**不改本地状态**并把后端的原话 toast 出来——后端 `cannotEnable`
   * 与 `staged` 都是 409 + 原因，吞掉就会出现「显示开着、实际没开」。
   */
  const toggleHeadFeat = useCallback(async (id, on, alreadyConfirmed = false) => {
    /**
     * 试运行开着 = 照常回、照常记，但一条消息都不会真发到 QQ。
     * 确认弹窗由页面上的 ConfirmModal 做（原生 confirm 在 webview 里可能没有）；
     * 这里再挡一道，防止别的调用方绕开 UI 直接打开。
     */
    if (id === 'dryRun' && on === true && !alreadyConfirmed) return
    /** 先加序号：在途的 `features.get` 快照一律作废（见上面的注释） */
    featSeq.current += 1
    const r = await quick('features.patch', { id, on })
    if (r.ok === false) {
      toast(r.message || '改不了，稍后再试')
      return
    }
    if (r.message) toast(r.message)
    setFeatOn((prev) => ({ ...(prev || {}), [id]: on }))
  }, [quick, toast])

  /**
   * 查找弹窗的候选：Alt+K 的页签清单 + features.get 的功能项 + JSON_SECTIONS。
   * 每次现算：总共一百多条，缓存/失效逻辑比这点计算贵得多；而且 featOn、
   * 扩展页随时会变，缓存反而容易给出旧结果。
   */
  const paletteEntries = () => {
    const tabs = paletteTabs()
    const base = buildSearchEntries({
      tabs,
      features: featDefs,
      sections: JSON_SECTIONS,
      on: featOn || {},
      labelOfTab: (id) => {
        const hit = tabs.find(([x]) => x === id)
        return hit ? hit[1] : tabDisplay(id)
      },
      groupOfTab: (id) => (navGroupOf(id, extPages)?.label || ''),
    })
    /**
     * P1：叠行级项。同页同名的行如果已经在 P0 索引里（多半就是那个
     * 功能开关本身），留 P0 那条——它有开/关状态和快切动作。
     */
    const seen = new Set(base.map((x) => searchNorm(x.label) + '@' + x.tab))
    const rows = rowEntries().filter((x) => !seen.has(searchNorm(x.label) + '@' + x.tab))
    return base.concat(rows)
  }
  const paletteList = () => {
    const all = matchSettings(palette.q, paletteEntries(), 0)
    const picked = palette.filter === 'all' ? all
      : palette.filter === 'item' ? all.filter((x) => x.kind === 'feature' || x.kind === 'row')
        : all.filter((x) => x.kind === palette.filter)
    return picked.slice(0, 60)
  }

  /**
   * 在弹窗里直接切布尔项。走和页头开关同一个 `features.patch`：
   * 依赖（requires）、staged、风险提示的判定都在后端，前端不自己猜。
   * 失败时不写本地状态——否则会出现「弹窗说开着、后端其实关着」。
   */
  const toggleFeatureFromSearch = useCallback(async (pick) => {
    const fid = String(pick?.id || '').slice('feature:'.length)
    if (!fid || pick?.state === null || pick?.state === undefined) {
      toast('开关状态还没读到，稍后再试')
      return
    }
    const next = !pick.state
    /** 试运行开到 true 必须走和页头一样的确认，不许从搜索绕过去 */
    if (fid === 'dryRun' && next === true) {
      setPalette({ open: false, q: '', idx: 0, filter: 'all' })
      setDryRunConfirm(true)
      return
    }
    featSeq.current += 1
    const r = await quick('features.patch', { id: fid, on: next })
    if (r.ok === false) { toast(r.message || '改不了，稍后再试'); return }
    if (r.message) toast(r.message)
    setFeatOn((prev) => ({ ...(prev || {}), [fid]: next }))
    setCapFeat((prev) => (prev ? { ...prev, on: { ...(prev.on || {}), [fid]: next } } : prev))
    setPalette({ open: false, q: '', idx: 0, filter: 'all' })
  }, [quick, toast])

  /** 命中行的动作：布尔项直接切；配置段带定位请求；行级项跳页后滚过去高亮 */
  const applySearchPick = useCallback(async (pick) => {
    if (!pick) return
    if (pick.action === 'toggle') { await toggleFeatureFromSearch(pick); return }
    if (pick.action === 'section' && pick.sectionKey) {
      setConfigJump({ key: pick.sectionKey, n: Date.now() })
    }
    goTab(pick.tab || 'overview')
    setPalette({ open: false, q: '', idx: 0, filter: 'all' })
    if (pick.action === 'focus' && pick.anchorId) {
      /** 等目标页渲染完再找锚点；找不到至少已经落到正确的页 */
      setTimeout(() => {
        if (!focusSettingRow(pick)) {
          toast('已跳到「' + (pick.label || '') + '」所在页，没找到具体控件，请手动找一下')
        }
      }, 120)
    }
  }, [goTab, toggleFeatureFromSearch, toast])

  /**
   * Alt+K 打开查找；Esc 关；↑↓ 选择；回车执行（跳页或快切）。
   * 只在面板里监听（卸载即移除），不污染宿主页面。
   */
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    const onKey = (e) => {
      if (e.altKey && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault()
        setPalette((p) => ({ open: !p.open, q: '', idx: 0, filter: 'all' }))
        return
      }
      if (!palette.open) return
      if (e.key === 'Escape') { e.preventDefault(); setPalette({ open: false, q: '', idx: 0, filter: 'all' }); return }
      const list = paletteList()
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setPalette((p) => ({ ...p, idx: Math.min(p.idx + 1, Math.max(0, list.length - 1)) }))
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        setPalette((p) => ({ ...p, idx: Math.max(0, p.idx - 1) }))
      } else if (e.key === 'Enter') {
        e.preventDefault()
        const pick = list[palette.idx]
        if (pick) applySearchPick(pick)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [palette.open, palette.q, palette.idx, palette.filter, applySearchPick])

  /**
   * P1 行级索引兜底：每次切页后扫一遍当前页 DOM，把没走 Sec / GRow 的行也收进来。
   * 只扫当前页——没访问过的页面仍由 P0 三层覆盖，不会完全搜不到。
   */
  useEffect(() => {
    if (typeof document === 'undefined' || !document.querySelector) return undefined
    const t = setTimeout(() => {
      const body = document.querySelector('.roost-scroll-body')
      scanSettingRows(body, tab)
    }, 160)
    return () => clearTimeout(t)
  }, [tab])

  /**
   * 能力页：一次拉两份——策略本体 + 四个档位的试算。
   *
   * 试算放服务端算（`capabilities.preview`），用的是和真实生效同一个
   * `resolvePolicy()`。前端自己展开 `*` / `group:x` 的话，迟早和后台算出两套结果，
   * 那就是"面板说没有、实际有"这类最伤信任的 bug。
   */
  /**
   * 概览页专用：只要 `features.get` 的开关状态。
   *
   * `loadCaps` 一次打 6 个接口（策略 / 试算 / 会话 / 功能 / 配额 / 淡出预览），
   * 概览的「设置总览」卡只需要 `on`，没必要为首屏多压 5 个请求。
   */
  const loadFeatOnly = useCallback(async () => {
    /** 查找弹窗快切会抬高 featSeq；它之后回来的这份快照必须作废 */
    const seq = featSeq.current
    const f = await quick('features.get')
    if (seq !== featSeq.current) return
    setCapFeat(f.ok === false ? null : f)
  }, [quick])

  const loadCaps = useCallback(async () => {        /** 进来先记序号：这之后如果点了页头开关，这次 `features.get` 的结果就作废 */
    const featSeqAtStart = featSeq.current
    const r = await quick('capabilities.get')
    if (r.ok === false) {
      setCaps(null)
      return
    }
    setCaps(r)
    const [p, c, f, q, rt] = await Promise.all([
      quick('capabilities.preview', {}),
      get('/chats'),
      quick('features.get'),
      quick('quota.get'),
      quick('features.preview'),
    ])
    setCapPreview(p.ok === false ? null : p)
    setCapChats(c && c.ok !== false ? c.chats || [] : [])
    /**
     * `capFeat` 也要和 `featOn` 用同一把序号锁。查找弹窗快切已经改过
     * capFeat 的本地值，这份在途快照若晚回来会把整份定义弹回旧状态，
     * 出现「页头开着、能力页显示关着」。
     */
    if (featSeqAtStart === featSeq.current) setCapFeat(f.ok === false ? null : f)
    /**
     * 顺带刷页头的 `featOn`：`voice`/`stickers` 的开关在权限页改，
     * 走的是这条路径（`reload()` → `loadCaps`），不是页头那两个。
     * 不同步的话「关掉表情包」之后导航永远不会隐藏——§11 独立审查查出的第一条。
     *
     * **但要带序号**：这条 `features.get` 可能比用户点的页头开关更晚回来，
     * 无脑写就把开关弹回旧值（和 `loadFeatOn` 同一类时序，2026-11 复核）。
     */
    if (f.ok !== false && featSeqAtStart === featSeq.current) setFeatOn(f.on || null)
    setCapQuota(q.ok === false ? null : q)
    setCapRetention(rt.ok === false ? null : rt)
  }, [quick])

  /**
   * 结构：**页头和页签固定，只有正文滚**。
   *
   * 上一版是整页一个大 div，滚动条跑到哪由 DSH 外层决定——结果是
   * 页签行自己长了一条竖滚动条（还拖不动），而下面的正文没有滚动条、
   * 长页面直接被切掉。仪表盘该有的样子正好相反：切换栏永远在，
   * 内容在它下面滚。
   */
  /**
   * 归一化后的当前页：老频道 key（`ch-message` 等）落到 `ch-api`。
   *
   * 深链和 localStorage 可能还存着老 key，state 里就让它留着（这样
   * `ChannelApiTab` 能据此选中对应段），但**导航高亮、二级页签、路由
   * 判定都按 `activeTab` 走**，否则一级组不高亮、二级行整条消失。
   */
  const activeTab = LEGACY_CH_TABS[tab] ? 'ch-api' : tab
  /** 当前页所属分组；隐藏页不属于任何组，`curGroup` 为 null（一级不高亮、二级不显示） */
  const curGroup = navGroupOf(activeTab, extPages)
  /** 组内页面：按分组声明顺序（见 `tabsOfGroup`），扩展页接在后面 */
  const groupTabs = tabsOfGroup(curGroup)
  const visibleGroups = NAV_GROUPS.filter(g => tabsOfGroup(g).length > 0)
  const groupEntry = visibleGroups.find(g => g.id === curGroup?.id) || visibleGroups[0]
  const tabEntry = groupTabs.some(([id]) => id === activeTab) ? activeTab : groupTabs[0]?.[0]

  /** 页签显示名（固定/分组菜单 toast 用；扩展页取自己声明的 label） */
  const tabNameOf = (id) => {
    const extHit = (Array.isArray(extPages) ? extPages : []).find((p) => p && `ext:${p.id}` === id)
    if (extHit) return String(extHit.nav?.label || extHit.name || extHit.id)
    return tabLabel(id)
  }
  /**
   * 固定/取消固定：写独立键 `roost.ui.pins.v1`，只在用户动作时写盘；
   * 写入失败仍保留本页内存生效但明确提示「重开后会丢」，不假装保存成功。
   */
  const togglePinTab = (id) => {
    if (typeof id !== 'string' || !isPinnableTabId(id)) return
    const wasPinned = pinned.includes(id)
    const next = togglePin(pinned, id)
    setPinned(next)
    const saved = writeTabPins(next)
    const name = tabNameOf(id)
    const verb = wasPinned ? '已取消固定' : '已固定到组顶'
    toast(saved
      ? `「${name}」${verb}`
      : `「${name}」${verb}（浏览器不让保存，重开后会丢）`)
  }
  /** 整组隐藏：只把可见非保护页追加进既有 `uiPref.hidden`（去重，不碰保护页） */
  const hideGroupTabs = (ids) => {
    const list = (Array.isArray(ids) ? ids : [])
      .filter((x) => typeof x === 'string' && !PROTECTED_TABS.includes(x))
    if (!list.length) return 0
    setPrefs((prev) => {
      const cur = Array.isArray(prev.hidden) ? prev.hidden : []
      const add = list.filter((x) => !cur.includes(x))
      if (!add.length) return prev
      return { ...prev, hidden: cur.concat(add) }
    })
    return list.length
  }

  /* ---------------- 导航右键菜单（U65-1 二级页签 + U65 B3 固定 / 一级分组）----------------
     仅桌面 + 键盘；触屏（COARSE_POINTER）直接忽略、不 preventDefault。
     二级页签项由 `navMenuItemsOf` 生成：刷新 / 排序 / 固定或取消固定 / 隐藏恢复 / 去个性化；
     一级分组项由 `groupMenuItemsOf` 生成：管理本组 / 重置本组顺序 / 隐藏本组页签
     （保护页永不纳入；整组将消失时先走 ConfirmModal 确认）。
     菜单统一挂根节点层，`kind` 区分 aria-label「页签操作」/「分组操作」。 */
  const ctxIsGroup = Boolean(ctxMenu && ctxMenu.kind === 'group')
  const ctxGroup = ctxMenu
    ? (ctxIsGroup
        ? (NAV_GROUPS.find((g) => g.id === ctxMenu.groupId) || null)
        : (navGroupOf(ctxMenu.tabId, extPages) || null))
    : null
  const ctxGroupTabs = ctxGroup ? tabsOfGroup(ctxGroup) : []
  const ctxLoc = panelLocation()
  const ctxItems = ctxMenu
    ? (ctxIsGroup
        ? groupMenuItemsOf({ group: ctxGroup, prefs: uiPref, groupTabs: ctxGroupTabs, pinned })
        : navMenuItemsOf({
            tabId: ctxMenu.tabId, groupId: ctxGroup ? ctxGroup.id : null,
            prefs: uiPref, groupTabs: ctxGroupTabs, activeTab, loc: ctxLoc, pinned,
          }))
    : []
  const ctxViewport = (() => {
    const m = viewportMetrics()
    return { width: m.width, height: m.height }
  })()
  const ctxPos = ctxMenu
    ? menuPos(ctxMenu.rect || { x: ctxMenu.x, y: ctxMenu.y }, ctxItems.length * 34 + 10, 184, ctxViewport)
    : null

  const ctxLabelOf = (id) => {
    const hit = ctxGroupTabs.find(([tid]) => tid === id)
    if (hit) return hit[1]
    const extHit = (Array.isArray(extPages) ? extPages : []).find((p) => p && `ext:${p.id}` === id)
    if (extHit) return tabDisplay(id, String(extHit.nav?.label || extHit.name || extHit.id))
    return tabDisplay(id)
  }
  const focusElementIfPossible = (el) => {
    if (!el || el.isConnected === false || typeof el.focus !== 'function') return
    try { el.focus() } catch { /* 触发元素已不在文档里就忽略 */ }
  }
  const closeRenameDialog = (restoreFocus = true) => {
    const anchor = renameTarget && renameTarget.anchor ? renameTarget.anchor : null
    setRenameTarget(null)
    setRenameError('')
    setRenameDraft('')
    if (restoreFocus) focusElementIfPossible(anchor)
  }
  const openRenameDialog = (id, anchor) => {
    const key = String(id == null ? '' : id)
    if (!isRenameableTabId(key)) return
    const def = defaultTabName(key)
    setCtxMenu(null)
    setRenameError('')
    setRenameDraft(tabDisplayName(key, def, tabLabels))
    setRenameTarget({ tabId: key, anchor: anchor || null, defaultLabel: def })
  }
  const renameErrorText = (reason, raw) => {
    if (reason === 'empty') return '页签名不能为空'
    if (reason === 'too-long') {
      const n = [...String(raw || '').trim().replace(/\s+/g, ' ')].length
      return `最多 12 个字（当前 ${n} 个）`
    }
    if (reason === 'bad-char') return '不能包含控制字符或双向控制字符'
    if (reason === 'reserved') return '不能包含系统保留后缀（已隐藏/已固定/固定）'
    return '这个名称不能用'
  }
  const applyRename = (rawValue) => {
    if (!renameTarget) return
    const id = renameTarget.tabId
    const def = defaultTabName(id)
    const value = typeof rawValue === 'string' ? rawValue : ''
    const isReset = !value.trim()
    let clean = ''
    if (!isReset) {
      const res = sanitizeTabLabel(value)
      if (!res.ok) {
        setRenameError(renameErrorText(res.reason, value))
        return
      }
      clean = res.value
    }
    const targetValue = isReset ? def : clean
    const g = navGroupOf(id, extPages)
    if (g && targetValue) {
      const extIds = (Array.isArray(extPages) ? extPages : [])
        .filter((p) => p && p.id && (navGroupOf(`ext:${p.id}`, extPages)?.id || '') === g.id)
        .map((p) => `ext:${p.id}`)
      const groupIds = g.tabs.concat(extIds)
      for (const other of groupIds) {
        if (other === id) continue
        if (tabDisplayName(other, defaultTabName(other), tabLabels) === targetValue) {
          setRenameError('本组已有同名页签')
          return
        }
      }
    }
    const next = setTabLabel(tabLabels, id, isReset ? '' : clean, def)
    const persisted = writeTabLabels(next)
    setTabLabels(next)
    if (!persisted) toast('显示名已更新（本机保存不可用，仅本次生效）')
    else if (isReset || clean === def) toast(`已恢复默认名「${def}」`)
    else toast(`已将页签改名为「${clean}」`)
    closeRenameDialog(true)
  }
  const onRenameDialogKeyDown = (e) => {
    if (!e || !renameTarget) return
    if (e.key === 'Escape') {
      if (typeof e.preventDefault === 'function') e.preventDefault()
      closeRenameDialog(true)
      return
    }
    if (e.key === 'Enter') {
      const tag = e.target && e.target.tagName ? String(e.target.tagName).toUpperCase() : ''
      if (tag === 'BUTTON') return
      if (typeof e.preventDefault === 'function') e.preventDefault()
      applyRename(renameDraft)
    }
  }
  const closeCtxMenu = (opts) => {
    const menu = ctxMenu
    setCtxMenu(null)
    if (!opts || !opts.restoreFocus || !menu) return
    const a = menu.anchor
    if (a && a.isConnected !== false && typeof a.focus === 'function') {
      try { a.focus() } catch { /* 触发页签已不在文档里就忽略 */ }
    }
  }
  const onNavCtxMenu = (e, id) => {
    if (COARSE_POINTER) return
    if (e && typeof e.preventDefault === 'function') e.preventDefault()
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
    const x = e && Number.isFinite(Number(e.clientX)) ? Number(e.clientX) : 0
    const y = e && Number.isFinite(Number(e.clientY)) ? Number(e.clientY) : 0
    const anchor = (e && (e.currentTarget || e.target)) || null
    ctxFocusedRef.current = ''
    setCtxMenu({ kind: 'tab', tabId: String(id), x, y, anchor, rect: null })
  }
  const onNavMenuKey = (e, id) => {
    if (!e) return
    const key = e.key
    if (!(key === 'ContextMenu' || (e.shiftKey && key === 'F10'))) return
    if (COARSE_POINTER) return
    if (typeof e.preventDefault === 'function') e.preventDefault()
    const anchor = e.currentTarget || e.target || null
    let rect = null
    try {
      rect = anchor && typeof anchor.getBoundingClientRect === 'function'
        ? anchor.getBoundingClientRect() : null
    } catch { rect = null }
    const x = rect && Number.isFinite(Number(rect.left)) ? Number(rect.left) : 0
    const y = rect && Number.isFinite(Number(rect.bottom)) ? Number(rect.bottom) : 0
    ctxFocusedRef.current = ''
    setCtxMenu({ kind: 'tab', tabId: String(id), x, y, anchor, rect: rect || null })
  }
  /** 一级分组右键/键盘菜单：形状与页签菜单相同，仅 kind/groupId 不同 */
  const onGroupCtxMenu = (e, groupId) => {
    if (COARSE_POINTER) return
    if (e && typeof e.preventDefault === 'function') e.preventDefault()
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
    const x = e && Number.isFinite(Number(e.clientX)) ? Number(e.clientX) : 0
    const y = e && Number.isFinite(Number(e.clientY)) ? Number(e.clientY) : 0
    const anchor = (e && (e.currentTarget || e.target)) || null
    ctxFocusedRef.current = ''
    setCtxMenu({ kind: 'group', groupId: String(groupId), x, y, anchor, rect: null })
  }
  const onGroupMenuKey = (e, groupId) => {
    if (!e) return
    const key = e.key
    if (!(key === 'ContextMenu' || (e.shiftKey && key === 'F10'))) return
    if (COARSE_POINTER) return
    if (typeof e.preventDefault === 'function') e.preventDefault()
    const anchor = e.currentTarget || e.target || null
    let rect = null
    try {
      rect = anchor && typeof anchor.getBoundingClientRect === 'function'
        ? anchor.getBoundingClientRect() : null
    } catch { rect = null }
    const x = rect && Number.isFinite(Number(rect.left)) ? Number(rect.left) : 0
    const y = rect && Number.isFinite(Number(rect.bottom)) ? Number(rect.bottom) : 0
    ctxFocusedRef.current = ''
    setCtxMenu({ kind: 'group', groupId: String(groupId), x, y, anchor, rect: rect || null })
  }
  /** 一级分组菜单动作（U65 B3）：只复用既有 order / hidden / goTab 能力 */
  const runGroupMenuAction = (item) => {
    if (!ctxMenu || !item || item.disabled) return
    const g = ctxGroup
    if (!g) return
    const id = item.id
    if (id === 'manage') {
      closeCtxMenu({ restoreFocus: false })
      goTab('personalize', g.id)
      return
    }
    if (id === 'resetOrder') {
      setPrefs((prev) => {
        const cur = prev && prev.order && Array.isArray(prev.order[g.id]) ? prev.order[g.id] : []
        if (!cur.length) return prev
        const order = { ...(prev.order || {}) }
        delete order[g.id]
        return { ...prev, order }
      })
      toast('已重置本组顺序')
      closeCtxMenu({ restoreFocus: true })
      return
    }
    if (id === 'hideGroup') {
      const all = ctxGroupTabs.map(([tid]) => tid).filter((x) => typeof x === 'string')
      const hideable = all.filter((tid) => !PROTECTED_TABS.includes(tid))
      if (!hideable.length) { closeCtxMenu({ restoreFocus: true }); return }
      if (hideable.length === all.length) {
        /** 整组将无可见页（会从导航消失）：先确认，取消零改动 */
        closeCtxMenu({ restoreFocus: false })
        setGroupConfirm({ groupId: g.id, count: hideable.length })
        return
      }
      hideGroupTabs(hideable)
      toast(`已隐藏本组 ${hideable.length} 个页签（保护页保留）；可在个性化页恢复`)
      closeCtxMenu({ restoreFocus: true })
      return
    }
  }
  const runCtxMenuAction = async (item) => {
    if (!ctxMenu || !item || item.disabled) return
    if (ctxMenu.kind === 'group') { runGroupMenuAction(item); return }
    const menu = ctxMenu
    const id = item.id
    const name = ctxLabelOf(menu.tabId)
    if (id === 'refresh') {
      if (leaveGuard.current?.() === false) {
        closeCtxMenu({ restoreFocus: true })
        return
      }
      setRefreshSeq((n) => n + 1)
      closeCtxMenu({ restoreFocus: true })
      return
    }
    if (id === 'up' || id === 'down') {
      const g = ctxGroup
      if (!g) return
      const extIds = (Array.isArray(extPages) ? extPages : [])
        .filter((p) => p && p.id && (navGroupOf(`ext:${p.id}`, extPages)?.id || '') === g.id)
        .map((p) => `ext:${p.id}`)
      const groupIds = g.tabs.concat(extIds)
      setPrefs((prev) => moveTabInGroup(prev, g, groupIds, menu.tabId, id === 'up' ? -1 : 1, pinSet))
      closeCtxMenu({ restoreFocus: true })
      return
    }
    if (id === 'pin' || id === 'unpin') {
      togglePinTab(menu.tabId)
      closeCtxMenu({ restoreFocus: true })
      return
    }
    if (id === 'rename') {
      if (!isRenameableTabId(menu.tabId)) return
      openRenameDialog(menu.tabId, menu.anchor || null)
      return
    }
    if (id === 'hide') {
      if (PROTECTED_TABS.includes(menu.tabId)) return
      setPrefs((prev) => {
        const cur = Array.isArray(prev.hidden) ? prev.hidden : []
        if (cur.includes(menu.tabId)) return prev
        return { ...prev, hidden: [...cur, menu.tabId] }
      })
      toast(`「${name}」已从导航隐藏，Alt+K 还能找到`)
      closeCtxMenu({ restoreFocus: true })
      return
    }
    if (id === 'unhide') {
      setPrefs((prev) => {
        const cur = Array.isArray(prev.hidden) ? prev.hidden : []
        return { ...prev, hidden: cur.filter((x) => x !== menu.tabId) }
      })
      toast(`「${name}」回到导航`)
      closeCtxMenu({ restoreFocus: true })
      return
    }
    if (id === 'copylink' || id === 'opentab') {
      /** 动作时按当前 location 重新拼一次（菜单打开期间地址可能变）；仍只来自白名单 */
      const built = buildPanelLink(menu.tabId, panelLocation())
      if (!built.ok) {
        toast(linkReasonText(built.reason))
        closeCtxMenu({ restoreFocus: true })
        return
      }
      if (id === 'copylink') {
        try {
          await copyPanelLink(built.url, { toast })
        } finally {
          closeCtxMenu({ restoreFocus: true })
        }
        return
      }
      const opened = openPanelLink(built.url, panelWindow(), { toast })
      if (!opened.ok) await copyPanelLink(built.url, { toast })
      closeCtxMenu({ restoreFocus: true })
      return
    }
    if (id === 'personalize') {
      const gid = ctxGroup ? ctxGroup.id : null
      closeCtxMenu({ restoreFocus: false })
      goTab('personalize', gid || undefined)
    }
  }
  const onCtxMenuKeyDown = (e) => {
    if (!e || !ctxMenu) return
    const key = e.key
    if (key === 'Escape') {
      if (typeof e.preventDefault === 'function') e.preventDefault()
      closeCtxMenu({ restoreFocus: true })
      return
    }
    if (key === 'Tab') { closeCtxMenu({ restoreFocus: false }); return }
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return
    const enabled = ctxItems.filter((x) => !x.disabled)
    if (!enabled.length) return
    if (typeof e.preventDefault === 'function') e.preventDefault()
    const curEl = typeof document !== 'undefined' ? document.activeElement : null
    let cur = enabled.findIndex((x) => ctxItemRefs.current[x.id] && ctxItemRefs.current[x.id] === curEl)
    if (cur < 0) cur = enabled.findIndex((x) => x.id === ctxFocusedRef.current)
    let next = 0
    if (key === 'Home') next = 0
    else if (key === 'End') next = enabled.length - 1
    else if (key === 'ArrowDown') next = cur < 0 ? 0 : (cur + 1) % enabled.length
    else next = cur < 0 ? enabled.length - 1 : (cur - 1 + enabled.length) % enabled.length
    ctxFocusedRef.current = enabled[next].id
    const el = ctxItemRefs.current[enabled[next].id]
    if (el && typeof el.focus === 'function') {
      try { el.focus() } catch {}
    }
  }
  /** 仅在菜单打开时挂全局监听；关闭（ctxMenu=null）立即清理，避免常驻监听/循环 */
  useEffect(() => {
    if (!ctxMenu) return
    const menuEl = ctxMenuRef.current
    if (menuEl && Number(menuEl.offsetHeight) > 0 && ctxPos) {
      const p = menuPos(
        ctxMenu.rect || { x: ctxMenu.x, y: ctxMenu.y },
        Number(menuEl.offsetHeight), 184, ctxViewport,
      )
      if (menuEl.style) { menuEl.style.left = `${p.left}px`; menuEl.style.top = `${p.top}px` }
    }
    const first = ctxItems.find((x) => !x.disabled)
    if (first) {
      ctxFocusedRef.current = first.id
      const el = ctxItemRefs.current[first.id]
      if (el && typeof el.focus === 'function') {
        try { el.focus() } catch {}
      }
    }
    const onPointerDown = (ev) => {
      const cur = ctxMenuRef.current
      const t = ev && ev.target
      if (cur && t && (t === cur || (typeof cur.contains === 'function' && cur.contains(t)))) return
      setCtxMenu(null)
    }
    const onDismiss = () => setCtxMenu(null)
    const doc = typeof document !== 'undefined' ? document : null
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('pointerdown', onPointerDown, true)
    }
    const win = typeof window !== 'undefined' ? window : null
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('blur', onDismiss)
      win.addEventListener('resize', onDismiss)
    }
    const scroller = scrollBodyRef.current
    if (scroller && typeof scroller.addEventListener === 'function') {
      scroller.addEventListener('scroll', onDismiss, { passive: true })
    }
    return () => {
      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('pointerdown', onPointerDown, true)
      }
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('blur', onDismiss)
        win.removeEventListener('resize', onDismiss)
      }
      if (scroller && typeof scroller.removeEventListener === 'function') {
        scroller.removeEventListener('scroll', onDismiss)
      }
    }
  }, [ctxMenu])

  /**
   * 根节点的外观：强调色 + 关动效 + 卡片底。
   *
   * 写在 `.roost-root` 的 inline style 上——CSS 里的 `--accent` 与
   * `--roost-card-fill` 读的就是这几个变量（见顶部 CSS）。
   * 变量/类与个性化页实时预览共用 `appearanceVarsOf`（输出与旧值逐字节一致）。
   */
  const accent = accentOf(uiPref.accent)
  const appearance = appearanceVarsOf(uiPref)
  const rootStyle = appearance.style
  /** 扩展页主题快照还要原始 cardFill 串（与旧口径同源，单一公式在 cardFillOf） */
  const cardFill = cardFillOf(uiPref.cardBg).fill
  const finalStyle = Object.keys(rootStyle).length ? rootStyle : undefined
  /** 全透明时连描边和投影也撤掉，否则只剩一圈边框，看着像没透明 */
  const rootClass = ['roost-root', ...appearance.classes].join(' ')

  /**
   * 首次接入向导：新装 / 升级后 `needed=true`，整棵面板树都不挂，
   * 只留全屏向导（照 aurabot `showWizard ? h(Wizard) : null` 的做法）。
   * 这样老配置在没重新接入前不会给人一种「一切正常」的错觉。
   * 跳过后后端仍返回 needed=false，但概览页会把未接入状态一直显示着。
   */
  if (st?.wizard?.needed) {
    return h('div', { className: rootClass, style: finalStyle, ref: rootRef },
      h(SetupWizard, {
        st,
        toast,
        onDone: loadStatus,
        reload: loadStatus,
      }),
    )
  }

    /**
     * 重命名弹窗（U65 B2）：菜单 rename 与个性化页「改名」按钮共用。
     * 遮罩 z-index 100 高于右键菜单（90）；点击遮罩 / Esc 取消；Enter 保存。
     */
  const renameDialogView = renameTarget
      ? (() => {
          const def = renameTarget.defaultLabel || defaultTabName(renameTarget.tabId)
          const hasCustom = hasCustomTabLabel(renameTarget.tabId, def, tabLabels)
          const count = [...renameDraft].length
          return h('div', {
            className: 'cap-modal',
            style: { zIndex: 100 },
            onClick: () => closeRenameDialog(true),
          },
            h('div', {
              className: 'cap-modal-b',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-labelledby': 'roost-rename-title',
              style: { width: 'min(420px,100%)' },
              onClick: (e) => { if (e && typeof e.stopPropagation === 'function') e.stopPropagation() },
              onKeyDown: onRenameDialogKeyDown,
            },
              h('div', { className: 'cap-modal-h' },
                h('span', { className: 't', id: 'roost-rename-title' }, '重命名页签')),
              h('div', { className: 'cap-modal-c' },
                h('div', { className: 'roost-note', style: { marginBottom: 8 } },
                  '仅改导航显示名，不改路由与功能；留空/恢复默认'),
                h('input', {
                  ref: renameInputRef,
                  className: 'roost-input',
                  autoFocus: true,
                  value: renameDraft,
                  'aria-label': '页签显示名',
                  placeholder: '留空保存 = 恢复默认',
                  onFocus: (e) => {
                    try {
                      if (e && e.target && typeof e.target.select === 'function') e.target.select()
                    } catch { /* 选中失败可手动选 */ }
                  },
                  onChange: (e) => {
                    setRenameDraft(e && e.target ? String(e.target.value ?? '') : '')
                    if (renameError) setRenameError('')
                  },
                }),
                h('div', {
                  style: {
                    display: 'flex', justifyContent: 'space-between', gap: 8,
                    marginTop: 8, alignItems: 'center', minHeight: 18,
                  },
                },
                  h('span', { className: 'roost-muted', style: { fontSize: 11.5 } }, `${count}/12`),
                  renameError
                    ? h('span', {
                        role: 'alert',
                        style: { color: 'var(--bad, #f85149)', fontSize: 11.5 },
                      }, renameError)
                    : null)),
              h('div', {
                className: 'cap-modal-s',
                style: {
                  display: 'flex', gap: 8, justifyContent: 'flex-end',
                  borderBottom: 0, borderTop: '1px solid var(--line-soft)',
                },
              },
                h('button', {
                  type: 'button', className: 'roost-btn',
                  onClick: () => closeRenameDialog(true),
                }, '取消'),
                h('button', {
                  type: 'button', className: 'roost-btn',
                  disabled: !hasCustom,
                  onClick: () => applyRename(''),
                }, '恢复默认'),
                h('button', {
                  type: 'button', className: 'roost-primary',
                  onClick: () => applyRename(renameDraft),
                }, '保存'))))
        })()
    : null

  return h('div', { className: rootClass, style: finalStyle, ref: rootRef },
    h('div', { className: 'roost-head' },
      h('div', { className: 'roost-head-inner' },
      /**
       * 标题行：左边标题，右边两个开关。
       *
       * 删掉的两块是死信息（2026-11-18）：`:17321` 端口徽章读的是
       * `st.actualPort || st.port`，概览页早已改成看外接协议连接状态
       * （连没连上、seq 有没有推进），端口对不对得上不再是问题；
       * 「通道 roost」更是恒定值——只剩这一种通道了。
       */
      h('div', { className: 'roost-head-row' },
        h('div', { className: 'roost-title-lg' }, 'Roost'),
        /**
         * 右侧一组：问题反馈 + 竖线 + 两个总开关（2026-11-27）。
         *
         * 按钮**不依赖 `featOn`**：读不到开关状态时（`featOn` 为 null）
         * 恰恰最可能需要求助——面板半死不活时正是它该在的时候。
         */
        h('div', { className: 'roost-head-right' },
          h('button', {
            type: 'button', className: 'roost-head-help',
            title: '常见问题、日志在哪、提 issue、反馈群',
            onClick: () => setSupportOpen(true),
          },
            h('svg', {
              width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none',
              stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round',
              'aria-hidden': 'true',
            },
              h('circle', { cx: 12, cy: 12, r: 9 }),
              h('path', { d: 'M9.4 9a2.6 2.6 0 1 1 3.7 2.4c-.7.4-1.1 1-1.1 1.8v.3' }),
              h('path', { d: 'M12 17h.01' })),
            h('span', null, '问题反馈')),
          h('span', { className: 'roost-head-sep', 'aria-hidden': 'true' }),
          /**
           * 快速开关：页头改了**立刻生效**（不走「保存设置」）。
           * `featOn` 为 null 时整块不渲染——宁可晚半秒出现，也不要先显示
           * 一个默认开着、实际关着的开关。
           */
          featOn ? h('div', { className: 'roost-head-quick' },
            [
              ['botEnabled', '总开关', '关掉后一条消息都不接，定时行为全停'],
              ['dryRun', '试运行', '照常回、照常记，只是不真的发到 QQ'],
            ].map(([id, label, hint]) => h('label', {
              key: id, className: 'roost-head-q', title: `${hint}（改完立刻生效）`,
            },
              h('span', null, label),
              h('button', {
                type: 'button', className: 'roost-switch', role: 'switch',
                'aria-checked': featOn[id] ? 'true' : 'false',
                'aria-label': label,
                'data-on': featOn[id] ? '1' : '0',
                title: hint,
                onClick: () => {
                  if (id === 'dryRun' && !featOn[id]) setDryRunConfirm(true)
                  else toggleHeadFeat(id, !featOn[id])
                },
              }),
            )),
          ) : null,
        ),
      ),
      h('div', { className: 'roost-note roost-sub' }, 'QQ 消息从这里交给 DSH 会话回答。'),
      /** 关着时给一句提示：否则下面所有开关都「改了没反应」，看不出为什么 */
      featOn && featOn.botEnabled === false
        ? h('div', { className: 'roost-note roost-sub' }, '总开关关着：消息不接、她也不主动开口，下面的设置暂时不生效。')
        : null,

      h('div', { className: 'roost-nav' },
        h('div', { className: 'roost-nav-row' },
        h('div', {
          className: 'roost-nav-top',
          role: 'tablist',
          'aria-label': 'Roost 功能分组',
          /* 行内再写一次 wrap：页签条的溢出行为是硬约束（见测试），
             不能只靠类名——将来有人改 CSS 时这一条还在 */
          style: { display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap', padding: '6px 0 0' },
        },
          visibleGroups.map((g) => {
            const on = curGroup && curGroup.id === g.id
            /** 悬浮提示把组内页面列出来：只看「能力」猜不到里面有扩展。
                顺序与点进去后二级行一致，否则提示里看到的和实际的不一样 */
            const names = tabsOfGroup(g)
              .map(([, label]) => label)
              .join(' · ')
            return h('button', {
              key: g.id, type: 'button',
              className: 'roost-grp',
              role: 'tab',
              tabIndex: g === groupEntry ? 0 : -1,
              'aria-controls': 'roost-active-page',
              'aria-selected': on ? 'true' : 'false',
              'data-on': on ? '1' : '0',
              title: names,
              onClick: () => openGroup(g),
              /** U65 B3：一级分组右键 / 键盘菜单（管理本组 / 重置顺序 / 隐藏本组） */
              onContextMenu: (e) => onGroupCtxMenu(e, g.id),
              onKeyDown: (e) => focusSiblingTab(e) || onGroupMenuKey(e, g.id),
            }, navIcon(g.icon), h('span', null, g.label))
          })),
          /** 查找入口在一级那一行的最右：和分组同级，但不参与分组高亮 */
          h('button', {
            key: '__search', type: 'button', className: 'roost-nav-search',
            title: '查找设置项、配置段或页面（Alt+K）',
            'aria-label': '查找设置',
            onClick: () => setPalette((p) => ({ open: !p.open, q: '', idx: 0, filter: 'all' })),
          },
            navIcon('M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.5 15.5 20 20'),
            h('span', null, '查找'),
            h('kbd', null, 'Alt+K')),
        ),
        /** 二级只在该组超过一页时出现：概览单独成组，不该留一条空的二级行。 */
        groupTabs.length > 1
          ? h('div', {
              className: 'roost-nav-sub', role: 'tablist', 'aria-label': curGroup.label,
              /* 与一级组那排同一条硬约束：只换行、不 overflow。写 inline 是为了
                 将来有人改 CSS 时这条还在（2026-11-06 踩过竖滚动条） */
              style: { flexWrap: 'wrap' },
            },
              groupTabs.map(([id, label]) => h('button', {
                key: id, type: 'button',
                className: 'roost-tab',
                role: 'tab',
                tabIndex: id === tabEntry ? 0 : -1,
                'aria-controls': 'roost-active-page',
                'aria-selected': activeTab === id ? 'true' : 'false',
                'data-on': activeTab === id ? '1' : '0',
                /** U65 B3 固定到组顶：仅 CSS 圆点指示，不新增可见文本（保严格文本断言） */
                'data-pin': pinSet.has(id) ? '1' : undefined,
                ...(curGroup.id === 'system' && SYSTEM_SEG[id]
                  ? {
                      style: { marginLeft: 10, paddingLeft: 10, borderLeft: '1px solid var(--line-soft)' },
                      title: '这一段：' + SYSTEM_SEG[id],
                    }
                  : {}),
                /** 已经是这一页就别再点一次：老深链（ch-message）归一化后
                    高亮的是 ch-api，重复点击会重挂组件、把段重置回第一段 */
                onClick: () => { if (activeTab !== id) setTab(id) },
                /** 右键 / 菜单键：二级页签才挂页签菜单；一级 .roost-grp 挂分组菜单 */
                onContextMenu: (e) => onNavCtxMenu(e, id),
                onKeyDown: (e) => focusSiblingTab(e) || onNavMenuKey(e, id),
              }, label)))
          : null,
        /** 隐藏页标记放两个 tablist 外面：tablist 的 owned element 必须是 role=tab，
            放外面既能保住 aria-current 的读屏语义，也不破坏 tablist 结构。 */
        /**
         * 当前位置标记：隐藏页（context/setup）与**被藏起来的正式页**共用。
         * 深链或 Alt+K 打开一个藏起来的页时，正文照常渲染、一级组照常高亮，
         * 只在这里补一个不可点的「当前页」标记——不然用户会以为导航坏了。
         */
        HIDDEN_TABS.includes(tab) || hiddenIds.has(tab)
          ? h('div', { className: 'roost-nav-sub' },
              h('span', {
                className: 'roost-nav-current', 'aria-current': 'page',
                /** 隐藏页当前位置标记也能右键/键盘开菜单（隐藏的正式页给「恢复显示」） */
                tabIndex: 0,
                onContextMenu: (e) => onNavCtxMenu(e, tab),
                onKeyDown: (e) => onNavMenuKey(e, tab),
              },
                ({ context: '上下文', setup: '接入' })[tab]
                || tabDisplay(tab)
                  + (hiddenIds.has(tab) ? '（已隐藏）' : '')))
          : null,
        ),
      ),
    ),

    /**
     * A11（第二轮对照）：面板级边界之外，再给正文包一层「按页」的边界。
     * key 带 tab —— 上一页崩过，切到别的页会重新挂载，不会卡在报错块里。
     * 只包正文：侧栏导航留着，单页渲染异常时还能点去别的页。
     * 假 React（渲染测试）下 RenderBoundary 降级成直通，结构不变。
     */
    h('div', {
      className: 'roost-scroll-body roost-fade' + (pageModal ? ' is-locked' : ''),
      role: 'tabpanel', tabIndex: 0, id: 'roost-active-page',
      'aria-label': tabDisplay(activeTab, tabNameOf(activeTab)) || '当前页面',
      /** 刷新此页只改 key（`tab:seq`）：同级整块重新挂载，tab 本身不变 */
      key: refreshSeq > 0 ? `${tab}:${refreshSeq}` : tab,
      ref: scrollBodyRef,
    },
      h(RenderBoundary, { key: 'tab:' + tab },
        h('div', { className: 'roost-body-inner' + (['overview', 'memory', 'people'].includes(tab) ? ' is-data-view' : '') },
        tab !== 'config' && CONFIG_TABS.has(tab) && !config && configError
          ? resourceNotice('配置', configError, retryConfig) : null,
        CHANNEL_CHAT_TABS.has(activeTab) && chatsErr
          ? resourceNotice('会话列表', chatsErr, () => once('chats', loadChats)) : null,
        tab === 'overview' ? h(OverviewTab, { st, setupSt, statusErr, toast, reload: loadStatus, busy, run, onGo: goTab, logs, logError, logBusy, refreshLogs }) : null,
      /**
       * 设置总览（2026-11-26）：开关现状 + 三级跳转。
       * 只有「运行」两个总闸在这里可写，其余都在各功能页。
       */
      tab === 'summary' ? h(SummaryTab, {
        feat: capFeat, quick, toast, reload: loadFeatOnly, busy, onGo: goTab,
      }) : null,
      /** 个性化：偏好状态在 RoostPage（`uiPref` / `pinned`），这里只传下去；改名共用同一弹窗 */
      tab === 'personalize' ? h(PersonalizeTab, {
        uiPref, setPrefs, toast, extPages, rootRef, tabLabels,
        onRename: (id, anchor) => openRenameDialog(id, anchor),
        pinned, onTogglePin: togglePinTab,
        initialGroup: tabHint && tabHint.tab === 'personalize' ? tabHint.sub : null,
      }) : null,
      tab === 'setup' ? h(SetupTab, { st: setupSt, reload: loadStatus, toast, busy, run, reg, onSaved: loadSetupMeta, saveCfg: saveSetup }) : null,
      /** A6：接入提成正门；隐藏页 setup 与 ?tab=setup 深链原样保留，两边同一份内容 */
      tab === 'connect'
        ? h('div', null,
            h('div', { className: 'roost-note', style: { marginBottom: 8 } },
              '这页是接入的正门：装没装、凭证、在不在跑、组件版本都在这儿。老链接 ?tab=setup 打开的是同一份内容，两边都留着。'),
            h(SetupTab, { st: setupSt, reload: loadStatus, toast, busy, run, reg, onSaved: loadSetupMeta, saveCfg: saveSetup }))
        : null,
      /** A6：安全防护独立页；5.14 起开关可写（深合并到同一个 security 段） */
      tab === 'security' ? h(SecurityTab, {
        config, saveCfg, toast, setTab, feat: capFeat, reloadCaps: loadCaps, quick, busy,
      }) : null,
      /** 065 · S3：订阅中心只读看板（来源 / 功能 / 投递目标） */
      tab === 'subscriptions' ? h(SubscriptionsTab, {}) : null,
      tab === 'her'
        ? h(HerTab, {
            config,
            personas: her?.personas ?? null,
            mem, chats, onPickChat: pickChat, toast, save: saveCfg, reload: loadHer, quick,
            /** 011：目标选择器的失败态 / 当前机器人身份与在线态（复用 /status 与 /setup） */
            chatsErr, setupSt, status: st,
            /** 2026-11-26：`personaCommand` 开关从权限页搬来 */
            feat: capFeat, reloadCaps: loadCaps, busy,
          })
        : null,
      /**
       * 聊天页（2026-11-26）：开关数据复用 `capFeat`（`features.get` 一次下发），
       * 不再单独请求——同一份数据在两个页面各拉一次会出现「这边开了那边没变」。
       */
      tab === 'talk' ? h(TalkTab, {
        feat: capFeat, quick, toast, reload: loadCaps, busy, setTab, config, saveCfg,
        /** 三级跳转：从权限页 / 概览点「说话方式」直达 say 页签 */
        subHint: tabHint && tabHint.tab === 'talk' ? tabHint.sub : null,
      }) : null,
      tab === 'caps' ? h(CapsTab, {
        caps, preview: capPreview, chats: capChats, feat: capFeat,
        retention: capRetention, quota: capQuota, toast, reload: loadCaps, quick, busy,
        /** 2.8 名单要读 config.awake.groups / 写回整份，还要展示框架侧主人状态 */
        config, saveCfg, setupSt, setTab, goTab,
        /** 171 B3：/status 的 additive toolLoader 字段（已加载组 / 估算节省） */
        toolLoader: st?.toolLoader,
      }) : null,
      tab === 'ext' ? h(ExtTab, {
        quick, toast, extPages, setTab, reloadExtPages,
        feat: capFeat, reloadCaps: loadCaps, busy,
      }) : null,
      tab === 'ext-market' ? h(ExtMarketTab, { toast, reloadExtPages }) : null,
      tab === 'ext-api' ? h(ExtApiTab, { toast }) : null,
      /** U56：指令管理页（宿主 + 扩展聊天指令的别名/禁用/冷却/权限覆盖） */
      tab === 'commands' ? h(CommandsTab, { toast }) : null,
      /** U55 批 3：插件过滤页（自然语言生成 → 框架校验 → dry-run → 确认启用） */
      tab === 'plugin-filters' ? h(PluginFiltersTab, { toast }) : null,
      /** 6.1：扩展声明的页面。tab key 形如 `ext:<id>`，不在静态 TABS 里 */
      String(tab).startsWith('ext:')
        ? h(ExtUiPage, {
            id: String(tab).slice(4), toast,
            /**
             * 扩展页面跟随主题：把解析后的强调色/卡片底 + 宿主 `--dsw-alias-*`
             * 令牌快照递过去（`host` 预设去读宿主实际值，空则回退安全默认色）。
             */
            themeVars: uiPref.extTheme === true ? extThemeVarsOf(accent, cardFill) : null,
          })
        : null,
      /**
       * 记忆页（2026-11-26）：12 个开关 + 旧记忆淡出的 dry-run 从权限页搬来，
       * 与 `mem` 同一份页面、各拉各的数据（`loadCaps` 提供 features.get / features.preview）。
       */
      tab === 'memory' ? h(MemoryTab, {
        mem, toast, reload: loadMemory, quick, busy, onPickChat: pickChat, setTab, config, saveCfg,
        feat: capFeat, retention: capRetention, reloadCaps: loadCaps,
        /** 权限页指路牌 / 设置总览可以直达某一段（开关与概览 / 认知 / 事实 / 召回） */
        subHint: tabHint && tabHint.tab === 'memory' ? tabHint.sub : null,
      }) : null,
      /** 2.3：与记忆页并列的两个入口，同一份 mem，不复制状态 */
      tab === 'people' ? h(PeopleTab, {
        mem, toast, reload: loadMemory, quick, busy, setTab,
        feat: capFeat, reloadCaps: loadCaps,
      }) : null,
      tab === 'backup' ? h(BackupTab, { mem, toast, reload: loadMemory, quick, busy, setTab, config, saveCfg }) : null,
      /** 031：只读翻日记库（表清单 / 筛选 / 分页 / 导出 CSV） */
      tab === 'db' ? h(DbTab, { toast }) : null,
      /** 2026-11-12 新增：心情从「主动搭话」拆出，表达/模型从「设置」拆出 */
      tab === 'mood' ? h(MoodTab, {
        mood: her?.mood ?? null, reloadMood: loadHer, toast, quick, config, saveCfg,
        feat: capFeat, reloadCaps: loadCaps, busy,
      }) : null,
      tab === 'express'
        ? h(ExpressTab, {
            config, stickers: her?.stickers ?? null,
            saveCfg, toast, reload: loadHer, part: 'voice',
            /** 2026-11-26：语音条总开关从权限页搬来 */
            feat: capFeat, reloadCaps: loadCaps, quick, busy,
          })
        : null,
      /** 表情包：从「表达」里拆出来的那一半（2026-11-13），tab key 新增，不动老的 */
      tab === 'stickers'
        ? h(ExpressTab, {
            config, stickers: her?.stickers ?? null,
            saveCfg, toast, reload: loadHer, part: 'sticker',
          })
        : null,
      /**
       * 梗库：全局词条（命中才注入）。和「图库」「语音」并列放在「表达」组里：
       * 它们回答的是同一个问题——她怎么听懂、怎么说话。
       */
      tab === 'memes' ? h(MemesTab, { toast }) : null,
      tab === 'about' ? h(AboutTab, { toast }) : null,
      tab === 'model'
        /** 视觉能力那一行要读写 config，所以把 config / saveCfg 一起给过去；011 加会话选项 */
        ? h(ModelTab, { toast, currentChatId: mem?.chatId || '', config, saveCfg, chats, chatsErr, setupSt, status: st })
        : null,
      /** 功能包：宿主自己的可选依赖（图片处理/转码），装哪、装没装、能不能卸都在这儿 */
      tab === 'deps' ? h(DepsTab, { toast, quick, setTab }) : null,
      tab === 'update' ? h(UpdateTab, { toast }) : null,
      /** 5.7：模拟测试页——只调纯函数接口，一条都不真发 */
      tab === 'sim' ? h(SimTab, { toast }) : null,
      tab === 'awake'
        ? h(AwakeTab, {
            aw, mem, sp, chats,
            toast, reload: loadAwake, reloadSp: loadAwake, busy, quick,
            /** 4.6 互动召回的开关要读写 config.wakeup */
            config, saveCfg,
            /** 2026-11-26：`speakUp` / `awake` 总开关从权限页搬来 */
            feat: capFeat, reloadCaps: loadCaps,
            /** 三级跳转：总开关 / 排期与机会 / 小动作 / 出站与试跑 */
            subHint: tabHint && tabHint.tab === 'awake' ? tabHint.sub : null,
          })
        : null,
      /** 自驱引擎独立页：与主动搭话分开，默认全关的日常不占主动页位置 */
      tab === 'autotelic'
        ? h('div', { className: 'roost-page' },
            h('div', { className: 'roost-note', style: { marginBottom: 10 } },
              '这是她自己的时间：默认全关，开了也默认只能想、不能动手。'
              + '与「主动搭话」是两件事——那边是她来找你说话，这边是她自己琢磨事。'),
            h(AutotelicCard, { toast, config, saveCfg }))
        : null,
      tab === 'context'
        /** 老 key 单独进来时复用排障页的分区外观，别出现「同一块两套皮」 */
        ? h('div', { className: 'roost-diag-part' },
            h('div', { className: 'roost-diag-h' }, '上下文 · 手动刷新'),
            /** 2.6 A10：两处都留着，只把「谁正门」说清，别让人猜该在哪页动手 */
            h('div', { className: 'roost-note', style: { marginBottom: 8 } },
              '这页是老链接 ?tab=context 的落脚点，内容一直保留。日常查问题请去「排障」页——那边连日志一起看；这里只单看上下文。'),
            h(ContextTab, {
              ctxInfo, mind, usageInfo, stickers: her?.stickers ?? null,
              toast, reload: loadCtx, busy,
            }))
        : null,
      /** 「身份」：QQ 会话 ↔ DSH 会话的映射，现在有自己的页签，不再套一层「手动刷新」 */
      tab === 'chats' ? h(ChatsTab, { chats, reload: loadChats, toast }) : null,
      /** 群聊策略：四个页签；默认页 01–08 按功能常用程度排，09 单群覆写、10 决策链 */
      tab === 'groupchat'
        ? h(GroupChatTab, {
          config, saveCfg, saveAll, toast, setTab, chats, decisions, loadDecisions,
          /** 权限页「引用 / 撤回」直达「所有群默认」页签 */
          subHint: tabHint && tabHint.tab === 'groupchat' ? tabHint.sub : null,
        })
        : null,
      /** 群管：禁言 / 踢人 / 入群审批。协议侧 group.* 是 message scope，装了就能用 */
      tab === 'groupadmin' ? h(GroupAdminTab, { chats, toast }) : null,
      /* 频道：总览 / 策略 / 接口 / 排障。老 key（ch-message 等）落到接口页并选中对应段 */
      tab === 'ch-home' ? h(ChannelHomeTab, { config, saveCfg, toast, chats, setTab }) : null,
      tab === 'ch-policy'
        ? h(ChannelPolicyTab, { config, saveCfg, saveAll, toast, setTab, chats })
        : null,
      activeTab === 'ch-api'
        ? h(ChannelApiTab, {
            toast,
            chats,
            initialSection: LEGACY_CH_TABS[tab] || 'channels',
          })
        : null,
      tab === 'ch-diag' ? h(ChannelDiagTab, {}) : null,
      /** 发帖：开关 + 排期 + 版块 + 预览 + 历史。体检条在页顶，不挡操作 */
      tab === 'ch-post' ? h(ChannelPostTab, { chats, toast, setTab }) : null,
      /** 人设 → 资料：她的名字 / 简介 / 头像 / 菜单，以及她能不能自己改 */
      tab === 'profile' ? h(ProfileTab, { toast }) : null,
      /** 机器人身份：菜单 / 指令面板这条合规链，和开发者后台那套分开 */
      tab === 'bot-self' ? h(SelfConfigTab, { toast }) : null,
      tab === 'account' ? h(AccountTab, { toast }) : null,
      tab === 'config'
        ? h('div', null,
            config
              ? h(ConfigTab, {
                  config, save: saveAll, saveCfg, toast,
                  stickers: her?.stickers ?? null, setupSt, reload: loadHer,
                  currentChatId: mem?.chatId || '', setTab,
                  searchJump: configJump, leaveGuard,
                })
              : resourceNotice('配置', configError, retryConfig),
            h(Sec, { title: '危险操作' },
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 } },
                h('button', {
                  type: 'button', className: 'roost-btn',
                  onClick: () => { setTab('account'); toast('已切到「账号迁移」，绑定与一键改写都在那一页') },
                }, '账号迁移…'),
                h('button', {
                  type: 'button', className: 'roost-btn',
                  /** A8：不写编号。插卡后编号会漂，写了就又变成「指错路」 */
                  onClick: () => { setTab('memory'); toast('已切到「记忆」，清空在最后一张「清空」卡') },
                }, '清空记忆…'),
                h('button', {
                  type: 'button', className: 'roost-btn',
                  onClick: () => { setTab('her'); toast('已切到「人格」，批量删除在「整理」') },
                }, '整理人格…'),
                h('button', {
                  type: 'button', className: 'roost-btn',
                  onClick: () => { setTab('ext'); toast('已切到「扩展」，清空在「已装扩展」底部') },
                }, '清空扩展记忆…'),
                h('button', {
                  type: 'button', className: 'roost-btn',
                  onClick: () => { setTab('mood'); toast('已切到「心情」，清空历史在「变化记录」那张卡') },
                }, '清空心情历史…'),
              ),
            ),
          )
        : null,
      tab === 'logs'
        ? h('div', { className: 'roost-diag' },
            h(AuditPanel, { quick }),
            h(LogsTab, {
            logs, logError, logBusy,
            auto: logAuto,
            onToggleAuto: (v) => {
              setLogAuto(v)
              try { localStorage.setItem('roost.logs.auto', v ? '1' : '0') } catch {}
            },
            onReload: refreshLogs,
            }),
            h('div', { className: 'roost-diag-part' },
              h('div', { className: 'roost-diag-h' }, '上下文 · 手动刷新'),
              /** 2.6 A10：排障页是正门；旧深链仍在，不删也不藏 */
              h('div', { className: 'roost-note', style: { marginBottom: 8 } },
                '这一页是查问题的正门：先看日志，再看上下文。老链接 ?tab=context 仍能单独打开上下文，两边内容一模一样。'),
              h(ContextTab, {
                ctxInfo, mind, usageInfo, stickers: her?.stickers ?? null,
                toast, reload: loadCtx, busy, numbered: false,
              })),
            /**
             * 2026-11-12：「会话」那块拿掉了。它现在有独立的「身份」页，
             * 排障页再渲染一遍等于同一个清单两个入口——用户得先判断在哪页动手。
             */
          )
        : null,
      ),
      ),
    ),

    renameDialogView, // 重命名弹窗（仅展开时渲染）

    /**
     * 导航右键菜单（U65-1 二级页签 / U65 B3 固定与一级分组）：挂在根节点层、
     * 与页头/正文平级，不进 `.roost-scroll-body`（避免 overflow 裁切与 fixed
     * 包含块问题）。项角色只用 menuitem，绝不用 role=tab（不污染导航 tab
     * 遍历/读屏语义）。`aria-label` 随 kind 区分「页签操作」/「分组操作」。
     */
    ctxMenu && ctxPos
      ? h('div', {
          key: 'roost-ctx-menu',
          className: 'roost-ctx-menu',
          role: 'menu',
          'aria-label': ctxIsGroup ? '分组操作' : '页签操作',
          ref: (el) => { ctxMenuRef.current = el },
          style: { left: `${ctxPos.left}px`, top: `${ctxPos.top}px` },
          onKeyDown: onCtxMenuKeyDown,
          onContextMenu: (e) => {
            if (e && typeof e.preventDefault === 'function') e.preventDefault()
          },
          /** 菜单内部点击/阻止冒泡：避免触发外面「点空白处关闭」的监听 */
          onClick: (e) => {
            if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
          },
        },
          ctxItems.map((item) => h('button', {
            key: item.id,
            type: 'button',
            role: 'menuitem',
            className: 'roost-ctx-item',
            'data-action': item.id,
            /** 不用原生 disabled（读屏要能读到 title 的原因），用 aria-disabled + 跳过焦点 */
            'aria-disabled': item.disabled ? 'true' : undefined,
            tabIndex: item.disabled ? -1 : 0,
            title: item.id === 'refresh'
              ? '重新挂载本页（读取最新数据；页内未保存的输入会丢失）'
              : (item.disabled ? item.reason : (item.hint || item.label)),
            ref: (el) => {
              if (el) ctxItemRefs.current[item.id] = el
              else delete ctxItemRefs.current[item.id]
            },
            onFocus: () => { ctxFocusedRef.current = item.id },
            onClick: () => runCtxMenuAction(item),
          }, item.label)))
      : null,

    /**
     * 提示条固定在底部。
     *
     * 之前是普通 div 放在内容最后——「接入」页很长，点了第 5 步的按钮，
     * 提示出现在屏幕外，看起来就是「点了没反应」。
     */
    pageModal === 'setup'
      ? h(PageModal, { title: '首次接入 / 组件版本', onClose: () => setPageModal(null) },
          h(SetupTab, { st: setupSt, reload: loadStatus, toast, busy, run, reg, onSaved: loadSetupMeta, saveCfg: saveSetup }))
      : null,

    /**
     * 问题反馈（2026-11-27）。
     *
     * 跳转（去排障页）要**先关弹窗再跳**：遮罩留着会盖住新页面，
     * 看起来就像「点了没反应」。
     */
    supportOpen
      ? h(SupportModal, {
          toast,
          onClose: () => setSupportOpen(false),
          onGo: (id) => { setSupportOpen(false); goTab(id) },
        })
      : null,

    dryRunConfirm
      ? h(ConfirmModal, {
          title: '打开试运行？',
          message: '打开后她照常回复和记录，但不会再真的发送消息到 QQ。确认要打开吗？',
          confirmText: '打开试运行',
          onClose: () => setDryRunConfirm(false),
          onConfirm: async () => {
            setDryRunConfirm(false)
            await toggleHeadFeat('dryRun', true, true)
          },
        })
      : null,

    /** U65 B3 整组隐藏确认：只有隐藏后本组将无可见页（会从导航消失）才弹 */
    groupConfirm
      ? h(ConfirmModal, {
          title: '隐藏整组页签？',
          message: `隐藏后本组将从导航消失，可在 概览 → 个性化 里恢复。本组将隐藏 ${groupConfirm.count} 个非保护页签；保护页不受影响。`,
          confirmText: '隐藏本组',
          danger: true,
          onClose: () => setGroupConfirm(null),
          onConfirm: () => {
            const g = NAV_GROUPS.find((x) => x.id === groupConfirm.groupId) || null
            const ids = g
              ? tabsOfGroup(g).map(([id]) => id).filter((id) => !PROTECTED_TABS.includes(id))
              : []
            setGroupConfirm(null)
            if (!ids.length) return
            hideGroupTabs(ids)
            toast(`已隐藏本组 ${ids.length} 个页签（保护页保留）；可在个性化页恢复`)
          },
        })
      : null,

    /**
     * 查找弹窗。沿用 .cap-modal 遮罩（固定层、点外部关闭、锁底层滚动），
     * z-index 压过普通弹窗、低于 toast。结果按「设置项 / 配置段 / 页面」
     * 分组，行序仍按匹配得分；↑↓ 用的是展平后的全局下标。
     */
    palette.open
      ? (() => {
          const list = paletteList()
          const close = () => setPalette({ open: false, q: '', idx: 0, filter: 'all' })
          const kinds = [['feature', '功能开关'], ['row', '具体设置'], ['section', '配置段'], ['page', '页面']]
          const row = (x, i) => h('button', {
            key: x.id, type: 'button',
            style: {
              display: 'flex', width: '100%', alignItems: 'center', gap: 10,
              padding: '8px 10px', marginBottom: 4, borderRadius: 8, cursor: 'pointer',
              border: '1px solid ' + (i === palette.idx ? 'var(--accent)' : 'transparent'),
              background: i === palette.idx ? 'var(--hover)' : 'transparent',
              color: 'inherit', font: 'inherit', textAlign: 'left',
            },
            onMouseEnter: () => setPalette((p) => (p.idx === i ? p : { ...p, idx: i })),
            onClick: () => applySearchPick(x),
          },
            h('span', { style: { flex: '1 1 auto', minWidth: 0 } },
              h('span', { style: { display: 'block', fontSize: 13 } }, highlightText(x.label, palette.q)),
              x.desc
                ? h('span', {
                    className: 'roost-muted',
                    style: { display: 'block', fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                  }, x.desc)
                : null,
              x.breadcrumb
                ? h('span', { className: 'roost-muted', style: { display: 'block', fontSize: 10.5 } }, x.breadcrumb)
                : null),
            x.kind === 'feature' && x.action === 'toggle' && x.state !== null
              ? h('span', {
                  style: {
                    flex: '0 0 auto', fontSize: 10.5, padding: '2px 7px', borderRadius: 999,
                    border: '1px solid var(--line-soft)',
                  },
                }, x.state ? '开' : '关')
              : null,
            h('span', { className: 'roost-muted', style: { flex: '0 0 auto', fontSize: 10.5 } },
              x.action === 'toggle' ? '回车切换'
                : x.action === 'focus' ? '定位控件'
                  : x.action === 'section' ? '定位配置' : '跳转'))
          return h('div', {
            className: 'cap-modal', style: { zIndex: 2147483100, alignItems: 'flex-start' },
            onClick: close,
          },
            h('div', {
              className: 'cap-modal-b',
              style: { width: 'min(640px,100%)', marginTop: 80 },
              onClick: (e) => e.stopPropagation(),
            },
              h('div', { className: 'cap-modal-h' },
                h('span', { className: 't' }, '查找设置'),
                h('span', { className: 'roost-muted', style: { fontSize: 11 } }, `共 ${list.length} 条`)),
              h('div', { className: 'cap-modal-s' },
                h('input', {
                  className: 'roost-input', autoFocus: true,
                  placeholder: '搜设置项 / 配置段 / 页面，比如「分段」「召回参数」',
                  value: palette.q,
                  onChange: (e) => setPalette({ open: true, q: e.target.value, idx: 0, filter: palette.filter }),
                }),
                h('div', { style: { display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' } },
                  [['all', '全部'], ['item', '设置项'], ['section', '配置段'], ['page', '页面']].map(([k, label]) =>
                    h('button', {
                      key: k, type: 'button', className: 'roost-chip',
                      'data-on': palette.filter === k ? '1' : '0',
                      style: { fontSize: 11, opacity: palette.filter === k ? 1 : 0.65 },
                      onClick: () => setPalette({ open: true, q: palette.q, idx: 0, filter: k }),
                    }, label)))),
              h('div', { className: 'cap-modal-c', style: { maxHeight: 380 } },
                list.length === 0
                  ? h('div', { className: 'roost-muted', style: { fontSize: 12, padding: '8px 4px' } },
                      palette.q ? '没找到匹配的设置项' : '输入关键词开始查找')
                  : kinds.map(([kind, title]) => {
                      const rows = list
                        .map((x, i) => ({ x, i }))
                        .filter(({ x }) => x.kind === kind)
                      if (!rows.length) return null
                      return h('div', { key: kind },
                        h('div', {
                          className: 'roost-muted',
                          style: { fontSize: 11, margin: '6px 2px 4px' },
                        }, title),
                        rows.map(({ x, i }) => row(x, i)))
                    })),
              h('div', { className: 'roost-muted', style: { fontSize: 11, padding: '8px 16px' } },
                '↑↓ 选择 · Enter 执行 · Esc 关闭；布尔开关直接切换，行级项跳过去高亮。'),
            ))
        })()
      : null,

    toastMsg
      ? h('div', {
          role: 'status', 'aria-live': 'polite',
          style: {
            position: 'fixed', left: '50%', bottom: 30, transform: 'translateX(-50%)',
            zIndex: 2147483000, maxWidth: 520, padding: '10px 18px',
            borderRadius: 9, border: '1px solid var(--line)',
            background: 'var(--dsw-alias-toast-bg, var(--surface))',
            color: 'var(--dsw-alias-toast-label, inherit)',
            boxShadow: '0 8px 28px rgba(0,0,0,.28)', fontSize: 13, lineHeight: 1.5,
          },
        }, toastMsg)
      : null,
  )
}

export { RoostPage }
