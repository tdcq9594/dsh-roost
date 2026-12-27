import { h, useCallback, useEffect, useState } from './runtime.mjs'
import { get, post } from './requests.mjs'
import { GNum, GRow } from './group-chat.mjs'
import { Switch } from './dialogs.mjs'
import { Dropdown, Sec } from './controls.mjs'

/**
 * 机器人自身设置：只用机器人 token 就能改的那部分。
 *
 * 开发者后台里的资料 / 头像 / 回调 / 白名单 / AppSecret 属于**开发者身份**，
 * 要网页登录态，不在这条链上，这里也不给入口。
 *
 * 参数是 `args` 数组（位置参数），协议会展开成 `QQApi[name](...args)`；
 * 和 WebUI `/api/qq/call` 那套 `__target` / `__rest` 对象不是一回事。
 */
/**
 * 「人设 → 资料」：她长什么样、叫什么，以及**她能不能自己改**。
 *
 * 为什么单开一页、不塞进「人格」：人格页管的是「她怎么说话」，这一页管的是
 * 「别人看到的她」。混在一起会让「改个名字」看起来像在改人设。
 *
 * 这一页**只放开关**，不在这儿直接改昵称——改资料要走开发者登录态、要留
 * before/after 快照，那是工具层（`qq_name` / `qq_sign` / `qq_avatar` / `qq_menu`）
 * 的活。面板的职责是定「什么时候允许她动」，不是替她动手。
 */
const PROFILE_KINDS = [
  ['menu', '菜单文案', '私聊那排入口上的一行字，改错了随时能改回来'],
  ['sign', '简介', '别人点开你看到的那句话'],
  ['name', '昵称', '所有人看到的名字；改的时候会连人格自称一起改'],
  ['avatar', '头像', '要上传图片，平台会按内容规范过一遍'],
]

/** 历史里的 before/after 可能是字符串、对象或 null，渲染成一行短摘要 */
function briefValue(v) {
  if (v === null || v === undefined) return '（空）'
  const s = typeof v === 'string' ? v : JSON.stringify(v)
  return s.length > 48 ? s.slice(0, 48) + '…' : s
}

