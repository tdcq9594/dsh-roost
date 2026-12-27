import { React, h } from './runtime.mjs'

const NAV_GROUPS = [
  { id: 'home', label: '概览', icon: 'M3 10.5 12 3l9 7.5M5.5 9v11.5h13V9M10 20.5v-6h4v6', tabs: ['overview', 'summary', 'personalize'] },
  { id: 'self', label: '人设', icon: 'M12 12.5a4.25 4.25 0 1 0 0-8.5 4.25 4.25 0 0 0 0 8.5zM4.5 20.5c.9-3.6 3.9-5.5 7.5-5.5s6.6 1.9 7.5 5.5', tabs: ['her', 'talk', 'profile', 'mood', 'awake', 'autotelic', 'memory', 'people'] },
  /**
   * 表达：她怎么"出声"——说话（语音合成）、表情包、发帖。
   *
   * 发帖（`ch-post`）2026-11-17 从「群与频道」搬来这里：它是**她的表达出口**
   * （代替 QQ 空间那样，在版块里写点留着的东西），不是频道运维。
   * 技术上它要发到论坛子频道，但那是"发到哪儿"，不是"这件事属于频道管理"——
   * 把它和频道策略、订阅位、接口台放一起，用户会以为得先搞懂频道才能用。
   */
  { id: 'express', label: '表达', icon: 'M20.5 11.5a8 8 0 0 1-11.7 7.1L4 20l1.4-4.4A8 8 0 1 1 20.5 11.5zM9 13.2s1.1 1.5 3 1.5 3-1.5 3-1.5M9.5 9.6h.01M14.5 9.6h.01', tabs: ['express', 'stickers', 'memes', 'ch-post'] },
  /**
   * 群与频道（2026-11-16 合组，一级 8 → 7）：它们回答同一个问题——
   * 「在这个渠道里怎么说话」。
   *
   * 配置层本来就是共用的：频道策略页里写着「接话 / 连发 / 刹车与群聊
   * **共用**全局 `roostHost.decide` / `merge`」，导航却劈成两个一级位，
   * 点进去各只有 2 / 4 个页签。组内先群聊（多数人只有群）后频道
   * （官方 Bot API 的可选平台）。
   *
   * **老 id `group` 不删**：已发布扩展的 `plugin.json` 里
   * `ui.nav.group: 'group'` 还写着它，见下面 `GROUP_ALIAS`。
   */
  { id: 'channel', label: '群与频道', icon: 'M4 6.5h16M4 12h10M4 17.5h7M17.5 15.5l3 2-3 2',
    tabs: ['groupchat', 'groupadmin', 'ch-home', 'ch-policy', 'ch-api', 'ch-diag'] },
  { id: 'power', label: '能力', icon: 'M12 3.2 4.8 6v5.6c0 4.4 3 7.7 7.2 9.2 4.2-1.5 7.2-4.8 7.2-9.2V6L12 3.2zM8.8 12l2.2 2.2 4.2-4.4', tabs: ['caps', 'model', 'deps'] },
  { id: 'mods', label: '扩展', icon: 'M4 9.5 5.5 4h13L20 9.5M4 9.5a2.7 2.7 0 0 0 5.3 0 2.7 2.7 0 0 0 5.4 0 2.7 2.7 0 0 0 5.3 0M5.5 12.5V20h13v-7.5M10 20v-4.5h4V20', tabs: ['ext', 'ext-market', 'ext-api', 'commands', 'plugin-filters'] },
  { id: 'system', label: '系统', icon: 'M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1M15 5v4M9 10v4M17 15v4', tabs: ['connect', 'bot-self', 'chats', 'account', 'sim', 'logs', 'update', 'config', 'backup', 'security', 'subscriptions', 'db', 'about'] },
]
/**
 * 合并前的一级组 id（2026-11-16 群聊并入「群与频道」）。
 *
 * 三处还在用旧 id，删掉这张表会**静默**失效、不是报错：
 *  · 已发布扩展的 `plugin.json` 里 `ui.nav.group: 'group'` → 挂不上组，
 *    页面从导航里消失（`navGroupOf` 找不到组会返回 null）；
 *  · 老 `localStorage['roost.navlast']` 里 `{ group: 'groupadmin' }`；
 *  · 老深链/书签（tab key 没变，只影响组名显示）。
 */
