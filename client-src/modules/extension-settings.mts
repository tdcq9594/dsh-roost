import { h, useEffect, useRef, useState } from './runtime.mjs'
import { get, post } from './requests.mjs'
import { EXT_POST, scriptDisabledAtSuffix, serviceBadgeOf } from './extension-info.mjs'
import { MARKET_PAGE_SIZE, classifyUpdateResults, clearMarketProgressTimer, extHealthSnap, loadMarketList, marketPageClamp, marketPageCount, marketPageNumbers, marketPageSlice, marketPageSummary, scheduleMarketProgressClear } from './market.mjs'
import { batchConfirmMessageOf, batchConfirmRowsOf, scopesText, tierColorOf } from './tools.mjs'
import { Dropdown, Sec } from './controls.mjs'
import { ConfirmLink } from './summary-ui.mjs'
import { ConfirmModal, PageModal } from './dialogs.mjs'

/** 设置页：扩展清单 + usage 预览编辑 + 两个凭据状态。 */
function ExtSettingsBlock({ toast, part = 'all', reloadExtPages }) {
  /**
   * 市场 / 已安装拆成两页（2026-11-12，与 aurabot 的「模块」组对齐）。
   *
   * 两页共用同一份 `/extensions.*` 数据加载——拆的是**渲染**，不是取数：
   * 分成两个组件会让市场页和已安装页各拉一次清单，装完还得手动刷新另一页。
   */
  const showMarket = part !== 'installed'
  const showInstalled = part !== 'market'
  const [data, setData] = useState(null)
  const [drafts, setDrafts] = useState({})
  const [saving, setSaving] = useState('')
  /**
   * 扩展设置：`cfgFor` = 当前展开的那一个扩展的 id。
   *
   * `cfgSecrets` 里 **undefined = 不动**、`''` = 清除、有字符串 = 覆盖。
   * 三者必须分开：只用空串会变成「想清除」和「没动」不可区分，
   * 一保存就把用户辛苦填的密钥抹掉。
   */
  const [cfgFor, setCfgFor] = useState('')
  const [cfgData, setCfgData] = useState(null)
  const [cfgDraft, setCfgDraft] = useState({})
  const [cfgSecrets, setCfgSecrets] = useState({})
  /**
   * 密钥输入的「显示明文」状态：`{ [key]: true }`。
   *
   * **只作用于本次输入**，不回读后端：`secret` 类字段的明文从不下发
   * （`API.md` 的硬契约，`secretSet` 只报「有没有设过」）。所以这里能做的
   * 只是把用户刚敲进去的那串切到 `type=text`，用来核对有没有打错；
   * 保存完成、`cfgSecrets` 清空后，这个状态也就不再有内容可露。
   *
   * 不照搬「聚焦即请求明文回显」的做法——那等于给 `secret` 开一个读取口子。
   */
  const [cfgShown, setCfgShown] = useState({})
  const [cfgErr, setCfgErr] = useState('')
  const [cfgBusy, setCfgBusy] = useState(false)
  /** 扩展索要敏感权限时先弹窗，绝不自动带 confirmScopes 重试 */
  const [scopeAsk, setScopeAsk] = useState(null)
  const [scopeBusy, setScopeBusy] = useState(false)
  /** 151：批量更新的聚合确认框（L2 一次确认）与最近一次批量结果（L3 逐条入口/保留原结果） */
  const [batchScopeAsk, setBatchScopeAsk] = useState(null)
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchResult, setBatchResult] = useState(null)
  /** L3（核心接管）按 ext-tier 的 type-name 口径手打扩展 id */
  const [tierTyped, setTierTyped] = useState('')
  const [revokeAsk, setRevokeAsk] = useState(null)
  /** U50 批 2：市场 / 已装行的「选择版本」弹窗目标（null = 关闭） */
  const [versionFor, setVersionFor] = useState(null)
  const [market, setMarket] = useState(null)
  /** 008：市场列表当前页（1 基；默认第 1 页，每页 MARKET_PAGE_SIZE 条） */
  const [marketPage, setMarketPage] = useState(1)
  const [marketBusy, setMarketBusy] = useState('')
  /** 053b：`/status` 的 scriptContext 观测（拿不到就不画） */
  const [scriptCtx, setScriptCtx] = useState(null)
  /** 054：`/status` 的 scriptHealth（停用 / 退避），段底健康行读它 */
  const [scriptHealth, setScriptHealth] = useState(null)
  useEffect(() => {
    let dead = false
    get('/status').then((r) => {
      if (!dead && r?.ok !== false) {
        setScriptCtx(r?.scriptContext || null)
        setScriptHealth(r?.scriptHealth || null)
      }
    }).catch(() => {})
    return () => { dead = true }
  }, [market])
  /** 054：段底健康行 —— 已停用 N 个（卡住 M / 崩溃 K）；退避中 X 个（全 0 不画） */
  const scriptHealthLine = (() => {
    const rows: any[] = scriptHealth && typeof scriptHealth === 'object' ? (Object.values(scriptHealth) as any[]) : []
    const off = rows.filter((s) => s?.disabled === true)
    const cooling = rows.filter((s) => s?.disabled !== true && Number(s?.nextWarmAt) > Date.now()).length
    if (!off.length && !cooling) return ''
    const hang = off.filter((s) => s?.reason === 'hang').length
    const crash = off.filter((s) => s?.reason === 'crash').length
    return `已停用 ${off.length} 个（卡住 ${hang} / 崩溃 ${crash}）；退避中 ${cooling} 个`
  })()
  /** 5.6：搜索 / 分类 / 标签都在服务端筛，这里只存条件 */
  const [marketQuery, setMarketQuery] = useState('')
  const [marketCategory, setMarketCategory] = useState('')
  const [marketTag, setMarketTag] = useState('')
  const [marketProgress, setMarketProgress] = useState(null)
  /**
   * 市场数据源。国内直连 `raw.githubusercontent.com` / `codeload.github.com`
   * 经常被重置（面板报「连接被重置」），而 Gitee 是同一份仓库的镜像
   * （索引字节数实测完全一致），换过去就能用。
   */
  const [marketSrc, setMarketSrc] = useState('github')
  const [marketSrcUrl, setMarketSrcUrl] = useState('')
  const [marketSrcInfo, setMarketSrcInfo] = useState(null)
  /** 042：严格模式开关正在保存（防连点；值本身只认后端回来的那份） */
  const [strictBusy, setStrictBusy] = useState(false)
  /**
   * 045：历史消息出口的配置（`config.extensions.history`）。
   *
   * 单独从 `/config` 拉，不走 `extensions.get`：那份是「已装扩展」的清单，
   * 加一个与扩展无关的配置块进去会让两边的形状都变味。这里只读一次，
   * 保存后回读，保证界面上显示的就是磁盘上的。
   */
  const [hist, setHist] = useState(null)
  const [histBusy, setHistBusy] = useState(false)
  /**
   * B2：开发者模式（`config.extensions.devMode`）。与 hist 同一次 `/config`
   * 读取带回；为真时已装扩展行才显示「重载」按钮（默认关 = 生产不显示）。
   */
  const [devMode, setDevMode] = useState(false)
  /**
   * B3：开发者 · 源码安装卡片的状态（仅 devMode=true 时渲染）。
   * 走 `extensions.dev.installSource`；tier/scope 二次确认复用下面的
   * `scopeAsk` 弹窗（`kind:'source'`），绝不自动带 confirmScopes 重试。
   */
  const [srcRepo, setSrcRepo] = useState('')
  const [srcRef, setSrcRef] = useState('')
  const [srcSubdir, setSrcSubdir] = useState('')
  const [srcBusy, setSrcBusy] = useState(false)
  /**
   * B4 ToolDebug：`config.extensions.toolDebug / toolDebugAllowRun`（同一次 `/config` 带回）。
   * 卡片仅在 `devMode && toolDebug` 时显示；只读试跑另受 `toolDebugAllowRun` 控制。
   */
  const [toolDebug, setToolDebug] = useState(false)
  const [toolDebugAllowRun, setToolDebugAllowRun] = useState(false)
  const [tdRows, setTdRows] = useState([])
  const [tdTotal, setTdTotal] = useState(0)
  const [tdName, setTdName] = useState('')
  const [tdSession, setTdSession] = useState('')
  const [tdOk, setTdOk] = useState('')
  const [tdBusy, setTdBusy] = useState('')
  const [tdRunName, setTdRunName] = useState('roost_tools')
  const [tdRunArgs, setTdRunArgs] = useState('{}')
  const [tdRunOut, setTdRunOut] = useState(null)
  const loadHist = async () => {
    const r = await get('/config')
    setHist(r.ok === false ? null : (r.config?.extensions?.history || null))
    setDevMode(r.ok === false ? false : r.config?.extensions?.devMode === true)
    setToolDebug(r.ok === false ? false : r.config?.extensions?.toolDebug === true)
    setToolDebugAllowRun(r.ok === false ? false : r.config?.extensions?.toolDebugAllowRun === true)
  }
  /** B4：拉最近 ToolDebug 条目（过滤条件来自输入框，limit 固定 50） */
  const loadToolTrace = async () => {
    if (!devMode || !toolDebug) return
    const arg: any = { limit: 50 }
    if (String(tdName || '').trim()) arg.name = String(tdName).trim()
    if (String(tdSession || '').trim()) arg.sessionId = String(tdSession).trim()
    if (tdOk === 'true') arg.ok = true
    else if (tdOk === 'false') arg.ok = false
    setTdBusy((b) => (b === 'clear' || b === 'run' ? b : 'trace'))
    try {
      const r = await EXT_POST('extensions.toolDebug.trace', arg)
      if (r?.ok === false) { toast(r.message || r.reason || '读取失败'); return }
      setTdRows(Array.isArray(r?.rows) ? r.rows : [])
      setTdTotal(Number(r?.total) || 0)
    } finally {
      setTdBusy((b) => (b === 'trace' ? '' : b))
    }
  }
  useEffect(() => {
    if (devMode && toolDebug) loadToolTrace()
  }, [devMode, toolDebug])
  /**
   * 写一项历史出口的配置。
   *
   * 走 `/config?mode=patch`（与设置页同一条保存路径，深合并不动兄弟键）。
   * 数字项要挡 NaN：输入框清空时 `Number('')` 是 0，`maxLimit: 0` 会被
   * 后端夹成 1 —— 用户看到的是「我什么都没输，上限变成 1 条了」。
   */
  const saveHist = async (patch) => {
    const clean = { ...patch }
    for (const k of ['maxLimit', 'retentionDays']) {
      if (k in clean && (!Number.isFinite(clean[k]) || clean[k] < 0)) delete clean[k]
    }
    if (!Object.keys(clean).length) return
    setHistBusy(true)
    try {
      const r = await post('/config?mode=patch', { extensions: { history: clean } })
      if (r?.ok === false) { toast(r.error || r.message || '保存失败'); return }
      await loadHist()
    } finally { setHistBusy(false) }
  }
  const histCheck = (label, key, hint) => h('label', {
    style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 },
    title: hint,
  },
    h('input', {
      type: 'checkbox',
      checked: hist?.[key] === true,
      disabled: histBusy || !hist,
      onChange: (e) => saveHist({ [key]: e.target.checked }),
    }),
    label)
  const progressTimer = useRef(null)
  /** 025：3 秒后清空进度条共用一个句柄；新动作 / 卸载时清掉，避免旧定时器误清新进度 */
  const progressClearTimer = useRef(null)
  const marketFilters = () => ({ q: marketQuery, category: marketCategory, tag: marketTag })
  const stopProgress = () => {
    if (progressTimer.current) { clearInterval(progressTimer.current); progressTimer.current = null }
  }
  /**
   * 卸载时停掉轮询。
   *
   * 以前只在动作函数里 `stopProgress()`：安装请求还没回来就切到别的页，
   * 组件卸载了但 interval 还在，每 400ms 一直打 `market.progress`
   * （请求挂死的话永不停止）。
   */
  useEffect(() => () => { stopProgress(); clearMarketProgressTimer(progressClearTimer) }, [])
  /** 安装是单个 POST，中途拿不到响应体；用另一个只读 op 轮询阶段 */
  const startProgress = () => {
    stopProgress()
    clearMarketProgressTimer(progressClearTimer)
    progressTimer.current = setInterval(async () => {
      try {
        const r = await EXT_POST('extensions.market.progress', {})
        if (r?.ok !== false) setMarketProgress(r)
      } catch {}
    }, 400)
  }
  const loadMarket = async (refresh = false, filters = null) => {
    setMarketBusy('list')
    try {
      await loadMarketList(
        () => EXT_POST('extensions.market.list', { refresh, ...(filters || marketFilters()) }),
        { setMarket, setMarketPage, toast },
      )
    } finally { setMarketBusy('') }
  }
  /**
   * 015：装完之后「必填还差几项」——只提示、不拦截。
   *
   * 为什么只是提示：扩展是 MCP 子进程，装完就已经接入了，宿主**没有**独立的
   * 「启用」动作；老用户机器上存在「必填为空但一直在跑」的扩展，硬拦会让
   * 它们直接起不来（见 handoff/015 的 §一）。
   *
   * 安装接口的返回结构**不动**（会牵动别的调用方），所以从列表里按 id 取
   * 那一行的 `configStatus`——`load()` 本来就要拉这份清单，不额外发请求。
   *
   * @param {object} r 安装 / 卸载接口的返回
   * @param {string} fallbackId 请求里带的 id（返回没带 id 时兜底）
   * @param {object|null} fresh 刚刷新的清单
   * @returns {{id:string, missing:string[]}|null}
   */
  const installGapOf = (r, fallbackId, fresh) => {
    if (r?.ok !== true) return null
    const id = r.id || fallbackId
    const row = ((fresh?.rows) || []).find((x) => x.id === id)
    const missing = Array.isArray(row?.configStatus?.missing) ? row.configStatus.missing : []
    return missing.length ? { id, missing } : null
  }
  /**
   * 042 严格模式开关：写进 `config.json` 的 `extensions.strictRequired`。
   *
   * 走 `/config?mode=patch`（与设置页同一条保存路径，深合并不动 marketSource
   * 等兄弟键）；开关值只认 `extensions.get` 回来的那份，前端不自己存一份
   * —— 否则和磁盘漂移之后，面板显示的和真正生效的会是两件事。
   */
  const toggleStrict = async (on) => {
    setStrictBusy(true)
    try {
      const r = await post('/config?mode=patch', { extensions: { strictRequired: on } })
      if (r?.ok === false) { toast(r.error || r.message || '保存失败'); return }
      toast(on
        ? '严格模式已开：缺必填不能启用 / 更新；已启用的扩展不受影响'
        : '严格模式已关：必填缺失只提示，不拦启用')
      await load()
    } finally { setStrictBusy(false) }
  }
  const marketAct = async (op, id, extra = {}) => {
    setMarketBusy(id)
    if (op === 'extensions.market.install') startProgress()
    try {
      let r = await EXT_POST(op, { id, ...extra })
      /**
       * 扩展索要敏感权限（`say:write` / `proactive:write` 之类）：后端**不肯**
       * 直接装，回 `needs_scope_confirm`。这里必须把「要授什么」摆出来让用户
       * 点第二次，绝不自动带 `confirmScopes:true` 重试 —— 那样等于一键装顺带授权。
       */
      /**
       * 后端按 L0–L3 现算等级、逐条给人话后果（ext-tier.js）。
       * 这里把等级 / 风险 / 确认方式一起收进弹窗，绝不自动带
       * confirmScopes:true 重试 —— 那等于一键装顺带授权。
       */
      if (r?.reason === 'needs_scope_confirm' || r?.reason === 'needs_tier_confirm') {
        setTierTyped('')
        setScopeAsk({
          op, id,
          /** 强制重装的 force 要跟着确认框走，否则第二次请求会被「已是最新版」短路 */
          extra,
          /* 注：extra 同时保留 version，确认后重发仍装用户选的那个版本（087 §6.3 改坏点 ④） */
          /**
           * `kind === 'script'`（任务 032）：脚本的确认页文案与扩展不同——
           * 脚本没有 scope 令牌，它要的是「进程内能力」，按钮写成
           * 「我知道了，安装」比「授权并安装」更贴近实际发生的事。
           */
          kind: r.kind || '',
          scopes: r.scopes || [],
          tier: r.tier || '', tierLabel: r.tierLabel || '', tierColor: r.tierColor || '',
          confirm: r.confirm || '', risks: r.risks || [], message: r.message || '',
        })
        return r
      }
      /**
       * 042 严格模式：宿主在「启用 / 安装」那一刻就拒了（目录没落位、
       * 令牌记录也没写）。这里必须**点名缺哪几项**并一步跳到设置——
       * 只说一句「失败」，用户只会以为扩展坏了。
       */
      if (r?.reason === 'strict_required') {
        const miss = Array.isArray(r.missing) ? r.missing : []
        toast(`没启用：缺 ${miss.length} 项必填（${miss.join('、')}）。补齐后再点一次安装`)
        await openCfg(id)
        return
      }
      toast(r.message || (r.ok ? '完成' : '失败'))
      /**
       * 015：装完把「必填还差几项」摆出来，并展开设置区（只提示、不拦截）。
       *
       * 安装接口的返回结构不动（会牵动别的调用方），装完从列表里按 id 取那一行
       * 的 `configStatus`——`load()` 本来就要拉这份清单，不额外发请求。
       * 提示放在这里而不是上面那句：`missing` 要先拿到刷新后的清单才知道。
       */
      let fresh = null
      try { fresh = await load() } catch { /* 刷新失败不能吞掉安装结果 */ }
      /** B1：pin / follow 不是安装，不需要算「必填还差几项」（否则会误弹「已装好」并展开设置） */
      const gap = op === 'extensions.market.install' ? installGapOf(r, id, fresh) : null
      if (reloadExtPages) await reloadExtPages()
      if (market) await loadMarket(true, marketFilters())
      if (gap) {
        toast(`已装好，但还差 ${gap.missing.length} 项必填：${gap.missing.join('、')}`)
        /** 一步定位：直接展开这一行的设置区，不用再去找「设置」按钮 */
        await openCfg(gap.id)
      }
      return r
    } finally {
      stopProgress()
      scheduleMarketProgressClear(progressClearTimer, setMarketProgress)
      setMarketBusy('')
    }
  }
  /**
   * B3 源码安装：`repo / ref / subdir` → `extensions.dev.installSource`。
   * 返回 `needs_scope_confirm` / `needs_tier_confirm` 时复用同一个二次确认
   * 弹窗（`kind:'source'`，`extra` 带 repo/ref/subdir 供确认后重发）；
   * 成功 / 失败都 toast，成功后刷新已装清单与市场行。
   */
  const sourceInstallAct = async (extra = {}) => {
    const repo = srcRepo.trim()
    const ref = srcRef.trim()
    const subdir = srcSubdir.trim()
    setSrcBusy(true)
    try {
      const base: any = { repo, ref, ...(subdir ? { subdir } : {}) }
      const r = await EXT_POST('extensions.dev.installSource', { ...base, ...extra })
      if (r?.reason === 'needs_scope_confirm' || r?.reason === 'needs_tier_confirm') {
        setTierTyped('')
        setScopeAsk({
          op: 'extensions.dev.installSource',
          id: r.id || `${repo}@${ref}`,
          extra: { ...base, ...extra },
          kind: 'source',
          scopes: r.scopes || [],
          tier: r.tier || '', tierLabel: r.tierLabel || '', tierColor: r.tierColor || '',
          confirm: r.confirm || '', risks: r.risks || [], message: r.message || '',
        })
        return r
      }
      /** 批23 · 238（U-11）：与 marketAct 同一套严格模式分支——点名缺失项并展开设置 */
      if (r?.reason === 'strict_required') {
        const miss = Array.isArray(r.missing) ? r.missing : []
        toast(`没启用：缺 ${miss.length} 项必填（${miss.join('、')}）。补齐后再点一次安装`)
        await openCfg(r.id || `${repo}@${ref}`)
        return r
      }
      toast(r?.message || (r?.ok ? '已从源码安装' : '源码安装失败'))
      if (r?.ok) {
        try { await load() } catch { /* 刷新失败不吞结果 */ }
        if (reloadExtPages) await reloadExtPages()
        if (market) await loadMarket(true, marketFilters())
      }
      return r
    } finally {
      setSrcBusy(false)
    }
  }
  /**
   * U50 批 2：从「选择版本」弹窗里发起指定版本安装。
   *
   * 透传 `version` 走既有 `marketAct`（敏感 scope 的确认框会把 extra 里的
   * `version` 原样带回）；成功或转到权限确认弹窗就关闭版本弹窗，
   * 其它失败保留弹窗与 toast，方便重试。
   */
  const doVersionInstall = async (version, extra = {}) => {
    if (!versionFor) return
    const r = await marketAct('extensions.market.install', versionFor.id, { version, ...extra })
    if (r?.ok === true
      || r?.reason === 'needs_scope_confirm'
      || r?.reason === 'needs_tier_confirm') {
      setVersionFor(null)
    }
  }
  /**
   * 已装行 → 市场行多版本数据（同一 ExtSettingsBlock 内已有 market 状态，不新增请求）。
   * 找不到对应市场行 / 旧索引单版本 / 缺 installedVersion 时返回 null（静默隐藏按钮）。
   */
  const versionEntryForInstalled = (x) => {
    if (x.foreign) return null
    const mrow = Array.isArray(market?.rows)
      ? market.rows.find((r) => r && r.id === x.id)
      : null
    if (!mrow || !Array.isArray(mrow.versions)) return null
    const installedVersion = mrow.installedVersion || x.version || ''
    if (mrow.versions.length <= 1 || !installedVersion) return null
    return {
      id: x.id, name: x.name || x.id, installed: true,
      versions: mrow.versions, installedVersion,
    }
  }
  /**
   * B1 固定版本：已装行从同一份 market 行取 pin 字段（不额外发请求）。
   * 旧后端没有 `pinned` 字段 / 手写目录 / 市场还没拉回来时返回 null（不画徽章与按钮）。
   */
  const pinRowForInstalled = (x) => {
    if (x.foreign) return null
    const mrow = Array.isArray(market?.rows)
      ? market.rows.find((r) => r && r.id === x.id)
      : null
    return mrow && typeof mrow.pinned === 'boolean' ? mrow : null
  }
  const confirmScopeAct = async () => {
    const ask = scopeAsk
    if (!ask) return
    /** L3 要手打扩展 id；没打对就不发请求，连 confirmScopes 都不给 */
    if (ask.confirm === 'type-name' && String(tierTyped || '').trim() !== ask.id) {
      toast(`请输入扩展 id「${ask.id}」以确认接管风险`)
      return
    }
    setScopeBusy(true)
    startProgress()
    try {
      const r = await EXT_POST(ask.op, {
        id: ask.id, confirmScopes: true,
        ...(ask.extra || {}),
        ...(ask.tier ? { confirmTier: ask.tier } : {}),
      })
      toast(r.message || (r.ok ? '完成' : '失败'))
      /** 授权后重发这条路也是「装完」，同样要给必填提示（015） */
      let fresh = null
      try { fresh = await load() } catch { /* 刷新失败不能吞掉安装结果 */ }
      const gap = installGapOf(r, ask.id, fresh)
      if (reloadExtPages) await reloadExtPages()
      if (market) await loadMarket(true, marketFilters())
      if (gap) {
        toast(`已装好，但还差 ${gap.missing.length} 项必填：${gap.missing.join('、')}`)
        await openCfg(gap.id)
      }
    } finally {
      stopProgress()
      scheduleMarketProgressClear(progressClearTimer, setMarketProgress)
      setScopeBusy(false)
      setScopeAsk(null)
      setTierTyped('')
    }
  }
  /**
   * 脚本总开关（任务 032）。**默认开**（主人 2026-12-11 定）。
   *
   * 走 `/config?mode=patch` 而不是整份保存：这里只改一个键，整份提交
   * 会把用户在别的页签里没保存的改动一起覆盖掉。
   *
   * 停用之后市场段不展示、已装脚本也不加载 —— 所以写完必须重新拉一次
   * 市场（`scripts` 是服务端按当前开关算的），不能只改本地状态。
   */
  const toggleScripts = async (on) => {
    setMarketBusy('scripts')
    try {
      const r = await post('/config?mode=patch', { scripts: { enabled: on === true } })
      if (r?.ok === false) { toast(r.message || '改不了'); return }
      toast(on === true ? '脚本已启用' : '脚本已停用（已装的不再加载）')
      await loadMarket(true, marketFilters())
    } finally { setMarketBusy('') }
  }
  /**
   * 单个脚本切换执行形态（053b · S1）：写 `scripts.perScript[id].runtime`。
   * 切到 worker 前要确认 —— worker 形态下 api.* 变异步，脚本必须 await。
   */
  const toggleScriptRuntime = async (id, next) => {
    if (next === 'worker' && !window.confirm(
      'worker 形态下脚本跑在独立线程：崩溃 / 死循环不再拖垮宿主，但 api.llm / api.memory / api.history 都是异步的，脚本必须 await。切过去？')) return
    setMarketBusy(`rt:${id}`)
    try {
      const r = await post('/config?mode=patch', { scripts: { perScript: { [id]: { runtime: next } } } })
      if (!r?.ok) throw new Error(r?.message || '切换失败')
      await loadMarket(true, marketFilters())
    } catch (e) { toast?.(String(e?.message ?? e), 'bad') } finally { setMarketBusy('') }
  }
  /** 054：重试已停用脚本 —— 清 disabled + 清计数 + 立刻预热 */
  const retryScript = async (id) => {
    setMarketBusy(`rt:${id}`)
    try {
      const r = await post('/scripts/retry', { id })
      if (!r?.ok) throw new Error(r?.message || '重试失败')
      await loadMarket(true, marketFilters())
    } catch (e) { toast?.(String(e?.message ?? e), 'bad') } finally { setMarketBusy('') }
  }
  const checkUpdates = async () => {
    setMarketBusy('updates')
    try {
      const r = await EXT_POST('extensions.market.updates', {})
      const rows = r?.rows || []
      toast(rows.length ? `${rows.length} 个扩展有新版` : (r?.ok === false ? (r.message || '检查失败') : '都是最新版'))
      await loadMarket(true, marketFilters())
    } finally { setMarketBusy('') }
  }
  /**
   * 全部更新（V2 借鉴：市场批量更新）。
   *
   * 顺序由服务端做——`installInner` 有进程内锁，`registry.install()` 的
   * 原子 rename 在扩展占着目录时会 EBUSY，并发只会互相阻塞。这里只负责
   * 确认、进度轮询与「哪几条没成功」的回报。
   *
   * 逐条失败不当整体失败：装成功的已经生效了，不能因为一条失败就让人重装一遍。
   */
  const updateAllMarket = async () => {
    setMarketBusy('updateAll')
    startProgress()
    try {
      const r = await EXT_POST('extensions.market.updateAll', {})
      const results = Array.isArray(r?.results) ? r.results : []
      /** C-06/112：真正更新成功的行（pin/L3 skipped 行的 ok:true 只是「跳过」不算更新） */
      const updated = results.filter((x) => x && x.ok === true && x.skipped === undefined)
      setBatchResult(results.length ? { rows: results, message: r?.message || '' } : null)
      const needConfirm = batchConfirmRowsOf(results)
      const bad = results.filter((x) => !x.ok)
      if (needConfirm.length) {
        /**
         * 151：需要权限确认的 L2 行弹一次聚合确认框——逐项展示扩展名、
         * 所需 scope 与 risks；**绝不自动带 confirmScopes:true 重试**，
         * 用户点确认才发那一次请求，取消/关闭不发任何请求。
         */
        setBatchScopeAsk({ rows: needConfirm })
      } else if (!results.length) toast(r?.message || (r?.ok === false ? '全部更新失败' : '没有需要更新的扩展'))
      else if (!bad.length) toast(`已更新 ${updated.length} 个扩展`)
      else {
        /** 只要有一条要单独确认权限，就把 id 点出来，别让人去猜 */
        const need = bad.filter((x) => x.reason === 'needs_scope_confirm' || x.reason === 'needs_tier_confirm')
        toast(need.length
          ? `更新了 ${updated.length} 个；${need.length} 个要单独确认权限：${need.map((x) => x.id).join('、')}`
          : `更新了 ${updated.length} 个；${bad.length} 个失败：${bad.map((x) => x.name || x.id).join('、')}`)
      }
      const fresh = await load()
      /** 008：复用更新后这一次 `load()`（extensions.get）的清单，给结果区判「已更新但加载/预热失败」 */
      if (results.length) {
        setBatchResult({ rows: results, message: r?.message || '', health: extHealthSnap(fresh) })
      }
      if (reloadExtPages) await reloadExtPages()
      if (market) await loadMarket(true, marketFilters())
    } finally {
      stopProgress()
      scheduleMarketProgressClear(progressClearTimer, setMarketProgress)
      setMarketBusy('')
    }
  }
  /**
   * 151：聚合确认后**只发一次**带 confirmScopes:true 的批量更新；不循环弹窗。
   * L3 行仍由结果区的逐条「单独确认」入口走单条 type-name 流程。
   */
  const confirmBatchScopesAct = async () => {
    const ask = batchScopeAsk
    if (!ask || batchBusy) return
    setBatchBusy(true)
    setMarketBusy('updateAll')
    startProgress()
    try {
      const r = await EXT_POST('extensions.market.updateAll', { confirmScopes: true })
      const rows = Array.isArray(r?.results) ? r.results : []
      setBatchResult(rows.length ? { rows, message: r?.message || '' } : null)
      toast(r?.message || (rows.length ? `已更新 ${rows.filter((x) => x.ok).length} 个扩展` : '更新完成'))
      setBatchScopeAsk(null)
      const fresh = await load()
      /** 008：同上，复用这一次 extensions.get 结果做加载/预热失败分类 */
      if (rows.length) {
        setBatchResult({ rows, message: r?.message || '', health: extHealthSnap(fresh) })
      }
      if (reloadExtPages) await reloadExtPages()
      if (market) await loadMarket(true, marketFilters())
    } finally {
      stopProgress()
      scheduleMarketProgressClear(progressClearTimer, setMarketProgress)
      setMarketBusy('')
      setBatchBusy(false)
    }
  }
  const revokeMarket = async (id) => {
    setMarketBusy(id)
    try {
      const r = await EXT_POST('extensions.market.revoke', { id, reason: 'panel' })
      toast(r.message || (r.ok ? '已停用' : '停用失败'))
      await load()
      if (reloadExtPages) await reloadExtPages()
      await loadMarket(true, marketFilters())
    } finally {
      setMarketBusy('')
      setRevokeAsk(null)
    }
  }
  /**
   * 「复制一份来改」（2026-11-27）。
   *
   * 为什么要有：用户想改的是「某个已装扩展的某个行为」，从零开始写要先读一遍
   * 别人的实现。复制成一个新 id 再改，比对着看快得多。
   *
   * 新 id 让用户自己填并**当场校验**（和后端同一条正则）：只自动加 `-copy`
   * 的话，复制第二次就撞名，用户还得自己猜该叫什么。
   */
  const [forkFor, setForkFor] = useState('')
  const [forkId, setForkId] = useState('')
  const [forkName, setForkName] = useState('')
  const [forkBusy, setForkBusy] = useState(false)
  /** 074：正在重试预热的扩展 id -> true（防连点；按 id 独立） */
  const [extRetrying, setExtRetrying] = useState({})
  /** 204（G1-27 U58 残余）：broken 行「重试」的防连点标记，按行 key 独立 */
  const [svcRetrying, setSvcRetrying] = useState({})

  const doFork = async () => {
    setForkBusy(true)
    try {
      const r = await post('/extensions/fork', {
        id: forkFor, newId: forkId.trim(), name: forkName.trim() || undefined,
      })
      if (r?.ok === false) { toast(r.message || '复制失败'); return }
      toast(r.message || '复制好了')
      setForkFor(''); setForkId(''); setForkName('')
      /** 复制完下一步就是让 AI 改它：话术直接进剪贴板，省一次点击 */
      if (r?.prompt) {
        try { await navigator.clipboard.writeText(r.prompt) } catch { /* 剪贴板不可用就算了 */ }
      }
      await load()
      if (reloadExtPages) reloadExtPages()
    } finally { setForkBusy(false) }
  }

  /** 打开扩展目录（宿主侧 spawn 文件管理器，前端拿不到本地路径） */
  const [openBusy, setOpenBusy] = useState('')
  const openExtDir = async (id) => {
    setOpenBusy(id || '@root')
    try {
      const r = await post('/extensions/open', id ? { id } : {})
      if (!r?.ok) { toast(r.message || '打开失败'); return }
      toast(r.message || '已打开')
    } finally { setOpenBusy('') }
  }

  /** 「复制给 DSH 的话」：路径与文档地址由宿主拼，前端只管进剪贴板 */
  const copyExtPrompt = async (id) => {
    const r = await get('/extensions/prompt' + (id ? `?id=${encodeURIComponent(id)}` : ''))
    if (!r?.ok) { toast(r.message || '拿不到话术'); return }
    try {
      await navigator.clipboard.writeText(r.prompt)
      toast(id ? '复制好了，粘给 DSH 让它改这个扩展' : '复制好了，粘给 DSH')
    } catch {
      toast('复制失败，手动选一下吧')
    }
  }

  const load = async () => {
    const r = await EXT_POST('extensions.get')
    setData(r)
    const d = {}
    for (const x of (r.rows || [])) d[x.id] = x.usage
    setDrafts(d)
    /** 把清单原样交回去：装完要按 id 找那一行的 `configStatus`，不必再拉一次。 */
    return r
  }
  /**
   * 074：重试一个扩展的预热（U51）。
   * 后端只清退避 + 异步重踢，立刻回 `waiting: true`；这里刷新一次清单并提示，
   * 结果由下一次刷新（或再次点开页面）体现。按 id 记 busy 防连点。
   */
  const retryExtWarm = async (id) => {
    setExtRetrying((m) => ({ ...m, [id]: true }))
    try {
      const r = await EXT_POST('extensions.retry', { id })
      if (r?.ok === false) { toast(r.message || '重试失败'); return }
      toast(`已重新触发「${id}」预热，稍后刷新查看结果`)
      await load()
    } finally {
      setExtRetrying((m) => { const n = { ...m }; delete n[id]; return n })
    }
  }
  /**
   * 204（G1-27 U58 残余）：broken 行的「重试」——只重拉当前页已有列表数据，
   * 复用现有函数（extensions.get / extensions.market.list；/status 随 market 刷新），
   * 零新路由；点击期间按行禁用防连点，失败 toast。
   */
  const retryService = async (key) => {
    if (svcRetrying[key]) return
    setSvcRetrying((m) => ({ ...m, [key]: true }))
    try {
      const r = await load()
      if (r?.ok === false) { toast(r.message || '刷新失败'); return }
      if (showMarket) await loadMarket(true, marketFilters())
    } catch (e) {
      toast('刷新失败：' + (e?.message || e))
    } finally {
      setSvcRetrying((m) => { const n = { ...m }; delete n[key]; return n })
    }
  }
  /** 进扩展页就把市场拉出来，别让用户自己找「加载市场」按钮 */
  const loadSource = async () => {
    try {
      const r = await EXT_POST('extensions.market.source', {})
      if (r?.ok !== false) {
        setMarketSrcInfo(r)
        setMarketSrc(r.source || 'github')
        setMarketSrcUrl(r.customUrl || '')
      }
    } catch { /* 读不到就按默认 github 显示 */ }
  }
  const saveSource = async () => {
    setMarketBusy('source')
    try {
      /**
       * 只在 `custom` 时才提交地址：预设源也提交会把用户之前填的自建地址
       * 冲成空串，切回「自定义」就得重填一遍。
       */
      const r = await EXT_POST('extensions.market.source', {
        set: true,
        source: marketSrc,
        ...(marketSrc === 'custom' ? { indexUrl: marketSrcUrl } : {}),
      })
      if (r?.ok === false) { toast(r.message || '保存失败'); return }
      toast('已切换数据源，正在重新拉取…')
      await loadSource()
      await loadMarket(true, marketFilters())
    } finally { setMarketBusy('') }
  }
  useEffect(() => { load(); loadSource(); loadHist() }, [])
  /** 5.6：筛选条件变了重查（250ms 防抖），别每敲一个字都打一次索引 */
  useEffect(() => {
    /** 008：任何筛选变更 / 重置都回第 1 页（清掉旧页码，避免筛完落到空页） */
    setMarketPage(1)
    const t = setTimeout(() => loadMarket(false, {
      q: marketQuery, category: marketCategory, tag: marketTag,
    }), 250)
    return () => clearTimeout(t)
  }, [marketQuery, marketCategory, marketTag])
  const save = async (id) => {
    setSaving(id)
    try {
      const r = await EXT_POST('extensions.usage.save', { id, usage: drafts[id] ?? '' })
      /** 后端会把超 200 字截断；不告诉用户就是「存了却少了一截」的静默数据丢失。 */
      const cut = r.ok && r.truncated ? `（超过 200 字，已截断保存，实际 ${r.bytes} 字节）` : ''
      toast(`${r.message || (r.ok ? '已保存' : '保存失败')}${cut}`)
      await load()
    } finally { setSaving('') }
  }

  /**
   * 扩展设置：读 / 写 / 递归渲染。
   *
   * 字段类型由扩展在 `plugin.json` 的 `config` 里声明，前端不猜：
   * string / number / boolean / select / array / object（嵌套最多两层）。
   * 敏感项（`secret: true`）永远拿不到明文，只显示「已设置 / 未设置」。
   */
  const openCfg = async (id) => {
    /** 再点一次同一个 = 收起；一次只展开一个，避免长列表里挂十几份表单。 */
    if (cfgFor === id) { setCfgFor(''); setCfgData(null); setCfgErr(''); return }
    setCfgFor(id); setCfgData(null); setCfgDraft({}); setCfgSecrets({}); setCfgErr('')
    const r = await EXT_POST('extensions.config.get', { id })
    setCfgData(r)
    setCfgDraft(r.values || {})
    if (!r.ok) setCfgErr(r.message || '读不到设置')
  }
  const cfgGet = (path) => path.reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), cfgDraft)
  const cfgSet = (path, v) => {
    const next = { ...cfgDraft }
    let cur = next
    for (let i = 0; i < path.length - 1; i++) {
      const k = path[i]
      cur[k] = { ...(cur[k] && typeof cur[k] === 'object' && !Array.isArray(cur[k]) ? cur[k] : {}) }
      cur = cur[k]
    }
    cur[path[path.length - 1]] = v
    setCfgDraft(next)
  }
  const saveCfg = async (id) => {
    setCfgBusy(true); setCfgErr('')
    try {
      /** `undefined` = 不动；`''` = 清除；字符串 = 覆盖。三者不能混。 */
      const secrets = {}
      for (const [k, v] of Object.entries(cfgSecrets)) if (v !== undefined) secrets[k] = v
      const r = await EXT_POST('extensions.config.save', { id, values: cfgDraft, secrets })
      if (!r.ok) { setCfgErr(r.message || '保存失败'); return }
      toast(r.message || '已保存')
      /** 存完重读：后端会把默认值补齐，界面要和盘上一致。 */
      const fresh = await EXT_POST('extensions.config.get', { id })
      setCfgData(fresh)
      setCfgDraft(fresh.values || {})
      setCfgSecrets({})
      /** 存完把「显示明文」也收回：输入框已清空，留着明文状态没有意义 */
      setCfgShown({})
    } finally { setCfgBusy(false) }
  }
  const labelStyle = { display: 'block', fontSize: 11, opacity: 0.7, marginBottom: 2 }
  const fieldBox = { marginTop: 8 }
  const renderCfgField = (f, parentPath = []) => {
    const path = [...parentPath, f.key]
    const k = path.join('.')
    if (f.secret) {
      const typed = cfgSecrets[f.key]
      const isSet = Boolean(cfgData?.secretSet?.[f.key])
      const shown = cfgShown[f.key] === true
      const state = typed === undefined ? (isSet ? '已设置（留空不改）' : '未设置')
        : typed === '' ? '保存后清除' : '保存后覆盖'
      return h('div', { key: k, style: fieldBox },
        h('span', { style: labelStyle }, `${f.label}${f.required ? ' *' : ''}`),
        h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
          h('input', {
            className: 'roost-input', type: shown ? 'text' : 'password', autoComplete: 'new-password',
            placeholder: isSet ? '已设置，留空不改' : '未设置',
            value: typed === undefined ? '' : typed,
            onChange: (e) => setCfgSecrets({ ...cfgSecrets, [f.key]: e.target.value }),
          }),
          /**
           * 显隐只切 `type`，不动值、不发请求。
           *
           * 留着按钮而不是默认明文：cookie / token 这类东西在面板上
           * 明文常驻，旁边站个人就看见了；但完全不给看，打错一个字符
           * 只能整串重填——两种都难受，所以做成「要看的时候才看」。
           */
          h('button', {
            type: 'button', className: 'roost-btn',
            title: shown ? '隐藏这次输入的内容' : '显示这次输入的内容（只影响本机这次输入）',
            onClick: () => setCfgShown({ ...cfgShown, [f.key]: !shown }),
          }, shown ? '隐藏' : '显示'),
          isSet && typed === undefined
            ? h('button', {
                type: 'button', className: 'roost-btn',
                onClick: () => setCfgSecrets({ ...cfgSecrets, [f.key]: '' }),
              }, '清除')
            : null,
        ),
        h('span', { style: { ...labelStyle, marginTop: 2 } }, state),
      )
    }
    if (f.type === 'object') {
      return h('fieldset', {
        key: k,
        style: { marginTop: 8, padding: '4px 8px 8px', border: '1px solid color-mix(in srgb, currentColor 18%, transparent)', borderRadius: 6 },
      },
        h('legend', { style: { fontSize: 11, opacity: 0.75, padding: '0 4px' } }, f.label),
        (f.properties || []).map((c) => renderCfgField(c, path)))
    }
    const val = cfgGet(path)
    let control = null
    if (f.type === 'boolean') {
      return h('label', { key: k, style: { ...fieldBox, display: 'flex', gap: 6, alignItems: 'center' } },
        h('input', {
          type: 'checkbox', checked: val === true,
          onChange: (e) => cfgSet(path, e.target.checked),
        }),
        h('span', null, f.label))
    }
    if (f.type === 'select') {
      const cur = val === undefined ? '' : String(val)
      /** 没有值又没默认值时补一个占位项：否则浏览器默认显示第一项，看着像已经选了。 */
      const known = (f.options || []).some((o) => o.value === cur)
      control = h(Dropdown, {
        className: 'roost-input', value: cur,
        onChange: (e) => cfgSet(path, e.target.value),
      },
        known ? null : h('option', { key: '__unset', value: '' }, '（未设置）'),
        (f.options || []).map((o) => h('option', { key: o.value, value: o.value }, o.label)))
    } else if (f.type === 'number') {
      control = h('input', {
        className: 'roost-input', type: 'number',
        min: f.min, max: f.max, step: f.integer ? 1 : 'any',
        value: val === undefined ? '' : String(val),
        onChange: (e) => cfgSet(path, e.target.value),
      })
    } else if (f.type === 'array') {
      /** 逐行一项：用逗号会吃掉用户正在输入的逗号，换行不会。 */
      control = h('textarea', {
        className: 'roost-input', rows: 3, style: { width: '100%' },
        placeholder: '每行一项',
        value: Array.isArray(val) ? val.join('\n') : '',
        onChange: (e) => cfgSet(path, e.target.value.split('\n')),
      })
    } else if (f.multiline) {
      /**
       * 清单里写了 `multiline: true` 的字符串：渲染成多行。
       *
       * 以前这类字段只能是单行 input，hint 写着「一行一个」却输不进
       * 第二行。值仍是**字符串**，不换成 array —— 换类型会让已经存着的
       * 字符串变非法值，用户下一次保存就把内容清空了。
       *
       * 旧宿主看不到这个标志，会走下面的单行分支，行为不变。
       */
      control = h('textarea', {
        className: 'roost-input', rows: 4, style: { width: '100%' },
        maxLength: f.maxLength,
        placeholder: f.placeholder || '',
        value: val === undefined ? '' : String(val),
        onChange: (e) => cfgSet(path, e.target.value),
      })
    } else {
      control = h('input', {
        className: 'roost-input', type: 'text', maxLength: f.maxLength,
        placeholder: f.placeholder || '',
        value: val === undefined ? '' : String(val),
        onChange: (e) => cfgSet(path, e.target.value),
      })
    }
    return h('div', { key: k, style: fieldBox },
      h('span', { style: labelStyle }, `${f.label}${f.required ? ' *' : ''}`),
      control,
      f.hint ? h('span', { style: { ...labelStyle, marginTop: 2 } }, f.hint) : null)
  }
  /**
   * 008（002 §2.3 ⑦-1 / ⑦-2）：市场分页派生状态、上下分页条与批量更新分类结果。
   *
   * 分页只换当前页切片（纯前端，不重新请求）；≤30 条（含空列表）不渲染分页条。
   * 批量结果只展示「有问题的行」：未更新 / 已更新但有警告 / 已更新但加载预热失败 /
   * 需单独确认；成功且无警告不刷屏。
   */
  const marketRowsAll = Array.isArray(market?.rows) ? market.rows : []
  const marketTotalPages = marketPageCount(marketRowsAll.length, MARKET_PAGE_SIZE)
  const marketCurPage = marketPageClamp(marketPage, marketTotalPages)
  const marketShown = marketPageSlice(marketRowsAll, marketCurPage, MARKET_PAGE_SIZE)
  const marketPager = (where) => h('nav', {
    className: 'ov-pager',
    'aria-label': where === 'top' ? '扩展市场列表上方分页' : '扩展市场列表下方分页',
    style: { marginTop: 6, marginBottom: 6, flexWrap: 'wrap' },
  },
    h('button', {
      type: 'button', 'aria-label': '上一页',
      disabled: marketCurPage <= 1,
      onClick: () => setMarketPage(Math.max(1, marketCurPage - 1)),
    }, '‹'),
    marketPageNumbers(marketCurPage, marketTotalPages).map((n, i) => (n === '…'
      ? h('span', { key: `pg-gap-${i}`, className: 'roost-note', style: { margin: 0 } }, '…')
      : h('button', {
          key: `pg-${n}`, type: 'button',
          'aria-label': `第 ${n} 页`,
          'aria-current': n === marketCurPage ? 'page' : undefined,
          disabled: n === marketCurPage,
          onClick: () => setMarketPage(n),
          style: n === marketCurPage
            ? { fontWeight: 650, borderColor: 'var(--accent, #3b82f6)' }
            : undefined,
        }, String(n)))),
    h('button', {
      type: 'button', 'aria-label': '下一页',
      disabled: marketCurPage >= marketTotalPages,
      onClick: () => setMarketPage(Math.min(marketTotalPages, marketCurPage + 1)),
    }, '›'),
  )
  const batchIssues = batchResult ? classifyUpdateResults(batchResult.rows, batchResult.health) : []
  return h(Sec, {
    title: part === 'market' ? '扩展市场' : part === 'installed' ? '已装扩展' : '扩展市场 / 已装扩展',
    right: h('button', {
      type: 'button', className: 'roost-btn',
      onClick: () => { setMarketPage(1); load(); loadMarket(true, marketFilters()) },
    }, '刷新'),
  },
    ...(showMarket ? [
    h('div', { className: 'roost-note' },
      data?.enabled
        ? '总开关：开 —— 扩展说明会进 QQ 会话提示词。'
        : '总开关：关 —— 清单还在、已发令牌照常，只是不挂 usage section。去「权限 → 高级 · 新功能」打开「用户扩展」。'),
    data?.status?.authFailed
      ? h('div', { className: 'roost-note', style: { color: 'var(--bad)' } },
          `⚠ ${data.status.hintAuthFailed}：${(() => {
            /**
             * 说清「是谁」和「下一步」。
             *
             * 以前固定一句「检查令牌是否被吊销或凭据缺失」——用户照着去查令牌，
             * 而令牌往往是好的。真实原因按出现频率排：
             *   1. 面板上把扩展停用了，DSH 里的进程还在跑（令牌已不被认）
             *   2. 备份还原 / 换数据目录后 secrets 丢了，宿主重发了新令牌
             *   3. 手动改过 api-clients.json
             */
            const who = String(data.status.authFailedWho || '');
            const off = Array.isArray(data.status.disabledClients) ? data.status.disabledClients : [];
            if (who.startsWith('disabled ext:')) {
              return `「${who.slice('disabled ext:'.length)}」已被停用，但它的进程可能还在跑（宿主已经不认它的令牌）。重新启用后要重启 DSH 才会生效；不打算再用了就卸载它，这行字会跟着记录一起消失。`;
            }
            if (off.length) {
              return `这些扩展被停用了：${off.join('、')}。它们的进程如果还在跑就会一直 401 —— 重启 DSH 即可；不打算再用了就卸载，这行字会跟着消失。`;
            }
            if (who === 'unknown-token') {
              return '令牌对不上（常见原因：备份还原后 secrets 丢了、手动改过、或者换了数据目录）。重新签发一次，再重启 DSH。';
            }
            if (who === 'no-token') return '扩展在调 /v1 但没带令牌，检查它的启动环境里有没有注入 DSH_ROOST_TOKEN。';
            return '检查令牌是否被吊销或凭据缺失。';
          })()}`)
      : null,
    data?.status?.regenerated
      ? h('div', { className: 'roost-note', style: { color: 'var(--warn)' } },
          `✓ ${data.status.hintRegenerated}：备份还原后 secrets 缺失，宿主已补发新令牌；旧令牌立即 401。`)
      : null,
    h('div', { className: 'roost-note', style: { marginTop: 8 } },
      '从插件市场安装或更新扩展。',
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' } },
        h('span', { className: 'roost-faint' }, '数据源'),
        h(Dropdown, {
          className: 'roost-input',
          value: marketSrc,
          onChange: (e) => setMarketSrc(e.target.value),
        },
        h('option', { value: 'github' }, 'GitHub（官方）'),
        h('option', { value: 'gitee' }, 'Gitee（镜像，国内更稳）'),
        h('option', { value: 'custom' }, '自建 / 自定义地址')),
        marketSrc === 'custom'
          ? h('input', {
              className: 'roost-input',
              style: { minWidth: 260 },
              placeholder: 'https://…/index.json',
              value: marketSrcUrl,
              onChange: (e) => setMarketSrcUrl(e.target.value),
            })
          : null,
        h('button', {
          type: 'button', className: 'roost-btn',
          disabled: marketBusy === 'source',
          onClick: saveSource,
        }, marketBusy === 'source' ? '切换中…' : '应用'),
        marketSrcInfo?.indexUrl
          ? h('span', { className: 'roost-faint', style: { wordBreak: 'break-all' } },
              `当前：${marketSrcInfo.indexUrl}`)
          : null,
      ),
      h('div', { className: 'roost-faint', style: { marginTop: 4 } },
        'GitHub 拉不动（提示「连接被重置」）时换成 Gitee：同一份仓库的镜像，索引内容一样。'),
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 } },
        h('button', {
          type: 'button', className: 'roost-btn', disabled: marketBusy === 'list',
          onClick: () => { setMarketPage(1); loadMarket(true, marketFilters()) },
        }, marketBusy === 'list' ? '拉取中…' : '刷新市场'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: !!marketBusy,
          onClick: checkUpdates,
        }, marketBusy === 'updates' ? '检查中…' : '检查更新'),
        /**
         * 全部更新：只在真有「已装 + 有更新 + 不是手写目录 + 没被撤回」的条目时出现。
         * 二次确认用 ConfirmLink：一次会重下好几个包，误点代价是几分钟。
         */
        (market?.rows || []).some((x) => x.updateAvailable && !x.foreign && !x.revoked)
          ? h(ConfirmLink, {
              label: `全部更新（${(market?.rows || []).filter((x) => x.updateAvailable && !x.foreign && !x.revoked).length}）`,
              confirmLabel: `确认更新 ${(market?.rows || []).filter((x) => x.updateAvailable && !x.foreign && !x.revoked).length} 个`,
              danger: false,
              disabled: !!marketBusy,
              onConfirm: updateAllMarket,
            })
          : null,
        market?.repo ? h('span', { className: 'roost-code' }, `${market.repo}@${market.branch}`) : null,
      ),
      /** 5.6：搜索 / 分类 / 标签，条件交给服务端筛 */
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8, alignItems: 'center' } },
        h('input', {
          className: 'roost-input', style: { flex: '1 1 200px' },
          placeholder: '搜名字 / id / 描述 / 标签 / 作者',
          value: marketQuery, onChange: (e) => setMarketQuery(e.target.value),
        }),
        h(Dropdown, {
          className: 'roost-input', style: { flex: '0 1 170px' },
          value: marketCategory, onChange: (e) => setMarketCategory(e.target.value),
        },
          h('option', { value: '' }, `全部分类${market?.total ? `（${market.total}）` : ''}`),
          (market?.facets?.categories || []).map((c) =>
            h('option', { key: c.value, value: c.value }, `${c.value}（${c.count}）`))),
        marketTag
          ? h('button', {
              type: 'button', className: 'roost-btn',
              onClick: () => setMarketTag(''),
            }, `标签：${marketTag} ×`)
          : null,
        h('span', { className: 'roost-note', style: { margin: 0 } },
          market ? marketPageSummary(marketRowsAll.length, marketCurPage, MARKET_PAGE_SIZE) : ''),
      ),
      /** 008：上方分页条（仅 >30 条时渲染；空列表 / 少条目保持旧观感） */
      marketRowsAll.length > MARKET_PAGE_SIZE
        ? marketPager('top')
        : null,
      /** 5.6：下载 / 校验 / 落位分阶段显示，不再只是一个转圈 */
      marketProgress && marketProgress.phase !== 'idle'
        ? h('div', { style: { marginTop: 8 } },
            h('div', { className: 'roost-note' },
              `${marketProgress.label || marketProgress.phase} · ${marketProgress.message || marketProgress.id}`),
            h('div', {
              style: {
                height: 6, marginTop: 4, borderRadius: 3, overflow: 'hidden',
                background: 'var(--line, rgba(128,128,128,.3))',
              },
            }, h('div', {
              style: {
                width: `${Number(marketProgress.percent) || 0}%`, height: '100%',
                background: 'var(--good, #3b82f6)', transition: 'width .3s',
              },
            })),
          )
        : null,
      market && !market.ok
        ? h('div', { style: { color: 'var(--bad)', marginTop: 4 } }, market.message || '索引拉取失败')
        : null,
      /**
       * 008（002 §2.3 ⑦-2）：最近一次批量更新结果区——分类展示「未更新 / 已更新但有警告 /
       * 已更新但加载预热失败 / 需单独确认」；成功且无警告的行不摆出来，保留 toast 计数。
       * 失败态只基于既有 reason/warnings 与更新后那一次 extensions.get 的
       * loadErrors/serviceState，不等待、不轮询、不伪造 MCP 启动失败。
       */
      batchIssues.length
        ? h('div', { style: { marginTop: 8 } },
            h('div', { className: 'roost-note' }, batchResult.message || '上次批量更新结果'),
            h('div', { className: 'roost-list', style: { marginTop: 4 } },
              batchIssues.map((c) => h('div', { key: `batch-${c.id}`, className: 'ext-row' },
                h('span', { className: 't' }, `${c.name || c.id} · ${c.id}`,
                  h('span', { className: 'd' }, ` · ${c.text}`)),
                c.kind === 'confirm'
                  ? h('button', {
                      type: 'button', className: 'roost-btn', style: { marginTop: 6 },
                      disabled: marketBusy === c.id || !!scopeAsk || !!revokeAsk || !!batchScopeAsk || batchBusy,
                      onClick: () => marketAct('extensions.market.install', c.id),
                    }, '单独确认')
                  : null,
                c.kind === 'load_failed'
                  ? h('div', { style: { display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' } },
                      h('button', {
                        type: 'button', className: 'roost-btn',
                        title: '打开这个扩展的设置补齐必填 / 依赖',
                        onClick: () => openCfg(c.id),
                      }, '去配置'),
                      h('button', {
                        type: 'button', className: 'roost-btn',
                        title: '重新触发一次加载/预热；结果稍后刷新查看',
                        disabled: extRetrying[c.id] === true,
                        onClick: () => retryExtWarm(c.id),
                      }, extRetrying[c.id] ? '重试中…' : '重试'))
                  : null,
                /** 市场页也能就地「去配置」：复用已装行的设置表单（openCfg 读同一份） */
                c.kind === 'load_failed' && cfgFor === c.id && cfgData
                  ? h('div', {
                      style: {
                        marginTop: 8, paddingTop: 8,
                        borderTop: '1px dashed color-mix(in srgb, currentColor 20%, transparent)',
                      },
                    },
                      h('div', { className: 'roost-diag-h' }, `设置 · ${c.id}`),
                      cfgErr ? h('div', { className: 'roost-note', style: { color: 'var(--bad)' } }, cfgErr) : null,
                      !cfgData.spec || !cfgData.spec.length
                        ? h('div', { className: 'roost-empty' }, cfgData.message || '这个扩展没有声明设置项')
                        : h('div', null,
                            cfgData.spec.map((f) => renderCfgField(f)),
                            h('div', { style: { marginTop: 10, display: 'flex', gap: 8, alignItems: 'center' } },
                              h('button', {
                                type: 'button', className: 'roost-btn',
                                disabled: cfgBusy || !cfgData.canEdit,
                                onClick: () => saveCfg(c.id),
                              }, cfgBusy ? '保存中…' : '保存设置'),
                              h('span', { className: 'roost-note' },
                                cfgData.canEdit
                                  ? '保存后需要重连（或重启 DSH）才生效'
                                  : '用户手写的扩展只读'),
                            ),
                          ),
                    )
                  : null,
              ))))
        : null,
      marketShown.length
        ? h('div', { className: 'roost-list', style: { marginTop: 6 } },
            marketShown.map((x) => h('div', { key: x.id, className: 'ext-row' },
              h('span', { className: 't' },
                `${x.name} · ${x.id}`,
                h('span', { className: 'd' }, ` · ${x.category || '其它'} · ${x.transport}${x.author ? ` · ${x.author}` : ''}`),
                x.revoked ? h('span', { className: 'd', style: { color: 'var(--bad)' } }, ' · 已撤回') : null,
                x.updateAvailable ? h('span', { className: 'd', style: { color: 'var(--warn)' } }, ' · 有更新') : null,
                /** 151：运行时预检发现当前宿主装不上（未知 scope / minHost 不满足）时给出原因 */
                x.incompatible
                  ? h('span', {
                      className: 'd',
                      style: { color: 'var(--warn)' },
                      title: String(x.incompatible),
                    }, ` · 不兼容：${x.incompatible}`)
                  : null,
                /** B1：固定版本徽章（旧后端无 pinned 字段 → 不画） */
                x.pinned === true
                  ? h('span', {
                      className: 'd',
                      style: { color: 'var(--accent, #3b82f6)' },
                      title: `已固定 v${x.pinnedVersion || ''}，不自动跟随更新`,
                    }, ' · 已固定')
                  : null,
                x.pinDrift === true
                  ? h('span', {
                      className: 'd',
                      style: { color: 'var(--warn)' },
                      title: `已固定 v${x.pinnedVersion || ''}，当前装的是 v${x.installedVersion || ''}`,
                    }, ' · 固定版本与已装不一致')
                  : null,
                /** 等级徽章：装之前就能看出这个扩展会碰到什么（ext-tier.js 现算，作者虚标不了） */
                x.tierLabel
                  ? h('span', {
                      className: 'd',
                      style: {
                        color: tierColorOf(x.tierColor),
                        border: '1px solid currentColor', borderRadius: 4,
                        padding: '0 5px', fontSize: 10.5, lineHeight: '16px',
                      },
                      title: x.tierSummary || `权限等级 ${x.tier}`,
                    }, `权限 ${x.tier} · ${x.tierLabel}`)
                  : null,
              ),
              x.description ? h('span', { className: 'd' }, x.description) : null,
              /** 逐条人话后果，不只是英文 scope 名；最多摆 3 条，全量在确认弹窗 */
              (x.risks || []).length
                ? h('span', { className: 'd', style: { display: 'block', marginTop: 3, color: tierColorOf(x.tierColor) } },
                    `⚠ ${x.risks.slice(0, 3).map((r) => r.text).join('；')}`
                    + (x.risks.length > 3 ? ` 等 ${x.risks.length} 项` : ''))
                : null,
              /** 能力标签：点一下就只看这个标签，再点一下取消 */
              (x.tags || []).length
                ? h('span', {
                    className: 'd',
                    style: { display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 4 },
                  }, x.tags.map((t) => h('button', {
                    key: t, type: 'button', className: 'roost-btn',
                    style: {
                      padding: '1px 6px', fontSize: 10.5,
                      ...(marketTag === t ? { fontWeight: 650, borderColor: 'var(--accent, #3b82f6)' } : {}),
                    },
                    title: `只看「${t}」标签`,
                    onClick: () => setMarketTag(marketTag === t ? '' : t),
                  }, t)))
                : null,
              x.revoked
                ? h('span', { className: 'd' }, '拒绝安装')
                /**
                 * 已装且无更新：后端会直接回「已是最新版」，只有明确「强制重装」
                 * 才带 force。用二次确认挡住误点 —— 切页签回来手滑点一下，
                 * 不该变成重下一遍整仓 tar.gz + 重启扩展连接。
                 */
                : x.installed && !x.foreign && !x.updateAvailable
                  ? h(ConfirmLink, {
                      label: '重装', confirmLabel: '确认强制重装', danger: false,
                      style: { marginTop: 6 },
                      disabled: marketBusy === x.id || !!scopeAsk || !!revokeAsk,
                      onConfirm: () => marketAct('extensions.market.install', x.id, { force: true }),
                    })
                  : x.foreign
                    /**
                     * 手写目录：**允许用官方版替换**（二次确认，服务端先整目录备份）。
                     *
                     * 以前这里写死禁用 + 「用户手写 · 不覆盖」，而判据只看有没有
                     * `.source.json` —— 整目录拷进来的官方扩展同样没有那个文件，
                     * 用户会卡在「既换不成官方版、也卸载不掉」。
                     */
                    ? h(ConfirmLink, {
                        label: '用官方版替换',
                        confirmLabel: '确认替换（先备份）',
                        disabled: marketBusy === x.id || !!scopeAsk || !!revokeAsk,
                        onConfirm: () => marketAct('extensions.market.install', x.id, { takeOver: true }),
                      })
                    : h('button', {
                        type: 'button', className: 'roost-btn', style: { marginTop: 6 },
                        disabled: marketBusy === x.id || !!scopeAsk || !!revokeAsk,
                        onClick: () => marketAct('extensions.market.install', x.id),
                      }, x.installed ? '更新' : '安装'),
              x.installed
                ? h(ConfirmLink, {
                    label: '卸载',
                    confirmLabel: x.foreign ? '确认删除（先备份）' : '确认卸载',
                    disabled: marketBusy === x.id || !!scopeAsk || !!revokeAsk,
                    /** 手写目录要 force：服务端会先备份到 data/backups/ 再删 */
                    onConfirm: () => marketAct('extensions.market.remove', x.id, x.foreign ? { force: true } : {}),
                  })
                : null,
              /**
               * 「停用」只吊销令牌、不动文件，手写扩展同样该有 —— 以前用
               * `!x.foreign` 挡掉，等于手写扩展连停都停不了。
               */
              x.installed && !x.revoked
                ? h('button', {
                    type: 'button', className: 'roost-btn', style: { marginTop: 6, marginLeft: 6 },
                    disabled: marketBusy === x.id || !!scopeAsk || !!revokeAsk,
                    onClick: () => setRevokeAsk(x.id),
                  }, '停用')
                : null,
              /**
               * B1 固定版本：市场行的「固定版本 / 跟随最新」。
               * 旧后端没有 `pinned` 布尔字段时不画；手写目录没有来源 sha，不能固定。
               */
              x.installed && !x.foreign && !x.revoked && typeof x.pinned === 'boolean'
                ? h('button', {
                    type: 'button', className: 'roost-btn', style: { marginTop: 6, marginLeft: 6 },
                    disabled: marketBusy === x.id || !!scopeAsk || !!revokeAsk,
                    title: x.pinned
                      ? `当前固定 v${x.pinnedVersion || ''}，点击改为跟随最新`
                      : `固定当前已装版本${x.installedVersion ? ` v${x.installedVersion}` : ''}，不自动更新`,
                    onClick: () => marketAct('extensions.market.pin', x.id,
                      x.pinned ? { mode: 'follow' } : { mode: 'pin', ...(x.installedVersion ? { version: x.installedVersion } : {}) }),
                  }, x.pinned ? '跟随最新' : '固定版本')
                : null,
              /**
               * U50 批 2：市场行「选择版本」。
               * 旧后端没有 versions / installedVersion 字段时整块隐藏，行为与之前一致。
               */
              !x.revoked && Array.isArray(x.versions) && x.versions.length > 0
                && (x.versions.length > 1 || (x.installed && !!x.installedVersion))
                ? h('button', {
                    type: 'button', className: 'roost-btn', style: { marginTop: 6, marginLeft: 6 },
                    disabled: marketBusy === x.id || !!scopeAsk || !!revokeAsk || !!versionFor,
                    title: x.installedVersion ? `当前已装 v${x.installedVersion}` : '选择要安装的版本',
                    onClick: () => setVersionFor({
                      id: x.id, name: x.name || x.id, installed: !!x.installed,
                      versions: x.versions, installedVersion: x.installedVersion || '',
                    }),
                  }, '选择版本')
                : null,
            )),
          )
        : (market && market.ok === false
          /**
           * 拉取失败时**不能**说「市场里还没有扩展条目」——那句话是在
           * 描述「索引拉到了、里面是空的」，而这里根本没拉到。用户看到
           * 上面一行红字 + 下面一句「还没有条目」，会以为市场真的没东西。
           */
          ? h('div', { className: 'roost-empty', style: { color: 'var(--bad)' } },
            `索引没拉到：${market.message || '原因不明'}。上面的红字是具体错误；网络恢复后点「刷新市场」重试。`)
          : market ? h('div', { className: 'roost-empty' },
            (marketQuery || marketCategory || marketTag)
              ? '当前筛选下没有条目，换个词或清掉筛选。'
              : '市场里还没有扩展条目。') : null),
    ),
    /** 008：下方分页条（与上方同条件；脚本列表暂不分页） */
    marketRowsAll.length > MARKET_PAGE_SIZE
      ? marketPager('bottom')
      : null,
    /**
     * 脚本段（任务 032）：单文件 `index.mjs`，宿主 `import()` 进来直接调。
     *
     * 与上面扩展列表的关系是**并列**，不是子分类：脚本没有子进程、没有
     * 令牌、没有受管块，运维方式完全不同（装完即生效、卸载只删目录）。
     * 塞进扩展列表里会让「为什么这个没有『停用』按钮」变成一个反复要解释的问题。
     *
     * 权限一律摆在这一行上（`permLines` 是后端给的人话行），不用点开：
     * 主人 2026-11-14 的要求是「装之前就能看出它会碰到什么」。
     */
    h('div', {
      className: 'roost-diag-h',
      style: { marginTop: 12, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
    },
      '脚本（单文件 · 进程内 / worker 可切）',
      h('label', {
        style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, fontWeight: 400 },
      },
        h('input', {
          type: 'checkbox',
          checked: market?.scriptsEnabled !== false,
          disabled: marketBusy === 'scripts',
          onChange: (e) => toggleScripts(e.target.checked),
        }),
        market?.scriptsEnabled === false ? '已停用' : '已启用'),
      h('span', { className: 'roost-faint' }, '默认开；关掉后市场不展示、已装的不加载'),
    ),
    market?.scriptsEnabled === false
      ? null
      : ((market?.scripts || []).length
        ? h('div', { className: 'roost-list', style: { marginTop: 6 } },
            market.scripts.map((x) => h('div', { key: `script-${x.id}`, className: 'ext-row' },
              h('span', { className: 't' },
                `${x.name || x.id} · ${x.id}`,
                x.version ? h('span', { className: 'd' }, ` · v${x.version}`) : null,
                h('span', { className: 'd' },
                  ` · ${x.size ? `${Math.round((x.size / 1024) * 10) / 10} KB` : '大小未知'}`),
                h('span', { className: 'd' }, x.runtime === 'worker' ? ' · worker' : ' · 进程内'),
                x.revoked ? h('span', { className: 'd', style: { color: 'var(--bad)' } }, ' · 已撤回') : null,
                x.updateAvailable ? h('span', { className: 'd', style: { color: 'var(--warn)' } }, ' · 有更新') : null,
                x.installed ? h('span', { className: 'd' }, ' · 已装') : null,
                /** 条目不合规的原因（超 256KB / 未知权限 / 缺 sha256）直接摆出来 */
                x.label ? h('span', { className: 'd', style: { color: 'var(--bad)' } }, ` · ${x.label}`) : null,
                /** 054：监督层停用（崩溃 / 卡住）红徽章；093：有 serviceState 时按其分类渲染，无则回退旧文案 */
                (() => {
                  const svc = x.serviceState
                  const offSuffix = scriptDisabledAtSuffix(x, scriptHealth)
                  if (svc && typeof svc === 'object') {
                    const b = serviceBadgeOf(svc)
                    if (!b) return null
                    return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
                      h('span', { className: 'd', style: { color: b.color }, title: b.title },
                        ` · ${b.text}${svc.state === 'disabled' ? offSuffix : ''}`),
                      /** 204：仅 broken 行给「重试」，复用当前页刷新（零新路由） */
                      svc.state === 'broken'
                        ? h('button', {
                            type: 'button', className: 'roost-btn',
                            style: { fontSize: 11, padding: '0 6px', lineHeight: '18px' },
                            title: '重新拉取当前页列表数据',
                            disabled: svcRetrying[`script:${x.id}`] === true,
                            onClick: () => retryService(`script:${x.id}`),
                          }, svcRetrying[`script:${x.id}`] ? '重试中…' : '重试')
                        : null)
                  }
                  return x.disabled
                    ? h('span', { className: 'd', style: { color: 'var(--bad)' } },
                        ` · 已停用（${x.disabledReason === 'hang' ? '卡住' : '崩溃'}）${offSuffix}`)
                    : null
                })(),
              ),
              x.description ? h('span', { className: 'd' }, x.description) : null,
              h('span', { className: 'd', style: { display: 'block', marginTop: 3 } },
                (x.permLines || []).length
                  ? `权限：${x.permLines.map((p) => p.label).join('、')}`
                  : '权限：无（拿不到文件 / 网络 / 模型 / 记忆）'),
              h('div', { style: { display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' } },
                x.revoked
                  ? h('span', { className: 'd' }, '拒绝安装')
                  : (!x.installable
                    ? h('span', { className: 'd', style: { color: 'var(--bad)' } }, x.label || '条目不合规，拒绝安装')
                    : h('button', {
                        type: 'button', className: 'roost-btn',
                        disabled: marketBusy === x.id || !!scopeAsk || !!revokeAsk,
                        onClick: () => marketAct('extensions.market.install', x.id),
                      }, x.installed ? (x.updateAvailable ? '更新' : '重装') : '安装')),
                x.installed
                  ? h(ConfirmLink, {
                      label: '卸载', confirmLabel: '确认卸载脚本',
                      disabled: marketBusy === x.id || !!scopeAsk || !!revokeAsk,
                      onConfirm: () => marketAct('extensions.market.remove', x.id),
                    })
                  : null,
                x.disabled
                  ? h('button', {
                      type: 'button', className: 'roost-btn',
                      disabled: marketBusy === `rt:${x.id}`,
                      onClick: () => retryScript(x.id),
                    }, '重试')
                  : h('button', {
                      type: 'button',
                      className: 'roost-btn',
                      disabled: marketBusy === x.id || marketBusy === `rt:${x.id}`,
                      onClick: () => toggleScriptRuntime(x.id, x.runtime === 'worker' ? 'inprocess' : 'worker'),
                    }, x.runtime === 'worker' ? '切回进程内' : '切到 worker'),
              ),
            )),
          )
        : h('div', { className: 'roost-empty' },
            market
              ? '市场里还没有脚本条目。'
              : '刷新市场后这里会列出可安装的脚本。')),
      scriptCtx
        ? h('div', { className: 'roost-faint', style: { marginTop: 4 } },
            `上下文预取：命中 ${scriptCtx.hit}/${scriptCtx.sent + scriptCtx.miss}（P50 ${scriptCtx.p50}ms / P95 ${scriptCtx.p95}ms）`)
        : null,
      scriptHealthLine
        ? h('div', { className: 'roost-faint', style: { marginTop: 4 } }, scriptHealthLine)
        : null,
      h('div', { className: 'roost-faint', style: { marginTop: 4 } },
        'worker 只隔离崩溃与死循环，不是文件系统沙盒：脚本仍能读进程可读的文件'),
    ] : []),
    ...(showInstalled ? [
    h('div', { className: 'roost-diag-h', style: { marginTop: 12 } }, '已装扩展'),
    /**
     * B3 开发者 · 源码安装（104 子方案 §Q1 / §4.3）：仅 `devMode=true` 显示。
     * 公开 GitHub 仓库 tarball 直装（未验签、未审核）；tier/scope 二次确认走
     * 既有 `scopeAsk` 弹窗，绝不跳过确认。
     */
    devMode
      ? h('div', {
          className: 'roost-item',
          style: { marginTop: 6 },
        },
          h('div', { className: 'roost-diag-h' }, '开发者 · 源码安装'),
          h('div', { className: 'roost-note' },
            '从公开 GitHub 仓库 tarball 直装（未验签、未审核的代码，仅开发者模式可见）；仅限公开仓库，commit 解析失败会降级记录。'),
          h('div', { style: { display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap', alignItems: 'center' } },
            h('input', {
              className: 'roost-input', value: srcRepo, spellCheck: false,
              placeholder: 'owner/repo', style: { width: 180 },
              onChange: (e) => setSrcRepo(e.target.value),
            }),
            h('input', {
              className: 'roost-input', value: srcRef, spellCheck: false,
              placeholder: 'ref（tag / 分支 / commit）', style: { width: 190 },
              onChange: (e) => setSrcRef(e.target.value),
            }),
            h('input', {
              className: 'roost-input', value: srcSubdir, spellCheck: false,
              placeholder: 'subdir（可选）', style: { width: 150 },
              onChange: (e) => setSrcSubdir(e.target.value),
            }),
            h('button', {
              type: 'button', className: 'roost-btn',
              disabled: srcBusy || !srcRepo.trim() || !srcRef.trim(),
              title: '拉取 GitHub tarball 并校验清单 / 二次确认权限后落位',
              onClick: () => sourceInstallAct(),
            }, srcBusy ? '安装中…' : '源码安装'),
          ),
        )
      : null,
    /**
     * 042 严格模式开关（默认关）。
     *
     * 放这里而不是设置页：它只管「已装扩展能不能启用」，跟这一页的列表
     * 是同一件事。值来自后端（`extensions.get.strictRequired`），开关只
     * 负责把选择写进 `config.json`；关 = 015 的只提示，开 = 缺必填不能启用。
     */
    h('div', {
      className: 'roost-item',
      style: { marginTop: 6, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
    },
      h('span', { className: 't' }, '必填缺失时禁止启用（严格模式）',
        h('span', { className: 'd' }, ` · ${data?.strictRequired ? '已开启' : '已关闭'}`)),
      h('label', {
        style: {
          marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6,
          fontSize: 11.5, fontWeight: 400,
        },
      },
        h('input', {
          type: 'checkbox',
          checked: data?.strictRequired === true,
          disabled: strictBusy || !data,
          onChange: (e) => toggleStrict(e.target.checked),
        }),
        data?.strictRequired ? '已开启' : '已关闭'),
    ),
    h('div', { className: 'roost-note' },
      '关 = 只提示（红点 + 「缺 N 项」）；开 = 缺必填不能启用 / 更新，拒绝时点名缺哪几项；不影响已启用的扩展。'),
    /**
     * 历史消息出口（045）：`config.extensions.history`。
     *
     * 放这一页而不是设置页：它只决定「已装扩展 / 脚本能不能翻聊天记录」，
     * 和上面的清单是同一件事。值一律从 `/config` 读（`hist`），开关只负责
     * 把选择写进 `config.json` —— 前端不自己存一份，否则磁盘与界面漂移后
     * 显示的和真正生效的会是两件事。
     */
    h('div', { className: 'roost-diag-h', style: { marginTop: 12 } }, '历史消息出口'),
    h('div', {
      className: 'roost-item',
      style: { marginTop: 6, display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' },
    },
      histCheck('允许扩展读历史（history:read）', 'enabled',
        '关掉后 `/v1/history` 直接拒（reason: history_disabled）'),
      histCheck('必须单独授 history:read', 'scopeRequired',
        '关掉 = 只给了 memory:read 的扩展也能读'),
      histCheck('允许列会话清单 / 查别的群（跨会话）', 'crossChat',
        '打开后也只能查群，别人的私聊永远不开放'),
      histCheck('允许脚本 api.history', 'allowScript',
        '脚本还要在 permissions 里声明 history:read 才拿得到'),
    ),
    h('div', {
      className: 'roost-item',
      style: { marginTop: 6, display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' },
    },
      h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
        '单次上限',
        h('input', {
          className: 'roost-input', type: 'number', min: 1, max: 2000, style: { width: 90 },
          value: hist?.maxLimit ?? 500,
          disabled: histBusy || !hist,
          onChange: (e) => saveHist({ maxLimit: Number(e.target.value) }),
        }), '条'),
      h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
        '保留期',
        h('input', {
          className: 'roost-input', type: 'number', min: 0, max: 3650, style: { width: 90 },
          value: hist?.retentionDays ?? 0,
          disabled: histBusy || !hist,
          onChange: (e) => saveHist({ retentionDays: Number(e.target.value) }),
        }), '天（0 = 不限）'),
    ),
    h('div', { className: 'roost-note' },
      '默认只给「正文 + 发送人 + 时间」，附件只给类型与描述（不含图片字节、不含本地路径）；'
      + '上限被夹时返回里带 clampedTo；from 早于保留期回 retention_expired。'),
    /**
     * B4 ToolDebug 卡片（104 子方案 §Q4）：仅 `devMode && toolDebug` 时显示。
     * 最近条目列表 / 过滤 / 清空（只清内存）；只读白名单试跑另受
     * `toolDebugAllowRun` 门控，并且走 ConfirmLink 二次确认。
     */
    ...(devMode && toolDebug ? [
      h('div', { className: 'roost-diag-h', style: { marginTop: 12 } }, '工具调试（ToolDebug）'),
      h('div', { className: 'roost-note' },
        `最近 ${tdTotal} 条（内存环形 200 条，重启即清）；入参与结果已脱敏，超过 2048 字符截断。`),
      h('div', {
        className: 'roost-item',
        style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginTop: 6 },
      },
        h('input', {
          className: 'roost-input', placeholder: '工具名', value: tdName,
          onChange: (e) => setTdName(e.target.value), style: { width: 140 },
        }),
        h('input', {
          className: 'roost-input', placeholder: '会话 sessionId', value: tdSession,
          onChange: (e) => setTdSession(e.target.value), style: { width: 160 },
        }),
        h('label', {
          style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 },
        },
          h('input', {
            type: 'checkbox', checked: tdOk === 'false',
            onChange: (e) => setTdOk(e.target.checked ? 'false' : ''),
          }), '只看失败'),
        h('button', {
          type: 'button', className: 'roost-btn',
          disabled: tdBusy === 'trace',
          onClick: () => loadToolTrace(),
        }, tdBusy === 'trace' ? '刷新中…' : '刷新'),
        h(ConfirmLink, {
          label: '清空', confirmLabel: '确认清空', danger: true,
          disabled: tdBusy === 'clear',
          onConfirm: async () => {
            setTdBusy('clear')
            try {
              const r = await EXT_POST('extensions.toolDebug.clear', {})
              if (r?.ok === false) { toast(r.message || r.reason || '清空失败'); return }
              toast(`已清空 ${r?.cleared ?? 0} 条`)
              await loadToolTrace()
            } finally { setTdBusy('') }
          },
        }),
      ),
      (tdRows || []).length
        ? h('div', { className: 'roost-list', style: { marginTop: 6 } },
            tdRows.map((row, i) => h('div', { key: i, className: 'roost-item' },
              h('span', { className: 't' },
                `${row.name || '(未命名)'} · ${row.source || 'host'}/${row.phase || 'done'}`),
              h('span', { className: 'd' },
                ` · ${row.ms !== undefined ? `${row.ms}ms` : 'pre'}`
                + ` · ${row.ok === undefined ? '结果未知' : (row.ok ? '成功' : '失败')}`
                + `${row.truncated ? ' · 已截断' : ''}`
                + `${row.sessionId ? ` · 会话 ${row.sessionId}` : ''}`),
              row.error ? h('div', { className: 'd', style: { color: 'var(--bad)' } }, row.error) : null,
              h('div', { className: 'd', style: { wordBreak: 'break-all' } },
                `入参：${typeof row.args === 'string' ? row.args : JSON.stringify(row.args)}`),
              row.resultPreview
                ? h('div', { className: 'd', style: { wordBreak: 'break-all' } }, `结果：${row.resultPreview}`)
                : null,
            )))
        : h('div', { className: 'roost-empty' }, '还没有观测记录。'),
      toolDebugAllowRun
        ? h('div', { style: { marginTop: 8 } },
            h('div', { className: 'roost-diag-h' }, '只读白名单试跑'),
            h('div', {
              className: 'roost-item',
              style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' },
            },
              h('input', {
                className: 'roost-input', value: tdRunName,
                onChange: (e) => setTdRunName(e.target.value),
                placeholder: '只读工具名', style: { width: 160 },
              }),
              h('input', {
                className: 'roost-input', value: tdRunArgs,
                onChange: (e) => setTdRunArgs(e.target.value),
                placeholder: '{"参数":…}', style: { flex: 1, minWidth: 160 },
              }),
              h(ConfirmLink, {
                label: '试跑', confirmLabel: '确认试跑（只读白名单）',
                disabled: tdBusy === 'run',
                onConfirm: async () => {
                  let parsed = {}
                  try {
                    const t = String(tdRunArgs || '').trim()
                    parsed = t ? JSON.parse(t) : {}
                  } catch { toast('参数不是合法 JSON'); return }
                  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    toast('参数必须是 JSON 对象'); return
                  }
                  setTdBusy('run')
                  try {
                    const r = await EXT_POST('extensions.toolDebug.run', {
                      name: String(tdRunName || '').trim(), args: parsed, confirm: true,
                    })
                    setTdRunOut(r)
                    if (r?.ok === false) { toast(r.message || r.reason || '试跑失败'); return }
                    toast(`试跑完成（${r.ms ?? 0}ms）`)
                    await loadToolTrace()
                  } finally { setTdBusy('') }
                },
              }),
            ),
            tdRunOut
              ? h('div', { className: 'roost-note', style: { wordBreak: 'break-all' } },
                  `试跑结果：${tdRunOut.resultPreview ?? tdRunOut.message ?? ''}`)
              : null,
          )
        : h('div', { className: 'roost-faint', style: { marginTop: 6 } },
            '只读试跑未开启（config.extensions.toolDebugAllowRun）'),
    ] : []),
    /**
     * 有目录、但清单不合格的扩展：`list()` 会静默跳过，面板就只剩一句
     * 「还没有东西」，用户根本不知道自己的扩展怎么了。把原因直接摆出来。
     */
    (data?.problems || []).length
      ? h('div', { className: 'roost-note', style: { color: 'var(--bad)', marginTop: 4 } },
          `⚠ ${data.problems.length} 个扩展在目录里但清单不合格，已从列表与导航隐藏：`
          + data.problems.map((x) => `${x.id}（${(x.errors || []).join('；')}）`).join('；')
          + '。修好它的 plugin.json 再刷新即可。')
      : null,
    /**
     * 074（U51）：预热 / 装载失败的扩展不能只剩 debug 日志。
     * 后端 `extensions.get` 顶层带 `loadErrors`（按 id 字典序），这里逐条摆错因 +
     * 「重试」按钮；重试走 `extensions.retry`，后端异步重踢预热。
     */
    (data?.loadErrors || []).length
      ? h('div', { className: 'roost-note', style: { color: 'var(--bad)', marginTop: 4 } },
          `⚠ ${data.loadErrors.length} 个扩展加载/预热失败：`,
          h('div', { className: 'roost-list' },
            data.loadErrors.map((x) => h('div', {
              key: x.id, className: 'roost-item',
              style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
            },
              h('span', {
                className: 't',
                title: `阶段 ${x.phase || 'warm'} · ${new Date(Number(x.at) || 0).toLocaleString()}`,
              }, `${x.id}（${x.reason}）`),
              h('button', {
                type: 'button', className: 'roost-btn',
                disabled: extRetrying[x.id] === true,
                onClick: () => retryExtWarm(x.id),
              }, extRetrying[x.id] ? '重试中…' : '重试'),
            )),
          ),
        )
      : null,
    (data?.rows || []).length
      ? h('div', { className: 'roost-list' },
          data.rows.map((x) => h('div', { key: x.id, className: 'ext-row' },
            h('span', { className: 't' },
              `${x.name} · ${x.id}`,
              h('span', { className: 'd' }, ` · ${x.bytes} 字节 / ${x.chars} 字（单条上限 ${x.cap} 字）`),
              h('span', { className: 'd' }, x.foreign ? ' · 用户手写' : ' · 市场装'),
              /** B1：已装行的固定版本徽章（来自同一份市场行；旧后端 / 手写目录不画） */
              ((mr) => (mr && mr.pinned
                ? h('span', {
                    className: 'd',
                    style: { color: 'var(--accent, #3b82f6)' },
                    title: `已固定 v${mr.pinnedVersion || ''}，不自动跟随更新`,
                  }, ` · 已固定${mr.pinnedVersion ? ` v${mr.pinnedVersion}` : ''}${mr.pinDrift ? '（与当前版本不一致）' : ''}`)
                : null))(pinRowForInstalled(x)),
              x.locallyModified ? h('span', { className: 'd', style: { color: 'var(--warn)' } }, ` · ${x.label}`) : null,
              x.sha256Valid ? h('span', { className: 'd' }, ' · 校验和有效') : null,
              /** 令牌实际拿到的 scope：清单写的和实际授的可能不一样，必须看得见。 */
              h('span', { className: 'd' }, x.scopes
                ? ` · 权限：${x.scopes.length ? scopesText(x.scopes) : '（无）'}`
                : ' · 权限：尚未发令牌'),
              /** 已装页按实际授予的 scopes 现算等级，不是看清单上写什么 */
              x.tier?.label
                ? h('span', {
                    className: 'd',
                    style: {
                      color: tierColorOf(x.tier.color),
                      border: '1px solid currentColor', borderRadius: 4,
                      padding: '0 5px', fontSize: 10.5, lineHeight: '16px',
                    },
                    title: x.tier.summary || '',
                  }, `${x.tier.id} · ${x.tier.label}`)
                : null,
              /**
               * 015：必填配置缺失要**看得见**。
               *
               * 以前装完不填配置，面板上一点提示都没有，扩展照样接入，
               * 直到调用时 401 / 缺 token 才暴露——那时用户只会怀疑「扩展坏了」。
               * 这里把「缺哪几项」直接摆出来，点一下展开设置。
               *
               * 只展示、不拦截（默认）：见上面 `installGapOf` 的注释与 handoff/015 §一。
               * 042 之后「要不要拦」由上面那个严格模式开关决定，而红点点名的
               * 与拒绝时点名的是**同一份** `missing`。
               */
              /**
               * 093（U58-min）：行上有 `serviceState` 时按分类渲染徽章（ok 不画；
               * title 用服务端固定 reason，没配可点开设置）；没有该字段（旧后端）
               * 时严格回退原来的 `configStatus` 红点逻辑。
               */
              (() => {
                const svc = x.serviceState
                if (svc && typeof svc === 'object') {
                  const b = serviceBadgeOf(svc)
                  if (!b) return null
                  return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
                    h('span', {
                      className: 'roost-warn-dot',
                      style: { color: b.color, cursor: b.cfgLink ? 'pointer' : 'default' },
                      title: b.title,
                      onClick: b.cfgLink ? () => openCfg(x.id) : undefined,
                    }, b.text),
                    /** 204：仅 broken 行给「重试」，复用当前页刷新（零新路由） */
                    svc.state === 'broken'
                      ? h('button', {
                          type: 'button', className: 'roost-btn',
                          style: { fontSize: 11, padding: '0 6px', lineHeight: '18px' },
                          title: '重新拉取当前页列表数据',
                          disabled: svcRetrying[`ext:${x.id}`] === true,
                          onClick: () => retryService(`ext:${x.id}`),
                        }, svcRetrying[`ext:${x.id}`] ? '重试中…' : '重试')
                      : null)
                }
                return x.configStatus && x.configStatus.ok === false
                  ? h('span', {
                      className: 'roost-warn-dot',
                      title: `缺 ${x.configStatus.missing.length} 项必填：${x.configStatus.missing.join('、')}（点击展开设置）`,
                      onClick: () => openCfg(x.id),
                    }, `配置不完整 · 缺 ${x.configStatus.missing.length} 项`)
                  : null
              })(),
            ),
            h('textarea', {
              className: 'roost-input', rows: 2, style: { width: '100%', marginTop: 6 },
              value: drafts[x.id] ?? '', spellCheck: false, disabled: x.foreign,
              onChange: (e) => setDrafts({ ...drafts, [x.id]: e.target.value }),
            }),
            /**
             * 停用 / 卸载也放在已安装页（主人 2026-11-24 反馈这里没有入口）。
             *
             * 以前只有市场页的条目带这两个按钮：市场索引拉不到、或装的是
             * 索引外的手写目录时，这一页就只剩「保存 usage」，根本管不了它。
             * 卸载走同一个 `extensions.market.remove`（手写目录带 force 先备份），
             * 停用走 `setRevokeAsk()` 的确认弹窗——两个 ask 互斥，不会叠遮罩。
             */
            h('div', { style: { display: 'flex', gap: 6, marginTop: 6, alignItems: 'center', flexWrap: 'wrap' } },
              h('button', {
                type: 'button', className: 'roost-btn',
                disabled: saving === x.id || x.foreign, onClick: () => save(x.id),
                /** 只读的只是「能力说明」（要写回 plugin.json）；设置和目录都是可改的 */
                title: x.foreign ? '手写扩展的能力说明写在它的 plugin.json 里，面板不改你的文件' : '',
              }, x.foreign ? '说明只读' : '保存 usage'),
              /**
               * 2026-11-27：手写扩展也画「设置」。
               *
               * 原来看 `!x.foreign` 挡掉，等于「自己写的扩展在面板里连自己的设置都改不了」——
               * 而配置存在宿主这边，改它不动用户目录（见 ext-panel.saveConfig 的注释）。
               */
              x.hasConfig
                ? h('button', {
                    type: 'button', className: 'roost-btn',
                    disabled: cfgBusy, onClick: () => openCfg(x.id),
                  }, cfgFor === x.id ? '收起设置' : '设置')
                : null,
              /** 写扩展时最常用的三个动作：看文件、让 AI 改、基于它改一份 */
              h('button', {
                type: 'button', className: 'roost-btn',
                disabled: openBusy === x.id, onClick: () => openExtDir(x.id),
              }, '打开文件夹'),
              h('button', {
                type: 'button', className: 'roost-btn',
                onClick: () => copyExtPrompt(x.id),
              }, '复制给 DSH 的话'),
              h('button', {
                type: 'button', className: 'roost-btn',
                title: '整目录复制成一个新 id，清单里的 id 一起改好，改它不影响原来那个',
                onClick: () => {
                  setForkFor(x.id)
                  setForkId(`${x.id}-copy`.slice(0, 32))
                  setForkName(`${x.name} 副本`)
                },
              }, '复制一份来改'),
              h('button', {
                type: 'button', className: 'roost-btn',
                disabled: marketBusy === x.id || !!scopeAsk || !!revokeAsk,
                onClick: () => setRevokeAsk(x.id),
              }, '停用'),
              h(ConfirmLink, {
                label: x.foreign ? '删除' : '卸载',
                confirmLabel: x.foreign ? '确认删除（先备份）' : '确认卸载',
                disabled: marketBusy === x.id || !!scopeAsk || !!revokeAsk,
                onConfirm: () => marketAct('extensions.market.remove', x.id, x.foreign ? { force: true } : {}),
              }),
              ((vf) => vf
                ? h('button', {
                    type: 'button', className: 'roost-btn',
                    disabled: marketBusy === x.id || !!scopeAsk || !!revokeAsk || !!versionFor,
                    title: `当前已装 v${vf.installedVersion}`,
                    onClick: () => setVersionFor(vf),
                  }, '选择版本')
                : null)(versionEntryForInstalled(x)),
              /** B1 固定版本：已装行的「固定版本 / 跟随最新」 */
              ((mr) => (mr
                ? h('button', {
                    type: 'button', className: 'roost-btn',
                    disabled: marketBusy === x.id || !!scopeAsk || !!revokeAsk,
                    title: mr.pinned
                      ? `当前固定 v${mr.pinnedVersion || ''}，点击改为跟随最新`
                      : '固定当前已装版本，不自动更新',
                    onClick: () => marketAct('extensions.market.pin', x.id,
                      mr.pinned ? { mode: 'follow' } : { mode: 'pin', ...(mr.installedVersion ? { version: mr.installedVersion } : {}) }),
                  }, mr.pinned ? '跟随最新' : '固定版本')
                : null))(pinRowForInstalled(x)),
              /** B2 开发者模式：已装行的「重载」按钮（devMode 关时不显示） */
              devMode
                ? h('button', {
                    type: 'button', className: 'roost-btn',
                    disabled: marketBusy === x.id || !!scopeAsk || !!revokeAsk,
                    title: '重新加载扩展入口（开发者模式）；MCP 扩展需在 DSH 侧重连',
                    onClick: () => marketAct('extensions.dev.reload', x.id),
                  }, '重载')
                : null,
            ),
            cfgFor === x.id && cfgData
              ? h('div', {
                  style: {
                    marginTop: 8, paddingTop: 8,
                    borderTop: '1px dashed color-mix(in srgb, currentColor 20%, transparent)',
                  },
                },
                  h('div', { className: 'roost-diag-h' }, `设置 · ${x.id}`),
                  cfgErr ? h('div', { className: 'roost-note', style: { color: 'var(--bad)' } }, cfgErr) : null,
                  !cfgData.spec || !cfgData.spec.length
                    ? h('div', { className: 'roost-empty' }, cfgData.message || '这个扩展没有声明设置项')
                    : h('div', null,
                        cfgData.spec.map((f) => renderCfgField(f)),
                        h('div', { style: { marginTop: 10, display: 'flex', gap: 8, alignItems: 'center' } },
                          h('button', {
                            type: 'button', className: 'roost-btn',
                            disabled: cfgBusy || !cfgData.canEdit,
                            onClick: () => saveCfg(x.id),
                          }, cfgBusy ? '保存中…' : '保存设置'),
                          h('span', { className: 'roost-note' },
                            cfgData.canEdit
                              ? '保存后需要重连（或重启 DSH）才生效'
                              : '用户手写的扩展只读'),
                        ),
                      ),
                )
              : null,
          )),
        )
      : h('div', { className: 'roost-empty' },
          '还没装扩展。可以去「扩展 → 市场」装一个，也可以自己写一个——上面「想自己写一个扩展？」那张卡里有话术和教程。',
          '装好后会列在这里并出现在左侧导航；这里只列它们进提示词的说明。'),
    h('div', {
      className: 'roost-note',
      /** 合计预算 2048 字节（与 `ext-usage.js` 的 USAGE_TOTAL_BYTE_LIMIT 对齐）。超了进提示词会被截，必须当场说。 */
      style: (data?.totalBytes ?? 0) > 2048 ? { color: 'var(--warn)' } : undefined,
    },
      `合计 ${data?.totalBytes ?? 0} 字节${(data?.totalBytes ?? 0) > 2048
        ? '（已超过合计 2048 字节预算，超出部分进提示词时会被截掉，请精简）'
        : '（合计预算 2048 字节）'}。`),
    h('div', { style: { marginTop: 8 } },
      h(ConfirmLink, {
        label: '清空扩展记忆', confirmLabel: '确认清空（只删扩展自己的记忆）',
        onConfirm: async () => {
          const r = await EXT_POST('extensions.memory.clear', { confirm: true })
          toast(r.message || (r.ok ? '已清除' : '清除失败'))
        },
      }),
    ),
    ] : []),

    /** 两个 ask 互斥：万一都非空，只显示停用确认，避免两层遮罩叠着误点「授权并安装」 */
    scopeAsk && !revokeAsk
      ? h(ConfirmModal, {
          title: scopeAsk.kind === 'script'
            ? `脚本权限确认 · ${scopeAsk.id}`
            : (scopeAsk.kind === 'source'
              ? `源码安装确认 · ${scopeAsk.id}`
              : (scopeAsk.tierLabel
                ? `扩展权限 · ${scopeAsk.tier} ${scopeAsk.tierLabel}`
                : '扩展索要敏感权限')),
          /** 后端 installNotice() / permNotice() 的人话风险全文优先，英文 scope 只作附录 */
          message: (scopeAsk.message
            || `扩展「${scopeAsk.id}」索要：\n\n${scopesText(scopeAsk.scopes)}`)
            + (scopeAsk.scopes?.length ? `\n\n申请的 scope：${scopesText(scopeAsk.scopes)}` : '')
            + (scopeAsk.confirm === 'type-name'
              ? '' : (scopeAsk.kind === 'script' ? '\n\n确认安装？' : '\n\n确认授权并安装？')),
          /** L3 核心接管：必须手打扩展 id，不给「点一下就授权」 */
          extra: scopeAsk.confirm === 'type-name'
            ? h('div', { style: { padding: '0 12px 12px' } },
                h('span', { style: { display: 'block', fontSize: 11, opacity: 0.75, marginBottom: 4 } },
                  `请输入扩展 id「${scopeAsk.id}」确认接管风险：`),
                h('input', {
                  className: 'roost-input', value: tierTyped, spellCheck: false,
                  placeholder: scopeAsk.id,
                  onChange: (e) => setTierTyped(e.target.value),
                }))
            : null,
          /**
           * 脚本（任务 032）：必须点一次明确的确认，不许「一路回车就装完」。
           * 文案不用「授权」——脚本拿的不是令牌 scope，而是进程内的能力。
           */
          confirmText: scopeAsk.confirm === 'type-name'
            ? '我已确认，授权并安装'
            : (scopeAsk.kind === 'script' ? '我知道了，安装' : (scopeAsk.kind === 'source' ? '确认源码安装' : '授权并安装')),
          danger: true, busy: scopeBusy,
          onClose: () => {
            if (scopeBusy) return
            setScopeAsk(null)
            setTierTyped('')
            toast(scopeAsk.kind === 'script' ? '已取消安装（未落位）' : '已取消安装（未授权）')
          },
          onConfirm: confirmScopeAct,
        })
      : null,
    /** 151：批量更新 L2 聚合确认（展示要授什么 + 后果；取消/关闭不发任何请求） */
    batchScopeAsk && !revokeAsk && !scopeAsk
      ? h(ConfirmModal, {
          title: `批量更新权限确认 · ${batchScopeAsk.rows.length} 个扩展`,
          message: batchConfirmMessageOf(batchScopeAsk.rows),
          confirmText: '授权并更新',
          danger: true,
          busy: batchBusy,
          onClose: () => {
            if (batchBusy) return
            setBatchScopeAsk(null)
            toast('已取消批量授权（未更新需要确认的扩展）')
          },
          onConfirm: confirmBatchScopesAct,
        })
      : null,
    revokeAsk
      ? h(ConfirmModal, {
          title: '停用扩展',
          message: `停用「${revokeAsk}」后会禁止它的工具运行，已装文件保留，可再装回来。`,
          confirmText: '停用', danger: true, busy: marketBusy === revokeAsk,
          onClose: () => { if (marketBusy !== revokeAsk) setRevokeAsk(null) },
          onConfirm: () => revokeMarket(revokeAsk),
        })
      : null,
    /**
     * 「复制一份来改」的输入框。
     *
     * 用弹窗而不是 `window.prompt`：桌面端 prompt 会被宿主拦掉（返回 null），
     * 用户点一下什么都不发生；而且新 id 要当场校验，原生 prompt 做不了。
     */
    forkFor
      ? h(PageModal, {
          title: `复制「${forkFor}」`,
          onClose: () => { if (!forkBusy) setForkFor('') },
        },
          h('div', { className: 'roost-note' },
            '整目录复制成新的一份，清单里的 id / serverName 一起改好，原扩展不动。',
            'node_modules、deps 和 .source.json 不复制——前两个白占空间，最后一个会让新副本被当成市场资产（更新时拒绝覆盖）。'),
          h('label', { style: { display: 'block', marginTop: 10, fontSize: 11.5 } }, '新 id（小写英文，如 weather-copy）',
            h('input', {
              className: 'roost-input', value: forkId, spellCheck: false, placeholder: 'weather-copy',
              onChange: (e) => setForkId(e.target.value.toLowerCase()),
            })),
          h('label', { style: { display: 'block', marginTop: 8, fontSize: 11.5 } }, '显示名',
            h('input', {
              className: 'roost-input', value: forkName,
              onChange: (e) => setForkName(e.target.value),
            })),
          !/^[a-z][a-z0-9-]{1,31}$/.test(forkId.trim()) && forkId.trim()
            ? h('div', { style: { marginTop: 6, fontSize: 11.5, color: 'var(--bad)' } },
                'id 只能用小写字母开头，小写字母 / 数字 / 横线，2–32 位')
            : null,
          h('div', { style: { display: 'flex', gap: 8, marginTop: 12 } },
            h('button', {
              type: 'button', className: 'roost-btn roost-btn-primary',
              disabled: forkBusy || !/^[a-z][a-z0-9-]{1,31}$/.test(forkId.trim()),
              onClick: doFork,
            }, forkBusy ? '复制中…' : '复制'),
            h('button', {
              type: 'button', className: 'roost-btn', disabled: forkBusy,
              onClick: () => setForkFor(''),
            }, '取消')),
        )
      : null,
    /**
     * U50 批 2：VersionModal（「选择版本」弹窗，市场行 / 已装行共用）。
     * 只读已有 market 行数据；安装沿用 marketAct（version 随 extra 透传，
     * 跨 needs_scope_confirm 确认后仍装所选版本）。
     */
    versionFor
      ? h('div', {
          className: 'cap-modal',
          onClick: () => { if (marketBusy !== versionFor.id) setVersionFor(null) },
        },
          h('div', {
            className: 'cap-modal-b', style: { width: 'min(520px,100%)' },
            onClick: (e) => e.stopPropagation(),
          },
            h('div', { className: 'cap-modal-h' },
              h('span', { className: 't' }, `选择版本 · ${versionFor.name}`),
              h('button', {
                type: 'button', className: 'roost-btn',
                disabled: marketBusy === versionFor.id,
                onClick: () => setVersionFor(null),
              }, '关闭'),
            ),
            h('div', { className: 'cap-modal-c' },
              ((vlist) => {
                const installedVer = versionFor.installedVersion || ''
                const instIdx = vlist.findIndex((v) => v.version === installedVer)
                return vlist.map((v, i) => {
                  const isLatest = vlist[0]?.version === v.version
                  const isCurrent = !!installedVer && v.version === installedVer
                  const incompatible = v.compatible === false
                  const revoked = v.revoked === true
                  const downgrade = !!installedVer && instIdx >= 0 && i > instIdx
                  const busy = marketBusy === versionFor.id
                  const reason = revoked ? '已撤回' : (incompatible ? `不兼容：需宿主 ≥ ${v.minHost || ''}` : '')
                  return h('div', {
                    key: v.version,
                    style: {
                      padding: '8px 0',
                      borderBottom: '1px solid var(--line-soft)',
                    },
                  },
                    h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                      h('strong', null, `v${v.version}`),
                      isLatest ? h('span', { className: 'd' }, '最新') : null,
                      isCurrent ? h('span', { className: 'd' }, '已装') : null,
                      revoked ? h('span', { className: 'd', style: { color: 'var(--bad)' } }, '已撤回') : null,
                      incompatible
                        ? h('span', { className: 'd', style: { color: 'var(--bad)' } },
                            v.minHost ? `不兼容：需宿主 ≥ ${v.minHost}` : '不兼容')
                        : null,
                      v.releasedAt ? h('span', { className: 'd' }, String(v.releasedAt)) : null,
                    ),
                    downgrade
                      ? h('div', { className: 'roost-note', style: { color: 'var(--warn)' } },
                          '降级：将替换当前目录、保留 config.json，可能缺新功能')
                      : null,
                    h('div', { style: { marginTop: 6 } },
                      revoked || incompatible
                        ? h('button', {
                            type: 'button', className: 'roost-btn', disabled: true,
                            title: reason || '不可安装',
                          }, isCurrent ? '重装' : '安装此版本')
                        : isCurrent
                          ? h(ConfirmLink, {
                              label: '重装',
                              confirmLabel: '确认强制重装（覆盖当前版本）',
                              danger: false, disabled: busy,
                              onConfirm: () => doVersionInstall(v.version, { force: true }),
                            })
                          : downgrade
                            ? h(ConfirmLink, {
                                label: '切换到此版本',
                                confirmLabel: '降级：将替换当前目录、保留 config.json，可能缺新功能',
                                disabled: busy,
                                onConfirm: () => doVersionInstall(v.version),
                              })
                            : h('button', {
                                type: 'button', className: 'roost-btn',
                                disabled: busy,
                                onClick: () => doVersionInstall(v.version),
                              }, installedVer ? '切换到此版本' : '安装此版本'),
                    ),
                  )
                })
              })(Array.isArray(versionFor.versions) ? versionFor.versions : []),
            ),
            h('div', {
              className: 'cap-modal-s',
              style: {
                display: 'flex', justifyContent: 'flex-end',
                borderBottom: 0, borderTop: '1px solid var(--line-soft)',
              },
            },
              h('button', {
                type: 'button', className: 'roost-btn',
                disabled: marketBusy === versionFor.id,
                onClick: () => setVersionFor(null),
              }, '关闭'),
            ),
          ),
        )
      : null,
  )
}

export { ExtSettingsBlock }
