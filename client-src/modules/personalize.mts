import { h, useEffect, useRef, useState } from './runtime.mjs'
import { NAV_GROUPS, navGroupOf } from './navigation.mjs'
import { ACCENT_PRESETS, PROTECTED_TABS, accentOf, appearanceVarsOf, applyPinnedOrder, applyPreviewToRoot, defaultUiPrefs, isPrefTabId, mergeCardBg, moveTabInGroup, orderTabs, readCardBg, readExtTheme, tabDisplayName, tabLabel } from './preferences.mjs'
import { Sec } from './controls.mjs'
import { GRow } from './group-chat.mjs'
import { Switch } from './dialogs.mjs'

/**
 * 个性化：菜单顺序与显示 / 强调色 / 动效 / 导出导入。
 *
 * 两条边界写死在页面里（不是藏在代码注释里，用户看不到就等于没有）：
 *   · **隐藏 ≠ 关功能**：只从导航拿掉入口，功能照常跑，要真关去「权限」页；
 *   · 偏好**只存在这台浏览器**，换机器要自己把下面那段 JSON 搬过去。
 *
 * 所有状态都在 `RoostPage`（`uiPref` / `setPrefs`），本组件只负责画和改——
 * 放自己 state 里会出现「本页变了、导航和颜色没变」。
 */
