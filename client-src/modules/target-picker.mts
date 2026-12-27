import { h, useState } from './runtime.mjs'

/* ── 按群人格 / 按会话模型 · 目标选择器（011）────────────────────
 *
 * 现状：`persona.byChat` 与 `model.byChat` 的键都是裸 `chatId`（群 openid /
 * 私聊 openid / 频道键）。面板以前在模型例外里直接让人手填 chatId，人格页
 * 的「正在看」也只是一个看不出平台/机器人/是否失效的裸下拉。
 *
 * 这里只做纯前端选择器：候选项来自已加载的 `/chats`，显示「群名（类型）
 * · 平台 · 机器人」，支持搜索过滤；**未选定前只在组件内改草稿**，点选/
 * 回车确认后才回调写入原 `chatId`，再用原来的保存路径落盘。不引入新配置
 * 键、不改 `byChat` 形状、不碰后端解析。
 */

/** 目标类型 → 面板标签（和 `chatNameOf` 的「群 / 私聊」口径一致） */
const TARGET_KIND_LABELS: Record<string, string> = {
  group: '群',
  c2c: '私聊',
  guild: '频道',
  dm: '频道私信',
  channel: '频道',
}

/** 平台只在数据能推断时给：频道键/类型 → QQ频道，QQ 群/私聊 → QQ，其余留空不编造 */
function targetPlatformOf(chatId: any, kind?: any) {
  const id = String(chatId || '').trim()
  const k = String(kind || '').trim().toLowerCase()
  if (/^(guild|dm):/i.test(id) || k === 'guild' || k === 'dm' || k === 'channel') return 'QQ频道'
  if (k === 'group' || k === 'c2c' || /^group:|^c2c:/i.test(id)) return 'QQ'
  return ''
}

/** 机器人标签：有名字优先显示名字，和 id 不同时并存；只有 id 就显示 id */
function targetBotLabelOf(botName: any, botId: any) {
  const name = String(botName || '').trim()
  const id = String(botId || '').trim()
  if (name && id && name !== id) return `${name}（${id}）`
  return name || id
}

function targetOptionLabelOf(o: any) {
  const name = String(o?.groupName || o?.chatId || '').trim()
  const kindLabel = TARGET_KIND_LABELS[String(o?.kind || '').trim().toLowerCase()] || ''
  const parts = [name + (kindLabel ? `（${kindLabel}）` : '')]
  if (o?.platform) parts.push(String(o.platform))
  const bot = targetBotLabelOf(o?.botName, o?.botId)
  if (bot) parts.push('机器人 ' + bot)
  return parts.join(' · ')
}

/**
 * 从 `/chats` 这类会话行生成去重目标选项。
 *
 * 只用已有只读数据：`title/kind/chatId` 是 `/chats` 现有字段；`platform` /
 * `botName` / `botId` / `online` 若未来行里带了就用，没带就留空不猜。
 * 第二参 `bot` 可传当前机器人身份（来自 `/status.roost.bot` 或 `/setup.bots`），
 * 仅作没有行级机器人字段时的兜底；不传也能单独调用。
 */
