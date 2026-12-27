// 导入顺序就是工厂内的初始化顺序。无需在入口直接引用的模块也要登记。
import { PANEL_ID, h, inject } from './modules/runtime.mjs'
import './modules/requests.mjs'
import './modules/resources.mjs'
import './modules/format.mjs'
import './modules/styles.mjs'
import { Dropdown, dropdownPos } from './modules/controls.mjs'
import {
  TargetPicker, buildTargetOptions, commitTargetDraft, filterTargetOptions,
  resolveTargetLabel, targetBotContextOf, targetOfflineHintOf,
} from './modules/target-picker.mjs'
import { portView } from './modules/summary-ui.mjs'
import {
  USAGE_RANGES, USAGE_SOURCE_LABELS, UsageCompositionChart, UsageModelChart,
  UsageSourceChart, UsageTableFallback, UsageTrendChart, usageModelShares, usageSeriesOf,
  usageSliceDays, usageSlices, usageSourceShares, usageTableRows,
  usageTotalsOf,
} from './modules/usage.mjs'
import { OverviewTab } from './modules/overview.mjs'
import { DepsBlock, SummaryTab } from './modules/setup.mjs'
import { supplementConfirmText, supplementScopeTitle, supplementScopeView, supplementWriteBody } from './modules/persona-editor.mjs'
import { HerTab } from './modules/personas.mjs'
import { MemoryTab } from './modules/memory.mjs'
import './modules/backup-download.mjs'
import { StarMap, batchPlan, buildStarMap, filterStars, placeLabels, projectStars, starScoreOf, wheelZoom } from './modules/star-map.mjs'
import { PeopleTab, collectTags, filterPeople } from './modules/people.mjs'
import { dbCellStyle, dbColWidth, dbLongTextStyle, dbTableMinWidth } from './modules/database.mjs'
import { BackupTab } from './modules/backup.mjs'
import { MoodTab } from './modules/mood.mjs'
import './modules/autotelic.mjs'
import { AwakeTab } from './modules/awake.mjs'
import './modules/context.mjs'
import { matchPat, planToolToggle } from './modules/policy.mjs'
import { ConfirmModal } from './modules/dialogs.mjs'
import { SetupWizard } from './modules/wizard.mjs'
import {
  ToolsModal, batchConfirmMessageOf, batchConfirmRowsOf, batchTierRowsOf, planGroupWhitelist,
  suggestGroupWhitelist,
} from './modules/tools.mjs'
import { FeatureGroup } from './modules/features.mjs'
import { TalkTab } from './modules/talk.mjs'
import { CapsTab } from './modules/permissions.mjs'
import {
  DECISION_LABELS, GroupChatTab, GuestQuietRow, QuietHoursRow, decideEnumLabel,
  parseGlobalIgnoreWords, parseWakeWords,
} from './modules/group-chat.mjs'
import { ChannelHomeTab, ChannelPolicyTab } from './modules/channels.mjs'
import './modules/profile.mjs'
import { ChannelPostTab, guildChoicesOf, mergeForumChannels } from './modules/channel-post.mjs'
import './modules/group-admin.mjs'
import './modules/accounts.mjs'
import './modules/settings-index.mjs'
import { RecentErrors, SupportModal } from './modules/support.mjs'
import { ProbeIdentityCard, PublicUrlCard, WorkspaceCard } from './modules/workspace.mjs'
import './modules/voice.mjs'
import './modules/chat-media.mjs'
import './modules/model-settings.mjs'
import './modules/commands.mjs'
import { ConfigTab } from './modules/configuration.mjs'
import { scriptDisabledAtSuffix } from './modules/extension-info.mjs'
import {
  MARKET_PAGE_SIZE, classifyUpdateResults, describeUpdateReason, extHealthSnap,
  marketPageClamp, marketPageCount, marketPageNumbers, marketPageSlice,
  marketPageSummary,
} from './modules/market.mjs'
import { ExtSettingsBlock } from './modules/extension-settings.mjs'
import { mergeClientPage } from './modules/extension-clients.mjs'
import './modules/gallery.mjs'
import './modules/media-pool.mjs'
import './modules/plugin-filters.mjs'
import { MemesTab } from './modules/memes.mjs'
import { ExpressTab } from './modules/expression.mjs'
import { SecurityTab } from './modules/security.mjs'
import './modules/subscriptions.mjs'
import { ModelTab } from './modules/about.mjs'
import './modules/dependencies.mjs'
import { SimTab } from './modules/simulation.mjs'
import { UpdateTab } from './modules/extensions.mjs'
import { ExtUiPage } from './modules/extension-ui.mjs'
import { LogsTab } from './modules/logs.mjs'
import './modules/governance.mjs'
import {
  ACCENT_PRESETS, EXT_THEME_TOKENS, PINS_KEY, PROTECTED_TABS, appearanceVarsOf,
  applyPinnedOrder, applyPreviewToRoot, buildPanelLink, copyPanelLink, extThemeVarsOf,
  groupMenuItemsOf, hiddenTabIds, menuPos, mergeCardBg, moveTabInGroup, navMenuItemsOf,
  normalizeLinkTab, openPanelLink, orderTabs, readTabLabels, readTabPins, readUiPref,
  sanitizeTabLabel, setTabLabel, tabDisplayName, togglePin, writeTabLabels,
  writeTabPins,
} from './modules/preferences.mjs'
import {
  buildSearchEntries, matchSettings, matchTabs, registerSettingRow, rowEntries, searchScore,
  settingRowId,
} from './modules/search.mjs'
import { RenderBoundary } from './modules/navigation.mjs'
import { PersonalizeTab } from './modules/personalize.mjs'
import { RoostPage } from './modules/panel.mjs'