function PersonalizeTab({ uiPref, setPrefs, toast, extPages = [], initialGroup = 'self', rootRef = null, tabLabels = {}, onRename = null, pinned = [], onTogglePin = null }) {
  const [editGroup, setEditGroup] = useState(() => (
    NAV_GROUPS.some((x) => x.id === initialGroup) ? initialGroup : 'self'
  ))
  /** 去个性化管理：再次进入时同步到目标页所在组（不让 tabHint 变了还停在旧组） */
  useEffect(() => {
    if (initialGroup && NAV_GROUPS.some((x) => x.id === initialGroup)) setEditGroup(initialGroup)
  }, [initialGroup])
  /**
   * 外观草稿（U65-2）：`null`=未改动；只活在本组件里，不写盘也不让 RoostPage 重渲染。
   * 控件值读 `draft ?? uiPref`；预览直接写 `.roost-root` 的变量/类。
   */
  const [draft, setDraft] = useState(null)
  /** 导出/导入 JSON 的文本草稿（原 `draft` 改名，语义不变） */
  const [jsonDraft, setJsonDraft] = useState(null)
  const eff = draft ?? uiPref
  const dirty = draft !== null
  const committedRef = useRef(uiPref)
  committedRef.current = uiPref
  /** 把根节点同步成给定偏好的外观（取消/卸载恢复已提交值，不是简单删键） */
  const restoreRoot = (pref) => {
    const v = appearanceVarsOf(pref)
    applyPreviewToRoot(rootRef && rootRef.current, v.style, v.classes)
  }
  /** 外部（父级 setPrefs / 恢复默认 / 导入）改动 uiPref 后丢弃草稿并还原根节点 */
  useEffect(() => {
    setDraft(null)
    restoreRoot(uiPref)
  }, [uiPref])
  /** 切页/卸载：还原已提交外观，避免未应用变量泄漏到其他页 */
  useEffect(() => () => { restoreRoot(committedRef.current) }, [])
  const g = NAV_GROUPS.find((x) => x.id === editGroup) || NAV_GROUPS[1]
  const hidden = new Set(uiPref.hidden || [])
  /** U65 B3：固定到组顶（独立 pins 键）；与导航共用同一 applyPinnedOrder 分区 */
  const pinSet = new Set(Array.isArray(pinned) ? pinned : [])
  const cardBg = readCardBg(eff.cardBg)
  /**
   * 当前的扩展页：按 `nav.group` 归到所属分组，和静态页一起排/一起藏。
   * 只认这一刻真实存在的扩展——偏好里卸载后残留的 `ext:*` 不会出现在列表里。
   */
  const groupExt = (Array.isArray(extPages) ? extPages : [])
    .filter((p) => p && p.id && (navGroupOf(`ext:${p.id}`, extPages)?.id || '') === g.id)
    .map((p) => [`ext:${p.id}`, String(p.nav?.label || p.name || p.id)])
  /** tab key → 显示名：扩展页用它自己声明的 label，不显示 `ext:xxx` 裸 key；自定义名优先 */
  const labelOf = (id) => {
    const hit = groupExt.find(([x]) => x === id)
    return tabDisplayName(id, hit ? hit[1] : tabLabel(id), tabLabels)
  }
  /** 本组全部页签：静态声明 + 扩展页；扩展页接在后面 */
  const groupIds = g.tabs.concat(groupExt.map(([id]) => id))

  /** 每次改动都清掉 04 的 JSON 草稿：否则先编辑过 textarea、再动 01/02/03，
   *  下面那段 JSON 会停在改之前的样子，用户以为没生效 */
  const clearJsonDraft = () => { setJsonDraft(null) }

  /**
   * 外观改动（U65-2）：只更新本地草稿 + 直接写根节点预览，
   * 不调用 setPrefs、不写 localStorage、不触发 RoostPage 重渲染。
   */
  const patchAppearance = (next) => {
    const base = draft ?? uiPref
    const merged = { ...base, ...next }
    if (next && Object.prototype.hasOwnProperty.call(next, 'cardBg')) {
      merged.cardBg = mergeCardBg(base.cardBg, next.cardBg)
    }
    setJsonDraft(null)
    setDraft(merged)
    const v = appearanceVarsOf(merged)
    applyPreviewToRoot(rootRef && rootRef.current, v.style, v.classes)
  }

  /** 应用：把完整草稿一次提交给 RoostPage（写盘由父级 uiPref effect 做一次） */
  const applyDraft = () => {
    if (draft === null) return
    const next = draft
    setJsonDraft(null)
    setPrefs(next)
    setDraft(null)
    restoreRoot(next)
    toast('已应用')
  }

  /** 取消：丢弃草稿并把根节点恢复为**已提交** uiPref 的外观（不写盘） */
  const cancelDraft = () => {
    if (draft === null) return
    setDraft(null)
    restoreRoot(uiPref)
  }

  /** 上下移：以「当前可见顺序」为基准重写这一组的 order，隐藏页接在后面。
   *  U65 B3：固定分隔段共用 moveTabInGroup 第 6 参（固定只与固定换，非固定不能越过固定） */
  const move = (id, dir) => {
    clearJsonDraft()
    setDraft(null)
    restoreRoot(uiPref)
    setPrefs((prev) => moveTabInGroup(prev, g, groupIds, id, dir, pinSet))
  }

  const toggleHidden = (id) => {
    if (PROTECTED_TABS.includes(id)) {
      toast(`「${labelOf(id)}」是恢复入口，不能隐藏`)
      return
    }
    const wasHidden = hidden.has(id)
    clearJsonDraft()
    setDraft(null)
    restoreRoot(uiPref)
    setPrefs((prev) => {
      const cur = prev.hidden || []
      return { ...prev, hidden: wasHidden ? cur.filter((x) => x !== id) : [...cur, id] }
    })
    /** 当前页不跳走（与深链口径一致），只说去哪找 */
    toast(wasHidden
      ? `「${labelOf(id)}」回到导航`
      : `「${labelOf(id)}」已从导航隐藏，Alt+K 还能找到`)
  }

  const resetAll = () => {
    const defs = defaultUiPrefs()
    setJsonDraft(null)
    setDraft(null)
    setPrefs(defs)
    restoreRoot(defs)
    toast('已恢复默认（只重置这一页的五项；外观改动已重置）')
  }

  /** 导入：**逐字段校验，坏字段丢字段**，不整份拒绝 */
  const importJson = () => {
    let raw = null
    const text = jsonDraft === null ? JSON.stringify(uiPref) : jsonDraft
    try { raw = JSON.parse(text) } catch (e) { toast('这段不是合法 JSON：' + e.message); return }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { toast('要一段对象 JSON'); return }
    const next = {
      hidden: Array.isArray(raw.hidden)
        ? raw.hidden.filter((x) => isPrefTabId(x) && !PROTECTED_TABS.includes(x))
        : [],
      order: {},
      accent: ACCENT_PRESETS.some((a) => a.id === raw.accent) ? raw.accent : 'host',
      anim: raw.anim !== false,
      cardBg: readCardBg(raw.cardBg),
      extTheme: readExtTheme(raw.extTheme),
    }
    if (raw.order && typeof raw.order === 'object' && !Array.isArray(raw.order)) {
      for (const [k, list] of Object.entries(raw.order)) {
        if (Array.isArray(list)) next.order[k] = list.filter(isPrefTabId)
      }
    }
    setPrefs(next)
    setDraft(null)
    setJsonDraft(null)
    restoreRoot(next)
    toast('已导入（坏字段会被丢掉，不会整份失败）')
  }

  /* 组内列表：先按用户顺序排；固定块在可见区最前（所见即所得，隐藏行接后） */
  const baseIds = orderTabs(g, groupIds, uiPref)
  const visibleIds = applyPinnedOrder(orderTabs(g, groupIds.filter((x) => !hidden.has(x)), uiPref), pinSet)
  const ids = applyPinnedOrder(baseIds.filter((x) => !hidden.has(x)), pinSet)
    .concat(baseIds.filter((x) => hidden.has(x)))
  /** 样例卡自身 inline style 与根节点同源（都来自 appearanceVarsOf） */
  const preview = appearanceVarsOf(eff)

  return h('div', null,
    /**
     * 外观实时预览（U65-2）：常驻状态条 + 应用/取消。
     * 「预览中（未应用）」只在有草稿时高亮；未改动时两个按钮禁用。
     */
    h('div', {
      className: 'roost-appearance-bar' + (dirty ? ' is-dirty' : ''),
      role: 'status', 'aria-live': 'polite',
    },
      h('span', { className: 'roost-appearance-state' },
        dirty ? '预览中（未应用）' : '当前外观已生效'),
      h('span', { className: 'roost-appearance-tip' },
        '强调色、卡片背景与动效会先即时预览；点「应用」才保存，取消恢复已应用外观；切页会丢弃未应用草稿。'),
      h('div', { className: 'roost-appearance-actions' },
        h('button', {
          type: 'button', className: 'roost-btn roost-btn-primary',
          disabled: !dirty, onClick: applyDraft,
        }, '应用'),
        h('button', {
          type: 'button', className: 'roost-btn',
          disabled: !dirty, onClick: cancelDraft,
        }, '取消')),
    ),
    /** 小号样例卡：样式颜色全走令牌/变量，纯装饰不抢读屏 */
    h('div', {
      className: 'roost-appearance-preview',
      'aria-hidden': 'true',
      style: preview.style,
    },
      h('div', { className: 'roost-ap-head' },
        h('span', { className: 'roost-ap-title' }, '外观预览样例'),
        h('span', null, '强调色 · 卡片底 · 动效')),
      h('div', { className: 'roost-ap-card' },
        h('div', { className: 'roost-ap-row' },
          h('span', { className: 'roost-ap-label' }, '分节标题'),
          h('span', { className: 'roost-ap-pill' }, '药丸标签')),
        h('p', { className: 'roost-ap-text' },
          '这是一段说明文字：强调色会落在主按钮、药丸、开关与焦点环上，卡片底展示当前颜色与透明度。'),
        h('div', { className: 'roost-ap-actions' },
          h('span', { className: 'roost-ap-btn roost-ap-primary' }, '主操作'),
          h('span', { className: 'roost-ap-btn' }, '次操作')),
        h('div', { className: 'roost-ap-row' },
          h('span', { className: 'roost-ap-label' }, '开关'),
          h('span', { className: 'roost-ap-switch', 'data-on': eff.anim !== false ? '1' : '0' }))),
    ),
    /* 01 菜单顺序与显示 */
    h(Sec, { n: '01', title: '菜单顺序与显示' },
      h('div', { className: 'roost-note' },
        '隐藏只是从这里拿掉入口，功能照常运行；要真关某个功能，去「权限」页改开关。'
        + '顺序只影响组内，一级分组不跟着变。扩展页跟着它声明的分组一起排、一起藏。'),
      h('div', { className: 'roost-pf-grp' },
        NAV_GROUPS.map((x) => h('button', {
          key: x.id, type: 'button',
          'data-on': x.id === g.id ? '1' : '0',
          'aria-pressed': x.id === g.id ? 'true' : 'false',
          onClick: () => setEditGroup(x.id),
        }, x.label))),
      ids.map((id) => {
        const prot = PROTECTED_TABS.includes(id)
        const vi = visibleIds.indexOf(id)
        const isExt = id.startsWith('ext:')
        const isPinned = pinSet.has(id)
        /** 与 navMenuItemsOf 同分段边界：固定块内只与固定换；非固定不能越过固定块 */
        const prevPinned = vi > 0 && pinSet.has(visibleIds[vi - 1])
        const nextPinned = vi >= 0 && vi < visibleIds.length - 1 && pinSet.has(visibleIds[vi + 1])
        const upDisabled = vi <= 0 || (!isPinned && prevPinned)
        const downDisabled = vi < 0 || vi >= visibleIds.length - 1 || (isPinned && !nextPinned)
        const name = labelOf(id)
        return h(GRow, {
          key: id,
          label: name + (prot ? '（固定）' : '') + (isExt ? '（扩展）' : ''),
          hint: id === 'personalize'
            ? '本页自己：藏了就再也进不来，所以锁着'
            : (id === 'express' ? '含「听语音」唯一入口，关语音也不藏' : ''),
        },
          h('span', { className: 'roost-pf-pin' },
            h('button', {
              type: 'button',
              'aria-pressed': isPinned ? 'true' : 'false',
              'aria-label': `${isPinned ? '取消固定' : '固定到组顶'}：${name}`,
              title: isPinned ? '已固定到组顶（点击取消；只改显示顺序）' : '固定到组顶（只改显示顺序）',
              disabled: !isPinned && visibleIds.length <= 1,
              onClick: () => { if (typeof onTogglePin === 'function') onTogglePin(id) },
            }, isPinned ? '取消固定' : '固定')),
          h('span', { className: 'roost-pf-order' },
            h('button', {
              type: 'button', title: '上移', 'aria-label': `把${name}上移`,
              disabled: upDisabled, onClick: () => move(id, -1),
            }, '↑'),
            h('button', {
              type: 'button', title: '下移', 'aria-label': `把${name}下移`,
              disabled: downDisabled, onClick: () => move(id, 1),
            }, '↓'),
            h('button', {
              type: 'button', title: '改名', 'aria-label': `给${name}改名`,
              disabled: typeof onRename !== 'function',
              onClick: (e) => {
                if (typeof onRename === 'function') {
                  onRename(id, e && e.currentTarget ? e.currentTarget : null)
                }
              },
            }, '改名')),
          h(Switch, {
            on: !hidden.has(id), label: `${name}显示`, disabled: prot,
            title: prot ? '受保护，不能隐藏' : (hidden.has(id) ? '已隐藏' : '显示中'),
            onToggle: () => toggleHidden(id),
          }),
        )
      }),
    ),

    /* 02 强调色 */
    h(Sec, { n: '02', title: '强调色' },
      h('div', { className: 'roost-note' },
        '只换面板自己的强调色（选中下划线、药丸底、焦点环），不改宿主的背景与文字。'
        + '这几个值都算过对比度；「跟随宿主」会跟 DSH 的深浅主题自己变。'),
      h('div', { className: 'roost-swatches' },
        ACCENT_PRESETS.map((a) => h('button', {
          key: a.id, type: 'button',
          className: 'roost-swatch' + (a.id === 'host' ? ' host' : ''),
          'data-on': eff.accent === a.id ? '1' : '0',
          'aria-pressed': eff.accent === a.id ? 'true' : 'false',
          title: a.label, 'aria-label': a.label,
          onClick: () => patchAppearance({ accent: a.id }),
        }, h('span', { style: a.dark ? { background: a.dark } : null })))),
      h('div', { className: 'roost-note' },
        '当前：' + accentOf(eff.accent).label
        + (eff.accent === 'host' ? '（跟随 DSH 主题）' : `（${accentOf(eff.accent).dark}）`)),
    ),

    /* 03 卡片背景 */
    h(Sec, { n: '03', title: '卡片背景' },
      h('div', { className: 'roost-note' },
        '所有页的分节共用这一张卡片底（含本页）。颜色与透明度分开设：'
        + '「跟随主题」沿用宿主底色 + 强调色淡混，默认透明度 50%。'),
      h(GRow, {
        label: '背景颜色',
        hint: '只改卡片底，不动文字与主题；即时预览，点「应用」后保存',
      },
        h('input', {
          type: 'color', className: 'roost-pf-color',
          value: /^#[0-9a-f]{6}$/i.test(cardBg.color) ? cardBg.color : '#ffffff',
          'aria-label': '卡片背景颜色',
          onChange: (e) => patchAppearance({ cardBg: { color: e.target.value } }),
        }),
        h('button', {
          type: 'button', className: 'roost-btn',
          onClick: () => patchAppearance({ cardBg: { color: '' } }),
        }, '跟随主题')),
      h(GRow, {
        label: '透明度',
        hint: '0% 完全不透明，100% 全透明；默认 50%',
      },
        h('input', {
          type: 'range', min: 0, max: 100, step: 5, className: 'roost-pf-alpha',
          value: cardBg.alpha, 'aria-label': '卡片背景透明度',
          onChange: (e) => patchAppearance({ cardBg: { alpha: Number(e.target.value) } }),
        }),
        h('span', { className: 'roost-g-unit' }, `${cardBg.alpha}%`)),
      h(GRow, {
        label: '扩展页面跟随主题',
        hint: '打开后，扩展自带的页面会收到面板的强调色与卡片底色（点「应用」后生效）；扩展自己的 CSS 要用这些变量才会变',
      },
        h(Switch, {
          on: eff.extTheme === true, label: '扩展页面跟随主题',
          title: eff.extTheme === true ? '已跟随（应用后生效）' : '关闭（扩展用自己原来的样式）',
          onToggle: () => patchAppearance({ extTheme: eff.extTheme !== true }),
        })),
    ),

    /* 04 动效 */
    h(Sec, { n: '04', title: '动效' },
      h(GRow, {
        label: '界面动画',
        hint: '分节入场、切页淡入、指示呼吸圈、按钮回弹；关掉之后全部静止',
      },
        h(Switch, {
          on: eff.anim !== false, label: '界面动画',
          onToggle: (v) => patchAppearance({ anim: v }),
        })),
    ),

    /* 05 导出与导入 */
    h(Sec, { n: '05', title: '导出与导入' },
      h('div', { className: 'roost-note' },
        '偏好只存在这台浏览器。换电脑时把下面这段复制走，粘回来点「导入」。'),
      h('textarea', {
        className: 'roost-g-area',
        style: { minHeight: 96, fontFamily: 'ui-monospace,Menlo,Consolas,monospace', fontSize: 11.5 },
        value: jsonDraft === null ? JSON.stringify(uiPref, null, 2) : jsonDraft,
        onChange: (e) => setJsonDraft(e.target.value),
        spellCheck: false, 'aria-label': '偏好 JSON',
      }),
      h('div', { style: { display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' } },
        h('button', { type: 'button', className: 'roost-btn', onClick: resetAll }, '恢复默认'),
        h('button', {
          type: 'button', className: 'roost-btn',
          onClick: () => {
            const text = JSON.stringify(uiPref, null, 2)
            setJsonDraft(null)
            /** `typeof` 而不是 `navigator?.`：无 navigator 的环境里后者会抛 */
            try {
              if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                navigator.clipboard.writeText(text)
                toast('已复制到剪贴板')
              } else toast('浏览器不让写剪贴板，请手动选中上面那段')
            } catch { toast('复制失败，请手动选中上面那段') }
          },
        }, '复制'),
        h('button', { type: 'button', className: 'roost-primary', onClick: importJson }, '导入'),
      ),
    ),
  )
}

export { PersonalizeTab }
