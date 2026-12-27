import { h, useCallback, useEffect, useRef, useState } from './runtime.mjs'
import { API, get, post } from './requests.mjs'
import { Dropdown, Sec } from './controls.mjs'
import { ConfirmLink } from './summary-ui.mjs'
import { Switch } from './dialogs.mjs'

/**
 * 表情包目录编辑器。
 *
 * 以前这里只有「复制目录」和一行只读文本：想换目录只能滚到「配置全文」手改
 * JSON，填错一个反斜杠就静默失效——`dir` 改了但读不到图，面板只显示 0 张。
 *
 * 两个必须做对的点：
 * ① **打不开的目录要标红**。路径填错时唯一的反馈如果只是「共 0 张」，用户
 *    没法区分「路径错了」和「目录真是空的」，只能去猜。
 * ② **保存形态按数量还原**：0 个 → `''`（回落默认），1 个 → 字符串，多个 → 数组。
 *    单一目录仍写字符串，是因为没必要因为支持了数组就把所有人的 config.json 都改成数组。
 */
/**
 * 表情包目录。
 *
 * `n` 是分节编号：留在「表达」页时它是 02（排在语音后面）；
 * 2026-11-13 拆成独立页之后它是 01（一页就这一节）。
 */
/**
 * 聊天图片：存在哪儿 + 留档开关。
 *
 * 为什么单独一张卡、为什么放图库页：用户问的是「她收到的图存我电脑哪儿」，
 * 图库页本来就在回答「图片怎么用」。两处目录必须分开写清楚，
 * 否则用户会拿 `images/`（喂模型用的缓存）当「聊天记录里的图」去找。
 */
