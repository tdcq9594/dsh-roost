import { h, useCallback, useEffect, useState } from './runtime.mjs'
import { FEEDBACK_GROUP, SUPPORT_LINKS, get, post } from './requests.mjs'
import { Dropdown, Pill, Sec } from './controls.mjs'
import { GRow } from './group-chat.mjs'
import { PageModal } from './dialogs.mjs'

/**
 * 更新块（设置页最上面）。
 *
 * 放在设置页顶部而不是单开一个侧边栏入口，是主人的决定：更新是低频动作，
 * 为它多占一行侧边栏不划算；而设置页是"改这台机器"的地方，更新本来就属于这里。
 *
 * 两块东西各自独立：
 *   · **本体**——走 DSH 的 pluginManager 装 npm 包，装完要重启 DSH
 *   · **人格库**——从仓库拉 personas/*.md，即时生效、不碰你改过的
 * 刻意**都不自动**：本体更新会改用户的安装，人格变味比版本旧难受得多。
 */
function UpdatesBlock({ toast }) {
  const [info, setInfo] = useState(null)
  const [repo, setRepo] = useState(null)
  const [busy, setBusy] = useState('')
  const [at, setAt] = useState('')
  /** 上一次自更新的失败详情：错误码之外还有 pnpm 的分类、原文和日志路径 */
  const [fail, setFail] = useState(null)
  /** 「成功但版本不对」也要留一块持久提示：降级是静默的，toast 一闪就没 */
  const [notice, setNotice] = useState(null)
  /** 5.8 测试版通道：改完立刻重查一次，否则要等 6 小时缓存 */
  const [channel, setChannel] = useState(() => {
    try { return localStorage.getItem('roost.update.channel') === 'beta' ? 'beta' : 'latest' } catch { return 'latest' }
  })

  /**
   * 读检查结果。
   *
   * 默认只读**后台快照**（插件启动 10 秒后查一次、之后 6 小时一次），
   * 所以进设置页不会卡在 registry 的 8 秒超时上；`force` 才是真的重查。
   */
  const loadCheck = async (force, ch = channel) => {
    /** 5.8：带上通道，后端据此比 latest 还是 next；force 时一并重查 */
    const qs = `?channel=${encodeURIComponent(ch)}` + (force ? '&force=1' : '')
    const r = await get('/update/check' + qs)
    setInfo(r && r.ok !== false ? r : { ok: false, own: r?.own || '', error: r?.error || '查不到', canSelf: false })
    setAt(new Date().toLocaleTimeString())
  }
  const loadRepo = async () => {
    try {
      const r = await get('/personas/repo')
      if (r.ok !== false) setRepo(r)
    } catch {}
  }
  useEffect(() => { loadCheck(false, channel); loadRepo() }, [])

  const doSelf = async (fresh) => {
    setBusy(fresh ? 'fresh' : 'self')
    try {
      const r = await post('/update/self', { fresh })
      /**
       * 失败时把**完整结果**留下来，而不只是弹一句 toast。
       *
       * 以前所有失败都只弹「更新失败，本地什么都没动」，用户没法定性；
       * 现在错误码、pnpm 分类、诊断原文、日志路径都在 `r.detail` 里，
       * 折在下面让他随时能翻出来发给别人。
       */
      setFail(r && r.ok === false ? r : null)
      // 降级 / 没核对到版本：toast 一闪就没，必须留一块持久提示，
      // 否则用户看到「已装新版」，重启后还是旧版
      setNotice(r && r.ok && (r.downgraded || r.unverified) ? r : null)
      toast(r.message || (r.ok ? '更新完成，重启 DSH 生效' : '没更新成'))
      // 装完必须强刷：快照是装之前的，直接读回来还是「有新版」
      await loadCheck(true)
    } finally {
      setBusy('')
    }
  }

  const doPersonas = async () => {
    setBusy('personas')
    try {
      const r = await post('/personas/sync', {})
      if (r.skipped) toast(r.why || '这次没更新')
      else {
        const parts = []
        if (r.updated?.length) parts.push(`更新 ${r.updated.length} 个`)
        if (r.untouched?.length) parts.push(`跳过 ${r.untouched.length} 个（你改过）`)
        if (r.failed?.length) parts.push(`失败 ${r.failed.length} 个`)
        toast(parts.join('；') || '已经是最新的')
      }
      await loadRepo()
    } finally {
      setBusy('')
    }
  }

  const own = info?.own ? 'v' + info.own : '—'
  const latest = info?.latest ? 'v' + info.latest : ''
  const pending = repo?.pending || 0
  /** 源地址只留主机名：面板一行放不下完整 URL，用户认的也是 `registry.npmmirror.com` */
  const hostOf = (u) => String(u || '').replace(/^https?:\/\//, '').replace(/\/+$/, '')

  return h(Sec, {
    n: '01', title: '更新',
    right: h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
      /**
       * 5.8 测试版通道：稳定版 / 测试版（npm dist-tag `beta`）。
       * 切换只改「比哪个版本」，不改安装方式；存 localStorage 免得每次进来都要选。
       */
      h(Dropdown, {
        className: 'roost-input', title: '更新通道：稳定版（latest）/ 测试版（beta）',
        style: { width: 'auto', padding: '2px 6px', fontSize: 11.5 },
        value: channel,
        onChange: (e) => {
          const v = e.target.value === 'beta' ? 'beta' : 'latest'
          setChannel(v)
          try { localStorage.setItem('roost.update.channel', v) } catch {}
          loadCheck(true, v)
        },
      },
        h('option', { value: 'latest' }, '稳定版'),
        h('option', { value: 'beta' }, '测试版 beta')),
      h('button', { type: 'button', className: 'roost-btn', onClick: () => { loadCheck(true, channel); loadRepo() } }, '重新检查'),
    ),
  },
    /* ---- 本体 ---- */
    h('div', { className: 'roost-item' },
      h('div', { className: 't' },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' } },
          h('span', { style: { fontWeight: 600 } }, 'dsh-roost 本体'),
          h('span', { className: 'roost-note', style: { margin: 0 } },
            `当前 ${own}`
            + (info?.pendingRestart ? ` · 已装 v${info.installed}（重启生效）` : '')
            + (latest ? ` · 最新 ${latest}` : '')
            + (info?.ageText ? `（${info.ageText}）` : '')),
          info?.hasUpdate ? h(Pill, { tone: 'info' }, '有新版') : null,
          info?.pendingRestart && !info?.hasUpdate ? h(Pill, { tone: 'ok' }, '待重启') : null,
        ),
        /**
         * 三种装法要说清，不然用户点不动按钮也不知道为什么：
         * 开发模式（符号链接）根本不该更新，会把源码链路搞断。
         */
        h('div', { className: 'roost-note', style: { marginTop: 2 } },
          info?.pending
            // 后台还没查完：不能说「已是最新」，那是在编
            ? '后台正在检查最新版（启动后 10 秒查一次，之后每 6 小时一次）；点「重新检查」可以立刻查。'
            : info?.kind === 'linked'
              // link: 装法连命令都不给（见 updateCommand 注释）：add 会把链接换成真实目录
              ? '开发模式（link: 装法）：自更新已禁用，下面也没有可跑的命令。更新请 git pull 后重启 DSH。'
              : info?.pendingRestart
                // 装完没重启：磁盘上已经是新版，运行中的还是旧版。这句话不写清楚，
                // 用户会以为"更新失败"，然后再点一次
                ? `新版已经装到磁盘上了，重启 DSH 就会生效（面板上的版本号要重启后才变）。`
                : info?.kind === 'real'
                  /**
                   * 真实目录但没有 `updateBundle`：面板装不了升级。
                   * 这时候还写「装完要重启」会让人以为按钮在、只是没显示。
                   */
                  ? (info?.canSelf === false
                    ? '这个 DSH 版本的插件面板只能装新包、装不了升级，请用下面那行命令（跑完重启 DSH）。'
                    : '装完要重启 DSH 才生效。')
                  : info?.hasManager === false
                    ? '这个 DSH 版本没有 pluginManager，请用下面那行命令手动更新。'
                    : (info?.error
                      ? `查不到最新版：${info.error}——不影响试装，pnpm 会自己解析 latest。`
                      : '')),
        (info?.cooling || info?.coolingUnknown) && info?.hasUpdate
          ? h('div', { className: 'roost-note', style: { color: 'var(--warn)', marginTop: 2 } },
              info?.cooling
                ? `${latest} 发布不满 24 小时（pnpm 默认不装这么新的版本，会降级），${info.coolingLeftText}。`
                  + '点「立即安装」会先给 dsh-roost 加一条豁免再装。'
                : `查不到 ${latest} 的发布时间，可能仍在 pnpm 的 24 小时冷却期内。`
                  + '点「立即安装」会加一条只对本包生效的豁免，避免静默装到旧版。')
          : null,
        /**
         * 「是谁说的」要写在面板上。
         *
         * 用户配了镜像时，镜像滞后会让面板一直说「已是最新」——而 npm 上
         * 明明有新版。现在版本判断取两个源里较新的那个，镜像是谁说清楚的，
         * 免得用户以为源配错了、或者以为更新坏了。
         */
        info?.mirrorLag
          ? h('div', { className: 'roost-note', style: { color: 'var(--warn)', marginTop: 2 } },
              `你配的源（${hostOf(info.registry)}）还停在 v${info.mirrorLatest}，`
              + `${latest} 目前只在官方源上。版本判断按官方算`
              + (info.canSelf ? '，点更新也会直接从官方装，不用先换源。' : '。'))
          : null,
        info?.ok !== false && info?.registry && !info?.mirrorLag
          ? h('div', { className: 'roost-note', style: { marginTop: 2, opacity: 0.65 } },
              `查询源：${hostOf(info.registry)}`)
          : null,
      ),
      h('div', { className: 'roost-acts' },
        /**
         * 装好待重启时给一颗**禁用**按钮，而不是什么都不显示。
         *
         * 按钮直接消失会让人以为"更新入口没了"；留一颗灰的，
         * 顺带把"该做什么"写在按钮上（重启）。
         */
        info?.pendingRestart && !info?.hasUpdate
          ? h('button', {
              type: 'button', className: 'roost-btn', disabled: true,
              title: '重启 DSH 之后版本号和功能才会变',
            }, `已装 v${info.installed} · 待重启`)
          : null,
        info?.canSelf && info?.hasUpdate
          ? h('button', {
              type: 'button', className: 'roost-primary', disabled: Boolean(busy),
              onClick: () => doSelf(false),
            }, busy === 'self' ? '更新中…' : `更新到 ${latest}`)
          : null,
        /**
         * 查不到最新版时的出口。
         *
         * `check()` 只是前置判断，装的时候 pnpm 自己会解析 latest tag。
         * 不给这个按钮的话，registry 一超时（国内很常见）用户就彻底没辙了。
         */
        info?.canSelf && info?.unknownLatest
          ? h('button', {
              type: 'button', className: 'roost-primary', disabled: Boolean(busy),
              title: '查不到版本号不影响安装：让 pnpm 自己解析 latest',
              onClick: () => doSelf(false),
            }, busy === 'self' ? '更新中…' : '按 latest 试装')
          : null,
        info?.canSelf && info?.hasUpdate && (info?.cooling || info?.coolingUnknown)
          ? h('button', {
              type: 'button', className: 'roost-btn', disabled: Boolean(busy),
              title: '改 pnpm-workspace.yaml 加一条只对 dsh-roost 生效的豁免，然后立刻装',
              onClick: () => doSelf(true),
            }, busy === 'fresh' ? '安装中…' : '立即安装（不等 24 小时）')
          : null,
      ),
    ),
    /**
     * 手动更新命令（兜底出口）。
     *
     * 三种装不了的情况（开发模式符号链接 / 没有 pluginManager /
     * DSH 以 already-installed 拒绝重装）以前只能给一句
     * 「去 DSH 插件管理里手动更新」——用户根本不知道要跑什么。
     * 命令里的 profile 名是服务端从**真实安装目录**推出来的，
     * 不是写死的 desktop（用 web / headless profile 的人不会装错地方）。
     *
     * 放在 `.roost-item` **外面**：那个容器是 `display:flex;align-items:baseline`，
     * 塞进去会和标题、按钮挤成一行，命令被压到只剩几个字宽。
     */
    info?.command
      ? h(info.canSelf ? 'details' : 'div', { className: 'roost-cmd' },
          info.canSelf
            ? h('summary', null, `也可以自己在 ${info.shell} 里跑（profile: ${info.profile}）`)
            : h('div', { className: 'roost-note', style: { flex: '1 1 100%', margin: '0 0 2px' } },
                `在 ${info.shell} 里跑这一行，跑完重启 DSH（profile: ${info.profile}）：`),
          h('code', null, info.command),
          h('button', {
            type: 'button', className: 'roost-btn',
            onClick: async () => {
              try { await navigator.clipboard.writeText(info.command); toast('命令复制好了') }
              catch { toast('复制失败，手动选中那行复制') }
            },
          }, '复制'))
      : null,
    /**
     * 自更新失败的详情。
     *
     * toast 一闪就没了，而"为什么失败"恰恰是用户唯一的求助材料：
     * 错误码、pnpm 的分类（网络/权限/磁盘满）、诊断原文、日志路径，
     * 全折在这里，需要时展开抄给别人。
     */
    fail
      ? h('div', { className: 'pv-warn', style: { marginTop: 8 } },
          h('div', { style: { flex: '1 1 100%' } },
            h('div', { style: { fontSize: 12, fontWeight: 600 } }, '这次没装上'),
            h('div', { className: 'roost-note', style: { marginTop: 2 } }, fail.message || '没有更多信息'),
          ),
          (() => {
            const d = fail.detail || {}
            const lines = [
              fail.code ? `code: ${fail.code}` : '',
              /** 升级专用：卡在哪一步、从哪版到哪版（停在 check 说明 profile 没动） */
              d.step ? `step: ${d.step}` : '',
              (d.from || d.to) ? `version: ${d.from || '?'} → ${d.to || '?'}` : '',
              d.kind ? `kind: ${d.kind}${d.timedOut ? '（静默超时）' : ''}` : '',
              d.failedAt ? `failedAt: ${d.failedAt}` : '',
              d.exitCode != null ? `exitCode: ${d.exitCode}` : '',
              d.logPath ? `log: ${d.logPath}` : '',
              d.diagnostic ? `diagnostic: ${d.diagnostic}` : '',
              d.output ? `output: ${d.output}` : '',
            ].filter(Boolean)
            if (!lines.length) return null
            return h('details', { className: 'roost-note', style: { flex: '1 1 100%', margin: 0 } },
              h('summary', { style: { cursor: 'pointer' } }, '技术细节（复制给别人更好排查）'),
              h('div', { className: 'roost-mono', style: { marginTop: 5, whiteSpace: 'pre-wrap', lineHeight: 1.6 } },
                lines.join('\n')),
            )
          })(),
          /** 装失败时把命令一起给出来：DSH 拒绝重装 / 权限问题，唯一的出路就是手动跑一行 */
          fail.command
            ? h('div', { className: 'roost-cmd', style: { flex: '1 1 100%' } },
                h('code', null, fail.command),
                h('button', {
                  type: 'button', className: 'roost-btn',
                  onClick: async () => {
                    try { await navigator.clipboard.writeText(fail.command); toast('命令复制好了') }
                    catch { toast('复制失败，手动选中那行复制') }
                  },
                }, '复制命令'))
            : null,
          h('button', { type: 'button', className: 'roost-btn', onClick: () => setFail(null) }, '知道了'),
        )
      : null,

    /**
     * 更新「成功」但没装到想要的版本：持久展示，别只弹 toast。
     * pnpm 被 24h 冷却挡住时是**静默降级、不报错**，用户唯一的线索就是这块。
     */
    notice
      ? h('div', { className: 'pv-warn', style: { marginTop: 8 } },
          h('div', { style: { flex: '1 1 100%' } },
            h('div', { style: { fontSize: 12, fontWeight: 600 } }, '装上了，但版本不对'),
            h('div', { className: 'roost-note', style: { marginTop: 2 } }, notice.message || '没能核对到实际装到的版本'),
          ),
          h('button', { type: 'button', className: 'roost-btn', onClick: () => setNotice(null) }, '知道了'),
        )
      : null,

    /* ---- 人格库 ---- */
    h('div', { className: 'roost-item', style: { marginTop: 8 } },
      h('div', { className: 't' },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' } },
          h('span', { style: { fontWeight: 600 } }, '人格库'),
          h('span', { className: 'roost-note', style: { margin: 0 } },
            repo ? `${(repo.personas || []).length} 个` + (pending ? ` · ${pending} 个可更新` : ' · 都是最新的') : '读着…'),
          repo?.stale ? h(Pill, { tone: 'warn' }, '缓存清单') : null,
        ),
        h('div', { className: 'roost-note', style: { marginTop: 2 } },
          repo && repo.gate && repo.gate.ok === false
            ? repo.gate.why + '，先升级本体。'
            : '从 dsh-roost-personas 仓库拉。只覆盖没改过的，你自己改过和自建的一个不碰；即时生效不用重启。'),
      ),
      h('div', { className: 'roost-acts' },
        h('button', {
          type: 'button', className: 'roost-btn',
          disabled: Boolean(busy) || (repo?.gate && repo.gate.ok === false),
          onClick: doPersonas,
        }, busy === 'personas' ? '更新中…' : (pending ? `一键更新 ${pending} 个` : '一键更新')),
      ),
    ),

    at ? h('div', { className: 'roost-note', style: { marginTop: 6 } }, `最后检查 ${at}`) : null,
  )
}