function buildTargetOptions(chats: any, bot?: any) {
  const rows = Array.isArray(chats) ? chats : []
  const map = new Map<string, any>()
  for (const c of rows) {
    if (!c || typeof c !== 'object') continue
    const chatId = String(c.chatId ?? c.id ?? c.chat_id ?? '').trim()
    if (!chatId) continue
    const rawName = String(c.title ?? c.groupName ?? c.group_name ?? c.name ?? '').trim()
    const kind = String(c.kind ?? c.type ?? '').trim().toLowerCase()
    const platform = String(c.platform ?? c.platformName ?? '').trim() || targetPlatformOf(chatId, kind)
    const rowBot = c.bot && typeof c.bot === 'object' ? c.bot : null
    const botName = String(
      c.botName ?? c.bot_name ?? rowBot?.name ?? bot?.botName ?? bot?.name ?? '',
    ).trim()
    const botId = String(
      c.botId ?? c.bot_id ?? rowBot?.id ?? rowBot?.appId ?? bot?.botId ?? bot?.id ?? bot?.appId ?? '',
    ).trim()
    let online: boolean | undefined
    if (typeof c.online === 'boolean') online = c.online
    else if (typeof c.botOnline === 'boolean') online = c.botOnline
    else if (typeof rowBot?.online === 'boolean') online = rowBot.online
    else if (typeof bot?.online === 'boolean') online = bot.online
    const prev = map.get(chatId)
    if (prev) {
      /** 重复行：补齐缺失字段，保留先出现的那份，避免同名群出现两行 */
      if (prev.groupName === prev.chatId && rawName) prev.groupName = rawName
      if (!prev.platform && platform) prev.platform = platform
      if (!prev.botName && botName) prev.botName = botName
      if (!prev.botId && botId) prev.botId = botId
      if (!prev.kind && kind) prev.kind = kind
      if (prev.online === undefined && online !== undefined) prev.online = online
      prev.label = targetOptionLabelOf(prev)
      continue
    }
    const opt: any = {
      chatId,
      /** 无名称时降级成 chatId（显示与搜索都按它来） */
      groupName: rawName || chatId,
      kind,
      platform,
      botName,
      botId,
      label: '',
    }
    if (online !== undefined) opt.online = online
    opt.label = targetOptionLabelOf(opt)
    map.set(chatId, opt)
  }
  return [...map.values()]
}

/** 大小写不敏感按名称 / chatId / 平台 / 机器人过滤；空查询返回全部（浅拷贝） */
function filterTargetOptions(options: any, query: any) {
  const list = (Array.isArray(options) ? options : []).filter((o) => o && typeof o === 'object')
  const q = String(query ?? '').trim().toLowerCase()
  if (!q) return list.slice()
  const tokens = q.split(/\s+/).filter(Boolean)
  return list.filter((o) => {
    const hay = [o.chatId, o.groupName, o.label, o.platform, o.botName, o.botId, o.kind, TARGET_KIND_LABELS[o.kind]]
      .filter((x) => x !== undefined && x !== null && x !== '')
      .join(' ')
      .toLowerCase()
    return tokens.every((t) => hay.includes(t))
  })
}

/** 当前值显示：命中带平台/机器人的显示串；未命中保留原 chatId 并标未在列表 */
function resolveTargetLabel(options: any, chatId: any) {
  const id = String(chatId ?? '').trim()
  if (!id) return ''
  const list = Array.isArray(options) ? options : []
  const hit = list.find((o) => o && String(o.chatId ?? '').trim() === id)
  if (hit) return String(hit.label || targetOptionLabelOf(hit))
  return `${id}（未在列表中）`
}

/**
 * 确认提交：把「输入框草稿 + 当前高亮的候选」落成一个要写入的 `{ chatId }`。
 *
 * 返回值只包含原 `chatId`，不造对象、不改键格式；没有可提交内容时返回 `null`
 * （no-op，调用方不该改任何已保存值）。`allowManual` 只给「空候选/列表失败」
 * 时的手填兜底用，且必须显式确认（回车）才会返回。
 */
function commitTargetDraft(query: any, options: any, opts: any = {}) {
  const activeIndex = typeof opts === 'number' ? opts : Number(opts?.activeIndex ?? 0)
  const allowManual = typeof opts === 'object' && opts ? Boolean(opts.allowManual) : false
  const list = (Array.isArray(options) ? options : []).filter((o) => o && o.chatId)
  const q = String(query ?? '').trim()
  if (q) {
    const exact = list.find((o) => String(o.chatId).trim() === q)
    if (exact) return { chatId: String(exact.chatId) }
  }
  const ai = Number.isFinite(activeIndex) ? Math.trunc(activeIndex) : 0
  if (list.length && ai >= 0 && ai < list.length) {
    return { chatId: String(list[ai].chatId) }
  }
  if (q && allowManual) return { chatId: q }
  return null
}

