import { h, useState } from './runtime.mjs'
import { Switch } from './dialogs.mjs'
import { Dropdown } from './controls.mjs'

/**
 * 功能开关组：一个页面「这一页该管哪些开关」的唯一渲染入口。
 *
 * 2026-11-26 之前，33 个开关只长在权限页 Sec 02 里（一整坨平铺），
 * 用户想关「语音条」得先知道它归权限管。现在按 `f.home`（后端下发，
 * 真源在 `src/features.js` 的 `FEATURE_HOME`）分到各功能页，
 * **每个开关只在一处渲染**——同一组不在两页各画一份，
 * 否则两份本地草稿 + 两次 patch 会互相覆盖。
 *
 * 为什么 `featDraft` 放在组件内部而不是提到 RoostPage：
 * 草稿是「正在敲的那个数」的临时态，跟页面同生命周期就够了；
 * 提到顶层反而要给它做 key 清理，多一处能忘的地方。
 *
 * 参数：
 * - `tab`    按 `f.home === tab` 自动取全部（最常用）
 * - `ids`    显式指定（按 id 拆组时用，顺序照给）
 * - `groups` 分小节：`[{ label, ids }]`，给记忆页这种「开关 / 遗忘」两类用
 */
function FeatureGroup({ feat, tab, ids, groups, title, desc, quick, toast, reload, busy }) {
  /** 数值 / 下拉项的编辑草稿：敲字期间不发 patch，失焦或回车才提交 */
  const [draft, setDraft] = useState({})

  const toggleFeat = async (id, on) => {
    const r = await quick('features.patch', { id, on })
    toast(r.message || (r.ok ? '改好了，下一条消息生效' : '没改成'))
    reload()
  }

  const setFeatValue = async (id, value) => {
    const r = await quick('features.patch', { id, value })
    toast(r.message || (r.ok ? '已保存' : '没改成'))
    setDraft((d) => {
      const n = { ...d }
      delete n[id]
      return n
    })
    reload()
  }

  if (!feat) return h('div', { className: 'roost-empty' }, '正在读功能开关…')

  const all = feat.features || []
  const pick = (list) => (list
    ? list.map((id) => all.find((f) => f.id === id)).filter(Boolean)
    : all.filter((f) => f.home === tab))

  const plan = groups && groups.length
    ? (() => {
        /**
         * 显式分组时，**没被任何组点到名的开关自动落进「其他」**。
         *
         * 这样以后给这一页新增一个开关（`FEATURE_HOME` 指到这里），
         * 就算没人回来改这份分组清单，它也会出现在页面上，
         * 而不是静默消失——分组是视觉问题，漏项是功能问题。
         */
        const covered = new Set(groups.flatMap((g) => g.ids || []))
        const rest = all.filter((f) => f.home === tab && !covered.has(f.id))
        return [
          ...groups.map((g) => ({ label: g.label, items: pick(g.ids) })),
          ...(rest.length ? [{ label: '其他', items: rest }] : []),
        ]
      })()
    : [{ label: '', items: pick(ids) }]

  const renderRow = (f) => {
    const kind = f.kind || 'toggle'
    const isToggle = kind === 'toggle'
    const on = !!feat.on?.[f.id]
    const blocked = !on && feat.blocked?.[f.id]
    /** 非布尔项的当前值来自 `feat.settings`，不来自 `feat.on` */
    const cur = feat.settings?.[f.id] ?? f.default
    const curDraft = draft[f.id]

    let control
    if (isToggle) {
      control = h(Switch, {
        on,
        disabled: busy || !!blocked,
        title: blocked || '',
        label: f.label || f.id,
        onToggle: (next) => toggleFeat(f.id, next),
      })
    } else if (kind === 'select') {
      /** 当前值不在预设选项里 = 用户填过「自定义」 */
      const known = (f.options || []).some((o) => String(o.value) === String(cur))
      const opts = [
        ...(f.options || []).map((o) =>
          h('option', { key: String(o.value), value: String(o.value) }, o.label)),
        ...(f.custom ? [h('option', { key: '__custom', value: '__custom' }, '自定义…')] : []),
        ...(!known && !f.custom
          ? [h('option', { key: '__cur', value: String(cur) }, String(cur))]
          : []),
      ]
      control = h('div', { className: 'cap-ctl' },
        h(Dropdown, {
          className: 'roost-input',
          style: { width: '100%', padding: '3px 8px', fontSize: 11.5 },
          value: curDraft !== undefined ? String(curDraft)
            : (known ? String(cur) : (f.custom ? '__custom' : String(cur))),
          disabled: busy,
          onChange: (e) => {
            const v = e.target.value
            if (v === '__custom') {
              setDraft((d) => ({ ...d, [f.id]: '__custom' }))
              return
            }
            setFeatValue(f.id, v)
          },
        }, opts),
        (f.custom && (curDraft === '__custom' || (!known && curDraft === undefined)))
          ? h('input', {
              type: 'number', min: f.min, max: f.max,
              defaultValue: known ? '' : String(cur),
              disabled: busy,
              onKeyDown: (e) => { if (e.key === 'Enter') e.target.blur() },
              onBlur: (e) => {
                const v = String(e.target.value ?? '').trim()
                if (v) setFeatValue(f.id, v)
              },
            })
          : null,
      )
    } else {
      /** number：编辑期用草稿，失焦 / 回车才提交 */
      control = h('input', {
        type: 'number',
        className: 'cap-num',
        min: f.min,
        max: f.max,
        value: curDraft !== undefined ? curDraft : String(cur ?? ''),
        disabled: busy,
        onChange: (e) => setDraft((d) => ({ ...d, [f.id]: e.target.value })),
        onKeyDown: (e) => { if (e.key === 'Enter') e.target.blur() },
        onBlur: (e) => {
          const v = String(e.target.value ?? '').trim()
          const clear = () => setDraft((d) => {
            const n = { ...d }; delete n[f.id]; return n
          })
          /**
           * 清空输入框 = 放弃这次编辑，**不能发 patch**。
           *
           * 后端 `normalizeSetting` 现在会拒空值（返回 400），
           * 但更早在前端挡掉能少一次无谓请求和一句报错 toast。
           * 以前这里把 `''` 提交上去，`Number('')` 是 0，
           * 会把 `queueMax` 静默改成 0（关掉排队）。
           */
          if (!v) return clear()
          /**
           * 按数值比较：'02' / '2 ' 和 2 是同一个值，不必多发一次 patch。
           * 但 `cur` 若是空串 / null（后端异常返回），`Number(cur)` 会得 0——
           * 那时用户真想填 0 会被误判成「没改」而丢掉提交，所以先判 cur 是否有效。
           */
          const curValid = cur !== '' && cur !== null && cur !== undefined
          if (v === String(cur ?? '') || (curValid && Number(v) === Number(cur))) return clear()
          setFeatValue(f.id, v)
        },
      })
    }

    return h('div', { key: f.id, className: 'cap-row' },
      control,
      h('div', { className: 'cap-row-b' },
        h('div', null, f.label, f.risky ? ' 🔴' : ''),
        h('div', { className: 'roost-note', style: { margin: 0 } }, f.desc),
        isToggle && !on
          ? h('div', { className: 'roost-note', style: { margin: 0 } }, `关掉之后：${f.offHint}`)
          : null,
        !isToggle
          ? h('div', { className: 'roost-note', style: { margin: 0 } },
              `当前 ${cur}${f.max !== undefined ? ` · 可填 ${f.min}–${f.max}` : ''}`)
          : null,
        blocked ? h('div', { className: 'roost-note', style: { margin: 0 } }, `⚠️ ${blocked}`) : null,
      ),
    )
  }

  const shownPlan = plan.filter((g) => g.items.length)
  if (!shownPlan.length) return h('div', { className: 'roost-empty' }, '这一页暂时没有可调的开关')

  return h('div', null,
    title ? h('div', { className: 'cap-group-t' }, title) : null,
    desc ? h('div', { className: 'roost-note', style: { marginBottom: 6 } }, desc) : null,
    ...shownPlan.map((g) => h('div', { key: g.label || 'all', className: 'cap-group' },
      g.label ? h('div', { className: 'cap-group-t' }, g.label) : null,
      h('div', { className: 'cap-group-b' }, ...g.items.map(renderRow)),
    )),
  )
}

export { FeatureGroup }
