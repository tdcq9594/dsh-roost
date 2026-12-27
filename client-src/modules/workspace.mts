import { h, useEffect, useState } from './runtime.mjs'
import { DEFAULT_WORKSPACE_TITLE, get, post } from './requests.mjs'
import { Sec } from './controls.mjs'
import { Switch } from './dialogs.mjs'

/** 工作区：当前挂在哪个目录 + 改名 / 换目录。
 * 2.7：本体挪进「首次设置」，设置页只留一行链接——
 * 工作区属于「装机时定一次」的事，跟配置全文不是一个使用频率。 */
function WorkspaceCard({ saveCfg, toast, numbered = true }) {
  const [ws, setWs] = useState(null)
  const [dir, setDir] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)

  const load = async () => {
    const r = await get('/workspace')
    if (r.ok === false) return toast(r.message || '读不到工作区')
    setWs(r)
    setDir(r.configured?.dir || '')
    /** 没保存过名字时，向导里预填默认名；点保存才写进配置 */
    setName(r.configured?.name || DEFAULT_WORKSPACE_TITLE)
  }
  useEffect(() => { load() }, [])

  const run = async (fn) => {
    setBusy(true)
    try { await fn() } finally { setBusy(false) }
  }

  return h(Sec, {
    n: numbered ? '01' : null,
    title: '工作区',
    right: h('span', { className: 'roost-note', style: { margin: 0 } }, ws?.current?.title || ''),
  },
    h('div', { className: 'roost-note', style: { marginTop: 2 } },
      ws?.current
        ? `当前：${ws.current.title || '(未命名)'} · ${ws.current.path}`
        : '还没有工作区（下一条消息会创建）'),
    h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
      h('input', {
        className: 'roost-input', value: dir,
        placeholder: '目录（留空=数据目录/workspace；__default__=DSH 默认）',
        style: { flex: '1 1 280px' },
        onChange: (e) => setDir(e.target.value),
      }),
      h('input', {
        className: 'roost-input', value: name, placeholder: `名字（留空=${DEFAULT_WORKSPACE_TITLE}）`,
        style: { flex: '0 1 180px' },
        onChange: (e) => setName(e.target.value),
      }),
    ),
    h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
      h('button', {
        type: 'button', className: 'roost-primary', disabled: busy,
        onClick: () => run(async () => {
          const r = await saveCfg({ workspace: { dir, name } })
          if (r.ok === false) return toast(r.message || '没存上')
          toast('工作区设置已保存（下一条消息生效）')
          await load()
        }),
      }, '保存'),
      h('button', {
        type: 'button', className: 'roost-btn', disabled: busy || !ws?.current,
        onClick: () => run(async () => {
          const r = await post('/workspace/rename', { title: name.trim() || DEFAULT_WORKSPACE_TITLE })
          if (r.ok === false) return toast(r.message || '没改成')
          toast('工作区已改名')
          await load()
        }),
      }, '改名'),
    ),
    h('div', { className: 'roost-note', style: { marginTop: 6 } },
      `第一次创建时默认叫「${DEFAULT_WORKSPACE_TITLE}」；之后你自己改过的名字不会被覆盖。`
      + '换目录只影响之后新建的会话；已经在跑的会话仍挂在旧工作区。'),
  )
}

/**
 * 探活身份校验开关（接入页）。
 *
 * 这个开关**不是给普通用户用的**——它防的场景是「同一台机器上跑着两份以上
 * 不同目录的 Roost，探活认到了另一份」，普通用户只有一份，永远碰不到。
 * 但它的误判代价很难自查：界面上只会显示「没在跑」，用户看不出是插件
 * 不认那份 Roost，还是 Roost 真没起来。2026-11 手机端（dsh-go / PRoot）
 * 反馈的「面板开着却永远卡在第 2 步」就是这一类，根因是两边算出的
 * 代码根路径形态不同（软链 / PRoot 路径视图），哈希自然不等。
 *
 * 所以默认关，出问题的用户能在**撞见问题的那一页**就地关掉，
 * 而不是被指去改 JSON。开关存的是 `setup.verifyIdentity`，
 * 后端每轮探活现读，存完立刻生效，不用重启。
 */
