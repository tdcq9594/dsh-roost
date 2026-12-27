import { h, useEffect, useState } from './runtime.mjs'
import { get, post } from './requests.mjs'

const Row = ({ k, children }) =>
  h('div', { className: 'roost-row' },
    h('div', { className: 'roost-k' }, k),
    h('div', { className: 'roost-v' }, children),
  )

/**
 * 多久以前。面板里只需要粗粒度（「3 小时前」就够），
 * 不引 dayjs 那类库——一个插件为了一行字加个依赖不值得。
 */
const sinceText = (t) => {
  const n = Number(t) || 0
  if (!n) return ''
  const m = Math.round((Date.now() - n) / 60000)
  if (m < 1) return '刚刚'
  if (m < 60) return `${m} 分钟前`
  const hr = Math.round(m / 60)
  if (hr < 48) return `${hr} 小时前`
  return `${Math.round(hr / 24)} 天前`
}

/**
 * 条形：单向从左往右，双向从中线往两边长。
 *
 * **这是读数，不是滑块**：所以不给手柄、不接受拖动。
 * 之前画了个竖向游标，看起来像能拖，实际拖不动——暗示错了比没画更糟。
 * 双向那条保留中轴线，正负一眼看得出就够了。
 */
/**
 * 条形：单向从左往右，双向从中线往两边长。**只读**，不给手柄、不能拖。
 *
 * 刻意不用绝对定位：填充条用 margin-left + width 排在正常流里。
 * 之前是 `i{position:absolute;top:0;bottom:0}` + `.roost-bar{position:relative}`，
 * 一旦 `.roost-bar` 那条规则失效（这次是 CSS 里混进了 JS 的 `//` 注释，
 * 把它粘成非法选择器），填充条就脱离父容器、按视口铺满整页——
 * 而且它本身可点，会把下面所有按钮的点击全吃掉。
 * 正常流里最坏只是条画歪，不会变成盖住半屏的挡板。
 */
const Bar = ({ v, bi, tone }) => {
  const val = Math.max(-1, Math.min(1, Number(v) || 0))
  const pct = bi ? Math.round(((val + 1) / 2) * 100) : Math.round(Math.max(0, val) * 100)
  const w = bi ? Math.abs(val) * 50 : Math.max(0, val) * 100
  const left = bi ? (val >= 0 ? 50 : 50 - w) : 0
  return h('div', {
    className: 'roost-bar' + (bi ? ' is-bi' : ''),
    role: 'img',
    'aria-label': `${pct}%`,
    title: `${pct}%（只读，情绪由她自己变）`,
  }, h('i', {
    style: { marginLeft: left + '%', width: w + '%', ...(tone ? { background: tone } : {}) },
  }))
}

/** 情绪三项的读法：数字是内部量，人看的是词 */
/** 三条各用一个色：玫瑰=情绪温度、琥珀=体力能量、青蓝=表达沟通。
    深色底上都要够亮；不使用纯红/纯绿，避免被读成「好/坏」的判定色。 */
const MOOD = [
  { key: 'valence', label: '心情', bi: true, tone: '#e8799f', words: ['很糟', '不太好', '一般', '还行', '不错'] },
  { key: 'energy', label: '精力', bi: false, tone: '#e0a23c', words: ['很累', '有点累', '一般', '有精神', '很活跃'] },
  { key: 'sociability', label: '想说话', bi: false, tone: '#3fa7d6', words: ['不想理人', '有点闷', '一般', '想聊', '很想说'] },
]

/**
 * 取值 → 五个词里挑一个。
 *
 * `bi` 决定量纲：心情是 -1..1（要折成 0..1），另外两条本来就是 0..1。
 * 不区分就会把 -0.6 的心情说成「还行」。
 */
function wordOf(v, words, bi) {
  if (!words) return ''
  const raw = Number(v) || 0
  const x = bi ? (raw + 1) / 2 : raw
  const i = Math.min(words.length - 1, Math.max(0, Math.floor(x * words.length)))
  return words[i]
}