function ProfileTab({ toast }) {
  const [data, setData] = useState(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const r = await get('/self/profile')
      if (r?.ok === false) { setErr(String(r.message || '读不到')); setData(null); return }
      setErr('')
      setData(r)
    } catch (e) {
      setErr(String(e?.message || e))
      setData(null)
    }
  }, [])
  useEffect(() => { load() }, [load])

  /**
   * 保存一段。**不做乐观更新**：这是「关掉就不注册」的硬开关，
   * 界面上先亮起来、实际没存进去，比卡一下更糟。
   */
  const save = useCallback(async (patch) => {
    setBusy(true)
    try {
      const r = await post('/self/profile', { patch })
      if (r?.ok === false) { toast(String(r.message || '保存失败')); return }
      setData((d) => (d ? { ...d, cfg: r.cfg } : d))
    } catch (e) {
      toast('保存失败：' + String(e?.message || e))
    } finally { setBusy(false) }
  }, [toast])

  const clearHistory = useCallback(async () => {
    if (!window.confirm('清空变更记录？清掉之后就没法再退回上一版了（当前资料不受影响）。')) return
    setBusy(true)
    try {
      const r = await post('/self/profile/history/clear', { confirm: true })
      if (r?.ok === false) { toast(String(r.message || '清空失败')); return }
      toast('记录已清空')
      await load()
    } catch (e) {
      toast('清空失败：' + String(e?.message || e))
    } finally { setBusy(false) }
  }, [load, toast])

  /** 退回某一条历史之前的样子。与「清空记录」不同：这一步真的会改平台 */
  const restore = useCallback(async (row) => {
    const label = data?.labels?.[row.kind] || row.kind
    if (!window.confirm(`把「${label}」改回 ${new Date(row.at).toLocaleString()} 之前的样子？`)) return
    setBusy(true)
    try {
      const r = await post('/self/profile/restore', { kind: row.kind, at: row.at })
      if (r?.ok === false) { toast(String(r.message || '退回失败')); return }
      toast(String(r?.note || '已退回'))
      await load()
    } catch (e) {
      toast('退回失败：' + String(e?.message || e))
    } finally { setBusy(false) }
  }, [data, load, toast])

  /**
   * 面板上直接改（人按的，不走「主人确认」那道）。
   * 走同一套写入逻辑，所以历史里照样留痕、照样能退回。
   */
  const applyField = useCallback(async (kind, label, cur) => {
    const v = window.prompt(`新的${label}（留空取消）`, cur || '')
    if (v === null) return
    const val = String(v).trim()
    if (!val) return
    setBusy(true)
    try {
      const r = await post('/self/profile/apply', { kind, value: val })
      if (r?.ok === false) { toast(String(r.message || '没改成')); return }
      toast(`${label}改好了`)
      await load()
    } catch (e) {
      toast('没改成：' + String(e?.message || e))
    } finally { setBusy(false) }
  }, [load, toast])

  /**
   * 跳到 Roost **面板**的「开放平台」页（框架那台自己的网页面板，`#dev`）。
   *
   * 地址由后端给，前端不拼：面板端口（`webui.port`，被占会顺延）与外接协议
   * 端口（`roostHost.url` = `6800+sha1(botId)%100`）是两个数，前端手里没有前者。
   *
   * 为什么是「先 fetch 再 open」而不是直接 open 一条后端 302：
   * 面板 API 有请求栅栏（`fence.js`），浏览器顶层导航带不了自定义头，会 403。
   *
   * 不内嵌扫码：登录是**开发者身份**，票据在框架自己的会话里（`/api/dev/*`），
   * 这边只有机器人 token，拿不到也写不进去。能做的是把门打开，登录完回来点「刷新」。
   */
  const openPlatform = useCallback(async () => {
    setBusy(true)
    try {
      const r = await get('/self/panel')
      if (r?.ok === false || !r?.url) { toast(String(r?.message || '拿不到面板地址')); return }
      window.open(String(r.url), '_blank', 'noopener')
    } catch (e) {
      toast('打不开面板：' + String(e?.message || e))
    } finally { setBusy(false) }
  }, [toast])

  const cfg = data?.cfg || null
  const platform = data?.platform || null
  const bot = platform?.bot?.base || null
  const history = Array.isArray(data?.history) ? data.history : []

  /* ---------- 01 资料现状 ---------- */
  let nowBody
  if (err) {
    nowBody = h('p', { className: 'roost-note' }, err)
  } else if (!data) {
    nowBody = h('p', { className: 'roost-g-desc' }, '读配置中…')
  } else if (!platform?.ok) {
    nowBody = h('p', { className: 'roost-g-desc' }, '框架没连上，读不到平台上的资料。下面那些开关照样能改。')
  } else if (!platform.loggedIn) {
    nowBody = h('p', { className: 'roost-g-desc' },
      '开放平台没登录（改资料走的是开发者登录态，不是机器人 token）。'
      + '点上面「开放平台」打开 Roost 面板那一页扫码登录，回来再点「刷新」，'
      + '这里就会显示她现在的名字、简介和头像。')
  } else {
    const editBtn = (kind, label, cur) => h('button', {
      type: 'button', className: 'roost-btn', disabled: busy,
      onClick: () => applyField(kind, label, cur),
    }, '改')
    const rows = [
      h(GRow, { key: 'name', label: '昵称', hint: '所有人看到的名字' },
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '10px' } },
          h('b', null, bot?.name || '（空）'),
          editBtn('name', '昵称', bot?.name || ''))),
      h(GRow, { key: 'desc', label: '简介', hint: '资料卡上那句话' },
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '10px' } },
          h('span', null, bot?.desc || '（空）'),
          editBtn('sign', '简介', bot?.desc || ''))),
      h(GRow, { key: 'avatar', label: '头像', hint: '平台只回 URL，写回要 avatarId' },
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '10px' } },
          bot?.avatar
            ? h('img', {
                src: bot.avatar, alt: '',
                style: { width: '44px', height: '44px', borderRadius: '50%', objectFit: 'cover' },
              })
            : h('span', null, '（无）'),
          editBtn('avatar', '头像地址', bot?.avatar || ''))),
    ]
    /**
     * 平台自己回的剩余次数。框架读了这个字段，但**没人验证过官方会不会
     * 真的返回**——所以只在它有值的时候显示，不写「还剩 N 次」，更不拿它当限额。
     */
    if (bot && bot.modifyRemain !== null && bot.modifyRemain !== undefined) {
      rows.push(h(GRow, { key: 'remain', label: '平台余量', hint: '框架读到的字段，含义未证实' },
        h('b', null, String(bot.modifyRemain))))
    }
    if (platform.botError) {
      rows.push(h('p', { key: 'boterr', className: 'roost-note' }, '读平台资料失败：' + platform.botError))
    }
    nowBody = h('div', null, rows)
  }

  /* ---------- 02 修改权限 ---------- */
  const switchRows = !cfg
    ? h('p', { className: 'roost-note' }, err || '读配置中…')
    : h('div', null, PROFILE_KINDS.map(([kind, label, hint]) =>
        h(GRow, { key: kind, label, hint: hint + '；间隔 0 = 不限' },
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '12px' } },
            h(Switch, {
              on: !!cfg[kind]?.enabled, disabled: busy, label: label + '开关',
              onToggle: (v) => save({ [kind]: { enabled: v } }),
            }),
            h(GNum, {
              value: cfg[kind]?.cooldownMin ?? 0, min: 0, max: 10080, step: 5,
              unit: '分钟', disabled: busy,
              onSave: (v) => save({ [kind]: { cooldownMin: v } }),
            }),
            /**
             * 菜单没有这两项：它一秒能改回来，为它加确认 / 无人值守判断
             * 只会让「换个说法」比说话还麻烦。
             */
            kind === 'menu'
              ? null
              : h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                  h('span', { className: 'roost-g-unit' }, '需主人确认'),
                  h(Switch, {
                    on: !!cfg[kind]?.confirm, disabled: busy, label: label + '需要主人确认',
                    onToggle: (v) => save({ [kind]: { confirm: v } }),
                  }),
                  h('span', {
                    className: 'roost-g-unit',
                    title: '主动搭话 / 夜间巩固这类没有人在场的轮次',
                  }, '没人看着也允许改'),
                  h(Switch, {
                    on: !!cfg[kind]?.unattended, disabled: busy, label: label + '无人值守也允许改',
                    onToggle: (v) => save({ [kind]: { unattended: v } }),
                  })),
            /**
             * 头像独有：本机图片路径能不能超出数据目录。
             *
             * 开着 = 桌面/相册里随便一张图都能当头像（老行为，默认）；
             * 关掉 = 只认数据目录里的文件。这一项挡的不是主人手滑，是
             * 「提示词注入成功一次就把本机任意图传成公开头像」。
             */
            kind === 'avatar'
              ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                  h('span', {
                    className: 'roost-g-unit',
                    title: '关掉之后只能用数据目录里的图当头像',
                  }, '允许任意路径'),
                  h(Switch, {
                    on: cfg.avatar?.anyPath !== false, disabled: busy, label: '头像允许读任意路径',
                    onToggle: (v) => save({ avatar: { anyPath: v } }),
                  }))
              : null))))

  /* ---------- 03 状态感知 ---------- */
  const awareRows = !cfg
    ? h('p', { className: 'roost-note' }, '读配置中…')
    : h('div', null,
        h(GRow, { label: '情绪', hint: '沿用心情页那套，注入的是自然语言，不是数字' },
          h(Switch, {
            on: !!cfg.awareness?.mood, disabled: busy, label: '情绪感知',
            onToggle: (v) => save({ awareness: { mood: v } }),
          })),
        h(GRow, { label: '安静多久了', hint: '多久没人说话' },
          h(Switch, {
            on: !!cfg.awareness?.silence, disabled: busy, label: '静默感知',
            onToggle: (v) => save({ awareness: { silence: v } }),
          })))

  /* ---------- 04 主动轮次 ---------- */
  const fieldsOf = (cfg?.proactive?.fields || []).filter((x) => x !== 'name')
  const proactiveRows = !cfg
    ? h('p', { className: 'roost-note' }, '读配置中…')
    : h('div', null,
        h(GRow, { label: '允许她主动换', hint: '只在她主动搭话的那一轮' },
          h(Switch, {
            on: !!cfg.proactive?.enabled, disabled: busy, label: '主动改开关',
            onToggle: (v) => save({ proactive: { enabled: v } }),
          })),
        h(GRow, { label: '可以动哪些', hint: '昵称永远需要有人点头' },
          h('span', { style: { display: 'inline-flex', gap: '14px', flexWrap: 'wrap' } },
            PROFILE_KINDS.filter(([k]) => k !== 'name').map(([kind, label]) =>
              h('label', { key: kind, style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                h('input', {
                  type: 'checkbox',
                  checked: fieldsOf.includes(kind),
                  disabled: busy || !cfg.proactive?.enabled,
                  onChange: (e) => {
                    const rest = fieldsOf.filter((x) => x !== kind)
                    save({ proactive: { fields: e.target.checked ? rest.concat(kind) : rest } })
                  },
                }),
                label)))))

  /* ---------- 05 变更记录 ---------- */
  const historyRows = history.length
    ? h('div', null, history.map((r, i) =>
        h('div', { key: i, className: 'roost-g-row' },
          h('div', { className: 'roost-g-label' },
            h('b', null, (data?.labels?.[r.kind] || r.kind) + (r.ok === false ? '（失败）' : '')),
            h('small', null,
              new Date(r.at).toLocaleString()
              + (r.via === 'proactive' ? ' · 她主动改的' : ' · 主人让改的'))),
          h('div', { className: 'roost-g-ctl' },
            h('small', null, briefValue(r.before) + ' → ' + briefValue(r.after)),
            r.ok !== false && r.before
              ? h('button', {
                  type: 'button', className: 'roost-btn', disabled: busy,
                  title: '把这一项改回这次改动之前的样子',
                  onClick: () => restore(r),
                }, '退回')
              : null))))
    : h('p', { className: 'roost-note' }, '还没有记录。')

  return h('div', null,
    h(Sec, {
      n: '01', title: '资料现状',
      right: h('span', { style: { display: 'inline-flex', gap: '8px' } },
        h('button', {
          type: 'button', className: 'roost-btn', onClick: openPlatform, disabled: busy,
          title: '在浏览器里打开 Roost 面板的「开放平台」页（开发者后台，扫码登录）',
        }, '开放平台'),
        h('button', { type: 'button', className: 'roost-btn', onClick: load, disabled: busy }, '刷新')),
    },
      h('div', { className: 'roost-g-card' }, nowBody)),

    h(Sec, { n: '02', title: '修改权限' },
      h('div', { className: 'roost-g-card' },
        h('p', { className: 'roost-g-desc' },
          '关掉某一项，对应的工具就**不注册**——她不是"被拒绝"，是根本看不到这个能力。'
          + '冷却填 0 表示完全不限制。打开「需主人确认」之后，改这一项会先私聊问你一句，'
          + '你回「确认 1234」才真的改，回「不用」就不改。'),
        switchRows)),

    h(Sec, { n: '03', title: '状态感知' },
      h('div', { className: 'roost-g-card' },
        h('p', { className: 'roost-g-desc' },
          '这两项**只影响她会不会想改**，不触发任何动作。关掉之后她照样能改，只是不知道自己现在什么心情。'),
        awareRows)),

    h(Sec, { n: '04', title: '主动轮次' },
      h('div', { className: 'roost-g-card' },
        h('p', { className: 'roost-g-desc' },
          '默认关。打开后，她主动找你的那一轮可以顺手换个说法——不额外多跑一次模型。'
          + '昵称不在这里管：改名字必须有人在场，主动轮次一律改不了。'),
        proactiveRows)),

    h(Sec, {
      n: '05', title: '变更记录',
      right: history.length
        ? h('button', { type: 'button', className: 'roost-btn', onClick: clearHistory, disabled: busy }, '清空记录')
        : null,
    },
      h('div', { className: 'roost-g-card' },
        h('p', { className: 'roost-g-desc' },
          '每次改资料前的旧值都存在本机（含正文，面板可清空）。点某一行的「退回」，'
          + '就是把这一项改回那次改动之前的样子；头一条没有旧值，退不了。'),
        historyRows)),
  )
}

