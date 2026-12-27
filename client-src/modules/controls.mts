import { COARSE_POINTER, h, lockBodyScroll, useEffect, useRef, useState } from './runtime.mjs'
import { indexTab, registerSettingRow, settingRowId } from './search.mjs'

/* ---------------- 小零件 ---------------- */

const Pill = ({ tone, children }) => h('span', { className: 'roost-pill' + (tone ? ' ' + tone : '') }, children)

/** 左标签 + 右控件：自驱页与聊天命令卡共用，视觉层级与对面 Card > Row 一致 */
const AtRow = ({ label, hint, children }) => h('div', { className: 'roost-at-row' },
  h('div', { className: 'roost-at-label' }, label, hint ? h('small', null, hint) : null),
  h('div', { className: 'roost-at-ctl' }, children))

/**
 * 分节：编号徽标 + 标题 + 操作槽 + 折叠开关。整个面板的排版骨架。
 *
 * 2026-11-11 重设计：配置、记忆、能力这些页一次铺开 6–7 节，
 * 读起来是一整面文字墙。现在每节都能收起，状态按「编号 + 标题」
 * 记在模块级表里：同页内稳定、不同页不串、也不写 localStorage
 *（折叠只是本次使用习惯，不该变成长期配置）。默认全展开，
 * 首屏信息和既有渲染断言一条都不少。
 */
const foldState = Object.create(null)

function Sec({ n, title, children, right, defaultOpen = true }) {
  const key = String(n || '') + '|' + String(title || '')
  /**
   * 默认展开/折叠：`foldState` 里有记录就按用户的（他手动动过），
   * 没有才用 defaultOpen。长分节（日记/关系/召回记录）默认收起，
   * 否则一进记忆页就是一屏几千字，想找的那块得滚半天。
   */
  const [open, setOpen] = useState(() => (key in foldState ? foldState[key] !== false : defaultOpen))
  /** 查找索引：分节标题也是可搜的具体设置，锚点落在分节根节点上 */
  useEffect(() => { registerSettingRow({ label: title, tab: indexTab }) }, [title])
  return h('div', {
    className: 'roost-sec' + (open ? '' : ' is-folded'),
    'data-roost-setting': title ? settingRowId(indexTab, title) : undefined,
  },
    h('div', { className: 'roost-sec-h' },
      n ? h('span', { className: 'roost-sec-n' }, n) : null,
      h('span', { className: 'roost-sec-t' }, title),
      right ? h('span', { className: 'roost-sec-acts' }, right) : null,
      h('button', {
        type: 'button',
        className: 'roost-sec-fold',
        'aria-expanded': open ? 'true' : 'false',
        'aria-label': (open ? '收起' : '展开') + String(title || '这一节'),
        title: open ? '收起这一节' : '展开这一节',
        onClick: () => {
          const next = !open
          foldState[key] = next
          setOpen(next)
        },
      }, open ? '−' : '+'),
    ),
    /* 常驻渲染，折叠只由 CSS 隐藏：收起时组件不卸载，
       输入框里没提交的内容、弹窗开关状态都还在，功能一条不少 */
    children,
  )
}

/**
 * 圆角下拉（数据页用）：形态兼容原生 select——照样收 `h('option')` 子节点，
 * onChange 照样给 `{target:{value}}`，所以业务 handler 一行都不用改。
 * 原生 select 的弹出菜单由系统绘制、无法圆角；这里自己画弹层，
 * 用 fixed 定位避开滚动容器裁剪，颜色仍从 --accent 与宿主主题派生。
 */
/**
 * fixed 弹层坐标：用视口坐标。
 * 实测 DSH 面板里 fixed 就是相对视口，扣 .roost-root 偏移会把侧栏里的
 * 弹层整体推到左上角（2026-11-24 截图事故）。rootRect 仅为兼容调用保留。
 */
/**
 * fixed 弹层要用「布局视口」坐标，而 getBoundingClientRect() 给的是
 * 视觉视口坐标。桌面 pinch-zoom 时两者有 offset，不补就会飘。
 * 没有 visualViewport 的老 WebView 退回 window.innerWidth/Height + 0 偏移。
 */
