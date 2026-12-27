import { h, useCallback, useEffect, useState } from './runtime.mjs'
import { get, post } from './requests.mjs'
import { Dropdown, Sec } from './controls.mjs'
import { GRow, OV_FIELDS, OvField, decidePolicySummary, ovHintOf } from './group-chat.mjs'
import { Switch } from './dialogs.mjs'

/**
 * 频道总览（4 张卡）。
 *
 * 按「开频道之前必须看清」的顺序排：能不能开 → 订阅对不对 → 额度够不够
 * → 现在有哪些频道会话。原来那张「会话归属」只有说明没有数据，2026-11-15
 * 换成了真的频道会话清单（数据来自会话映射，不额外打接口）。
 */
function ChannelHomeTab({ config, saveCfg, toast, chats, setTab }) {
  const g = config?.guild || {}
  const [busy, setBusy] = useState(false)
  const [st, setSt] = useState(null)
  /**
   * 「我在频道里是谁」的候选。
   *
   * 频道用的人 id（`author.id`）和群/私聊的 openid 是两套标识，框架的主人名单
   * 只认一种 → 主人在频道里被算成普通成员。这里列出最近说过话的人，
   * 点「这是我」就把那个 id 记进 `ownerAliases`，之后一直按主人算。
   */
  const [me, setMe] = useState(null)
  const loadMe = useCallback(async () => {
    try { setMe(await get('/owner/aliases')) } catch { setMe(null) }
  }, [])
  useEffect(() => { loadMe() }, [loadMe])
  /**
   * 「把机器人加进频道」的链接。
   *
   * 二维码不在这里画（2026-11-17 主人决定）：这条链接在浏览器打开后，
   * 腾讯自己的页面就会显示二维码。少一层本地生成就少一种"码不对/画不出"的故障。
   */
  const [share, setShare] = useState(null)
  const [manualAppid, setManualAppid] = useState('')
  const loadShare = useCallback(async () => {
    try {
      const r = await get('/channel/share')
      setShare(r)
      if (r?.appid) setManualAppid((v) => v || r.appid)
    } catch { setShare(null) }
  }, [])
  useEffect(() => { loadShare() }, [loadShare])
  const doCopyShareUrl = async () => {
    const u = share?.url || ''
    if (!u) return
    try {
      await navigator.clipboard.writeText(u)
      toast('链接复制好了')
    } catch {
      window.prompt('手动复制这个链接：', u)
    }
  }
  const loadSt = useCallback(async () => {
    try { setSt(await get('/channel/status')) } catch { setSt(null) }
  }, [])
  useEffect(() => { loadSt() }, [loadSt])
  if (!config) return h('div', { className: 'roost-note' }, '读取配置…')

  const put = async (patch) => {
    if (!saveCfg || busy) return
    setBusy(true)
    try {
      const r = await saveCfg(patch)
      toast(r?.ok === false ? (r.message || '没存上') : '已保存，下一轮生效')
    } finally { setBusy(false) }
  }
  const on = g.enabled === true
  /**
   * 订阅掩码只有一个真来源：框架 `config.get().intents`（Identify 时提交的那份）。
   *
   * 这里以前读的是 `st.gatewayIntents` —— 后端**从来没有这个字段**，于是
   * 两个值永远是 0，整张订阅位表按 `0 & bit` 全判成「未订阅」。比留白更糟：
   * 用户会以为频道事件没订阅，跑去改 intents 重连。
   */
  const mask = Number(st?.intents)
  const hasMask = Number.isFinite(mask) && mask > 0
  /** 频道会话：一个频道一个 / 一个子频道一个都算，私信单独标出来 */
  const guildChats = (chats || []).filter((c) => c.kind === 'guild' || c.kind === 'dm')
  return h('div', null,
    /**
     * 06：把机器人加进频道。
     *
     * 频道加机器人只有「商店页添加」和「扫二维码」两条路，而**官方没有
     * 获取二维码的接口**——那张码只在开放平台「使用范围与人员」页面上。
     * 所以这里做的是"存一张"：存过一次，以后不用回去翻。
     */
    h(Sec, { n: '01', title: '把机器人加进频道', defaultOpen: true },
      h('div', { className: 'roost-g-card' },
        h('p', { className: 'roost-g-desc' },
          '加机器人都在 QQ 客户端里完成，三条路选一条：① 频道设置 → 机器人 → 商店页里添加；'
          + '② 手机打开下面这条链接，腾讯的页面会显示二维码，扫了就能加到频道；'
          + '③ 扫开放平台「使用范围与人员」页面上的那张码。'),
        share && share.url
          ? h('div', { style: { marginTop: 10 } },
            h('div', { className: 'roost-g-unit', style: { marginBottom: 4 } },
              share.appid ? `机器人资料卡链接（appid ${share.appid}）` : '机器人资料卡链接'),
            h('code', {
              style: {
                display: 'block', padding: '6px 10px', borderRadius: 6, wordBreak: 'break-all',
                fontSize: 12, background: 'var(--dsw-alias-fill-secondary, rgba(128,128,128,.12))',
              },
            }, share.url),
            h('div', { className: 'roost-g-ov', style: { marginTop: 8 } },
              h('button', { type: 'button', className: 'roost-btn', onClick: doCopyShareUrl }, '复制链接'),
              h('a', {
                href: share.url, target: '_blank', rel: 'noreferrer', className: 'roost-btn',
              }, '在浏览器打开'),
              h('a', {
                href: 'https://q.qq.com/#/apps', target: '_blank', rel: 'noreferrer',
                className: 'roost-g-unit',
              }, '去开放平台 →')),
            h('p', { className: 'roost-note', style: { marginTop: 6 } },
              '浏览器打开后腾讯会给你二维码，用手机 QQ 扫即可；链接本身也能直接发到手机上点开。'))
          : h('div', null,
            h('p', { className: 'roost-note' },
              share && share.reason
                ? `拿不到 appid：${share.reason}`
                : '拿不到 appid（框架没连上？）。'),
            /** 读不到就让人手填：这条链接只为拼 URL，填一次就够 */
            h('div', { className: 'roost-g-ov', style: { marginTop: 6 } },
              h('input', {
                type: 'text', className: 'roost-g-num', placeholder: '填机器人 AppID，例如 102056878',
                style: { width: 200 }, value: manualAppid, disabled: busy,
                onChange: (e) => setManualAppid(e.target.value.replace(/\D/g, '').slice(0, 20)),
              }),
              h('button', {
                type: 'button', className: 'roost-btn', disabled: busy || !manualAppid,
                onClick: async () => {
                  /** 拼链接只做一次（后端）：前端不重复实现清洗和格式，避免两边漂移 */
                  const r = await get('/channel/share?appid=' + encodeURIComponent(manualAppid))
                  if (!r?.url) { toast('appid 要是一串数字'); return }
                  setShare(r)
                  if (saveCfg) await saveCfg({ shareAppid: manualAppid })
                  toast('链接拼好了')
                },
              }, '用这个 appid'),
              h('a', {
                href: 'https://q.qq.com/#/apps', target: '_blank', rel: 'noreferrer',
                className: 'roost-g-unit',
              }, '去开放平台查 →'))),
      )),

    h(Sec, {
      n: '02', title: '总开关与粒度',
      right: on ? '已开启' : '已关闭',
    },
      h('div', { className: 'roost-g-card' },
        h('p', { className: 'roost-g-desc' },
          '默认关。关着时只在 dsh-roost 入口丢弃频道事件，不改框架的 intents 订阅——'
          + '框架照常收、照常推给别的插件，这边只是不处理。'),
        h(GRow, { label: '启用频道', hint: '开启前请确认框架侧已订阅频道事件' },
          h(Switch, {
            on, label: '启用频道', disabled: busy,
            onToggle: (v) => put({ guild: { enabled: v } }),
          })),
        h(GRow, { label: '会话粒度', hint: 'guild = 一个频道一个会话；channel = 一个子频道一个' },
          h(Dropdown, {
            className: 'roost-g-num', value: g.sessionMode || 'guild', disabled: busy || !on,
            onChange: (e) => put({ guild: { sessionMode: e.target.value } }),
          },
            h('option', { value: 'guild' }, '一个频道一个'),
            h('option', { value: 'channel' }, '一个子频道一个'))),
        h('p', { className: 'roost-note', style: { marginTop: 10 } },
          '会话键：一个频道一个 = guild:<频道ID>；一个子频道一个 = guild:<频道ID>:ch:<子频道ID>；'
          + '频道私信固定 dm:<用户ID>（一人一个，不随私信会话 id 变）。'),
        h('p', { className: 'roost-note' },
          '切换粒度不会迁移已有会话：旧会话保留在 DSH 里，但不再接回。'),
        setTab
          ? h('button', {
              type: 'button', className: 'roost-btn', style: { marginTop: 8 },
              onClick: () => { setTab('ch-diag'); toast('已切到「频道排障」，失联会话在 03 卡') },
            }, '看有没有失联会话 ↗')
          : null,
      )),
    h(Sec, {
      n: '03', title: '接入体检',
      right: h('button', { type: 'button', className: 'roost-btn', onClick: loadSt }, '刷新'),
    },
      h('div', { className: 'roost-g-card' },
        h(GRow, { label: '框架配置的 intents', hint: 'Identify 时提交的就是这个值' },
          h('code', null, hasMask ? String(mask) : '—')),
        h('p', { className: 'roost-note' },
          '改完 intents 要重建 Gateway 才生效：面板「上下线」点一次（下线 → 上线），或重启机器人。'),
        /**
         * 这两个开关被问过很多次，索性写在勾选的地方：
         * 订阅位管「网关推不推」，01 卡的启用频道管「dsh-roost 处不处理」。
         * 只开订阅位 → 事件进来了但这边直接丢；只开总开关 → 这边等不到事件。
         */
        h('p', { className: 'roost-note' },
          '⚠️ 这里的「已订阅」只表示**网关会把事件推过来**。dsh-roost 要不要处理，看上面 01 卡的'
          + '「启用频道」——**两个都开着**，频道消息才会真的进到她这里。'),
        !hasMask
          ? h('p', { className: 'roost-note' },
              '读不到框架配置（config.get 没通），下面只列订阅位、不判断已订未订。')
          : null,
        st?.events?.meta
          ? h('div', { style: { marginTop: 10 } },
              h('p', { className: 'roost-note' },
                hasMask ? '订阅位（按上面这个 intents 算）：' : '订阅位（只有位定义，没有掩码）：'),
              Object.entries(st.events.meta).map(([name, m]: [string, any]) => {
                const has = hasMask ? (mask & (1 << Number(m.bit))) !== 0 : null
                return h('div', {
                  key: name,
                  style: {
                    display: 'flex', gap: 8, fontSize: 12,
                    opacity: has === false ? 0.45 : 1, padding: '2px 0',
                  },
                },
                  h('code', { style: { minWidth: 200 } }, `${name}  1<<${m.bit}`),
                  h('span', null, m.name || ''),
                  h('span', { style: { marginLeft: 'auto' } },
                    has === null ? '' : (has ? '已订阅' : '未订阅')))
              }))
          : null)),
    h(Sec, {
      n: '04', title: '额度与投递',
      right: st?.quota?.day ? `统计日 ${st.quota.day}` : null,
    },
      h('div', { className: 'roost-g-card' },
        h('p', { className: 'roost-g-desc' },
          '频道主动消息：20 条/天·子频道、每频道每天最多 2 个子频道、每子频道 1 秒 ≤5 条；'
          + '私信 2 条/天·用户 + 200 条/天·机器人。'),
        st?.quota
          ? h('div', null,
              (() => {
                const rows = Object.entries(st.quota.items || {})
                  .filter(([k]) => k.startsWith('guild:') || k.startsWith('dm:'))
                if (!rows.length) {
                  return h('p', { className: 'roost-note' }, '今天还没有频道/私信主动消息记录。')
                }
                return rows.slice(0, 12).map(([k, v]) => h(GRow, {
                  key: k,
                  label: k,
                  hint: k.startsWith('guild:')
                    ? `上限 ${st.quota.limits?.guild ?? 20} 条/天·子频道`
                    : `上限 ${st.quota.limits?.dm ?? 2} 条/天·用户`,
                }, h('code', null, String(v))))
              })())
          : h('p', { className: 'roost-note' }, '框架未提供 quota.get（需要带该方法的框架版本）'),
        h('p', { className: 'roost-note', style: { marginTop: 12 } },
          '投递：频道消息可能进审核（304023 / 304024 → 状态「审核中」，结果由 '
          + 'MESSAGE_AUDIT_PASS / REJECT 事件回来）。关掉总开关只影响事件是否进这边，'
          + '不影响群聊 / 单聊的投递终态。'),
        (() => {
          const items = Array.isArray(st?.delivery?.items) ? st.delivery.items : []
          const ch = items.filter((x) => String(x.target || x.chatId || '').includes(':')
            && /^(guild|dm):/.test(String(x.target || x.chatId || '')))
          if (!st?.delivery) return h('p', { className: 'roost-note' }, '框架未提供 delivery.recent')
          if (!ch.length) return h('p', { className: 'roost-note' }, '最近没有频道/私信的投递记录。')
          return ch.slice(0, 8).map((x) => h(GRow, {
            key: String(x.requestId || x.id || ''),
            label: String(x.target || x.chatId || ''),
            hint: String(x.state || ''),
          }, h('code', null, String(x.code || x.state || ''))))
        })())),
    h(Sec, {
      n: '05', title: '频道会话',
      right: chats === null ? '读取中…' : `${guildChats.length} 个`,
    },
      h('div', { className: 'roost-g-card' },
        h('p', { className: 'roost-g-desc' },
          '会话映射里属于频道的那些（一个频道 / 一个子频道 / 频道私信）。'
          + '这里只是看一眼；要按频道单独调策略，去「频道策略 → 按频道覆写」。'),
        chats === null
          ? h('p', { className: 'roost-note' }, '会话映射还没读完…')
          : guildChats.length
            ? guildChats.slice(0, 20).map((c) => h(GRow, {
                key: c.chatId,
                label: c.title || String(c.chatId).slice(0, 24),
                hint: (c.kind === 'dm' ? '频道私信' : '频道')
                  + (String(c.chatId).includes(':ch:') ? ' · 子频道' : '')
                  + (c.at ? ' · ' + new Date(c.at).toLocaleString('zh-CN') : ''),
              }, h('code', null, String(c.chatId).slice(-12))))
            : h('p', { className: 'roost-note' },
                '还没有频道会话。先在 QQ 里给频道发一条消息，这里就会长出来。'),
      )),

    /**
     * 05：我在频道里是谁。
     *
     * 单独一张卡是因为它回答的是一个**只在频道里才会出现**的问题：
     * 同一个人换渠道就换 id，框架的主人名单认不出频道侧的你。
     */
    h(Sec, { n: '06', title: '我在频道里是谁', defaultOpen: false },
      h('div', { className: 'roost-g-card' },
        h('p', { className: 'roost-g-desc' },
          '频道用的人 id 和群/私聊的 openid 不是同一套，框架的「主人」名单只认一种——'
          + '所以你在频道里说话时，她可能把你当成普通成员。下面这些是最近说过话的人，'
          + '点「这是我」，这个 id 之后就一直按主人算（只影响 dsh-roost，不改框架配置）。'),
        !me
          ? h('p', { className: 'roost-note' }, '读取中…（读不到就说明这条接口没通）')
          : (me.recent || []).length
            ? me.recent.map((s) => h(GRow, {
              key: s.id,
              label: s.name || `（没有昵称）…${String(s.id).slice(-6)}`,
              hint: `${{ group: '群', c2c: '私聊', guild: '频道', dm: '频道私信' }[s.kind] || s.kind}`
                + ` · ${String(s.id).slice(0, 10)}…`,
            },
              s.isOwnerAlias
                ? h('span', { className: 'roost-g-unit' }, '已是主人')
                : h('button', {
                  type: 'button', className: 'roost-btn',
                  onClick: async () => {
                    const r = await post('/owner/aliases', { add: s.id })
                    if (r?.ok) { toast('记下了，之后按主人算'); await loadMe() }
                    else toast(r?.message || '没记上')
                  },
                }, '这是我')))
            : h('p', { className: 'roost-note' },
              '还没有记录：先在频道里给机器人发一句话，再回来这一页看。'),
        (me?.aliases || []).length
          ? h('p', { className: 'roost-note', style: { marginTop: 8 } },
            '已登记的 id：' + me.aliases.join('、'))
          : null,
      )),

  )
}