/** 统计卡：小标题 k / 大数字 n / 副标题 sub。老调用只给 label 时仍是两行。
    hint 放 title，长诊断（trace / 耗时拆分）不丢，但不会把卡片撑歪。 */
/** title 要同时带口径说明与副标题：窄栏里 .sub 是 ellipsis，
    只挂 hint 的话被截断的副标题连悬停都看不全。 */
const Stat = ({ n, label, k, sub, tone, hint }) =>
  h('div', {
    className: 'roost-stat ov-tipbox',
    'data-tip': [hint, sub || label].filter(Boolean).join(' · '),
    title: [hint, sub || label].filter(Boolean).join(' · '),
  },
    k ? h('span', { className: 'k' }, k) : null,
    h('b', {
      style: tone === 'bad' ? { color: 'var(--bad)' } : tone === 'ok' ? { color: 'var(--ok)' } : null,
    }, n),
    h('span', { className: 'sub' }, sub || label),
  )

/** 一行状态提示：只在真有问题（或真的好）时出现 */
function Banner({ st, setupSt, err = '' }) {
  if (!st) return h('div', { className: 'roost-banner bad' },
    h('b', null, '读不到宿主状态。'),
    /**
     * 把接口原话带出来（2026-11-29）。
     *
     * 以前这里只有一句通用文案，`/status` 返回的 `message`
     * （真机上是一句 TypeError）在 `setSt()` 那一步被丢掉了 ——
     * 面板故障排查全凭猜，得顺手翻代码才发现跟面板本身无关。
     */
    h('i', null, err
      ? `接口原话：${err}`
      : '「刷新」再试一次；一直这样说明插件没加载完，重载 DSH。'))
  const lt = st.lastTurn
  if (!st.listening) {
    return h('div', { className: 'roost-banner bad' },
      h('b', null, `宿主没在听（端口 ${st.port}）。`),
      h('i', null,
        '固定服务（/v1 控制面、TTS）没人听，扩展和语音会失败。'
        + (st.serverError ? `原因：${st.serverError}。` : '')
        + ' 常见是端口被占或上一轮没退干净——重启 DSH 让端口释放。'))
  }
  if (st.fenceDegraded) {
    return h('div', { className: 'roost-banner bad' },
      h('b', null, '面板接口没有会话鉴权。'),
      h('i', null,
        '当前宿主没有 connection 服务，面板只剩「本机 + 同源」校验——'
        + '本机上的任何程序都能调这些接口。功能不受影响，但别在共用机器上长期这样跑。'))
  }
  if (st.pathErrorCount) {
    /**
     * 链路错误：消息进来了但没处理成一轮，或者轮次成了但回话发不出去。
     *
     * 这类问题以前完全不可见——面板全绿、`lastTurn` 也是 ok，
     * 只有插件日志里一行 `xxx 失败（已吞）`。2026-11-13 两次
     * 「先全绿再不回话」就是这么耗掉的半天。
     */
    const last = (st.pathErrors || [])[st.pathErrors.length - 1] || {}
    const ago = last.at ? Math.max(0, Math.round((Date.now() - last.at) / 1000)) : 0
    return h('div', { className: 'roost-banner bad' },
      h('b', null, `链路里有 ${st.pathErrorCount} 条错误。`),
      h('i', null,
        `${last.stage || '未知阶段'}：${last.message || '未知错误'}`
        + (ago ? `（${ago < 60 ? `${ago} 秒前` : `${Math.round(ago / 60)} 分钟前`}）` : '')
        + ' —— 细节看「排障」（带 stack 前两帧），或重启 DSH 让代码回到干净状态。'))
  }
  if (!st.chats) {
    return h('div', { className: 'roost-banner' },
      h('b', null, '还没有会话接进来。'),
      h('i', null, '在群里说一句话就会自动建一个；也可以先跑一次自测。'))
  }
  if (lt && !lt.ok) {
    return h('div', { className: 'roost-banner bad' },
      h('b', null, '最近一轮失败了。'),
      h('i', null, `${lt.error || '未知错误'} —— 细节看「排障」。`))
  }
  /**
   * 部分子系统没读到（接口 200，但某几块抛错被降级）。
   *
   * 不提示的话，用户看到的是「今天 0 次」「队列空闲」这种**长得像正常**
   * 的假数据，比整页报错更难发现。
   */
  if (Array.isArray(st.statusErrors) && st.statusErrors.length) {
    const list = st.statusErrors
    return h('div', { className: 'roost-banner warn' },
      h('b', null, `${list.length} 块状态没读到。`),
      h('i', null, `${list.slice(0, 3).join('；')}${list.length > 3 ? '…' : ''} —— 这几处显示的是兜底值。`))
  }
  return null
}

