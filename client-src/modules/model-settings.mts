import { h, useEffect, useState } from './runtime.mjs'
import { post } from './requests.mjs'
import { Dropdown, Sec } from './controls.mjs'
import { TargetPicker, buildTargetOptions, resolveTargetLabel, targetBotContextOf, targetOfflineHintOf } from './target-picker.mjs'

/**
 * 模型：聊天用哪个、按聊天单独选、清单里有什么。
 *
 * 以前这一页是「provider / model 两个输入框 + 四个按钮」：得先知道 DSH 里
 * 它们分别叫什么，拼错一个字母就整轮报「找不到模型」，而报错点离面板很远，
 * 用户根本联想不到是这里填错了。
 *
 * 现在改成从 DSH 的清单里选（`model.list`），并把能力一起显示出来：
 * 思考强度不支持的模型选了也不会传下去，看图能力「未知」和「看不了」要能分清。
 *
 * **清单拿不到时退回手填**（宿主没暴露 `ctx.llm`、或者 provider 全没登录），
 * 功能不因为清单没拉到就整页不能改。
 */
function ModelBlock({ toast, currentChatId, config, saveCfg, chats = null, chatsErr = '', setupSt = null, status = null }) {
  const [info, setInfo] = useState(null)
  const [cat, setCat] = useState(null)
  const [catErr, setCatErr] = useState('')
  const [busy, setBusy] = useState(false)
  /** `provider::model` → 测速结果文案 */
  const [ping, setPing] = useState({})
  const [open, setOpen] = useState(false)
  const [add, setAdd] = useState({ kind: 'c2c', id: '', sel: '' })
  const [manual, setManual] = useState({ provider: '', model: '' })

  const call = async (op, arg) => {
    const r = await post('/quick', { op, arg: arg || {}, chatId: '' })
    if (r?.ok === false && r?.message) toast(r.message)
    return r
  }
  /** 测速失败不该弹提示条：它本来就有一列结果在下面，失败原因写在那里 */
  const quiet = async (op, arg) => post('/quick', { op, arg: arg || {}, chatId: '' })

  /**
   * 一次把两张表拉齐：`model.get` 是「现在用的是什么」，`model.list` 是
   * 「能选什么」。少一张，下拉里就是空值，用户会以为配置丢了。
   */
  const load = async (refresh) => {
    setBusy(true)
    try {
      const [g, l] = await Promise.all([
        quiet('model.get', {}),
        quiet('model.list', { refresh: Boolean(refresh) }),
      ])
      if (g && g.ok !== false) setInfo(g)
      if (l && l.ok !== false) {
        setCat(l)
        setCatErr('')
      } else {
        setCat({ list: [] })
        setCatErr(String(l?.message || '读不到模型清单'))
      }
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => { load(false) }, [])

  const apply = async (arg, okText) => {
    setBusy(true)
    try {
      const r = await call('model.set', arg)
      if (r?.ok) toast(okText)
      await load(false)
    } finally {
      setBusy(false)
    }
  }

  const list = Array.isArray(cat?.list) ? cat.list : []
  const keyOf = (m) => (m && m.provider && m.model ? m.provider + '::' + m.model : '')
  const valOf = (sel) => (sel && sel.provider && sel.model ? sel.provider + '::' + sel.model : '')
  const split = (v) => {
    const s = String(v || '')
    if (!s) return null
    const [p, ...rest] = s.split('::')
    return { provider: p, model: rest.join('::') }
  }
  const labelOf = (v) => {
    const hit = list.find((m) => keyOf(m) === v)
    return hit ? hit.name : (split(v)?.model || '')
  }

  /** 「聊天用的模型」：自己设的默认优先，没设就是 DSH 的全局默认 */
  const mine = valOf(info?.defaultSel)
  const eff = info?.effective || info?.global || null
  /** 宿主老版本回的是字符串（'provider / model'），新版本回对象，两种都得能显示 */
  const effTxt = eff ? (typeof eff === 'string' ? eff : [eff.provider, eff.model].filter(Boolean).join(' / ')) : ''
  const effCap = list.find((m) => keyOf(m) === keyOf(eff)) || null
  /** 测速对象：设了自己的默认就测它，否则测 DSH 那个 */
  const pingTarget = split(mine) || (eff && eff.provider && eff.model ? { provider: eff.provider, model: eff.model } : null)

  /** 下拉选项：清单 + 「跟随 DSH 默认」。当前值不在清单里（模型被删）也要能看见 */
  const optsOf = (cur, withNone = true, noneLabel = '跟随 DSH 默认') => {
    const out = (withNone ? [{ value: '', label: noneLabel }] : [])
      .concat(list.map((m) => ({ value: keyOf(m), label: m.name + (m.provider ? '｜' + m.provider : '') })))
    if (cur && !out.some((o) => o.value === cur)) {
      out.unshift({ value: cur, label: (split(cur)?.model || cur) + '（清单里没找到）' })
    }
    return out
  }

  const select = (value, opts, onChange, width?) => h(Dropdown, {
    className: 'roost-input',
    style: { width: width || 260 },
    value: value || '',
    onChange: (e) => onChange(e.target.value),
  }, opts.map((o) => h('option', { key: o.value || 'none', value: o.value }, o.label)))

  /**
   * 分段选择器。选中那段用主按钮色：原生的 radio 在这套深色皮里太小，
   * 而两个按钮挨着放又看不出「这是一组、只能选一个」。
   */
  const seg = (value, opts, onChange, disabled?) => h('div', {
    style: { display: 'inline-flex', border: '1px solid var(--line)', borderRadius: 8, overflow: 'hidden' },
  }, opts.map((o, i) => h('button', {
    key: String(o.value),
    type: 'button',
    disabled: Boolean(disabled),
    className: value === o.value ? 'roost-primary' : 'roost-btn',
    style: {
      borderRadius: 0, padding: '5px 13px',
      border: 'none', borderLeft: i ? '1px solid var(--line)' : 'none',
    },
    onClick: () => onChange(o.value),
  }, o.label)))

  /** 一行：左边标签 + 说明，右边控件；窄侧栏自动折行 */
  const row = (label, hint, control) => h('div', {
    style: {
      display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap',
      padding: '10px 0', borderTop: '1px solid var(--line-soft)',
    },
  },
    h('div', { style: { flex: '1 1 210px', minWidth: 150 } },
      h('div', { style: { fontSize: 12.5, fontWeight: 650 } }, label),
      hint ? h('div', { className: 'roost-note', style: { margin: '2px 0 0' } }, hint) : null),
    h('div', { style: { flex: '0 0 auto', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } }, control),
  )

  const test = async (sel) => {
    if (!sel?.provider || !sel?.model) return
    const k = keyOf(sel)
    setPing((p) => ({ ...p, [k]: '测速中…' }))
    const r = await quiet('model.ping', { provider: sel.provider, model: sel.model })
    setPing((p) => ({ ...p, [k]: r?.ok ? (Number(r.ms) / 1000).toFixed(1) + ' 秒' : '失败：' + (r?.message || '') }))
  }

  /**
   * 思考强度：`''` = 不指定（让模型用自己的默认档）。
   *
   * 不给「不支持就别选」的硬拦——档位是 adapter 私有的不透明 id，
   * 清单里没查到不等于一定不支持（宿主可能只是没公布）。所以只是把提示写清楚，
   * 真传的时候 `pickReasoningEffort` 还会再校验一次，不认就不传。
   */
  const efforts = [
    { value: '', label: '不指定' },
    { value: 'off', label: '关' },
    { value: 'minimal', label: '最低' },
    { value: 'low', label: '低' },
    { value: 'medium', label: '中' },
    { value: 'high', label: '高' },
    { value: 'xhigh', label: '很高' },
    { value: 'max', label: '最高' },
  ]
  const noReasoning = Boolean(effCap && effCap.reasoning === null)
  const effortHint = noReasoning
    ? '这个模型没有公布思考强度，选了也不会传下去'
    : effCap && effCap.reasoning
      ? '这个模型支持：' + effCap.reasoning.efforts.join(' / ') + '；聊天建议「低」，回得快'
      : '聊天建议「低」，回得快；模型认不认这一档由 DSH 兜底'

  /** 视觉能力：true = 总是发，false = 不发，'auto' = 问 DSH 这个模型能不能看图 */
  const rawVision = config ? (config.roostHost?.vision ?? true) : true
  const vision = rawVision === 'auto' ? 'auto' : (rawVision === false ? 'off' : 'on')
  const visionHint = vision === 'off'
    ? '收到图片只给一行文字提示，不会把图发给模型'
    : vision === 'on'
      ? '总是把图发给模型；模型其实看不了的话，带图那一轮可能报错'
      : effCap && effCap.vision === true
        ? 'DSH 说这个模型能看图，照常发'
        : effCap && effCap.vision === false
          ? 'DSH 说这个模型看不了图，自动降级成文字提示'
          : 'DSH 没声明，照样发；确实看不了就手动选「不发」'
  const setVision = async (v) => {
    if (typeof saveCfg !== 'function') return
    const r = await saveCfg({ roostHost: { vision: v === 'auto' ? 'auto' : v === 'on' } })
    toast(r?.ok === false ? (r.message || '没存上') : '视觉能力已改（下一轮生效）')
  }

  /**
   * 007：看图模型。单独挑一个能看图的模型来转述聊天图片，转述文字再交给
   * 当前聊天模型（聊天模型可以是纯文本）。空 = 跟随聊天模型（沿用上面的
   * 「视觉能力」判定，行为与旧版一致）。存到 `roostHost.visionModel`。
   */
  const vmCfg = config?.roostHost?.visionModel || {}
  const vmKey = vmCfg.provider && vmCfg.model ? `${vmCfg.provider}::${vmCfg.model}` : ''
  const vmHit = vmKey && list.length ? list.find((m) => keyOf(m) === vmKey) || null : null
  const setVisionModel = async (v) => {
    if (typeof saveCfg !== 'function') return
    const s = split(v)
    const r = await saveCfg({
      roostHost: {
        visionModel: s ? { provider: s.provider, model: s.model } : { provider: '', model: '' },
      },
    })
    toast(r?.ok === false
      ? (r.message || '没存上')
      : (s ? '看图模型已改（下一轮生效）' : '看图模型已改回跟随聊天模型（下一轮生效）'))
  }

  /**
   * 超大图压缩：超过模型图片上限时先压一轮（靠功能包里的 ffmpeg）。
   * 关掉就是旧行为——直接跳过、只给模型一行「图太大」。
   */
  const compressImages = config ? (config.roostHost?.compressImages !== false) : true
  const setCompress = async (v) => {
    if (typeof saveCfg !== 'function') return
    const r = await saveCfg({ roostHost: { compressImages: v } })
    toast(r?.ok === false ? (r.message || '没存上') : (v ? '超大图会先压缩再发' : '超大图直接跳过'))
  }
  /**
   * 入站图片缓存（U14）：默认开；关掉后退回每次下载（热生效），
   * 已缓存文件不自动删除（纯缓存，可手动删 media-cache 目录）。
   */
  const mediaCacheOn = config ? (config.roostHost?.mediaCache?.enabled !== false) : true
  const setMediaCache = async (v) => {
    if (typeof saveCfg !== 'function') return
    const r = await saveCfg({ roostHost: { mediaCache: { enabled: v } } })
    toast(r?.ok === false ? (r.message || '没存上') : (v ? '入站图片缓存已开' : '入站图片缓存已关（退回每次下载）'))
  }
  /** 单张上限（MB）：默认 5，1–50 之间；超出先用 ffmpeg 压到这个值以下 */
  const imageMaxMB = Number(config?.roostHost?.imageMaxMB) > 0 ? Number(config.roostHost.imageMaxMB) : 5
  const setImageMaxMB = async (raw) => {
    if (typeof saveCfg !== 'function') return
    const s = String(raw ?? '').trim()
    /** 空 = 默认 5；0 / 负数按 1（提示文案写的就是 1–50）；非数字回落 5 */
    const n0 = s === '' ? 5 : Number(s)
    const n = Math.round(Math.max(1, Math.min(50, Number.isFinite(n0) ? n0 : 5)))
    const r = await saveCfg({ roostHost: { imageMaxMB: n } })
    toast(r?.ok === false ? (r.message || '没存上') : `读图上限已设为 ${n}MB（下一轮生效）`)
  }

  const kinds = info?.byKindAll || {}
  const exceptions = Object.entries(info?.byChat || {})
    .map(([id, sel]: [string, any]) => ({ id, sel }))
    .filter((x) => x.sel && x.sel.provider && x.sel.model)
  /** 011：按会话选模型的共用目标选择器选项（只读已加载的 /chats 与当前机器人身份） */
  const targetBot = targetBotContextOf(status, setupSt)
  const targetOptions = buildTargetOptions(chats, targetBot)
  const targetOfflineHint = targetOfflineHintOf(targetBot)

  return h('div', null,
    h(Sec, {
      n: '01',
      title: '聊天用的模型',
      right: h('button', {
        type: 'button', className: 'roost-btn', disabled: busy,
        onClick: () => load(true),
      }, busy ? '读着…' : '刷新'),
    },
      h('div', { className: 'roost-note', style: { marginTop: 2 } },
        '新建的 QQ 会话按这里的设置来；已有会话改完从那个聊天的下一轮消息起生效。'
        + (effTxt ? 'DSH 全局：' + effTxt : 'DSH 还没有默认模型')),

      row('思考强度', effortHint,
        seg(info?.effort || '', efforts, (v) => apply({ effort: v }, v ? '思考强度已改' : '已改成跟随模型默认'), false)),

      row('视觉能力', visionHint,
        config
          ? seg(vision, [
              { value: 'auto', label: '自动' },
              { value: 'on', label: '总是发' },
              { value: 'off', label: '不发' },
            ], (v) => setVision(v))
          : h('span', { className: 'roost-note', style: { margin: 0 } }, '读取配置…')),

      row('看图模型', '单独挑一个能看图的模型来转述聊天图片，转述文字再交给当前聊天模型（聊天模型可以是纯文本）。留空 = 跟随聊天模型',
        config
          ? h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
              h(Dropdown, {
                className: 'roost-input', style: { width: 260 },
                value: vmKey,
                onChange: (e) => setVisionModel(e.target.value),
              },
                h('option', { value: '' }, '跟随聊天模型'),
                vmKey && cat && !vmHit
                  ? h('option', { value: vmKey }, `${vmCfg.model || vmKey}（已不在模型清单里）`)
                  : null,
                list.map((m) => h('option', {
                  key: keyOf(m),
                  value: keyOf(m),
                }, `${m.name || m.model}`
                  + (m.vision === true ? '（能看图）' : m.vision === false ? '（看不了图）' : '')))),
              !cat ? h('span', { className: 'roost-note', style: { margin: 0 } }, '正在查模型…') : null,
              vmHit && vmHit.vision === false
                ? h('span', { style: { color: '#c8752a' } }, '这个模型看不了图，转述不了，会退回原路径')
                : null)
          : h('span', { className: 'roost-note', style: { margin: 0 } }, '读取配置…')),

      row('读图上限', '单张图超过这个大小就先压缩（压不下来才跳过）。默认 5MB，1–50 之间；改小是给「模型只肯收小图」留的口子',
        config
          ? h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
              h('input', {
                /**
                 * 非受控输入必须带 key：保存成功后配置变了（7.6 存成 8），
                 * 没有 key 就不会重挂，框里还停在旧值，再失焦又存一遍。
                 */
                key: `imgmax-${imageMaxMB}`,
                type: 'number', min: 1, max: 50, step: 1,
                className: 'roost-input', style: { width: 84 },
                defaultValue: String(imageMaxMB),
                onKeyDown: (e) => { if (e.key === 'Enter') e.currentTarget?.blur?.() },
                onBlur: (e) => {
                  const v = String(e.target?.value ?? '').trim()
                  if (v && Number(v) !== imageMaxMB) setImageMaxMB(v)
                },
              }),
              h('span', { className: 'roost-note', style: { margin: 0 } }, 'MB'))
          : h('span', { className: 'roost-note', style: { margin: 0 } }, '读取配置…')),

      row('超大图压缩', '超过上限的图先压到能发再给模型看；压缩要用「功能包 → 媒体」里的 ffmpeg，没装就只回一句「图太大」',
        config
          ? seg(compressImages ? 'on' : 'off', [
              { value: 'on', label: '压缩后发' },
              { value: 'off', label: '直接跳过' },
            ], (v) => setCompress(v === 'on'))
          : h('span', { className: 'roost-note', style: { margin: 0 } }, '读取配置…')),

      row('入站图片缓存', '同一张图重复出现（引用 / 抓表情 / 回看）直接读本地缓存、少下一次；关闭后退回每次下载，已缓存文件不自动删除',
        config
          ? seg(mediaCacheOn ? 'on' : 'off', [
              { value: 'on', label: '开' },
              { value: 'off', label: '关' },
            ], (v) => setMediaCache(v === 'on'))
          : h('span', { className: 'roost-note', style: { margin: 0 } }, '读取配置…')),

      row('模型', '选了就用它当所有聊天的默认；「跟随 DSH 默认」= 用你在 DSH 里平时那个',
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          select(mine, optsOf(mine), (v) => apply(
            v ? { default: split(v) } : { default: { off: true } },
            v ? '已设为默认模型' : '已改回跟随 DSH 默认',
          )),
          pingTarget ? h('button', {
            type: 'button', className: 'roost-btn', disabled: busy,
            onClick: () => test(pingTarget),
          }, '测速') : null,
          pingTarget && ping[keyOf(pingTarget)]
            ? h('span', { className: 'roost-note', style: { margin: 0 } }, ping[keyOf(pingTarget)])
            : null,
        )),

      /** 清单没拉到时的退路：仍然能手填（老面板就是这个操作方式） */
      catErr
        ? h('div', {
            style: { marginTop: 12, padding: '10px 12px', border: '1px solid var(--line)', borderRadius: 10 },
          },
            h('div', { className: 'roost-note', style: { margin: 0 } }, '没用上清单：' + catErr),
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8, alignItems: 'center' } },
              h('input', {
                className: 'roost-input', style: { width: 150 }, placeholder: 'provider',
                value: manual.provider, onChange: (e) => setManual({ ...manual, provider: e.target.value }),
              }),
              h('input', {
                className: 'roost-input', style: { width: 190 }, placeholder: 'model',
                value: manual.model, onChange: (e) => setManual({ ...manual, model: e.target.value }),
              }),
              h('button', {
                type: 'button', className: 'roost-primary',
                disabled: busy || !manual.provider.trim() || !manual.model.trim(),
                onClick: () => apply(
                  { default: { provider: manual.provider.trim(), model: manual.model.trim() } },
                  '已设为默认模型',
                ),
              }, '手填并设为默认'),
            ),
          )
        : null,
    ),

    h(Sec, { n: '02', title: '按聊天选模型' },
      h('div', { className: 'roost-note', style: { marginTop: 2 } },
        '顺序：这个聊天 > 私聊 / 群聊默认 > 上面那个默认模型 > DSH 全局。'
        + '没配的那一级自动往下用；选的模型在 DSH 里找不到时也自动退回。'
        + '只有你能在这里改，聊天里的人换不了。'),
      targetOfflineHint ? h('div', { className: 'roost-tp-warn', style: { marginTop: 4 } }, targetOfflineHint) : null,
      h('label', {
        style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, marginTop: 6 },
        title: '按用途分别指定推理强度；默认开。关掉就都用同一个档位',
      },
        h('input', {
          type: 'checkbox', checked: config?.model?.effortByKind !== false,
          disabled: !saveCfg || Boolean(busy),
          onChange: (e) => saveCfg({
            model: { ...(config?.model || {}), effortByKind: Boolean(e.target.checked) },
          }),
        }), '按用途分推理强度（默认开：闲聊省一点，琢磨事用高一档）'),

      row('私聊默认', '所有私聊用它；单个 QQ 的例外在下面加',
        select(valOf(kinds.c2c), optsOf(valOf(kinds.c2c), true, '跟随上一级'), (v) => {
          const s = split(v)
          return s
            ? apply({ kind: 'c2c', ...s }, '已设为私聊默认')
            : apply({ kind: 'c2c', off: true }, '私聊改回跟随上一级')
        })),

      row('群聊默认', '所有群用它；单个群的例外在下面加',
        select(valOf(kinds.group), optsOf(valOf(kinds.group), true, '跟随上一级'), (v) => {
          const s = split(v)
          return s
            ? apply({ kind: 'group', ...s }, '已设为群聊默认')
            : apply({ kind: 'group', off: true }, '群聊改回跟随上一级')
        })),

      h('div', { style: { marginTop: 12 } },
        h('button', {
          type: 'button', className: 'roost-btn',
          onClick: () => setOpen(!open),
        }, (open ? '收起' : '展开') + '单个 QQ / 群的例外（' + exceptions.length + '）')),

      open
        ? h('div', { style: { marginTop: 10 } },
            exceptions.length === 0
              ? h('div', { className: 'roost-note', style: { margin: '0 0 10px' } }, '还没有单独设置的聊天。')
              : h('div', { className: 'roost-list' },
                  exceptions.map((x) => h('div', { key: x.id, className: 'roost-item' },
                    h('span', { className: 'd' }, x.sel.kind === 'group' ? '群' : x.sel.kind === 'c2c' ? '私聊' : '聊天'),
                    h('span', { className: 't', title: String(x.id) }, resolveTargetLabel(targetOptions, x.id)),
                    h('span', { className: 'd' }, labelOf(valOf(x.sel))),
                    h('button', {
                      type: 'button', className: 'roost-btn', disabled: busy,
                      onClick: () => apply({ chatId: x.id, off: true }, '已恢复该聊天默认'),
                    }, '移除'),
                  ))),

            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 10 } },
              seg(add.kind, [{ value: 'c2c', label: '私聊' }, { value: 'group', label: '群' }],
                (v) => setAdd({ ...add, kind: v })),
              h(TargetPicker, {
                options: targetOptions,
                value: add.id,
                onSelect: (id, opt) => setAdd((cur) => ({
                  ...cur,
                  id,
                  kind: opt && (opt.kind === 'group' || opt.kind === 'c2c') ? opt.kind : cur.kind,
                })),
                placeholder: add.kind === 'c2c' ? '搜群名或 chatId（私聊是 openid）' : '搜群名或 chatId',
                ariaLabel: add.kind === 'c2c' ? '按会话选模型的私聊目标' : '按会话选模型的群目标',
                loading: chats === null && !chatsErr,
                error: chatsErr || '',
                allowManual: true,
                style: { flex: '1 1 210px', minWidth: 190 },
              }),
              h('button', {
                type: 'button', className: 'roost-btn', disabled: !currentChatId,
                title: currentChatId ? '填当前聊天' : '先在「记忆」页选一个聊天',
                onClick: () => setAdd({ ...add, id: String(currentChatId) }),
              }, '用当前会话'),
              select(add.sel, optsOf(add.sel, false).length
                ? [{ value: '', label: '选模型' }].concat(optsOf(add.sel, false))
                : [{ value: '', label: '清单里没有可选的模型' }],
              (v) => setAdd({ ...add, sel: v }), 230),
              h('button', {
                type: 'button', className: 'roost-primary',
                disabled: busy || !add.id || !add.sel,
                onClick: () => {
                  const s = split(add.sel)
                  if (!s) return
                  apply({ chatId: add.id, kind: add.kind, ...s }, '已设为该聊天模型')
                  setAdd({ ...add, id: '' })
                },
              }, '添加'),
            ),
          )
        : null,
    ),

    h(Sec, {
      n: '03',
      title: '可用的模型',
      right: h('span', { className: 'roost-note', style: { margin: 0 } },
        list.length ? '共 ' + list.length + ' 个' : ''),
    },
      cat === null
        ? h('div', { className: 'roost-empty' }, '读着…')
        : list.length === 0
          ? h('div', { className: 'roost-empty' }, catErr || 'DSH 没有列出模型')
          : h('div', null,
              h('div', { className: 'roost-note', style: { marginTop: 2 } },
                '「测速」是真的问一次模型（花一点点额度），看它回一句话要多久。'),
              h('div', { className: 'roost-list' },
                list.map((m) => h('div', { key: keyOf(m), className: 'roost-item' },
                  h('span', { className: 't' }, m.name + (m.provider ? '｜' + m.provider : '')),
                  h('span', { className: 'd' },
                    m.reasoning ? '思考 ' + m.reasoning.efforts.join('/') : '无思考档'),
                  h('span', { className: 'd' },
                    m.vision === true ? '能看图' : m.vision === false ? '看不了图' : '看图未知'),
                  ping[keyOf(m)] ? h('span', { className: 'd' }, ping[keyOf(m)]) : null,
                  h('button', {
                    type: 'button', className: 'roost-btn', disabled: busy,
                    onClick: () => test(m),
                  }, '测速'),
                  h('button', {
                    type: 'button', className: 'roost-btn', disabled: busy,
                    onClick: () => apply(
                      { default: { provider: m.provider, model: m.model } },
                      '已设为默认模型',
                    ),
                  }, '用这个'),
                ))),
            ),
    ),
  )
}

export { ModelBlock }
