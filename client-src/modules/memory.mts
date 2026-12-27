import { h, useEffect, useRef, useState } from './runtime.mjs'
import { get, post } from './requests.mjs'
import { ConfirmLink } from './summary-ui.mjs'
import { ago, dayOf } from './format.mjs'
import { Dropdown, Sec } from './controls.mjs'
import { FeatureGroup } from './features.mjs'
import { PageModal } from './dialogs.mjs'
import { StarMap } from './star-map.mjs'
import { downloadBackupZip } from './backup-download.mjs'

/* ---------------- 记忆（三层） ---------------- */

function MemoryTab({ mem, toast, reload, quick, busy, onPickChat, setTab, config, saveCfg,
  feat, retention, reloadCaps, subHint }) {
  /**
   * 页内页签（2026-11-27）：16 张卡平铺一页要滚三屏，谁也记不住上面写了什么。
   * 按「你此刻想干什么」分四段，一段最多 5 张：
   *   开关与概览 —— 记不记、这几天的量、按时间翻
   *   认知与回忆 —— 她怎么想、印象沉没成什么、遗忘与翻旧账
   *   事实与关系 —— 主流程 01–03
   *   召回与数据 —— 主流程 04–07（旧版导入 / 召回预览 / 召回记录 / 清空）
   * 编号仍按 01–07 接着排（页签只是视觉分段，不是新的编号体系）。
   */
  const VIEWS = [
    ['now', '开关与概览'],
    ['mind', '认知与回忆'],
    ['facts', '事实与关系'],
    ['data', '召回与数据'],
  ]
  const [view, setView] = useState('now')
  /** 三级跳转：从权限页的指路牌 / 设置总览点过来可以直达某一段 */
  useEffect(() => {
    if (subHint && VIEWS.some(([id]) => id === subHint)) setView(subHint)
  }, [subHint])
  /** 3.4 召回预览：输入一句话，走真实召回（dry），看命中与原因 */
  const [pvText, setPvText] = useState('')
  const [pvResult, setPvResult] = useState(null)
  const [pvBusy, setPvBusy] = useState(false)
  const runPreview = async () => {
    const t = pvText.trim()
    if (!t) return toast('先输入一句话')
    setPvBusy(true)
    try {
      const r = await post('/memory/recall-preview', { text: t, chatId: mem?.chatId || '' })
      setPvResult(r?.ok === false ? { err: r.message || '预览失败' } : r)
    } catch (e) {
      setPvResult({ err: e.message })
    } finally {
      setPvBusy(false)
    }
  }
  /** 3.3 召回参数草稿：null = 跟随配置；保存走整段提交，恢复默认就是写回默认值 */
  const [rcDraft, setRcDraft] = useState(null)
  const RECALL_DEFAULTS = { perPath: 40, entityLimit: 40, linkLimit: 5, residentMax: 600, deepMax: 1200, dynMax: 480 }
  const rcCfg = config?.recall || {}
  const rcVal = (k) => (rcDraft !== null && rcDraft[k] !== undefined ? rcDraft[k] : String(rcCfg[k] ?? ''))
  const putRecall = async (patch) => {
    if (!saveCfg) return
    const r = await saveCfg({ recall: patch })
    toast(r?.ok === false ? (r.message || '没存上') : '已保存，下一轮召回生效')
    setRcDraft(null)
  }
  const rcRow = (k, label, hint) => h('label', { key: k, style: { display: 'flex', gap: 6, alignItems: 'center' } },
    h('span', { className: 'roost-note', style: { margin: 0 } }, label),
    h('input', {
      type: 'number', min: 1, className: 'roost-input', style: { width: 84 },
      title: hint, value: rcVal(k),
      onChange: (e) => setRcDraft({ ...rcDraft, [k]: e.target.value }),
    }))
  /** 召回记录：后端每轮都在写，这里给个入口看「她刚才想起了什么」 */
  const [recallRows, setRecallRows] = useState(null)
  const [recallErr, setRecallErr] = useState('')
  const loadRecall = async () => {
    const r = await quick('recall.log', { limit: 50 })
    /** 读失败要明说，别统一显示「还没有记录」把报错伪装成空数据 */
    setRecallErr(r?.ok === false ? (r.message || '召回记录读取失败') : '')
    setRecallRows(r?.rows || [])
  }
  /**
   * 切会话要重拉：`loadRecall` 读的是 `mem.chatId` 的召回记录。
   * 只挂载时拉一次的话，标题写着 B 群、下面列的还是 A 群的召回。
   */
  useEffect(() => { loadRecall() }, [mem?.chatId])
  /**
   * A2 记忆统计快照：纯读，按需拉（点「看统计」才查，不默认打接口）。
   * 数字全来自 stats.snapshot 的聚合，不在前端另算一套口径。
   */
  const [statsSnap, setStatsSnap] = useState(null)
  const [statsErr, setStatsErr] = useState('')
  const [statsBusy, setStatsBusy] = useState(false)
  const loadStats = async () => {
    setStatsBusy(true)
    try {
      const r = await quick('stats.snapshot', { period: 7 })
      setStatsErr(r?.ok === false ? (r.message || '统计读取失败') : '')
      setStatsSnap(r?.ok === false ? null : r)
    } catch (e) {
      setStatsErr(e.message)
      setStatsSnap(null)
    } finally {
      setStatsBusy(false)
    }
  }
  /**
   * G10 来源统计：纯读，点「看来源」才查。按记忆来源（扩展/面板/工具）分组，
   * 注意不是社交平台——面板文案要说清，别让人误以为是 B站/抖音统计。
   */
  const [srcStats, setSrcStats] = useState(null)
  const [srcBusy, setSrcBusy] = useState(false)
  const loadSrcStats = async () => {
    setSrcBusy(true)
    try {
      const r = await quick('stats.sources')
      setSrcStats(r?.ok === false ? null : r)
      if (r?.ok === false) toast(r.message || '来源统计读不出来')
    } catch (e) { toast(e.message); setSrcStats(null) }
    finally { setSrcBusy(false) }
  }

  /**
   * G4 时间轴：digest（每日摘要）+ 印象按时间倒序，带筛选/facets/分页。
   * 纯读，点「看时间轴」才拉；facets 选项基于完整轴，不受当前筛选影响。
   */
  const [tlData, setTlData] = useState(null)
  const [tlKind, setTlKind] = useState('')
  const [tlChat, setTlChat] = useState('')
  const [tlQuery, setTlQuery] = useState('')
  const [tlOffset, setTlOffset] = useState(0)
  const [tlBusy, setTlBusy] = useState(false)
  const TL_PAGE = 10
  const loadTimeline = async (offset = 0) => {
    setTlBusy(true)
    try {
      const r = await quick('memory.timeline', {
        kind: tlKind, chatId: tlChat, q: tlQuery, limit: TL_PAGE, offset,
      })
      if (r?.ok === false) { toast(r.message || '时间轴读不出来'); return }
      setTlData(r)
      setTlOffset(offset)
    } catch (e) { toast(e.message) }
    finally { setTlBusy(false) }
  }

  /**
   * B2 心智模型快照：读现有投影 / 读落盘快照 / 刷新 / 清空。
   * 都按需拉；刷新默认纯投影不调模型，模型改写是双重开关（默认关）。
   */
  const [mindPrev, setMindPrev] = useState(null)
  const [mindSnap, setMindSnap] = useState(null)
  const [mindBusy, setMindBusy] = useState(false)
  const [mindErr, setMindErr] = useState('')
  const loadMindPreview = async () => {
    setMindBusy(true)
    try {
      const r = await quick('mind.model')
      setMindErr(r?.ok === false ? (r.message || '预览失败') : '')
      setMindPrev(r?.ok === false ? null : r)
    } catch (e) { setMindErr(e.message); setMindPrev(null) }
    finally { setMindBusy(false) }
  }
  const loadMindSnapshot = async () => {
    const r = await quick('mind.snapshot', { id: 'default' })
    setMindSnap(r?.ok === false ? null : (r?.snapshot || null))
  }
  const doMindRefresh = async (opts: any = {}) => {
    setMindBusy(true)
    try {
      const r = await quick('mind.refresh', { id: 'default', mode: opts.mode || 'full', dry: Boolean(opts.dry) })
      toast(r?.ok === false ? (r.message || '刷新失败') : (opts.dry ? '预览好了（没写盘）' : '快照已更新'))
      if (r?.ok && !opts.dry) await loadMindSnapshot()
      return r
    } catch (e) { toast(e.message); return null }
    finally { setMindBusy(false) }
  }
  const doMindClear = async () => {
    const r = await quick('mind.clear', { id: 'default' })
    toast(r?.ok === false ? (r.message || '没清掉') : '心智模型快照清了')
    if (r?.ok) setMindSnap(null)
  }

  /**
   * §1.10 Gist 两档：旧摘要 → 一句第一人称印象 → 结晶永久记忆。
   * 独立文件、默认不注入、面板手动触发；预览/生成/结晶都走显式按钮。
   */
  const [gistImps, setGistImps] = useState([])
  const [gistCands, setGistCands] = useState([])
  const [gistPreview, setGistPreview] = useState(null)
  const [gistBusy, setGistBusy] = useState(false)
  const loadGist = async () => {
    setGistBusy(true)
    try {
      const r = await quick('gist.impression.list', {})
      if (r?.ok === false) { toast(r.message || '读印象失败'); return }
      setGistImps(r?.impressions || [])
      setGistCands(r?.candidates || [])
    } catch (e) { toast(e.message) }
    finally { setGistBusy(false) }
  }
  const doGist = async (op, arg, msg) => {
    setGistBusy(true)
    try {
      const r = await quick(op, arg || {})
      if (r?.ok === false) { toast(r.message || '没成功'); return r }
      if (op === 'gist.impression.generate' && arg?.dry) {
        setGistPreview(r)
        toast(typeof msg === 'function' ? msg(r) : msg)
      } else if (op === 'gist.impression.generate') {
        const ok = (r?.results || []).filter((x) => x.ok).length
        toast(`生成完成：${ok} 组印象${(r.results || []).length > ok ? '，部分失败' : ''}`)
      } else {
        toast(typeof msg === 'function' ? msg(r) : msg)
      }
      if (!arg?.dry) await loadGist()
      return r
    } catch (e) { toast(e.message); return null }
    finally { setGistBusy(false) }
  }

  /**
   * A3 标签：筛选框 + 行内编辑。
   * 筛选在前端做（factsDetail 已带 tags），不新开 quick op——
   * 后端 listFull/listRanked 的 opts.tags 供内部召回用，两条路互不干扰。
   */
  const [tagFilter, setTagFilter] = useState('')
  const [tagEdit, setTagEdit] = useState(null) // { scope, text, value }
  const splitTags = (v) => String(v ?? '').split(/[,，]/).map((x) => x.trim()).filter(Boolean)
  const tagsOf = (scope, text) => {
    const d = (mem?.factsDetail?.[scope] || []).find((x) => x.text === text)
    return Array.isArray(d?.tags) ? d.tags : []
  }
  const tagHit = (scope, text) => {
    const wanted = splitTags(tagFilter).map((x) => x.toLowerCase())
    if (!wanted.length) return true
    const have = tagsOf(scope, text).map((x) => String(x).toLowerCase())
    return wanted.every((w) => have.includes(w))
  }
  const saveTags = async (scope, text, value) => {
    const r = await post('/memory/fact', {
      action: 'tags', scope, chatId: mem?.chatId || '', key: text, tags: splitTags(value),
    })
    toast(r?.ok === false ? (r.message || '没存上') : '标签已更新')
    if (r?.ok) { setTagEdit(null); if (reload) reload() }
  }
  /**
   * B1 历史/证据：点「史」才拉（只读 quick op），不默认打接口。
   * 后端明确标了 earlier 是推断不是因果链，面板文案照写，别冒充"演变链"。
   */
  const [historyKey, setHistoryKey] = useState('') // `${scope}\u0000${text}`
  const [historyData, setHistoryData] = useState(null)
  const [historyBusy, setHistoryBusy] = useState(false)
  /**
   * 切会话必须收起历史：否则标题写着 B 群、下面还挂着 A 群展开的证据引文。
   * 同一条先例见上面 loadRecall 的 useEffect（阶段 1 踩过一次）。
   */
  useEffect(() => {
    setHistoryKey('')
    setHistoryData(null)
  }, [mem?.chatId])
  const loadHistory = async (scope, text) => {
    setHistoryBusy(true)
    try {
      const r = await quick('memory.history', { scope, text, chatId: mem?.chatId || '' })
      setHistoryData(r?.ok === false ? { err: r.message || '读不出来' } : (r?.detail || null))
    } catch (e) {
      setHistoryData({ err: e.message })
    } finally { setHistoryBusy(false) }
  }
  const historyPanel = (scope, text) => {
    const d = historyData
    if (!d) return null
    if (d.err) return h('div', { className: 'roost-note', style: { color: 'var(--bad)' } }, d.err)
    if (!d.found) return h('div', { className: 'roost-empty' }, '这条已经不在库里了')
    const evRow = (e, k) => h('div', { key: k, style: { fontSize: 11, marginBottom: 2 } },
      e.hasQuote ? `引文：${e.quote}` : `摘要：${e.quote}`,
      e.journalId ? ` · 来源 ${e.journalId}` : '',
      e.at ? ` · ${new Date(e.at).toLocaleDateString('zh-CN')}` : '')
    return h('div', { style: { marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--line)' } },
      h('div', { className: 'roost-muted', style: { fontSize: 11, marginBottom: 4 } },
        `证据 ${d.evidence.length} 条 · 佐证 ${d.proofs} 条 · 置信度 ${Number(d.confidence).toFixed(2)}`),
      d.evidence.length
        ? h('div', {}, d.evidence.map(evRow))
        : h('div', { className: 'roost-muted', style: { fontSize: 11 } }, '这条没有可核验的证据引文'),
      d.earlier.length
        ? h('div', { style: { marginTop: 8 } },
            h('div', { className: 'roost-muted', style: { fontSize: 11, marginBottom: 2 } },
              `此前说法 ${d.earlier.length} 条（推断，非因果链）`),
            d.earlier.map((x, k) => h('div', { key: k, style: { fontSize: 11, marginBottom: 4 } },
              x.text,
              h('span', { className: 'roost-muted' },
                ` · 于 ${new Date(x.until).toLocaleDateString('zh-CN')} 被取代`
                + (x.adjacent ? ' · 时间相邻' : '')
                + ` · 相似度 ${x.similarity}`),
            )),
          )
        : null,
      h('div', { className: 'roost-muted', style: { fontSize: 10, marginTop: 6 } }, d.note),
    )
  }
  /** 事实行：标签行内编辑 + 历史展开 + 原「删」入口。两层列表共用，免得两处改漏一处。 */
  const factRow = (scope, f, i) => {
    const editing = tagEdit && tagEdit.scope === scope && tagEdit.text === f
    const hk = `${scope}\u0000${f}`
    const open = historyKey === hk
    return h('div', { key: i, className: 'roost-item', style: { flexWrap: 'wrap' } },
      h('span', { className: 't', style: { flex: 1, minWidth: 0 } }, f),
      !editing
        ? h('span', { className: 'roost-muted', style: { fontSize: 11, flexShrink: 0 } }, factMeta(scope, f))
        : null,
      editing
        ? [
            h('input', {
              key: 'in', className: 'roost-input', value: tagEdit.value,
              placeholder: '标签，逗号分隔；留空=清空',
              style: { flex: 1, minWidth: 120 },
              onChange: (e) => setTagEdit({ ...tagEdit, value: e.target.value }),
            }),
            h('button', { key: 'save', type: 'button', className: 'roost-btn', onClick: () => saveTags(scope, f, tagEdit.value) }, '存'),
            h('button', { key: 'cancel', type: 'button', className: 'roost-btn', onClick: () => setTagEdit(null) }, '消'),
          ]
        : [
            h('button', {
              key: 'his', type: 'button', className: 'roost-btn',
              title: '看这条事实的证据引文与此前说法（只读）',
              onClick: async () => {
                if (open) { setHistoryKey(''); setHistoryData(null); return }
                setHistoryKey(hk); setHistoryData(null); await loadHistory(scope, f)
              },
            }, historyBusy && open ? '…' : (open ? '收' : '史')),
            h('button', {
              key: 'tag', type: 'button', className: 'roost-btn',
              title: '给这条事实打标签，之后可按标签筛',
              onClick: () => setTagEdit({ scope, text: f, value: tagsOf(scope, f).join(', ') }),
            }, '标'),
            h(ConfirmLink, {
              key: 'del', label: '删', confirmLabel: '确认删除',
              onConfirm: async () => {
                const r = await quick('memory.remove', f)
                toast(r.message || '删了')
                reload()
              },
            }),
          ],
      open ? h('div', { style: { flexBasis: '100%' } }, historyPanel(scope, f)) : null,
    )
  }

  /** 3.4 向量/重排状态：开关开了到底生效没，点一下看，别靠猜 */
  const [vecStatus, setVecStatus] = useState(null)
  const loadVecStatus = async () => {
    const r = await quick('memory.vector.status')
    setVecStatus(r?.ok === false ? { err: r.message || '状态读取失败' } : r)
  }
  /** G2：test 真发请求看 dims/ms，rebuild 只重算向量不改正文；都是显式点才跑 */
  const [vecOp, setVecOp] = useState(null)
  const doVecOp = async (op) => {
    setVecOp({ busy: true, op })
    try {
      const r = await quick(op)
      setVecOp({ op, result: r })
      toast(r?.ok === false ? (r.message || '没成功') : (op === 'memory.vector.test'
        ? `连通：${r.dims} 维 / ${r.ms}ms`
        : `重建完成：补算 ${r.done || 0} 条`))
      if (op === 'memory.vector.rebuild' && r?.ok) loadVecStatus()
    } catch (e) { toast(e.message); setVecOp(null) }
  }
  const [q, setQ] = useState('')
  const [hits, setHits] = useState(null)
  const [fact, setFact] = useState('')
  /** 星图改成按需弹窗：关掉就卸载，3D 自动旋转不会在后台空转 */
  const [starOpen, setStarOpen] = useState(false)
  /** 翻一翻：跨事实/日记的统一列表 */
  const [browse, setBrowse] = useState(null)
  const [browseQ, setBrowseQ] = useState('')
  const [browseBusy, setBrowseBusy] = useState(false)
  const [browseEdit, setBrowseEdit] = useState(null)
  /** 容量编辑态：null = 跟着 config 显示，改过才用本地值 */
  const [capEdit, setCapEdit] = useState(null)
  /**
   * 请求快照：回来时对不上就丢弃。
   *
   * 两个真实时序（2026-11 审查）：
   *   · 搜完点「加载更多」（在途）→ 输入新词回车 → 旧 append 回来把旧词的
   *     行接到新列表后面，`total` 也被旧响应写回；
   *   · 切会话后列表没重置 → 新群的页接在旧群后面，行内「归档/作废」
   *     带着新群的 chatId 打到**错的会话**。
   */
  const browseSeq = useRef(0)
  const loadBrowse = async ({ append = false } = {}) => {
    const seq = ++browseSeq.current
    const baseLen = append && browse ? browse.items.length : 0
    const baseQ = browseQ
    const baseChat = mem?.chatId || ''
    setBrowseBusy(true)
    try {
      const offset = baseLen
      const qs = '?limit=20&offset=' + offset
        + '&q=' + encodeURIComponent(baseQ)
        + (baseChat ? '&chatId=' + encodeURIComponent(baseChat) : '')
      const r = await get('/memory/browse' + qs)
      /** 期间又搜了一次 / 又切了会话：这份结果已经过期，直接丢 */
      if (seq !== browseSeq.current) return
      if (r?.ok === false) { toast(r.message || '翻不动'); return }
      setBrowse((cur) => ({
        total: Number(r.total) || 0,
        hasMore: Boolean(r.hasMore),
        /**
         * 追加要求「当前列表还是发起时那一份」：行数对不上说明中间被
         * 重置或被另一次搜索换掉了，宁可丢掉这一页也不要串群。
         */
        items: append && cur && cur.items.length === baseLen
          ? [...cur.items, ...(r.items || [])]
          : (r.items || []),
      }))
    } catch (e) {
      if (seq === browseSeq.current) toast('翻不动：' + e.message)
    } finally {
      /**
       * **无条件复位**。按序号判断的话，「切会话」把序号加了、却不会发起
       * 新请求，在途那次回来时就永远不复位 —— 搜索按钮永久 disabled。
       * 迟到的响应已经在 try 里 return 掉了，这里复位不会写脏状态。
       */
      setBrowseBusy(false)
    }
  }
  const [scope, setScope] = useState('global')
  /**
   * 正在确认要删的那条关系。
   *
   * 不用 `window.confirm`：它给不了「删掉 / 只是现在不成立」这种二选一，
   * 而这两个语义差别很大——一个是"以后别再记"，一个只是标个结束时间。
   * 选错了前者要撤销，后者要重新聊一遍。
   */
  const [delEdge, setDelEdge] = useState(null)
  const jr = mem?.journal
  const gp = mem?.graph
  const canChat = Boolean(mem?.chatId)
  const chats = mem?.chats || []
  const scene = mem?.scene || null

  /**
   * 这个会话叫什么。
   *
   * 「本群」两个字必须变成具体名字：`scene.name` 是最近说话那个的准确名字，
   * 别的会话从会话表的 title 取；再取不到就退到 chatId 短码——
   * 显示短码也比显示「本群」强，至少能和「会话」页对上。
   *
   * **名字后面必须带类型标签。**
   * QQ 官方事件里没有群名（只有 openid），ai-chat 取不到群名就回退成
   * 发消息那个人的昵称——于是群和私聊的 title 变成同一个人的名字。
   * 光看名字分不出哪个是群，标上「群」「私聊」才分得开。
   */
  const kindTag = (c) => (c?.kind === 'c2c' ? '私聊' : c?.kind === 'group' ? '群' : '')
  const nameOf = (c) => {
    const tag = kindTag(c)
    const nm = c?.title || (c?.chatId ? c.chatId.slice(0, 10) : '')
    return tag ? `${nm}（${tag}）` : nm
  }
  const sceneName = nameOf(scene) || (canChat ? String(mem.chatId).slice(0, 10) : '')
  const sceneKind = scene?.kind === 'c2c' ? '私聊' : scene?.kind === 'group' ? '群' : scene?.kind || '会话'

  /**
   * 一条事实的「多重、从哪来」。
   *
   * 权重系统做完了但看不见等于没做：用户看到一条事实被挤掉，
   * 会以为是 bug，而不是「它 40 天没被提到、权重掉到最低」。
   * 出处同理——「她为什么记着这个」是这类系统最常被问的问题，
   * 而答案就在 `factsDetail` 里（面板手记的还标着「你手动记的」）。
   *
   * 老库没有 `src` 是常态（这个字段是后加的），所以缺省文案是
   * 「来源不明」而不是留空——留空会让人以为渲染坏了。
   */
  const factMeta = (scope, text) => {
    const list = mem?.factsDetail?.[scope]
    if (!Array.isArray(list)) return ''
    const d = list.find((x) => x.text === text)
    if (!d) return ''
    const parts = []
    if (Number(d.w) > 1) parts.push(`×${Number(d.w)}`)
    const s = d.src
    if (s?.manual) parts.push('你手动记的')
    else if (s?.at) parts.push(`来自 ${ago(s.at)}的对话`)
    else parts.push('来源不明')
    /**
     * 可信度（2026-11-18）：默认 fact 不标，只有转述和猜测才显出来。
     * 不标"本人说的"是有意的——大多数条目都是，全标等于噪音。
     * 「猜的」那档不注入，但留在库里，面板得让它看得见、删得掉。
     */
    if (d.status === 'hearsay') parts.push(s?.speaker ? `听说·${s.speaker}说的` : '听说的')
    else if (d.status === 'guess') parts.push('猜的 · 不注入')
    /**
     * 证据趋势（阶段1 算出来的一直没露出来）：只在"非默认态"显示，
     * 免得每条事实都挂个"稳定"变成噪音。走弱/陈旧是真正值得看到的——
     * 它解释了"为什么这条慢慢不注入了"，对齐 Hindsight 的可解释性。
     */
    const TREND_LABEL = { strengthening: '增强中', weakening: '走弱', stale: '陈旧' }
    if (TREND_LABEL[d.trend]) parts.push(TREND_LABEL[d.trend])
    /** 证据条数：多条独立出处才算"被反复印证"，1 条不标 */
    const evCount = Array.isArray(d.evidence) ? d.evidence.length : 0
    if (evCount >= 2) parts.push(`${evCount} 条佐证`)
    /** 阶段 2 标签：跟在出处后面，不另起一行（老库没有 tags = 不显示） */
    if (Array.isArray(d.tags) && d.tags.length) parts.push(d.tags.map((t) => '#' + t).join(' '))
    /**
     * 相关链接（`links`）：同一实体的不同事（"狗叫 Max" 与 "带 Max 去露营"）。
     * 只显示条数——它们是**线索**，不是这条事实的内容；老库没有就一个字不显示。
     */
    if (Array.isArray(d.links) && d.links.length) parts.push(`相关 ${d.links.length}`)
    return parts.join(' · ')
  }

  /**
   * 被取代的说法（`meta.until` 有值）。
   *
   * 它们**不注入**，但还占着那 40 个名额 —— 面板上不露出来的话就变成
   * 「看不见也删不掉」，只能等它自然被淘汰。和关系那边的「结束的」
   * 一个道理：历史留着、默认折叠、随时可删。
   */
  const historyRows = (() => {
    const pick = (scope, label) =>
      (Array.isArray(mem?.factsDetail?.[scope]) ? mem.factsDetail[scope] : [])
        .filter((x) => Number(x.until) > 0)
        .map((x) => ({ ...x, scope, label }))
    return [...pick('global', '跨群'), ...pick('chat', '本会话')]
  })()

  /**
   * 172 B3（158 §9.3）：混合式整理（memory.review）卡片状态。
   *
   * 状态读既有 `GET /consolidate` 的 `review` 字段（169 B2 additive，不新增路由）；
   * 开关/数字走既有 `saveCfg({ memory: { review: ... } })`（`/config?mode=patch`
   * 服务端深合并：只写 review，不覆盖其他 review 字段与其他 memory 键）。
   * 「现在整理一次」只打一次 `POST /memory/review`：不自动带 dry、失败不重试。
   */
  const RV_DFT = {
    enabled: true, tool: true, catchUp: true, dailyBatches: 12,
    maxLines: 80, maxChars: 6000,
    catchUpMinLines: 50, catchUpCooldownHours: 6,
    shortTerm: { enabled: true, inject: true, hours: 2, chars: 150 },
  }
  const rvCfg = (() => {
    const raw = config?.memory?.review
    const cur = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const stRaw = cur.shortTerm
    const st = stRaw && typeof stRaw === 'object' && !Array.isArray(stRaw) ? stRaw : {}
    return { ...RV_DFT, ...cur, shortTerm: { ...RV_DFT.shortTerm, ...st } }
  })()
  const [rvState, setRvState] = useState(null)
  const [rvErr, setRvErr] = useState('')
  const [rvLoading, setRvLoading] = useState(false)
  const [rvRunning, setRvRunning] = useState(false)
  const rvRunRef = useRef(false)
  const loadRv = async () => {
    setRvLoading(true)
    try {
      const r = await get('/consolidate')
      if (r?.ok === false) {
        setRvErr(r.message || '整理状态读取失败')
      } else {
        setRvErr('')
        setRvState(r?.review && typeof r.review === 'object' ? r.review : null)
      }
    } catch (e) {
      setRvErr(e?.message || '整理状态读取失败')
    } finally {
      setRvLoading(false)
    }
  }
  useEffect(() => { loadRv() }, [])
  const saveRv = async (patch) => {
    if (!saveCfg) { toast('配置还没读到，等一下再试'); return { ok: false } }
    const next = { ...rvCfg, ...patch }
    if (patch && patch.shortTerm) next.shortTerm = { ...rvCfg.shortTerm, ...patch.shortTerm }
    const r = await saveCfg({ memory: { review: next } })
    toast(r?.ok === false ? (r.message || '没存上') : '已保存')
    return r
  }
  const saveRvNum = async (key, raw, min, max, int = true) => {
    const s = String(raw ?? '').trim()
    const n = Number(s)
    if (s === '' || !Number.isFinite(n)) { toast(`填 ${min}–${max} 的数字`); return }
    const v = Math.min(max, Math.max(min, int ? Math.round(n) : Math.round(n * 10) / 10))
    await saveRv({ [key]: v })
  }
  const rvCanRun = rvCfg.enabled !== false && rvCfg.tool !== false && config?.memory?.enabled !== false
  const runRvNow = async () => {
    if (rvRunRef.current) return
    rvRunRef.current = true
    setRvRunning(true)
    try {
      const r = await post('/memory/review', {})
      if (r?.ok === false) {
        toast(r?.message || '整理失败，稍后再试')
      } else {
        const added = Number(r?.added || 0)
        const updated = Number(r?.updated || 0)
        const profiles = Number(r?.profiles || 0)
        const chat = Boolean(r?.chat)
        const shortTerm = Boolean(r?.shortTerm)
        const relations = Number(r?.relations || 0)
        if (!added && !updated && !profiles && !chat && !shortTerm && !relations) {
          toast(r?.message || '没有需要整理的新发言')
        } else {
          toast(`整理好了：新增 ${added} 条事实、更新 ${updated} 条、档案 ${profiles} 条`
            + (chat ? ' · 群印象已更新' : '')
            + (shortTerm ? ' · 短期印象已更新' : '')
            + (relations ? ` · 关系 ${relations} 条` : ''))
        }
      }
      await loadRv()
    } catch (e) {
      toast(e?.message || '整理失败，稍后再试')
    } finally {
      rvRunRef.current = false
      setRvRunning(false)
    }
  }
  const rvStatusText = (() => {
    if (!rvState) {
      return rvErr
        ? `读不到整理状态：${rvErr}（不影响开关与手动整理）`
        : '还没读到整理状态（点右上「刷新状态」；不影响开关与手动整理）'
    }
    const used = Number(rvState.usedToday || 0)
    const daily = Number.isFinite(Number(rvState.dailyBatches)) ? Number(rvState.dailyBatches) : Number(rvCfg.dailyBatches)
    const last = rvState.last && typeof rvState.last === 'object' ? rvState.last : null
    const srcMap = { tool: '工具', catchUp: '补漏', manual: '手动' }
    const lastTxt = last && Number(last.at) > 0
      ? `${ago(last.at)}（${new Date(Number(last.at)).toLocaleString('zh-CN', { hour12: false })}）`
        + ` · 来源 ${srcMap[String(last.source || '')] || String(last.source || '未知')}`
        + ` · ${last.ok === false ? '失败' : `成功，新增/更新 ${Number(last.added || 0)} 条`}`
      : '还没有整理记录'
    const catchUpAt = Number(rvState.catchUpAt || 0)
    const cdMs = Number(rvCfg.catchUpCooldownHours || 6) * 3600_000
    let catchTxt
    if (rvCfg.catchUp === false) catchTxt = '后台补漏已关闭'
    else if (daily > 0 && used >= daily) catchTxt = `今日批次已用完（${used}/${daily}），补漏暂停`
    else if (catchUpAt > 0) {
      const nextAt = catchUpAt + cdMs
      catchTxt = nextAt > Date.now()
        ? `上次整理尝试 ${ago(catchUpAt)}；下次可补漏约 ${Math.max(1, Math.ceil((nextAt - Date.now()) / 60000))} 分钟后`
        : `上次整理尝试 ${ago(catchUpAt)}；冷却已过，有积压时自动补`
    } else catchTxt = '暂无补漏记录（有积压且达到阈值时自动补）'
    const bad = Number(rvState.badBatches || 0)
    const st = rvState.shortTerm && typeof rvState.shortTerm === 'object' ? rvState.shortTerm : rvCfg.shortTerm
    return `整理状态：${rvState.enabled === false ? '已关闭（走旧版凌晨巩固）' : '已开启'}`
      + ` · 今日已用 ${used} / ${daily} 批${daily === 0 ? '（自动批次关闭，仅手动）' : ''}`
      + ` · 最近一次：${lastTxt}`
      + ` · 补漏：${catchTxt}${bad > 0 ? ` · 坏批跳过 ${bad} 次` : ''}`
      + ` · 短期印象：${st.enabled === false ? '关' : '开'} / 注入：${st.inject === false ? '关' : '开'}`
      + (rvErr ? ` · 状态刷新失败：${rvErr}` : '')
  })()

  const doSearch = async () => {
    const term = q.trim()
    if (!term) return
    const r = await get('/journal?q=' + encodeURIComponent(term) + (mem?.chatId ? '&chatId=' + encodeURIComponent(mem.chatId) : ''))
    if (r.ok === false) return toast(r.message || '搜不了')
    setHits(r.results || [])
  }

  /**
   * 删一条关系的确认块，渲染在**被点的那一行正下方**。
   *
   * 两个选项对应两种真实诉求，必须分开：
   *   · 记错了 → 删掉 + 立墓碑，以后巩固也不会再写回来
   *   · 过时了 → 只标结束时间，历史还看得见
   * 直接 DELETE 是不行的：日记原文还在，第二天又被抽回来。
   *
   * **不能复用 `.roost-item`**：那是横排 flex（`.t` 占 flex:1、
   * `.d` 固定宽度）。把标题、按钮行、说明三块塞进去会挤在同一行，
   * 标题被压成一个字一行——线上真长这样。所以这里自己写竖排。
   */
  const edgeConfirm = (e) =>
    h('div', {
      style: {
        borderLeft: '2px solid var(--roost-warn, #d08770)',
        paddingLeft: 10,
        margin: '2px 0 8px',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      },
    },
      h('div', { style: { fontSize: 12.5 } },
        `删掉「${e.src} —${e.rel}→ ${e.dst}」？`,
        h('span', { style: { fontSize: 11, opacity: 0.7 } },
          e.chatId ? '（只在这个会话）' : '（所有会话）')),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h('button', {
          type: 'button', className: 'roost-primary', disabled: busy,
          onClick: async () => {
            /**
             * `chatId` 传**这条边自己的作用域**，不是当前会话。
             *
             * 关系有两种归属：挂在某个会话上，或者全局（chat_id=''）。
             * 用当前会话去删一条全局关系，`suppressEdge` 里那句
             * `(?='' OR chat_id=?)` 一条都匹配不上——边还在，
             * 面板上看起来像"点了没反应"。
             */
            const r = await quick('graph.suppress', {
              src: e.src, rel: e.rel, dst: e.dst,
              chatId: e.chatId,
              why: '面板手动删除',
            })
            toast(r.ok === false ? (r.message || '没删掉') : (r.message || '删了'))
            setDelEdge(null)
            reload()
          },
        }, '删掉，以后也别再记'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: busy,
          onClick: async () => {
            const r = await quick('graph.close', {
              src: e.src, rel: e.rel, dst: e.dst, chatId: e.chatId,
            })
            toast(r.ok === false ? (r.message || '没标上') : (r.message || '标成「现在不成立了」'))
            setDelEdge(null)
            reload()
          },
        }, '只是现在不成立了'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: busy,
          onClick: () => setDelEdge(null),
        }, '算了'),
      ),
      h('div', { className: 'roost-note' },
        '「删掉」会同时记住“别再记这条”——不这样的话，凌晨巩固会从日记里把它重新抽出来。'),
    )

  return h('div', null,
    /**
     * 先回答「本群是哪个群」。
     *
     * 之前这一页的「本群」其实是 `lastScene.chatId || ''`——你没得选，
     * 也不告诉你是哪个；一个会话都没进来时它甚至是空串那层，
     * 写进去等于没写。所以选择器放在最上面，标题就用真名。
     */
    h('div', { className: 'roost-banner', style: { marginTop: 0 } },
      h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
        /**
         * 标题里已经带了「（群）」「（私聊）」，前面就不再写「群：」了。
         *
         * 那个短码徽章也去掉了——它和标题里的是同一个值
         * （`chatId.slice(0,10)`），并排显示像两串不同的数字。
         * 要看完整 openid 去「会话」页，那里有一整串。
         */
        h('b', { style: { flexShrink: 0 } }, canChat ? sceneName : '还没有会话'),
        chats.length > 1
          ? h(Dropdown, {
              className: 'roost-input',
              value: mem.chatId || '',
              /**
               * 切会话要把「翻一翻」整块清掉。
               *
               * 只 `setHits(null)` 的话，旧群的行还留在表里：新群的页接在
               * 后面，行内「归档 / 作废」发出去的是 `{ id: 旧行id,
               * chatId: 新群 }` —— 写操作打到错的会话。
               */
              onChange: (e) => {
                setHits(null)
                browseSeq.current += 1
                setBrowse(null)
                setBrowseQ('')
                setBrowseEdit(null)
                onPickChat?.(e.target.value)
              },
              style: { flex: 1, minWidth: 170, marginLeft: 'auto' },
              'aria-label': '看哪个会话的记忆',
            },
              chats.map((c) =>
                h('option', { key: c.chatId, value: c.chatId },
                  `${nameOf(c)}${c.chatId === mem.chatId ? '（正在看）' : ''}`),
              ),
            )
          : null,
      ),
      h('i', null, canChat
        ? '下面「本会话特有」说的就是这个会话。切到别的会话，日记和关系跟着一起换。'
        : '还没有任何群或私聊说过话，所以没有「本会话」可看——先聊一句，或者只看跨群事实。'),

      /**
       * 这个会话「不记也不读」的开关（纯净模式）。
       *
       * 和「清空本会话记忆」分开放：这个只是停读停写，**已有记忆原样保留**，
       * 关回来就能用；清空是不可逆的。混在一起点错，代价差太远。
       */
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 } },
        h('button', {
          type: 'button',
          className: 'roost-btn',
          disabled: !canChat || Boolean(busy),
          title: '只影响这个会话：不再读也不再写记忆，已有记忆保留',
          onClick: async () => {
            const r = await quick(mem?.muted ? 'memory.unmute' : 'memory.mute')
            toast(r.message || (r.ok === false ? '没改成' : '改了'))
            reload()
          },
        }, mem?.muted ? '恢复记忆' : '本会话不记'),
        mem?.muted
          ? h('span', { className: 'roost-muted', style: { fontSize: 12 } },
              '现在不读也不记；已有的记忆还在，恢复后就能用')
          : null,
      ),
    ),

    h('div', { className: 'roost-subtabs' },
      VIEWS.map(([id, label]) => h('button', {
        key: id, type: 'button', className: 'roost-subtab',
        'data-on': view === id ? '1' : '0',
        onClick: () => setView(id),
      }, label))),
    /**
     * 2026-11-26：8 个记忆相关开关从权限页搬来（`FEATURE_HOME` 里归 memory）。
     *
     * 放最前面、**无编号**：`memory.enabled` 关掉时下面几张全都不生效，
     * 必须先看见；它和「记忆统计 / 星图 / 翻一翻」一样是总览入口，
     * 不是 01–07 主流程里的一步，给编号反而像流程多了个岔路。
     */
    h('div', { className: 'roost-pane', style: { display: view === 'now' ? '' : 'none' } },
    h(Sec, { title: '记忆开关' },
      h('div', { className: 'roost-note', style: { marginBottom: 6 } },
        '这些原来是权限页「她会做什么」里的一坨。它们决定「记不记、她能不能自己翻」，'
        + '放在记忆页才对得上；旧事实/日记的自动淡出在下面「分层与遗忘」里。'),
      h(FeatureGroup, {
        feat, quick, toast, reload: reloadCaps, busy,
        groups: [
          { label: '记不记', ids: ['memory', 'events'] },
          { label: '她自己能不能翻', ids: ['memoryTools', 'chatTools', 'crossChatInGroup', 'chatLookForMembers'] },
          { label: '关联与压缩', ids: ['graphAdjacent', 'compact'] },
        ],
      }),
    ),

    /** 按人不记 / 巩固时机：后端真接线，原来只能手改 config.json */
    h(Sec, { title: '按人不记与巩固' },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '「按人不记」填 openid（QQ 号也行，后端会归一），这些人说的话一律不进记忆；'
        + '「巩固」是每天凌晨把日记压成半句的那一轮，错过就下次检查时补跑。'),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 } },
        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
          h('input', {
            type: 'checkbox', checked: config?.memory?.freezeSystem !== false,
            disabled: !saveCfg || Boolean(busy),
            onChange: (e) => saveCfg({
              memory: { ...(config?.memory || {}), freezeSystem: Boolean(e.target.checked) },
            }),
          }), '易变内容放到用户消息（默认开，省 prompt cache）'),
        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
          '巩固时间',
          h('input', {
            className: 'roost-input', type: 'number', min: 0, max: 23, style: { width: 54 },
            value: config?.memory?.consolidateHour ?? 4,
            onChange: (e) => {
              const n = Number(e.target.value)
              if (!Number.isFinite(n)) return toast('巩固时间填 0–23')
              saveCfg({
                memory: {
                  ...(config?.memory || {}),
                  consolidateHour: Math.min(23, Math.max(0, Math.round(n))),
                },
              })
            },
          }), '点'),
        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
          '巩固会话',
          h('input', {
            className: 'roost-input', type: 'text', style: { width: 130 },
            value: config?.memory?.consolidateChat ?? 'consolidate',
            onChange: (e) => saveCfg({
              memory: { ...(config?.memory || {}), consolidateChat: e.target.value },
            }),
          }))),
      h('div', { style: { fontSize: 11.5, marginBottom: 4 } }, '按人不记（一行一个 openid，留空 = 都记）：'),
      h('textarea', {
        className: 'roost-input', rows: 2, style: { width: '100%', resize: 'vertical', fontSize: 11 },
        value: (config?.memory?.noUsers || []).join('\\n'),
        placeholder: '填面板会话列表里的 openid',
        onChange: (e) => saveCfg({
          memory: {
            ...(config?.memory || {}),
            noUsers: e.target.value.split(/\\r?\\n/).map((x) => x.trim()).filter(Boolean),
          },
        }),
      }),

      /**
       * 172 B3（158 §9.3）：混合式整理卡。
       * 嵌在「按人不记与巩固」里（不新增分节/页签、不抢 01–07 编号）；
       * 状态来自 GET /consolidate.review，开关/数字走 saveCfg 只写 memory.review。
       */
      h(Sec, { title: '混合式整理', right: h('button', {
        type: 'button', className: 'roost-btn', disabled: rvLoading, onClick: loadRv,
      }, rvLoading ? '读…' : '刷新状态') },
        h('div', { className: 'roost-note', style: { marginBottom: 6 } },
          '默认开启。对话告一段落时由模型整理新事实/人物印象/群印象（memory_review 仅主人可用）；',
          '后台每 15 分钟检查积压并补漏（6 小时冷却、候选 ≥50 行），与工具共享每日 12 批预算且先落盘；',
          '关闭后回到旧版凌晨巩固（关闭期间旧路径不会自动补写）。'),
        h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 } },
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            h('input', {
              type: 'checkbox', checked: rvCfg.enabled !== false,
              disabled: !saveCfg || Boolean(busy),
              onChange: (e) => saveRv({ enabled: Boolean(e.target.checked) }),
            }), '对话中整理（主开关）'),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            h('input', {
              type: 'checkbox', checked: rvCfg.tool !== false,
              disabled: !saveCfg || Boolean(busy),
              onChange: (e) => saveRv({ tool: Boolean(e.target.checked) }),
            }), '允许 memory_review 工具（仅主人）'),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            h('input', {
              type: 'checkbox', checked: rvCfg.catchUp !== false,
              disabled: !saveCfg || Boolean(busy),
              onChange: (e) => saveRv({ catchUp: Boolean(e.target.checked) }),
            }), '后台补漏'),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            h('input', {
              type: 'checkbox', checked: rvCfg.shortTerm.inject !== false,
              disabled: !saveCfg || Boolean(busy),
              onChange: (e) => saveRv({ shortTerm: { inject: Boolean(e.target.checked) } }),
            }), '注入短期印象（仅私聊）'),
        ),
        h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 } },
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            '每日批次上限',
            h('input', {
              type: 'number', className: 'roost-input', style: { width: 72 },
              min: '0', max: '100', defaultValue: String(rvCfg.dailyBatches ?? 12),
              title: '0–100，默认 12；0 = 关自动批次、仍可手动整理',
              disabled: !saveCfg || Boolean(busy),
              onBlur: (e) => saveRvNum('dailyBatches', e.target.value, 0, 100),
            })),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            '补漏冷却（小时）',
            h('input', {
              type: 'number', className: 'roost-input', style: { width: 72 },
              min: '1', max: '48', defaultValue: String(rvCfg.catchUpCooldownHours ?? 6),
              title: '1–48，默认 6',
              disabled: !saveCfg || Boolean(busy),
              onBlur: (e) => saveRvNum('catchUpCooldownHours', e.target.value, 1, 48, false),
            })),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
            '补漏候选阈值（行）',
            h('input', {
              type: 'number', className: 'roost-input', style: { width: 72 },
              min: '5', max: '160', defaultValue: String(rvCfg.catchUpMinLines ?? 50),
              title: '5–160，默认 50',
              disabled: !saveCfg || Boolean(busy),
              onBlur: (e) => saveRvNum('catchUpMinLines', e.target.value, 5, 160),
            })),
        ),
        h('div', { className: 'roost-note', style: { marginBottom: 6 } }, rvStatusText),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('button', {
            type: 'button', className: 'roost-btn',
            disabled: rvRunning || Boolean(busy) || !rvCanRun,
            title: rvCanRun ? '按当前会话立即整理一轮（只写记忆，不改外发）' : '需要「对话中整理」「允许 memory_review 工具」开着且总记忆开关未关',
            onClick: runRvNow,
          }, rvRunning ? '整理中…' : '现在整理一次'),
          !rvCanRun
            ? h('span', { className: 'roost-note', style: { margin: 0 } },
                '需要「对话中整理」「允许 memory_review 工具」开着且总记忆开关未关')
            : null,
        ),
      )),

    /**
     * 记忆星图：原位置只留一个入口按钮，点了才在弹窗里渲染星图。
     * 关掉弹窗即卸载组件 —— 自动旋转 / 星尘动画不再后台空转，
     * 记忆页本身也回到「先看事实再看图」的顺序，不被 420px 画布顶开。
     * 数据仍是同一份 /memory 快照，不新开接口。
     */
    /** A7：页首这几张是「总览入口」，不参与 01–07 的编号；说清就不会像漏页 */
    h('div', { className: 'roost-note', style: { marginBottom: 8 } },
      '下面几张（记忆开关 / 记忆统计 / 心智模型 / 记忆星图 / 分层与遗忘 / 翻一翻）是总览入口，不参与编号；从「01 事实」起才是主流程。'),
    /**
     * A2 统计快照：对齐 Hindsight /stats + timeseries 的展示形态。
     * 只读、按需拉；7 天时序用最朴素的柱状，不引图表库（零依赖铁律）。
     */
    h(Sec, { title: '记忆统计', right: h('button', {
      type: 'button', className: 'roost-btn', disabled: statsBusy, onClick: loadStats,
    }, statsBusy ? '读…' : '看统计') },
      statsErr
        ? h('div', { className: 'roost-note', style: { color: 'var(--bad)' } }, statsErr)
        : !statsSnap
          ? h('div', { className: 'roost-empty' }, '点「看统计」拉一张快照（只读，不改记忆）')
          : (() => {
              const f = statsSnap.facts || {}, j = statsSnap.journal || {}, g = statsSnap.graph || {}
              const cells = [
                ['事实', `${f.live ?? 0} / ${f.total ?? 0}`, '活的 / 存储总数'],
                ['日记', `${j.total ?? 0}`, `压缩 ${j.compressionRate ?? 0}`],
                ['实体 · 边', `${g.entities ?? 0} · ${g.edges ?? 0}`, g.enabled ? '' : '图谱未启用'],
                ['近 7 天新增', `${(statsSnap.timeseries || []).reduce((a, d) => a + (d.count || 0), 0)} 条`, '按天见下'],
              ]
              const max = Math.max(1, ...(statsSnap.timeseries || []).map((d) => d.count || 0))
              return h('div', {},
                h('div', { className: 'roost-metrics', style: { marginBottom: 10 } },
                  cells.map(([k, v, hint]) => h('div', { key: k, className: 'roost-metric' },
                    h('div', { className: 'k' }, k),
                    h('div', { className: 'v' }, v),
                    hint ? h('div', { className: 's' }, hint) : null))),
                h('div', { className: 'roost-note', style: { marginBottom: 6 } }, '每天新增日记（近 7 天）'),
                h('div', { style: { display: 'flex', alignItems: 'flex-end', gap: 4, height: 64 } },
                  (statsSnap.timeseries || []).map((d) => h('div', {
                    key: d.day, title: `${d.day}：${d.count} 条`,
                    style: { flex: 1, height: Math.max(2, Math.round((d.count || 0) / max * 56)), background: 'var(--accent)', borderRadius: 2 },
                  }))),
                h('div', { style: { display: 'flex', gap: 4, marginTop: 3 } },
                  (statsSnap.timeseries || []).map((d) => h('span', { key: d.day, className: 'roost-muted', style: { flex: 1, fontSize: 9, textAlign: 'center' } }, d.day.slice(5)))))
            })(),
    ),

    h(Sec, { title: '来源统计', right: h('button', {
      type: 'button', className: 'roost-btn', disabled: srcBusy, onClick: loadSrcStats,
    }, srcBusy ? '读…' : '看来源') },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '各来源记了多少条——扩展写进去的记忆是不是真进来了，点一下看。',
        '这是「哪个来源」（扩展 id / 面板 / 工具），不是「B站/抖音」社交平台；已忘内容不计。'),
      !srcStats
        ? h('div', { className: 'roost-empty' }, '点「看来源」拉一张统计（只读，不改记忆）')
        : h('div', {},
            (srcStats.sources || []).length
              ? h('div', { className: 'roost-metrics' },
                  (srcStats.sources || []).map((s) => h('div', { key: s.source, className: 'roost-metric' },
                    h('div', { className: 'v', style: { fontSize: 13 } }, s.label || s.source),
                    h('div', { className: 's' },
                      `扩展记忆 ${s.extFacts ?? 0} · 流水 ${s.episodes ?? 0} · 摘要 ${s.digest ?? 0}`),
                    h('div', { className: 'k' }, `合计 ${s.total ?? 0} 条`),
                  )))
              : h('div', { className: 'roost-empty' }, '还没有可统计的记忆来源'),
            /**
             * 039 · 1.3：场景维度。与上面的来源表**并列**，不是替换——
             * 「哪个扩展写的」和「来自群还是私聊」是两个问题。
             * 四行固定（群聊/私聊/频道/未知），后端只回有数据的行，
             * 缺的那几行显示 0，读不到就一行「暂无」。
             */
            h('div', { className: 'roost-note', style: { marginTop: 10, marginBottom: 6 } },
              '按场景：这些记忆来自哪种会话。扩展记忆没有会话，落「未知」。频道（含频道私信）单独一档。'),
            (() => {
              const scenes = Array.isArray(srcStats.scenes) ? srcStats.scenes : []
              if (!scenes.length) return h('div', { className: 'roost-empty' }, '暂无')
              const byScene: any = new Map(scenes.map((x: any) => [x.scene, x]))
              const rows = [['group', '群聊'], ['c2c', '私聊'], ['guild', '频道'], ['unknown', '未知']]
              return h('div', { className: 'roost-metrics' },
                rows.map(([k, label]) => {
                  const s: any = byScene.get(k) || {}
                  return h('div', { key: k, className: 'roost-metric' },
                    h('div', { className: 'v', style: { fontSize: 13 } }, label),
                    h('div', { className: 's' },
                      `流水 ${s.episodes ?? 0} · 摘要 ${s.digest ?? 0} · 扩展记忆 ${s.extFacts ?? 0}`),
                    h('div', { className: 'k' }, `合计 ${s.total ?? 0} 条`))
                }))
            })(),
          ),
    ),

    h(Sec, { title: '时间轴', right: h('button', {
      type: 'button', className: 'roost-btn', disabled: tlBusy, onClick: () => loadTimeline(0),
    }, tlBusy ? '读…' : '看时间轴') },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '每日摘要 + 印象沉淀按时间倒序。已结晶的印象不再显示（它已成为永久记忆）。',
        '我方没有「看过的内容」和平台来源维度，所以筛选只有类型/群/关键词。'),
      h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 } },
        h(Dropdown, {
          className: 'roost-input', value: tlKind,
          onChange: (e) => setTlKind(e.target.value), title: '类型',
          style: { width: 'auto', padding: '3px 8px', fontSize: 11.5 },
        },
          h('option', { value: '' }, '全部类型'),
          h('option', { value: 'digest' }, '每日摘要'),
          h('option', { value: 'impression' }, '印象')),
        h(Dropdown, {
          className: 'roost-input', value: tlChat,
          onChange: (e) => setTlChat(e.target.value), title: '群',
          style: { width: 'auto', padding: '3px 8px', fontSize: 11.5 },
        },
          h('option', { value: '' }, '全部群'),
          ...(tlData?.facets?.chats || []).map((c) => h('option', { key: c, value: c }, c))),
        h('input', {
          className: 'roost-input',
          type: 'text', value: tlQuery, placeholder: '搜摘要文字',
          onChange: (e) => setTlQuery(e.target.value),
          onKeyDown: (e) => { if (e.key === 'Enter') loadTimeline(0) },
          style: { flex: '1 1 120px', minWidth: 100, padding: '3px 8px', fontSize: 11.5 },
        }),
        h('button', { type: 'button', className: 'roost-btn', disabled: tlBusy, onClick: () => loadTimeline(0) }, '筛选')),
      !tlData
        ? h('div', { className: 'roost-empty' }, '点「看时间轴」拉一页（只读，不改记忆）')
        : (tlData.list || []).length
          ? h('div', {},
              h('div', { className: 'roost-muted', style: { fontSize: 11, marginBottom: 6 } },
                `共 ${tlData.total} 条${(tlData.facets?.kinds || []).length ? ` · 类型 ${tlData.facets.kinds.join('/')}` : ''}`),
              (() => {
                const groups = []
                for (const x of (tlData.list || [])) {
                  const day = new Date(x.at).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })
                  let g = groups[groups.length - 1]
                  if (!g || g.day !== day) { g = { day, rows: [] }; groups.push(g) }
                  g.rows.push(x)
                }
                return h('div', { className: 'roost-tl' },
                  groups.map((g) => h('div', { key: g.day },
                    h('div', { className: 'roost-tl-day' }, g.day),
                    g.rows.map((x) => h('div', {
                      key: `${x.kind}:${x.id}`,
                      className: 'roost-tl-row' + (x.kind === 'impression' ? ' impression' : ''),
                    },
                      h('div', { className: 't' }, x.text),
                      h('div', { className: 'roost-muted', style: { fontSize: 10.5 } },
                        `${x.kind === 'digest' ? '每日摘要' : '印象'}${x.chatId ? ` · ${x.chatId}` : ''} · ${new Date(x.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`),
                    )))))
              })(),
              h('div', { style: { display: 'flex', gap: 6, marginTop: 8, alignItems: 'center' } },
                h('button', { type: 'button', className: 'roost-btn', disabled: tlBusy || tlOffset <= 0, onClick: () => loadTimeline(Math.max(0, tlOffset - TL_PAGE)) }, '上一页'),
                h('span', { className: 'roost-muted', style: { fontSize: 11 } }, `${tlOffset + 1}–${tlOffset + (tlData.list || []).length} / ${tlData.total}`),
                h('button', { type: 'button', className: 'roost-btn', disabled: tlBusy || !tlData.hasMore, onClick: () => loadTimeline(tlOffset + TL_PAGE) }, '下一页')))
          : h('div', { className: 'roost-empty' }, '这个筛选下没有条目'),
    ),

    /**
     * B2 心智模型：纯投影（mind.model）随时可看，落盘快照（mind.snapshot）
     * 要点「刷新快照」才写 mind-model.json——默认关逐字不变。
     */
    ),
    h('div', { className: 'roost-pane', style: { display: view === 'mind' ? '' : 'none' } },
    h(Sec, { title: '心智模型', right: h('button', {
      type: 'button', className: 'roost-btn', disabled: mindBusy, onClick: loadMindPreview,
    }, mindBusy ? '…' : '看当前投影') },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '「当前投影」是实时从活事实算出的树，不落盘；「快照」要点刷新才写进独立文件，',
        '不进日记、不进自述，也不会自动注入每轮对话。'),
      /** 模型改写：一个开关搞定（勾上=授权，刷新自动用模型；默认关=纯机械零调用） */
      h('label', {
        style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8, fontSize: 12 },
        title: '勾上后「刷新快照 / 预览刷新」会调后台模型帮忙重组语言；不勾则纯机械投影，零模型调用',
      },
        h('input', {
          type: 'checkbox',
          checked: config?.memory?.mindModel?.modelRefresh === true,
          disabled: Boolean(busy),
          onChange: async (e) => {
            const on = Boolean(e.target.checked)
            if (!saveCfg) { toast('配置不可写，没存上'); return }
            const memory = { ...(config?.memory || {}) }
            memory.mindModel = { ...(memory.mindModel || {}), modelRefresh: on }
            const r = await saveCfg({ memory })
            toast(r?.ok === false ? (r.message || '没存上') : (on ? '模型整理已开，刷新时会调用后台模型' : '模型整理已关，回到纯机械投影'))
          },
        }),
        '用模型整理语言（默认关；开着刷新会调用后台模型，仅写入快照、不进日记）'),
      h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 } },
        h('button', { type: 'button', className: 'roost-btn', disabled: mindBusy, onClick: () => doMindRefresh({ dry: true }) }, '预览刷新'),
        h('button', { type: 'button', className: 'roost-btn', disabled: mindBusy, onClick: () => doMindRefresh({}) }, '刷新快照'),
        h('button', { type: 'button', className: 'roost-btn', disabled: mindBusy, onClick: loadMindSnapshot }, '看快照'),
        h('button', { type: 'button', className: 'roost-btn', disabled: mindBusy, onClick: doMindClear }, '清空快照'),
      ),
      mindErr ? h('div', { className: 'roost-note', style: { color: 'var(--bad)' } }, mindErr) : null,
      mindSnap
        ? h('div', {},
            h('div', { className: 'roost-muted', style: { fontSize: 11, marginBottom: 4 } },
              `落盘快照 · ${new Date(mindSnap.at || 0).toLocaleString('zh-CN')} · ${mindSnap.mode}`
              + (mindSnap.history?.length ? ` · 历史 ${mindSnap.history.length} 份` : '')),
            h('pre', { className: 'roost-pre', style: { maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap' } },
              mindSnap.markdown || '（空）'),
          )
        : h('div', { className: 'roost-muted', style: { fontSize: 11, marginBottom: 6 } }, '还没有落盘快照'),
      mindPrev
        ? h('details', { style: { marginTop: 8 } },
            h('summary', { className: 'roost-muted', style: { fontSize: 12, cursor: 'pointer' } },
              `当前投影 · ${mindPrev.total} 条 / ${mindPrev.groups} 组 / ${mindPrev.staleCount} 条待核实`),
            h('pre', { className: 'roost-pre', style: { maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap', marginTop: 6 } },
              mindPrev.markdown || '（空）'),
          )
        : null,
    ),

    h(Sec, { title: '印象沉淀', right: h('button', {
      type: 'button', className: 'roost-btn', disabled: gistBusy, onClick: loadGist,
    }, gistBusy ? '…' : '看印象') },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '把够旧的每日摘要压成一句第一人称印象（只留感受和结论），被反复想起的还能结晶成永久记忆。',
        '独立存放、默认不注入每轮对话；点按钮才跑，不碰每日摘要本身。'),
      h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 } },
        h('button', {
          type: 'button', className: 'roost-btn', disabled: gistBusy,
          onClick: () => doGist('gist.impression.generate', { dry: true, days: 180, maxGroups: 4 }, '预览好了（没写盘）'),
        }, '预览要压的摘要'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: gistBusy,
          onClick: () => doGist('gist.impression.generate', { days: 180, maxGroups: 4, force: true }, null),
        }, '生成印象'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: gistBusy,
          onClick: () => doGist('gist.impression.crystallize', { days: 180 }, (r) => `结晶了 ${r?.added || 0} 条`),
        }, '结晶永久记忆'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: gistBusy,
          onClick: () => doGist('gist.impression.clear', {}, '印象清了'),
        }, '清空印象'),
      ),
      gistPreview
        ? h('details', { style: { marginBottom: 8 } },
            h('summary', { className: 'roost-muted', style: { fontSize: 12, cursor: 'pointer' } },
              `预览 · ${gistPreview.groups?.length || 0} 组待压`),
            (gistPreview.groups || []).map((g) => h('div', { key: g.sourceKey, className: 'roost-item', style: { marginTop: 4 } },
              h('span', { className: 'd' }, `${g.chatId || '全局'} · ${g.count} 条${g.done ? ' · 已压过' : ''}`),
              h('pre', { className: 'roost-pre', style: { maxHeight: 120, overflow: 'auto', whiteSpace: 'pre-wrap', marginTop: 2 } }, g.prompt || ''),
            )),
          )
        : null,
      h('div', { className: 'roost-muted', style: { fontSize: 11, marginBottom: 6 } },
        `已沉淀 ${gistImps.length} 条印象${gistCands.length ? ` · ${gistCands.length} 条可结晶` : ''}`),
      gistImps.length
        ? gistImps.map((x) => h('div', { key: x.id, className: 'roost-item', style: { marginBottom: 4 } },
            h('span', { className: 't' }, x.text || '—'),
            h('span', { className: 'd roost-tl-chip' }, `${x.hits || 0} 次想起${x.crystallizedAt ? ' · 已结晶' : ''}`),
            x.crystallizedAt ? null : h('button', {
              type: 'button', className: 'roost-btn', disabled: gistBusy,
              title: '印象不自动注入，只能靠你显式标记「又想起了」；攒够 3 次且够旧，才能结晶成永久记忆',
              onClick: () => doGist('gist.impression.hit', { id: x.id }, '记了一次想起'),
            }, '又想起 +1'),
          ))
        : h('div', { className: 'roost-empty' }, '还没有印象。点「预览要压的摘要」看看有哪些旧摘要能压。'),
    ),

    h(Sec, { title: '记忆星图' },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '把事实、日记、人物与关系画成一片星空，可切 2D / 3D，点星能看详情和编辑。',
        '点下面的按钮才打开 —— 没打开时这里不渲染画布，也不跑动画。'),
      h('button', {
        /** 次要按钮：上次「保存选择」那块黑主按钮被说突兀，入口统一用这个 */
        type: 'button', className: 'roost-btn', onClick: () => setStarOpen(true),
      }, '打开记忆星图'),
      h('span', { className: 'roost-muted', style: { fontSize: 11.5, marginLeft: 10 } },
        `跨群 ${(mem?.global || []).length} 条 · 本会话 ${(mem?.chat || []).length} 条`),
    ),
    starOpen
      ? h(PageModal, { title: '记忆星图', onClose: () => setStarOpen(false) },
          h(StarMap, { mem, toast, reload, quick, busy }))
      : null,

    /**
     * 分层记忆与遗忘（对齐 aurabot 记忆页的「分层记忆与遗忘」）。
     * 规则写在上面，数字直接从 /memory 快照算，不新开接口。
     */
    h(Sec, { title: '分层与遗忘', defaultOpen: false },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '临时：15 天减半；长期：30 天；永久：不衰减。满 40 条时按「权重 × 时间」淘汰；',
        '归档/被取代的不参与注入，但留在库里可恢复。复习会把衰减起点拉回来。'),
      (() => {
        const all = [...(mem?.factsDetail?.global || []), ...(mem?.factsDetail?.chat || [])]
        const count = (pred) => all.filter(pred).length
        const dim = count((f) => Number(f.brightness) > 0 && Number(f.brightness) < 0.35)
        const rows = [
          ['共', all.length],
          ['临时', count((f) => f.tier === 'short')],
          ['长期', count((f) => !f.tier || f.tier === 'long')],
          ['永久', count((f) => f.tier === 'core')],
          ['已归档/被取代', count((f) => f.until || f.archivedAt)],
          ['快忘了', dim],
        ]
        return h('div', { style: { display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 12 } },
          rows.map(([k, v]) => h('span', { key: k },
            h('span', { className: 'roost-muted' }, k + ' '),
            h('b', null, String(v)))))
      })(),
      /**
       * 记忆库容量（对齐 aurabot「记忆库」的容量分配）。
       * 默认总数 40 与升级前写死的值一致；每层配额 0 = 不限。
       */
      (() => {
        const cur = config?.memory?.capacity || {}
        const d = capEdit || { total: Number(cur.total) || 40, perTier: { ...(cur.perTier || {}) } }
        const setD = (patch) => setCapEdit({ ...d, ...patch })
        const saveCap = async () => {
          const r = await saveCfg({
            memory: {
              capacity: {
                total: Math.max(1, Math.floor(Number(d.total) || 40)),
                perTier: {
                  short: Math.max(0, Math.floor(Number(d.perTier.short) || 0)),
                  long: Math.max(0, Math.floor(Number(d.perTier.long) || 0)),
                  core: Math.max(0, Math.floor(Number(d.perTier.core) || 0)),
                },
              },
            },
          })
          toast(r?.ok === false ? (r.message || '没存上') : '容量已保存，下次记新事时生效')
          setCapEdit(null)
        }
        const num = (key, label) => h('label', { key, style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
          label,
          h('input', {
            className: 'roost-input', type: 'number', min: 0, max: 500,
            style: { width: 68, padding: '2px 6px', fontSize: 12 },
            value: key === 'total' ? d.total : (d.perTier[key] ?? 0),
            onChange: (e) => (key === 'total'
              ? setD({ total: e.target.value })
              : setD({ perTier: { ...d.perTier, [key]: e.target.value } })),
          }))
        return h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginTop: 10, fontSize: 12 } },
          num('total', '总数'),
          num('short', '临时'),
          num('long', '长期'),
          num('core', '永久'),
          h('span', { className: 'roost-muted', style: { fontSize: 11 } }, '每层 0 = 不限；超了先按层裁、再按总数裁'),
          h('button', { type: 'button', className: 'roost-btn', disabled: Boolean(busy) || !saveCfg, onClick: saveCap }, '保存容量'))
      })(),
      /**
       * 旧记忆淡出（2026-11-26 从权限页搬来）。
       *
       * 权限页原来既放「有没有这个功能」又放「谁能用」，这两件事混在一起；
       * 而这块**操作的是事实 / 日记数据**、还带 dry-run 与应用/恢复，
       * 是数据维护不是权限，所以整组搬来记忆页——包括下面那块预览，
       * 只搬开关会让人改完档位找不到「应用」，等于功能残废。
       */
      h('div', { style: { marginTop: 18, paddingTop: 12, borderTop: '1px solid var(--line-soft)' } },
        h('div', { className: 'cap-group-t', style: { marginBottom: 8 } }, '旧事实 / 旧日记自动淡出'),
        h(FeatureGroup, {
          feat, quick, toast, reload: reloadCaps, busy,
          ids: ['retentionFactsMode', 'retentionJournalMode', 'retentionThresholdPct', 'retentionMinProtectDays'],
        }),
        retention && retention.ok
          ? h('div', { style: { marginTop: 12 } },
              h('div', { className: 'roost-note', style: { margin: 0 } }, retention.text),
              h('div', { className: 'roost-note', style: { margin: 0 } },
                `事实：${retention.facts.enabled ? retention.facts.mode : '关'} · 日记：${retention.journal.enabled ? retention.journal.mode : '关'}；共扫 ${retention.total} 条。改档位不碰数据，要下面这个按钮才生效。`),
              h('div', { className: 'roost-note', style: { margin: 0 } },
                retention.autoSweep
                  ? '已手动确认过一次：之后每天凌晨巩固时按当前策略自动重复。点「一键恢复」会停止自动。'
                  : '还没点过「应用」，不会自动改动记忆。点一次之后，才会每天凌晨自动重复同一策略。'),
              (retention.expiredFacts || retention.expiredJournal)
                ? h('div', { className: 'roost-note', style: { margin: 0 } },
                    `已作废 ${retention.expiredFacts} 条事实、${retention.expiredJournal} 条日记，可一键恢复。`)
                : null,
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 } },
                h('button', {
                  type: 'button', className: 'roost-primary',
                  disabled: busy || !retention.affected,
                  onClick: async () => {
                    const r = await quick('retention.apply')
                    toast(r.message || (r.ok ? '应用好了' : '没改成'))
                    reload()
                    if (reloadCaps) reloadCaps()
                  },
                }, retention.purge ? '应用（会真删，先自动备份）' : '应用（作废，可恢复）'),
                h('button', {
                  type: 'button', className: 'roost-btn',
                  disabled: busy || !(retention.expiredFacts || retention.expiredJournal),
                  onClick: async () => {
                    const r = await quick('retention.restore')
                    toast(r.message || (r.ok ? '恢复了' : '没改成'))
                    reload()
                    if (reloadCaps) reloadCaps()
                  },
                }, '一键恢复'),
              ),
              feat && (feat.wouldRemove || []).length
                ? h('div', { className: 'roost-note', style: { margin: 0, marginTop: 6 } },
                    `按现在的设置，这一轮会收走：${feat.wouldRemove.slice(0, 6).join('、')}`
                    + (feat.wouldRemove.length > 6 ? ` …+${feat.wouldRemove.length - 6}` : ''))
                : null,
            )
          : h('div', { className: 'roost-note', style: { marginTop: 8 } }, '正在读淡出预览…'),
      ),
    ),

    /**
     * 翻一翻：跨「事实 + 日记」的统一搜索列表（对齐 aurabot 记忆页）。
     * 后端 /memory/browse 两边一起读，前端只管展示与行内操作。
     */
    h(Sec, { title: '翻一翻', defaultOpen: false },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '跨「事实 + 日记」一起搜，搜到就能就地改、归档或作废。开了向量（本地或远程）后两边都走语义，' +
        '像「最近睡不好」能带出「经常熬夜」；事实的关键词命中始终保留，向量不可用、失败或超时自动回落关键词。'),
      h('div', { style: { display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' } },
        h('input', {
          className: 'roost-input',
          style: { flex: '1 1 200px', padding: '4px 10px', fontSize: 12 },
          placeholder: '搜一条记忆…（回车搜索）',
          value: browseQ,
          onChange: (e) => setBrowseQ(e.target.value),
          /** 判忙：连按回车会打出多个请求，先回来的那个会把 busy 提前复位 */
          onKeyDown: (e) => { if (e.key === 'Enter' && !browseBusy) loadBrowse() },
        }),
        h('button', { type: 'button', className: 'roost-btn', disabled: browseBusy, onClick: () => { if (!browseBusy) loadBrowse() } },
          browseBusy ? '翻…' : '搜索'),
      ),
      !browse
        ? h('div', { className: 'roost-muted', style: { fontSize: 11.5 } }, '点「搜索」或回车开始；不填关键词就是最近 20 条。')
        : browse.items.length === 0
          ? h('div', { className: 'roost-empty' }, '没搜到')
          : h('div', null,
              h('div', { className: 'roost-muted', style: { fontSize: 11.5, marginBottom: 4 } }, `共 ${browse.total} 条`),
              browse.items.map((it) => h('div', {
                key: it.kind + ':' + it.id,
                style: { display: 'flex', gap: 8, alignItems: 'flex-start', padding: '6px 0', borderTop: '1px solid var(--line)' },
              },
                h('div', { style: { flex: '1 1 auto', minWidth: 0, fontSize: 12.5, lineHeight: 1.5 } },
                  browseEdit && browseEdit.id === it.id
                    ? h('input', {
                        className: 'roost-input',
                        style: { width: '100%', padding: '2px 8px', fontSize: 12 },
                        value: browseEdit.text,
                        onChange: (e) => setBrowseEdit({ ...browseEdit, text: e.target.value }),
                      })
                    : it.text,
                  h('div', { className: 'roost-muted', style: { fontSize: 10.5, marginTop: 2 } },
                    (it.kind === 'fact' ? (it.scope === 'chat' ? '本会话' : '跨群') : '日记')
                    + (it.kind === 'fact' ? ' · ' + ({ short: '临时', long: '长期', core: '永久' }[it.tier] || '长期') : '')
                    + (it.archived ? ' · 已失效' : '')
                    + (it.at ? ' · ' + new Date(it.at).toLocaleDateString('zh-CN') : '')),
                ),
                h('div', { style: { display: 'flex', gap: 4, flexShrink: 0 } },
                  browseEdit && browseEdit.id === it.id
                    ? [
                        h('button', {
                          key: 'save', type: 'button', className: 'roost-btn', disabled: browseBusy,
                          onClick: async () => {
                            const r = await post('/memory/fact', {
                              action: 'update', id: it.id, scope: it.scope,
                              chatId: mem?.chatId || '', text: browseEdit.text,
                            })
                            toast(r?.ok === false ? (r.message || '没改上') : '改了')
                            if (r?.ok) { setBrowseEdit(null); loadBrowse(); if (reload) reload() }
                          },
                        }, '存'),
                        h('button', { key: 'cancel', type: 'button', className: 'roost-btn', onClick: () => setBrowseEdit(null) }, '消'),
                      ]
                    : [
                        it.kind === 'fact'
                          ? h('button', {
                              key: 'edit', type: 'button', className: 'roost-btn',
                              onClick: () => setBrowseEdit({ id: it.id, text: it.text }),
                            }, '改')
                          : null,
                        h('button', {
                          key: 'del', type: 'button', className: 'roost-btn', disabled: browseBusy,
                          onClick: async () => {
                            const r = it.kind === 'fact'
                              ? await post('/memory/fact', { action: 'archive', id: it.id, scope: it.scope, chatId: mem?.chatId || '' })
                              : await post('/memory/node', { kind: 'episode', id: it.id, chatId: mem?.chatId || '' })
                            toast(r?.ok === false ? (r.message || '没删成') : (it.kind === 'fact' ? '已归档（可在星图恢复）' : '已作废'))
                            if (r?.ok) { loadBrowse(); if (reload) reload() }
                          },
                        }, it.kind === 'fact' ? '归档' : '作废'),
                      ],
                ),
              )),
              browse.hasMore
                ? h('button', { type: 'button', className: 'roost-btn', disabled: browseBusy, onClick: () => loadBrowse({ append: true }) },
                    browseBusy ? '翻…' : '加载更多')
                : null,
            ),
    ),

    /* ── 第一层：事实 ── */
    ),
    h('div', { className: 'roost-pane', style: { display: view === 'facts' ? '' : 'none' } },
    h(Sec, { n: '01', title: '事实', right: h('button', { type: 'button', className: 'roost-btn', onClick: reload }, '刷新') },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '跨群的事实她带去任何会话；本会话特有的只在这个会话提。串场就是从这条线漏出去的，所以要分开看。'
        + '后面那个 ×N 是权重：越常被提到越高，40 天没提会掉到 1；满 40 条时按「权重 × 时间」淘汰。'),
      /**
       * 出处自检。一个数字，但它是唯一能验「回查原文这条链通没通」的东西——
       * `eventIds` 是 ai-chat 下发的，代码里看着对不代表真机上真有值。
       */
      (() => {
        const ev = mem?.evidence
        if (!ev || ev.error || !ev.rows) return null
        return h('div', { className: 'roost-muted', style: { fontSize: 12, marginBottom: 8 } },
          ev.withIds
            ? `出处：最近 ${ev.rows} 条日记里 ${ev.withIds} 条带着事件 id，能回查到原文。`
            : `出处：最近 ${ev.rows} 条日记里一条事件 id 都没有 —— 出处只能记到时间（框架没开事件账本，或事件里没带 eventId）。`,
        )
      })(),
      /** A3 标签筛选：逗号分隔=全部命中；大小写不敏感，跟后端 matchTags 同口径 */
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 } },
        h('span', { className: 'roost-muted', style: { fontSize: 12, flexShrink: 0 } }, '按标签筛'),
        h('input', {
          className: 'roost-input', value: tagFilter,
          placeholder: '如 work, 重要（逗号=都要）',
          style: { flex: 1, minWidth: 0 },
          onChange: (e) => setTagFilter(e.target.value),
        }),
        tagFilter ? h('button', { type: 'button', className: 'roost-btn', onClick: () => setTagFilter('') }, '清') : null,
      ),
      h('div', { style: { marginBottom: 10 } },
        h('div', { className: 'roost-muted', style: { fontSize: 12, marginBottom: 4 } }, '通用（跨群）'),
        /**
         * C2：把「库存」和「平时注进去几条」的差额摊开。
         *
         * 之前这里只列事实，看起来就是"她全都记得"。实际平时只注
         * `inject.global`（6 条）+ `inject.chat`（3 条），deep 时才全量，
         * 而 deep 要等 `deepEvery` 轮。用户以为"存了就在用"，
         * 遇到"她怎么忘了"时第一反应只能是 bug。
         */
        mem?.inject
          ? h('div', { className: 'roost-note', style: { margin: '0 0 4px' } },
              `平时注 ${mem.inject.global} + ${mem.inject.chat} 条，库里共 ${(mem?.global || []).length} + ${(mem?.chat || []).length} 条（更深的那一层每 ${mem.inject.deepEvery || 15} 轮才全量给一次）`)
          : null,
        (mem?.global || []).some((f) => tagHit('global', f))
          ? h('div', { className: 'roost-list' },
              mem.global.filter((f) => tagHit('global', f)).map((f, i) => factRow('global', f, i)),
            )
          : h('div', { className: 'roost-empty' },
              tagFilter ? '没有带这些标签的跨群事实' : '还没有跨群记忆'),
      ),

      h('div', { style: { marginBottom: 10 } },
        h('div', { className: 'roost-muted', style: { fontSize: 12, marginBottom: 4 } },
          /**
           * 「本群特有」改成「本会话特有」。
           *
           * 这个会话可能是私聊——说「本群」就不准了。
           * 而且标题区已经把「（群）」「（私聊）」标出来了，这里再写一遍
           * 「群」会和上面的标签打架。
           */
          canChat ? `本会话特有 · ${sceneName}` : '本会话特有（还没有活跃会话，先聊一句才会有）'),
        (mem?.chat || []).some((f) => tagHit('chat', f))
          ? h('div', { className: 'roost-list' },
              mem.chat.filter((f) => tagHit('chat', f)).map((f, i) => factRow('chat', f, i)),
            )
          : h('div', { className: 'roost-empty' },
              tagFilter ? '没有带这些标签的本会话事实' : (canChat ? '这个群还没特有记忆' : '—')),
      ),

      /**
       * 历史：被后来的说法取代的条目。
       *
       * 默认折叠 —— 它们是噪声，不该跟「她现在记得的事」抢位置；
       * 但必须能查到、能删掉，否则就成了占着名额的隐形条目。
       */
      historyRows.length
        ? h('details', { style: { marginBottom: 10 } },
            h('summary', { className: 'roost-muted', style: { fontSize: 12, cursor: 'pointer' } },
              `历史 · ${historyRows.length} 条被后来的说法取代（不注入）`),
            h('div', { className: 'roost-list', style: { marginTop: 6 } },
              historyRows.slice(0, 20).map((x, i) =>
                h('div', { key: i, className: 'roost-item' },
                  h('span', {
                    className: 't',
                    style: { opacity: 0.6, textDecoration: 'line-through' },
                  }, x.text),
                  h('span', { className: 'roost-muted', style: { fontSize: 11, flexShrink: 0 } },
                    `${x.label} · ${ago(x.until)}起不再用`),
                  h(ConfirmLink, {
                    label: '删', confirmLabel: '确认删除',
                    onConfirm: async () => {
                      const r = await quick('memory.remove', x.text)
                      toast(r.message || '删了')
                      reload()
                    },
                  }),
                ),
              ),
            ),
          )
        : null,

      h('div', { style: { display: 'flex', gap: 8, marginTop: 4 } },
        h('input', {
          className: 'roost-input', placeholder: '手动记一条（关于他/她的事实）', value: fact,
          onChange: (e) => setFact(e.target.value),
          onKeyDown: (e) => { if (e.key === 'Enter') doAdd() },
          style: { flex: 1 },
        }),
        h(Dropdown, {
          className: 'roost-input', value: scope, onChange: (e) => setScope(e.target.value),
          style: { width: 92, flex: '0 0 92px' },
        },
          h('option', { value: 'global' }, '跨群'),
          h('option', { value: 'chat', disabled: !canChat }, '本会话'),
        ),
        h('button', { type: 'button', className: 'roost-primary', onClick: doAdd }, '记下'),
      ),
    ),

    /* ── 第二层：日记 ── */
    h(Sec, { n: '02', title: '日记', defaultOpen: false },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        jr?.stats
          ? `共 ${jr.stats.total} 条 · 非常重要 ${jr.stats.critical} · 重要 ${jr.stats.important} · 普通 ${jr.stats.normal} · 已压缩 ${jr.stats.compressed}`
          : '读不到日记',
        jr?.backend ? `（存储：${jr.backend}）` : '',
      ),

      h('div', { style: { display: 'flex', gap: 8, marginBottom: 10 } },
        h('input', {
          className: 'roost-input', placeholder: '搜一句（如「杭州」「电影」）', value: q,
          onChange: (e) => setQ(e.target.value),
          onKeyDown: (e) => { if (e.key === 'Enter') doSearch() },
          style: { flex: 1 },
        }),
        h('button', { type: 'button', className: 'roost-btn', onClick: doSearch }, '搜'),
      ),

      hits
        ? h('div', null,
            h('div', { className: 'roost-muted', style: { fontSize: 12, marginBottom: 4 } },
              hits.length ? `搜到 ${hits.length} 条` : '没搜到。可以换个说法，她平时检索也是这么试的。'),
            h('div', { className: 'roost-list roost-scroll' },
              hits.map((r) =>
                h('div', { key: r.id, className: 'roost-item' },
                  h('span', { className: 't' },
                    h('span', { className: 'd' }, dayOf(r.at) + ' '),
                    r.text,
                    r.why ? h('span', { className: 'd' }, ' · ' + r.why) : null,
                  ),
                  h(ConfirmLink, {
                    label: '忘', confirmLabel: '确认忘掉这一条',
                    onConfirm: async () => {
                      /**
                       * **按 id 删，不拿正文当关键词。**
                       *
                       * 以前这里是 `r.text.slice(0, 12)` 再交给服务端做关键词匹配，
                       * 而匹配走的是检索的覆盖率阈值（34% 就算命中）——
                       * 点「生日是三月五号」那条，会把「生日是三月六号」一起抹掉。
                       * 顺手把 chatId 也带上：不带的话服务端会退回「最近说话的会话」，
                       * 在别的会话里翻日记时会删到另一个群。
                       */
                      const res = await post('/journal', { id: r.id, chatId: mem?.chatId || '' })
                      toast(res.message || '忘掉了')
                      doSearch()
                      reload()
                    },
                  }),
                ),
              ),
            ),
          )
        : null,

      (jr?.digests || []).length
        ? h('div', { style: { marginTop: 12 } },
            h('div', { className: 'roost-muted', style: { fontSize: 12, marginBottom: 4 } }, '每天的摘要（巩固产出）'),
            h('div', { className: 'roost-list' },
              jr.digests.map((d, i) =>
                h('div', { key: i, className: 'roost-item' },
                  h('span', { className: 't' }, d.text),
                  h('span', { className: 'd' }, d.day || dayOf(d.at)),
                ),
              ),
            ),
          )
        : null,

      (jr?.top || []).length
        ? h('div', { style: { marginTop: 12 } },
            h('div', { className: 'roost-muted', style: { fontSize: 12, marginBottom: 4 } },
              '记得最深的（重要性 × 时间衰减 + 被搜到的次数）'),
            h('div', { className: 'roost-list' },
              jr.top.map((r) =>
                h('div', { key: r.id, className: 'roost-item' },
                  h('span', { className: 't' }, r.text),
                  h('span', { className: 'd' }, `${r.level} · ${dayOf(r.at)}`),
                ),
              ),
            ),
          )
        : null,

      h('div', { style: { marginTop: 12, display: 'flex', gap: 8 } },
        h('button', {
          type: 'button', className: 'roost-btn', disabled: busy,
          onClick: async () => {
            const r = await post('/consolidate', {})
            toast(r.ok ? `巩固完成：压缩 ${r.compressed} 条、三元组 ${r.triples} 个、撤销 ${r.revoked || 0} 条` : (r.reason || r.message || '没跑成'))
            reload()
          },
        }, '手动跑一次巩固'),
        /**
         * 待整理进度：判据与定时器同源（那天那个会话有没有摘要行），
         * 所以面板说"还剩 3 天"就是定时器真会去跑的那几天，不会自说自话。
         */
        h('button', {
          type: 'button', className: 'roost-btn',
          onClick: async () => {
            const r = await get('/memory/backlog')
            if (r?.ok === false) return toast(r.message || '读不到待整理进度')
            /**
             * C2：补过几批的会话要说出「已经补了多少」。
             * 只说"还剩 300 条"，用户会以为它一直没干活；说成
             * "已补 240 / 还剩 60"才看得出是在往前推。
             */
            const partly = (r.items || []).filter((x) => x.processed > 0)
            const tail = partly.length
              ? `；其中 ${partly.length} 个已补过（${partly.slice(0, 2).map((x) => `${x.processed}/${x.total}`).join('、')}）`
              : ''
            toast(r.pending
              ? `还有 ${r.pending} 个「天 × 会话」没整理完（还剩 ${r.rows} 条日记，最早 ${r.oldest}${tail}）`
              : `最近 ${r.scannedDays} 天都整理完了`)
          },
        }, '看还有多少没整理'),
        h('div', { className: 'roost-note', style: { margin: 0, alignSelf: 'center' } },
          '平时每天凌晨自动跑（错过会补）'),
      ),
    ),

    /* ── 她自己写下的（B-lite） ── */
    (mem?.self?.notes || []).length
      ? h(Sec, { n: '02b', title: '她自己写下的', defaultOpen: false },
          h('div', { className: 'roost-note', style: { marginTop: 0 } },
            '这些是她每天写给自己的。勾了「算数」的那几条，新会话开场会当成「你答应过自己的」带上；没勾的只是她的自言自语，不进提示词。'),
          h('div', { className: 'roost-list' },
            mem.self.notes.slice().reverse().map((n2) =>
              h('div', { key: n2.day, className: 'roost-item' },
                h('span', { className: 't' }, n2.text),
                h('span', { className: 'd' }, `${n2.day}${n2.kept ? ' · 算数' : ''}`),
                h('button', {
                  type: 'button', className: 'roost-btn',
                  onClick: async () => {
                    const r = await quick('self.keep', { day: n2.day, text: n2.text, on: !n2.kept })
                    toast(r?.message || (r?.ok ? '改了' : '没改成'), r?.ok === false ? 'err' : 'ok')
                    if (r?.ok !== false) reload()
                  },
                }, n2.kept ? '取消' : '算数'),
              ),
            ),
          ),
        )
      : null,


    /* ── 第三层：图谱 ── */
    h(Sec, { n: '03', title: '她知道的关系', defaultOpen: false },
      gp?.stats?.enabled === false
        ? h('div', { className: 'roost-empty' }, '图谱没启用（当前 Node 没有 node:sqlite）')
        : h('div', null,
            gp?.stats
              ? h('div', { className: 'roost-muted', style: { fontSize: 12, marginBottom: 6 } },
                  `${gp.stats.entities} 个实体 · ${gp.stats.edges} 条现在成立 · ${gp.stats.ended || 0} 条已结束 · ${gp.stats.episodes} 段原始记录`)
              : null,
            (gp?.edges || []).length
              ? h('div', { className: 'roost-list' },
                  gp.edges.map((e) => [
                    /**
                     * 每条关系返回**两个元素**（行 + 可选的确认块），
                     * 而不是包一层 div。
                     *
                     * 包一层会破坏 `.roost-list > .roost-item` 的相邻关系：
                     * 每个 item 都成了自己容器里的 `:first-child`，
                     * `border-top: none` 全部命中，行与行之间的分隔线消失。
                     * React 会摊平嵌套数组，所以直接返回数组最省事。
                     */
                    h('div', { key: e.id, className: 'roost-item' },
                      h('span', { className: 't' }, `${e.src} —${e.rel}→ ${e.dst}`),
                      h('span', { className: 'd', style: { display: 'flex', alignItems: 'center', gap: 8 } },
                        dayOf(e.from),
                        h('button', {
                          type: 'button',
                          className: 'roost-btn',
                          title: '删掉这条关系',
                          onClick: () => setDelEdge(delEdge?.id === e.id ? null : e),
                        }, '删'),
                      ),
                    ),
                    delEdge?.id === e.id
                      ? h('div', { key: `${e.id}-confirm` }, edgeConfirm(e))
                      : null,
                  ]),
                )
              : h('div', { className: 'roost-empty' }, '还没有关系。聊得多了巩固时会自己抽出来。'),

            (gp?.suppressed || []).length
              ? h('details', { style: { marginTop: 10 } },
                  h('summary', { className: 'roost-muted', style: { fontSize: 12, cursor: 'pointer' } },
                    `删过的，不会再记（${gp.suppressed.length}）`),
                  h('div', { className: 'roost-list', style: { marginTop: 6 } },
                    gp.suppressed.slice(0, 12).map((s) =>
                      h('div', { key: s.id, className: 'roost-item' },
                        h('span', { className: 't' }, `${s.src} —${s.rel}→ ${s.dst}`),
                        h('span', { className: 'd', style: { display: 'flex', alignItems: 'center', gap: 8 } },
                          s.chatId ? '只在这个会话' : '所有会话',
                          h('button', {
                            type: 'button', className: 'roost-btn', disabled: busy,
                            title: '撤销之后，下次巩固会重新记这条',
                            onClick: async () => {
                              const r = await quick('graph.unsuppress', { id: s.id })
                              toast(r.message || (r.ok === false ? '没撤掉' : '撤销了'))
                              reload()
                            },
                          }, '撤销'),
                        ),
                      ),
                    ),
                  ),
                )
              : null,
            (gp?.ended || []).length
              ? h('details', { style: { marginTop: 10 } },
                  h('summary', { className: 'roost-muted', style: { fontSize: 12, cursor: 'pointer' } },
                    `以前成立、现在不成立的（${gp.ended.length}）`),
                  h('div', { className: 'roost-list', style: { marginTop: 6 } },
                    gp.ended.slice(0, 12).map((e) =>
                      h('div', { key: e.id, className: 'roost-item' },
                        h('span', { className: 't' }, `${e.src} —${e.rel}→ ${e.dst}`),
                        h('span', { className: 'd' }, `${dayOf(e.from)} → ${dayOf(e.to)}`),
                      ),
                    ),
                  ),
                )
              : null,
            h('div', { className: 'roost-note' },
              '「现在成立」和「以前成立」分开存：她说“我搬到上海了”，杭州那条不会被删，只标上结束时间。'),
          ),
    ),

    /**
     * 一次性迁移：记忆以前放在 ai-chat 的 storage 里，4.0 之后搬到这里。
     *
     * 原来它塞在「清空与迁移」那节里，跟「清空本群记忆」这种不可逆的
     * 危险操作摆在一起——一个是加法一个是减法，混在一处容易误点。
     * 现在单开一节放在危险区之前，并且默认折叠。
     */
    ),
    h('div', { className: 'roost-pane', style: { display: view === 'data' ? '' : 'none' } },
    h(Sec, { n: '04', title: '从旧版导入' },
      h('details', null,
        h('summary', { className: 'roost-muted', style: { fontSize: 12, cursor: 'pointer' } },
          '只有从 ai-chat 4.0 之前升级上来的才用得上'),
        h('div', { style: { marginTop: 8 } },
          h('div', { className: 'roost-note', style: { marginBottom: 8 } },
            '记忆以前存在 ai-chat 的 storage 里。这条会把那份搬过来，重复点不会重复导。'),
          h('button', {
            type: 'button', className: 'roost-btn',
            onClick: async () => {
              const r = await post('/memory/import', {})
              const imported = r.imported ?? 0
              const masked = Number(r.masked) || 0
              toast(r.ok === false ? (r.message || '没导成') : (masked > 0 ? `导进来 ${imported} 条（其中 ${masked} 条已脱敏）` : `导进来 ${imported} 条`))
              reload()
            },
          }, '导入旧版记忆'),
        ),
      ),
    ),

    /**
     * 2.7：下面这三块（熟人档案 / 经历 / 备份）没有编号、也不是 Sec，
     * 夹在「04 从旧版导入」和「05 召回记录」之间，看着像页面少渲染了一截。
     * 现在收进**一行折叠入口**，2.3 的「人物」「备份」页是正门。
     *
     * 内容一块不删：details 的 children 照常渲染（和 Sec 的折叠一样，
     * 只由浏览器收起），清单、按钮、清空操作、折叠状态全都在，
     * 「只增不减」的控件计数也不变。
     */
    h('details', null,
      h('summary', { className: 'roost-muted', style: { fontSize: 12, cursor: 'pointer' } },
        '熟人档案 / 经历 / 备份已经搬到「人物」「备份」页，这里仍保留原样（点开查看）'),
      h('div', { className: 'roost-note', style: { margin: '8px 0' } },
        '并列入口，不是搬家：两页看的是同一份数据，任一边改了都刷新同一处。',
        h('button', {
          type: 'button', className: 'roost-btn', style: { marginLeft: 8 },
          onClick: () => { if (setTab) setTab('people') },
        }, '去人物页'),
        h('button', {
          type: 'button', className: 'roost-btn', style: { marginLeft: 8 },
          onClick: () => { if (setTab) setTab('backup') },
        }, '去备份页'),
      ),

    /* D7 人物小档案：只读 + 独立清空。跨群档案，不随「清空本会话记忆」抹掉 */
    h('div', { className: 'cap-group' },
      h('div', { className: 'cap-group-t' }, '熟人小档案'),
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '每天凌晨从聊天里攒一小段印象和相处建议，跨群共用；同一天里不改提示词。开关关着也能在这儿查看和清空已有的。'),
      (mem?.profiles || []).length
        ? h('div', { style: { display: 'grid', gap: 4, marginBottom: 8 } },
            (mem.profiles || []).map((p, i) => h('div', { key: i, className: 'roost-note' },
              '· ' + p.name + '：' + (p.impression || '') + (p.tips ? `（相处：${p.tips}）` : '') + (p.dislikes ? `（别踩：${p.dislikes}）` : ''))))
        : h('div', { className: 'roost-note', style: { marginBottom: 8 } }, '还没写过人物档案。'),
      h(ConfirmLink, {
        label: '清空人物档案', confirmLabel: '确认清空档案',
        onConfirm: async () => {
          const r = await quick('profiles.clear')
          toast(r.message || '清了')
          reload()
        },
      }),
    ),

    /* D8 经历层：只读 + 独立清空。放在危险区之前，别让「查看」混进不可逆操作 */
    h('div', { className: 'cap-group' },
      h('div', { className: 'cap-group-t' }, '她最近做过的事（24 小时）'),
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '只记动作、不记说过的话；过期自动删。开关关着也能在这儿查看和清空已有的。'),
      (mem?.events || []).length
        ? h('div', { style: { display: 'grid', gap: 4, marginBottom: 8 } },
            (mem.events || []).map((e, i) => h('div', { key: i, className: 'roost-note' },
              '· ' + new Date(e.at).toLocaleString('zh-CN', {
                month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
              }) + ' ' + e.where + ' ' + e.label + (e.count > 1 ? `（${e.count} 次）` : ''))))
        : h('div', { className: 'roost-note', style: { marginBottom: 8 } }, '最近没记下什么。'),
      h(ConfirmLink, {
        label: '清空这些经历', confirmLabel: '确认清空经历',
        onConfirm: async () => {
          const r = await quick('events.clear')
          toast(r.message || '清了')
          reload()
        },
      }),
    ),

    /* E4 备份：导出 + 只读清单 + 行级还原。放在危险区之前，别跟不可逆操作混在一起 */
    h('div', { className: 'cap-group' },
      h('div', { className: 'cap-group-t' }, '备份与恢复'),
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '导出会打包配置、记忆、日记、图谱、人格等；SQLite 用一致性快照，运行中导出也安全。'
        + '⚠ 包里含 config.json（里面有密钥），别外传。'
        + '导入/整包恢复在「备份」页第 01 节：只用 .restore/ 暂存，**下次启动 DSH 才生效**，'
        + '所以这里不放第二颗按钮（两处入口走出两条逻辑）。'),
      mem?.restorePending
        ? h('div', { className: 'roost-note', style: { marginBottom: 8 } },
            `有一份整包恢复等着下次启动生效（${mem.restorePending.files} 个文件，${mem.restorePending.createdAt || ''}）。`,
            h('button', {
              type: 'button', className: 'roost-btn', style: { marginLeft: 8 },
              onClick: async () => {
                const r = await quick('backup.cancelRestore')
                toast(r.message || '已取消')
                reload()
              },
            }, '取消这次恢复'))
        : null,
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 } },
        h('button', {
          type: 'button', className: 'roost-primary',
          /** 和备份页共用一份，别让两处按钮走出两条逻辑 */
          onClick: () => downloadBackupZip(toast, reload),
        }, '导出备份（zip）'),
      ),
      (mem?.backups || []).length
        ? h('div', { style: { display: 'grid', gap: 4 } },
            (mem.backups || []).slice(0, 8).map((b, i) => h('div', {
              key: i, className: 'roost-note',
              style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: 0 },
            },
              '· ' + new Date(b.at).toLocaleString('zh-CN', {
                month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
              }) + ' ' + b.label + ' · ' + (b.bytes / 1024).toFixed(1) + ' KB',
              b.kind === 'retention'
                ? h(ConfirmLink, {
                    label: '还原这一份', confirmLabel: '确认还原这些原文',
                    onConfirm: async () => {
                      const r = await quick('backup.restoreRetention', { name: b.name })
                      toast(r.message || '还原了')
                      reload()
                    },
                  })
                : null,
            )))
        : h('div', { className: 'roost-note', style: { margin: 0 } }, '还没有备份。'),
    ),
    ),

    /** 3.3/3.4：召回预览 + 参数。检索路径和轮次注入是同一个（host 的 recallFor），
     *  预览不写召回日志、不计 access_count —— 试一下不等于被想起 */
    h(Sec, { n: '05', title: '召回预览与参数' },
      h('div', { className: 'roost-note', style: { marginTop: 0 } },
        '输入一句话，看真实召回会命中什么、为什么命中。这是预演：不计入「被想起」，不影响排序。'),
      /** 3.4 status：对齐对面 vector/status，解决"开关开了没生效却不知道" */
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 6 } },
        h('button', { type: 'button', className: 'roost-btn', onClick: loadVecStatus }, '看向量/重排状态'),
        vecStatus?.err
          ? h('span', { style: { color: 'var(--bad)', fontSize: 11.5 } }, vecStatus.err)
          : vecStatus
            ? h('span', { className: 'roost-muted', style: { fontSize: 11.5 } },
                vecStatus.summary
                + (vecStatus.rerank?.mode !== 'off' ? ` · 重排：${vecStatus.rerank.mode === 'local' ? '本地模型' : '规则'}` : '')
                + ` · 索引 ${vecStatus.vector?.indexed ?? 0}/${vecStatus.vector?.total ?? 0}`,
                ...(vecStatus.warnings || []).map((w, i) => h('div', { key: i, style: { color: 'var(--warn, #d9a441)', fontSize: 11.5 } }, '⚠ ' + w)))
            : null),
      h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 } },
        h('button', {
          type: 'button', className: 'roost-btn', disabled: vecOp?.busy,
          title: '真发一条短文本到向量模型，看维度与耗时；不写进索引',
          onClick: () => doVecOp('memory.vector.test'),
        }, vecOp?.busy && vecOp.op === 'memory.vector.test' ? '测试中…' : '测试向量'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: vecOp?.busy,
          title: '按当前模型指纹重新补算日记向量；只改向量列，不改正文/联想',
          onClick: () => doVecOp('memory.vector.rebuild'),
        }, vecOp?.busy && vecOp.op === 'memory.vector.rebuild' ? '重建中…' : '重建索引'),
        vecOp?.result && !vecOp.result.ok
          ? h('span', { style: { color: 'var(--bad)', fontSize: 11.5 } }, vecOp.result.message || '失败')
          : null),
      /**
       * 重排候选（Reranker）：默认关。配了向量就按语义相似度重排，
       * 没配就按「关键词命中 + 新鲜度」确定性重排。开关放这里，
       * 是因为它改的正是「召回顺序」。
       */
      h('label', {
        style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, marginTop: 8 },
        title: '关着时召回顺序与升级前完全一致',
      },
        h('input', {
          type: 'checkbox',
          checked: config?.recall?.rerank?.enabled === true,
          disabled: Boolean(busy) || !saveCfg,
          onChange: async (e) => {
            const on = Boolean(e.target.checked)
            const r = await saveCfg({
              recall: { rerank: { ...(config?.recall?.rerank || {}), enabled: on } },
            })
            toast(r?.ok === false ? (r.message || '没存上') : (on ? '重排已开，下一轮生效' : '重排已关'))
          },
        }),
        '重排候选（默认关：配了向量走向量，否则按关键词 + 新鲜度）'),
      /** 本地 ONNX 开关：模型装好后在这里开，不开就是零影响（默认关） */
      h('label', {
        style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, marginTop: 6 },
        title: '要先在「功能包 → 本地智能」装好 e5-small 模型；装好不开也不影响任何行为',
      },
        h('input', {
          type: 'checkbox',
          checked: config?.memory?.embeddingLocal === true,
          disabled: Boolean(busy) || !saveCfg,
          onChange: async (e) => {
            const on = Boolean(e.target.checked)
            const r = await saveCfg({ memory: { ...(config?.memory || {}), embeddingLocal: on } })
            toast(r?.ok === false ? (r.message || '没存上') : (on ? '本地向量已开，下一轮生效' : '本地向量已关'))
          },
        }),
        '本地向量（装好 e5-small 后开，不用外部 API）'),
      h('label', {
        style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, marginTop: 6 },
        title: '要先在「功能包 → 本地智能」装好 hs-rerank-1 模型；优先于向量重排',
      },
        h('input', {
          type: 'checkbox',
          checked: config?.recall?.rerank?.useLocal === true,
          disabled: Boolean(busy) || !saveCfg,
          onChange: async (e) => {
            const on = Boolean(e.target.checked)
            const r = await saveCfg({
              recall: { rerank: { ...(config?.recall?.rerank || {}), useLocal: on } },
            })
            toast(r?.ok === false ? (r.message || '没存上') : (on ? '本地重排已开，下一轮生效' : '本地重排已关'))
          },
        }),
        '本地重排（装好 hs-rerank-1 后开，比向量准）'),
      h('label', {
        style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, marginTop: 6 },
        title: '顺着命中事实的邻接边再带几条；默认 3，0 = 不带',
      },
        '邻接联想',
        h('input', {
          className: 'roost-input', type: 'number', min: 0, max: 20, style: { width: 54 },
          value: config?.recall?.adjacentLimit ?? 3,
          disabled: !saveCfg || Boolean(busy),
          onChange: (e) => {
            const n = Number(e.target.value)
            if (!Number.isFinite(n)) return toast('邻接联想填 0–20')
            saveCfg({
              recall: {
                ...(config?.recall || {}),
                adjacentLimit: Math.min(20, Math.max(0, Math.round(n))),
              },
            })
          },
        }), '条'),
      h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
        h('input', {
          className: 'roost-input', style: { flex: '1 1 260px' },
          placeholder: `比如「上次说的那个约定」${mem?.chatId ? '（在本会话里试）' : ''}`,
          value: pvText, onChange: (e) => setPvText(e.target.value),
          onKeyDown: (e) => { if (e.key === 'Enter') runPreview() },
        }),
        h('button', { type: 'button', className: 'roost-primary', disabled: pvBusy || busy, onClick: runPreview },
          pvBusy ? '检索中…' : '试一句'),
      ),
      pvResult?.err
        ? h('div', { className: 'roost-empty', style: { color: 'var(--bad)', marginTop: 8 } }, pvResult.err)
        : pvResult
          ? h('div', { style: { marginTop: 8 } },
              pvResult.note ? h('div', { className: 'roost-note' }, pvResult.note) : null,
              pvResult.temporal
                ? h('div', { className: 'roost-note' },
                    `时间定位：认出「${pvResult.temporal.label}」`
                    + `（${new Date(pvResult.temporal.from).toLocaleDateString('zh-CN')}`
                    + ` ~ ${new Date(pvResult.temporal.to).toLocaleDateString('zh-CN')}），只在这个范围里找。`)
                : null,
              (pvResult.entities || []).length
                ? h('div', { className: 'roost-note' }, '这一句点到的实体：' + pvResult.entities.join('、'))
                : null,
              (pvResult.hits || []).length
                ? pvResult.hits.map((x, i) => {
                    /** 结构化投影（对齐对面 assoc/preview）：直接 / 经谁联想一跳 */
                    const p = pvResult.projection?.items?.[i]
                    return h('div', { key: x.rank, className: 'roost-item' },
                      h('span', { className: 'd' },
                        `#${x.rank} · ${x.when || '—'} · ${x.level || ''}`
                        + (p?.hop ? ` · ${p.hop} 跳联想（经「${p.via}」）` : p ? ' · 直接命中' : '')),
                      h('span', { className: 't' }, x.text || '—'),
                      h('span', { className: 'd' }, (x.why || '未标原因') + (Number.isFinite(x.score) ? ` · 分 ${x.score.toFixed(4)}` : '')))
                  })
                : h('div', { className: 'roost-empty' }, '没命中。换个说法再试，或检查下面的参数。'),
              pvResult.projection?.counts
                ? h('div', { className: 'roost-muted', style: { fontSize: 11.5, marginTop: 4 } },
                    `直接命中 ${pvResult.projection.counts.direct} 条 · 一跳 ${pvResult.projection.counts.hop1} 条`
                    + ` · 二跳 ${pvResult.projection.counts.hop2 || 0} 条（二跳=实体邻接联想，需开「关系联想」；最多两跳，不编造三跳）`)
                : null,
            )
          : null,
      h('div', { className: 'roost-note', style: { marginTop: 12 } },
        '召回参数（默认就是原来的写死值；调坏了点「恢复默认」就回去）：'),
      h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 6 } },
        rcRow('perPath', '每路取几条', '关键词/向量各取多少条进 RRF 融合'),
        rcRow('entityLimit', '实体上限', '参与联想的实体最多几个'),
        rcRow('linkLimit', '每实体联想几条', '一个实体最多拉几条相关日记'),
        rcRow('residentMax', '平时预算(字)', '非深度重注时的记忆注入上限'),
        rcRow('deepMax', '深度预算(字)', '每 N 轮全量重注的上限'),
        rcRow('dynMax', '易变段预算(字)', '拼在用户消息里的动态段上限'),
      ),
      h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
        h('button', {
          type: 'button', className: 'roost-primary', disabled: !saveCfg || rcDraft === null,
          onClick: () => {
            const patch = {}
            for (const k of Object.keys(RECALL_DEFAULTS)) {
              const v = Number(rcVal(k))
              if (!(v > 0)) return toast('参数得是正数')
              patch[k] = v
            }
            putRecall(patch)
          },
        }, '保存'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: !saveCfg,
          onClick: () => putRecall({ ...RECALL_DEFAULTS }),
        }, '恢复默认'),
      ),
    ),

    h(Sec, { n: '06', title: '召回记录', defaultOpen: false, right: h('button', {
      type: 'button', className: 'roost-btn', onClick: loadRecall,
    }, '刷新') },
      recallErr
        ? h('div', { className: 'roost-empty', style: { color: 'var(--bad)' } }, recallErr)
        : recallRows === null
          ? h('div', { className: 'roost-empty' }, '读取中…')
          : recallRows.length === 0
            ? h('div', { className: 'roost-empty' }, '还没有召回记录')
            : h('div', { className: 'roost-list roost-scroll', style: { maxHeight: 220 } },
                recallRows.map((x, i) =>
                  h('div', { key: i, className: 'roost-item' },
                    h('span', { className: 'd' }, x.at ? ago(x.at) : (x.time || '')),
                    h('span', { className: 't' }, `命中 ${x.shown ?? 0} 条 · ${x.chatId || '—'}`),
                    h('span', { className: 'd' },
                      ` 查询 ${x.queryLen ?? 0} 字${x.shortPhrase ? ' · 短句' : ''}${x.usedPrev ? ' · 沿用上轮' : ''}`),
                  ))),
    ),

    /* 危险区放最后 */
    h(Sec, { n: '07', title: '清空' },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '「清空」抹掉事实和日记正文，行还留着（时间线不断）；'
        + '「彻底删除」连行一起删，磁盘上的旧页十分钟内自动压掉。两者都不可恢复。'),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h(ConfirmLink, {
          label: '清空本会话记忆', confirmLabel: '确认清空本会话',
          onConfirm: async () => {
            const r = await quick('memory.clear')
            // §5.6：扩展记忆不属会话，默认不动 —— 必须当场说清楚，否则用户以为一起清了。
            toast([r.message || '清了', r.extMemory?.message].filter(Boolean).join('。'))
            reload()
          },
        }),
        /**
         * 第二档：**连行一起删**。
         *
         * 和「清空」的区别是时间线：清空之后库里还留着「这天有过东西」，
         * 彻底删除之后什么都没有了。用户要「这些记录不许存在」时用这个。
         * 确认文案要写明差别，否则两个按钮看起来一样、点错不可逆。
         */
        h(ConfirmLink, {
          label: '彻底删除本会话', confirmLabel: '确认彻底删除（行也不留）',
          onConfirm: async () => {
            const r = await quick('memory.purge')
            toast([r.message || '删了', r.extMemory?.message].filter(Boolean).join('。'))
            reload()
          },
        }),
        h(ConfirmLink, {
          label: '清空跨群记忆', confirmLabel: '确认清空跨群',
          onConfirm: async () => {
            const r = await quick('memory.clearGlobal')
            toast([r.message || '清了', r.extMemory?.message].filter(Boolean).join('。'))
            reload()
          },
        }),
        /**
         * 自述不跟上面三个走：它是跨群汇总的一份，
         * 按会话清既清不干净又会误伤别的群，所以单独一个按钮。
         */
        h(ConfirmLink, {
          label: '重置自我叙述', confirmLabel: '确认重置（她的自述全部清掉）',
          onConfirm: async () => {
            const r = await quick('self.clear')
            toast(r.message || '重置了')
            reload()
          },
        }),
      ),
    ),
    ),
  )

  function doAdd() {
    const text = fact.trim()
    if (!text) return
    /**
     * 没有会话时选「本群」= 写进空 chatId 那层。
     * 后端 `memory.add` 拿不到 chatId 会返回 false，但接口照样回 ok，
     * 于是界面提示「记下了」、实际什么都没存（0.8.1 修过同一个坑）。
     * 这里先拦住，并且说清该记到哪。
     */
    if (scope === 'chat' && !canChat) {
      toast('还没有会话进来，先记到「跨群」')
      return
    }
    const body: any = { fact: text, scope }
    if (scope === 'chat') body.chatId = mem.chatId
    post('/memory/add', body).then((r) => {
      toast(r.ok === false ? (r.message || '没记上') : scope === 'chat' ? '记进这个会话了' : '记进跨群了')
      if (r.ok !== false) { setFact(''); reload() }
    })
  }
}

export { MemoryTab }