function viewportMetrics() {
  const win = typeof window !== 'undefined' ? window : null
  const vv = win?.visualViewport
  const width = vv && Number(vv.width) > 0 ? Number(vv.width) : (win ? Number(win.innerWidth) || 0 : 0)
  const height = vv && Number(vv.height) > 0 ? Number(vv.height) : (win ? Number(win.innerHeight) || 0 : 0)
  return { width, height, ox: vv ? Number(vv.offsetLeft) || 0 : 0, oy: vv ? Number(vv.offsetTop) || 0 : 0, vv }
}
function dropdownPos(rect, rootRect?, popupH?) {
  if (!rect) return null
  const { width: vw, height: vh, ox, oy } = viewportMetrics()
  const w = Math.max(Number(rect.width) || 0, 110)
  /** 视口右缘的窄按钮：弹层最窄 110px，不能让右侧溢出屏幕 */
  const left = vw ? Math.max(ox + 4, Math.min(rect.left + ox, ox + vw - w - 8)) : rect.left + ox
  /**
   * 翻到上方时用**弹层真实高度**，不能用固定 240（max-height）。
   * 只有一个选项时弹层才 ~40px，预留 240 会让它飘在按钮上方两百多像素、
   * 中间空一大截（2026-11-25 截图：「群主动」弹层孤零零浮在页面上方）。
   * 首次打开还没量到高度时退回 240 保守估，弹层挂载后 useEffect 会用
   * offsetHeight 重定位一次。
   */
  const h = Number(popupH) > 0 ? Math.min(240, Number(popupH)) : 240
  const below = rect.bottom + oy + 4
  const above = rect.top + oy - 4 - h
  /** 下方放不下就翻到上方；上方也放不下才依旧向下（再由 max-height 截） */
  const top = vh && below + h > oy + vh && above > oy + 4 ? above : below
  return { left, top, width: rect.width }
}

/**
 * 调用点传的 style 既有「尺寸/布局」（外层要把 flex 伸展撑开）也有「外观」（按钮自己的
 * padding/fontSize）。不能全给一边：之前全给外层，按钮字号被 .roost-input 吃掉；
 * 现在全给按钮，外层 flex 又不伸展。这里按 key 分开。
 */
const DROPDOWN_LAYOUT_KEYS = new Set([
  'flex', 'flexGrow', 'flexShrink', 'flexBasis', 'width', 'minWidth', 'maxWidth',
  'height', 'minHeight', 'maxHeight', 'display', 'alignSelf', 'margin',
  'marginLeft', 'marginRight', 'marginTop', 'marginBottom',
]);
function splitDropdownStyle(style) {
  const wrapper = {}, button = {};
  for (const [k, v] of Object.entries(style || {})) (DROPDOWN_LAYOUT_KEYS.has(k) ? wrapper : button)[k] = v;
  return { wrapper, button };
}

