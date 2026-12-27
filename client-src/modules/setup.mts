import { SUMMARY_DOMAINS } from './search.mjs'
import { h, useCallback, useEffect, useRef, useState } from './runtime.mjs'
import { Pill, Sec } from './controls.mjs'
import { FeatureGroup } from './features.mjs'
import { get, post, safeSvg } from './requests.mjs'
import { ConfirmLink, Step } from './summary-ui.mjs'
import { ProbeIdentityCard, PublicUrlCard, WorkspaceCard } from './workspace.mjs'

/**
 * 设置总览（2026-11-26）：33 个功能开关的总览与直达。
 *
 * 为什么独立成页、而不是塞进概览：
 * 概览回答「我卡在哪一步」（接入进度 / 会话 / 最近动态），是**运行状态**；
 * 这一页回答「她都开着什么」，是**配置状态**。两件事混在一页，
 * 概览会从 6 节涨到 7 节，而那张卡本身又是 6 行只读 + 一堆按钮，
 * 比概览原有任何一节都长——放在下面就是把概览压垮。
 *
 * 开关本体不在这里改（除了「运行」两个总闸）：其余都是 `FEATURE_HOME`
 * 分到各页的，这里只做汇总 + 三级跳转，避免同一开关两处渲染。
 */
function SummaryTab({ feat, quick, toast, reload, busy, onGo }) {
  const on = (id) => (feat ? (feat.on?.[id] ? '开' : '关') : '—')
  const onCount = feat
    ? (feat.features || []).filter((f) => feat.on?.[f.id]).length
    : null
  const total = (feat?.features || []).length

  /**
   * 五个域。每项 `[中文短语, featureId]`，`to`/`sub` 是三级跳转目标。
   * 顺序照用户日常关心的顺序：怎么说话 → 记不记得 → 找不找你 → 防不防 → 扩展。
   */
  const DOMAINS = SUMMARY_DOMAINS

  return h('div', null,
    h('div', { className: 'roost-note' },
      onCount === null
        ? '正在读开关状态…'
        : `现在开着 ${onCount} / ${total} 个功能。下面按域列现状，点「去调」直接到那一页；`
          + '开关本体都在各功能页，「运行」两个总闸在这里就能改。'),
    h(Sec, {
      n: '01', title: '运行',
      right: h('span', { className: 'roost-note', style: { margin: 0 } }, '关掉总开关，下面全部不生效'),
    },
      h(FeatureGroup, {
        feat, quick, toast, reload, busy,
        groups: [{ label: '', ids: ['botEnabled', 'dryRun'] }],
      }),
    ),
    h(Sec, { n: '02', title: '各功能现状' },
      h('div', { className: 'roost-list' },
        DOMAINS.map((d) => h('div', {
          key: d.key, className: 'roost-item',
          style: { alignItems: 'center', gap: 10 },
        },
          h('b', { style: { flex: '0 0 40px', fontSize: 12.5 } }, d.label),
          h('span', { className: 't', style: { flex: '1 1 auto', minWidth: 0 } },
            h('span', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 3 } },
              d.items.map(([word, id]) => h(Pill, {
                key: id, tone: feat ? (feat.on?.[id] ? 'ok' : '') : '',
              }, `${word} ${on(id)}`))),
            h('span', { className: 'd', style: { display: 'block' } }, d.desc),
          ),
          h('button', {
            type: 'button', className: 'roost-chip', style: { flex: '0 0 auto' },
            onClick: () => { if (onGo) onGo(d.to, d.sub) },
          }, '去调 ↗'),
        )),
      ),
    ),
  )
}

/* ---------------- 接入 ---------------- */

/**
 * 组件版本块（框架版本）。
 *
 * 抽成独立组件的原因：放在 SetupTab 里时它依赖内部 state，而假 React 不跑
 * effect，永远只能测到「读着…」——第一版就因此把 `d.framework`（未定义）
 * 写进了渲染分支却没人发现。给 props 就能直接渲染断言。
 */
