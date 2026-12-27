import { h, useCallback, useEffect, useState } from './runtime.mjs'
import { get, post } from './requests.mjs'
import { Dropdown, Pill, Sec } from './controls.mjs'
import { PurposeEngineBanner, PurposeStatusCard } from './autotelic.mjs'
import { FeatureGroup } from './features.mjs'
import { Row, sinceText } from './summary-ui.mjs'
import { DELIV_STATE, ago } from './format.mjs'

/**
 * 主动发言出站策略（P3 对照补齐）：决定扩展模块能不能直接私聊主人。
 * 档位在后端真生效，不是只读展示。
 */
function OutboundPolicyCard({ toast }) {
  const [view, setView] = useState(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    const r = await get('/panel/outbound-policy').catch(() => null)
    setView(r?.view || null)
  }, [])
  useEffect(() => { load() }, [load])
  const save = async (patch) => {
    setBusy(true)
    try {
      const r = await post('/panel/outbound-policy', patch)
      if (r?.ok === false) toast(r.message || '没存上')
      else { setView(r.view || null); toast('出站策略存好了') }
    } finally { setBusy(false) }
  }
  const tone = view?.tone === 'ok' ? 'var(--ok)' : view?.tone === 'bad' ? 'var(--danger)' : 'var(--warn)'
  return h(Sec, { n: '11', title: '主动发言出站策略' },
    h('div', { className: 'roost-note', style: { marginBottom: 12, lineHeight: 1.7 } },
      '决定扩展模块能不能直接私聊你。'
      + '不纳管 = 照旧直接发；门闸 = 发前先问目的引擎，它说不合适就不发。'),
    h('div', { className: 'roost-note', style: { marginBottom: 12, padding: '9px 10px', borderLeft: `3px solid ${tone}` } },
      h('b', { style: { color: tone } }, view?.headline || '读取中…'),
      h('div', { className: 'roost-muted', style: { fontSize: 11, marginTop: 4, lineHeight: 1.6 } }, view?.summary || '')),
    h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10, fontSize: 12 } },
      h('span', null, '纳管档位：'),
      h(Dropdown, {
        className: 'roost-input', style: { minWidth: 190 }, disabled: busy,
        value: view?.tier || 'pass',
        onChange: (e) => save({ tier: e.target.value }),
      }, ...(view?.tiers || [{ value: 'pass', label: '不纳管' }]).map((t) =>
        h('option', { key: t.value, value: t.value }, t.label))),
      /**
       * 谁来判：选项由后端从**实际注册的源**动态给出（auto + 每个源），
       * 现在可能只有一个，以后注册新源会自动多一项——不写死在这里。
       */
      h('span', null, '谁来判：'),
      h(Dropdown, {
        className: 'roost-input', style: { minWidth: 150 }, disabled: busy,
        value: view?.activeMode || 'auto',
        onChange: (e) => save({ activePolicy: e.target.value }),
      }, ...(view?.activeOptions || [{ value: 'auto', label: '自动' }]).map((o) =>
        h('option', { key: o.value, value: o.value }, o.label)))),
    view?.tierHint
      ? h('div', { className: 'roost-muted', style: { fontSize: 11, marginBottom: 8 } }, view.tierHint)
      : null,
    view?.sources?.length
      ? h('div', { className: 'roost-muted', style: { fontSize: 11, marginBottom: 8 } },
        '策略源：' + view.sources.map((x) => `${x.title}（${x.stateLabel}${x.reason ? '·' + x.reason : ''}）`).join('、'))
      : h('div', { className: 'roost-muted', style: { fontSize: 11, marginBottom: 8 } },
        '还没有可用的引擎：先打开「目的引擎」，否则没人决定该不该说。'),
    /** 不用 Block：那是 PurposeStatusCard 内部的局部组件，这里作用域不可见 */
    view?.stats?.length
      ? h('div', { style: { marginTop: 6 } },
        h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 6 } }, '判定统计'),
        h('div', { className: 'roost-grid' },
          view.stats.map((x) => h('div', { key: x.label, className: 'roost-stat' },
            h('b', null, x.value), h('span', null, x.label)))))
      : null,
  )
}