function ChatMediaCard({ toast, n = '03' }) {
  const [info, setInfo] = useState(null)
  const [busy, setBusy] = useState('')
  /** U14 残余：媒体缓存状态（只计数/容量，已脱敏）与清空中的防重标记 */
  const [mc, setMc] = useState(null)
  const [mcBusy, setMcBusy] = useState(false)
  /** 上限用字符串草稿：每敲一个字符就提交会把「2048→204」的中间态存进去 */
  const [cap, setCap] = useState('2048')

  const load = useCallback(async () => {
    try {
      const r = await get('/chat-media')
      setInfo(r && typeof r === 'object' ? r : { ok: false, message: '读不到' })
      const kb = Number(r?.imageMaxKb)
      if (Number.isFinite(kb) && kb > 0) setCap(String(kb))
    } catch (e) {
      setInfo({ ok: false, message: String(e?.message || e) })
    }
    try {
      const s = await get('/media-cache/status')
      setMc(s && typeof s === 'object' ? s : { ok: false })
    } catch {
      setMc({ ok: false })
    }
  }, [])
  useEffect(() => { load() }, [load])

  /** 清空媒体缓存：按钮先二次确认（ConfirmLink），确认后才 POST；loading 防重 */
  const clearMc = async () => {
    if (mcBusy) return
    setMcBusy(true)
    try {
      const r = await post('/media-cache/clear', { confirm: true })
      if (r?.ok) {
        toast(`已清空媒体缓存（移除 ${Math.max(0, Number(r.removed) || 0)} 项）`)
        await load()
      } else {
        toast(r?.message || '清空媒体缓存失败')
      }
    } catch (e) {
      toast('清空媒体缓存失败：' + (e?.message || e))
    } finally {
      setMcBusy(false)
    }
  }

  const open = async (which) => {
    setBusy(which)
    try {
      const r = await post('/support/open', { which })
      toast(r?.message || (r?.ok ? '已打开' : '打开失败'))
    } catch (e) {
      toast('打开失败：' + (e?.message || e))
    } finally { setBusy('') }
  }

  const save = async (on) => {
    setBusy('save')
    /**
     * 先按用户的意图更新，再发请求。
     *
     * 不这么做的话：点勾选框 → 请求中的 1~2 秒里 `checked` 还是旧值，
     * 用户看到勾选框弹回去，会以为没点上，于是再点一次。
     * 失败时 `load()` 会把真实状态拉回来，等于自动回滚。
     */
    setInfo((v) => ({ ...(v || {}), saveImages: on }))
    try {
      const r = await post('/chat-media', { saveImages: on, imageMaxKb: Number(cap) || 2048 })
      toast(r?.message || (r?.ok ? '已保存' : '没成功'))
    } catch (e) {
      toast('保存失败：' + (e?.message || e))
    } finally {
      await load()
      setBusy('')
    }
  }

  /** 一行「说明 + 路径 + 打开」：路径可能很长，必须能换行，否则把整卡撑歪 */
  const dirRow = (label, dir, which) => h('div', { className: 'roost-row', style: { alignItems: 'flex-start' } },
    h('div', { style: { flex: 1, minWidth: 0 } },
      h('div', { className: 'roost-note' }, label),
      h('code', { style: { wordBreak: 'break-all', fontSize: 12 } }, dir || '（还没读到）'),
    ),
    h('button', {
      type: 'button', className: 'roost-btn', disabled: !!busy || !dir,
      onClick: () => open(which),
    }, busy === which ? '打开中…' : '打开'),
  )

  const on = info?.saveImages === true
  return h(Sec, { n, title: '聊天图片' },
    h('div', { className: 'roost-note' },
      '群里的图存在本机两个地方：框架那份用于「把旧图再发一次」，默认不保存；'
      + '本插件那份是给她看图用的缓存，一直在存。两处都只在你电脑上，不会上传。'),
    h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, margin: '6px 0' } },
      h('input', {
        type: 'checkbox', checked: on, disabled: !!busy,
        onChange: (e) => save(Boolean(e.target.checked)),
      }), '保存聊天图片（之后能重新发出去）'),
    on ? h('div', { className: 'roost-row' },
      h('span', null, '单张上限'),
      h('input', {
        className: 'roost-input', style: { width: 90 }, value: cap, disabled: !!busy,
        onChange: (e) => setCap(String(e.target.value || '').replace(/[^0-9]/g, '')),
        /** 失焦才算一次：按键就提交会在「2048 → 204」的中间态反复写配置 */
        onBlur: () => { if (String(Number(cap) || 0) !== String(info?.imageMaxKb ?? '')) save(true) },
      }),
      h('span', { className: 'roost-note' }, 'KB（64–51200）'),
    ) : null,
    dirRow('框架留档目录（搜索里能按图再发）', info?.mediaDir, 'ledger-media'),
    dirRow('本插件的看图缓存', info?.dshDir, 'chat-images'),
    info?.imageRefs && typeof info.imageRefs === 'object'
      ? h('div', { className: 'roost-note' },
          info.imageRefs.enabled === false
            ? '图片引用索引：已关闭（不记录、不检索；已脱敏）'
            : `图片引用索引：${Math.max(0, Number(info.imageRefs.entries) || 0)} 条（其中 ${Math.max(0, Number(info.imageRefs.canRebuild) || 0)} 条引用字段完整；索引仅本机保留，过期后不保证可找回；已脱敏）`)
      : null,
    h('div', { className: 'roost-row', style: { alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
      h('span', { className: 'roost-note', style: { margin: 0 } },
        !mc ? '媒体缓存：读取中…'
          : mc.enabled === false ? '媒体缓存：已关闭'
            : `媒体缓存：${Math.max(0, Number(mc.entries ?? mc.count) || 0)} 项 / ${(Math.max(0, Number(mc.totalBytes) || 0) / 1024 / 1024).toFixed(1)} MB（上限 ${Math.round(Math.max(0, Number(mc.maxBytes) || 0) / 1024 / 1024)} MB）`),
      h(ConfirmLink, {
        label: mcBusy ? '清空中…' : '清空媒体缓存',
        confirmLabel: '确认清空媒体缓存',
        danger: true,
        disabled: mcBusy || !mc || mc.enabled === false || !mc.ok,
        onConfirm: clearMc,
      }),
    ),
    info?.note ? h('div', { className: 'roost-note' }, info.note) : null,
    h('div', { className: 'roost-note' },
      '关掉只是不再存新图，已经存下的文件不会自动删。'),
  )
}