/**
 * 频道策略（P1）。
 *
 * 频道的接话 / 连发 / 刹车和群聊**共用**全局 `roostHost.decide` / `merge`，
 * 这里只读展示并给跳转入口；真正能按频道单独调的是 `guild.overrides`。
 * 覆写表是整份保存（`saveAll`），局部合并删不掉键。
 */
function ChannelPolicyTab({ config, saveCfg, saveAll, toast, setTab, chats }) {
  const g = config?.guild || {}
  const decide = config?.roostHost?.decide || {}
  const overrides = g.overrides || {}
  const list = (chats || []).filter((c) => c.kind === 'guild')
  const [busy, setBusy] = useState(false)
  const [pick, setPick] = useState('')
  const [draft, setDraft] = useState(null)
  /**
   * 机器人加入的频道：直接问 QQ 要（`getMyGuilds`）。
   *
   * 原来这里的下拉是从会话映射里推的——机器人刚进频道、没人说话时就空着，
   * 用户看到的是「还没有频道会话」，于是整张卡一个可改项都没有。
   */
  const [guilds, setGuilds] = useState(null)
  useEffect(() => {
    (async () => {
      try {
        const r = await post('/channel/guilds', {})
        setGuilds(Array.isArray(r?.guilds) ? r.guilds : [])
      } catch { setGuilds([]) }
    })()
  }, [])

  /** 换频道要丢掉上一个的草稿，别写到新频道头上 */
  useEffect(() => { setDraft(null) }, [pick])
  if (!config) return h('div', { className: 'roost-note' }, '读取配置…')

  const put = async (patch, full) => {
    if (busy) return { ok: false }
    setBusy(true)
    try {
      const r = full ? await saveAll(patch) : await saveCfg(patch)
      toast(r?.ok === false ? (r.message || '没存上') : '已保存，下一轮生效')
      return r
    } finally { setBusy(false) }
  }

  const key = pick || Object.keys(overrides)[0] || ''
  const ov = draft !== null ? draft : { ...(overrides[key] || {}) }
  const setOv = (k, v) => {
    const next = { ...ov }
    if (v === undefined) delete next[k]
    else next[k] = v
    setDraft(next)
  }
  const saveOv = async () => {
    const next = { ...overrides }
    if (Object.keys(ov).length) next[key] = ov
    else delete next[key]
    /**
     * 040（#237 M1）：整份保存必须提交**完整配置**（`saveAll` 另带 `__revision`）。
     * 只发 `{ guild: { overrides } }` 时提交体里没有 `roostHost.decide._schema`，
     * 服务端归一按旧 schema 把 `interjectChance` 丢掉，其它段也会回落默认值。
     */
    const r = await put({ ...config, guild: { ...(config.guild || {}), overrides: next } }, true)
    if (r.ok !== false && r.httpStatus !== 409) setDraft(null)
  }

  return h('div', null,
    h(Sec, { n: '01', title: '按频道覆写', right: draft !== null
      ? h('button', { type: 'button', className: 'roost-btn', disabled: busy, onClick: saveOv }, '保存覆写')
      : null },
      h('div', { className: 'roost-g-card' },
        h('p', { className: 'roost-g-desc' },
          '只影响选中的那个频道；没填的项跟随默认「群聊策略」。键用 guild:<guildId>，'
          + '所以同一频道的所有子频道共用这份覆写；只支持主动接话 / 继续回应 / 插话概率 / 响应模式四项。'
          /**
           * 027：这些值原来存得下去、判定层从不读（`guild.overrides` 是死配置）。
           * 现在真的读了，历史覆写会开始起作用——必须在这页说清，否则用户
           * 不知道自己半年前设过什么、为什么突然变了。
           */
          + '这些覆写会**真正生效**（以前存了不读）；同一个频道同时写了群覆写时，以这里的为准。'),
        guilds === null
          ? h('p', { className: 'roost-note' }, '正在问 QQ 要频道列表…')
          : (guilds.length || Object.keys(overrides).length)
            ? h(GRow, { label: '频道', hint: '机器人加入的频道（直接问 QQ 要，不要求有人说过话）' },
                h(Dropdown, {
                  className: 'roost-g-sel', value: key, disabled: busy,
                  onChange: (e) => setPick(e.target.value),
                },
                  guilds.length ? null : h('option', { value: '' }, '选一个频道'),
                  guilds.map((g) => h('option', { key: g.id, value: `guild:${g.id}` },
                    g.name || `频道 …${String(g.id).slice(-6)}`)),
                  /** 已配过、但机器人已经不在里面的频道：也要能选中去删掉，不能凭空消失 */
                  Object.keys(overrides)
                    .filter((k) => !guilds.some((g) => `guild:${g.id}` === k))
                    .map((k) => h('option', { key: k, value: k }, `${k}（机器人不在这个频道了）`))))
            : h('p', { className: 'roost-note' },
                '拉不到频道列表：先确认机器人已经被拉进频道（「频道总览 → 01」有加机器人的链接）。'),
        key
          ? OV_FIELDS.map((f) => h(GRow, {
              key: f.key, label: f.label,
              hint: ovHintOf(f, '频道'),
            },
              /** 与群页同一份字段分派（见 `OvField`） */
              h(OvField, {
                field: f, value: ov[f.key], disabled: busy,
                emptyLabel: '跟随默认',
                onSave: (v) => setOv(f.key, v),
              })))
          : null)),

    h(Sec, { n: '02', title: '接话与节奏（全局）', right: h('button', {
      type: 'button', className: 'roost-btn',
      onClick: () => { setTab('groupchat'); toast('已切到「群聊策略」，那边的接话 / 插话 / 刹车卡改的是同一份配置') },
    }, '去群聊策略改') },
      h('div', { className: 'roost-g-card' },
        h('p', { className: 'roost-g-desc' },
          '接话方式、连发合并、安全刹车与群聊**共用同一份全局配置**，这里只读展示，'
          + '避免两个页面各改一半打架。要单独调某个频道，用上面那张「按频道覆写」。'),
        h(GRow, { label: '主动接话 / 响应模式', hint: 'roostHost.decide.policy / responseMode' },
          h('code', null, decidePolicySummary(decide).proactive)),
        h(GRow, { label: '冷却 / 每小时上限', hint: 'roostHost.decide.policy' },
          h('code', null, decidePolicySummary(decide).quota)))),

    h(Sec, { n: '03', title: '连发与分段' },
      h('div', { className: 'roost-g-card' },
        h('p', { className: 'roost-g-desc' },
          '频道没有群聊「每秒 5 条」那条限制（那是文字子频道的发送侧限制，'
          + '框架出站调度器已经按 kind 处理）。`qq_send` 不设段数硬上限，'
          + '提示词只说明一次一段、按需多次；超过官方被动回话次数时由框架改发主动消息。'))),

    /**
     * 04：把「富媒体限制」和「事件订阅」并成一张参考卡。
     *
     * 两块原来各占一张卡、各只有一段说明，页面上一半的卡读完了什么都不能做。
     * 合并后默认收起：需要查语法的人展开，不需要的人不被挡路。
     */
    h(Sec, {
      n: '04', title: '频道的限制与订阅', defaultOpen: false,
      right: h('button', {
        type: 'button', className: 'roost-btn',
        onClick: () => { setTab('ch-home'); toast('已切到「频道总览」，订阅位清单在「接入体检」卡里') },
      }, '去总览看订阅位'),
    },
      h('div', { className: 'roost-g-card' },
        h('p', { className: 'roost-g-desc' },
          '频道**只支持图片**：`image` 传公网 URL（平台转存）、`file_image` 走 multipart 直传；'
          + '语音 / 视频 / 文件在频道没有对应发送字段，会被明确拒绝。'
          + '另有 `embed` / `ark` / `markdown` 三种结构化消息。'),
        h('p', { className: 'roost-note' },
          '内嵌格式用频道自己的语法：`<@用户id>` 提到人、`<#子频道id>` 提到子频道、'
          + '`<emoji:表情id>` 发表情——**不要套群聊的 `<qqbot-at-user>`**，频道不认。'),
        h('p', { className: 'roost-note', style: { marginTop: 10 } },
          '订阅只靠 intents 掩码，在 Identify 时一次性提交，**没有运行时动态增删**。'
          + '改完必须让框架重建 Gateway（面板「上下线」或重启 Roost）才生效；'
          + '关掉总开关不会退订——框架照常收、照常推给别的插件，这边只在入口丢弃频道事件。'))),


  )
}

