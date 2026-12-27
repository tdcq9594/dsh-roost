import { h, useEffect, useRef, useState } from './runtime.mjs'
import { get, getPath, post, secretNames, setPath } from './requests.mjs'
import { Dropdown, Sec } from './controls.mjs'
import { ConfirmModal, Switch } from './dialogs.mjs'

/**
 * 语音合成（TTS）设置卡片。
 *
 * 为什么不再让用户去「配置全文」里手改 JSON：`tts` 段有十几个字段，
 * 其中一半只在某个 provider 下才有意义。手改的代价是拼错一个键就静默失效
 * （`pruneTo` 会把它裁掉），用户只会看到「开了但没声音」。
 *
 * 状态一律问服务端（`/tts-status`）：必填项判定、本地引擎和模型在不在，
 * 都只有 `src/tts.js` 说了算。前端自己算一份必然漂移。
 */
function TtsCard({ config, saveCfg, toast, reload }) {
  const cfgTts = config?.tts || {}
  const cfgJson = JSON.stringify(cfgTts)
  const [st, setSt] = useState(null)
  const [draft, setDraft] = useState(cfgTts)
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  /** 正在点「一键安装」的那一下，防止连点两次 */
  const [installing, setInstalling] = useState(false)

  const loadStatus = async () => {
    const r = await get('/tts-status')
    setSt(r.ok === false ? null : r)
  }
  useEffect(() => { loadStatus() }, [])
  /**
   * 安装中每秒刷一次。
   *
   * 只在**真的在装**的时候轮询：平时这个页面不需要高频请求，
   * 而安装是几十 MB 的下载，用户要看到数字在动。
   */
  const installRunning = st?.install?.running === true
  useEffect(() => {
    if (!installRunning) return undefined
    const timer = setInterval(loadStatus, 1000)
    return () => clearInterval(timer)
  }, [installRunning])

  /** GPT-SoVITS 的进程状态（来自 `/tts-status` 的 `gpt` 字段） */
  const [probeInfo, setProbeInfo] = useState(null)
  const gptPhase = st?.gpt?.phase || 'idle'
  const gptStarting = gptPhase === 'starting'
  const gptRunning = gptPhase === 'running'

  /** 启动中每秒刷一次：加载模型要一两分钟，用户得看见它在动 */
  useEffect(() => {
    if (!gptStarting) return undefined
    const timer = setInterval(loadStatus, 1000)
    return () => clearInterval(timer)
  }, [gptStarting])

  /**
   * 从「启动中」翻到「运行中」的那一刻刷新配置。
   *
   * 地址和路由是**后端**在就绪回调里写进配置的，前端手里的 config 还是旧的；
   * 不刷一下，用户会看到「服务在跑，但地址栏还是空的」。
   */
  const prevGptPhase = useRef('')
  useEffect(() => {
    if (prevGptPhase.current === 'starting' && gptPhase === 'running') {
      toast('已启动，地址和路由已自动填好')
      reload?.()
    }
    prevGptPhase.current = gptPhase
  }, [gptPhase])

  const gptStatusText = (() => {
    const g = st?.gpt
    if (!g || g.phase === 'idle') return ''
    if (g.phase === 'starting') return `启动中… 端口 ${g.port || '待定'}，加载模型要一两分钟`
    if (g.phase === 'running') {
      /** 把「实际生效的角色」摆出来——切换失败时它和用户选的不是同一个 */
      return `运行中：${g.baseUrl}（pid ${g.pid}）`
        + (g.activeModel ? ` · 实际生效角色「${g.activeModel}」` : '')
    }
    if (g.phase === 'stopped') return '已停止'
    if (g.phase === 'error') return '启动失败：' + (g.error || '未知原因')
    return ''
  })()
  /** 权重没切过去：服务能出声但音色不对，必须单独用醒目的一行说出来 */
  const gptWarning = String(st?.gpt?.warning || '')
  /** 外部配置变了（比如刚在配置全文里保存）：没动过草稿就跟上 */
  useEffect(() => {
    if (dirty) return
    setDraft(JSON.parse(cfgJson))
  }, [cfgJson, dirty])

  const v = (path, fallback: string | number = '') => {
    const got = getPath(draft || {}, path)
    return got === undefined || got === null ? fallback : got
  }
  const put = (path, value) => {
    setDraft((d) => setPath(d || {}, path, value))
    setDirty(true)
  }

  const provider = v('provider', 'openai')
  /**
   * MiMo 的音色下拉要**保住手填值**。
   *
   * `voiceclone` 模型允许填音频样本、也允许填清单外的新音色；直接把
   * `mimo.voice` 硬设成清单里的第一项，用户手填的值会在下一次渲染时
   * 被下拉框悄悄改掉。
   */
  const mimoVoice = String(v('mimo.voice') || 'mimo_default')
  /**
   * 用对象而不是「值 + 文字」的二元数组。
   *
   * 设置页那段「各段是干什么的」的清单是靠正则从 `JSON_SECTIONS` 里读出来的，
   * 它扫的是 `JSON_SECTIONS` 到 `ConfigTab` 之间的所有二元数组字面量。
   * 这里再写一堆，会把 `v1` / `v2` 这类取值混进「配置段」里，
   * 让对齐测试误报。对象写法没有这个歧义。
   */
  const PROVIDERS = [
    { id: 'auto', label: '自动（先微软朗读，不行用 Windows 声音）', desc: '不用挑，先在线后本地', icon: '✨' },
    { id: 'edge', label: '微软 edge-tts', desc: '在线，音色自然（免 Key）', icon: '🌐' },
    { id: 'sherpa', label: '本地模型', desc: '离线可装，不联网、不花钱', icon: '📦' },
    { id: 'gpt-sovits', label: '本地 GPT-SoVITS', desc: '用自己准备的录音定音色', icon: '🎙' },
    { id: 'cosyvoice', label: '本地 CosyVoice', desc: '自己部署的 CosyVoice 服务，可克隆音色', icon: '🗣️' },
    { id: 'volcano', label: '豆包语音（火山）', desc: '只填 API Key，选个音色就行', icon: '🔥' },
    { id: 'fish-free', label: 'Fish Audio', desc: 'S2.1 Pro Free，可选音色', icon: '🐟' },
    { id: 'breeze', label: 'Breeze 语音', desc: '云端或自建，填 Key + 音色 id', icon: '🌬' },
    { id: 'minimax', label: 'MiniMax 语音', desc: '在线，音色多，支持情绪', icon: '🎭' },
    { id: 'openai', label: '其他 HTTP 接口', desc: 'OpenAI 兼容 /audio/speech', icon: '🔌' },
    { id: 'mimo', label: '小米 MiMo', desc: 'chat/completions 出音频', icon: '💡' },
    { id: 'windows', label: 'Windows 自带', desc: '离线可用，机械感重一些', icon: '🖥' },
  ]
  /**
   * GPT-SoVITS 语种选项：对齐扩展「语音回复」。
   * 老配置存的是「中文 / 日语」这类中文词，下拉值统一折算成 API 码，
   * 但**不改草稿里已有的值**——保存时原样交回服务端，langCode() 两边都认。
   */
  const GPT_LANGS = [
    { id: 'zh', label: '中文' },
    { id: 'ja', label: '日语' },
    { id: 'en', label: '英语' },
    { id: 'auto', label: '自动识别' },
    { id: 'yue', label: '粤语' },
    { id: 'ko', label: '韩语' },
  ]
  const GPT_LANG_ALIAS = { 中文: 'zh', 汉语: 'zh', 普通话: 'zh', 日文: 'ja', 日语: 'ja', 英文: 'en', 英语: 'en', 自动: 'auto', 粤语: 'yue', 韩语: 'ko' }
  const gptLang = (x) => GPT_LANG_ALIAS[String(x ?? '').trim()] || String(x ?? 'zh')
  const langSelect = (label, path, opts: any = {}) =>
    h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, flex: opts.flex || '1 1 200px' } },
      h('span', { className: 'roost-note', style: { margin: 0 } }, label),
      h(Dropdown, {
        className: 'roost-input',
        value: gptLang(v(path, 'zh')),
        onChange: (e) => put(path, e.target.value),
      }, GPT_LANGS.map((o) => h('option', { key: o.id, value: o.id }, o.label))),
    )
  /** 卡片右上角图钉：置顶存本地偏好，不进配置草稿（切声音不丢置顶） */
  const PIN_KEY = 'roost.tts.pinnedProviders'
  const [pins, setPins] = useState(() => {
    try {
      const v = JSON.parse(localStorage.getItem(PIN_KEY) || '[]')
      return Array.isArray(v) ? v.filter((x) => PROVIDERS.some((p) => p.id === x)).slice(0, 4) : []
    } catch { return [] }
  })
  const [moreSources, setMoreSources] = useState(false)
  /** 当前真正生效的声音（已保存的），默认置顶且不许取消 */
  const activeSource = String(cfgTts?.provider || 'openai')
  const ordered = (() => {
    const top = [...new Set([activeSource, ...pins])].slice(0, 4)
    return [...PROVIDERS].sort((a, b) => {
      const ai = top.indexOf(a.id), bi = top.indexOf(b.id)
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi)
    })
  })()
  const visibleSources = moreSources ? ordered : ordered.slice(0, 4)
  const togglePin = (id) => {
    if (id === activeSource) return toast('正在使用的声音默认置顶')
    const next = pins.includes(id) ? pins.filter((x) => x !== id) : [...pins, id].slice(-4)
    setPins(next)
    try { localStorage.setItem(PIN_KEY, JSON.stringify(next)) } catch {}
  }

  /**
   * 微软音色清单。
   *
   * 和 `src/tts.js` 的 `EDGE_VOICES` 是同一份（客户端不能 import 服务端模块）。
   * 一样用**对象**而不是 `[值, 文字]` 二元数组：设置页的对齐测试会扫
   * `JSON_SECTIONS` 到 `ConfigTab` 之间的所有二元数组字面量，
   * 写二元数组会把音色名误当成「配置段」报缺失。
   */
  const EDGE_VOICES = [
    { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓 · 普通话女声（默认）' },
    { id: 'zh-CN-YunxiNeural', label: '云希 · 普通话男声' },
    { id: 'zh-CN-YunjianNeural', label: '云健 · 普通话男声（沉稳）' },
    { id: 'zh-CN-XiaoyiNeural', label: '晓伊 · 普通话女声（轻快）' },
    { id: 'zh-CN-YunyangNeural', label: '云扬 · 普通话男声（播报）' },
    { id: 'zh-CN-liaoning-XiaobeiNeural', label: '晓北 · 东北话女声' },
    { id: 'zh-HK-HiuMaanNeural', label: '曉曼 · 粤语女声' },
    { id: 'ja-JP-NanamiNeural', label: 'Nanami · 日语女声' },
    { id: 'en-US-JennyNeural', label: 'Jenny · 英语女声' },
  ]

  /**
   * 小米 MiMo 的预置音色。
   *
   * 和 `src/tts.js` 的 `MIMO_VOICES` 是同一份（客户端不能 import 服务端模块）。
   * 服务端**不**按这张表校验：`voiceclone` 模型还接受音频样本，
   * 写死白名单会把那条路堵死。
   */
  const MIMO_VOICES = [
    { id: 'mimo_default', label: 'MiMo 默认' },
    { id: '冰糖', label: '冰糖' },
    { id: '茉莉', label: '茉莉' },
    { id: '苏打', label: '苏打' },
    { id: '白桦', label: '白桦' },
    { id: 'Mia', label: 'Mia' },
    { id: 'Chloe', label: 'Chloe' },
    { id: 'Milo', label: 'Milo' },
    { id: 'Dean', label: 'Dean' },
  ]

  /** 服务端状态翻成人话。`reason` 的取值来自 `src/tts.js` 的 status() */
  const reasonText = (() => {
    /**
     * 状态还没回来时**先用配置里的开关**，不要显示「读不到状态」——
     * 那句话只在插件真的没响应时才该出现，正常打开页面会闪一下很难看。
     */
    if (!st) return cfgTts.enabled === true ? '已启用' : '未启用'
    if (st.enabled !== true) return '未启用'
    if (st.configured === true) return '已启用，配置齐全'
    if (st.reason === 'configuration_incomplete') return '已启用，但必填项还没填完'
    /** edge 和 sherpa 都会报 runtime_missing，文案别写死「本地引擎」 */
    if (st.reason === 'runtime_missing') return '已启用，但依赖没装（点下面一键安装）'
    if (st.reason === 'model_missing') return '已启用，但模型文件不全'
    if (st.reason === 'upstream_unreachable') return '已启用，但语音服务刚失败过（检查服务是否启动）'
    if (st.reason === 'unsupported_provider') return '已启用，但 provider 不认识'
    return '已启用，状态未知'
  })()

  /** 相对时间：只给「多久之前」用，不引第三方库 */
  const relAgo = (at) => {
    const t = Number(at) || 0
    if (!t) return '未知时间'
    const diff = Math.max(0, Date.now() - t)
    if (diff < 60000) return '刚刚'
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`
    if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`
    return `${Math.floor(diff / 86400000)} 天前`
  }

  /**
   * 最近一次调用失败了？单独摆一行。
   *
   * 「已启用，配置齐全」是**配置层**的判断：地址和 Key 都填了。但服务挂了
   * （GPT-SoVITS 没启动、Key 过期、余额用完）它照样是绿的，用户只能翻日志。
   * 后端在 /tts-status 里回了 `lastCall`，这里直接摊开：错在哪、多久之前。
   *
   * 只在失败时出现——成功不打扰，省得每次打开面板都多一行噪音。
   */
  const lastCall = st?.lastCall || null
  const lastCallLine = lastCall && lastCall.ok !== true
    ? h('div', {
        className: 'roost-note',
        style: { marginTop: 6, color: 'var(--warn, #d97706)' },
        title: lastCall.code || '',
      },
        '最近一次调用失败：',
        lastCall.code ? `${lastCall.code} · ` : '',
        relAgo(lastCall.at),
        lastCall.message ? `（${lastCall.message}）` : '')
    : null

  /**
   * 「一键配好」：启用 + 切到微软朗读 + 填默认音色，一次保存。
   *
   * 不填地址、不填 Key 是这个 provider 的全部意义——用户要做的只剩
   * 点一下安装依赖，然后选个音色。
   */
  const oneKeyEdge = () => save({
    enabled: true,
    provider: 'edge',
    edge: { voice: v('edge.voice') || 'zh-CN-XiaoxiaoNeural' },
  })

  /** 一键装微软朗读的三个纯 JS 包（约 0.4MB），进度走 st.install 轮询 */
  const installEdge = async () => {
    const r = await post('/tts/edge-install', {})
    if (r?.ok === false) toast(r.message || '装不上')
    else toast('开始下载，几秒就好')
    await loadStatus()
  }

  /** 认一下目录：只读探测，填错了当场知道，不用等启动失败 */
  const probeGpt = async () => {
    const r = await post('/tts/gpt-probe', { dir: v('gptSovits.installDir') })
    setProbeInfo(r)
    await probeFeatures()
    toast(r?.ok ? '目录认出来了' : (r?.message || '这个目录不像 GPT-SoVITS 的根目录'))
  }

  /**
   * 探服务的真实能力：语义复用只有带适配器的服务才有。
   * 不支持就把「复用上次语义」开关禁掉——从根上避免对着原版
   * api_v2.py 勾了之后每次合成都 404（对齐扩展面板的做法）。
   */
  const [gptFeatures, setGptFeatures] = useState(null)

  /**
   * 音色方案（对齐扩展「语音回复」）：清单/应用落后端，草稿改动只在本页。
   * 保存 ≠ 应用：改个名字不该把正在用的音色换掉；选方案只载入草稿，
   * 点「应用方案」才写当前配置。语速跟着方案走，但仍是全局那一份。
   */
  const [gptProfiles, setGptProfiles] = useState([])
  const [gptActiveProfileId, setGptActiveProfileId] = useState('')
  const [profileId, setProfileId] = useState('')
  const [profileName, setProfileName] = useState('')
  const [profileBaseline, setProfileBaseline] = useState(null)
  const [profileBusy, setProfileBusy] = useState(false)
  const pnum = (x, fallback) => { const n = Number(x); return Number.isFinite(n) ? n : fallback }
  const pclamp = (x, fallback, min, max, integer = false) => {
    const n = Math.max(min, Math.min(max, pnum(x, fallback)))
    return integer ? Math.round(n) : n
  }
  /** 键顺序和 src/gpt-profiles.js 的 normalizeProfileValues 保持一致，脏值判断才不会假阳性 */
  const profileSnapshot = () => ({
    speed: pclamp(v('speed', 1), 1, 0.5, 2),
    baseUrl: String(v('gptSovits.baseUrl') || ''),
    model: String(v('gptSovits.model') || ''),
    gptWeights: String(v('gptSovits.gptWeights') || ''),
    sovitsWeights: String(v('gptSovits.sovitsWeights') || ''),
    referWavPath: String(v('gptSovits.referWavPath') || ''),
    promptText: String(v('gptSovits.promptText') || ''),
    promptLanguage: String(v('gptSovits.promptLanguage', 'zh') || 'zh'),
    textLanguage: String(v('gptSovits.textLanguage', 'zh') || 'zh'),
    textSplitMethod: String(v('gptSovits.textSplitMethod', 'cut5') || 'cut5'),
    fragmentInterval: pclamp(v('gptSovits.fragmentInterval', 0.3), 0.3, 0.01, 1),
    topK: pclamp(v('gptSovits.topK', 15), 15, 1, 100, true),
    topP: pclamp(v('gptSovits.topP', 1), 1, 0, 1),
    temperature: pclamp(v('gptSovits.temperature', 1), 1, 0.01, 2),
    batchSize: pclamp(v('gptSovits.batchSize', 1), 1, 1, 8, true),
    freeze: v('gptSovits.freeze') === true,
  })
  const PROFILE_DRAFT_PATHS = {
    speed: 'speed',
    baseUrl: 'gptSovits.baseUrl',
    model: 'gptSovits.model',
    gptWeights: 'gptSovits.gptWeights',
    sovitsWeights: 'gptSovits.sovitsWeights',
    referWavPath: 'gptSovits.referWavPath',
    promptText: 'gptSovits.promptText',
    promptLanguage: 'gptSovits.promptLanguage',
    textLanguage: 'gptSovits.textLanguage',
    textSplitMethod: 'gptSovits.textSplitMethod',
    fragmentInterval: 'gptSovits.fragmentInterval',
    topK: 'gptSovits.topK',
    topP: 'gptSovits.topP',
    temperature: 'gptSovits.temperature',
    batchSize: 'gptSovits.batchSize',
    freeze: 'gptSovits.freeze',
  }
  const applyProfileDraft = (values) => {
    /**
     * 只写方案里**真的有值**的键。
     *
     * 以前无脑 `put(path, values?.[key])`：方案缺某个键（老方案、或「新建」
     * 传进来的默认值对象没带 baseUrl/权重路径）就把当前草稿对应字段写成
     * undefined。用户接着点保存，`saveConfig` 以 DEFAULTS 为基线合并，
     * undefined 回落成空串——**已填好的权重/参考音频路径当场被清空**。
     * 载入方案只该动方案覆盖的那些字段，没给的保持现状。
     */
    for (const [key, path] of Object.entries(PROFILE_DRAFT_PATHS)) {
      const val = values?.[key]
      if (val === undefined || val === null) continue
      put(path, val)
    }
  }
  const loadProfiles = async (pick?) => {
    const r = await get('/tts/gpt-profiles')
    if (r?.ok === false) return toast(r.message || '音色方案读不出来')
    const items = Array.isArray(r.items) ? r.items : []
    setGptProfiles(items)
    setGptActiveProfileId(String(r.activeId || ''))
    const chosen = pick || String(r.activeId || '')
    const found = items.find((p) => p.id === chosen)
    if (found) {
      setProfileId(found.id)
      setProfileName(found.name)
      setProfileBaseline({ id: found.id, name: found.name, values: found.values })
    }
    return r
  }
  useEffect(() => { if (provider === 'gpt-sovits') loadProfiles() }, [provider])
  const profileDirty = Boolean(profileBaseline) && (
    profileName !== profileBaseline.name
    || JSON.stringify(profileSnapshot()) !== JSON.stringify(profileBaseline.values)
  )
  const chooseProfile = (id) => {
    setProfileId(String(id || ''))
    const found = gptProfiles.find((p) => p.id === id)
    setProfileName(found?.name || '')
    setProfileBaseline(found ? { id: found.id, name: found.name, values: found.values } : null)
    if (found) {
      applyProfileDraft(found.values)
      toast('已载入草稿；点「应用方案」才会切换当前音色')
    }
  }
  const saveProfile = async () => {
    const name = String(profileName || '').trim()
    if (!name) return toast('给方案起个名字')
    setProfileBusy(true)
    try {
      const r = await post('/tts/gpt-profiles', {
        op: 'save', id: profileId, name, values: profileSnapshot(),
      })
      if (r?.ok === false) return toast(r.message || '没存上')
      setGptProfiles(Array.isArray(r.items) ? r.items : [])
      setProfileId(String(r.id || ''))
      setProfileName(String(r.name || name))
      setProfileBaseline({ id: r.id, name: r.name || name, values: profileSnapshot() })
      toast(r.message || '方案已保存')
    } finally { setProfileBusy(false) }
  }
  const applyProfile = async () => {
    if (!profileId) return toast('先选一套方案')
    setProfileBusy(true)
    try {
      const r = await post('/tts/gpt-profiles', { op: 'apply', id: profileId })
      if (r?.ok === false) return toast(r.message || '应用失败')
      setDirty(false)
      await reload?.()
      await loadProfiles(profileId)
      toast(r.message || '方案已应用')
    } finally { setProfileBusy(false) }
  }
  const removeProfile = async () => {
    const found = gptProfiles.find((p) => p.id === profileId)
    if (!found) return toast('先选一套方案')
    if (!window.confirm(`删除音色方案「${found.name}」？当前音色会保留。`)) return
    setProfileBusy(true)
    try {
      const r = await post('/tts/gpt-profiles', { op: 'remove', id: profileId })
      if (r?.ok === false) return toast(r.message || '没删掉')
      setGptProfiles(Array.isArray(r.items) ? r.items : [])
      setProfileId(''); setProfileName(''); setProfileBaseline(null)
      toast(r.message || '方案已删除')
    } finally { setProfileBusy(false) }
  }
  const newProfile = () => {
    setProfileId(''); setProfileName(''); setProfileBaseline(null)
    const d = { speed: 1, promptLanguage: 'zh', textLanguage: 'zh', textSplitMethod: 'cut5', fragmentInterval: 0.3, topK: 15, topP: 1, temperature: 1, batchSize: 1, freeze: false }
    applyProfileDraft(d)
    toast('已新建空白方案：填好参考音频、参考文本和权重后保存')
  }

  const probeFeatures = async () => {
    const base = String(v('gptSovits.baseUrl') || '').trim()
    if (!base) return null
    const r = await post('/tts/gpt-features', { baseUrl: base })
    setGptFeatures(r)
    return r
  }
  useEffect(() => { if (provider === 'gpt-sovits') probeFeatures() }, [provider, v('gptSovits.baseUrl')])
  /** 手动检查服务：和目录探测分开，对齐扩展面板的「检查 GPT-SoVITS 服务」 */
  const checkGptFeatures = async () => {
    const r = await probeFeatures()
    if (!r) return toast('先填服务地址，或点「一键启动」让它自动写入')
    toast(r.ok === false
      ? (r.message || '服务检查没过')
      : (r.semanticFreeze ? '服务正常，支持语义复用' : '服务正常，原版接口不支持语义复用'))
  }

  const startGpt = async () => {
    const r = await post('/tts/gpt-start', {
      dir: v('gptSovits.installDir'),
      /** 选了角色就让它启动后切过去；空 = 用配置文件里已经加载的 */
      model: v('gptSovits.model'),
      /** 手填的权重路径优先于自动配对；留空 = 用扫描结果 */
      gptWeights: v('gptSovits.gptWeights'),
      sovitsWeights: v('gptSovits.sovitsWeights'),
      /** 勾选后跑带语义缓存的适配器；原版 api_v2.py 没有这个路由 */
      semanticCache: v('gptSovits.semanticCache') === true,
    })
    if (r?.ok === false) toast(r.message || '起不来')
    else toast('正在启动，加载模型要一两分钟')
    await loadStatus()
  }

  const stopGpt = async () => {
    await post('/tts/gpt-stop', {})
    toast('已停止')
    await loadStatus()
  }

  /**
   * 换角色不用重启服务：选完下拉直接切权重。
   *
   * 模型加载实测一两分钟，所以这里不做假「立即生效」——toast 明说要等。
   * 服务还没跑 / 选的就是当前生效角色时都不发请求，免得白等一遍。
   */
  const switchGptModel = async (name) => {
    if (!gptRunning) {
      toast('先点「一键启动」，再换角色')
      return
    }
    if (name && name === st?.gpt?.activeModel) return
    const r = await post('/tts/gpt-switch', {
      model: name,
      gptWeights: v('gptSovits.gptWeights'),
      sovitsWeights: v('gptSovits.sovitsWeights'),
    })
    if (r?.ok === false) toast(r.message || '切换失败')
    else toast(name ? `正在加载「${r.name || name}」的权重，一两分钟后生效` : '已切回服务启动时的角色')
    await loadStatus()
  }

  /**
   * 一键安装本地引擎 + 模型。
   *
   * 请求**立刻返回**，不在这里等下载：30MB 模型加 23MB 引擎，等完
   * 请求早超时了。进度靠 `st.install` 轮询。
   */
  const install = async () => {
    setInstalling(true)
    try {
      const r = await post('/tts/install', { model: v('sherpa.model', 'aishell3') })
      if (r?.ok === false) toast(r.message || '装不上')
      else toast('开始下载，进度在下面')
      await loadStatus()
    } finally {
      setInstalling(false)
    }
  }

  const cancelInstall = async () => {
    const r = await post('/tts/install-cancel', {})
    if (r?.ok === false) toast(r.message || '没有在装')
    await loadStatus()
  }

  /** 卸载会删掉下载好的引擎和模型（几十 MB），用面板自己的弹窗问一句。 */
  const [confirmUninstall, setConfirmUninstall] = useState(false)
  const [uninstalling, setUninstalling] = useState(false)
  const uninstall = async () => {
    setUninstalling(true)
    try {
      const r = await post('/tts/uninstall', { model: v('sherpa.model', 'aishell3') })
      if (r?.ok === false) toast(r.message || '卸载失败')
      else toast('已卸载')
      await loadStatus()
    } finally {
      setUninstalling(false)
      setConfirmUninstall(false)
    }
  }

  /**
   * 5.3 试听：整份草稿（含未保存改动）直接交给后端，不用先点保存。
   * 音频只在浏览器内存里拼成 Blob URL，不写盘、不占次数；换一段试听
   * 时把上一个 URL 回收，免得几十段音频一直占着内存。
   */
  const [pvText, setPvText] = useState('你好，这是一条语音试听。')
  const [pvBusy, setPvBusy] = useState(false)
  const [pvJob, setPvJob] = useState(null)
  const [pvAudio, setPvAudio] = useState(null)
  const pvUrl = useRef('')
  const pvTimer = useRef(null)
  const pvGeneration = useRef(0)
  useEffect(() => () => {
    pvGeneration.current += 1
    if (pvTimer.current) clearInterval(pvTimer.current)
    if (pvUrl.current) URL.revokeObjectURL(pvUrl.current)
  }, [])
  /** 停止等待只清前端轮询和音频，后台合成可能还会跑完（对齐扩展面板） */
  const stopPreview = (notify = true) => {
    pvGeneration.current += 1
    if (pvTimer.current) { clearInterval(pvTimer.current); pvTimer.current = null }
    if (pvUrl.current) { URL.revokeObjectURL(pvUrl.current); pvUrl.current = '' }
    setPvBusy(false)
    setPvJob(null)
    setPvAudio(null)
    if (notify) toast('已停止等待；后台合成可能还会跑完。')
  }
  const showPreviewAudio = (r) => {
    const bin = atob(String(r?.audio || ''))
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    if (pvUrl.current) URL.revokeObjectURL(pvUrl.current)
    const url = URL.createObjectURL(new Blob([bytes], { type: r.contentType || 'audio/mpeg' }))
    pvUrl.current = url
    setPvAudio({
      url, bytes: Number(r.bytes) || bytes.length,
      provider: String(r.provider || ''),
      silk: r.silk || { ok: false, reason: 'unchecked' },
    })
  }
  const pollPvJob = async (id, gen) => {
    if (gen !== pvGeneration.current) return
    const r = await get('/tts/preview/job?id=' + encodeURIComponent(id))
    if (gen !== pvGeneration.current) return
    if (r?.ok === false) {
      toast(r.message || '查不到试听任务')
      stopPreview(false)
      return
    }
    setPvJob({ id, phase: String(r.phase || ''), progress: Number(r.progress) || 0 })
    if (r.status === 'running') return
    if (pvTimer.current) { clearInterval(pvTimer.current); pvTimer.current = null }
    setPvBusy(false)
    if (r.status === 'error') {
      setPvJob(null)
      toast(r.error?.message || '试听失败')
      return
    }
    if (r.status === 'done' && r.result?.ok) showPreviewAudio(r.result)
    else toast('试听没拿到音频')
    setPvJob(null)
  }
  const previewVoice = async () => {
    const t = String(pvText || '').trim()
    if (!t) return toast('写一句要试听的话')
    const gen = ++pvGeneration.current
    if (pvTimer.current) { clearInterval(pvTimer.current); pvTimer.current = null }
    if (pvUrl.current) { URL.revokeObjectURL(pvUrl.current); pvUrl.current = '' }
    setPvAudio(null)
    setPvBusy(true)
    setPvJob({ id: '', phase: '提交中', progress: 0 })
    try {
      const r = await post('/tts/preview/start', { text: t, draft: draft || {} })
      if (r?.ok === false) throw new Error(r.message || '试听提交失败')
      if (gen !== pvGeneration.current) return
      setPvJob({ id: r.id, phase: '排队中', progress: 5 })
      pvTimer.current = setInterval(() => pollPvJob(r.id, gen), 1000)
      await pollPvJob(r.id, gen)
    } catch (e) {
      if (gen !== pvGeneration.current) return
      setPvBusy(false)
      setPvJob(null)
      toast('试听失败：' + (e?.message || e))
    }
  }

  /**
   * 保存。`override` 给「一键配好」用：按钮要一次写入多个字段，
   * 而 `put()` 走的是 setState，紧接着读 `draft` 还是旧值——
   * 不能靠连续三次 put 再 save。
   */
  const save = async (override = null) => {
    /**
     * 配置还没读到就**不许保存**。
     *
     * 少了这一道：`config` 为 null 时 `draft` 是空对象，点保存提交的 `tts`
     * 只剩 `timeoutSec / maxChars / speed` 三个默认值。patch 语义下
     * `provider / voice / enabled` 能保住，但这仍然是在**空数据上操作**——
     * 用户看到的是「语音合成：未启用」，实际可能开着。
     * 页签预拉是第一道，这里是最后一道。
     */
    if (!config) return toast('配置还没读到，稍等一下再保存')
    setBusy(true)
    try {
      const src = override ? { ...(draft || {}), ...override } : draft
      /**
       * 数字字段要在这里转回 number。
       * 输入框给的永远是字符串，直接存进去 `Number(cfg.timeoutSec)` 虽然也能用，
       * 但配置全文里会变成 `"30"`，和默认值的类型不一致，看的人会以为坏了。
       */
      /** 数字字段统一转回 number：输入框给的永远是字符串 */
      const num = (x, fallback) => (String(x ?? '').trim() === '' ? fallback : Number(x) || fallback)
      const next = {
        ...src,
        timeoutSec: num(src?.timeoutSec, 30),
        maxChars: num(src?.maxChars, 300),
        /** 语速夹在 0.5–2，和 `speedOf()` 同一套范围；空值回原速 */
        speed: Math.max(0.5, Math.min(2, num(src?.speed, 1))),
        /** GPT-SoVITS v2 参数：和扩展的 RANGE_FIELDS 同一套边界 */
        ...(src?.gptSovits ? {
          gptSovits: {
            ...src.gptSovits,
            fragmentInterval: Math.max(0.01, Math.min(1, num(src.gptSovits.fragmentInterval, 0.3))),
            topK: Math.max(1, Math.min(100, Math.round(num(src.gptSovits.topK, 15)))),
            topP: Math.max(0, Math.min(1, num(src.gptSovits.topP, 1))),
            temperature: Math.max(0.01, Math.min(2, num(src.gptSovits.temperature, 1))),
            batchSize: Math.max(1, Math.min(8, Math.round(num(src.gptSovits.batchSize, 1)))),
          },
        } : {}),
        /** 新声音来源的数字参数（不填就回各自默认值） */
        ...(src?.volcano ? {
          volcano: {
            ...src.volcano,
            speedRatio: Math.max(0.5, Math.min(2, num(src.volcano.speedRatio, 1))),
          },
        } : {}),
        ...(src?.breeze ? {
          breeze: {
            ...src.breeze,
            sampleRate: num(src.breeze.sampleRate, 24000),
            guidanceScale: num(src.breeze.guidanceScale, 0),
          },
        } : {}),
        ...(src?.minimax ? {
          minimax: {
            ...src.minimax,
            speed: Math.max(0.5, Math.min(2, num(src.minimax.speed, 1))),
            pitch: num(src.minimax.pitch, 0),
          },
        } : {}),
        ...(src?.sherpa
          ? {
              sherpa: {
                ...src.sherpa,
                sid: Number(src.sherpa.sid) || 0,
                numThreads: Number(src.sherpa.numThreads) || 2,
              },
            }
          : {}),
      }
      const r = await saveCfg({ tts: next })
      if (r?.ok === false) return toast(r.message || '没存上')
      setDirty(false)
      /**
       * 换了接口地址时后端会清空旧 Key（`droppedSecrets`），必须单独说出来：
       * 只报「已保存」，用户以为 Key 还在，下一轮语音失败又要排查。
       */
      const dropped = Array.isArray(r?.droppedSecrets) ? r.droppedSecrets : []
      if (dropped.length) {
        toast(`语音设置已保存，但 ${secretNames(dropped)} 因接口地址变更被清空，请重新填写`)
      } else {
        toast(r?.message || '语音设置已保存（下一轮生效）')
      }
      await loadStatus()
      reload?.()
    } finally {
      setBusy(false)
    }
  }

  const field = (label, path, opts: any = {}) =>
    h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, flex: opts.flex || '1 1 240px' } },
      h('span', { className: 'roost-note', style: { margin: 0 } }, label),
      h('input', {
        className: 'roost-input',
        type: opts.type || 'text',
        value: v(path),
        placeholder: opts.placeholder || '',
        ...(opts.min !== undefined ? { min: opts.min } : {}),
        ...(opts.max !== undefined ? { max: opts.max } : {}),
        ...(opts.step !== undefined ? { step: opts.step } : {}),
        spellCheck: false,
        onChange: (e) => put(path, e.target.value),
      }),
    )

  const select = (label, path, options, opts: any = {}) =>
    h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, flex: opts.flex || '1 1 240px' } },
      h('span', { className: 'roost-note', style: { margin: 0 } }, label),
      h(Dropdown, {
        className: 'roost-input',
        value: v(path),
        /** onPick 只给需要「选完立刻生效」的地方用（GPT 角色切换），其余调用行为不变 */
        onChange: (e) => { put(path, e.target.value); opts.onPick?.(e.target.value) },
      }, options.map((o) => h('option', { key: o.id, value: o.id }, o.label))),
    )

  /** 只取文件名，下拉里显示全路径会撑爆 */
  const shortName = (p) => String(p || '').split(/[\\/]/).pop()

  /**
   * 参考音频的选项：扫描到的候选 + 当前值。
   *
   * 把当前值也塞进去是为了「用户手填了一个不在候选里的路径」时
   * 下拉不会变成空白——否则一保存就把他的路径清掉了。
   */
  const refPath = String(v('gptSovits.referWavPath') || '')
  const refOptions = [...new Set([
    ...(probeInfo?.refCandidates || []),
    ...(refPath ? [refPath] : []),
  ])]

  return h(Sec, {
    n: '01',
    title: '语音合成',
    right: h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
      h('span', { className: 'roost-note', style: { margin: 0 } }, reasonText),
      h('button', {
        type: 'button', className: 'roost-primary', disabled: busy || !dirty,
        title: dirty ? '' : '没有改动',
        onClick: () => save(),
      }, busy ? '保存中…' : '保存'),
    ),
  },
    lastCallLine,
    h('div', { className: 'roost-note', style: { marginTop: 2 } },
      '默认关闭。开启后，模型可以用 <voice>要念的内容</voice> 让这句话变成语音条；'
      + '合成、按人限次在这里做，转成 QQ 要的 silk 和发送由框架外接协议完成（失败会自动改发文字）。'),
    dirty
      ? h('div', { className: 'roost-note', style: { color: 'var(--warn, #b8860b)' } },
          '有未保存的改动。')
      : null,

    h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 8, alignItems: 'flex-end' } },
        h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 } },
          h(Switch, {
            on: draft?.enabled === true,
            label: '启用',
            onToggle: (next) => put('enabled', next),
          }),
        '启用语音合成'),
      h('div', { style: { flex: '1 1 100%' } },
        h('div', { className: 'roost-note', style: { margin: '0 0 6px' } },
          '选好声音可以先试听，保存后用于聊天。'),
        h('div', { className: 'voice-choices', role: 'radiogroup', 'aria-label': '声音来源' },
          visibleSources.map((o) => {
            const on = provider === o.id
            return h('div', {
              key: o.id,
              className: 'voice-choice' + (on ? ' on' : ''),
              role: 'radio',
              tabIndex: 0,
              'aria-checked': on,
              title: o.label,
              onClick: () => put('provider', o.id),
              onKeyDown: (e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); put('provider', o.id) }
              },
            },
              h('button', {
                type: 'button',
                className: 'voice-choice-pin' + (pins.includes(o.id) || o.id === activeSource ? ' on' : ''),
                title: pins.includes(o.id) || o.id === activeSource ? '取消置顶' : '置顶这个声音',
                'aria-label': '置顶 ' + o.label,
                onClick: (e) => { e.stopPropagation(); togglePin(o.id) },
              },
                h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
                  h('circle', { cx: 8, cy: 5.6, r: 2.4, stroke: 'currentColor', strokeWidth: 1.3 }),
                  h('path', { d: 'M8 8v5.4M5.4 13.4h5.2', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
                ),
              ),
              h('span', { className: 'vc-name' }, (o.icon ? o.icon + ' ' : '') + o.label),
              h('span', { className: 'vc-desc' }, o.desc),
            )
          }),
          !moreSources ? h('button', {
            type: 'button', className: 'voice-choice-more',
            onClick: () => setMoreSources(true),
          }, '更多', `还有 ${ordered.length - visibleSources.length} 个来源`) : h('button', {
            type: 'button', className: 'voice-choice-more',
            onClick: () => setMoreSources(false),
          }, '收起', '只看常用接口'),
        ),
      ),
      /**
       * 语速放在 provider 旁边，**内置五家共用这一个**。
       * 以前只有本地模型有语速，而且输入框埋在它自己的分区里——
       * 切到云端之后那个框还在，改了却完全没反应。
       */
      h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, flex: '0 0 110px' } },
        h('span', { className: 'roost-note', style: { margin: 0 } }, '语速（0.5–2）'),
        h('input', {
          className: 'roost-input', type: 'number', step: '0.05', min: '0.5', max: '2',
          value: v('speed', 1),
          onChange: (e) => put('speed', e.target.value),
        }),
      ),
    ),

    /** 自动：先微软朗读，失败退 Windows 声音；配置沿用 edge 的音色 */
    provider === 'auto'
      ? h('div', { className: 'roost-note', style: { marginTop: 8 } },
          '不用填地址和 Key：先用微软朗读，失败时（仅 Windows）自动改用系统自带声音。'
          + '音色可在「微软 edge-tts」里调。')
      : null,

    provider === 'windows'
      ? h('div', { className: 'roost-note', style: { marginTop: 8 } },
          '用系统自带的朗读声音，完全离线、机械感重一些；只在 Windows 上可用，挑的是系统里第一个中文语音。')
      : null,

    provider === 'cosyvoice'
      ? h('div', null,
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('服务地址', 'cosyvoice.url', { placeholder: 'http://127.0.0.1:50000' }),
            select('模式', 'cosyvoice.mode', [{ id: 'sft', label: 'sft（音色 ID）' }, { id: 'instruct', label: 'instruct（语气指令）' }]),
          ),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('音色 ID', 'cosyvoice.spkId', { placeholder: '中文女' }),
            select('采样率', 'cosyvoice.sampleRate', [{ id: '22050', label: '22050（CosyVoice 1）' }, { id: '24000', label: '24000（CosyVoice 2）' }]),
          ),
          v('cosyvoice.mode') === 'instruct'
            ? h('div', { style: { marginTop: 8 } }, field('语气指令', 'cosyvoice.instruct', { placeholder: '用轻声、亲切的语气朗读' }))
            : null,
          h('div', { className: 'roost-note' }, '要自己先跑起 CosyVoice 的 FastAPI 服务；文本发给本地服务，不出本机。'),
        )
      : null,

    provider === 'volcano'
      ? h('div', null,
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('API Key', 'volcano.apiKey', { type: 'password' }),
            field('音色', 'volcano.voiceType', { placeholder: 'zh_female_vv_uranus_bigtts' }),
          ),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('模型资源 ID（一般留空，按音色自动配）', 'volcano.resourceId', { placeholder: 'seed-tts-2.0 / seed-tts-1.0' }),
            field('语速（0.5–2）', 'volcano.speedRatio', { type: 'number' }),
          ),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('复刻音色 ID（可选，留空用上面的预置音色）', 'volcano.customVoiceType', { placeholder: 'S_…' }),
            select('复刻版本', 'volcano.customResourceId', [
              { id: 'seed-icl-2.0', label: '2.0（默认）' },
              { id: 'seed-icl-1.0', label: '1.0' },
              { id: 'seed-icl-1.0-concurr', label: '1.0 并发版' },
            ]),
          ),
          h('div', { className: 'roost-note' }, '豆包音色分 1.0 / 2.0 两代模型，混用会报「音色没权限」；留空资源 ID 会按音色名自动配。'),
          h('div', { className: 'roost-note' }, '填了复刻 ID 就优先用复刻音色，预置音色与资源 ID 忽略；清空即恢复预置。复刻是单独开通/计费的服务，Key 需有对应版本权限；旧版 AppID+AccessToken 不适用。'),
        )
      : null,

    provider === 'fish-free'
      ? h('div', null,
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('API Key', 'fishApiKey', { type: 'password' }),
            field('音色 ID（32 位十六进制，留空用默认）', 'fishReferenceId', { placeholder: '可选' }),
          ),
          h('div', { className: 'roost-note' }, 'Fish Audio 的 S2.1 Pro Free；免费额度用完会明确报错，不会静默换声。'),
        )
      : null,

    provider === 'breeze'
      ? h('div', null,
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            select('模式', 'breeze.mode', [{ id: 'cloud', label: '云端' }, { id: 'local', label: '自建服务' }]),
            field('服务地址', 'breeze.url', { placeholder: v('breeze.mode') === 'local' ? 'http://127.0.0.1:7860' : 'https://api.breeze.blue' }),
          ),
          v('breeze.mode') === 'local'
            ? h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
                field('语气指令（可选）', 'breeze.instructions', { placeholder: '轻声、亲切' }),
                field('引导强度（可选）', 'breeze.guidanceScale', { type: 'number' }),
              )
            : h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
                field('API Key（brz_ 开头）', 'breeze.key', { type: 'password' }),
                field('音色 ID', 'breeze.voiceId', { placeholder: '' }),
              ),
          h('div', { className: 'roost-note' }, '云端要填 Key 和音色 ID；自建填本地地址即可免 Key。'),
        )
      : null,

    provider === 'minimax'
      ? h('div', null,
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('API Key', 'minimax.apiKey', { type: 'password' }),
            field('Voice ID', 'minimax.voiceId', { placeholder: 'Chinese (Mandarin)_Soft_Girl' }),
          ),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('模型', 'minimax.model', { placeholder: 'speech-2.8-turbo' }),
            field('情绪（auto = 自动判断）', 'minimax.emotion', { placeholder: 'auto' }),
          ),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('语速（0.5–2）', 'minimax.speed', { type: 'number' }),
            field('语调（-12 到 12）', 'minimax.pitch', { type: 'number' }),
            field('服务地址（海外账号改 .io）', 'minimax.baseUrl', { placeholder: 'https://api.minimax.cn' }),
          ),
        )
      : null,

    provider === 'openai'
      ? h('div', null,
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('接口地址（含版本前缀）', 'baseUrl', { placeholder: 'https://api.openai.com/v1' }),
            field('模型', 'model', { placeholder: 'tts-1' }),
          ),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('音色', 'voice', { placeholder: 'alloy' }),
            field('API Key', 'apiKey', { placeholder: '留空表示不需要' }),
          ),
          h('div', { className: 'roost-note' },
            '走 OpenAI 兼容的 POST /audio/speech，固定请求 mp3。'
            + '硅基流动、one-api 这类中转也填这里。'),
        )
      : null,

    provider === 'edge'
      ? h('div', null,
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8, alignItems: 'flex-end' } },
            h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, flex: '1 1 260px' } },
              h('span', { className: 'roost-note', style: { margin: 0 } }, '音色'),
              h(Dropdown, {
                className: 'roost-input',
                value: v('edge.voice') || 'zh-CN-XiaoxiaoNeural',
                onChange: (e) => put('edge.voice', e.target.value),
              }, EDGE_VOICES.map((o) => h('option', { key: o.id, value: o.id }, o.label))),
            ),
            h('button', {
              type: 'button', className: 'roost-primary', disabled: busy,
              onClick: oneKeyEdge,
            }, '一键配好'),
            h('button', {
              type: 'button', className: 'roost-btn',
              disabled: st?.install?.running === true,
              onClick: installEdge,
            }, st?.edgeInstalled ? '重装依赖' : '一键安装依赖'),
          ),

          st?.install?.running
            ? h('div', { className: 'roost-note', style: { marginTop: 6 } },
                `${st.install.message || '安装中…'}${st.install.percent ? ` · ${st.install.percent}%` : ''}`)
            : null,

          h('div', { className: 'roost-note' },
            '免费、不用 API Key，装好依赖选个音色就能用；输出 mp3，宿主自己转 silk。'),
          h('div', { className: 'roost-note', style: { color: 'var(--warn, #b8860b)' } },
            '注意：要念的文本会发到微软的服务器。介意隐私就换「本地模型」，那个完全离线。',
            '依赖 @andresaya/edge-tts 是 GPL-3.0，只下载到你自己的数据目录，不随插件分发。'),
        )
      : null,

    provider === 'gpt-sovits'
      ? h('div', null,
          /**
           * 目录 + 一键启动。
           *
           * 这一段存在的理由：起 GPT-SoVITS 的 API 有四个坑，每个都能
           * 让人卡半小时——要 cd 到安装目录、要认 runtime\python.exe、
           * 要挑一个**没被 Windows 保留**的端口（9880 就绑不上）、
           * 起来以后还得把地址和路由抄回配置。全部收进这里。
           */
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8, alignItems: 'flex-end' } },
            field('安装目录（含 api_v2.py 的那层）', 'gptSovits.installDir', {
              placeholder: 'D:\\GPT-SoVITS',
              flex: '2 1 380px',
            }),
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', paddingBottom: 2 } },
              h('button', { type: 'button', className: 'roost-btn', onClick: probeGpt }, '探测'),
              h('button', { type: 'button', className: 'roost-btn', onClick: checkGptFeatures }, '检查服务'),
              gptRunning || gptStarting
                ? h('button', { type: 'button', className: 'roost-btn', onClick: stopGpt }, '停止')
                : h('button', {
                    type: 'button', className: 'roost-primary', disabled: !v('gptSovits.installDir'),
                    onClick: startGpt,
                  }, '一键启动'),
            ),
          ),

          /**
           * 随 DSH 自启动。
           *
           * 这是「下次启动 DSH 时」才生效的开关，所以明确写清时机，
           * 免得用户开了之后盯着当前进程等它自己起来——不会，得重启。
           */
          h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', marginTop: 8 } },
            h(Switch, {
              on: v('gptSovits.autoStart') === true,
              label: '随 DSH 启动 GPT 进程',
              title: '重启 DSH 后自动拉起 GPT-SoVITS；关掉后重启才不再自动启动',
              onToggle: (on) => put('gptSovits.autoStart', on),
            }),
            h('span', { className: 'roost-note', style: { margin: 0 } },
              '随 DSH 启动 GPT 进程（重启 DSH 后生效；需要已填安装目录）'),
          ),

          /** 探测结果：认出了什么，一眼看明白 */
          probeInfo
            ? probeInfo.ok
              ? h('div', { className: 'roost-note', style: { color: 'var(--good, #2e7d32)', marginTop: 6 } },
                  `✓ ${probeInfo.apiVersion === 'v2' ? 'v2（接口 /tts）' : 'v1（接口 /）'}`
                  + ` · ${probeInfo.weightVersion || '未读出版本'}`
                  + (probeInfo.character ? ` · 当前角色「${probeInfo.character}」` : '')
                  + (probeInfo.refCandidates?.length ? ` · 参考音频候选 ${probeInfo.refCandidates.length} 个` : ''),
                )
              : h('div', { className: 'roost-note', style: { color: 'var(--bad)', marginTop: 6 } },
                  '✗ ' + (probeInfo.message || '这个目录不像 GPT-SoVITS 的根目录'))
            : null,

          /** 进程状态 */
          gptStatusText
            ? h('div', { className: 'roost-note', style: { marginTop: 6 } }, gptStatusText)
            : null,

          /**
           * 权重没切过去是最容易误判的一种状态：服务在跑、音频正常返回，
           * 只是音色是另一个模型的。不单独用醒目的一行说出来，
           * 用户只会以为「模型训练坏了」。
           */
          gptWarning
            ? h('div', { className: 'roost-note', style: { color: 'var(--bad)', marginTop: 6 } }, '⚠ ' + gptWarning)
            : null,

          /**
           * 音色方案（扩展面板同款两步走）：
           * 选方案 = 把那套值载入草稿看/改；保存 = 只写方案库；
           * 应用 = 才写当前配置。语速跟着方案走，但仍是最上面那个全局框。
           */
          h('div', { style: { marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--line-soft)' } },
            h('div', { style: { fontWeight: 650, fontSize: 12.5, marginBottom: 6 } }, '音色方案'),
            h('div', { className: 'roost-note', style: { marginBottom: 8 } },
              '保存只存草稿，点「应用方案」才会切换当前音色；最多 50 套，不存密钥。'
              + (gptActiveProfileId && gptProfiles.some((p) => p.id === gptActiveProfileId)
                ? ` 正在用：${gptProfiles.find((p) => p.id === gptActiveProfileId).name}。` : '')),
            h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' } },
              h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, flex: '1 1 220px' } },
                h('span', { className: 'roost-note', style: { margin: 0 } }, '已有方案'),
                h(Dropdown, {
                  className: 'roost-input',
                  value: profileId,
                  onChange: (e) => chooseProfile(e.target.value),
                },
                  h('option', { value: '' }, '新建方案'),
                  ...gptProfiles.map((p) => h('option', { key: p.id, value: p.id }, p.name)),
                ),
              ),
              h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, flex: '1 1 220px' } },
                h('span', { className: 'roost-note', style: { margin: 0 } }, '方案名'),
                h('input', {
                  className: 'roost-input',
                  value: profileName,
                  maxLength: 40,
                  placeholder: '例如：日语角色 · 轻声',
                  onChange: (e) => setProfileName(e.target.value),
                }),
              ),
            ),
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 } },
              h('button', { type: 'button', className: 'roost-btn', disabled: profileBusy, onClick: newProfile }, '新建'),
              h('button', {
                type: 'button', className: 'roost-primary', disabled: profileBusy || !String(profileName || '').trim(),
                onClick: saveProfile,
              }, profileBusy ? '处理中…' : '保存方案'),
              h('button', {
                type: 'button', className: 'roost-btn', disabled: profileBusy || !profileId,
                onClick: applyProfile,
              }, '应用方案'),
              h('button', {
                type: 'button', className: 'roost-btn', disabled: profileBusy || !profileDirty,
                onClick: () => {
                  if (profileBaseline) applyProfileDraft(profileBaseline.values)
                  setProfileName(profileBaseline?.name || '')
                },
              }, '还原修改'),
              h('button', {
                type: 'button', className: 'roost-btn', disabled: profileBusy || !profileId,
                onClick: removeProfile,
              }, '删除方案'),
            ),
            profileDirty
              ? h('div', { className: 'roost-note', style: { color: 'var(--warn, #b8860b)', marginTop: 6 } },
                  '方案有未保存的草稿改动，保存前别切走。')
              : null,
          ),

          /**
           * 扫描结果做成下拉。
           *
           * 用户不用知道「GPT_weights_v2ProPlus/角色A-e15.ckpt」这种路径，
           * 只要在下拉里选「角色A」——启动后宿主会调 `/set_*_weights`
           * 切过去，**不改 tts_infer.yaml**。
           */
          probeInfo?.ok && probeInfo.models?.length
            ? h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
                select('角色（扫描到的权重）', 'gptSovits.model', [
                  { id: '', label: probeInfo.character ? `用配置文件里的（${probeInfo.character}）` : '用配置文件里的' },
                  ...probeInfo.models.map((m) => ({
                    id: m.name,
                    label: m.name + (m.version ? ` · ${m.version}` : ''),
                  })),
                ], { onPick: switchGptModel }),
                refOptions.length
                  ? h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, flex: '1 1 240px' } },
                      h('span', { className: 'roost-note', style: { margin: 0 } }, `参考音频（扫描到 ${refOptions.length} 个）`),
                      h(Dropdown, {
                        className: 'roost-input',
                        value: refPath,
                        onChange: (e) => put('gptSovits.referWavPath', e.target.value),
                      },
                        h('option', { value: '' }, '（未选）'),
                        ...refOptions.map((p) => h('option', { key: p, value: p }, shortName(p))),
                      ),
                    )
                  : null,
              )
            : null,

          /**
           * 手动权重路径：**优先于**上面的自动配对。
           *
           * `scanModels()` 靠文件名猜角色名，权重一多很容易把不同 epoch、
           * 不同角色的 GPT / SoVITS 配错一对——能出声，但音色完全不是
           * 自己训的那个。留空就用扫描结果，填了就以这里为准。
           */
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('GPT 权重路径（可选，填了优先）', 'gptSovits.gptWeights', {
              placeholder: 'D:\\GPT-SoVITS\\GPT_weights_v2\\角色-e15.ckpt',
              flex: '1 1 300px',
            }),
            field('SoVITS 权重路径（可选，填了优先）', 'gptSovits.sovitsWeights', {
              placeholder: 'D:\\GPT-SoVITS\\SoVITS_weights_v2\\角色_e8_s200.pth',
              flex: '1 1 300px',
            }),
          ),
          h('div', { className: 'roost-note' },
            '路径要填 GPT-SoVITS 服务进程能读到的（绝对路径最稳）。',
            '两个都留空 = 按角色名自动配对；音色不对时优先改成手填，',
            '另外参考音频也要和这个模型配套，音色主要由它决定。'),

          /** 日志尾部：启动失败时这是唯一能看出原因的东西 */
          st?.gpt?.logs?.length
            ? h('pre', {
                style: {
                  marginTop: 6, maxHeight: 140, overflow: 'auto', fontSize: 11, lineHeight: 1.5,
                  padding: '6px 8px', borderRadius: 4,
                  background: 'var(--panel, rgba(128,128,128,.12))',
                  whiteSpace: 'pre-wrap', wordBreak: 'break-all',
                },
              }, st.gpt.logs.join('\n'))
            : null,

          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('服务地址', 'gptSovits.baseUrl', { placeholder: 'http://127.0.0.1:17860/' }),
            field('参考音频路径', 'gptSovits.referWavPath', { placeholder: 'GPT-SoVITS 那台机器上的路径' }),
          ),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('参考文本（须与音频逐字一致）', 'gptSovits.promptText', { flex: '2 1 320px' }),
          ),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            langSelect('参考音频语种', 'gptSovits.promptLanguage'),
            langSelect('合成文本语种', 'gptSovits.textLanguage'),
            select('接口版本', 'gptSovits.apiVersion', [
              { id: 'v1', label: 'v1（api.py）' },
              { id: 'v2', label: 'v2（api_v2.py）' },
            ]),
          ),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('接口路由', 'gptSovits.endpointPath', { placeholder: '/tts' }),
            field('Bearer 密钥（可选）', 'gptSovits.apiKey', { placeholder: '本地原生 API 通常留空' }),
          ),

          /** v2 推理参数：对齐扩展市场「语音回复」，v1 的 api.py 不认这些字段 */
          h('div', { className: 'roost-note', style: { marginTop: 10 } }, 'v2 推理参数（v1 忽略）：'),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 6 } },
            select('怎么切句', 'gptSovits.textSplitMethod', [
              { id: 'cut0', label: '不切' },
              { id: 'cut1', label: '四句' },
              { id: 'cut2', label: '50 字' },
              { id: 'cut3', label: '中文句号' },
              { id: 'cut4', label: '英文句号' },
              { id: 'cut5', label: '标点（推荐）' },
            ], { flex: '1 1 200px' }),
            field('句间停顿（秒）', 'gptSovits.fragmentInterval', { type: 'number', placeholder: '0.3', min: 0.01, max: 1, step: 0.01 }),
          ),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('top_k', 'gptSovits.topK', { type: 'number', placeholder: '15', min: 1, max: 100, step: 1 }),
            field('top_p', 'gptSovits.topP', { type: 'number', placeholder: '1', min: 0, max: 1, step: 0.05 }),
            field('temperature', 'gptSovits.temperature', { type: 'number', placeholder: '1', min: 0.01, max: 2, step: 0.05 }),
            field('batch_size', 'gptSovits.batchSize', { type: 'number', placeholder: '1', min: 1, max: 8, step: 1 }),
          ),

          /**
           * 语义复用分两个开关：
           *   · 语义缓存 = 一键启动时换用适配器（服务侧能力）
           *   · 复用上次语义 = 合成时走 /voice-reply/tts（使用侧开关）
           * 只勾第二个而服务没适配器，会在合成时收到明确的「去重新启动」提示。
           */
          h('label', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' } },
            h('input', {
              type: 'checkbox',
              checked: v('gptSovits.semanticCache') === true,
              onChange: (e) => put('gptSovits.semanticCache', e.target.checked),
            }),
            h('span', { className: 'roost-note', style: { margin: 0 } },
              '一键启动时启用语义缓存（改语速 / 换音色时复用同一段语义，省一遍 GPT 采样）'),
          ),
          h('label', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' } },
            h('input', {
              type: 'checkbox',
              checked: v('gptSovits.freeze') === true,
              disabled: gptFeatures?.semanticFreeze === false,
              onChange: (e) => put('gptSovits.freeze', e.target.checked),
            }),
            h('span', { className: 'roost-note', style: { margin: 0 } },
              gptFeatures?.semanticFreeze === false
                ? '复用上次语义：当前服务不支持（原版 api_v2.py 没这个接口），要用就勾上面的语义缓存并重启服务'
                : '复用上次语义结果（需服务带语义缓存适配器；同一段文本才命中）'),
          ),
          gptFeatures?.semanticFreeze === false
            ? h('div', { className: 'roost-note', style: { marginTop: 4 } },
                gptFeatures.message || '服务检查：不支持语义复用。')
            : null,

          h('div', { className: 'roost-note' },
            '语种填「中文」「日文」就行，会自动转成 API 要的 zh / ja。'
            + '参考音频路径是「GPT-SoVITS 服务进程」要能读到的路径，不是 DSH 这边的。'
            + '一键启动会自动挑一个没被系统保留的端口，就绪后把地址和路由填好——'
            + '加载模型要一两分钟，这期间可以先干别的。'
            + 'v2 合成固定要 WAV，避开 mp3 二次有损；SILK 由框架外接协议编码。'),
        )
      : null,

    provider === 'mimo'
      ? h('div', null,
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('接口地址（含版本前缀）', 'mimo.baseUrl', { placeholder: 'https://api.xiaomimimo.com/v1' }),
            field('模型', 'mimo.model', { placeholder: 'mimo-v2.5-tts' }),
          ),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8, alignItems: 'flex-end' } },
            h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, flex: '1 1 200px' } },
              h('span', { className: 'roost-note', style: { margin: 0 } }, '音色'),
              h(Dropdown, {
                className: 'roost-input',
                value: mimoVoice,
                onChange: (e) => put('mimo.voice', e.target.value),
              }, [
                ...MIMO_VOICES,
                ...(MIMO_VOICES.some((o) => o.id === mimoVoice)
                  ? []
                  : [{ id: mimoVoice, label: `${mimoVoice}（手填）` }]),
              ].map((o) => h('option', { key: o.id, value: o.id }, o.label))),
            ),
            field('API Key', 'mimo.apiKey', { placeholder: '必填，sk-…' }),
          ),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('语气提示', 'mimo.prompt', {
              placeholder: '请用自然、亲切的语气朗读下面这句话。',
              flex: '2 1 320px',
            }),
          ),
          h('div', { className: 'roost-note' },
            'MiMo 没有 /audio/speech：走 POST /chat/completions，'
            + '要念的文本放在 assistant 那条消息里，音频以 base64 回在 message.audio.data。'
            + '因此它不支持语速——上面那个「语速」对 MiMo 无效。'),
        )
      : null,

    provider === 'sherpa'
      ? h('div', null,
          /**
           * 模型 + 安装按钮同一行。
           *
           * 安装状态全部来自 `/tts-status` 的 `install` 字段，前端不自己
           * 记「点了没点」——记了就会出现「页面刷新后按钮变回一键安装，
           * 但其实还在下」。
           */
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8, alignItems: 'flex-end' } },
            select('模型', 'sherpa.model',
              (st?.models?.length ? st.models : [{ id: 'aishell3', label: 'aishell3' }])
                .map((m) => ({ id: m.id, label: m.label }))),
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', paddingBottom: 2 } },
              h('button', {
                type: 'button',
                className: 'roost-primary',
                disabled: installing || installRunning,
                onClick: install,
              }, installRunning ? '安装中…' : (st?.configured ? '重新安装' : '一键安装')),
              installRunning
                ? h('button', { type: 'button', className: 'roost-btn', onClick: cancelInstall }, '取消')
                : null,
              !installRunning && st?.usage?.total > 0
                ? h('button', { type: 'button', className: 'roost-btn', onClick: () => setConfirmUninstall(true) }, '卸载')
                : null,
            ),
          ),

          installRunning
            ? h('div', { style: { marginTop: 8 } },
                h('div', { className: 'roost-note', style: { margin: 0 } },
                  st.install.message
                  + (st.install.total > 0
                    ? ` ${(st.install.received / 1048576).toFixed(1)} / ${(st.install.total / 1048576).toFixed(1)} MB（${st.install.percent}%）`
                    : '')),
                h('div', {
                  style: {
                    height: 6, marginTop: 4, borderRadius: 3, overflow: 'hidden',
                    background: 'var(--line, rgba(128,128,128,.3))',
                  },
                }, h('div', {
                  style: {
                    width: `${st.install.percent}%`, height: '100%',
                    background: 'var(--good, #3b82f6)', transition: 'width .3s',
                  },
                })),
              )
            : null,

          st?.install?.phase === 'error' && st?.install?.error
            ? h('div', { className: 'roost-note', style: { color: 'var(--bad)', marginTop: 6 } },
                '安装失败：' + st.install.error)
            : null,

          !installRunning && st?.usage?.total > 0
            ? h('div', { className: 'roost-note', style: { marginTop: 6 } },
                `已占用 ${(st.usage.total / 1048576).toFixed(1)} MB`
                + `（引擎 ${(st.usage.engine / 1048576).toFixed(1)} MB + 模型 ${(st.usage.model / 1048576).toFixed(1)} MB）`)
            : null,

          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
            field('说话人编号（aishell3 是 0-173）', 'sherpa.sid', { placeholder: '88' }),
            /** 语速已经统一到上面 provider 旁边那个框，这里不再重复 */
            field('线程数', 'sherpa.numThreads', { placeholder: '2' }),
          ),
          h('div', { className: 'roost-note' },
            '完全离线：模型装在本机，不联网、不要 Key。一键安装会下 23MB 引擎 + '
            + '30MB 模型（解压后一共约 230MB，其中多音字规则库 173MB），'
            + '装到数据目录（不是插件目录，DSH 更新插件不会冲掉）。'
            + '换说话人编号就是换音色，改完点上面的保存。'),
        )
      : null,

    h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
      field('超时（秒）', 'timeoutSec', { placeholder: '30' }),
      field('单次最多多少字', 'maxChars', { placeholder: '300' }),
    ),
    h('div', { className: 'roost-note' },
      '超过这个字数不会合成，这句会改发文字。语音条本身还有 60 秒时长上限。'),

    /**
     * 5.3 试听：不另起一张卡片（沿用外层 .roost-sec 的卡片底），用一条分隔线接在本节末尾。
     * A3 保留这个形态，只补一个锚点，让「试听」能被找到、能被跳过来。
     */
    h('div', {
      id: 'roost-tts-preview',
      style: { borderTop: '1px solid var(--line-soft)', marginTop: 12, paddingTop: 10 },
    },
      h('div', { style: { fontWeight: 650, fontSize: 13 } }, '试听'),
      h('div', { className: 'roost-note', style: { marginTop: 4 } },
        '走和 QQ 语音条同一条合成链路，音频只在内存里，不落盘、不占次数；'
        + '改了配置不用先保存，点试听就按当前草稿来。'
        + '合成在后台跑，期间可以停止等待（后台任务可能仍会跑完）。'),
      h('div', {
        style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8, alignItems: 'center' },
      },
        h('input', {
          className: 'roost-input', style: { flex: '1 1 260px', minWidth: 180 },
          value: pvText, maxLength: 500, placeholder: '写一句要试听的话',
          onChange: (e) => setPvText(e.target.value),
        }),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: pvBusy,
          onClick: previewVoice,
        }, pvBusy ? '生成中…' : '试听'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: !pvBusy,
          onClick: () => stopPreview(true),
        }, '停止等待'),
      ),
      pvJob
        ? h('div', { className: 'roost-note', style: { marginTop: 6 } },
            `${pvJob.phase || '处理中'} · ${pvJob.progress}%`
            + (pvJob.id ? '（每秒查一次，最多等 150 秒）' : ''))
        : null,
      dirty
        ? h('div', { className: 'roost-note', style: { marginTop: 6 } },
            '当前用的是未保存的草稿配置。')
        : null,
      pvAudio
        ? h('div', { style: { marginTop: 8 } },
            h('audio', {
              controls: true, autoPlay: true, src: pvAudio.url,
              style: { width: '100%', maxWidth: 420 },
            }),
            h('div', { className: 'roost-note', style: { marginTop: 4 } },
              `已合成 ${(pvAudio.bytes / 1024).toFixed(0)} KB`
              + (pvAudio.provider ? ` · ${pvAudio.provider}` : '')
              + (pvAudio.silk.ok
                  ? ` · SILK 校验通过${pvAudio.silk.size ? `（${pvAudio.silk.size} B）` : ''}`
                  : ` · SILK 未校验：${pvAudio.silk.message || pvAudio.silk.reason}`)),
          )
        : null,
    ),

    confirmUninstall
      ? h(ConfirmModal, {
          title: '卸载本地语音引擎',
          message: '会删掉已下载的本地语音引擎和模型（几十 MB）。\n下次要用得重新下载，确定吗？',
          confirmText: '卸载', danger: true, busy: uninstalling,
          onClose: () => { if (!uninstalling) setConfirmUninstall(false) },
          onConfirm: uninstall,
        })
      : null,
  )
}

export { TtsCard }