/** 交流反馈群：固定群号，一键复制 */
/**
 * 更新历史。
 *
 * 面板原来只在**版本变过**时弹一次「这次改了什么」，看过就没了——
 * 换机器、隔几版才回来、或者想知道某个行为是哪版改的，都没有地方翻。
 * 这里把 notes 里的版本全列出来，默认当前版本。
 */
function ChangelogBlock({ toast }) {
  const [data, setData] = useState(null)
  const [sel, setSel] = useState('')
  const load = useCallback(async (v) => {
    try {
      const r = await get('/update/notes' + (v ? '?version=' + encodeURIComponent(v) : ''))
      if (r) { setData(r); setSel(r.showing || r.version || '') }
    } catch { /* 读不到就留空，别让整页崩 */ }
  }, [])
  useEffect(() => { load() }, [load])

  const versions = data?.versions || []
  /** 默认展开：整个面板的既定规则是「分节默认全展开，折叠不卸载功能」 */
  return h(Sec, { n: '02', title: '更新历史' },
    h('div', { className: 'roost-g-card' },
      h('p', { className: 'roost-g-desc' },
        '每一版改了什么都在这里，往回翻得到。只列有说明的版本——很早的版本可能没写。'),
      versions.length
        ? h(GRow, { label: '版本', hint: '新的在前' },
          h(Dropdown, {
            className: 'roost-g-sel', value: sel,
            onChange: (e) => load(e.target.value),
          },
            versions.map((v) => h('option', { key: v, value: v },
              v === data?.version ? `v${v}（当前）` : `v${v}`))))
        : h('p', { className: 'roost-note' }, '还没有更新说明。'),
      h('pre', {
        style: {
          marginTop: 8, padding: '10px 12px', borderRadius: 8, whiteSpace: 'pre-wrap',
          wordBreak: 'break-word', fontSize: 12.5, lineHeight: 1.7,
          maxHeight: 420, overflow: 'auto', fontFamily: 'inherit',
          background: 'var(--dsw-alias-fill-secondary, rgba(128,128,128,.12))',
        },
      }, data?.notes || '这一版没写说明。')))
}

