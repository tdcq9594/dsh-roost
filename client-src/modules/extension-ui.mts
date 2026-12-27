import { h, useCallback, useEffect, useRef, useState } from './runtime.mjs'
import { EXT_POST } from './extension-info.mjs'
import { API, get } from './requests.mjs'
import { Dropdown, Sec } from './controls.mjs'
import { ExtClientsBlock } from './extension-clients.mjs'

/** 接口：给独立会话发 /v1 客户端令牌 */
/**
 * 6.1 扩展声明的页面。
 *
 * 只渲染**数据**，不执行扩展的任何代码：宿主已经把字段按白名单挑好、
 * 值也收敛成标量（字符串截断、url 只留 http/https），这里连 HTML 都不拼，
 * 全部当文本子节点传进去。`javascript:` 那种值在服务端就被清空了。
 *
 * 三种 kind 的呈现差别只有排版：table 对齐成列、cards 一卡一条、
 * log 一行一条。**不给扩展自定义样式的能力**——那等于让它控制面板外观，
 * 而面板上还有主人的记忆和配置。
 */
function ExtUiPage({ id, toast, themeVars = null }) {
  const [d, setD] = useState(null)
  /** 沙箱 iframe 的句柄：既要拿 `contentWindow` 校验来源，也要回消息 */
  const frameRef = useRef(null)
  /**
   * 把面板主题递给扩展页面（个性化页开关控制，默认 null = 不发）。
   * 必须在 iframe load 之后发：页面文档这时才建好，垫片的消息监听才挂上。
   * 沙箱页面是 opaque origin，postMessage 的 targetOrigin 只能用 '*'，
   * 但 contentWindow 是从 ref 拿的，不会发到别的 frame。
   */
  const sendTheme = () => {
    const f = frameRef.current
    if (!themeVars || !f || !f.contentWindow) return
    try { f.contentWindow.postMessage({ type: 'roost:theme', vars: themeVars }, '*') } catch { /* 页面已走 */ }
  }
  /**
   * D3：已挂载期间主题快照变化再发一次（首挂载由 iframe onLoad 负责）。
   * 用序列化 key 而不是 themeVars 对象身份当依赖：父组件每次重渲染都会
   * 重新构造对象，按身份比会每次都重发。
   */
  const themeKey = themeVars ? JSON.stringify(themeVars) : ''
  const lastThemeKeyRef = useRef(themeKey)
  useEffect(() => {
    if (lastThemeKeyRef.current === themeKey) return
    lastThemeKeyRef.current = themeKey
    sendTheme()
  }, [themeKey])

  /**
   * 沙箱页面的**唯一通道**。
   *
   * 页面是 opaque origin（`sandbox` 没给 `allow-same-origin`），它既读不到
   * 父窗口，也不能直接调面板 API。所有操作都走这里：
   *   页面 `fetch('/roost/api/quick')` → 注入的垫片转成 `postMessage`
   *   → 这里按 `viaExt` 转发 → 服务端按该扩展**实际授予的 scope** 判权
   *   → 结果回给页面。
   *
   * `viaExt` **只从这里填**：页面载荷里带的同名字段一律忽略，
   * 否则页面自称「我是 ext:manage」就能越权。
   */
  useEffect(() => {
    const onMsg = async (e) => {
      const f = frameRef.current
      if (!f || !f.contentWindow || e.source !== f.contentWindow) return
      const m = e.data
      if (!m || m.type !== 'roost:quick' || !m.id) return
      let status = 200
      let body
      try {
        body = await EXT_POST(String(m.op || ''), m.arg || {}, { viaExt: id })
        if (body && body.ok === false) status = 403
      } catch (err) {
        status = 500
        body = { ok: false, message: String((err && err.message) || err) }
      }
      try {
        f.contentWindow.postMessage({ type: 'roost:reply', id: m.id, ok: status < 400, status, body }, '*')
      } catch { /* 页面已经走了 */ }
    }
    window.addEventListener('message', onMsg)
    return () => window.removeEventListener('message', onMsg)
  }, [id])
  /** 设置表单：`null` = 还没改过，直接用服务端返回的当前值 */
  const [cfgDraft, setCfgDraft] = useState(null)
  const [cfgSecrets, setCfgSecrets] = useState({})
  const [cfgBusy, setCfgBusy] = useState(false)
  const [cfgErr, setCfgErr] = useState('')

  const load = useCallback(async () => {
    const r = await get('/extensions/ui/data?id=' + encodeURIComponent(id))
    setD(r || { ok: false, message: '没拿到数据' })
  }, [id])
  useEffect(() => { load() }, [load])

  if (!d) return h('div', { className: 'roost-empty' }, '读着…')

  /**
   * 表单与动作按钮。
   *
   * 都是**声明式**的：扩展在清单里写「显示哪些设置项」「有哪些按钮」，
   * 这里只负责画控件。设置读写走宿主已有的 `extensions.config.get/save`
   * （secret 仍然只显示「已设置 / 未设置」）；按钮只把动作名交给宿主
   * 入队，由扩展自己取走执行 —— 面板里不执行扩展代码。
   */
  const cfg = d.config && d.config.ok ? d.config : null
  const formKeys = d.form?.keys || []
  const cfgSpec = (cfg?.spec || []).filter((f) => {
    if (!d.form?.enabled) return false
    return formKeys.length ? formKeys.includes(f.key) : true
  })
  const val = (f) => (cfgDraft && Object.hasOwn(cfgDraft, f.key) ? cfgDraft[f.key] : cfg?.values?.[f.key])
  const setVal = (key, v) => setCfgDraft((prev) => ({ ...(prev || cfg?.values || {}), [key]: v }))
  const inputStyle = {
    width: '100%', boxSizing: 'border-box', padding: '5px 8px', borderRadius: 6,
    border: '1px solid var(--line-soft)', background: 'transparent',
    color: 'inherit', fontSize: 12, fontFamily: 'inherit',
  }
  const saveCfg = async () => {
    setCfgBusy(true); setCfgErr('')
    try {
      const values = { ...(cfgDraft || cfg?.values || {}) }
      const secrets = {}
      for (const [k, v] of Object.entries(cfgSecrets)) if (v !== undefined) secrets[k] = v
      const r = await EXT_POST('extensions.config.save', { id, values, secrets })
      if (!r.ok) { setCfgErr(r.message || '保存失败'); return }
      toast(r.message || '已保存')
      setCfgSecrets({}); setCfgDraft(null)
      await load()
    } finally { setCfgBusy(false) }
  }
  const fieldRow = (f) => {
    const k = f.key
    const label = h('div', { style: { fontSize: 11.5, marginBottom: 3 } },
      f.label,
      f.hint ? h('span', { className: 'roost-muted' }, ' · ' + f.hint) : null)
    if (f.secret) {
      const typed = cfgSecrets[k]
      const isSet = Boolean(cfg?.secretSet?.[k])
      const ph = typed === undefined
        ? (isSet ? '已设置（留空不改）' : '未设置')
        : (typed === '' ? '保存后清除' : '保存后覆盖')
      return h('div', { key: k, style: { marginTop: 10 } }, label,
        h('input', {
          type: 'password', autoComplete: 'off', spellCheck: false, style: inputStyle,
          placeholder: ph, value: typed || '',
          onChange: (e) => setCfgSecrets({ ...cfgSecrets, [k]: e.target.value }),
        }))
    }
    if (f.type === 'boolean') {
      return h('label', {
        key: k, style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, cursor: 'pointer' },
      },
        h('input', { type: 'checkbox', checked: val(f) === true, onChange: (e) => setVal(k, e.target.checked) }),
        h('span', { style: { fontSize: 12 } }, f.label),
        f.hint ? h('span', { className: 'roost-muted', style: { fontSize: 11 } }, f.hint) : null)
    }
    if (f.type === 'select') {
      return h('div', { key: k, style: { marginTop: 10 } }, label,
        h(Dropdown, {
          style: inputStyle, value: val(f) ?? '',
          onChange: (e) => setVal(k, e.target.value),
        }, (f.options || []).map((o) => {
          const ov = typeof o === 'object' ? o.value : o
          const ol = typeof o === 'object' ? (o.label ?? o.value) : o
          return h('option', { key: String(ov), value: String(ov) }, String(ol))
        })))
    }
    const type = f.type === 'number' ? 'number' : 'text'
    return h('div', { key: k, style: { marginTop: 10 } }, label,
      h('input', {
        type, style: inputStyle,
        placeholder: f.placeholder || '',
        min: f.min, max: f.max,
        value: val(f) ?? '',
        onChange: (e) => {
          const raw = e.target.value
          setVal(k, type === 'number' ? (raw === '' ? '' : Number(raw)) : raw)
        },
      }))
  }
  const pending = new Set(d.pendingActions || [])
  const actionsRow = (d.actions || []).length
    ? h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 } },
      d.actions.map((a) => h('button', {
        key: a.id, type: 'button', className: 'roost-btn',
        title: '交给扩展执行，几秒后刷新看结果',
        onClick: async () => {
          if (a.confirm && !window.confirm(`确定执行「${a.label}」？`)) return
          const r = await EXT_POST('extensions.ui.action', { id, action: a.id })
          toast(r.message || (r.ok ? '已交给扩展' : '没交上'))
          await load()
        },
      }, pending.has(a.id) ? `${a.label} · 排队中` : a.label)))
    : null
  const formBlock = cfgSpec.length
    ? h('div', {
      style: {
        border: '1px solid var(--line-soft)', borderRadius: 8,
        padding: '10px 12px', marginBottom: 10,
      },
    },
      h('div', { style: { fontWeight: 600, fontSize: 12.5, marginBottom: 2 } },
        d.form?.title || '设置'),
      h('div', { className: 'roost-muted', style: { fontSize: 11, marginBottom: 4 } },
        '改完点「保存」；标着 secret 的项只存宿主，不回显明文。'),
      cfgSpec.map(fieldRow),
      cfgErr ? h('div', { className: 'roost-note', style: { color: 'var(--warn)' } }, cfgErr) : null,
      h('div', { style: { marginTop: 10 } },
        h('button', {
          type: 'button', className: 'roost-btn', disabled: cfgBusy,
          onClick: saveCfg,
        }, cfgBusy ? '保存中…' : '保存')))
    : null

  const head = h('div', null,
    h(Sec, {
      title: d.view?.title || d.name || id,
      right: h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
        h('span', { className: 'roost-muted', style: { fontSize: 11 } },
          d.updatedAt
            ? `更新于 ${new Date(d.updatedAt).toLocaleString()}`
            : '还没有更新时间'),
        h('button', { type: 'button', className: 'roost-btn', onClick: load }, '刷新')),
    },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '这个页面由扩展声明、由面板按数据渲染——扩展不能往面板里放代码，只能提供数据、设置项和按钮名。'),
    ),
    actionsRow,
    formBlock,
  )

  /**
   * 自带页面：扩展写自己的 HTML，面板用 iframe 装进来。
   *
   * 同源（`/ext-pages` 是面板自己的路由），所以页面里可以直接
   * `fetch('/roost/api/quick')` 读写设置、点按钮。宿主不再限制它能画什么。
   */
  /**
   * 自带页面：**整页交给扩展**，面板不再包标题、说明、表单。
   *
   * 早先的写法是 `h('div', null, head, iframe)`，结果旧 head（标题 + 说明 +
   * 表单）和扩展页面上下叠在一起，看着像两个页面。扩展页面自己就有标题，
   * 外层再画一遍纯属重复。
   */
  if (d.page) {
    return h('iframe', {
      ref: frameRef,
      onLoad: sendTheme,
      src: API + '/ext-pages?id=' + encodeURIComponent(id) + '&file=' + encodeURIComponent(d.page),
      title: d.nav?.label || id,
      /**
       * **沙箱**（2026-11-21）：不给 `allow-same-origin`，页面变成 opaque
       * origin——读不到父窗口、带不上面板 cookie、直接 fetch 面板接口会被
       * CORS 挡。能力收窄到「注入垫片转发的那几个 op」，且服务端再按
       * 该扩展声明过的 scope 判一次。
       *
       * 几个 `allow-*` 不是随手加的，是 5 个存量页面实测要用的：
       *   · `allow-modals`  —— `confirm()`（删人设卡/预设共 10 处）；
       *   · `allow-popups`  —— `target="_blank"` 打开 B 站（4 处）；
       *   · `allow-forms`   —— 页面里的表单提交。
       * 少了 `allow-modals` 的表现是**静默返回 false**，删除按钮全失效。
       */
      sandbox: 'allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox',
      /** 剪贴板要单独授权（imagegen 的「复制」按钮） */
      allow: 'clipboard-write',
      style: {
        width: '100%', height: 'calc(100vh - 136px)', minHeight: 480,
        border: 0, display: 'block', background: 'transparent',
      },
    })
  }

  if (d.ok === false) {
    return h('div', null, head,
      h('div', { className: 'roost-note', style: { color: 'var(--warn)' } },
        d.message || '这个扩展还没产出数据'),
      h('div', { className: 'roost-note' },
        '扩展把数据写到它自己目录下的 JSON 文件里（清单的 ui.view.source.file），面板只读不执行。'
        + '第一次装完通常要等它跑一次才有内容。'))
  }

  const fields = d.view?.fields || []
  const rows = Array.isArray(d.rows) ? d.rows : []
  if (!rows.length) {
    return h('div', null, head, h('div', { className: 'roost-empty' }, '暂时没有内容'))
  }

  /**
   * 按字段类型渲染一个值。
   *
   * 七种类型全部只是**排版**：服务端已经把值收敛成标量（字符串截断、
   * url/image 只留 http(s)、progress 夹到 0–100、time 是毫秒数），
   * 这里不做任何解析，也不拼 HTML——React 会把字符串当文本转义。
   */
  const cell = (f, row) => {
    const v = row[f.key]
    if (v === '' || v == null) return ''
    if (f.type === 'url') {
      return h('a', {
        href: v, target: '_blank', rel: 'noreferrer noopener',
        style: { color: 'var(--accent, inherit)', textDecoration: 'underline' },
      }, String(v))
    }
    if (f.type === 'image') {
      return h('img', {
        src: v, alt: f.label, loading: 'lazy',
        style: { maxHeight: 120, maxWidth: '100%', borderRadius: 6, display: 'block' },
      })
    }
    if (f.type === 'tag') {
      return h('span', {
        style: {
          display: 'inline-block', padding: '0 6px', borderRadius: 4, fontSize: 10.5,
          background: 'rgba(128,128,128,.16)', marginRight: 4,
        },
      }, String(v))
    }
    if (f.type === 'progress') {
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, width: '100%' } },
        h('span', { style: { flex: 1, height: 6, borderRadius: 3, background: 'rgba(128,128,128,.2)' } },
          h('span', {
            style: { display: 'block', height: '100%', borderRadius: 3, width: `${v}%`, background: 'var(--ok, #2a9d5c)' },
          })),
        h('span', { style: { fontSize: 10.5, flex: '0 0 auto' } }, `${v}%`))
    }
    if (f.type === 'time') {
      const t = Number(v)
      return t > 0 ? new Date(t).toLocaleString() : ''
    }
    return String(v)
  }

  const kind = d.view?.kind || 'table'

  /** list：一行一条，没有列头，最省地方 */
  if (kind === 'list') {
    const [first, ...rest] = fields
    return h('div', null, head,
      h('div', { className: 'roost-list roost-scroll', style: { maxHeight: 520 } },
        rows.map((r, i) => h('div', { key: i, className: 'roost-item' },
          h('span', { className: 't', style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
            first ? h('span', { style: { fontSize: 12 } }, cell(first, r)) : null,
            rest.map((f) => (r[f.key] === '' || r[f.key] == null
              ? null
              : h('span', { key: f.key, className: 'roost-muted', style: { fontSize: 11 } },
                `${f.label} ${cell(f, r)}`))))))),
      d.truncated ? h('div', { className: 'roost-note' }, '内容太多，只显示前一部分') : null)
  }

  if (kind === 'cards') {
    const [first, ...rest] = fields
    return h('div', null, head,
      h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(240px,1fr))', gap: 8 } },
        rows.map((r, i) => h('div', {
          key: i,
          style: { border: '1px solid var(--line-soft)', borderRadius: 8, padding: 10 },
        },
          h('div', { style: { fontWeight: 600, marginBottom: 4, fontSize: 12.5, lineHeight: 1.5 } },
            first ? cell(first, r) : ''),
          rest.map((f) => {
            if (r[f.key] === '' || r[f.key] == null) return null
            /** 图片整宽放在卡片里，不写「封面：」——图本身就是内容 */
            if (f.type === 'image') {
              return h('div', { key: f.key, style: { margin: '4px 0 6px' } }, cell(f, r))
            }
            return h('div', { key: f.key, className: 'roost-muted', style: { fontSize: 11.5, lineHeight: 1.6 } },
              `${f.label}：`, cell(f, r))
          }))),
      ),
      d.truncated ? h('div', { className: 'roost-note' }, '内容太多，只显示前一部分') : null)
  }

  if (kind === 'log') {
    return h('div', null, head,
      h('div', { className: 'roost-list roost-scroll', style: { maxHeight: 480 } },
        rows.map((r, i) => h('div', { key: i, className: 'roost-item', style: { alignItems: 'flex-start' } },
          h('span', { className: 't' },
            fields.map((f, fi) => h('span', {
              key: f.key,
              style: fi === 0
                ? { marginRight: 8 }
                : { marginRight: 8, opacity: .8, fontSize: 11.5 },
            }, cell(f, r))))))),
      d.truncated ? h('div', { className: 'roost-note' }, '内容太多，只显示前一部分') : null)
  }

  /** table：列多、要比对时用它 */
  return h('div', null, head,
    h('div', { className: 'roost-list roost-scroll', style: { maxHeight: 520 } },
      h('div', {
        className: 'roost-item',
        style: { fontWeight: 600, position: 'sticky', top: 0, background: 'var(--surface, transparent)', fontSize: 11.5 },
      }, fields.map((f) => h('span', { key: f.key, style: { flex: '1 1 0', minWidth: 0 } }, f.label))),
      rows.map((r, i) => h('div', { key: i, className: 'roost-item' },
        fields.map((f) => h('span', {
          key: f.key,
          style: { flex: '1 1 0', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 11.5 },
        }, cell(f, r)))))),
    d.truncated ? h('div', { className: 'roost-note' }, '内容太多，只显示前一部分') : null)
}

function ExtApiTab({ toast }) {
  return h(ExtClientsBlock, { toast })
}

export { ExtApiTab, ExtUiPage }