const GROUP_ALIAS = { group: 'channel' }
/** 老组 id → 现组 id。只认一层，别写成递归 */
const groupIdOf = (id) => GROUP_ALIAS[String(id ?? '')] || String(id ?? '')
/**
 * A1：系统组页最多，混了「接入与身份 / 诊断 / 运维 / 关于」四类。
 * 不拆组、不删页、不改 key，只在二级页签上给段首留一道分隔与悬浮说明。
 */
const SYSTEM_SEG = { sim: '诊断', update: '运维', security: '安全', about: '关于' }
/**
 * 当前页属于哪一组；隐藏页不属于任何组，返回 null。
 *
 * `extPages` 是扩展声明的页面（6.1）。它们的 tab key 是 `ext:<id>`，
 * 不属于静态 `TABS`，所以要看扩展自己声明的 `nav.group`——
 * **扩展可以自己挑挂哪个一级菜单**，不强制都塞在「扩展」里。
 */
const navGroupOf = (id, extPages = null) => {
  const key = String(id ?? '')
  if (key.startsWith('ext:')) {
    const pid = key.slice(4)
    const page = (extPages || []).find((x) => x.id === pid)
    if (!page) return null
    /** 扩展声明的组 id 可能是合并前的（`group`），归一后再找 */
    return NAV_GROUPS.find((g) => g.id === groupIdOf(page.nav.group)) || null
  }
  return NAV_GROUPS.find((g) => g.tabs.includes(id)) || null
}
const navIcon = (d) => h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, h('path', { d }))

/**
 * 渲染错误边界：**把黑屏变成一句话**。
 *
 * 为什么需要：面板一旦在渲染期抛异常，React 会把整棵子树卸载，
 * 用户看到的就是"点 Roost 一片黑"，既没有报错也没有线索。
 * 2026-11-05 02:41 就撞上过一次，只能靠猜。
 *
 * 用 class 是因为这是 React 唯一还认的错误边界写法（`componentDidCatch`）。
 * 测试用的假 React 没有 `Component`，那里降级成直通——断言渲染结果不受影响。
 */
const RenderBoundary = React.Component
  ? class RenderBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { err: null }
      }

      static getDerivedStateFromError(err) {
        return { err }
      }

      componentDidCatch(err, info) {
        // 控制台也留一份，方便用户复制给开发者
        try { console.error('[roost] 面板渲染失败', err, info); } catch {}
      }

      render() {
        const e = this.state.err
        if (!e) return this.props.children
        return h('div', { style: { padding: 24, fontFamily: 'ui-monospace,Menlo,Consolas,monospace', fontSize: 12, lineHeight: 1.7 } },
          h('div', { style: { fontSize: 14, fontWeight: 650, marginBottom: 10 } }, 'Roost 面板渲染出错'),
          h('div', { style: { opacity: 0.85, marginBottom: 10 } }, String(e && e.message ? e.message : e)),
          h('div', { style: { opacity: 0.55, marginBottom: 14 } },
            '这段报错可以直接截图发给开发者；改完代码后重载 DSH 即可，不需要重装。'),
          h('button', {
            type: 'button',
            onClick: () => this.setState({ err: null }),
            style: { padding: '4px 10px', cursor: 'pointer' },
          }, '重试渲染'),
          h('pre', {
            style: { marginTop: 14, whiteSpace: 'pre-wrap', opacity: 0.6, fontSize: 11 },
          }, String(e && e.stack ? e.stack : '')),
        )
      }
    }
  /**
   * 假 React（渲染测试）里没有 Component：降级成直通。
   * 返回**单个**孩子而不是 children 数组——假 React 的 createElement
   * 把 children 收成数组，直接返回会让展开后的树多套一层数组，
   * 「页头 / 滚动区是 RoostPage 直接孩子」这类结构断言就找不到了。
   */
  : ({ children }) => (Array.isArray(children) ? children[0] : children) ?? null

/** 手动激活。方向键只移焦，Enter / 空格交给原生按钮，避免试探页面时触发加载。 */
function focusSiblingTab(e) {
  if (!e || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing) return false
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return false
  const list = e.currentTarget?.parentElement
  if (!list?.querySelectorAll) return false
  const items = Array.from<HTMLElement>(list.querySelectorAll('[role="tab"]:not(:disabled)'))
  const i = items.indexOf(e.currentTarget)
  if (i < 0) return false
  const step = e.key === 'ArrowLeft' ? -1 : 1
  const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
    : (i + step + items.length) % items.length
  e.preventDefault()
  items[next].focus()
  return true
}

export { NAV_GROUPS, RenderBoundary, SYSTEM_SEG, focusSiblingTab, navGroupOf, navIcon }