function AwakeTab({ aw, mem, sp, chats, toast, reload, reloadSp, busy, quick, config, saveCfg,
  feat, reloadCaps, subHint }) {
  /**
   * 页内页签（2026-11-27）：这一页从「总闸」到「试一次」隔着 11 张卡，
   * 配一次和天天看的混在一起。按「什么时候会来看」分四段：
   *   总开关 —— 关了就全不生效，先看这里
   *   排期与机会 —— 她凭什么决定今天说不说
   *   小动作 —— 收尾 / 闹钟 / 朋友 / 群
   *   出站与试跑 —— 真发一条，再回来看结果
   * 编号 01–11 仍连续（跨页签），页签只做视觉分段。
   */
  const VIEWS = [
    ['gate', '总开关'],
    ['plan', '排期与机会'],
    ['little', '小动作'],
    ['out', '出站与试跑'],
  ]
  const [view, setView] = useState('gate')
  useEffect(() => {
    if (subHint && VIEWS.some(([id]) => id === subHint)) setView(subHint)
  }, [subHint])
  const cfg = aw?.cfg || {}
  const opps = aw?.lastOpportunities || []
  const groups = aw?.groups || []
  const [authChat, setAuthChat] = useState('')
  const [authScope, setAuthScope] = useState('group_push')
  const state = sp?.state || {}
  const spCfg = sp?.cfg || {}
  /**
   * 能不能手动走一次。
   *
   * `ready === false` 只会在**没配主人 openid** 时出现（宿主 `/speakup`
   * 的判定）。老宿主不返回这个字段，`undefined` 按「可以」处理，
   * 不会因为版本不齐就把按钮全锁了。
   */
  const spReady = sp?.ready !== false
  const spWhy = sp?.why || '不知道发给谁'

  /**
   * 采纳为自驱种子（阶段 6 第 12 项）：把「这一轮算出来的机会」变成她自己
   * 可以琢磨的方向，不复制粘贴。写进 autotelic.seeds（去重、上限 20 条），
   * 用现成 saveCfg 落盘，重启仍在。
   */
  /**
   * 嵌套配置即存（awake.* / speakUp.*）：只改一个键，其他键原样带回，
   * 避免整段替换把用户没动的值洗掉。这些键后端真读，补控件不是为了对齐
   * 对方，是为了让「本来就能管的东西」不用去 JSON 全文组手改。
   */
  const saveNested = async (section, key, value, label) => {
    const old = (config?.[section] || {})
    if (old[key] === value) return
    const r = await saveCfg({ [section]: { ...old, [key]: value } })
    /** saveCfg 内部已 setConfig —— 不要再 reload，否则受控数字输入会被异步回拉打断 */
    toast(r?.ok === false ? (r.message || '没存上') : (label || '存好了'))
  }

  const adoptAsSeed = async (text) => {
    const seed = String(text || '').trim().slice(0, 200)
    if (!seed) return
    const cur = Array.isArray(config?.autotelic?.seeds) ? config.autotelic.seeds : []
    if (cur.some((x) => String(x).trim() === seed)) return toast('这条已经是种子了')
    if (cur.length >= 20) return toast('种子已满 20 条，先删几条再加')
    const r = await saveCfg({ autotelic: { ...(config?.autotelic || {}), seeds: [...cur, seed] } })
    toast(r?.ok === false ? (r.message || '没存上') : '已采纳为自驱种子')
    if (r?.ok !== false) reload()
  }
  /** 扩展素材队列：装了扩展才会有人往里投，所以默认 null（还没读到）也算正常 */
  const [extQ, setExtQ] = useState(null)
  const reloadExtQ = async () => {
    try { setExtQ(await get('/ext-proactive/state')) } catch { /* 面板读不到不影响别的卡片 */ }
  }
  useEffect(() => { reloadExtQ() }, [])
  /**
   * 收件人从哪来的。
   *
   * 必须标出来——否则人会以为是自己填过 `speakUp.chatId`，
   * 换掉 Roost 的 owners 之后发现「怎么没跟着变」，找不到原因。
   */
  const OWNER_FROM = {
    config: '面板里填的',
    roost: '取自 Roost 的 owners',
    learned: '从主人私聊里认到的',
  }

  /**
   * 待确认的主动消息（桥 3）。
   *
   * 挂载时只读（`GET /delivery` 是读文件，不花钱）；点「回查一次」才
   * 真的回查一次（`POST`）。反过来做的话每次切到这个页签都会
   * 打一轮 HTTP，而结果本来就不急在这一分钟。
   */
  const [deliv, setDeliv] = useState(null)
  const loadDeliv = useCallback(async (hit = false) => {
    const r = hit ? await post('/delivery', {}) : await get('/delivery')
    setDeliv(r?.ok === false ? null : r)
    if (hit && r?.ok !== false) {
      toast(`查了 ${r.checked ?? 0} 条，结案 ${(r.settled || []).length} 条，还有 ${r.pending ?? 0} 条在等`)
    }
    return r
  }, [toast])
  useEffect(() => { loadDeliv(false) }, [loadDeliv])

  /**
   * 4.6 互动召回（官方 is_wakeup）：和「私聊排期」两本账。
   * 状态只读拉一次，点「立刻走一次」才真的发消息。
   */
  const [wk, setWk] = useState(null)
  const loadWake = useCallback(async () => {
    const r = await get('/wakeup/status')
    setWk(r?.ok === false ? null : r)
    return r
  }, [])
  useEffect(() => { loadWake() }, [loadWake])
  const wakeCfg = { ...(config?.wakeup || {}) }
  const wakeOn = wakeCfg.enabled === true
  const runWakeNow = async () => {
    const r = await post('/wakeup/run-now', {})
    toast(r?.ok ? (r.message || '已发出') : (r?.message || '这次没发'))
    await loadWake()
  }

  return h('div', null,
    /**
     * 目的引擎总开关（2026-11-25）：从底部 PurposeStatusCard 提到页面最顶，
     * 默认开——未显式写 false 就是开，和后端 purposeEnabled() 同一口径。
     */
    h(PurposeEngineBanner, { config, saveCfg, toast, reload }),
    h('div', { className: 'roost-subtabs' },
      VIEWS.map(([id, label]) => h('button', {
        key: id, type: 'button', className: 'roost-subtab',
        'data-on': view === id ? '1' : '0',
        onClick: () => setView(id),
      }, label))),
    /**
     * 2026-11-26：`speakUp` / `awake` 从权限页搬来。
     *
     * 它们是「主动」的总闸与判断层——关掉 `speakUp`，下面所有卡都不生效。
     * 所以放页面最顶、且**不参与 01–11 编号**：它不是一个流程步骤，是前置开关。
     */
    h('div', { className: 'roost-pane', style: { display: view === 'gate' ? '' : 'none' } },
    h(Sec, {
      title: '主动找你的总开关',
      right: h('span', { className: 'roost-note', style: { margin: 0 } }, '关掉它，下面的排期与机会都不生效'),
    },
      h(FeatureGroup, {
        feat, quick, toast, reload: reloadCaps, busy, ids: ['speakUp', 'awake'],
      }),
    ),
    h(Sec, {
      title: '互动召回',
      right: h('button', { type: 'button', className: 'roost-btn', onClick: loadWake }, '刷新'),
    },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '官方口径：用户主动说过话之后的 30 天内，当天 / 1–3 天 / 3–7 天 / 7–30 天四个窗口各 1 条，合计 4 条。',
        '超过 30 天没有额度；用户再说一句会开启新一轮。和下面的「私聊排期」是两本账，互不占额度。'),
      h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5 } },
        h('input', {
          type: 'checkbox', checked: wakeOn,
          onChange: async (e) => {
            const r = await saveCfg({ wakeup: { ...wakeCfg, enabled: Boolean(e.target.checked) } })
            toast(r?.ok === false ? (r.message || '没存上') : (wakeOn ? '已关掉互动召回' : '已开启互动召回'))
          },
        }), '开启互动召回（默认关）'),
      h('div', { style: { margin: '8px 0', display: 'flex', gap: 8, flexWrap: 'wrap' } },
        (wk?.windows || []).map((w) => h('span', {
          key: w.id,
          className: 'roost-muted',
          style: {
            fontSize: 11.5, padding: '2px 8px', borderRadius: 6,
            border: '1px solid var(--line)',
            opacity: w.used ? 0.55 : 1,
          },
          title: w.used ? '这一档已经发过' : '这一档还可以发 1 条',
        }, `${w.label} · ${w.used ? '已用' : '可用'}`)),
      ),
      h('div', { className: 'roost-muted', style: { fontSize: 11.5, marginBottom: 8 } },
        wk
          ? `${wk.enabled ? '开着' : '关着'} · ${wk.why || ''}${wk.owner ? ' · 收件人已识别' : ' · 还没认出主人 openid'}`
          : '读取互动召回状态…'),
      h('button', { type: 'button', className: 'roost-btn', disabled: Boolean(busy), onClick: runWakeNow }, '立刻走一次（仍守官方额度）'),
    ),
    ),
    h('div', { className: 'roost-pane', style: { display: view === 'plan' ? '' : 'none' } },
    h(Sec, { n: '01', title: '这一轮算出来的机会', right: h('button', { type: 'button', className: 'roost-btn', onClick: reload }, '重算') },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '不是"到点就发"，是"到点问她要不要说"。她自己可以选不说——那不算失败，也不占当天的额度。'),
      opps.length
        ? h('div', { className: 'roost-list' },
            opps.map((o, i) =>
              h('div', { key: i, className: 'roost-item' },
                h('span', { className: 't' },
                  h(Pill, { tone: o.kind === 'agreement' ? 'ok' : null },
                    o.kind === 'agreement' ? '约定' : o.kind === 'miss' ? '想你' : '随性'),
                  ' ',
                  o.reason,
                ),
                h('span', { className: 'd' },
                  o.score.toFixed(2),
                  h('button', {
                    type: 'button', className: 'roost-btn', style: { marginLeft: 6 },
                    title: '把她可能想开口的事变成她自己琢磨的种子',
                    onClick: () => adoptAsSeed(o.reason),
                  }, '当种子'),
                ),
              ),
            ),
          )
        : h('div', { className: 'roost-empty' },
            cfg.enabled === false
              ? '主动说话关着（在上面「主动找你的总开关」里打开「先想想要不要开口」）'
              : '现在没有值得开口的理由 —— 这是正常的，不是坏了。'),
      h('div', { className: 'roost-note' },
        `清醒时段 ${cfg.awakeFrom ?? 8}–${cfg.awakeTo ?? 23} 点 · 沉默超过 ${cfg.missAfterHours ?? 6} 小时算「想你」 · 随性每天最多 ${cfg.casualPerDay ?? 1} 次`),
      h('label', {
        style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, marginTop: 6 },
        title: '机会分低于这个值，连模型都不问；默认 0.35',
      },
        '机会分门槛',
        h('input', {
          className: 'roost-input', type: 'number', min: 0, max: 1, step: 0.05, style: { width: 64 },
          value: config?.awake?.minScore ?? 0.35,
          disabled: !saveCfg || Boolean(busy),
          onChange: (e) => {
            const n = Number(e.target.value)
            if (!Number.isFinite(n)) return toast('机会分门槛填 0–1')
            saveCfg({
              awake: {
                ...(config?.awake || {}),
                minScore: Math.min(1, Math.max(0, Math.round(n * 100) / 100)),
              },
            })
          },
        })),

      /**
       * 「上次的决定」原来是独立一节，但只有两行读数，
       * 而且它讲的还是上一轮的机会——和上面那节是同一件事，
       * 拆开反而把「机会 → 排期」的因果链切断了。
       * 现在并到这一节底部，当成「上一轮的结果」。
       */
      h('div', { className: 'roost-note', style: { marginTop: 6 } },
        aw?.lastKind
          ? '上一轮：' + (aw.lastKind === 'agreement' ? '约定' : aw.lastKind === 'miss' ? '想你' : '随性')
            + (aw.lastWhy ? '（' + aw.lastWhy + '）' : '')
          : '上一轮：还没醒过。'),
    ),

    /* 私聊排期：speakup.js 管"什么时候轮到她"，awake 只管"要不要说" */
    h(Sec, { n: '02', title: '私聊排期', right: h('button', { type: 'button', className: 'roost-btn', onClick: reloadSp }, '刷新') },
      h(Row, { k: '发给' },
        sp?.owner
          ? `${String(sp.owner).slice(0, 8)}…（${OWNER_FROM[sp.ownerFrom] || '未知来源'}）`
          : '还不知道发给谁'),
      h(Row, { k: '下次' }, state.nextAt ? ago(state.nextAt).replace('前', '后') : '还没排'),
      h(Row, { k: '今天' }, `${state.day && state.day === new Date().toDateString() ? state.todayCount : 0} / ${spCfg.maxPerDay ?? 3} 次`),
      h(Row, { k: '上次' },
        state.lastBotAt
          ? `${ago(state.lastBotAt)}${state.lastText ? '：' + state.lastText : ''}`
          : '还没主动说过'),
      /**
       * 「连着几条没被回」——这是「她怎么不追了」的直接答案。
       *
       * 不显示的话，主人不回她、她停下来，看起来就跟坏了一样。
       */
      h(Row, { k: '追问' },
        h('span', null,
          Number(state.unanswered || 0) > 0
            ? `连着 ${state.unanswered} 条没被回（上限 ${spCfg.followUps ?? 1} 次追问）`
            : '没有欠着的'),
        /**
         * 追问上限可配：过去面板读 `followUps ?? 1`，但 DEFAULTS 没这个键，
         * pruneTo 存盘就裁掉——显示的 1 是假的，主人改不了。阶段 1 修了形状，
         * 这里补上真正的输入口，改完刷新 speakup 状态。
         */
        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, marginLeft: 10, fontSize: 11.5 } },
          '上限',
          h('input', {
            className: 'roost-input', type: 'number', min: 0, max: 5,
            style: { width: 52 }, value: spCfg.followUps ?? 1,
            title: '连着没被回时，最多再追几次（0 = 不追）',
            onChange: async (e) => {
              /** 空串是「正在重输」，Number('')=0 会被误存成「不追」——必须先挡 */
              if (String(e.target.value ?? '').trim() === '') return;
              const v = Number(e.target.value);
              if (!Number.isFinite(v) || v < 0 || v > 5) return toast('追问上限填 0–5 之间的整数');
              const r = await saveCfg({ speakUp: { followUps: Math.round(v) } });
              if (r?.ok === false) return toast(r.message || '没存上');
              await reloadSp();
            },
          }), '次')),
      h('div', { style: { display: 'flex', gap: 8, marginTop: 10 } },
        h('button', {
          type: 'button', className: 'roost-btn',
          disabled: busy || !spReady,
          title: spReady ? '' : spWhy,
          onClick: async () => {
            if (!spReady) return toast(spWhy)
            const r = await post('/speakup/fire', {})
            toast(r.ok ? '说了：' + (r.text || '') : (r.why || r.message || '这次没说'))
            reloadSp()
            reload()
          },
        }, '立刻走一次私聊流程'),
      ),
      h('div', { className: 'roost-note' },
        spReady
          ? (sp?.ownerFrom === 'config'
            ? '间隔随机、免打扰、每日上限都在这里管；「要不要说」交给上面的机会判断。'
            : '收件人是从 Roost 那边自动取的，不用在这填。想换人就去 Roost 面板改主人，或者在这里填会话号覆盖它。')
          : `暂时不能手动触发：${spWhy}。在 Roost 面板上把主人配好，这个按钮就会亮。`),
    ),

    /**
     * 扩展主动消息（0.4）：扩展只投素材，措辞由模型写、门闸与审批在宿主。
     * 放这一页是因为它和「私聊排期」共用同一本主动开口账，拆到别处会让人
     * 以为两条线互不干扰，结果一天里被找了两次都不知道去哪调。
     */
    h(Sec, { n: '03', title: '扩展主动消息', right: h('button', { type: 'button', className: 'roost-btn', onClick: reloadExtQ }, '刷新') },
      h(Row, { k: '通道' }, extQ ? (extQ.enabled ? '开着' : '关着') : '读取中…'),
      h(Row, { k: '今天' }, extQ ? `${extQ.sentToday} / ${extQ.maxPerDay} 条` : '—'),
      h(Row, { k: '排队 / 待批' }, extQ ? `${extQ.queued} / ${extQ.awaiting}` : '—'),
      (extQ?.items || []).filter((x) => x.state === 'awaiting').slice(0, 5).map((x, i) =>
        h('div', { key: x.id, style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 } },
          h('span', { className: 'roost-muted', style: { fontSize: 11.5, flex: 1 } }, `${i + 1}. ${x.cause} · ${x.text}`),
          h('button', {
            type: 'button', className: 'roost-btn',
            onClick: async () => {
              /** 回显后端真实结果（阶段 6 第 12 项）：不拿固定文案假装批准成功 */
              const r = await get('/ext-proactive/decide?index=' + (i + 1) + '&action=approve')
              if (r?.ok === false) return toast(r.message || '批准没成')
              const why = String(r?.why || r?.message || '')
              toast(why ? `已批准，走门闸：${why.slice(0, 60)}` : '已批准，正在走门闸')
              reloadExtQ()
            },
          }, '发'),
          h('button', {
            type: 'button', className: 'roost-btn',
            onClick: async () => {
              const r = await get('/ext-proactive/decide?index=' + (i + 1) + '&action=reject')
              if (r?.ok === false) return toast(r.message || '放弃没成')
              toast(r?.why ? `已放弃：${String(r.why).slice(0, 60)}` : '已放弃这条')
              reloadExtQ()
            },
          }, '不发'),
        ),
      ),
      h('div', { style: { display: 'flex', gap: 8, marginTop: 10 } },
        h('button', {
          type: 'button', className: 'roost-btn',
          onClick: async () => {
            const r = await get('/ext-proactive/drain')
            toast(r?.sent ? '发出去了：' + (r.text || '') : (r?.why || '这次没发'))
            reloadExtQ()
          },
        }, '立刻跑一次队列'),
      ),
      h('div', { className: 'roost-note' },
        '扩展只交「有什么值得说」，由她自己决定说不说、怎么说。免打扰时段和她要求安静时会自动排队等下一次；发群还要 group_push 授权。'),
    ),

    /**
     * 对话收尾（2026-11-12 从「记忆」页搬来）。
     *
     * 它决定的是「这段聊完了没有、什么时候可以再开口」，属于**开口时机**，
     * 不是「记住了什么」。放回主动搭话这一页之后，记忆页只剩纯数据。
     */
    ),
    h('div', { className: 'roost-pane', style: { display: view === 'little' ? '' : 'none' } },
    h(Sec, {
      n: '04',
      title: '对话收尾',
      right: mem?.closing?.stat
        ? h(Pill, null, `${mem.closing.stat.total} 个会话`)
        : null,
    },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '她判断这段聊完了，就记一句「收在哪 / 下次怎么接」——不发言，也不动记忆。'
        + '下一轮接得上；刚说完晚安 90 分钟内不会再随性搭话。只做私聊。'),
      !mem?.closing?.chats?.length
        ? h('div', { className: 'roost-note' }, '还没有收尾记录。')
        : mem.closing.chats.map((c) =>
            h(Row, { key: c.chatId, k: String(c.chatId || '').slice(0, 8) },
              h('div', { style: { display: 'flex', gap: 10, alignItems: 'flex-start' } },
                h('div', { style: { flex: 1, minWidth: 0 } },
                  h('div', null, c.point),
                  c.resume
                    ? h('div', { className: 'roost-note' }, '下次：' + c.resume)
                    : null,
                  h('div', { className: 'roost-note' },
                    sinceText(c.at) + (c.why ? ' · ' + c.why : '')),
                ),
                h('button', {
                  className: 'roost-btn',
                  onClick: async () => {
                    const r = await post('/closing/clear', { chatId: c.chatId })
                    toast(r.ok === false ? (r.message || '没清成') : '清掉了')
                    reload()
                  },
                }, '忘掉'),
              ),
            ),
          ),
    ),

    /**
     * 她的小闹钟与追问（speakUp.*）：这些键后端真读、但以前只在自驱页有入口，
     * 现在按主人要求回到主动搭话页——它们本来就是「她主动找你」的一部分。
     * 只列真读的键，idleMinutes/maxPerDay/awakeFrom/allow 在我方是死键，不补假控件。
     */
    h(Sec, { n: '05', title: '她的小闹钟与追问',
      right: h('span', { className: 'roost-muted', style: { fontSize: 11 } }, '默认开 · 即点即存') },
      h('div', { className: 'roost-note', style: { marginBottom: 10 } },
        '她可以在私聊里自己设提醒（「记得 X 点提醒我…」或「一分钟后…」），到点系统叫醒她，'
        + '她决定说就发到设闹钟的那个私聊（回 <<skip>> 就不发）。'
        + '支持一次性，也支持每天 / 每周几 / 工作日 / 每隔 N 分钟重复，可设截止。'
        + '她问了你一句、15–40 分钟没回，偶尔轻追一句，每句最多追一次。'),
      h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 10 } },
        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
          h('input', {
            type: 'checkbox', checked: config?.speakUp?.reminderEnabled === true,
            onChange: async (e) => {
              const r = await saveCfg({ speakUp: { ...(config?.speakUp || {}), reminderEnabled: Boolean(e.target.checked) } });
              toast(r?.ok === false ? (r.message || '没存上') : (e.target.checked ? '小闹钟开了' : '小闹钟关了'));
              reload()
            },
          }), '允许她自己设小闹钟'),
        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
          h('input', {
            type: 'checkbox', checked: config?.speakUp?.nudge !== false,
            onChange: async (e) => {
              const r = await saveCfg({ speakUp: { ...(config?.speakUp || {}), nudge: Boolean(e.target.checked) } });
              toast(r?.ok === false ? (r.message || '没存上') : (e.target.checked ? '追问开了' : '追问关了'));
              reload()
            },
          }), '问了你没回会轻追一句'),
        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
          h('input', {
            type: 'checkbox', checked: config?.speakUp?.reminderRetry !== false,
            onChange: async (e) => {
              const r = await saveCfg({ speakUp: { ...(config?.speakUp || {}), reminderRetry: Boolean(e.target.checked) } });
              toast(r?.ok === false ? (r.message || '没存上') : (e.target.checked ? '失败会重试' : '失败即丢弃'));
              reload()
            },
          }), '触发失败时保留，5 分钟后重试')),
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 12 } },
        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
          '最多保留',
          h('input', {
            className: 'roost-input', type: 'number', min: 1, max: 10, style: { width: 56 },
            value: config?.speakUp?.reminderLimit ?? 5,
            onChange: async (e) => {
              const n = Number(e.target.value)
              if (!Number.isFinite(n) || n < 1 || n > 10) return toast('填 1–10 之间的数')
              const r = await saveCfg({ speakUp: { ...(config?.speakUp || {}), reminderLimit: n } });
              if (r?.ok === false) return toast(r.message || '没存上')
              toast(`最多保留 ${n} 条`)
            },
          }), '条（1–10）'),
        h('span', { className: 'roost-muted', style: { fontSize: 11 } }, '未过期的提醒上限，防止攒一堆')),
      h('label', { style: { display: 'block', marginTop: 10, fontSize: 12 } },
        '给她的额外要求（真读，改过才用）：',
        h('textarea', {
          className: 'roost-input', rows: 2, style: { width: '100%', marginTop: 4, resize: 'vertical', fontSize: 12 },
          value: config?.speakUp?.prompt ?? '',
          placeholder: '比如：主动找我时先想想最近聊过什么，别总是问候',
          onBlur: async (e) => {
            const next = e.target.value
            if (next === (config?.speakUp?.prompt ?? '')) return
            const r = await saveCfg({ speakUp: { ...(config?.speakUp || {}), prompt: next } });
            toast(r?.ok === false ? (r.message || '没存上') : '额外要求存好了')
          },
        })),
      /**
       * 主动节奏：下面这些键**后端真读**，只是以前只有只读文本、没控件。
       * 清醒时段/沉默时长/随性上限读 awake.*，一天上限与间隔读 speakUp.*
       * （speakup.js:91/149/150）。idleMinutes 在我方确实是死键，不补。
       */
      h('div', { style: { marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--line-soft)' } },
        h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 6 } }, '什么时候来找你（真生效的键）'),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 12, marginBottom: 8 } },
          h('span', { className: 'roost-muted' }, '清醒时段'),
          h('input', {
            className: 'roost-input', type: 'number', min: 0, max: 23, style: { width: 52 },
            value: config?.awake?.awakeFrom ?? 8,
            onChange: (e) => {
              const n = Number(e.target.value)
              if (Number.isFinite(n) && n >= 0 && n <= 23) saveNested('awake', 'awakeFrom', n, '醒着起点存好了')
            },
          }), '点到',
          h('input', {
            className: 'roost-input', type: 'number', min: 0, max: 24, style: { width: 52 },
            value: config?.awake?.awakeTo ?? 23,
            onChange: (e) => {
              const n = Number(e.target.value)
              if (Number.isFinite(n) && n >= 0 && n <= 24) saveNested('awake', 'awakeTo', n, '醒着终点存好了')
            },
          }), '点（起止相同 = 全天不打扰）'),
        h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 12 } },
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
            '沉默',
            h('input', {
              className: 'roost-input', type: 'number', min: 1, max: 168, style: { width: 52 },
              value: config?.awake?.missAfterHours ?? 6,
              onChange: (e) => {
                const n = Number(e.target.value)
                if (Number.isFinite(n) && n >= 1 && n <= 168) saveNested('awake', 'missAfterHours', n, '沉默门槛存好了')
              },
            }), '小时算「想你」'),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
            '随性每天',
            h('input', {
              className: 'roost-input', type: 'number', min: 0, max: 10, style: { width: 52 },
              value: config?.awake?.casualPerDay ?? 1,
              onChange: (e) => {
                const n = Number(e.target.value)
                if (Number.isFinite(n) && n >= 0 && n <= 10) saveNested('awake', 'casualPerDay', n, '随性上限存好了')
              },
            }), '次'),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
            '找你每天',
            h('input', {
              className: 'roost-input', type: 'number', min: 0, max: 20, style: { width: 52 },
              value: config?.speakUp?.maxPerDay ?? 3,
              onChange: (e) => {
                const n = Number(e.target.value)
                if (Number.isFinite(n) && n >= 0 && n <= 20) saveNested('speakUp', 'maxPerDay', n, '每天上限存好了')
              },
            }), '次'),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
            '间隔',
            h('input', {
              className: 'roost-input', type: 'number', min: 1, max: 720, style: { width: 52 },
              value: config?.speakUp?.minIntervalMinutes ?? 180,
              onChange: (e) => {
                const n = Number(e.target.value)
                if (Number.isFinite(n) && n >= 1 && n <= 720) saveNested('speakUp', 'minIntervalMinutes', n, '最短间隔存好了')
              },
            }), '–',
            h('input', {
              className: 'roost-input', type: 'number', min: 1, max: 1440, style: { width: 56 },
              value: config?.speakUp?.maxIntervalMinutes ?? 480,
              onChange: (e) => {
                const n = Number(e.target.value)
                if (Number.isFinite(n) && n >= 1 && n <= 1440) saveNested('speakUp', 'maxIntervalMinutes', n, '最长间隔存好了')
              },
            }), '分钟')),
      ),
    ),

    /**
     * 朋友白名单（P3）：从「小闹钟与追问」里独立出来——它和闹钟/追问没关系，
     * 是「除主人外还能主动找谁」。编号 05b 避免与现有 06/07/08 撞号。
     */
    h(Sec, { n: '06', title: '也可以主动搭话的朋友' },
      h('div', { className: 'roost-note', style: { marginBottom: 10, lineHeight: 1.6 } },
        '一行一个 QQ openid（不是群号、不是昵称）。' +
        '每人独立的素材/目标/排程/每日额度，不占主人的额度；空 = 只找主人。' +
        '要生效还得先打开「目的引擎」——朋友线跑在它的心跳里。'),
      h('label', { style: { display: 'block', fontSize: 12 } },
        '朋友名单（最多 10 人，失焦自动保存）：',
        h('textarea', {
          className: 'roost-input', rows: 3, style: { width: '100%', marginTop: 4, resize: 'vertical', fontSize: 12 },
          value: (Array.isArray(config?.speakUp?.allow) ? config.speakUp.allow : []).join('\n'),
          placeholder: '比如：\n3F2A8C1D5E7B9F0A',
          onBlur: async (e) => {
            const list = String(e.target.value || '').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 10)
            const cur = (Array.isArray(config?.speakUp?.allow) ? config.speakUp.allow : []).join('\n')
            if (list.join('\n') === cur) return
            const r = await saveCfg({ speakUp: { ...(config?.speakUp || {}), allow: list } })
            toast(r?.ok === false ? (r.message || '没存上') : (list.length ? `朋友名单存好了（${list.length} 人）` : '已清空，只找主人'))
          },
        }))),

    h(Sec, { n: '07', title: '群聊主动（默认全关）' },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '群里主动说话极易被踢。四道门全过才会说：白名单显式开 → 有 group_push 授权 → 不在静默时段 → 当天没到上限且真冷场。'),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8, fontSize: 12 } },
        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
          '每群每天最多',
          h('input', {
            className: 'roost-input', type: 'number', min: 0, max: 20, style: { width: 54 },
            value: config?.awake?.maxPerGroupPerDay ?? 3,
            disabled: !saveCfg || Boolean(busy),
            onChange: (e) => {
              const n = Number(e.target.value)
              if (!Number.isFinite(n)) return toast('每群每天最多填 0–20')
              saveCfg({
                awake: {
                  ...(config?.awake || {}),
                  maxPerGroupPerDay: Math.min(20, Math.max(0, Math.round(n))),
                },
              })
            },
          }), '次'),
        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
          '群冷场多少分钟才考虑',
          h('input', {
            className: 'roost-input', type: 'number', min: 1, max: 1440, style: { width: 64 },
            value: config?.awake?.groupQuietMinutes ?? 45,
            disabled: !saveCfg || Boolean(busy),
            onChange: (e) => {
              const n = Number(e.target.value)
              if (!Number.isFinite(n)) return toast('群冷清分钟数填 1–1440')
              saveCfg({
                awake: {
                  ...(config?.awake || {}),
                  groupQuietMinutes: Math.min(1440, Math.max(1, Math.round(n))),
                },
              })
            },
          }), '分钟')),
      groups.length
        ? h('div', { className: 'roost-list' },
            groups.map((g) =>
              h('div', { key: g.chatId, className: 'roost-item' },
                h('span', { className: 't' }, g.name),
                h('span', { className: 'd' }, g.ok ? h(Pill, { tone: 'ok' }, '可以说') : h(Pill, null, g.why)),
              ),
            ),
          )
        : h('div', { className: 'roost-empty' },
            '白名单是空的 —— 一个群都不会主动说话。要开得在设置里写 ',
            h('span', { className: 'roost-code' }, 'awake.groups'),
            '。'),

      h('div', { style: { marginTop: 12 } },
        h('div', { className: 'roost-muted', style: { fontSize: 12, marginBottom: 4 } },
          '授权：只有群主动需要（官方硬前置，没这条记录群主动发不出去）。私聊主动不需要授权——发给主人本来就是她能做的事。'),
        mem?.authz
          ? h('div', { className: 'roost-item' },
              h('span', { className: 't' }, `当前会话已授权：${mem.authz.scope}`),
              h('span', { className: 'd' }, ago(mem.authz.at)),
            )
          : h('div', { className: 'roost-empty' }, '当前会话还没有授权记录'),
        h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
          h('input', {
            className: 'roost-input', placeholder: '群 chatId（可从「会话」页复制）',
            value: authChat, onChange: (e) => setAuthChat(e.target.value), style: { flex: 1, minWidth: 200 },
          }),
          h(Dropdown, {
            className: 'roost-input', value: authScope, onChange: (e) => setAuthScope(e.target.value),
            style: { width: 130, flex: '0 0 130px' },
          },
            h('option', { value: 'group_push' }, '群主动'),
          ),
          h('button', {
            type: 'button', className: 'roost-primary',
            onClick: async () => {
              const id = authChat.trim() || mem?.chatId || ''
              if (!id) return toast('先填一个 chatId')
              const r = await post('/authz', { chatId: id, scope: authScope, type: 'manual' })
              toast(r.ok === false ? (r.message || '没记上') : '授权记下了')
              setAuthChat('')
              reload()
            },
          }, '记一条授权'),
        ),
        (chats || []).length
          ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 } },
              chats.slice(0, 8).map((c) =>
                h('button', {
                  key: c.chatId, type: 'button', className: 'roost-btn',
                  onClick: () => setAuthChat(c.chatId),
                }, (c.title || c.chatId.slice(0, 8))),
              ),
            )
          : null,
      ),
    ),

    ),
    h('div', { className: 'roost-pane', style: { display: view === 'out' ? '' : 'none' } },
    h(Sec, { n: '08', title: '现在试一次' },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '私聊直接问一次要不要说；群里跑一遍四道门。真发出去会出现在 QQ 上。'),
      h('div', { style: { display: 'flex', gap: 8 } },
        h('button', {
          type: 'button', className: 'roost-primary', disabled: busy,
          onClick: async () => {
            const r = await post('/awake', {})
            toast(r.spoke
              ? (r.pending ? '说了，但在等审核：' : '她说了：') + (r.text || '')
              : (r.why || '这次没说'))
            reload()
          },
        }, busy ? '问着…' : '问一次私聊'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: busy,
          onClick: async () => {
            const r = await post('/awake', { target: 'group' })
            const said = (r.results || []).filter((x) => x.ok)
            const wait = said.filter((x) => x.pending).length
            toast(said.length
              ? `在 ${said.length} 个群说了${wait ? `，其中 ${wait} 条在等审核` : ''}`
              : '群里一个都没说')
            reload()
          },
        }, '跑一遍群白名单'),
      ),
    ),
    h(Sec, { n: '09', title: '待确认的主动消息', right: h('button', { type: 'button', className: 'roost-btn', onClick: () => loadDeliv(true) }, '回查一次') },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '主动消息要过内容审核。进审核时接口只回「待审核」——既不是送到也不是没送到，'
        + '而审核结果推给的是 Roost 那边（持有 QQ 连接那个进程），这边收不到。'
        + '所以过十分钟自己回来问一次。'
        + '「不确定」和「失败」要分清楚：失败的可以再发一次，不确定的重发会让你收到两条。'),
      deliv === null
        ? h('div', { className: 'roost-empty' },
            '读不到这一节。两种可能：DSH 还没重启（新路由没加载），'
            + '或者 Roost 没在跑（面板读的是它那边写的数据）。')
        : (() => {
            const items = deliv.items || []
            if (!items.length) return h('div', { className: 'roost-empty' }, '没有要跟踪的消息。一切正常。')
            return h('div', { className: 'roost-list' },
              items.slice(0, 12).map((x) =>
                h('div', { key: x.requestId, className: 'roost-item' },
                  h('span', { className: 't' },
                    h(Pill, {
                      tone: x.state === 'sent' ? 'ok' : x.state === 'failed' || x.state === 'unknown' ? 'bad' : null,
                    }, DELIV_STATE[x.state] || x.state),
                    ' ',
                    (x.scene === 'group' ? '群 ' : '私聊 ') + (x.text || '（无正文）'),
                  ),
                  h('span', { className: 'd' }, ago(x.at)),
                ),
              ),
            )
          })(),
      h('div', { className: 'roost-note', style: { marginTop: 6 } },
        deliv
          ? `共 ${deliv.total ?? 0} 条，其中 ${deliv.pending ?? 0} 条还没定论。`
            + '「不确定」不会自动重发——重发可能让对方收到两条，得你自己去 QQ 里看一眼。'
          : ''),
    ),
    /** 08：她在琢磨什么（主动搭话的想法面，只读展示层） */
    h(PurposeStatusCard, { toast, config, saveCfg }),
    /** 09：主动发言出站策略（P3 完整移植，平级独立块） */
    h(OutboundPolicyCard, { toast }),
    /** 自驱引擎已拆到独立 tab（人设组），不再塞在这一页末尾 */
    ),
  )
}

export { AwakeTab }
