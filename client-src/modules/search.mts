import { navGroupOf } from './navigation.mjs'
import { h } from './runtime.mjs'

/**
 * 两层导航：一级是分组（带图标），二级是组内页面。
 *
 * 为什么现在分：页签一多，窄侧栏里平铺一排就挤到换行，变成两排一样重的按钮、
 * 分不清主次。分组之后一级只有 7 个（2026-11-16 群聊并入「群与频道」前是 8 个），
 * 加页只影响组内。
 *
 * 分组参照 aurabot 的「概览 / 人设 / 表达 / 平台 / 系统」思路，按我们的页面裁剪：
 * 概览单独成组（只有一页，不渲染二级行），其余按「人设 / 表达 / 群与频道 / 能力 /
 * 扩展 / 系统」收。
 * **tab 的 key 一个都不改**，老 `localStorage['roost.tab']` 照样落回原来那页，
 * 隐藏页（context/setup）不进口分组，仍靠 `roost-nav-current` 标记位置。
 */
/**
 * Alt+K 全局查找：每个页签的中文别名。
 *
 * 只按页名搜不够用——用户想找「日记」时会想搜「日记」，而不是先记住它
 * 在「记忆」页下面。别名表把常用叫法都收进来。
 */
const TAB_ALIAS = {
  overview: '概览 首页 总览 现在 状态 卡在哪',
  summary: '设置总览 功能开关 汇总 开着什么 全貌 一览 都开了什么 总闸',
  personalize: '个性化 外观 主题 颜色 强调色 卡片 背景 透明度 菜单 页签 顺序 隐藏 显示 布局 自定义 动画',
  her: '人格 人设 角色 名字 自称',
  talk: '聊天 怎么说话 说话方式 分段 拆条 退场 撤回 引用 引用概率 收尾 发文件 插话 串行 排队 缓冲 急事',
  profile: '资料 改资料 昵称 头像 简介 签名 菜单 换名字 换头像 自我表达 她能不能自己改',
  mood: '心情 情绪 状态 衰减',
  awake: '主动搭话 主动 唤醒 互动召回 机会',
  memory: '记忆 回忆 事实 日记 关系 星图 翻一翻 分层 遗忘 容量',
  people: '人物 熟人 档案 印象 人物墙',
  caps: '权限 能力 授权 工具 限额',
  express: '语音 表达 声音 tts 念出来 试听 预览',
  stickers: '图库 表情包 表情 贴纸 图片 素材池 回收站',
  model: '模型 价格 用量 金额 花费',
  ext: '扩展 已安装 插件',
  'ext-market': '市场 扩展市场 插件市场 安装',
  'ext-api': '接口 api 扩展接口 协议',
  groupchat: '群聊 群聊策略 接话 插话 话题 静默 连发 安全刹车 覆写 不回应 旁听 响应模式',
  groupadmin: '群管 禁言 审批 群信息 入群',
  'ch-home': '频道 频道总览 总开关 订阅 intents 额度 会话 审核',
  'ch-policy': '频道策略 会话粒度 子频道 接话 覆写 富媒体',
  /* 四个老页签并进来之后，原来各自的词都收在这一条里，搜哪个都还能到 */
  'ch-api': '频道接口 子频道 频道结构 创建 改名 删除 权限 频道消息 私信 撤回 表态 精华 dms 论坛 帖子 公告 日程 音频 上麦 频道成员 身份组 角色 在线人数 api权限',
  'ch-diag': '频道排障 事件 账本 投递 错误码',
  'ch-post': '发帖 频道发帖 记 日记 版块 论坛 帖子 自动写 排期 putThread',
  'bot-self': '自身设置 机器人身份 菜单 指令面板 全局菜单 panels 接口台',
  chats: '会话 身份 映射 上下文',
  account: '账号迁移 迁移 换号 绑定 旧 openid',
  sim: '模拟 模拟测试 试跑 演练 dry run 会不会回 为什么没回',
  logs: '日志 排障 报错 排查',
  update: '更新 版本 升级 changelog',
  config: '配置 设置 json 高级',
  backup: '备份 恢复 导出 迁移',
  about: '关于 版本 许可 鸣谢',
  connect: '接入 安装 直连 凭证 二维码 组件版本 首次设置',
  security: '安全 防护 危险命令 确认 ssrf 白名单 内网 出站',
  context: '上下文 提示词',
  /** 隐藏页只在深链/老 localStorage 里出现，别名别和正式「接入」页撞词 */
  setup: '向导 老链接 自测',
}