/* ---------------- 更新横幅（概览页） ---------------- */

/** localStorage：这一版先不提醒 / 上次看到过的版本（用来判断「刚更新完」） */
const UPD_SKIP = 'roost.update.skip'
const UPD_SEEN = 'roost.update.seen'
const lsGet = (k) => { try { return localStorage.getItem(k) || '' } catch { return '' } }
const lsSet = (k, v) => { try { localStorage.setItem(k, v) } catch {} }

/** RELEASE_NOTES 一段太长：横幅里只放「一句话」那行，完整内容折进 details */
const notesBrief = (s) => {
  const t = String(s || '')
  const m = t.match(/^一句话[：:]\s*(.+)$/m)
  if (m) return m[1].trim()
  const line = t.split('\n').find((l) => l.trim() && !/^#/.test(l))
  return line ? line.trim() : ''
}

/**
 * 装不了时，为什么只能给命令（三种装法各有各的说法）。
 *
 * `link:` 装法**不能给 add 命令**：`dsh plugin add` 就是把参数转发给
 * pnpm，`pnpm add dsh-roost@x` 会把 `"link:…"` 换成真实版本，
 * 符号链接当场变目录、改源码不再生效。开发机的更新方式是 git pull。
 */
const whyManual = (i) => i.linked || i.kind === 'linked'
  ? '开发模式（link: 装法）：这是源码目录，更新请 git pull 后重启 DSH。别跑 plugin add——那会把符号链接换成真实目录，之后改源码就不再生效。'
  : i.hasManager === false
    ? '这个 DSH 版本没有 pluginManager：把下面这行粘到 PowerShell 里跑，跑完重启 DSH。'
    : i.kind === 'unknown'
      ? '找不到已安装的目录：确认下面命令里的 profile 名对不对，再跑。'
      /**
       * 真实目录 + 有 pluginManager，却还是不给按钮 = 这个 DSH 只有
       * `installBundle`（按包名拒绝已存在的包），没有升级用的 `updateBundle`。
       * 这时候「DSH 不让面板自己装」是误导——它让装新包，只是升不了级。
       */
      : i.kind === 'real' && i.hasManager
        ? '这个 DSH 版本的插件面板只能装新包、装不了升级：把下面那行粘到 PowerShell 里跑，跑完重启 DSH。'
        : 'DSH 不让面板自己装：把下面这行粘到 PowerShell 里跑，跑完重启 DSH。'

/**
 * 概览页顶部的更新横幅。
 *
 * **自己不查更新**：只读 `/update/check` 的后台快照——插件启动 10 秒后查
 * 一次、之后每 6 小时一次，结果存在服务端。没新版就返回空，一个像素不占；
 * 也不会因为「用户打不打开面板」决定有没有人检查。
 *
 * 能自更新（真实目录 + 有 pluginManager）就直接给按钮，点一下装完；
 * 装不了（开发模式 / 老 DSH / DSH 拒绝重装）才把手动命令顶上来。
 */
function UpdateBanner({ toast }) {
  const [info, setInfo] = useState(null)
  const [busy, setBusy] = useState(false)
  const [skip, setSkip] = useState(() => lsGet(UPD_SKIP))
  /** 刚更新完：显示这一版改了什么（只在版本变过时出现一次） */
  const [notes, setNotes] = useState(null)

  const fetchInfo = async (force) => {
    try {
      const r = await get('/update/check' + (force ? '?force=1' : ''))
      setInfo(r)
      return r
    } catch {
      setInfo(null)
      return null
    }
  }

  /**
   * `pending` = 后台还没查完（刚启动 10 秒内）：4 秒后再问一次。
   *
   * 最多重试 5 次就停：后台检查被环境变量关掉时（`DSH_ROOST_NO_UPDATE_WATCH=1`）
   * 会永远 pending，无上限重试等于给首页挂了一个永不停机的定时器。
   */
  useEffect(() => {
    let timer = null
    let alive = true
    let tries = 0
    const tick = async () => {
      const r = await fetchInfo(false)
      if (!alive) return
      if (r && r.pending && tries++ < 5) timer = setTimeout(tick, 4000)
    }
    tick()
    return () => { alive = false; if (timer) clearTimeout(timer) }
  }, [])

  /** 版本变过才弹「这次改了什么」；第一次装（没记录）只记下版本，不弹 */
  const own = info && info.own ? info.own : ''
  useEffect(() => {
    if (!own) return
    const seen = lsGet(UPD_SEEN)
    if (!seen) { lsSet(UPD_SEEN, own); return }
    if (seen === own) return
    get('/update/notes').then((r) => { if (r && r.notes) setNotes(r) }).catch(() => {})
  }, [own])

  const copy = async (text) => {
    try {
      await navigator.clipboard.writeText(text)
      toast('命令复制好了，粘到 PowerShell 里跑')
    } catch {
      toast('复制失败，手动选中那行命令复制')
    }
  }

  const doSelf = async () => {
    setBusy(true)
    try {
      /**
       * 横幅只有一颗按钮，所以**冷却期内直接带 `fresh`**。
       *
       * 不带的话 pnpm 的 `minimumReleaseAge` 会把刚发的版本过滤掉：
       * 轻则静默装回旧版，重则 `no-matching-version`——用户看到的就是
       * 「有新版本、点了没反应」。设置页那边有单独的「立即安装」按钮，
       * 这里没有，就别让他为了一条 yaml 豁免多跑一趟。
       */
      const fresh = Boolean(info && (info.cooling || info.coolingUnknown))
      const r = await post('/update/self', { fresh })
      toast(r.message || (r.ok ? '装好了，重启 DSH 生效' : '没更新成'))
      await fetchInfo(true)
    } finally {
      setBusy(false)
    }
  }

  const pending = Boolean(info && info.pending)
  const restart = Boolean(info && info.ok !== false && info.pendingRestart && !info.hasUpdate)
  /** 源地址只留主机名（和设置页同一口径） */
  const hostOf = (u) => String(u || '').replace(/^https?:\/\//, '').replace(/\/+$/, '')
  /** 跳过的是**这一版**：出了下一版还会提示 */
  const upd = Boolean(info && info.ok !== false && info.hasUpdate && info.latest
    && !pending && skip !== info.latest)

  return h('div', null,
    notes
      ? h('div', { className: 'roost-banner' },
          h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' } },
            h('b', null, `已更新到 v${notes.version || own}`),
            h('span', { style: { flex: '1 1 auto' } }),
            h('button', {
              type: 'button', className: 'roost-btn',
              onClick: () => { lsSet(UPD_SEEN, own); setNotes(null) },
            }, '知道了')),
          h('i', null, notesBrief(notes.notes)),
          h('details', { className: 'roost-note', style: { marginTop: 6 } },
            h('summary', { style: { cursor: 'pointer', fontSize: 11.5 } }, '这次改了什么'),
            h('div', { style: { whiteSpace: 'pre-wrap', marginTop: 6, lineHeight: 1.7 } }, notes.notes)))
      : null,

    upd
      ? h('div', { className: 'roost-banner warn' },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            h('b', null, `有新版本 v${info.latest}`),
            h('i', { style: { margin: 0 } }, `（现在是 v${info.own}）`),
            h('span', { style: { flex: '1 1 auto' } }),
            info.canSelf
              ? h('button', {
                  type: 'button', className: 'roost-primary', disabled: busy, onClick: doSelf,
                }, busy ? '安装中…' : `更新到 v${info.latest}`)
              : null,
            h('button', {
              type: 'button', className: 'roost-btn',
              title: '这一版先不提醒；出了下一版还会提示',
              onClick: () => { lsSet(UPD_SKIP, info.latest); setSkip(info.latest) },
            }, '这版先不提醒')),
          h('i', null, info.canSelf
            ? '装完重启 DSH 才生效；设置、人格、记忆、扩展都不动。'
            : whyManual(info)),
          /**
           * 镜像滞后时把话说在前面：用户看到「你的源上是旧版」就不会以为
           * 是更新坏了，也不会为了更新去手动换源——这次装的是官方那份。
           */
          info.mirrorLag
            ? h('i', null, info.canSelf
              ? `你配的源（${hostOf(info.registry)}）还没同步 v${info.latest}，`
                + '这次直接从官方源装，装完重启 DSH 才生效。'
              // 装不了的时候别许一个我们做不到的承诺（link: 装法根本没按钮）；
              // 下面那行手动命令已经自带 --registry，不用再叮嘱一遍
              : `你配的源（${hostOf(info.registry)}）还没同步 v${info.latest}。`)
            : null,
          /** `link:` 装法没有可用命令（服务端返回空串）：只留上面那句「git pull 后重启」 */
          info.command
            ? h(info.canSelf ? 'details' : 'div', { className: 'roost-cmd' },
                info.canSelf
                  ? h('summary', null, '或者自己在 PowerShell 里跑（一行就够）')
                  : null,
                h('code', null, info.command),
                h('button', {
                  type: 'button', className: 'roost-btn',
                  onClick: () => copy(info.command),
                }, '复制'))
            : null)
      : null,

    restart
      ? h('div', { className: 'roost-banner' },
          h('b', null, `v${info.installed} 已经装好，等重启`),
          h('i', null, '重启 DSH 之后版本号和功能才会变；设置、人格、记忆、扩展都不受影响。'))
      : null,
  )
}