/**
 * 问题反馈弹窗（2026-11-27）。
 *
 * 四段：先自查（常见问题）→ 看日志 → 找我们 → 带走一段诊断信息。
 * **每条日志给的动作都不一样，不能合并**：
 *   - 面板日志在内存里（不落盘）→ 跳排障页，那边能筛级别、能自动刷新；
 *   - dsh-roost 出错记录 → 看尾部（面板起不来时这是唯一线索）；
 *   - DSH 本体 → 看最近的崩溃记录 / 打开目录；
 *   - 框架日志 → 只给路径 + 打开（另一个进程的大文件，面板硬读会卡）。
 */
function SupportModal({ toast, onClose, onGo }) {
  const [info, setInfo] = useState(null)
  const [err, setErr] = useState('')
  const [faq, setFaq] = useState(null)
  const [faqBusy, setFaqBusy] = useState(false)
  const [faqOpen, setFaqOpen] = useState(false)
  const [tail, setTail] = useState(null)
  const [tailBusy, setTailBusy] = useState('')
  const [opening, setOpening] = useState('')
  /** 导出诊断包的结果：成功后才显示文件名（失败的提示走 toast，不占版面） */
  const [bundle, setBundle] = useState(null)
  const [bundleBusy, setBundleBusy] = useState(false)
  /** 05 段：先选动作，再输入确认词。按钮点一下不会直接执行危险操作 */
  const [danger, setDanger] = useState('')
  const [dangerText, setDangerText] = useState('')
  const [dangerBusy, setDangerBusy] = useState(false)
  const [dangerResult, setDangerResult] = useState(null)

  useEffect(() => {
    let alive = true
    ;(async () => {
      const r = await get('/support/info')
      if (!alive) return
      if (r?.ok === false) setErr(r?.message || '读不到环境信息')
      else setInfo(r)
    })()
    return () => { alive = false }
  }, [])

  /** FAQ 懒加载：不展开不去读 README（弹窗第一屏要快） */
  const toggleFaq = async () => {
    if (faqOpen) { setFaqOpen(false); return }
    setFaqOpen(true)
    if (faq || faqBusy) return
    setFaqBusy(true)
    try {
      const r = await get('/support/faq')
      setFaq(r?.ok === false
        ? { ok: false, items: [], message: r?.message || '读不到常见问题' }
        : r)
    } finally { setFaqBusy(false) }
  }

  const showTail = async (which) => {
    if (tail?.which === which) { setTail(null); return }
    setTailBusy(which)
    try {
      /** 拼字符串不用模板：`test/routes.test.js` 靠 `'/路径` 前缀核对前端入口 */
      const r = await get('/support/log-tail?which=' + encodeURIComponent(which))
      if (r?.ok === false) toast(r?.message || '读不到日志')
      else setTail({ which, ...r })
    } finally { setTailBusy('') }
  }

  const openDir = async (which) => {
    setOpening(which)
    try {
      const r = await post('/support/open', { which })
      toast(r?.message || (r?.ok ? '已打开' : '打开失败'))
    } finally { setOpening('') }
  }

  const copy = async (text, okText) => {
    try { await navigator.clipboard.writeText(text); toast(okText) }
    catch { toast('复制失败，手动选一下吧') }
  }

  /**
   * 导出诊断包：后端写文件到数据目录，返回路径。
   *
   * 为什么不是前端拼文本再下载：面板跑在 webview 里，`<a download>` 的落点
   * 由宿主决定（常常直接进下载夹，用户找不着）；写成文件才好在群里说
   * 「在数据目录下，叫 support-xxx.txt」。
   */
  const exportBundle = async () => {
    setBundleBusy(true)
    try {
      const r = await post('/support/bundle', {})
      if (r?.ok) { setBundle(r); toast(r.message || '已导出') }
      else toast(r?.message || '导出失败')
    } finally { setBundleBusy(false) }
  }

  /** 恢复 / 清理都是不可逆观感很强的操作：两段确认，服务端再验一次确认词 */
  const dangerWord = (kind) => (kind === 'reset' ? 'RESET' : 'CLEAR')
  const beginDanger = (kind, side) => {
    setDanger({ kind, side })
    setDangerText('')
    setDangerResult(null)
  }
  const runDanger = async () => {
    if (!danger || dangerText !== dangerWord(danger.kind)) return
    setDangerBusy(true)
    try {
      /** 路由名用字符串字面量：`test/routes.test.js` 靠 `'/路径` 前缀核对前端入口 */
      const url = danger.kind === 'reset' ? '/support/reset-settings' : '/support/clear-data'
      const r = await post(url, { side: danger.side, confirm: dangerWord(danger.kind) })
      setDangerResult(r)
      toast(r?.message || (r?.ok ? '已执行' : '操作失败'))
      if (r?.ok) { setDanger(''); setDangerText('') }
    } catch (e) {
      toast('操作失败：' + (e?.message || e))
    } finally { setDangerBusy(false) }
  }

  const logs = info?.logs || {}
  /** 接口没回来（甚至挂了）也要有外链：见 `SUPPORT_LINKS` 上的说明 */
  const links = info?.links || SUPPORT_LINKS
  const act = logs.activate || {}
  const dsh = logs.dsh || {}
  const fw = logs.framework || {}
  const items = faq?.items || []

  /**
   * README 里的 `**粗体**` 与 `[文字](链接)` 要变成元素：原样塞进 `<pre>`
   * 用户看到的是 `**` 和 `](…)`，而那些链接正是最该点的。
   * 只放行 http(s)、锚点、相对路径——README 虽然是自带的，也不让
   * `javascript:` 从 markdown 链接里溜进来。
   */
  const inline = (s) => {
    const out = []
    const re = /\[([^\]]+)\]\(([^)]+)\)|\*\*([^*]+)\*\*/g
    let last = 0
    let m
    let k = 0
    while ((m = re.exec(s))) {
      if (m.index > last) out.push(s.slice(last, m.index))
      if (m[1]) {
        const href = m[2]
        if (/^(https?:|#|\.{0,2}\/)/i.test(href)) {
          out.push(h('a', { key: 'a' + (k++), href, target: '_blank', rel: 'noreferrer' }, m[1]))
        } else out.push(m[1])
      } else out.push(h('strong', { key: 'b' + (k++) }, m[3]))
      last = m.index + m[0].length
    }
    if (last < s.length) out.push(s.slice(last))
    return out
  }

  /**
   * 外链按钮：用 `.roost-link` 而不是裸 `<a>`。
   * 裸 a 会落到浏览器默认的紫色/蓝色，在深色主题里既突兀又不跟强调色走。
   */
  const link = (href, label) => (href
    ? h('a', {
        href, target: '_blank', rel: 'noreferrer',
        className: 'roost-link', style: { marginRight: 10 },
        onClick: (e) => e.stopPropagation(),
      }, `${label} ↗`)
    : null)

  const btn = (key, label, onClick, opts: any = {}) => h('button', {
    key, type: 'button',
    className: 'roost-btn' + (opts.primary ? ' roost-btn-primary' : ''),
    disabled: Boolean(opts.busy),
    onClick,
  }, label)

  /** `actions` 允许传单个按钮或数组：调用点一半只有一个动作，硬套数组反而容易漏方括号 */
  const row = (key, label, value, actions) => h('div', { className: 'roost-help-row', key },
    h('div', { className: 'l' },
      h('div', null, label),
      value ? h('div', { className: 'v' }, value) : null),
    ...[].concat(actions || []))

  return h(PageModal, { title: '遇到问题了？', onClose, width: 'min(760px,100%)' },
    h('div', { className: 'roost-note', style: { marginBottom: 4 } },
      '先自查，再找人。多数问题在第一步就有答案。'),
    err ? h('div', { style: { color: 'var(--bad)', fontSize: 11.5, marginTop: 6 } }, err) : null,

    /* 01 先看一眼 */
    h('div', { className: 'roost-help-sec' },
      h('div', { className: 'roost-help-h' }, h('span', { className: 'n' }, '01'), '先看一眼（不用问人）'),
      h('div', { className: 'roost-help-row' },
        h('div', { className: 'l' },
          h('div', null,
            '常见问题',
            items.length ? `（${items.length} 条）` : faqBusy ? '（读着…）' : ''),
          h('div', { className: 'v' },
            '装好了不回 / 全部 401 / 502 / 表情包不对 / 不绑定有没有影响 …')),
        btn('faq', faqOpen ? '收起' : '展开', toggleFaq, { busy: faqBusy && !faqOpen }),
      ),
      faqOpen
        ? h('div', null,
            faq === null
              ? h('div', { className: 'roost-note', style: { padding: '8px 0' } }, '读着…')
              : faq.ok === false
                ? h('div', { className: 'roost-note', style: { padding: '8px 0' } }, faq.message || '读不到常见问题')
                : items.map((it, i) => h('details', {
                    key: 'q' + i, className: 'roost-help-q', open: i === 0,
                  },
                    h('summary', null, it.q),
                    h('div', null, ...inline(it.a)),
                  )),
            h('div', { style: { marginTop: 8 } },
              link(links.github?.faq, '在 GitHub 看'),
              link(links.gitee?.faq, '在 Gitee 看'),
              h('span', { className: 'roost-faint', style: { fontSize: 11 } },
                '这一节直接读随包的 README，断网也能看')))
        : null,
    ),

    /* 02 看日志 */
    h('div', { className: 'roost-help-sec' },
      h('div', { className: 'roost-help-h' }, h('span', { className: 'n' }, '02'), '看日志'),
      row('panel', '面板日志',
        !info
          ? '读着…'
          : `内存里最近 ${info.panelCount ?? 0}/${logs.panel?.max ?? 400} 条，不落盘——重启就没了`,
        btn('go-logs', '去排障页', () => onGo('logs'))),

      /**
       * 最近 3 条 error 就地显示。
       *
       * 「去排障页」是给想深挖的人的；多数人只想知道「刚才是不是报错了」，
       * 让他为三个字跳一趟、再回来，等于把答案藏起来。
       */
      h(RecentErrors, { info }),

      row('act', 'dsh-roost 出错记录',
        /**
         * 还没拿到环境信息时显示「读着…」，**不能**直接显示「没有」：
         * 弹窗打开的头几十毫秒会先闪一句诊断结论，看起来像真的查过了。
         */
        !info
          ? '读着…'
          : act.exists
            ? `${act.path}（${Math.max(1, Math.round((act.size || 0) / 1024))} KB）`
            : '没有（面板从没激活失败过，这是正常的）',
        [
          act.exists ? btn('act-tail', tail?.which === 'activate' ? '收起' : '看尾部', () => showTail('activate'), { busy: tailBusy === 'activate' }) : null,
          btn('act-open', '打开目录', () => openDir('data'), { busy: opening === 'data' }),
        ]),

      row('dsh', 'DSH 本体日志',
        !info
          ? '读着…'
          : dsh.latest
            ? `${dsh.latest.name}（${dsh.dir}）`
            : dsh.dir
              ? `没有崩溃记录（${dsh.dir}）`
              : '没找到日志目录',
        [
          dsh.latest ? btn('dsh-tail', tail?.which === 'dsh' ? '收起' : '看最新', () => showTail('dsh'), { busy: tailBusy === 'dsh' }) : null,
          dsh.exists ? btn('dsh-open', '打开目录', () => openDir('dsh-logs'), { busy: opening === 'dsh-logs' }) : null,
        ]),

      row('fw', '框架日志',
        !info
          ? '读着…'
          : fw.installed
            ? `${fw.path}${fw.exists ? '' : '（还没生成）'}`
            : '还没装框架，这一项不需要看',
        /**
         * 两个入口各有各的用处：网页版能筛级别、能搜、能自动刷新（框架自己的
         * 面板），文件版是网页都打不开时的兜底（框架没启动时只剩这个）。
         */
        fw.installed
          ? [
              btn('fw-web', '看网页日志', () => openDir('framework-web'), { busy: opening === 'framework-web' }),
              btn('fw-open', '打开文件夹', () => openDir('framework-logs'), { busy: opening === 'framework-logs' }),
            ]
          : null),

      tail
        ? (tail.exists
            ? h('div', { key: 'tailbox' },
                h('div', { className: 'roost-note', style: { marginTop: 8 } },
                  `${tail.name || '日志'}${tail.truncated ? '（只显示末尾一段）' : ''}`),
                h('pre', { className: 'roost-help-pre' }, tail.text || '（空）'))
            : h('div', { key: 'tailbox', className: 'roost-note', style: { marginTop: 8 } },
                tail.message || '这里没有内容'))
        : null,
    ),

    /* 03 找我们 */
    h('div', { className: 'roost-help-sec' },
      h('div', { className: 'roost-help-h' }, h('span', { className: 'n' }, '03'), '找我们'),
      h('div', { className: 'roost-help-row' },
        h('div', { className: 'l' },
          h('div', null, '提 issue'),
          h('div', { className: 'v' },
            '贴上报错、版本和诊断信息，比只发一句「用不了」快得多；'
            + '打不开 GitHub 就往下进群，把诊断信息贴群里')),
        link(links.github?.issues, 'GitHub'),
      ),
      h('div', { className: 'roost-help-row' },
        h('div', { className: 'l' },
          h('div', null, `反馈群 ${info?.group || FEEDBACK_GROUP}`),
          /**
           * 这里放不下二维码（弹窗本来就长），只给群号又进不去群——
           * 所以指到「关于」页：二维码图在那儿，随包发布、白底能扫。
           */
          h('div', { className: 'v' }, '群二维码在下面的「关于」页；群里也建议先贴诊断信息')),
        btn('go-about', '去关于页扫码', () => onGo('about')),
        btn('copy-group', '复制群号', () => copy(info?.group || FEEDBACK_GROUP, '群号已复制')),
      ),
    ),

    /* 04 带走诊断信息 */
    h('div', { className: 'roost-help-sec' },
      h('div', { className: 'roost-help-h' }, h('span', { className: 'n' }, '04'), '贴给别人时，把这段一起带上'),
      info
        ? h('pre', { className: 'roost-help-pre', style: { marginTop: 8 } }, info.diagnostics || '')
        : h('div', { className: 'roost-note', style: { padding: '8px 0' } }, '读着…'),
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
        btn('copy-diag', '复制诊断信息', () => copy(info?.diagnostics || '', '诊断信息已复制'), { primary: true, busy: !info }),
        /**
         * 导出不依赖 `info`：它只调 `/support/bundle`，后端自己会聚合。
         * 用 `!info` 拦住的话，`/support/info` 一挂（正是插件半死、用户最需要
         * 诊断包的时候），这个按钮就永久灰着，连试都试不了。
         * 「复制诊断信息」仍然等 `info`——没有内容时复制出来是空的，更误导。
         */
        btn('export-bundle', bundleBusy ? '导出中…' : '导出诊断包', exportBundle, { busy: bundleBusy }),
        h('span', { className: 'roost-faint', style: { fontSize: 11 } },
          '里面含本机路径（有用户名），发到群里前看一眼')),
      h('div', { className: 'roost-note', style: { marginTop: 6, fontSize: 11.5 } },
        '「复制」适合说明情况时贴一段；「导出诊断包」会把环境信息和最近 400 条日志写成'
        + '一个 txt，直接拖进群里，不用一段段贴。'),
      bundle
        ? h('div', {
            key: 'bundle',
            className: 'roost-help-row',
            style: { paddingTop: 6 },
          },
            h('div', { className: 'l' },
              h('div', null, `已导出 ${bundle.name}`),
              h('div', { className: 'v' },
                `${Math.max(1, Math.round((bundle.size || 0) / 1024))} KB · ${bundle.dir || ''}`)),
            btn('open-bundle-dir', '打开目录', () => openDir('data'), { busy: opening === 'data' }),
          )
        : null,
    ),

    /* 05 恢复与清理：先选动作，再手输确认词；服务端独立验一遍 */
    h('div', { className: 'roost-help-sec' },
      h('div', { className: 'roost-help-h' }, h('span', { className: 'n' }, '05'), '恢复与清理'),
      h('div', { className: 'roost-help-row' },
        h('div', { className: 'l' },
          h('div', null, '恢复默认设置'),
          h('div', { className: 'v' }, '只重置设置；凭证与连接引导保留，数据一条不动')),
        btn('reset-fw', '框架', () => beginDanger('reset', 'framework')),
        btn('reset-dsh', 'dsh-roost', () => beginDanger('reset', 'dsh')),
        btn('reset-both', '两边', () => beginDanger('reset', 'both')),
      ),
      h('div', { className: 'roost-help-row' },
        h('div', { className: 'l' },
          h('div', null, '清除所有数据'),
          h('div', { className: 'v' }, '记忆 / 日志 / 图库 / 群印象 / 自驱与委派记录 / 后台任务记录 / 纯缓存与诊断（媒体缓存、激活诊断日志、端口租约等）等；先挪进 backups，不直接删；清框架前会先停框架')),
        btn('clear-fw', '框架', () => beginDanger('clear', 'framework')),
        btn('clear-dsh', 'dsh-roost', () => beginDanger('clear', 'dsh')),
        btn('clear-both', '两边', () => beginDanger('clear', 'both')),
      ),
      danger
        ? h('div', {
            key: 'danger',
            style: {
              marginTop: 8, padding: '10px 12px', borderRadius: 8,
              border: '1px solid var(--bad)',
              background: 'var(--dsw-alias-fill-secondary, rgba(128,128,128,.12))',
            },
          },
          h('div', { style: { color: 'var(--bad)', fontSize: 12 } },
            danger.kind === 'reset'
              ? '恢复默认：设置会被重建，数据不动；旧框架可能没这个接口，会如实报错。'
              : '清数据：条目会挪进备份目录，不直接删；跑完建议重启 DSH。'),
          h('div', { style: { fontSize: 11.5, marginTop: 4 } },
            `要继续就输入 ${dangerWord(danger.kind)}：`),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 6, alignItems: 'center', flexWrap: 'wrap' } },
            h('input', {
              className: 'roost-input', value: dangerText,
              onChange: (e) => setDangerText(e.target.value),
              placeholder: dangerWord(danger.kind),
            }),
            btn('danger-go', '确认执行', runDanger, {
              primary: true,
              busy: dangerBusy || dangerText !== dangerWord(danger.kind),
            }),
            btn('danger-cancel', '取消', () => { setDanger(''); setDangerText('') }),
          ))
        : null,
      dangerResult
        ? h('div', { key: 'danger-result', className: 'roost-note', style: { marginTop: 6 } },
            dangerResult.message || (dangerResult.ok ? '已执行' : '操作失败'),
            Array.isArray(dangerResult.backupDirs) && dangerResult.backupDirs.length
              ? h('div', null, '备份在：' + dangerResult.backupDirs.join('、'))
              : null)
        : null,
    ),
  )
}