/**
 * 搜页签：页名 / 别名 / **所属组名** 命中都算；空查询给全部（按传入顺序）。
 *
 * 组名也算命中：用户记不住「群管」在哪一组，但记得「群与频道」——
 * 搜组名就把该组页面全列出来，比让他一个个组去点快。
 *
 * 组标签走 `navGroupOf` 而不是自己 `find`：扩展页（`ext:<id>`）不在任何
 * `NAV_GROUPS[x].tabs` 里，得问它自己声明的 `nav.group`，否则搜索结果显示
 * 一个空组名（第三轮 A8）。`groups` 参数留着只为兼容既有调用与测试。
 */
function matchTabs(q, tabs, groups, extPages = null) {
  const kw = String(q || '').trim().toLowerCase()
  const out = []
  for (const [id, label] of tabs) {
    const alias = TAB_ALIAS[id] || ''
    const g = navGroupOf(id, extPages) || (groups || []).find((x) => x.tabs.includes(id)) || null
    const hit = !kw || label.toLowerCase().includes(kw) || alias.toLowerCase().includes(kw)
      || (g ? String(g.label).toLowerCase().includes(kw) : false)
    if (!hit) continue
    out.push({ id, label, group: g ? g.label : '' })
  }
  return out
}

/**
 * 「设置总览」的五个域 + 短别名。原先这份表藏在 SummaryTab 内部，
 * 查找弹窗想用「分段 → qqTools」「搭话 → speakUp」这类短词就得再抄一份，
 * 两份早晚会分家。提到模块级，两处共用同一份事实。
 */
const SUMMARY_DOMAINS = [
  {
    key: 'talk', label: '说话', to: 'talk', sub: 'say',
    desc: '分段 / 收尾 / 附件；引用与撤回在群聊策略',
    items: [['分段', 'qqTools'], ['收尾', 'closing'], ['发文件', 'sendFile'],
      ['插话', 'steerInGroup'], ['语音', 'voice'], ['表情', 'stickers']],
  },
  {
    key: 'memory', label: '记忆', to: 'memory', sub: 'now',
    desc: '三层记忆、她自己翻、关系联想、上下文压缩',
    items: [['三层', 'memory'], ['自己翻', 'memoryTools'], ['关系联想', 'graphAdjacent'],
      ['翻记录', 'chatTools'], ['压缩', 'compact'], ['做过什么', 'events']],
  },
  {
    key: 'proactive', label: '主动', to: 'awake', sub: 'gate',
    desc: '会不会主动找你、开口前先不先想',
    items: [['搭话', 'speakUp'], ['先想想', 'awake']],
  },
  {
    key: 'guard', label: '防护', to: 'security',
    desc: '提示词防泄露；切人格用法在人格页；熟人档案在人物页',
    items: [['提示词', 'leakGuard'], ['切人格', 'personaCommand'], ['小档案', 'profiles'], ['心情影响', 'moodEffects']],
  },
  {
    key: 'ext', label: '扩展', to: 'ext',
    desc: '对外联动、用户扩展说明',
    items: [['对外联动', 'bridge'], ['用户扩展', 'extensions']],
  },
]

const searchNorm = (v) => String(v ?? '').trim().toLocaleLowerCase()