/**
 * 当前机器人身份/在线态（只从已加载的 `/status` 与 `/setup` 推）。
 * 数据不可得时 online 保持 undefined —— 不制造假离线提示。
 */
function targetBotContextOf(status: any, setupSt: any) {
  const rb = status?.roost?.bot
  const bots = Array.isArray(setupSt?.bots) ? setupSt.bots : []
  let cur: any = null
  if (rb && typeof rb === 'object') {
    const appId = String(rb.appId ?? rb.app_id ?? '').trim()
    const id = String(rb.id ?? rb.botId ?? rb.bot_id ?? '').trim()
    cur = bots.find((b) => b && (
      (appId && String(b.appId ?? '').trim() === appId)
      || (id && String(b.id ?? '').trim() === id)
    )) || rb
  } else if (bots.length === 1) cur = bots[0]
  const botName = String(cur?.name ?? cur?.botName ?? cur?.nickname ?? '').trim()
  const botId = String(cur?.id ?? cur?.botId ?? cur?.appId ?? cur?.app_id ?? '').trim()
  const state = String(status?.roost?.state ?? '').trim()
  let online: boolean | undefined
  if (typeof rb?.online === 'boolean') online = rb.online
  else if (typeof cur?.online === 'boolean') online = cur.online
  else if (state === 'online') online = true
  else if (['waiting', 'connecting', 'reconnecting', 'error', 'stopped'].includes(state)) online = false
  return { botName, botId, state, online }
}

/** 只有明确知道机器人离线/断连时才给提示；状态未知就返回空串 */
function targetOfflineHintOf(bot: any) {
  if (!bot || bot.online !== false) return ''
  const why: Record<string, string> = {
    waiting: '机器人进程没在运行',
    connecting: '正在连接机器人',
    reconnecting: '连接已断开，正在重连',
    error: '机器人连接出错',
    stopped: '机器人连接已停止',
  }
  const detail = why[String(bot.state || '')] || '机器人当前不在线'
  return `目标机器人当前不在线（${detail}）；仍可保存，恢复连接后生效`
}

/**
 * 共用目标选择器：搜索输入 + 候选列表，聚焦展开、输入过滤、点选/回车确认、
 * Esc/失焦丢弃草稿。它自己**不保存任何值**：已保存值只由外部 `value` 决定，
 * 只有确认选择才会调 `onSelect(chatId, option)`；输入期间只动组件内草稿。
 */