/**
 * 弹窗 02 段里的「最近 error」。
 *
 * 单独成组件是为了能直接渲染测试：弹窗的数据要等 `useEffect` + 接口回来
 * 才填得上，而渲染替身不跑 effect——混在弹窗里就只能验「不崩」，
 * 验不到「真有 error 时确实列出三条、最新在前」。
 */
function RecentErrors({ info }) {
  /**
   * 接口还没回来时**什么都不渲染**：上面「面板日志」那行的值已经是「读着…」，
   * 这里再来一行同样的字，看起来像说了两遍。
   */
  if (!info) return null
  const errs = Array.isArray(info.recentErrors) ? info.recentErrors : []
  if (!errs.length) {
    return h('div', { className: 'roost-help-errs' },
      h('div', { className: 'roost-help-err' },
        h('span', { className: 'm', style: { color: 'var(--dsw-alias-label-tertiary,inherit)' } },
          `没有 error${info.warnCount ? `（${info.warnCount} 条 warn）` : ''}——多半不是面板这边报的错`)))
  }
  return h('div', { className: 'roost-help-errs' },
    h('div', { className: 'roost-help-err' },
      h('span', { className: 'm', style: { color: 'var(--dsw-alias-label-tertiary,inherit)' } },
        `最近 ${errs.length} 条 error（共 ${info.errorCount ?? errs.length} 条 error / ${info.warnCount ?? 0} 条 warn）`)),
    ...errs.map((e, i) => h('div', {
      key: 'e' + i, className: 'roost-help-err',
      /** 单行截断，全文放 title：一段 stack 原样铺开会把弹窗撑成两屏 */
      title: `${e.time || ''} ${e.area || ''} ${e.text || ''}`.trim(),
    },
      h('span', { className: 't' }, `${e.time || ''}${e.area ? ' ' + e.area : ''}`),
      h('span', { className: 'm' }, e.text || ''),
    )))
}

function FeedbackCard({ toast }) {
  const [copied, setCopied] = useState(false)
  /** 群号只有一份（见 `FEEDBACK_GROUP`）：以前这里和「关于」页各写了一遍 */
  const group = FEEDBACK_GROUP

  return h(Sec, { n: '03', title: '交流反馈群' },
    h('div', { className: 'roost-note', style: { marginTop: 2 } },
      '遇到问题、想加功能，或者只是想看看别人怎么用，都可以进群说。'),
    h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' } },
      h('span', { className: 'roost-code', style: { fontSize: 14, padding: '4px 8px' } }, group),
      h('button', {
        type: 'button', className: 'roost-btn',
        onClick: async () => {
          try {
            await navigator.clipboard.writeText(group)
            setCopied(true)
            toast('群号已复制')
            setTimeout(() => setCopied(false), 1500)
          } catch {
            toast('复制失败，手动记一下：' + group)
          }
        },
      }, copied ? '已复制' : '复制群号'),
    ),
  )
}

export { ChangelogBlock, FeedbackCard, RecentErrors, SupportModal, UpdatesBlock }