/**
 * 查找弹窗的候选表。三层来源，都是现成事实、不新增维护负担：
 *  · 页面     —— `paletteTabs()`（沿用 Alt+K 的别名表和隐藏页规则）
 *  · 功能项   —— `features.get` 已下发的 `features[]`（label / desc / home / kind）
 *  · 配置段   —— `JSON_SECTIONS`（43 段，label / desc / key）
 *
 * `on` 是算过依赖后的生效态，用来在结果里显示开/关；快切只认布尔项。
 * 这里刻意不索引配置段里的每一个 JSON 键：键没有稳定中文 label，
 * 硬抽只会得到「memory.enabled」这种用户根本不会搜的东西（P1 再做行级）。
 */
function buildSearchEntries({ tabs = [], features = [], sections = [], on = {}, labelOfTab = () => '', groupOfTab = () => '' }: any = {}) {
  const out = []
  for (const [id, label] of tabs) {
    const key = String(id ?? '')
    out.push({
      id: 'page:' + key, kind: 'page', label: String(label ?? ''), desc: '',
      keywords: TAB_ALIAS[key] || '', breadcrumb: groupOfTab(key) || '',
      tab: key, action: 'jump',
    })
  }
  const aliases = new Map()
  for (const d of SUMMARY_DOMAINS) {
    for (const [word, fid] of d.items || []) aliases.set(fid, (aliases.get(fid) || []).concat(word))
  }
  for (const f of features) {
    const fid = String(f?.id ?? '')
    const home = String(f?.home ?? '')
    out.push({
      id: 'feature:' + fid, kind: 'feature', label: String(f?.label ?? fid),
      desc: String(f?.desc ?? ''),
      keywords: [fid, ...(aliases.get(fid) || [])].filter(Boolean).join(' '),
      breadcrumb: [groupOfTab(home), labelOfTab(home)].filter(Boolean).join(' › '),
      tab: home || 'overview',
      action: (f?.kind || 'toggle') === 'toggle' ? 'toggle' : 'jump',
      state: on[fid] === undefined ? null : !!on[fid],
      risky: !!f?.risky,
      requires: f?.requires || [],
    })
  }
  for (const [key, label, desc] of sections) {
    const k = String(key ?? '')
    out.push({
      id: 'section:' + k, kind: 'section', label: String(label ?? k),
      desc: String(desc ?? ''), keywords: k,
      breadcrumb: [groupOfTab('config'), labelOfTab('config')].filter(Boolean).join(' › '),
      tab: 'config', action: 'section', sectionKey: k,
    })
  }
  return out
}

/**
 * 设置项匹配与排序。别用「描述里包含就算」的松标准——那会让搜「记忆」
 * 把 43 个配置段全捞出来。分字段给权重：label > 别名/id > 描述 > 面包屑，
 * 前缀命中再加一档；多个词要求全都出现。同类结果按索引原顺序（导航序）。
 */
function searchScore(q, entry) {
  const kw = searchNorm(q)
  if (!kw) return 0
  const fields = [
    [entry.label, 100],
    [entry.keywords, 60],
    [entry.desc, 30],
    [entry.breadcrumb, 15],
  ]
  let best = 0
  for (const [field, base] of fields) {
    const text = searchNorm(field)
    if (!text) continue
    const i = text.indexOf(kw)
    if (i >= 0) best = Math.max(best, base + (i === 0 ? 40 : 0) - Math.min(i, 20))
  }
  const words = kw.split(/\s+/).filter(Boolean)
  if (words.length > 1) {
    const all = searchNorm([entry.label, entry.keywords, entry.desc, entry.breadcrumb].join(' '))
    if (words.every((w) => all.includes(w))) best += 50
  }
  if (best > 0) best += entry.kind === 'feature' ? 8 : entry.kind === 'section' ? 4 : 0
  return best
}

function matchSettings(q, entries, limit = 80) {
  const kw = searchNorm(q)
  const scored = []
  for (let i = 0; i < entries.length; i += 1) {
    const score = kw ? searchScore(kw, entries[i]) : 0
    if (kw && score <= 0) continue
    scored.push({ ...entries[i], score, order: i })
  }
  scored.sort((a, b) => b.score - a.score || a.order - b.order)
  return limit > 0 ? scored.slice(0, limit) : scored
}