function StickerDirsCard({ config, stickers, saveCfg, toast, reload, n = '02' }) {
  /** 服务端 → 编辑态。老服务端只回 `dir` 一个字符串，也要能显示 */
  const fromServer = (s) => {
    const list = Array.isArray(s?.dirs) && s.dirs.length ? s.dirs : (s?.dir ? [s.dir] : [])
    return list.map((x) => String(x ?? '')).filter(Boolean)
  }

  const [paths, setPaths] = useState(() => fromServer(stickers))
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [syncOpen, setSyncOpen] = useState(false)

  /**
   * 偷表情的配置（`stickers.steal`）：总开关、范围、每小时上限、顺手起名。
   *
   * `capDraft` 单独存一份字符串：数字框每敲一个字符就 saveCfg 会把
   * 「20」→「2」的中间态也存进去，用户删完重打时等于一路在改配置。
   * 改成失焦才算一次。
   */
  const steal = config?.stickers?.steal || {}
  const [capDraft, setCapDraft] = useState(() => String(steal.maxPerHour ?? 20))
  useEffect(() => { setCapDraft(String(steal.maxPerHour ?? 20)) }, [steal.maxPerHour])

  /**
   * 贴表情（`stickers.post`）。三个数字都先存草稿、失焦才提交：
   * 「每天最多 3 次」里那个 3 改成 30 的过程中会经过「空 → 3 → 30」，
   * 每次按键都 saveCfg 等于在配置里跳一遍。
   *
   * 概率在界面上用百分比（25），存进配置是 0.25——用户不该看到小数。
   */
  /**
   * 名字刻意不叫 `post`：外层有个同名的请求函数（`post(path, body)`），
   * 这里再叫 `post` 会遮蔽它——以后在这个组件里加一个保存动作，
   * 报的错会是「post is not a function」，而且看着完全不像变量遮蔽。
   */
  const postCfg = config?.stickers?.post || {}
  const postDraftOf = (p) => ({
    maxPerDay: String(p.maxPerDay ?? 3),
    chance: String(Math.round((Number(p.chance) || 0) * 100)),
    minGapMinutes: String(p.minGapMinutes ?? 90),
  })
  const [postDraft, setPostDraft] = useState(() => postDraftOf(postCfg))
  useEffect(
    () => { setPostDraft(postDraftOf(config?.stickers?.post || {})) },
    [postCfg.maxPerDay, postCfg.chance, postCfg.minGapMinutes],
  )

  /** 「未分类」里有多少张：同步进来的图都先落这儿，提醒用户自己分类 */
  const uncat = (stickers?.categories || []).find((c) => c.name === '未分类')

  /**
   * 只在**服务端真的变了**（别处改过 / 保存后回填）时覆盖编辑框。
   *
   * 不用「!dirty 就跟上」那套：保存成功那一刻 dirty 刚清掉、而 reload 还没回来，
   * 编辑框会被服务端的旧值闪一下。比 sig 更直接。
   */
  const sig = JSON.stringify(fromServer(stickers))
  const lastSig = useRef(sig)
  useEffect(() => {
    if (sig === lastSig.current) return
    lastSig.current = sig
    setPaths(JSON.parse(sig))
    setDirty(false)
  }, [sig])

  /** 打不开的目录：后端 /stickers 的 `missing`。前端只负责标出来 */
  const missing = (stickers?.missing || []).map((x) => String(x).toLowerCase().replace(/[\\/]+$/, ''))
  const isMissing = (p) => {
    const s = String(p || '').trim().toLowerCase().replace(/[\\/]+$/, '')
    return !!s && missing.includes(s)
  }

  /** 去空串、去重（大小写不敏感，Windows 一个目录两种写法很常见） */
  const clean = () => {
    const out = []
    const seen = new Set()
    for (const p of paths) {
      const s = String(p ?? '').trim()
      if (!s) continue
      const k = s.toLowerCase()
      if (seen.has(k)) continue
      seen.add(k)
      out.push(s)
    }
    return out
  }

  const save = async () => {
    /**
     * 同理：`/stickers` 没读到时 `paths` 是空数组，保存会写入 `dir:''`，
     * 等于把用户真实配的目录**清空恢复默认**。空列表和「读不到」必须分开看。
     */
    if (!stickers) return toast('表情包配置还没读到，稍等一下再保存')
    const list = clean()
    setBusy(true)
    const r = await saveCfg({
      stickers: { dir: list.length === 0 ? '' : (list.length === 1 ? list[0] : list) },
    })
    setBusy(false)
    if (r?.ok === false) return toast(r.message || '没存上')
    setPaths(list)
    setDirty(false)
    toast(list.length === 0 ? '已恢复默认目录' : `已保存 ${list.length} 个目录`)
    // 张数、分类、字数都要重算，不刷的话上面还写着旧数字
    reload?.()
  }

  const copy = () => {
    const list = clean()
    const text = (list.length ? list : (stickers?.dir ? [stickers.dir] : [])).join('\n')
    try { navigator.clipboard?.writeText(text); toast(list.length > 1 ? '目录路径已复制（每行一个）' : '目录路径已复制') }
    catch { toast('复制失败，手动选一下吧') }
  }

  return h('div', null,
    h(Sec, {
    n,
    title: '表情包目录',
    right: h('div', { style: { display: 'flex', gap: 10, alignItems: 'center' } },
      h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 } },
        h(Switch, {
          on: config?.stickers?.enabled !== false,
          label: '启用表情包',
          onToggle: async (on) => {
            const r = await saveCfg({ stickers: { enabled: on } })
            toast(r?.ok === false ? (r.message || '没改成') : (on ? '表情包已开' : '表情包已关'))
            if (r?.ok !== false) reload?.()
          },
        }),
        '启用'),
      h('button', { type: 'button', className: 'roost-link', onClick: copy }, '复制目录'),
    ),
  },
    h('div', { className: 'roost-note' },
      '图片放进这些目录就会出现在清单里；每个目录的一级子目录算一个分类。'),
    paths.length === 0
      ? h('div', { className: 'roost-note' },
          `现在没配路径，用默认目录：${stickers?.dir || '（插件刚起来时会空几秒）'}`)
      : h('div', null,
          ...paths.map((p, i) => h('div', {
            key: i,
            style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' },
          },
            h('input', {
              className: 'roost-input',
              value: p,
              placeholder: '例如 D:\\表情包',
              spellCheck: false,
              style: {
                flex: '1 1 320px',
                fontFamily: 'ui-monospace,Menlo,Consolas,monospace',
                fontSize: 12,
                ...(isMissing(p) ? { borderColor: 'var(--bad, #c0392b)' } : null),
              },
              onChange: (e) => {
                const next = paths.slice()
                next[i] = e.target.value
                setPaths(next)
                setDirty(true)
              },
            }),
            isMissing(p)
              ? h('span', { style: { color: 'var(--bad, #c0392b)', fontSize: 12, whiteSpace: 'nowrap' } }, '打不开')
              : null,
            h('button', {
              type: 'button', className: 'roost-link',
              onClick: () => {
                setPaths(paths.filter((_, j) => j !== i))
                setDirty(true)
              },
            }, '移除'),
          ))),
    h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap', alignItems: 'center' } },
      h('button', {
        type: 'button', className: 'roost-btn',
        onClick: () => { setPaths([...paths, '']); setDirty(true) },
      }, '+ 添加目录'),
      h('button', {
        type: 'button', className: 'roost-primary',
        disabled: !dirty || busy,
        title: dirty ? '' : '没改动',
        onClick: save,
      }, '保存路径'),
      dirty ? h('span', { className: 'roost-note', style: { margin: 0 } }, '还没保存') : null,
      h('button', {
        type: 'button', className: 'roost-btn',
        onClick: () => setSyncOpen(true),
      }, '同步缓存图'),
    ),
    /**
     * 偷表情：聊天里别人发的图自动收进「未分类」。
     *
     * 放在这一页而不是图库页：它和「目录」是同一件事——都在决定
     * **库里的图从哪来**。图库页管「已有的图怎么整理」，这页管「怎么进来」。
     *
     * 原料就是「同步缓存图」看到的那个 `images/` 目录：图本来就会为
     * 「让模型看一眼」下到那里，这里只是多一步「顺手复制进库」。
     */
    h('div', {
      className: 'roost-note',
      style: {
        marginTop: 10, paddingTop: 10,
        borderTop: '1px solid rgba(128,128,128,.18)',
        display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap',
      },
    },
      h(Switch, {
        on: steal.enabled !== false,
        label: '偷表情',
        onToggle: async (on) => {
          const r = await saveCfg({ stickers: { steal: { enabled: on } } })
          toast(r?.ok === false ? (r.message || '没改成') : (on ? '开始偷表情了' : '已停止偷表情'))
        },
      }),
      h('strong', null, '偷表情'),
      h(Dropdown, {
        className: 'roost-input',
        style: { width: 'auto', fontSize: 12 },
        value: steal.scope || 'all',
        onChange: async (e) => {
          const v = e.target.value
          const r = await saveCfg({ stickers: { steal: { scope: v } } })
          toast(r?.ok === false
            ? (r.message || '没改成')
            : (v === 'all' ? '群和私聊都收' : v === 'private' ? '只在私聊收' : '只在群里收'))
        },
      },
        h('option', { value: 'all' }, '群和私聊'),
        h('option', { value: 'private' }, '只私聊'),
        h('option', { value: 'group' }, '只在群'),
      ),
      h('span', { style: { fontSize: 12 } }, '每小时最多'),
      h('input', {
        className: 'roost-input', type: 'number', min: 1, max: 200,
        value: capDraft,
        style: { width: 64, fontSize: 12 },
        onChange: (e) => setCapDraft(e.target.value),
        onBlur: async () => {
          const n = Math.max(1, Math.min(200, Number(capDraft) || 20))
          setCapDraft(String(n))
          if (n === Number(steal.maxPerHour ?? 20)) return
          const r = await saveCfg({ stickers: { steal: { maxPerHour: n } } })
          toast(r?.ok === false ? (r.message || '没存上') : `每小时最多收 ${n} 张`)
        },
      }),
      h('span', { style: { fontSize: 12 } }, '张'),
      h('label', {
        style: { display: 'flex', gap: 4, alignItems: 'center', fontSize: 12, cursor: 'pointer' },
        title: '收进来就让她起名。每张一次模型调用，和上面的每小时上限是同一个数。',
      },
        h('input', {
          type: 'checkbox',
          checked: steal.autoOrganize === true,
          onChange: async (e) => {
            const on = e.target.checked
            const r = await saveCfg({ stickers: { steal: { autoOrganize: on } } })
            toast(r?.ok === false
              ? (r.message || '没存上')
              : (on ? '收进来就起名（每张一次模型调用）' : '收进来先堆着，你自己点整理'))
          },
        }),
        '顺手让 AI 起名'),
    ),
    h('div', { className: 'roost-note', style: { marginTop: 4 } },
      '只收当前这条消息里对方主动发的图，按尺寸挑（边长 1024 以内、长宽比 1.8 以内，5KB~1MB），'
      + '能切掉截图和壁纸。收进来的图落在「未分类」，文件名以「偷_」开头，侧车记着是哪个会话。'),
    h('div', { className: 'roost-note', style: { marginTop: 2 } },
      '前提：她得先「看图」才会把图下到本地——「接入」页的图片上限设成 0，偷表情就一张也收不到。'),
    /**
     * 贴表情：她主动发一张图。
     *
     * 这是唯一「没人问她、她自己往外发图」的行为，所以默认关、只发私聊。
     * 三个数字都用草稿 + 失焦提交，理由见上面 `postDraft` 的注释。
     */
    h('div', {
      className: 'roost-note',
      style: {
        marginTop: 10, paddingTop: 10,
        borderTop: '1px solid rgba(128,128,128,.18)',
        display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap',
      },
    },
      h(Switch, {
        on: postCfg.enabled === true,
        label: '贴表情',
        onToggle: async (on) => {
          const r = await saveCfg({ stickers: { post: { enabled: on } } })
          toast(r?.ok === false ? (r.message || '没改成') : (on ? '她会主动贴图了（只发私聊）' : '已停止贴表情'))
        },
      }),
      h('strong', null, '贴表情'),
      h('span', { style: { fontSize: 12 } }, '每天'),
      h('input', {
        className: 'roost-input', type: 'number', min: 1, max: 20,
        value: postDraft.maxPerDay,
        style: { width: 56, fontSize: 12 },
        onChange: (e) => setPostDraft({ ...postDraft, maxPerDay: e.target.value }),
        onBlur: async () => {
          const n = Math.max(1, Math.min(20, Number(postDraft.maxPerDay) || 3))
          setPostDraft((d) => ({ ...d, maxPerDay: String(n) }))
          if (n === Number(postCfg.maxPerDay ?? 3)) return
          const r = await saveCfg({ stickers: { post: { maxPerDay: n } } })
          toast(r?.ok === false ? (r.message || '没存上') : `每天最多贴 ${n} 次`)
        },
      }),
      h('span', { style: { fontSize: 12 } }, '次 · 命中'),
      h('input', {
        className: 'roost-input', type: 'number', min: 1, max: 100,
        value: postDraft.chance,
        style: { width: 56, fontSize: 12 },
        onChange: (e) => setPostDraft({ ...postDraft, chance: e.target.value }),
        onBlur: async () => {
          const n = Math.max(1, Math.min(100, Number(postDraft.chance) || 25))
          setPostDraft((d) => ({ ...d, chance: String(n) }))
          if (n === Math.round((Number(postCfg.chance) || 0) * 100)) return
          const r = await saveCfg({ stickers: { post: { chance: n / 100 } } })
          toast(r?.ok === false ? (r.message || '没存上') : `每次命中 ${n}%`)
        },
      }),
      h('span', { style: { fontSize: 12 } }, '% · 至少隔'),
      h('input', {
        className: 'roost-input', type: 'number', min: 5, max: 1440,
        value: postDraft.minGapMinutes,
        style: { width: 64, fontSize: 12 },
        onChange: (e) => setPostDraft({ ...postDraft, minGapMinutes: e.target.value }),
        onBlur: async () => {
          const n = Math.max(5, Math.min(1440, Number(postDraft.minGapMinutes) || 90))
          setPostDraft((d) => ({ ...d, minGapMinutes: String(n) }))
          if (n === Number(postCfg.minGapMinutes ?? 90)) return
          const r = await saveCfg({ stickers: { post: { minGapMinutes: n } } })
          toast(r?.ok === false ? (r.message || '没存上') : `两次至少隔 ${n} 分钟`)
        },
      }),
      h('span', { style: { fontSize: 12 } }, '分钟'),
    ),
    h('div', { className: 'roost-note', style: { marginTop: 4 } },
      postCfg.enabled === true && !config?.speakUp?.chatId
        ? '还差一步：这个开关只往「主人私聊」发，去「主动搭话」里填上 chatId，否则一张也发不出去。'
        : '只发私聊（和主动搭话同一个会话），群里不会主动贴；9~23 点之外不贴（要改时段去 config.json 的 stickers.post.awakeFrom），心情差时概率打折。贴的都是「已经有名字或描述」的图。'),
    /**
     * 「未分类」里的图是同步进来的，没有语义标签——模型只认分类名。
     * 所以这行不是装饰，是提醒：不分类的话它们基本用不上。
     */
    uncat && uncat.count
      ? h('div', { className: 'roost-note', style: { marginTop: 6 } },
          `「未分类」里有 ${uncat.count} 张——拖进「开心」「无语」这类目录才算真的分类，模型只认目录名。`)
      : null,
    stickers
      ? h('div', { className: 'roost-note', style: { marginTop: 6 } },
          `共 ${stickers.items?.length || 0} 张 · 约 ${stickers.chars || 0} 字（注入系统提示词，order 901）`)
      : h('div', { className: 'roost-note', style: { marginTop: 6 } },
          '读不到表情包目录——插件刚起来时会空几秒'),
    ),
    syncOpen
      ? h(SyncModal, {
          categories: stickers?.categories || [],
          onClose: () => setSyncOpen(false), toast, onDone: reload,
        })
      : null,
  )
}