function Dropdown({ value, onChange, title, disabled, className, style, wrapperStyle, children, ...rest }) {
  const [open, setOpen] = useState(false)
  const [sheet, setSheet] = useState(false)
  const [filter, setFilter] = useState('')
  const [active, setActive] = useState(0)
  const [pos, setPos] = useState(null)
  const box = useRef(null)
  const anchor = useRef(null)
  const pop = useRef(null)
  const list = (Array.isArray(children) ? children : [children])
    .flat(Infinity)
    .filter((o) => o && o.type === 'option')
    .map((o) => ({
      value: String(o.props?.value ?? ''),
      label: String(Array.isArray(o.props?.children)
        ? o.props.children.join('')
        : (o.props?.children ?? o.props?.value ?? '')),
      disabled: Boolean(o.props?.disabled),
    }))
  const current = list.find((o) => String(o.value) === String(value)) || list[0]
  const emit = (v) => { if (typeof onChange === 'function') onChange({ target: { value: v } }) }
  /** 当前值恰好落在 disabled 项上时，开局把 active 放到可选首项 */
  const firstEnabled = () => {
    const hit = list.findIndex((o) => !o.disabled && String(o.value) === String(value))
    return hit >= 0 ? hit : Math.max(0, list.findIndex((o) => !o.disabled))
  }
  const openIt = () => {
    if (disabled || !list.length) return
    const r = box.current?.getBoundingClientRect?.()
    anchor.current = r
    setPos(dropdownPos(r))
    setActive(firstEnabled())
    setOpen(true)
  }
  const openSheet = () => {
    if (disabled || !list.length) return
    setFilter('')
    setActive(firstEnabled())
    setSheet(true)
  }
  const closeSheet = () => { setFilter(''); setSheet(false) }
  const pick = (o) => {
    if (!o || o.disabled) return
    setOpen(false)
    closeSheet()
    if (String(o.value) !== String(value)) emit(o.value)
  }
  /** 弹层挂载后用真实高度重定位一次：单选项弹层才 ~40px，别按 240 飘到半屏外 */
  useEffect(() => {
    if (!open || !pop.current || !anchor.current) return
    setPos(dropdownPos(anchor.current, null, pop.current.offsetHeight))
  }, [open, list.length])

  useEffect(() => {
    if (!open) return
    const onDown = (e) => {
      if (typeof box.current?.contains === 'function' && box.current.contains(e.target)) return
      setOpen(false)
    }
    /**
     * 弹层自身滚动不算「页面滚走了」（选项一多要点下面的项）；页面滚动时
     * 旧实现直接关弹层，用户想滚到下面的选项反而点不到。这里改成跟着按钮
     * 重新定位，只有按钮真的滚出视口才关。
     */
    const reposition = () => {
      const r = box.current?.getBoundingClientRect?.()
      if (!r) return
      const { height: vh } = viewportMetrics()
      /** r 是视觉视口坐标，可见范围就是 [0, vh]，不能再叠 oy */
      if (vh && (r.bottom < 0 || r.top > vh)) { setOpen(false); return }
      anchor.current = r
      setPos(dropdownPos(r, null, pop.current?.offsetHeight))
    }
    const onScroll = (e) => {
      if (e?.target && typeof box.current?.contains === 'function' && box.current.contains(e.target)) return
      reposition()
    }
    if (typeof document !== 'undefined') {
      /** pointerdown 同时覆盖鼠标与触摸；混合设备上点到外面也能关 */
      document.addEventListener('pointerdown', onDown)
      document.addEventListener('scroll', onScroll, true)
    }
    if (typeof window !== 'undefined') window.addEventListener('resize', reposition)
    /** pinch-zoom 只动 visualViewport，不会触发 window.resize / document.scroll */
    const vv = viewportMetrics().vv
    if (vv && typeof vv.addEventListener === 'function') {
      vv.addEventListener('resize', reposition)
      vv.addEventListener('scroll', reposition)
    }
    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('pointerdown', onDown)
        document.removeEventListener('scroll', onScroll, true)
      }
      if (typeof window !== 'undefined') window.removeEventListener('resize', reposition)
      if (vv && typeof vv.removeEventListener === 'function') {
        vv.removeEventListener('resize', reposition)
        vv.removeEventListener('scroll', reposition)
      }
    }
  }, [open])
  /** 底部弹窗打开时锁住面板滚动，卸载/关闭时按计数解锁 */
  useEffect(() => {
    if (!COARSE_POINTER || !sheet) return
    lockBodyScroll(true)
    return () => lockBodyScroll(false)
  }, [sheet])
  const shown = filter.trim()
    ? list.filter((o) => o.label.toLowerCase().includes(filter.trim().toLowerCase()))
    : list
  const onKey = (e) => {
    if (disabled) return
    const k = e?.key
    if (k === 'Escape') { setOpen(false); if (sheet) closeSheet(); return }
    /** 触屏弹窗没有键盘导航，Enter/Space/方向键只负责打开，Esc 关 */
    if (COARSE_POINTER) {
      if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'Enter' || k === ' ') {
        if (typeof e.preventDefault === 'function') e.preventDefault()
        if (!sheet) openSheet()
      }
      return
    }
    if (k === 'ArrowDown' || k === 'ArrowUp') {
      if (typeof e.preventDefault === 'function') e.preventDefault()
      if (!open) { openIt(); return }
      setActive((i) => {
        const dir = k === 'ArrowDown' ? 1 : -1
        for (let n = 1; n <= list.length; n++) {
          const j = ((i + dir * n) % list.length + list.length) % list.length
          if (!list[j].disabled) return j
        }
        return i
      })
      return
    }
    if (!open && (k === 'Enter' || k === ' ')) {
      if (typeof e.preventDefault === 'function') e.preventDefault()
      openIt()
      return
    }
    if (open && k === 'Enter') {
      if (typeof e.preventDefault === 'function') e.preventDefault()
      pick(list[active])
    }
  }
  const split = splitDropdownStyle(style)
  /**
   * 触屏分支：点击触发底部弹窗。原生 select 的 system picker 也能用，但选项
   * 是「群名 + 会话名」这种长文本，系统列表会把它们压成一行；底部弹窗每行
   * 44px、可搜索，选中态也看得见。
   */
  if (COARSE_POINTER) {
    return h('div', { className: 'roost-dropdown', ref: box, style: { ...split.wrapper, ...wrapperStyle } },
      h('button', {
        ...rest,
        style: split.button,
        type: 'button',
        className: 'roost-input roost-dropdown-btn' + (className ? ' ' + className : ''),
        disabled: Boolean(disabled), title,
        'aria-haspopup': 'dialog', 'aria-expanded': sheet ? 'true' : 'false',
        onClick: openSheet,
        onKeyDown: onKey,
      },
        h('span', { className: 'roost-dropdown-val' }, current ? current.label : ''),
        h('span', { className: 'roost-dropdown-caret', 'aria-hidden': 'true' })),
      sheet
        ? h('div', { className: 'cap-modal roost-sheet', onClick: closeSheet },
            h('div', { className: 'roost-sheet-b', onClick: (e) => e.stopPropagation() },
              h('div', { className: 'roost-sheet-h' },
                h('span', { className: 't' }, title || '请选择'),
                h('button', { type: 'button', className: 'roost-btn', onClick: closeSheet }, '关闭')),
              list.length > 6
                ? h('input', {
                    className: 'roost-input roost-sheet-search', type: 'search',
                    placeholder: '筛选…', value: filter,
                    onChange: (e) => setFilter(String(e?.target?.value || '')),
                  })
                : null,
              h('div', { className: 'roost-sheet-list' },
                shown.length
                  ? shown.map((o, i) => h('button', {
                      key: String(o.value), type: 'button', role: 'option',
                      'aria-selected': String(o.value) === String(value) ? 'true' : 'false',
                      className: 'roost-sheet-opt'
                        + (o.disabled ? ' disabled' : '')
                        + (String(o.value) === String(value) ? ' on' : ''),
                      disabled: Boolean(o.disabled),
                      onClick: () => pick(o),
                    }, o.label))
                  : h('div', { className: 'roost-sheet-empty' }, '没有匹配的选项'))))
        : null,
    )
  }
  return h('div', { className: 'roost-dropdown', ref: box, style: { ...split.wrapper, ...wrapperStyle } },
    h('button', {
      ...rest,
      /** padding/fontSize 等外观给按钮；flex/width 等布局给外层，别互相吃掉 */
      style: split.button,
      type: 'button',
      className: 'roost-input roost-dropdown-btn' + (className ? ' ' + className : ''),
      disabled: Boolean(disabled), title,
      'aria-haspopup': 'listbox', 'aria-expanded': open ? 'true' : 'false',
      onClick: () => { if (open) setOpen(false); else openIt() },
      onKeyDown: onKey,
    },
      h('span', { className: 'roost-dropdown-val' }, current ? current.label : ''),
      h('span', { className: 'roost-dropdown-caret', 'aria-hidden': 'true' })),
    open
      ? h('div', {
          className: 'roost-dropdown-pop', role: 'listbox', ref: pop,
          style: {
            left: pos ? pos.left : 0, top: pos ? pos.top : 0,
            minWidth: pos ? Math.max(pos.width, 110) : 110,
          },
        }, list.map((o, i) => h('button', {
          key: String(o.value), type: 'button', role: 'option',
          'aria-selected': String(o.value) === String(value) ? 'true' : 'false',
          className: 'roost-dropdown-opt'
            + (o.disabled ? ' disabled' : '')
            + (i === active ? ' active' : '')
            + (String(o.value) === String(value) ? ' on' : ''),
          'aria-disabled': o.disabled ? 'true' : undefined,
          onMouseEnter: () => { if (!o.disabled) setActive(i) },
          onClick: () => pick(o),
        }, o.label)))
      : null,
  )
}

export { AtRow, Dropdown, Pill, Sec, dropdownPos, viewportMetrics }