// dsh-roost · 网页半边：侧栏「Roost」入口 + 整页面板
//
// 只读写宿主半边的 /roost/api/* 接口，不直接碰会话和 QQ。
//
// ── 配色（2026-10 按 DSH 文档重做）─────────────────────────
// DSH 插件文档要求：样式只用主题令牌 `--dsw-alias-*`，字面色只用于插画。
// 之前这里走的是另一条路——因为 `--dsw-alias-text-primary` 这个名字
// 在 DSH 里**确实不存在**，当时以为是"没有这套变量"，于是退回
// `color: inherit` + 自己量背景亮度判明暗。
//
// 查过 asar 里的真实令牌表（120 个）才知道：变量是有的，是我名字猜错了。
// 正确的文字色叫 `--dsw-alias-label-primary`，不是 `-text-primary`。
//
// 现在规矩：
//   · 颜色一律 `var(--dsw-alias-xxx, 兜底)`，兜底用 `color-mix(currentColor…)`
//     —— 令牌改名了只会"样式退化"，不会像字面色那样在深色主题里直接隐形
//   · 不再自己测量明暗（`useDark` 已删）：令牌本身两套主题都有值
//   · 状态色用 `--dsw-alias-state-*`，兜底给一对 hex
//
// ── 页面结构 ─────────────────────────────────────────────
// 这是**仪表盘**，不是营销页。首屏回答一个问题：「我卡在哪一步」。
// 分节刻意不堆卡片：DSH 自己是深色仪表盘，一层层圆角方块会把宿主的层次压平。
// 分节靠「序号 + 标题 + 一条细线」，条目靠上边线分隔。