function TargetPicker({
  options, value, onSelect, placeholder = '搜索群名或 chatId…', ariaLabel = '目标会话',
  disabled = false, loading = false, error = '', allowManual = true, statusHint = '',
  style = null, className = '',
}: any) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const list = Array.isArray(options) ? options : []
  const val = String(value ?? '').trim()
  const shown = filterTargetOptions(list, query)
  const selected = val ? (list.find((o) => String(o.chatId) === val) || null) : null
  const display = open ? query : (val ? resolveTargetLabel(list, val) : '')
  const openIt = () => {
    if (disabled) return
    setOpen(true)
    setQuery('')
    const cur = list.findIndex((o) => String(o.chatId) === val)
    setActive(cur >= 0 ? cur : 0)
  }
  const closeIt = () => {
    setOpen(false)
    setQuery('')
    setActive(0)
  }
  const pick = (chatId: any, opt?: any) => {
    const id = String(chatId ?? '').trim()
    if (!id) return
    closeIt()
    if (id !== val && typeof onSelect === 'function') onSelect(id, opt || null)
  }
  const submitNow = () => {
    const hit = commitTargetDraft(query, shown, { activeIndex: active, allowManual })
    if (!hit) return
    const opt = list.find((o) => String(o.chatId) === hit.chatId) || null
    pick(hit.chatId, opt)
  }
  const onKeyDown = (e: any) => {
    if (disabled) return
    const k = e?.key
    if (k === 'Escape') {
      if (typeof e.preventDefault === 'function') e.preventDefault()
      closeIt()
      return
    }
    if (k === 'Tab') { closeIt(); return }
    if (k === 'ArrowDown' || k === 'ArrowUp') {
      if (typeof e.preventDefault === 'function') e.preventDefault()
      if (!open) { openIt(); return }
      if (!shown.length) return
      setActive((i) => {
        const dir = k === 'ArrowDown' ? 1 : -1
        const cur = Math.max(0, Math.min(i, shown.length - 1))
        return ((cur + dir) % shown.length + shown.length) % shown.length
      })
      return
    }
    if (k === 'Enter') {
      if (typeof e.preventDefault === 'function') e.preventDefault()
      if (!open) { openIt(); return }
      submitNow()
    }
  }
  const listBody = loading
    ? h('div', { className: 'roost-tp-msg' }, '正在读取会话列表…（也可直接输入 chatId 后回车）')
    : error
      ? h('div', { className: 'roost-tp-msg' },
          `会话列表读取失败：${error}` + (allowManual ? '；可直接输入 chatId 后回车' : ''))
      : (!list.length && !String(query).trim())
        ? h('div', { className: 'roost-tp-msg' },
            '还没有可选的会话' + (allowManual ? '；可直接输入 chatId 后回车' : ''))
        : !shown.length
          ? h('div', { className: 'roost-tp-msg' },
              `没有匹配「${String(query).trim()}」的会话` + (allowManual ? '；回车可直接用这个 chatId' : ''))
          : shown.map((o, i) => h('button', {
              key: String(o.chatId),
              type: 'button',
              role: 'option',
              'aria-selected': String(o.chatId) === val ? 'true' : 'false',
              className: 'roost-tp-opt'
                + (i === active ? ' active' : '')
                + (String(o.chatId) === val ? ' on' : ''),
              title: String(o.chatId),
              onMouseDown: (e) => { if (typeof e.preventDefault === 'function') e.preventDefault() },
              onMouseEnter: () => setActive(i),
              onClick: () => pick(o.chatId, o),
            },
              h('span', { className: 'roost-tp-opt-l' }, String(o.label || targetOptionLabelOf(o))),
              o.groupName && String(o.groupName) !== String(o.chatId)
                ? h('span', { className: 'roost-tp-opt-id' }, String(o.chatId))
                : null))
  const offlineHint = (selected && selected.online === false && !statusHint)
    ? '该目标标记为不在线，消息可能收不到；仍可保存'
    : ''
  return h('div', { className: 'roost-tp' + (className ? ' ' + className : ''), style },
    h('input', {
      type: 'text',
      className: 'roost-input roost-tp-input',
      value: display,
      placeholder: disabled ? '' : placeholder,
      disabled: Boolean(disabled),
      title: val || '',
      'aria-label': ariaLabel,
      role: 'combobox',
      'aria-expanded': open ? 'true' : 'false',
      'aria-autocomplete': 'list',
      autoComplete: 'off',
      onFocus: () => { if (!open) openIt() },
      onChange: (e) => {
        if (!open) setOpen(true)
        setQuery(String(e?.target?.value ?? ''))
        setActive(0)
      },
      onKeyDown,
      onBlur: () => closeIt(),
    }),
    open
      ? h('div', { className: 'roost-tp-pop', role: 'listbox', 'aria-label': `${ariaLabel}候选项` }, listBody)
      : null,
    !open && val && !selected
      ? h('div', { className: 'roost-tp-warn' }, '当前目标不在会话列表中，可能已失效；可重新选择或仍保留原值')
      : null,
    statusHint ? h('div', { className: 'roost-tp-warn' }, statusHint) : null,
    offlineHint ? h('div', { className: 'roost-tp-warn' }, offlineHint) : null,
  )
}

export { TargetPicker, buildTargetOptions, commitTargetDraft, filterTargetOptions, resolveTargetLabel, targetBotContextOf, targetOfflineHintOf }