/**
 * 同步缓存图弹窗。
 *
 * 两步走：先预览、再确认。因为筛选**只能看尺寸**（没有内容识别，原因见
 * `sticker-sync.js` 头注释），规则必然有误伤和漏网，让人先看一眼
 * 比事后去表情包目录里翻着删省事。
 *
 * 缩略图走 `fetch + blob` 而不是 `<img src>`：面板 API 有一道
 * `connection.admit()` 栅栏，`<img>` 裸请求不一定带得上宿主认证，
 * 表现是满屏破图。用 fetch 走的是和别的接口同一条路，稳。
 */
function SyncModal({ categories = [], onClose, toast, onDone }) {
  const [st, setSt] = useState(null)
  const [picked, setPicked] = useState(() => new Set())
  const [busy, setBusy] = useState(false)
  const [thumbs, setThumbs] = useState({})
  /** 每张图的去向：`{ [缓存文件名]: { folder, tags } }`。留空就是「进未分类、不打标签」 */
  const [meta, setMeta] = useState({})
  /** 批量填充用，不参与提交 */
  const [bulk, setBulk] = useState({ folder: '', tags: '' })

  useEffect(() => {
    let dead = false
    ;(async () => {
      const r = await get('/stickers/sync/preview')
      if (dead) return
      setSt(r)
      if (r?.ok !== false) {
        /** 默认全选通过筛选的那批，用户只需要取消不想要的 */
        setPicked(new Set((r.items || []).filter((x) => x.ok).map((x) => x.name)))
      }
    })()
    return () => { dead = true }
  }, [])

  const items = st?.items || []
  const key = items.map((x) => x.name).join('|')

  /** 拉缩略图。一张失败就少一个预览，不影响勾选 */
  useEffect(() => {
    if (!items.length) return undefined
    let dead = false
    const made = []
    ;(async () => {
      const next = {}
      for (const it of items) {
        if (dead) break
        try {
          const res = await fetch(API + '/stickers/thumb?name=' + encodeURIComponent(it.name))
          if (!res.ok) continue
          const blob = await res.blob()
          const url = URL.createObjectURL(blob)
          made.push(url)
          next[it.name] = url
        } catch {}
      }
      if (dead) return
      setThumbs(next)
    })()
    return () => {
      dead = true
      for (const u of made) { try { URL.revokeObjectURL(u) } catch {} }
    }
  }, [key])

  const total = picked.size
  const toggle = (n) => {
    const next = new Set(picked)
    if (next.has(n)) next.delete(n)
    else next.add(n)
    setPicked(next)
  }
  const allOn = items.length > 0 && items.every((x) => picked.has(x.name))
  const toggleAll = () => setPicked(allOn ? new Set() : new Set(items.map((x) => x.name)))

  const run = async () => {
    if (!total) return toast('一张都没选')
    setBusy(true)
    const picks = [...picked].map((n) => ({
      name: n,
      folder: String(meta[n]?.folder ?? '').trim(),
      tags: String(meta[n]?.tags ?? '').trim(),
    }))
    const r = await post('/stickers/sync/apply', { picks })
    setBusy(false)
    if (r?.ok === false) return toast(r.message || '同步失败')
    const n = r.copied || 0
    const bad = (r.failed || []).length
    const parts = Object.entries(r.folders || {}).map(([k, v]) => `${k} ${v} 张`)
    toast(bad
      ? `同步了 ${n} 张，${bad} 张失败`
      : `同步了 ${n} 张${parts.length ? '：' + parts.join('、') : ''}`)
    onDone?.()
    onClose?.()
  }

  /** 改单张的去向 */
  const setOne = (name, key, val) => setMeta((m) => ({ ...m, [name]: { ...(m[name] || {}), [key]: val } }))
  /** 把批量框里的文件夹/标签刷给所有勾选的行 */
  const applyBulk = () => {
    if (!picked.size) return toast('先勾几张')
    setMeta((m) => {
      const next = { ...m }
      for (const n of picked) next[n] = { ...(next[n] || {}), folder: bulk.folder, tags: bulk.tags }
      return next
    })
    toast(`已给 ${picked.size} 张套上同一组设置`)
  }

  /**
   * 重置同步记录：删掉表情包目录里的图之后，想让它们再来一次。
   * 不重置的话账本还记着「已同步过」，它们永远不会再出现。
   */
  const resetLedger = async () => {
    const r = await post('/stickers/sync/reset', {})
    if (r?.ok === false) return toast(r.message || '没重置成')
    setPicked(new Set())
    const p = await get('/stickers/sync/preview')
    setSt(p)
    toast('同步记录已清空')
  }

  return h('div', { className: 'cap-modal', onClick: onClose },
    h('div', { className: 'cap-modal-b', onClick: (e) => e.stopPropagation() },
      h('div', { className: 'cap-modal-h' },
        h('span', { className: 't' }, `同步缓存图（可同步 ${st?.willSync ?? '…'} 张）`),
        h('button', { type: 'button', className: 'roost-btn', onClick: onClose }, '关闭'),
      ),
      h('div', { className: 'cap-modal-s' },
        h('div', { className: 'roost-note', style: { margin: 0 } },
          st?.dir
            ? `复制到 ${st.dir} 这一层。判断只看尺寸（边长 / 长宽比 / 体积），不看内容——不对的勾掉就行。`
            : '正在读缓存目录…'),
        h('div', { className: 'roost-note', style: { margin: 0 } },
          '下面可以给每张填文件夹和标签：填了标签就用它当文件名，填了文件夹就进那个分类，**都留空就进「未分类」**。'),
        st?.ok === false
          ? h('div', { className: 'roost-note', style: { color: 'var(--warn, #b8860b)', marginBottom: 0 } }, st.message || '没有可同步的图')
          : null,
      ),
      h('div', { className: 'cap-modal-s', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
        h('span', { className: 'roost-note', style: { margin: 0 } }, '批量：'),
        h('input', {
          className: 'roost-input', list: 'sticker-folders',
          placeholder: '文件夹（留空=未分类）',
          value: bulk.folder,
          style: { width: 168, fontSize: 11 },
          onChange: (e) => setBulk({ ...bulk, folder: e.target.value }),
        }),
        h('input', {
          className: 'roost-input',
          placeholder: '标签，逗号分隔',
          value: bulk.tags,
          style: { width: 150, fontSize: 11 },
          onChange: (e) => setBulk({ ...bulk, tags: e.target.value }),
        }),
        h('button', { type: 'button', className: 'roost-link', onClick: applyBulk }, '应用到选中的'),
      ),
      /** 现有分类当输入提示：不用记名字，点一下就填上 */
      h('datalist', { id: 'sticker-folders' },
        categories.filter((c) => c.name !== '未分类')
          .map((c) => h('option', { key: c.name, value: c.name }))),
      h('div', { className: 'cap-modal-c' },
        items.length
          ? items.map((it) => h('div', {
              key: it.name,
              style: {
                display: 'flex', gap: 8, alignItems: 'center', padding: '4px 2px', flexWrap: 'wrap',
                opacity: it.reason.includes('已同步') ? 0.45 : 1,
              },
            },
              h('input', {
                type: 'checkbox',
                checked: picked.has(it.name),
                disabled: it.reason.includes('已同步'),
                onChange: () => toggle(it.name),
              }),
              thumbs[it.name]
                ? h('img', {
                    src: thumbs[it.name],
                    alt: '',
                    style: { width: 40, height: 40, objectFit: 'contain', borderRadius: 4, background: 'rgba(0,0,0,.06)', flex: '0 0 auto' },
                  })
                : h('span', { style: { width: 40, height: 40, flex: '0 0 auto' } }),
              /**
               * 文件名可点 = 勾选。整行不再是 `<label>`：里面有两个输入框，
               * 用 label 包着会让「点输入框」也触发勾选，打字时状态乱跳。
               */
              h('span', {
                style: { fontSize: 12, minWidth: 110, cursor: 'pointer', overflow: 'hidden', textOverflow: 'ellipsis' },
                onClick: () => { if (!it.reason.includes('已同步')) toggle(it.name) },
                title: it.name,
              },
                it.name.slice(0, 8) + '…',
                h('span', { style: { opacity: 0.6, marginLeft: 6 } },
                  it.w ? `${it.w}×${it.h}` : '',
                  ` ${Math.max(1, Math.round(it.size / 1024))}KB`)),
              h('input', {
                className: 'roost-input',
                list: 'sticker-folders',
                placeholder: '未分类',
                value: meta[it.name]?.folder ?? '',
                style: { width: 96, fontSize: 11 },
                onChange: (e) => setOne(it.name, 'folder', e.target.value),
              }),
              h('input', {
                className: 'roost-input',
                placeholder: '标签',
                value: meta[it.name]?.tags ?? '',
                style: { width: 116, fontSize: 11 },
                onChange: (e) => setOne(it.name, 'tags', e.target.value),
              }),
              it.reason
                ? h('span', {
                    style: {
                      marginLeft: 'auto', fontSize: 11, whiteSpace: 'nowrap',
                      color: it.ok ? 'var(--ok, #2e7d32)' : 'var(--bad, #c0392b)',
                    },
                  }, it.ok ? '可同步' : it.reason)
                : null,
            ))
          : h('div', { className: 'roost-note' }, st ? '没有图片缓存。群里有人发图之后再看。' : '读取中…'),
      ),
      h('div', { className: 'cap-modal-s', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
        h('button', { type: 'button', className: 'roost-btn', onClick: toggleAll }, allOn ? '全不选' : '全选'),
        h('button', {
          type: 'button', className: 'roost-primary', disabled: busy || !total,
          onClick: run,
        }, busy ? '同步中…' : `同步选中的 ${total} 张`),
        h('span', { className: 'roost-note', style: { margin: 0 } },
          `共 ${st?.total ?? 0} 张缓存，跳过 ${st?.skipped ?? 0} 张`),
        h(ConfirmLink, { label: '重置同步记录', confirmLabel: '确认重置', onConfirm: resetLedger }),
      ),
    ),
  )
}

export { ChatMediaCard, StickerDirsCard }