/**
 * 频道接口台的四个段（2026-11-15）。
 *
 * 这四个段原来各是一个页签，但它们是**同一个组件、同一张卡**的四个过滤器——
 * 拆成四个一级可达的页签等于「导航层级比内容还重」，而且四页长得一模一样。
 * 现在收成一页，段内仍是「选接口 → 填参数 → 执行 → 看结果」。
 *
 * `groups` 与框架 `qq.methods[].group` 对齐（都以「频道」开头）。
 */
const CH_SECTIONS = [
  {
    id: 'channels', label: '频道与子频道', groups: ['频道', '频道·子频道'],
    note: '频道与子频道的列表 / 详情、创建·改名·删除。删除子频道不可恢复。',
  },
  {
    id: 'messages', label: '消息与私信', groups: ['频道·消息', '频道·私信', '频道·表情'],
    note: '发频道消息 / 私信、撤回、创建私信会话。带 msg_id 或 event_id 才是被动回复（不占主动额度）。',
  },
  {
    id: 'content', label: '内容与互动',
    groups: ['频道·公告', '频道·论坛', '频道·精华', '频道·日程', '频道·音频'],
    note: '公告、论坛帖子、精华消息、日程、音频子频道。论坛仅私域；音频接口仅音频类机器人可用。',
  },
  {
    id: 'member', label: '成员与权限',
    groups: ['频道·成员', '频道·身份组', '频道·权限', '频道·API权限'],
    note: '成员列表 / 详情 / 在线人数、身份组增删改、成员角色增删、子频道权限、API 权限申请。',
  },
]