function SelfConfigTab({ toast }) {
  const [idx, setIdx] = useState({})
  const [notice, setNotice] = useState('')
  const [sel, setSel] = useState('getMe')
  const [args, setArgs] = useState('[]')
  const [out, setOut] = useState(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    try {
      const r = await get('/self/methods')
      const m = r?.methods && typeof r.methods === 'object' ? r.methods : {}
      setIdx(m)
      setNotice(r?.ok === false ? String(r.message || '框架方法表没读到，下面按默认风险档显示') : '')
      setArgs(JSON.stringify(m?.getMe?.args ?? [], null, 2))
    } catch (e) {
      setIdx({})
      setNotice(String(e?.message || e))
    }
  }, [])
  useEffect(() => { load() }, [load])
  const names = Object.keys(idx)
  const cur = names.includes(sel) ? sel : (names[0] || '')
  const meta = cur ? idx[cur] : null
  const pick = (name) => {
    setSel(name)
    setArgs(JSON.stringify(idx[name]?.args ?? [], null, 2))
    setOut(null)
  }
  /** 发一次 qq.call。`confirm` 由调用方判好：常用三颗只放只读接口，恒 false */
  const call = async (name, a, needConfirm) => {
    setBusy(true)
    try {
      const r = await post('/self/qq', { method: name, args: a, confirm: needConfirm })
      setOut(r)
      toast(r?.ok === false ? (r.message || '调用失败') : '已执行')
    } catch (e) {
      toast('调用失败：' + String(e?.message || e))
    } finally { setBusy(false) }
  }
  const run = async () => {
    if (!cur || busy) return
    let a
    try { a = JSON.parse(args || '[]') } catch { toast('args 不是合法 JSON'); return }
    if (!Array.isArray(a)) { toast('args 要是数组（位置参数）'); return }
    const risk = String(meta?.risk || 'write')
    const need = risk !== 'read'
    if (need && !window.confirm(`${cur} 属 ${risk} 级操作，确定执行？`)) return
    await call(cur, a, need)
  }
  /**
   * 常用只读接口：主操作摆成按钮。
   *
   * 为什么加：这一页以前只有「选方法 + 手写 JSON 参数」一条路，想看一眼自己
   * 现在叫什么，得先知道 `getMe` 的 args 是一个空数组——普通人到这一步就走了。
   * **只放 `risk=read`**：改菜单、删面板这类写操作留在下面折叠的高级台里，
   * 那里有二次确认、也才有地方逐字核对参数。
   */
  const QUICK = [
    ['getMe', '查身份', '机器人自己的 openid / 昵称 / 头像地址'],
    ['getGlobalMenu', '看全局菜单', '当前私聊那排入口的文案与动作'],
    ['listPanels', '指令面板列表', '每个面板的 id、名称与元素个数'],
  ]
  const quick = (name) => {
    const m0 = idx[name]
    if (!m0) { toast('这个方法表里没有：' + name); return }
    if (String(m0.risk || 'read') !== 'read') { toast('非只读接口请在下面「高级」里手动执行'); return }
    return call(name, Array.isArray(m0.args) ? m0.args : [], false)
  }
  return h('div', null,
    h(Sec, {
      n: '01', title: '机器人自身设置',
      right: h('button', { type: 'button', className: 'roost-btn', onClick: load }, '刷新方法表'),
    },
      h('div', { className: 'roost-g-card' },
        h('p', { className: 'roost-g-desc' },
          '这一页走机器人身份（AppID/Secret → access_token）：查身份、改全局菜单与指令面板。'
          + '参数要手写，是给开发者用的；只想改名字头像的话不用来这一页。'),
        h('p', { className: 'roost-note' },
          '昵称 / 头像 / 简介 / 菜单文案的现状、授权与逐条退回在「人设 → 资料」；'
          + '回调地址与 IP 白名单要去开发者后台；AppSecret 在「接入」页。'),
        notice ? h('p', { className: 'roost-note' }, notice) : null,
        names.length
          ? h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', margin: '10px 0 2px' } },
              QUICK.map(([name, label, hint]) => (idx[name]
                ? h('button', {
                    key: name, type: 'button', className: 'roost-btn',
                    disabled: busy || Boolean(idx[name]?.blocked), title: hint,
                    onClick: () => quick(name),
                  }, label)
                : null)))
          : h('p', { className: 'roost-note' }, '方法表没读到。检查外接协议是否连上、框架是否提供 qq.methods。'),
        /**
         * 高级台默认收起：能调任意方法，但参数是位置数组，只有开发者用得上。
         * 常驻渲染（`details` 只折叠不卸载），切来切去不会丢掉手写的参数。
         */
        names.length
          ? h('details', { style: { marginTop: 10 } },
              h('summary', { style: { cursor: 'pointer', fontSize: 12 } },
                '高级：直接调接口（给开发者）'),
              h(GRow, { label: '接口', hint: '非只读要二次确认；带 <> 的参数是占位符' },
                h(Dropdown, {
                  className: 'roost-g-sel', value: cur, disabled: busy,
                  onChange: (e) => pick(e.target.value),
                },
                  names.map((k) => h('option', { key: k, value: k },
                    `${k}（${idx[k]?.group || '—'} / ${idx[k]?.risk || '—'}）`)))),
              cur
                ? h('div', null,
                    h('p', { className: 'roost-note', style: { marginTop: 8 } },
                      `${meta?.desc || ''} · 风险 ${meta?.risk || '—'} · scope ${meta?.scope || '—'}`
                      + (meta?.blocked ? ' · 框架标为禁止外部调用' : '')),
                    h('p', { className: 'roost-note' },
                      'args 是位置参数数组，会直接展开成 QQApi 的实参；不是 WebUI 那套 __target/__rest 对象。'),
                    h('textarea', {
                      className: 'roost-g-num',
                      style: { width: '100%', minHeight: 120, marginTop: 6, fontFamily: 'monospace' },
                      value: args, disabled: busy, spellCheck: false,
                      onChange: (e) => setArgs(e.target.value),
                      placeholder: '[]',
                    }),
                    h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
                      h('button', {
                        type: 'button', className: 'roost-btn',
                        disabled: busy || meta?.blocked, onClick: () => run(),
                      }, busy ? '执行中…' : '执行')))
                : null)
          : null,
        out
          ? h('pre', {
              className: 'roost-note',
              style: { marginTop: 10, whiteSpace: 'pre-wrap', maxHeight: 320, overflow: 'auto' },
            }, JSON.stringify(out, null, 2))
          : null)),
    h(Sec, { n: '02', title: '权限与限制' },
      h('div', { className: 'roost-g-card' },
        h('p', { className: 'roost-g-desc' },
          '只读接口（getMe / getGlobalMenu / listPanels / getPanel）只要 read scope；'
          + '写接口要 message scope；deletePanel 是 danger，还要 manage scope，框架拒绝时错误会原样显示。'),
        h('p', { className: 'roost-note' },
          '菜单写 5 QPM、面板写 10 QPM；菜单覆盖式 ≤10 项且仅 C2C，面板每机器人 ≤20 个、每个 ≤20 元素。'
          + 'updatePanelTarget 只对 target_type=specific 的面板有效。'),
        h('p', { className: 'roost-note' },
          'AI 工具仍不能调 qq.call：这里只给人从面板点，扩展能力白名单没放开。')))
  )
}

export { ProfileTab, SelfConfigTab }