/** 命中词加粗；只加粗第一段，结果行本来就短，多了反而花 */
function highlightText(text, q) {
  const src = String(text ?? '')
  const needle = String(q ?? '').trim()
  if (!needle) return src
  const i = src.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase())
  if (i < 0) return src
  return [
    src.slice(0, i),
    h('b', { key: 'hit' }, src.slice(i, i + needle.length)),
    src.slice(i + needle.length),
  ]
}

/**
 * P1 行级索引。公共组件（Sec / GRow）渲染时自报家门，再对「已经访问过的
 * 页面」做一次 DOM 扫描兜底，收进没走公共组件的行。
 *
 * 天花板说清楚：纯前端只能索引渲染过的页面。没访问过的页面仍有 P0 的
 * 页面 / 功能项 / 配置段三层可搜，不会彻底消失；要做全量预索引就得再维护
 * 一份和 UI 分离的元数据，那是下一档成本，不在这里偷偷加。
 */
const settingRowIndex = new Map()
let indexTab = ''
const setIndexTab = (tab) => { indexTab = String(tab || '') }
const settingRowId = (tab, label) => `${tab || indexTab}|${searchNorm(label)}`
function registerSettingRow({ label, desc = '', tab = indexTab }: any = {}) {
  const text = String(label ?? '').trim()
  if (!text || text.length > 60) return null
  const id = settingRowId(tab, text)
  const row = {
    id: 'row:' + id, anchorId: id, kind: 'row', label: text,
    desc: String(desc ?? ''), breadcrumb: '', tab: String(tab || ''), action: 'focus',
  }
  settingRowIndex.set(id, row)
  return row
}
function rowEntries() { return Array.from(settingRowIndex.values()) }

/** 扫描当前页已渲染的行；只补索引，不碰页面 DOM 本身 */
function scanSettingRows(root, tab = indexTab) {
  if (!root || typeof root.querySelectorAll !== 'function') return 0
  let n = 0
  const selectors = ['.roost-sec-t', '.roost-g-label b', 'label > strong', 'label > b', '.roost-item .t']
  for (const sel of selectors) {
    for (const el of root.querySelectorAll(sel)) {
      if (typeof el.closest === 'function' && el.closest('.cap-modal')) continue
      const label = String(el.textContent || '').trim()
      if (!label || label.length > 60) continue
      const small = el.parentElement && typeof el.parentElement.querySelector === 'function'
        ? el.parentElement.querySelector('small') : null
      const desc = small ? String(small.textContent || '').trim() : ''
      if (registerSettingRow({ label, desc, tab })) n += 1
    }
  }
  return n
}

/** 命中行：先按锚点找，找不到退回文字匹配；只高亮 1.6 秒 */
function focusSettingRow(pick) {
  if (typeof document === 'undefined' || !document.querySelector) return false
  const root = document.querySelector('.roost-scroll-body')
  if (!root) return false
  let target = null
  if (pick.anchorId) {
    for (const el of root.querySelectorAll('[data-roost-setting]')) {
      if (el.getAttribute('data-roost-setting') === pick.anchorId) { target = el; break }
    }
  }
  if (!target) {
    const want = searchNorm(pick.label)
    for (const el of root.querySelectorAll('.roost-sec-t, .roost-g-label, label > strong, label > b')) {
      if (searchNorm(el.textContent || '').includes(want)) { target = el; break }
    }
  }
  if (!target || typeof target.scrollIntoView !== 'function') return false
  target.scrollIntoView({ behavior: 'smooth', block: 'center' })
  target.style.outline = '2px solid var(--accent, #4f7cff)'
  target.style.outlineOffset = '3px'
  setTimeout(() => { target.style.outline = ''; target.style.outlineOffset = '' }, 1600)
  return true
}

export { SUMMARY_DOMAINS, buildSearchEntries, focusSettingRow, highlightText, indexTab, matchSettings, matchTabs, registerSettingRow, rowEntries, scanSettingRows, searchNorm, searchScore, setIndexTab, settingRowId }