/**
 * 频道接口操作台。
 *
 * 安全：非只读操作点「执行」先弹 confirm，确认后才带 `confirm: true`；
 * 后端还会再校验一次（只放行 group 以「频道」开头的方法）。
 *
 * `initialSection` 来自老深链（`?tab=ch-message` 之类），决定进来先落哪一段。
 */
function ChannelApiTab({ toast, chats, initialSection = 'channels' }) {
  const [section, setSection] = useState(initialSection)
  const [idx, setIdx] = useState(null)
  const [fallback, setFallback] = useState(false)
  const [sel, setSel] = useState('')
  const [params, setParams] = useState('{}')
  const [out, setOut] = useState(null)
  const [busy, setBusy] = useState(false)
  const [readOnly, setReadOnly] = useState(false)
  /** 最近调用只在本页内存里，刷新即清——和 /asr/recent 同口径，不落盘、不进记忆 */
  const [recent, setRecent] = useState([])
  const load = useCallback(async () => {
    try {
      const r = await get('/channel/methods')
      setIdx(r?.methods && typeof r.methods === 'object' ? r.methods : {})
      setFallback(r?.fallback === true)
    } catch { setIdx({}) }
  }, [])
  useEffect(() => { load() }, [load])

  const curSec = CH_SECTIONS.find((s) => s.id === section) || CH_SECTIONS[0]
  /**
   * 方法属于哪一段：**最长前缀优先**。
   *
   * 不能只写 `startsWith('频道·')`——那样「频道」这一段会把「频道·消息」
   * 也一起吞进来。原来四个页签就靠这个判定，于是第一页列了全部方法、
   * 后面三页重复列了一遍，谁都没发现。最长前缀同时兜住框架将来加的
   * 更深分组（`频道·消息·xx` → 仍归到消息段）。
   */
  const sectionOf = (group) => {
    const s = String(group || '')
    let best = null
    for (const sec of CH_SECTIONS) {
      for (const p of sec.groups) {
        if (s === p || s.startsWith(`${p}·`)) {
          if (!best || p.length > best.len) best = { sec, len: p.length }
        }
      }
    }
    return best ? best.sec : null
  }
  const methodsOf = (sec) => (Object.entries(idx || {}) as [string, any][])
    .filter(([, v]) => sectionOf(v?.group)?.id === sec.id)
  /** 每段有多少个方法：切段之前就知道值不值得点 */
  const countOf = (sec) => methodsOf(sec).length
  const list = methodsOf(curSec)
    .filter(([, v]) => !readOnly || String(v?.risk || '') === 'read')
    .sort((a, b) => String(a[1].group).localeCompare(String(b[1].group))
      || String(a[0]).localeCompare(String(b[0])))
  const cur = list.some(([k]) => k === sel) ? sel : (list[0] ? list[0][0] : '')
  const meta = cur ? idx?.[cur] : null

  /** 频道会话 → 参数骨架。手抄 guild_id / channel_id 是这一步最痛的地方 */
  const chList = (chats || []).filter((c) => c.kind === 'guild' || c.kind === 'dm')
  const fillFrom = (chatId) => {
    const s = String(chatId || '')
    if (s.startsWith('dm:')) {
      const m = s.match(/^dm:([^:]+)/)
      setParams(JSON.stringify({ guild_id: '', user_id: m ? m[1] : '' }, null, 2))
      return
    }
    const m = s.match(/^guild:([^:]+)(?::ch:(.+))?$/)
    if (!m) { toast('这个会话键不是频道格式'); return }
    setParams(JSON.stringify({ guild_id: m[1], channel_id: m[2] || '' }, null, 2))
  }

  const run = async (method = cur, raw = params) => {
    if (!method || busy) return
    let p = {}
    try { p = JSON.parse(raw || '{}') } catch { toast('参数不是合法 JSON'); return }
    const risk = String(idx?.[method]?.risk || 'write')
    const need = risk !== 'read'
    if (need && !window.confirm(`${method} 属 ${risk} 级操作，确定执行？`)) return
    setBusy(true)
    const startedAt = Date.now()
    const push = (ok, msg) => setRecent((rows) => [{
      at: Date.now(), method, ok, ms: Date.now() - startedAt, msg, params: raw,
    }].concat(rows).slice(0, 5))
    try {
      const r = await post('/channel/qq', { method, params: p, confirm: need })
      setOut(r)
      push(r?.ok !== false, r?.ok === false ? String(r.message || '失败') : '')
      toast(r?.ok === false ? (r.message || '调用失败') : '已执行')
    } catch (e) {
      push(false, String(e?.message || e))
      toast('调用失败：' + String(e?.message || e))
    } finally { setBusy(false) }
  }

  if (idx === null) return h('div', { className: 'roost-note' }, '读取频道方法表…')
  return h('div', null,
    h(Sec, {
      n: '01', title: '接口操作台',
      right: h('button', { type: 'button', className: 'roost-btn', onClick: load }, '刷新方法表'),
    },
      h('div', { className: 'roost-g-card' },
        /* 段切换：这四段就是原来的四个页签，现在不再占导航 */
        h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 } },
          CH_SECTIONS.map((s) => h('button', {
            key: s.id, type: 'button', className: 'roost-chip',
            'data-on': section === s.id ? '1' : '0',
            onClick: () => { setSection(s.id); setSel(''); setOut(null) },
          }, `${s.label} ${countOf(s)}`)),
          h('button', {
            type: 'button', className: 'roost-chip',
            'data-on': readOnly ? '1' : '0',
            title: '只列不会改数据的方法',
            onClick: () => { setReadOnly((v) => !v); setSel('') },
          }, '只看只读')),
        h('p', { className: 'roost-g-desc' }, curSec.note),
        fallback
          ? h('p', { className: 'roost-note' },
              '框架的 qq.methods 没带 group（版本较旧，或运行副本没同步本轮改动），'
              + '当前用本地兜底名单，分组按本地表推。同步并重启框架后自动切回框架的分组。')
          : null,
        list.length
          ? h(GRow, { label: '接口', hint: '只列本段的方法；非只读要二次确认' },
              h(Dropdown, {
                className: 'roost-g-sel', value: cur, disabled: busy,
                onChange: (e) => { setSel(e.target.value); setOut(null) },
              },
                list.map(([k, v]) => h('option', { key: k, value: k },
                  `${k}（${v.group || '—'} / ${v.risk || '—'}）`))))
          : h('p', { className: 'roost-note' },
              readOnly
                ? '本段没有只读方法，取消「只看只读」再看看。'
                : '本段没有方法。检查外接协议是否连上、框架版本是否带 qq.methods.group。'),
        cur
          ? h('div', null,
              chList.length
                ? h(GRow, {
                    label: '填入已知频道',
                    hint: '从会话映射里挑一个，自动填 guild_id / channel_id 骨架',
                  },
                    h(Dropdown, {
                      className: 'roost-g-sel', value: '', disabled: busy,
                      onChange: (e) => { if (e.target.value) fillFrom(e.target.value) },
                    },
                      h('option', { value: '' }, '选一个…'),
                      chList.slice(0, 20).map((c) => h('option', { key: c.chatId, value: c.chatId },
                        `${c.title || String(c.chatId).slice(0, 20)}${c.kind === 'dm' ? '（私信）' : ''}`))))
                : null,
              h('p', { className: 'roost-note', style: { marginTop: 8 } },
                meta?.blocked
                  ? '这个方法被框架标为禁止外部调用。'
                  : `风险档：${meta?.risk || '—'}；scope：${meta?.scope || '—'}`),
              h('textarea', {
                className: 'roost-g-num',
                style: { width: '100%', minHeight: 96, marginTop: 6, fontFamily: 'monospace' },
                value: params, disabled: busy, spellCheck: false,
                onChange: (e) => setParams(e.target.value),
                placeholder: '{"guild_id":"..."}',
              }),
              h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
                h('button', {
                  type: 'button', className: 'roost-btn',
                  disabled: busy || meta?.blocked, onClick: () => run(),
                }, busy ? '执行中…' : '执行')),
              out
                ? h('pre', {
                    className: 'roost-note',
                    style: {
                      marginTop: 10, whiteSpace: 'pre-wrap',
                      maxHeight: 320, overflow: 'auto',
                    },
                  }, JSON.stringify(out, null, 2))
                : null)
          : null)),

    recent.length
      ? h(Sec, { n: '02', title: '最近调用', right: `${recent.length} 条 · 刷新即清` },
          h('div', { className: 'roost-g-card' },
            h('p', { className: 'roost-g-desc' },
              '只在本页内存里，不落盘、不进记忆。点「重跑」把它填回上面，连调同一个接口时不用反复选。'),
            recent.map((r, i) => h(GRow, {
              key: String(r.at) + ':' + i,
              label: r.method,
              hint: (r.ok ? '成功' : '失败') + ' · ' + r.ms + 'ms · '
                + new Date(r.at).toLocaleTimeString('zh-CN')
                + (r.msg ? ' · ' + r.msg : ''),
            }, h('button', {
              type: 'button', className: 'roost-chip',
              onClick: () => {
                const hit = sectionOf(idx?.[r.method]?.group)
                if (hit) setSection(hit.id)
                setSel(r.method)
                setParams(r.params || '{}')
                setOut(null)
              },
            }, '重跑')))))
      : null,
  )
}

export { ChannelApiTab, ChannelHomeTab, ChannelPolicyTab }