function DepsBlock({ info, busy, onCheck, autoUpdate, fw, fwBusy, onToggleAuto, onApply, running }) {
  const row = (k, label) => {
    const v = info?.[k] || {}
    return h('div', { style: { display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap', marginBottom: 6 } },
      h('span', { style: { minWidth: 108 } }, label),
      h('span', { className: 'roost-code' }, v.installed ? 'v' + v.installed : '没装'),
      v.latest ? h('span', { className: 'roost-note', style: { margin: 0 } }, '→ v' + v.latest) : null,
      v.hasUpdate
        ? h(Pill, { tone: 'warn' }, '有更新')
        : fw?.needsRestart
          ? h(Pill, { tone: 'warn' }, '待重启生效')
          : v.latest
            ? h('span', { className: 'roost-note', style: { margin: 0 } }, '已是最新')
            : h('span', { className: 'roost-note', style: { margin: 0 } }, '查不到最新版'),
    )
  }

  /**
   * 框架自带更新区。
   *
   * 状态来自框架启动时的自检（不是这里现场打 GitHub）：`fw` 为 null 表示
   * 还在读；`Fw` 没在跑时按钮禁用，因为框架的 check/apply 接口都要求活着。
   * 装完**不重启**，所以 `needsRestart` 时给的是「重启后才生效」常驻提示。
   */
  const updateBlock = h('div', { style: { marginTop: 10, borderTop: '1px solid var(--color-border-tertiary)', paddingTop: 10 } },
    h('div', { style: { fontSize: 13, fontWeight: 500, marginBottom: 6 } }, '框架自更新'),
    h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5 } },
      h('input', {
        type: 'checkbox', checked: autoUpdate === true,
        onChange: (e) => onToggleAuto?.(Boolean(e.target.checked)),
      }), '检测到新版自动更新（默认关）'),
    h('div', { className: 'roost-note', style: { margin: '6px 0 0' } },
      'Roost 启动时检查一次；开启后检查到新版会自动装。装完不会自动重启，需要手动重启框架才生效。'),
    fw?.needsRestart
      ? h('div', { style: { marginTop: 8 } }, h(Pill, { tone: 'warn' }, '已更新，需手动重启框架才生效'))
      : null,
    fw?.error
      ? h('div', { className: 'roost-note', style: { margin: '6px 0 0' } }, fw.error)
      : null,
    h('div', { style: { marginTop: 8, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
      h('button', {
        type: 'button', className: 'roost-btn',
        disabled: Boolean(fwBusy || !running || fw?.needsRestart),
        onClick: onApply,
      }, fwBusy ? '更新中…' : '立即更新框架'),
      !running
        ? h('span', { className: 'roost-note', style: { margin: 0 } }, 'Roost 没在跑，先启动再更新')
        : fw?.pending
          ? h('span', { className: 'roost-note', style: { margin: 0 } }, '框架刚启动，还在检查…')
            : fw?.hasUpdate
              ? h('span', { className: 'roost-note', style: { margin: 0 } }, `检测到新版 v${fw.latest || ''}`)
              : fw?.needsRestart
                ? h('span', { className: 'roost-note', style: { margin: 0 } }, `当前 v${fw.current} · 待重启生效`)
                : fw?.current
                  ? h('span', { className: 'roost-note', style: { margin: 0 } }, `当前 v${fw.current} · 已是最新`)
                  : null,
    ),
  )

  return h(Sec, {
    title: '组件版本',
    right: h('button', {
      type: 'button', className: 'roost-btn', disabled: busy,
      onClick: onCheck,
    }, busy ? '查着…' : '重新检查'),
  },
    !info
      ? h('div', { className: 'roost-empty' }, '读着…')
      : info.error
        ? h('div', { className: 'roost-note' }, '查不到：' + info.error)
        : h('div', null,
            row('framework', 'Roost 框架'),
            info.framework?.hasUpdate
              ? h('div', { className: 'roost-note' },
                  '框架有新版：可以点下面的「立即更新框架」触发框架自带更新（等价于下载 tar 包解压覆盖原目录，data/ 里的机器人配置和记忆不受影响），完事手动重启 Roost。')
              : null,
            info.framework?.error
              ? h('div', { className: 'roost-note' },
                  '最新版查不到多半是网络或 GitHub 抖动，不影响使用；点「重新检查」再试一次。')
              : null,
            updateBlock,
          ),
  )
}

/**
 * 「保留数据」能勾的几项。**key 必须和后端 `KEEPABLE` 一致**——
 * 后端只认这四个目录名，多一个会被拒。
 *
 * 默认全勾：卸载重装最常见的诉求是「装坏了想重来」，
 * 默认把数据带走才是对的那一边，要删必须自己取消。
 */
const KEEP_ITEMS = [
  ['config', '机器人凭证与主人', 'AppID / AppSecret、主人名单、群组与面板设置'],
  ['data', '会话与消息记录', '每个机器人的会话、账本、端口与实例表'],
  ['plugins', '框架插件', '装在这套 Roost 里的插件'],
  ['logs', '日志', '排障用的运行日志，删了不影响使用'],
]

function SetupTab({ st, reload, toast, busy, run, reg, onSaved, saveCfg }) {
  const [qrSvg, setQrSvg] = useState('')
  const [qrTip, setQrTip] = useState('')
  const [appId, setAppId] = useState('')
  const [secret, setSecret] = useState('')
  /**
   * 手动填写的入口。
   *
   * 之前这条只留了一行灰字「在『设置』里切换接入方式」——
   * 用户在一个四步向导里被指去别的页面找开关，等于没有。
   * 现在就地展开，不用离开这一步。
   */
  const [showManual, setShowManual] = useState(false)
  const [pathOpen, setPathOpen] = useState(false)
  const [dir, setDir] = useState('')
  /** 卸载 / 卸载重装这块：折叠开关、勾选保留项、结果文案 */
  const [wipeOpen, setWipeOpen] = useState(false)
  const [keepSel, setKeepSel] = useState({ config: true, data: true, plugins: true, logs: true })
  const [wipeMsg, setWipeMsg] = useState('')
  const [cfgMsg, setCfgMsg] = useState('')
  const [work, setWork] = useState('')
  const s = st || {}
  /**
   * 接入页「配置主人」候选（框架 v1.1.17+ 才能面板内绑定）。
   *
   * 候选来自 /owner/aliases 的 recent（最近说过话的人，按 id 去重）——
   * 让用户从昵称里点「这是我」，不必自己去找那串 hex openid。
   */
  const [ownerCandidates, setOwnerCandidates] = useState(null)
  const [ownerBusy, setOwnerBusy] = useState('')
  const loadOwnerCandidates = useCallback(async () => {
    try {
      const r = await get('/owner/aliases')
      setOwnerCandidates(Array.isArray(r?.recent) ? r.recent : [])
    } catch {
      setOwnerCandidates([])
    }
  }, [])
  /** 只有框架支持新接口、且机器人在线时才拉候选；否则不打扰 */
  useEffect(() => {
    if (s.ownersApi && s.running) loadOwnerCandidates()
  }, [s.ownersApi, s.running, loadOwnerCandidates])
  const bindOwner = async (openid, remove) => {
    setOwnerBusy(openid)
    try {
      const r = await post('/setup/owner/bind', { openid, remove: Boolean(remove) })
      if (r?.ok) {
        toast(remove ? '已解绑主人' : '已绑定为主人，约 5 秒后生效')
        await Promise.all([reload(), loadOwnerCandidates()])
      } else {
        toast(r?.code === 'OWNERS_API_UNSUPPORTED'
          ? '框架版本太旧，请升级到 v1.1.17+，或去框架面板设主人'
          : r?.message || '没绑上')
      }
    } catch (e) {
      toast('没绑上：' + (e?.message || e))
    } finally {
      setOwnerBusy('')
    }
  }
  const qrTimer = useRef(null)
  const mode = reg?.current || 'qr'
  /** 框架版本对照（/update/deps） */
  const [depsInfo, setDepsInfo] = useState(null)
  const [depsBusy, setDepsBusy] = useState(false)
  const loadDeps = async (force) => {
    setDepsBusy(true)
    try {
      const r = await get('/update/deps' + (force ? '?force=1' : ''))
      setDepsInfo(r && r.ok !== false ? r : { error: r?.message || '查不到' })
    } finally {
      setDepsBusy(false)
    }
  }
  /** 进页查一次（服务端有半小时缓存，不会每点一次都打 GitHub） */
  useEffect(() => { loadDeps(false) }, [])

  /** 框架自更新：状态读框架快照，开关走 saveCfg，手动装走 /apply */
  const [fwUpdate, setFwUpdate] = useState(null)
  const [fwBusy, setFwBusy] = useState(false)
  const loadFwUpdate = async () => {
    setFwBusy(true)
    try {
      const r = await get('/setup/framework-update')
      setFwUpdate(r && r.ok !== false ? r : { error: r?.error || r?.message || '读不到框架更新状态' })
    } catch (e) {
      setFwUpdate({ error: e?.message || '读不到框架更新状态' })
    } finally {
      setFwBusy(false)
    }
  }
  useEffect(() => { loadFwUpdate() }, [])
  const applyFwUpdate = async () => {
    setFwBusy(true)
    try {
      const r = await post('/setup/framework-update/apply', {})
      toast(r?.ok ? (r.message || '框架已更新，记得手动重启') : (r?.error || r?.message || '没更新成'))
      await loadFwUpdate()
    } catch (e) {
      toast('没更新成：' + (e?.message || e))
    } finally {
      setFwBusy(false)
    }
  }
  const toggleFrameworkAuto = async (v) => {
    const r = await saveCfg({ setup: { frameworkAutoUpdate: v } })
    if (r && r.ok === false) toast(r.message || '没存上')
    else { toast(v ? '已开：下次 Roost 启动检测到新版会自动更新' : '已关自动更新'); reload?.() }
  }
  const locked = Boolean(work) || Boolean(busy)

  /**
   * 一键直连（外接协议）。
   *
   * 状态、开、关、试全部由后端 `/roost/pair*` 处理——前端只负责显示和点。
   * **端口和密钥都不让用户填**：密钥由插件生成并存进本插件配置（面板只显示
   * 已设置/未设置），端口交给 Roost 按 botId 分配再读回来。手填这两项是
   * 「配错了也不报错、只是消息进不来」的主要来源。
   */
  const [pair, setPair] = useState(null)
  const [pairBusy, setPairBusy] = useState(false)
  const [pairMsg, setPairMsg] = useState('')
  /**
   * 可选依赖 `ws` 与事件通道。
   *
   * `ws` 只影响「事件流走 WS 还是 SSE」，RPC 和发文件恒走 HTTP。
   * 优先复用框架已装的那份；没装就走 SSE，功能一点不少。
   */
  const [wsInfo, setWsInfo] = useState(null)
  const [wsBusy, setWsBusy] = useState(false)
  /**
   * 框架能力表：连上之后框架有多少方法、其中几个是插件新工具。
   * 只在点按钮时拉（不进 useEffect），免得面板每开一次就多一次请求。
   */
  const [capsInfo, setCapsInfo] = useState(null)
  const loadCaps = async () => {
    try {
      const r = await get('/roost/capabilities')
      setCapsInfo(r && r.ok !== false ? r : null)
      toast(`框架能力：${r?.count ?? 0} 个方法，插件工具 ${r?.pluginTools?.length ?? 0} 个${r?.error ? `（${r.error}）` : ''}`)
    } catch (e) { toast(`读能力表失败：${e?.message ?? e}`) }
  }
  const loadWsInfo = async () => {
    try {
      const r = await get('/roost/ws')
      setWsInfo(r && r.ok !== false ? r : null)
    } catch { setWsInfo(null) }
  }
  const doInstallWs = async () => {
    setWsBusy(true)
    try {
      const r = await post('/roost/ws/install', {})
      toast(r?.ok === false ? (r.message || '装不上') : (r.message || 'ws 已装好'))
      await loadWsInfo()
      await reload()
    } finally { setWsBusy(false) }
  }
  const setTransport = async (t) => {
    setWsBusy(true)
    try {
      const r = await post('/config?mode=patch', { roostHost: { transport: t } })
      if (r?.ok === false) toast(r.message || '改不了')
      else toast(`事件通道已设为 ${t}`)
      await loadWsInfo()
    } finally { setWsBusy(false) }
  }
  const loadPair = async () => {
    try {
      const r = await get('/roost/pair')
      setPair(r && r.ok !== false ? r : null)
    } catch {
      setPair(null)
    }
  }
  /** 步骤 2 的状态变了（Roost 起停）就要重查，否则会一直显示「没在跑」 */
  useEffect(() => { loadPair() }, [s.running])
  useEffect(() => { loadWsInfo() }, [])

  /**
   * @param {{rotate?:boolean}} [o]
   *   rotate = 换一个新密钥（旧的立刻失效）。按钮上要走二次确认——
   *   换完正在连的其它客户端会掉线，误点一次就得重新配。
   */
  const doPair = async ({ rotate = false } = {}) => {
    setPairBusy(true)
    setPairMsg('')
    try {
      const r = await post('/roost/pair/enable', { rotate })
      if (r?.ok === false) {
        setPairMsg(`✗ ${r.message || '没配成'}`)
      } else if (rotate) {
        setPairMsg(`✓ 已换新密钥（旧的立刻失效），已保存并重连 ${r.url}`)
      } else {
        setPairMsg(`✓ 已连上 ${r.url}（端口 ${r.port} 由 Roost 分配，密钥已由插件生成并保存）`)
      }
      toast(r?.ok === false ? (r.message || '没配成') : rotate ? '密钥已换新' : '已直连')
      await loadPair()
      await reload()
    } catch (e) {
      setPairMsg(`✗ ${e?.message ?? e}`)
    } finally {
      setPairBusy(false)
    }
  }

  const doPairTest = async () => {
    setPairBusy(true)
    try {
      const r = await post('/roost/pair/test', {})
      setPairMsg(r?.ok === false ? `✗ ${r.message || '不通'}` : `✓ 通，往返 ${r.ms}ms`)
    } catch (e) {
      setPairMsg(`✗ ${e?.message ?? e}`)
    } finally {
      setPairBusy(false)
    }
  }

  /**
   * 关掉协议。**地址和密钥保留**：下次再开不用重新配对
   *（token 还是原来那个，已经在连的客户端不会被踢下线）。
   */
  const doPairOff = async () => {
    setPairBusy(true)
    try {
      const r = await post('/roost/pair/disable', {})
      setPairMsg(r?.ok === false
        ? `✗ ${r.message || '没关掉'}`
        : `✓ 已关掉${r.warning ? `（${r.warning}）` : ''}，消息暂时收不到`)
      await loadPair()
      await reload()
    } catch (e) {
      setPairMsg(`✗ ${e?.message ?? e}`)
    } finally {
      setPairBusy(false)
    }
  }

  const pairReady = pair?.step === 'ready'
  const pairState = pairReady ? 'done' : s.running ? 'current' : 'todo'

  const stopQr = useCallback(() => {
    if (qrTimer.current) {
      clearInterval(qrTimer.current)
      qrTimer.current = null
    }
  }, [])

  const pollQr = useCallback(
    async (taskId) => {
      const r = await post('/setup/qr/poll', { taskId })
      if (r.ok === false) {
        stopQr()
        setQrTip(r.message || '扫码失败了，重试一次')
        return
      }
      if (r.status === 'pending') return
      stopQr()
      if (r.status === 'done') {
        setAppId(r.appId || '')
        setSecret(r.appSecret || '')
        setQrSvg('')
        setQrTip(`✓ 已拿到 AppID ${r.appId || ''}，点下面「保存」就写进去`)
        await reload()
        onSaved?.()
      } else {
        setQrSvg('')
        setQrTip(r.message || '二维码过期了，重新生成一个')
      }
    },
    [stopQr, reload, onSaved],
  )

  const startQr = useCallback(async () => {
    setQrTip('正在生成二维码…')
    setQrSvg('')
    const r = await post('/setup/qr/start', {})
    if (r.ok === false) {
      setQrTip(r.message || '生成失败')
      return
    }
    setQrSvg(r.qrSvg || '')
    setQrTip('用手机 QQ 扫码，确认后自动填好')
    stopQr()
    qrTimer.current = setInterval(() => pollQr(r.taskId), 2000)
  }, [pollQr, stopQr])

  // 切走页面就停轮询，别在后台一直打
  useEffect(() => () => stopQr(), [stopQr])

  const copy = (t) => {
    try {
      navigator.clipboard?.writeText(t)
      toast('已复制')
    } catch {
      toast('复制失败，手动选一下吧')
    }
  }

  /** 回车即提交——表单里没这个会让人以为按钮才有用 */
  const enter = (fn) => (e) => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    fn()
  }

  const saveBot = () => {
    if (!appId || !secret) return toast('AppID 和 AppSecret 都要填')
    step('写入凭证', '/setup/bot', { name: 'main', appId, appSecret: secret })
  }

  /**
   * 一步一个请求，失败就停。
   *
   * 「一键」不该在第一步失败之后还继续往下点——那只会刷出一串
   * 互相矛盾的报错，用户反而不知道哪一步是真问题。
   */
  const step = async (label, path, body?) => {
    setWork(label)
    const r = await post(path, body)
    setWork('')
    toast(r.ok === false ? r.message || label + '失败' : r.message || label + '完成')
    await reload()
    onSaved?.()
    return r.ok !== false
  }

  const oneKey = async () => {
    const s0 = await get('/setup')
    if (s0.ok === false) return toast(s0.message || '读不到状态')
    if (!s0.installed && !(await step('安装', '/setup/install', dir.trim() ? { dir: dir.trim() } : {}))) return
    if (!s0.hasCreds) {
      if (!appId || !secret) {
        toast('还没有机器人：先启动 Roost，再在第 3 步扫码或手动填 AppID / AppSecret')
        return
      }
      if (!(await step('写入凭证', '/setup/bot', { name: 'main', appId, appSecret: secret }))) return
    }
    if (!s0.running && !(await step('启动', '/setup/start'))) return
    if (!(await step('一键直连', '/roost/pair/enable', {}))) return
    await loadPair()
    toast('直连已配好 —— 去群里说一句话试试')
  }

  /**
   * 卸载 / 卸载重装。
   *
   * 传的是**勾中的目录名**；一项都不勾就是连数据一起删干净（后端也认
   * 「空数组 = 什么都不留」）。成功后必须重读 `/setup` 和直连状态：
   * 删了 config 的话第 4 步要立刻回到「未配对」，不能继续亮绿。
   */
  const doWipe = async (mode) => {
    const keep = KEEP_ITEMS.map(([k]) => k).filter((k) => keepSel[k])
    setWipeMsg('')
    setWork(mode === 'uninstall' ? '卸载' : '卸载重装')
    try {
      /**
       * 两条路径写成字面量，不拼字符串——`test/routes.test.js` 是按源码
       * 扫描「前端调的每个接口后端都有」的，拼出来的路径它看不见，
       * 于是会变成「前端在调不存在的接口 /setup/」。
       */
      const r = mode === 'uninstall'
        ? await post('/setup/uninstall', { keep })
        : await post('/setup/reinstall', { keep })
      await reload()
      onSaved?.()
      await loadPair()
      const bad = r?.ok === false
      setWipeMsg(bad
        ? `✗ ${r.message || '没成'}`
        : `✓ ${r.message || '完成'}${r.warning ? `（${r.warning}）` : ''}`)
      toast(bad ? (r.message || '没成') : mode === 'uninstall' ? '已卸载' : '已重装')
    } catch (e) {
      setWipeMsg(`✗ ${e?.message ?? e}`)
    } finally {
      setWork('')
    }
  }

  /**
   * 六步的状态全部由 `/setup` 的真实字段推出来。
   *
   * 原来概览那套「4 步 / 0 完成」是读一个后端根本不返回的 `steps`，
   * 所以永远显示 0 —— 这里不许再猜：每一步都必须有一份可核对的判据。
   */
  /**
   * 「到底配好了没有」要按 **AppID 在不在** 判断，不能按「有没有 bot 记录」。
   *
   * `s.hasBot` 只要有 bot 条目就是 true——而全新装好的 Roost 本来就带一个
   * 「默认机器人（无 AppID）」。于是这一步显示「已配置」+ 绿勾，
   * 实际上什么都没填，后面启动才报缺 AppID。
   */
  const hasCreds = s.hasCreds ?? (s.bots || []).some((b) => String(b?.appId || '').trim())

  const mark = {
    install: s.installed ? 'done' : 'current',
    /**
     * 启动排在扫码前面（扫码要用 Roost 的接口），所以它只依赖「装好了」。
     */
    start: s.running ? 'done' : s.installed ? 'current' : 'todo',
    bot: hasCreds ? 'done' : s.running ? 'current' : 'todo',
    /**
     * 主人在 Roost 面板里设了没有。
     *
     * 这一步**只能在 Roost 面板里做**——面板里有「主人与群组」那块，
     * 能加能删。dsh-roost 这边只读状态，不代劳：
     * 主人是「谁能指挥这台机器」的根，不该由一个插件代写。
     *
     * Roost 都没装的时候别标 current——主人根本无从谈起，
     * 让它跟着前头一起待着就行。
     */
    owner: s.ownersConfigured ? 'done' : s.installed ? 'current' : 'todo',
  }

  /**
   * 「换账号」的提示。
   *
   * 这个页面只负责把**第一个**机器人建起来（扫码 / 填一次凭证），
   * 改已有账号得去 Roost 面板的「配置」页签——那边才有 AppID / AppSecret 的编辑框。
   * 不写这句的话，用户会在这里反复扫码，扫出来还是同一个机器人，以为没生效。
   */
  const switchHint = () =>
    h('div', { className: 'roost-note', style: { marginTop: 8, width: '100%' } },
      '要换账号（换 AppID / AppSecret）：去 Roost 面板的「配置」里改，或者删掉旧机器人再回来扫码——这里只负责建第一个。',
      s.running && s.webui
        ? h('button', {
            type: 'button', className: 'roost-link', style: { marginLeft: 6 },
            onClick: () => window.open(`${s.webui}#config`, '_blank', 'noopener'),
          }, '打开 Roost 面板')
        : null,
    )

  return h('div', null,

    h('div', { className: 'roost-banner', style: pairReady ? { borderColor: 'color-mix(in srgb, var(--ok) 40%, transparent)' } : null },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' } },
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('b', null, pairReady ? '直连已就绪' : '还没接好'),
          h('i', { style: { display: 'block' } }, pairReady
            ? '群里说一句话试试。没反应看下面的「常见卡点」。'
            : '点右边「一键就绪」：装 Roost、写凭证、启动、一键直连会自动做完。'),
        ),
        h('button', {
          type: 'button', className: 'roost-primary', disabled: locked,
          onClick: oneKey,
        }, work ? work + '…' : pairReady ? '重新检查一遍' : '一键就绪'),
      ),
    ),

    h('div', { style: { padding: '2px 2px 0' } },

      h(Step, {
        n: 1, state: mark.install, title: '装 Roost',
        desc: s.installed
          ? `已装 v${s.version || '?'} · ${s.dirHow || ''}${s.dirOk ? '' : '（但目录里没有 src/main.js）'}`
          : '下载解压就行——Roost 零依赖，不用 npm install',
      },
        h('button', { type: 'button', className: 'roost-btn', onClick: () => setPathOpen((v) => !v) },
          pathOpen ? '收起' : s.installed ? '更改路径' : '改路径'),
        s.installed
          ? h('button', {
              type: 'button', className: 'roost-btn roost-danger',
              onClick: () => { setWipeOpen((v) => !v); setWipeMsg('') },
            }, wipeOpen ? '收起卸载' : '卸载重装')
          : null,
        s.installed
          ? null
          : h('button', {
              type: 'button', className: 'roost-btn', disabled: locked,
              onClick: async () => {
                // 装了自定义路径就先落盘再下载，否则 install() 还按旧 dirOf() 装到默认位置
                if (dir.trim() && dir.trim() !== s.dir && !(await step('绑定目录', '/setup/dir', { dir: dir.trim() }))) return
                step('安装', '/setup/install')
              },
            }, '安装'),
      ),
        /**
         * 卸载 / 卸载重装（折叠，默认收起）。
         *
         * 放在第 1 步而不是单独的页面：会用到它的人此刻正卡在「装」这一步。
         * 两个动作都走二次确认——它们会真的删文件，误点一次代价很大。
         */
        wipeOpen
          ? h('div', { className: 'roost-banner', style: { marginTop: 10, marginBottom: 6 } },
              h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '卸载重装 / 只卸载'),
              h('div', { className: 'roost-note' }, '只动 Roost 自己的目录：'),
              h('div', { className: 'roost-mono', style: { overflowWrap: 'anywhere', margin: '2px 0 6px' } }, String(s.dir || '')),
              h('div', { className: 'roost-note' },
                'DSH 这边的人格、记忆、设置、本插件配置一个都不动。重装是同盘改名 + 重新下载（装的是最新版），不复制数据。'),
              h('div', { className: 'roost-note', style: { marginTop: 4 } },
                '没勾的一律删掉——目录里的 README、docs、旧备份（.bak-*）这些也算在内。'),
              h('div', { className: 'roost-note', style: { fontWeight: 600, marginTop: 10 } }, '保留哪些'),
              ...KEEP_ITEMS.map(([key, label, note]) =>
                h('label', {
                  key,
                  style: { display: 'flex', gap: 8, alignItems: 'flex-start', marginTop: 6, cursor: locked ? 'default' : 'pointer' },
                },
                  h('input', {
                    type: 'checkbox',
                    checked: Boolean(keepSel[key]),
                    disabled: locked,
                    onChange: (e) => setKeepSel((v) => ({ ...v, [key]: e.target.checked })),
                    style: { marginTop: 2, flex: '0 0 auto' },
                  }),
                  h('span', { style: { minWidth: 0 } },
                    h('b', null, label),
                    h('span', { className: 'roost-note', style: { display: 'block', margin: 0 } },
                      `${note}${s.parts && s.parts[key] === false ? '（当前没有这一项）' : ''}`),
                  ),
                )),
              (!keepSel.config || !keepSel.data)
                ? h('div', { className: 'roost-note', style: { marginTop: 8, color: 'var(--bad)' } },
                    !keepSel.config
                      ? 'AppID / AppSecret、主人名单会没，装完要重新扫码或手填凭证。 '
                      : '',
                    !keepSel.data ? '会话和消息记录会没，删了就找不回来。' : '')
                : null,
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 } },
                h(ConfirmLink, {
                  label: '卸载并重装',
                  confirmLabel: '再点一次，确认重装',
                  disabled: locked,
                  primary: true,
                  vivid: true,
                  onConfirm: () => doWipe('reinstall'),
                }),
                h(ConfirmLink, {
                  label: '只卸载',
                  confirmLabel: '再点一次，确认卸载',
                  disabled: locked,
                  onConfirm: () => doWipe('uninstall'),
                }),
                s.running
                  ? h('span', { className: 'roost-note', style: { alignSelf: 'center', margin: 0 } }, '会先自动停掉在跑的 Roost')
                  : null,
              ),
              h('div', { className: 'roost-note', style: { marginTop: 8 } },
                '「只卸载」之后想装回来：点上面的「安装」/「一键安装」，留下的 config / data 会跟着新装的程序一起用。'),
              wipeMsg
                ? h('div', {
                    className: 'roost-mono',
                    style: {
                      marginTop: 8,
                      color: wipeMsg.startsWith('✗') ? 'var(--bad)' : wipeMsg.startsWith('✓') ? 'var(--ok)' : 'inherit',
                    },
                  }, wipeMsg)
                : null,
            )
          : null,
        pathOpen
          ? h('div', { style: { marginTop: 6, marginBottom: 4 } },
              h('div', { className: 'roost-note', style: { marginBottom: 6 } },
                s.installed
                  ? '换到别的目录（里面要有 src/main.js）。改完要重启 Roost 才生效'
                  : '装到哪。留空就用默认（数据目录下的 roost）'),
              h('div', { style: { display: 'flex', gap: 6 } },
                h('input', {
                  className: 'roost-input', placeholder: s.dir || 'D:\\bots\\qq-bot-roost',
                  value: dir, onChange: (e) => setDir(e.target.value), style: { flex: 1 },
                  onKeyDown: (e) => {
                    if (e.key === 'Enter' && dir.trim()) step(s.installed ? '更改' : '绑定', '/setup/dir', { dir: dir.trim() })
                    if (e.key === 'Escape') setPathOpen(false)
                  },
                }),
                h('button', {
                  type: 'button', className: 'roost-btn', disabled: !dir.trim() || locked,
                  onClick: () => step(s.installed ? '更改' : '绑定', '/setup/dir', { dir: dir.trim() }),
                }, s.installed ? '更改' : '绑定'),
              ),
              s.dir ? h('div', { style: { marginTop: 6, display: 'flex', gap: 6, alignItems: 'center' } },
                h('span', { className: 'roost-mono' }, s.dir),
                h('button', { type: 'button', className: 'roost-link', onClick: () => copy(s.dir) }, '复制'),
              ) : null,
            )
          : null,

      /**
       * **先启动，再扫码**——顺序不能反。
       *
       * 扫码是 Roost 那边的接口（`/qr/start`），Roost 没跑就没有接口可调。
       * 之前这一步排在扫码后面，还把「启动」按钮绑成 `!s.hasBot`，
       * 于是死锁：想扫码得先启动，想启动得先有 AppID。
       *
       * 后端 `start()` 其实只要求框架装好，不要求配了机器人
       * （没配就是一个没有 bot 的空面板，正好用来扫码）。
       */
      h(Step, {
        n: 2, state: mark.start, title: '启动 Roost',
        desc: s.running
          ? `在跑，面板 ${s.webui || ':' + (s.port || '')}`
          : `启动后它的面板在本机 ${s.webui || ':' + (s.port || '')}`,
      },
        s.running
          ? h('button', { type: 'button', className: 'roost-btn', onClick: () => window.open(s.webui, '_blank', 'noopener') }, '打开面板看启动状态')
          : h('button', {
              type: 'button', className: 'roost-btn', disabled: locked,
              onClick: () => step('启动', '/setup/start'),
            }, '启动'),
        s.running
          ? h('button', { type: 'button', className: 'roost-btn', disabled: locked, onClick: () => step('停止', '/setup/stop') }, '停止')
          : null,
      ),

      h(Step, {
        n: 3, state: mark.bot, title: '扫码 / 填 AppID、AppSecret',
        desc: hasCreds ? '已配置' : '推荐扫码；扫码用不了就在下面手动填',
      }),
        hasCreds
          ? h('div', { style: { marginTop: 6, marginBottom: 4, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
              h('div', { className: 'roost-mono' },
                (s.bots || []).map((b) => `${b.name || b.id}（${b.appId || '无 AppID'}）`).join('、')),
              h('button', { type: 'button', className: 'roost-link', onClick: () => copy((s.bots || []).map((b) => b.appId).filter(Boolean).join(' ')) }, '复制 AppID'),
              switchHint(),
            )
          : mode === 'manual'
            ? h('div', { style: { marginTop: 6, marginBottom: 4, maxWidth: 470 } },
                h('input', { className: 'roost-input', placeholder: 'AppID', value: appId, onChange: (e) => setAppId(e.target.value), onKeyDown: enter(saveBot), style: { marginBottom: 8 } }),
                h('input', { className: 'roost-input', placeholder: 'AppSecret', type: 'password', value: secret, onChange: (e) => setSecret(e.target.value), onKeyDown: enter(saveBot), style: { marginBottom: 8 } }),
                h('button', {
                  type: 'button', className: 'roost-primary', disabled: !appId || !secret || locked,
                  onClick: saveBot,
                }, '保存凭证'),
                switchHint(),
              )
            : h('div', { style: { marginTop: 10, maxWidth: 430 } },
                h('button', { type: 'button', className: 'roost-primary', disabled: locked, onClick: startQr, style: { width: '100%' } },
                  qrSvg ? '重新生成' : '扫码一键创建'),
                h('div', { className: 'roost-note', style: { marginTop: 6 } },
                  s.running
                    ? '手机 QQ 扫一下，AppID / AppSecret 自动填好'
                    : '先完成上一步「启动 Roost」——扫码用的是它的接口'),
                qrSvg
                  ? h('div', {
                      style: { background: '#fff', padding: 8, borderRadius: 10, lineHeight: 0, margin: '8px 0' },
                      dangerouslySetInnerHTML: { __html: safeSvg(qrSvg) },
                    })
                  : null,
                qrTip ? h('div', { className: 'roost-note' }, qrTip) : null,
                switchHint(),
                (appId || secret || showManual)
                  ? h('div', { style: { marginTop: 10 } },
                      h('input', { className: 'roost-input', placeholder: 'AppID', value: appId, onChange: (e) => setAppId(e.target.value), style: { marginBottom: 8 } }),
                      h('input', { className: 'roost-input', placeholder: 'AppSecret', type: 'password', value: secret, onChange: (e) => setSecret(e.target.value), style: { marginBottom: 8 } }),
                      h('button', {
                        type: 'button', className: 'roost-btn', disabled: !appId || !secret || locked,
                        onClick: saveBot,
                      }, '保存'),
                    )
                  : h('div', { style: { marginTop: 10 } },
                      h('button', {
                        type: 'button', className: 'roost-link',
                        onClick: () => setShowManual(true),
                      }, '扫码用不了？手动填 AppID / AppSecret'),
                    ),
              ),

      /**
       * 一键直连：**推荐路径**。
       *
       * dsh-roost 直接连 Roost 的外接协议，
       * 中间少一层，也就少一处会「静默断链」的地方。
       *
       * 端口和密钥都不给用户填：密钥自动生成后存进本插件配置（面板只显示
       * 已设置/未设置），端口由 Roost 按 botId 分配再读回来。
       */
      h(Step, {
        n: 4,
        state: pairState,
        title: '一键直连（推荐）',
        desc: pair?.text || (s.running ? '点下面按钮，自动开协议、生成密钥、配对' : '先把 Roost 启动起来'),
      },
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          h('button', {
            type: 'button',
            className: pairReady ? 'roost-btn' : 'roost-primary',
            disabled: locked || pairBusy || !s.running,
            onClick: () => doPair(),
          }, pairBusy ? '配着…' : pairReady ? '重新配对' : '一键直连'),
          pairReady
            ? h(ConfirmLink, {
                label: '重置密钥',
                confirmLabel: '确认换新？旧的会失效',
                disabled: locked || pairBusy,
                onConfirm: () => doPair({ rotate: true }),
              })
            : null,
          pairReady
            ? h('button', {
                type: 'button', className: 'roost-btn', disabled: locked || pairBusy,
                onClick: doPairTest,
              }, '测一下')
            : null,
          pairReady
            ? h('button', {
                type: 'button', className: 'roost-btn', disabled: locked || pairBusy,
                onClick: doPairOff,
              }, '关掉直连')
            : null,
        ),
        h('div', { className: 'roost-note', style: { marginTop: 8, width: '100%' } },
          '端口和密钥都由插件自动生成并保管：密钥写进本插件配置，面板上只显示「已设置」'
          + '（要换就在设置页点重置），端口交给 Roost 按机器人分配后读回来。两者都不用你手填。'),
        pairMsg
          ? h('div', {
              className: 'roost-mono',
              style: {
                marginTop: 6,
                color: pairMsg.startsWith('✗') ? 'var(--bad)' : pairMsg.startsWith('✓') ? 'var(--ok)' : 'inherit',
              },
            }, pairMsg)
          : null,
        /** 事件通道：WS 更快，SSE 零依赖；RPC 和文件传输恒走 HTTP */
        h('div', { style: { marginTop: 12, width: '100%' } },
          h('div', { className: 'roost-note', style: { fontWeight: 600, marginBottom: 6 } }, '事件通道'),
          /**
           * 一行只放**状态**（不可点），另一行放**操作**（按钮）。
           * 混在一排时状态和按钮长得一样，用户不知道哪个能点。
           */
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
            (() => {
              const st = wsInfo?.roost || {}
              return h('div', { className: 'roost-pill' + (st.usable ? ' ok' : '') },
                st.usable
                  ? `WS 可用（框架已装${st.version ? ` v${st.version}` : ''}）`
                  : 'WS 不可用，事件走 SSE（功能一样）')
            })(),
            h('div', { className: 'roost-pill' + (wsInfo?.active === 'ws' ? ' ok' : '') },
              `当前走 ${wsInfo?.active === 'ws' ? 'WS' : 'SSE'}`),
          ),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 } },
            h('button', {
              type: 'button', className: 'roost-btn', disabled: wsBusy, onClick: loadWsInfo,
            }, '刷新状态'),
            wsInfo && !wsInfo.roost?.usable
              ? h('button', {
                  type: 'button', className: 'roost-btn', disabled: wsBusy, onClick: doInstallWs,
                }, wsBusy ? '装着…' : '给框架装 ws')
              : null,
          ),
          /** 能力协商：框架升级/插件启停会让方法表变化，面板上要能当场重拉 */
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12, alignItems: 'center' } },
            h('span', { className: 'roost-note', style: { margin: 0, fontWeight: 600 } }, '框架能力'),
            h('div', { className: 'roost-pill' + (capsInfo?.count ? ' ok' : '') },
              capsInfo ? `${capsInfo.count} 个方法 · ${capsInfo.pluginTools?.length ?? 0} 个插件工具` : '未读取'),
            h('button', { type: 'button', className: 'roost-btn', onClick: loadCaps }, '刷新能力表'),
            capsInfo?.pluginTools?.length
              ? h('span', { className: 'roost-note', style: { margin: 0 } },
                  capsInfo.pluginTools.slice(0, 4).map((x) => x.name.replace(/^tool\./, '')).join('、'))
              : null,
          ),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 12, alignItems: 'center' } },
            h('span', { className: 'roost-note', style: { margin: 0 } }, '启动 DSH 时自动启动 Roost'),
            h('span', { className: 'roost-pill' + (s.roostAutoStart ? ' ok' : '') },
              s.roostAutoStart ? '已开启' : '已关闭'),
            h('button', {
              type: 'button', className: 'roost-btn', disabled: wsBusy,
              onClick: async () => {
                setWsBusy(true)
                try {
                  const r = await post('/config?mode=patch', { roostHost: { autoStart: !s.roostAutoStart } })
                  if (r?.ok === false) toast(r.message || '改不了')
                  else toast(s.roostAutoStart ? '已关闭自动启动' : '已开启：下次启动 DSH 会自动拉起 Roost')
                  await reload()
                } finally { setWsBusy(false) }
              },
            }, s.roostAutoStart ? '关掉' : '开启'),
          ),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 12, alignItems: 'center' } },
            h('span', { className: 'roost-note', style: { margin: 0 } }, '用哪条（当前生效的那条会打勾）：'),
            ...[['auto', '自动（有 ws 用 ws）'], ['sse', '只用 SSE'], ['ws', '只用 WS']].map(([v, t]) =>
              h('button', {
                key: v, type: 'button',
                /** `as-btn` 才有「可点」的视觉；`on` 给当前生效的打勾高亮 */
                className: 'roost-pill as-btn' + ((wsInfo?.transport || 'auto') === v ? ' on' : ''),
                disabled: wsBusy,
                onClick: () => setTransport(v),
              }, t)),
          ),
          h('div', { className: 'roost-note', style: { marginTop: 6 } },
            'ws 装在 Roost 框架那边（框架自己的 /ws 也要用），这边直接复用，不重复安装。'
            + 'WS 只影响事件流；RPC 和大文件上传恒走 HTTP——发文件传的是本机路径，'
            + '由框架自己读盘分片上传，字节不经过这条连接。'),
        ),
      ),

      /** 第 5 步：直连配好之后，剩下两件要在群主自己的手机 QQ 里做 */
      h(Step, {
        n: 5, state: pairReady ? 'current' : 'todo', title: '在群里说句话',
        desc: pairReady
          ? '还差两件手工的事：请群主在最新版手机 QQ 里给群开「接收所有消息」，机器人先进群'
          : '先把第 4 步的一键直连配好',
      },
        pairReady
          ? h('div', { className: 'roost-note' },
            '开法：群主在最新版手机 QQ 里 → 群成员列表点这个机器人（或加机器人入群时点「设置权限」）→ 开启「接收全量消息」。'
            + '电脑端 QQ 没有这个设置；它不在 q.qq.com，也不是 intents 位。')
          : null,
      ),

      /**
       * 第 6 步：配置主人。**放在最后**——前面五步是「能跑起来」，
       * 这一步是「谁能指挥它」，是跑起来之后才需要定的事。
       *
       * 框架 v1.1.17+ 有 /api/owners/add|remove，面板内就能从「最近说过话的人」
       * 里点一下绑定，不必跳出去找那串 hex openid。旧框架没有这个接口，
       * 降级为只读状态 + 跳转框架面板（主人是根权限，不代写）。
       */
      h(Step, {
        n: 6, state: mark.owner, title: '配置主人',
        desc: s.ownersConfigured
          ? `已设 ${s.ownerCount || 1} 个主人 —— 群友的话她只当聊天，主人才能指挥她动工具`
          : '设一个主人：她才听指挥、能动工具；否则只把群友的话当聊天',
      },
        s.ownersApi
          ? h('div', null,
            h('p', { className: 'roost-note' },
              '下面是最近说过话的人，点「这是我」就写进框架的主人名单。'
              + '这里绑的是 QQ 群/私聊的 openid；频道用户请去「频道」页用「这是我」登记。'),
            ownerCandidates === null
              ? h('p', { className: 'roost-note' }, s.running
                ? '读取候选…'
                : '框架还没启动：先完成上面的接入步骤，启动后再来这里绑主人。')
              : ownerCandidates.length
                ? h('div', { className: 'roost-g-list' }, ownerCandidates.map((p) => {
                  const bound = (s.owners || []).includes(p.id)
                  return h('div', { className: 'roost-g-row', key: p.id },
                    h('span', null,
                      h('b', null, p.name || '（没有昵称）'),
                      h('span', { className: 'roost-g-hint' },
                        ` · ${{ group: '群', c2c: '私聊', guild: '频道', dm: '频道私信' }[p.kind] || p.kind} · ${String(p.id).slice(0, 10)}…`
                        + (bound ? ' · 已是主人' : ''))),
                    h('button', {
                      type: 'button', className: 'roost-btn',
                      disabled: Boolean(ownerBusy),
                      onClick: () => bindOwner(p.id, bound),
                    }, ownerBusy === p.id
                      ? (bound ? '解绑中…' : '绑定中…')
                      : (bound ? '解绑' : '这是我')))
                }))
                : h('p', { className: 'roost-note' },
                  '还没有候选：先去群里 @ 机器人说句话，回来就能点选。'),
            h('button', {
              type: 'button', className: 'roost-btn', style: { marginTop: 8 },
              disabled: !s.webui,
              onClick: () => window.open(`${s.webui || ''}#groups`, '_blank', 'noopener'),
            }, '打开框架面板管理主人'),
          )
          : h('div', null,
            h('p', { className: 'roost-note' },
              '当前框架版本不支持面板内绑定，请升级到 v1.1.17+；也可以去框架面板设。'),
            h('button', {
              type: 'button', className: 'roost-btn',
              disabled: !s.webui,
              onClick: () => window.open(`${s.webui || ''}#groups`, '_blank', 'noopener'),
            }, s.ownersConfigured ? '打开「主人与群组」' : '去框架面板设主人'),
          ),
      ),
    ),

    h(DepsBlock, {
      info: depsInfo, busy: depsBusy, onCheck: () => loadDeps(true),
      autoUpdate: s.frameworkAutoUpdate === true,
      fw: fwUpdate, fwBusy, running: Boolean(s.running),
      onToggleAuto: toggleFrameworkAuto, onApply: applyFwUpdate,
    }),

    /**
     * 探活身份校验：紧跟着「组件版本」，都是「Roost 到底起没起来」这条线上的事。
     * 普通用户默认关着就行，别把它做成显眼的推荐项。
     */
    h(ProbeIdentityCard, { st: s, saveCfg, toast, reload }),

    /** 面板对外地址：手机 / 反代场景才需要，紧跟接入链路 */
    h(PublicUrlCard, { st: s, saveCfg, toast, reload }),

    /**
     * 2.7：工作区卡片从「设置」挪到这里（本体，控件一个没少）。
     * 不带编号徽标——这页的 1–6 是接入步骤的圆圈号，再排一个 01
     * 会被读成第 7 步；跟「常见卡点」一样只留标题。
     */
    h(WorkspaceCard, { saveCfg, toast, numbered: false }),

    /* 接入这几步用的是圆圈编号，这里就不再编号了 —— 混用两套编号容易读成别的步号 */
    h(Sec, { title: '常见卡点' },
      h('ul', { className: 'roost-note', style: { margin: 0, paddingLeft: 18 } },
        h('li', null, `启动后马上退出：多半是 AppID / AppSecret 填错了，或端口 ${s.port || ''} 被占`),
        h('li', null, '群里没反应：群主没在手机 QQ 里给群开「接收所有消息」，或机器人不在群里'),
        h('li', null, '群里不接话：检查「群聊策略」里的主动接话、触发方式和冷却是否在挡'),
        h('li', null, '面板一切正常但消息全失败：看「概览 → 直连状态」，seq 不动就是事件没进来'),
        s.accessKeySet === false
          ? h('li', null, '访问密钥还没设过：Roost 面板默认只监听本机，够用；要远程访问再去设')
          : null,
      ),
    ),
  )
}

export { DepsBlock, SetupTab, SummaryTab }