/**
 * 接入步骤：普通分节 + 标题行状态徽章。
 * 主人 2026-11-24 明确不要左侧圆圈 + 竖线那套进度条：长步骤会把线拉断，反而乱。
 */
const STEP_STATE = {
  done: { cls: 'ok', label: '已完成' },
  current: { cls: 'warn', label: '进行中' },
  bad: { cls: 'bad', label: '待处理' },
  todo: { cls: '', label: '待完成' },
}
const Step = ({ n, state, title, desc, children, extra }) => {
  const st = STEP_STATE[state] || STEP_STATE.todo
  return h('div', { className: 'roost-step ' + (state || 'todo') },
    h('div', { className: 'roost-step-h' },
      h('span', { className: 'roost-step-n' }, String(n).padStart(2, '0')),
      h('span', { className: 'roost-title' }, title),
      h('span', { className: 'roost-pill' + (st.cls ? ' ' + st.cls : '') }, st.label),
      children ? h('div', { className: 'roost-step-actions' }, children) : null,
    ),
    h('div', { className: 'roost-note', style: { marginTop: 4 } }, desc),
    extra || null,
  )
}

/**
 * 二次确认的行内按钮：删/清这类不可逆动作都要过一次。
 *
 * 习惯上分三段：平时是灰底普通按钮 → 点一下变成红底「确认删除」→ 再点才执行。
 * 4 秒没点就自己退回，不会一直挂在「确认」状态等人误触。
 */