function ProbeIdentityCard({ st, saveCfg, toast, reload }) {
  const [busy, setBusy] = useState(false)
  /**
   * 乐观值：点完到 `reload()` 回来之间，开关要先动。
   * `null` = 跟随后端；否则是用户刚点的那个值。
   * 保存失败退回 `null`，让开关弹回真实状态，不留假象。
   */
  const [pending, setPending] = useState(null)
  const on = pending === null ? Boolean(st?.verifyIdentity) : pending

  const toggle = async (next) => {
    if (!saveCfg) return toast('配置不可写，没存上')
    setPending(next); setBusy(true)
    try {
      const r = await saveCfg({ setup: { verifyIdentity: next } })
      if (r && r.ok === false) {
        setPending(null)
        return toast(r.message || '没存上')
      }
      toast(next
        ? '已开启：探活时会核对目录，不符就当作没在跑'
        : '已关闭：只要端口上有 Roost 应答就当它在跑')
      if (reload) await reload()
      setPending(null)
    } finally {
      setBusy(false)
    }
  }

  return h(Sec, {
    title: '探活身份校验',
    right: h('span', { className: 'roost-note', style: { margin: 0 } },
      on ? '已开启（严格）' : '默认关闭'),
  },
    h('div', {
      style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
    },
      h(Switch, {
        on, disabled: busy, label: '探活身份校验',
        title: on ? '点一下关掉（按端口判断）' : '点一下开启（核对目录）',
        onToggle: toggle,
      }),
      h('span', { style: { fontSize: 12.5 } },
        on
          ? '核对端口上这份 Roost 是不是配置目录那份，不符就当作没在跑'
          : '只要候选端口上有 Roost 应答，就当它在跑'),
    ),
    h('div', { className: 'roost-note', style: { marginTop: 8 } },
      '只有「同一台机器上跑着两份以上 Roost」才需要开：候选端口上那份可能不是你要的那份，'
      + '认错了会把配置、密钥、机器人列表串过去。只装一份就关着。'),
    h('div', { className: 'roost-note', style: { marginTop: 4 } },
      '⚠️ 手机端（dsh-go / PRoot）、或「Roost 目录」填的是软链 / 相对路径时，'
      + '两边算出的路径形态可能不同——开了会出现「面板明明开着，这里却说没在跑」。'
      + '碰到就关掉：关掉只影响「是不是同一份」的判断，不影响能不能连上。'),
    h('div', { className: 'roost-note', style: { marginTop: 4 } },
      '存完立刻生效，不用重启：它只影响上面第 2 步「启动 Roost」判「起没起来」的口径。'),
  )
}

/**
 * 面板对外地址（手机 / 反代场景）。
 *
 * 这里只改「人点的跳转链接」：后端 `setup.webuiUrl()` 会把 127.0.0.1
 * 换成这里填的站点根，再现拼 key；`api()` 仍走回环，接口行为不变。
 * 配置里不存 key，避免 /v1/config 把访问密钥交给扩展。
 */
function PublicUrlCard({ st, saveCfg, toast, reload }) {
  const saved = String(st?.webuiPublicUrl || '')
  const [draft, setDraft] = useState(saved)
  const [busy, setBusy] = useState(false)
  const dirty = draft.trim() !== saved
  const save = async () => {
    if (!saveCfg) return toast('配置不可写，没存上')
    const value = draft.trim()
    if (value) {
      let u
      try { u = new URL(value) } catch { return toast('地址格式不对，照 https://panel.example.com 这样填') }
      if (!/^https?:$/.test(u.protocol)) return toast('只支持 http:// 或 https://')
      if (u.username || u.password || u.search || u.hash) {
        return toast('只填站点根，不要带账号密码、?key= 或 #')
      }
    }
    const normalized = value ? value.replace(/\/+$/, '') : ''
    setBusy(true)
    try {
      const r = await saveCfg({ setup: { webuiPublicUrl: normalized } })
      if (r && r.ok === false) return toast(r.message || '没存上')
      /**
       * 后端会去掉尾斜杠；不同步 draft 的话它仍带 `/`，`dirty` 恒 true，
       * 保存按钮永远亮着、再点一次只是重复提示。
       */
      setDraft(normalized)
      toast(value ? '面板链接已改用对外地址' : '已恢复本机地址')
      if (reload) await reload()
    } finally {
      setBusy(false)
    }
  }
  return h(Sec, {
    title: '面板对外地址',
    right: h('span', { className: 'roost-note', style: { margin: 0 } },
      saved ? '已设对外地址' : '默认本机地址'),
  },
    h('div', { className: 'roost-note', style: { marginBottom: 8 } },
      '手机 / 反向代理打开面板时填反代后的站点根（如 https://panel.example.com），'
      + '留空则仍用 http://127.0.0.1:<端口>。只影响面板里的跳转链接，不影响接口调用。'),
    h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
      h('input', {
        className: 'roost-input', value: draft, placeholder: 'https://panel.example.com',
        'aria-label': '面板对外地址',
        onChange: (e) => setDraft(String(e?.target?.value || '')),
      }),
      h('button', {
        type: 'button', className: 'roost-btn', disabled: !dirty || busy, onClick: save,
      }, busy ? '保存中…' : '保存')),
    h('div', { className: 'roost-note', style: { marginTop: 8 } },
      '⚠️ 这里只改链接。要让远端真能打开面板，还必须在 DSH 里配置 trustedHosts（Host/Origin 放行）、'
      + '用 TLS，并在反向代理层加自己的认证（Basic Auth / OAuth）；本插件不替代这几件事。'),
  )
}

export { ProbeIdentityCard, PublicUrlCard, WorkspaceCard }