window.__ModuleLoader__.load({
  id: 'dsh-roost',
  factory: (require) => {
    var module = { exports: {} }
    var exports: any = module.exports

    // @roost-modules

    /* ---------------- 侧栏图标 ---------------- */

    const RoostIcon = () =>
      h('svg', {
        width: 16, height: 16, viewBox: '0 0 512 512',
        fill: 'currentColor', stroke: 'none', 'aria-hidden': 'true',
      },
        h('path', { key: 'p1', d: 'M92 153C170 94 331 86 412 146Q415 166 411 184C344 132 183 130 99 183Q93 170 92 153Z' }),
        h('path', { key: 'p2', d: 'M20 139C8 127 24 108 37 119L56 137L69 116C78 101 99 114 89 130C48 195 113 232 303 233C246 247 190 260 144 274C81 263 30 238 30 205C30 189 39 176 47 169Q47 163 20 139Z' }),
        h('path', { key: 'p3', d: 'M429 136C424 119 448 114 453 131L458 152L476 139C491 128 506 151 491 161L468 177Q496 205 463 234C411 283 187 308 112 371Q87 357 70 330C149 266 407 239 432 187Q436 174 429 136Z' }),
        h('path', { key: 'p4', d: 'M37 253Q56 271 111 286Q79 299 60 314Q44 293 37 253ZM471 254C460 288 443 312 416 333Q353 328 295 308C363 292 440 277 471 254Z' }),
        h('path', { key: 'p5', d: 'M131 382Q173 356 250 336C287 346 351 361 396 363C328 430 213 441 131 382Z' }),
      )

    /* ---------------- 挂载 ---------------- */

    function apply(ctx) {
      const slots = ctx.get('slots')
      if (slots === undefined) return
      slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, () =>
        h(RenderBoundary, null, h(RoostPage))))
      slots.inject('sidebar.panellist', () =>
        slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: () => 'Roost' }, RoostIcon),
      )
    }

    exports.apply = apply
    exports.inject = inject
    exports.RoostPage = RoostPage
    /** 扩展页面组件导出给单测（D3：主题快照变化重发的 effect） */
    exports.ExtUiPage = ExtUiPage
    exports.RoostIcon = RoostIcon
    exports.ConfigTab = ConfigTab
    exports.WorkspaceCard = WorkspaceCard
    exports.DepsBlock = DepsBlock
    /** 接入页那颗「探活身份校验」开关：渲染测试要直接看开 / 关两种文案 */
    exports.ProbeIdentityCard = ProbeIdentityCard
    exports.PublicUrlCard = PublicUrlCard
    exports.SetupWizard = SetupWizard
    exports.HerTab = HerTab
    /** 204（G1-27 U47 B3）：梗库面板导出给假 DOM 契约测试（试查区只读） */
    exports.MemesTab = MemesTab
    /** 5.2：排障页筛选的渲染测试要直接渲染它 */
    exports.LogsTab = LogsTab
    /** 频道发帖页：测试直接渲染，盯住「没数据也不白屏」和六张卡都在 */
    exports.ChannelPostTab = ChannelPostTab
    /** 频道总览 / 策略：渲染测试要锁住「卡在哪一页、什么顺序」 */
    exports.ChannelHomeTab = ChannelHomeTab
    exports.ChannelPolicyTab = ChannelPolicyTab
    /** 频道下拉的候选抽取（子频道 chatId → 纯 guildId + 去重），测试直接断言 */
    exports.guildChoicesOf = guildChoicesOf
    /** 体检回来的论坛版块并入版块下拉（合并语义，不是覆盖）：测试直接断言 */
    exports.mergeForumChannels = mergeForumChannels
    /**
     * 2026-11-26：开关搬迁后的两个新件，导出给测试盯住「真的画出来了」。
     * 映射表（`FEATURE_HOME`）写对了但页面忘了接 `FeatureGroup` 时，
     * 代码不报错、页面也不白屏，只是开关悄悄没了——只有渲染断言能抓到。
     */
    exports.TalkTab = TalkTab
    exports.SummaryTab = SummaryTab
    exports.OverviewTab = OverviewTab
    /** 193 U65-3：用量图形化纯函数/常量/组件，Node 直测 */
    exports.USAGE_RANGES = USAGE_RANGES
    exports.USAGE_SOURCE_LABELS = USAGE_SOURCE_LABELS
    exports.usageSliceDays = usageSliceDays
    exports.usageSeriesOf = usageSeriesOf
    exports.usageTotalsOf = usageTotalsOf
    exports.usageSlices = usageSlices
    exports.usageSourceShares = usageSourceShares
    exports.usageModelShares = usageModelShares
    exports.usageTableRows = usageTableRows
    exports.UsageTrendChart = UsageTrendChart
    exports.UsageCompositionChart = UsageCompositionChart
    exports.UsageSourceChart = UsageSourceChart
    exports.UsageModelChart = UsageModelChart
    exports.UsageTableFallback = UsageTableFallback
    exports.FeatureGroup = FeatureGroup
    exports.SecurityTab = SecurityTab
    exports.CapsTab = CapsTab
    exports.ToolsModal = ToolsModal
    /**
     * 导出给测试盯住。这段逻辑出过两次事（`deny` 被冲掉、继承档取消写成
     * `allow: []`），两次都「渲染正常、不报错」，只有真点一下才看得出来。
     */
    exports.planToolToggle = planToolToggle
    exports.matchPat = matchPat
    /** 2.8 名单预演：纯函数，测试直接调，盯住四类统计不串味 */
    exports.planGroupWhitelist = planGroupWhitelist
    exports.suggestGroupWhitelist = suggestGroupWhitelist
    exports.AwakeTab = AwakeTab
    /* 2026-11-12 细分出来的四页，测试直接渲染它们 */
    exports.MoodTab = MoodTab
    exports.ExpressTab = ExpressTab
    exports.ModelTab = ModelTab
    exports.UpdateTab = UpdateTab
    /** 5.7：模拟测试页，测试直接渲染它，盯住「一条都不真发」 */
    exports.SimTab = SimTab
    /** 群聊策略页：只露已有配置，测试直接渲染它，盯住「一个算法都没新增」 */
    exports.GroupChatTab = GroupChatTab
    /** 忽略词输入 → 配置数组（清空 = 恢复默认 `/`），onBlur 分支太深，单独测 */
    exports.parseGlobalIgnoreWords = parseGlobalIgnoreWords
    exports.parseWakeWords = parseWakeWords
    exports.QuietHoursRow = QuietHoursRow
    exports.GuestQuietRow = GuestQuietRow
    /** 决策链枚举中文映射（kind / tier / decision），纯函数导出给单测 */
    exports.decideEnumLabel = decideEnumLabel
    exports.DECISION_LABELS = DECISION_LABELS
    /** 2.3：人物 / 备份与记忆页，测试直接渲染，盯住「并列入口，不是搬家」 */
    exports.PeopleTab = PeopleTab
    exports.BackupTab = BackupTab
    exports.MemoryTab = MemoryTab
    /**
     * 导出给测试盯住。这个函数出过一次「拿配置端口冒充实际端口」的事故——
     * 语法合法、渲染不炸、测试全绿，但面板在撒谎。纯函数才能被断言。
     */
    exports.portView = portView
    /**
     * 记忆星图的纯函数（2026-11-13 替换掉独立关系图）。
     * 数据构建、筛选、2D/3D 投影、缩放档位、标签避让都能单独断言，
     * 不用起浏览器；3D 透视的正确性尤其是"看代码看不出来"的那一类。
     */
    /** 5.1：查找弹窗的纯函数，导出给测试（索引覆盖 / 排序 / 别名命中） */
    exports.matchTabs = matchTabs
    exports.buildSearchEntries = buildSearchEntries
    exports.matchSettings = matchSettings
    exports.searchScore = searchScore
    /** P1 行级索引的纯函数，导出给测试 */
    exports.registerSettingRow = registerSettingRow
    exports.rowEntries = rowEntries
    exports.settingRowId = settingRowId
    /* 个性化：纯函数导出给单测（渲染测试的假 React 不跑 effect，读不到真实 featOn） */
    exports.hiddenTabIds = hiddenTabIds
    exports.orderTabs = orderTabs
    /** U65-1 导航右键菜单纯函数：排序共用 / 菜单项模型 / 视口夹取，导出给单测 */
    exports.moveTabInGroup = moveTabInGroup
    exports.navMenuItemsOf = navMenuItemsOf
    exports.menuPos = menuPos
    /** U65 B1 页签链接动作纯函数：归一化 / 拼深链 / 复制 / 新标签页，导出给单测 */
    exports.normalizeLinkTab = normalizeLinkTab
    exports.buildPanelLink = buildPanelLink
    exports.copyPanelLink = copyPanelLink
    exports.openPanelLink = openPanelLink
    /** U65 B3 固定到组顶 + 一级分组菜单纯函数，导出给单测 */
    exports.PINS_KEY = PINS_KEY
    exports.readTabPins = readTabPins
    exports.writeTabPins = writeTabPins
    exports.togglePin = togglePin
    exports.applyPinnedOrder = applyPinnedOrder
    exports.groupMenuItemsOf = groupMenuItemsOf
    exports.readUiPref = readUiPref
    /** U65 B2 页签重命名纯函数：校验 / 独立键读写 / 显示名解析 */
    exports.sanitizeTabLabel = sanitizeTabLabel
    exports.readTabLabels = readTabLabels
    exports.writeTabLabels = writeTabLabels
    exports.setTabLabel = setTabLabel
    exports.tabDisplayName = tabDisplayName
    exports.PROTECTED_TABS = PROTECTED_TABS
    exports.ACCENT_PRESETS = ACCENT_PRESETS
    /** U65-2 外观实时预览：纯函数 + 个性化页组件导出给单测 */
    exports.appearanceVarsOf = appearanceVarsOf
    exports.applyPreviewToRoot = applyPreviewToRoot
    exports.mergeCardBg = mergeCardBg
    exports.PersonalizeTab = PersonalizeTab
    /** 扩展页主题快照（D1/D2）纯函数 + 令牌清单，导出给单测 */
    exports.EXT_THEME_TOKENS = EXT_THEME_TOKENS
    exports.extThemeVarsOf = extThemeVarsOf
    /** 119：脚本停用行时间后缀纯函数，导出给单测 */
    exports.scriptDisabledAtSuffix = scriptDisabledAtSuffix
    exports.starScoreOf = starScoreOf
    exports.mergeClientPage = mergeClientPage
    exports.buildStarMap = buildStarMap
    exports.batchPlan = batchPlan
    exports.filterStars = filterStars
    exports.projectStars = projectStars
    exports.wheelZoom = wheelZoom
    exports.placeLabels = placeLabels
    exports.StarMap = StarMap
    /** 人物墙筛选：标签并集 + 名字/称呼/备注关键字，纯函数，单独断言 */
    exports.filterPeople = filterPeople
    exports.collectTags = collectTags
    exports.Dropdown = Dropdown
    exports.dropdownPos = dropdownPos
    exports.dbColWidth = dbColWidth
    exports.dbCellStyle = dbCellStyle
    exports.dbLongTextStyle = dbLongTextStyle
    exports.dbTableMinWidth = dbTableMinWidth
    exports.ConfirmModal = ConfirmModal
    /** 问题反馈弹窗：渲染测试要盯住「空数据不炸 + 四段齐全」 */
    exports.SupportModal = SupportModal
    exports.RecentErrors = RecentErrors
    /** 151：扩展市场批量更新确认（聚合弹窗/逐条入口）——导出组件与纯函数供交互测试 */
    exports.ExtSettingsBlock = ExtSettingsBlock
    exports.batchConfirmRowsOf = batchConfirmRowsOf
    exports.batchTierRowsOf = batchTierRowsOf
    exports.batchConfirmMessageOf = batchConfirmMessageOf
    /** 204（G1-27）：补全面板视角/请求体/确认文案纯函数 */
    exports.supplementScopeView = supplementScopeView
    exports.supplementScopeTitle = supplementScopeTitle
    exports.supplementWriteBody = supplementWriteBody
    exports.supplementConfirmText = supplementConfirmText
    /** 008（002 §2.3 ⑦-1 / ⑦-2）：市场分页与更新失败态分类纯函数，导出给单测 */
    exports.MARKET_PAGE_SIZE = MARKET_PAGE_SIZE
    exports.marketPageCount = marketPageCount
    exports.marketPageClamp = marketPageClamp
    exports.marketPageSlice = marketPageSlice
    exports.marketPageNumbers = marketPageNumbers
    exports.marketPageSummary = marketPageSummary
    exports.describeUpdateReason = describeUpdateReason
    exports.classifyUpdateResults = classifyUpdateResults
    exports.extHealthSnap = extHealthSnap
    /** 011：按群人格 / 按会话模型的目标选择器纯函数与组件，供单测直接断言 */
    exports.buildTargetOptions = buildTargetOptions
    exports.filterTargetOptions = filterTargetOptions
    exports.resolveTargetLabel = resolveTargetLabel
    exports.commitTargetDraft = commitTargetDraft
    exports.targetBotContextOf = targetBotContextOf
    exports.targetOfflineHintOf = targetOfflineHintOf
    exports.TargetPicker = TargetPicker
    return module.exports
  },
})