function ConfirmLink({ label, confirmLabel, onConfirm, disabled, danger = true, style = null, primary = false, vivid = false }) {
  const [arm, setArm] = useState(false)
  useEffect(() => {
    if (!arm) return
    const t = setTimeout(() => setArm(false), 4000)
    return () => clearTimeout(t)
  }, [arm])
  return h('button', {
    type: 'button',
    /**
     * `primary` = 用主按钮的尺寸（动作是这块的主线）；
     * `vivid` = 实心红（见 `.roost-danger`），只给「卸载重装」这种
     * 一眼就该看出来是危险操作的地方用。
     */
    className: (primary ? 'roost-primary' : 'roost-btn')
      + (danger ? ' danger' : '')
      + (vivid ? ' roost-danger' : '')
      + (arm ? ' armed' : ''),
    style,
    disabled,
    onClick: () => {
      if (!arm) return setArm(true)
      setArm(false)
      onConfirm()
    },
  }, arm ? confirmLabel : label)
}

/**
 * 217：群印象清空确认（两步按钮 + 可选「同时关闭本群自动整理」复选）。
 * 已关闭自动整理的群不显示复选项；默认不勾。
 */
function ChatClearConfirm({ label, confirmLabel, onConfirm, autoDisabled = false, style = null }) {
  const [arm, setArm] = useState(false)
  const [alsoDisable, setAlsoDisable] = useState(false)
  useEffect(() => {
    if (!arm) return
    const t = setTimeout(() => { setArm(false); setAlsoDisable(false) }, 4000)
    return () => clearTimeout(t)
  }, [arm])
  return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 6, ...(style || {}) } },
    arm && !autoDisabled
      ? h('label', { style: { fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 } },
          h('input', {
            type: 'checkbox', checked: alsoDisable,
            onChange: (e) => setAlsoDisable(Boolean(e?.target?.checked)),
          }),
          '同时关闭本群自动整理')
      : null,
    h('button', {
      type: 'button',
      className: 'roost-btn danger' + (arm ? ' armed' : ''),
      onClick: () => {
        if (!arm) { setArm(true); return }
        setArm(false)
        const disableAuto = !autoDisabled && alsoDisable
        setAlsoDisable(false)
        onConfirm({ disableAuto })
      },
    }, arm ? confirmLabel : label),
  )
}

/* ---------------- 概览 ---------------- */

/**
 * 端口那一节到底该显示什么。**纯函数，好测**。
 *
 * 配置是**意愿**，实际 bind 的是**现实**，被占后会顺延。
 * 「配置 17321、实际 17322」必须让用户看见——否则他按 17321 去连，
 * 怎么都连不上还以为是插件坏了。
 *
 * 但反过来更危险：`actualPort` 还是 0 的时候（服务刚起、或重启那几百毫秒），
 * 拿配置值冒充「我们实际在听的端口」，就会给出一条**假红字**，
 * 用户照着它去改一个本来就对的值。所以这里宁可说「还不知道」。
 */
/**
 * 概览页「直连状态」那一格的结论全部在这里算，别在渲染层自己拼。
 *
 * 移除 ai-chat 之后只有一个通道，不再有「两端端口对不对得上」这回事——
 * 消息由框架外接协议的事件流推进来，能不能收到全看连没连上 + seq 有没有推进。
 */
function portView(st) {
  const r = st?.roost || {}
  const map = {
    online: { kind: 'ok', text: '✓ 已连上外接协议，消息直接进来' },
    /** 对端没启动：不是错误，别用红字吓人 */
    waiting: { kind: 'unknown', text: 'Roost 没在运行，启动后会自动连上' },
    connecting: { kind: 'unknown', text: '正在连 Roost…' },
    reconnecting: { kind: 'unknown', text: '断了，正在重连（会从上次的 seq 补拉）' },
    error: { kind: 'bad', text: `✗ 连不上：${r.lastError || '未知原因'}` },
    stopped: { kind: 'unknown', text: '已停止（配置关了或插件已卸载）' },
  }
  const it = map[r.state] || { kind: 'unknown', text: `状态：${r.state || '还没开始'}` }
  return {
    kind: it.kind,
    /** 停在同一个数字 = 事件没进来，比「指示灯绿着」更能说明问题 */
    cell: r.seq ? `seq ${r.seq}` : '—',
    text: it.text,
  }
}

export { Banner, Bar, ChatClearConfirm, ConfirmLink, MOOD, Row, Stat, Step, UpdateBanner, portView, sinceText, wordOf }
