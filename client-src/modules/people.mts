import { h, useEffect, useRef, useState } from './runtime.mjs'
import { API, get, post } from './requests.mjs'
import { Dropdown, Sec } from './controls.mjs'
import { FeatureGroup } from './features.mjs'
import { ChatClearConfirm, ConfirmLink } from './summary-ui.mjs'
import { dayOf } from './format.mjs'

/* ---------------- 人物墙筛选（纯函数，导出给单测） ---------------- */

/** 备注上限，与 `ts-src/profiles.ts` 的 `NOTES_MAX` 一致（超长由服务端截断，不报错） */
const NOTES_MAX = 200

/**
 * 标签池：把所有人身上的标签去重成一个可点的集合。
 *
 * 比对口径大小写归一（标签是用户手输的，`Work` / `work` 不该变成两个 chip），
 * 但**显示保留第一次出现的原样**——用户填什么就显示什么。
 */
function collectTags(rows) {
  const seen = new Set()
  const out = []
  for (const r of rows || []) {
    for (const t of Array.isArray(r?.tags) ? r.tags : []) {
      const label = String(t ?? '').trim()
      if (!label) continue
      const k = label.toLowerCase()
      if (seen.has(k)) continue
      seen.add(k)
      out.push(label)
    }
  }
  return out
}

/**
 * 人物墙筛选：标签取**并集**（选中多个时命中任一即显示），再按关键字过。
 *
 * 关键字命中 name / key / alias / notes 四处：前三个回答"这是谁"，
 * notes 是主人自己写的备注（"这人是我同事，别聊工作"）——搜「同事」要能搜到人。
 * 空条件原样返回（顺序不动）：清空筛选必须恢复全量、原顺序。
 */
function filterPeople(rows, { q = '', tags = [] } = {}) {
  const kw = String(q ?? '').trim().toLowerCase()
  const want = (Array.isArray(tags) ? tags : []).map((t) => String(t ?? '').trim().toLowerCase()).filter(Boolean)
  return (rows || []).filter((r) => {
    if (want.length) {
      const own = (Array.isArray(r?.tags) ? r.tags : []).map((x) => String(x ?? '').trim().toLowerCase())
      if (!want.some((t) => own.includes(t))) return false
    }
    if (!kw) return true
    const hay = [r?.name, r?.key, r?.alias, r?.notes].map((x) => String(x ?? '').toLowerCase()).join('\n')
    return hay.includes(kw)
  })
}

function PeopleTab({ mem, toast, reload, quick, busy, setTab, feat, reloadCaps }) {
  const profiles = mem?.profiles || []
  const events = mem?.events || []
  const gp = mem?.graph
  const chatProfiles = mem?.chatProfiles || []
  const goMemory = () => { if (setTab) setTab('memory') }
  /** 阶段6：群印象编辑态，按群 chatId 打开；切页不持久化，关掉就丢草稿 */
  const [chatEditId, setChatEditId] = useState('')
  const [chatEditForm, setChatEditForm] = useState(null)
  const [chatEditBusy, setChatEditBusy] = useState(false)
  const [chatUnlockBusy, setChatUnlockBusy] = useState('')

  /**
   * F2 B2：后台任务卡片（只读列表 + 取消）。
   * 走既有面板路由 `/background/tasks`（列表）与 `/background/tasks/cancel`；
   * 默认关时列表仍可读历史，卡片提示「后台任务未开启」。
   */
  const [bgTasks, setBgTasks] = useState(null)
  const [bgErr, setBgErr] = useState('')
  const [bgBusy, setBgBusy] = useState(false)
  const BG_STATUS_TEXT = { queued: '排队中', running: '运行中', done: '已完成', failed: '失败', cancelled: '已取消' }
  const BG_NOTIFY_TEXT = {
    none: '未发送', pending: '待通知', inflight: '通知发送中',
    sent: '已发送', review: '审核中', skipped: '未发送', failed: '未送达', unknown: '结果未知（可能已送达）',
  }
  const loadBgTasks = async () => {
    setBgBusy(true)
    try {
      const r = await get('/background/tasks?limit=20')
      if (r?.ok === false) { setBgErr(r.message || '后台任务读不出来'); return }
      setBgErr('')
      setBgTasks(r)
    } catch (e) { setBgErr(e.message); setBgTasks(null) }
    finally { setBgBusy(false) }
  }
  const cancelBgTask = async (id) => {
    setBgBusy(true)
    try {
      const r = await post('/background/tasks/cancel', { id })
      if (r?.ok === false) { toast(r.message || '取消失败'); return }
      toast(r.changed ? '已发出取消请求' : '这条任务已经结束了')
      await loadBgTasks()
    } catch (e) { toast('取消失败：' + e.message) }
    finally { setBgBusy(false) }
  }

  /**
   * 按人遗忘（三档）+ 待确认别名。
   *
   * 数据来自新接口 `/person/forgotten` 与 `/person/alias/pending`：
   * 与 `mem.profiles` 分开取，因为这两个是**低频变更的状态**，
   * 不该跟着记忆刷新一起重拉。
   */
  const [forgotten, setForgotten] = useState(null)
  const [aliasQueue, setAliasQueue] = useState(null)
  const [forgetBusy, setForgetBusy] = useState('')
  const loadForgetState = async () => {
    try {
      const [a, b] = await Promise.all([get('/person/forgotten'), get('/person/alias/pending')])
      if (a?.ok) setForgotten(a)
      if (b?.ok) setAliasQueue(b.items || [])
    } catch { /* 读不到就空着，别把整页带崩 */ }
  }
  useEffect(() => { loadForgetState() }, [])
  /**
   * 好感度（044）：**与 `/memory` 分开取**，照 `/person/forgotten` 的先例。
   *
   * 好感度是低频变更的状态（一轮最多动一两个人），跟着记忆快照重拉等于
   * 每轮白读 200 行；而且列表故意不带 `events`，点开某个人才去拿因果链。
   */
  const [aff, setAff] = useState(null)
  const [affPick, setAffPick] = useState(null)
  const [affBusy, setAffBusy] = useState('')
  /** 手改分数的草稿：按 key 存，切人就清（免得 A 的数字串到 B） */
  const [affDraft, setAffDraft] = useState(null)
  const loadAffinity = async () => {
    try {
      const r = await get('/affinity')
      if (r?.ok) setAff(r)
    } catch { /* 读不到就空着：这一节整块降级，不拖垮人物页 */ }
  }
  useEffect(() => { loadAffinity() }, [])
  const openAff = async (key) => {
    setAffPick(null)
    setAffDraft(null)
    setAffBusy('one')
    try {
      const r = await get('/affinity/one?key=' + encodeURIComponent(key))
      setAffPick(r?.ok === false ? { err: r.message || '读不到详情' } : (r?.row || null))
      setAffDraft(String(r?.row?.score ?? ''))
    } catch (e) {
      setAffPick({ err: e.message })
    } finally { setAffBusy('') }
  }
  /**
   * 导出好感度（C6 / 069）：后端 `GET /affinity/export` 直接下发 JSON，
   * 走与 `/db/export` 同一套 fetch → blob → `<a download>`；服务端不落文件。
   */
  const exportAffinity = async () => {
    setAffBusy('export')
    try {
      const res = await fetch(API + '/affinity/export')
      if (!res.ok) throw new Error('HTTP ' + res.status)
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = 'affinity-' + new Date().toISOString().slice(0, 10) + '.json'
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => { try { URL.revokeObjectURL(url) } catch {} }, 1000)
      toast('好感度已导出')
    } catch (e) {
      toast('导出失败：' + e.message)
    } finally { setAffBusy('') }
  }
  /**
   * 下次衰减倒计时（C6 / 069）：时间由后端 `nextDecayInfo()` 按与
   * `decayTick` 相同的整日 / `decayedAt` 口径算好，前端只负责显示。
   */
  const decayInfoText = () => {
    if (!aff) return '下次衰减：读取中…'
    if (aff.decayEnabled !== true) return '下次衰减：未启用'
    if (aff.nextDecayAt == null) return '下次衰减：暂无记录'
    if (!(Number(aff.daysUntilNext) > 0)) return '下次衰减：已到点'
    return `下次衰减：还有 ${aff.daysUntilNext} 天`
  }
  const saveChatProfile = async (chatId) => {
    if (!chatEditForm) return
    setChatEditBusy(true)
    try {
      const r = await quick('chatprofile.save', { chatId, ...chatEditForm })
      toast(r?.message || '已保存', r?.ok === false ? 'err' : 'ok')
      if (r?.ok !== false) { setChatEditId(''); setChatEditForm(null); reload && reload() }
    } finally { setChatEditBusy(false) }
  }
  const shortTime = (at) => new Date(at).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })

  /** 4.1 人物墙：搜索 + 标签 + 状态筛选。profiles 是跨群按 openid 归户的，没有群维度，
   *  不造假的筛选项——维度只有「最近有没有互动」（状态）、名字/称呼/备注（搜索）
   *  和档案里**真的存了**的标签 */
  const DAY = 86_400_000
  const [wallQ, setWallQ] = useState('')
  /** 多选标签：空数组 = 不筛（不是"筛不出"），清空筛选要能回到全量 */
  const [wallTags, setWallTags] = useState([])
  const [wallState, setWallState] = useState('all')
  const [picked, setPicked] = useState(null)
  const [detail, setDetail] = useState(null)
  const [detailBusy, setDetailBusy] = useState(false)
  /** 阶段6：人物档案编辑闭环。切人/切会话都要清空，免得 A 的表单串到 B */
  const [editForm, setEditForm] = useState(null)
  /** U45 B1：编辑初值快照——saveEdit 只提交与初值有差异的字段（diff patch） */
  const [editBase, setEditBase] = useState(null)
  const [editBusy, setEditBusy] = useState(false)
  const [editTagInput, setEditTagInput] = useState('')
  /** U45 B1：关于此人的记忆分页（首屏来自 detail.memories，加载更多按 offset 追加） */
  const [memPage, setMemPage] = useState(null)
  const [memBusy, setMemBusy] = useState(false)
  /** U45 B2：按记忆重写档案（模型字段覆盖；busy 防重复点击） */
  const [rebuildBusy, setRebuildBusy] = useState(false)
  const startEdit = async (p) => {
    /**
     * U45 B1：表单数据源必须是**详情** `detail.person`（含 style/persona/addresses
     * 等完整字段），不能读人物墙列表行；详情还没就绪时先拉一次再开表单。
     */
    let person = detail?.person || null
    if (!person) {
      const want = p?.key || p?.name || picked?.key || picked?.name
      if (!want) return
      try {
        const r = await get('/person?key=' + encodeURIComponent(want)
          + '&chatId=' + encodeURIComponent(mem?.chatId || ''))
        if (r?.ok !== false && r?.person) {
          setDetail(r)
          setMemPage(r.memories || { list: [], total: 0, hasMore: false, offset: 0, limit: 20 })
          person = r.person
        }
      } catch { person = null }
    }
    if (!person) { toast('详情还没读到，稍后再试', 'err'); return }
    /**
     * 称呼是**按场景**存的（`addresses[chatId]`，`'*'` 是通用），
     * 所以编辑时需要"当前在改哪个场景"。默认取他已经设过的第一个场景，
     * 没有就取第一个群——避免让用户手填 chatId。
     */
    const addrMap = person?.addresses && typeof person.addresses === 'object' ? person.addresses : {}
    const scopes = Object.keys(addrMap).filter((s) => s && s !== '*')
    const first = scopes[0] || (chatProfiles[0]?.chatId || '')
    const initial = {
      name: person?.name || '',
      /** 通用称呼：新表优先，老 `alias` 兜底（老数据就存在那儿） */
      address: addrMap['*'] || person?.alias || '',
      addressScope: first,
      addressLocal: first ? (addrMap[first] || '') : '',
      impression: person?.impression || '',
      style: person?.style || '',
      persona: person?.persona || '',
      tips: person?.tips || '',
      dislikes: person?.dislikes || '',
      tags: [...(person?.tags || [])],
    }
    setEditBase(initial)
    setEditForm({ ...initial, tags: [...initial.tags] })
    setEditTagInput('')
  }
  const saveEdit = async () => {
    if (!editForm || !picked) return
    setEditBusy(true)
    try {
      const key = picked.key || picked.name
      /** 称呼单独走 `persona.address`（按场景的键值），不混进档案 patch */
      const { address, addressScope, addressLocal, ...patch } = editForm
      const base: any = editBase || {}
      const form: any = patch
      /** U45 B1：diff patch——未改字段绝不进 patch（避免空值把服务端字段清掉） */
      const diff: any = {}
      for (const f of ['name', 'impression', 'style', 'persona', 'tips', 'dislikes']) {
        if (String(form[f] ?? '') !== String(base[f] ?? '')) diff[f] = form[f]
      }
      const tagsNow = Array.isArray(form.tags) ? form.tags : []
      const tagsBase = Array.isArray(base.tags) ? base.tags : []
      if (JSON.stringify(tagsNow) !== JSON.stringify(tagsBase)) diff.tags = tagsNow
      const nextAddr = String(address || '').trim()
      const baseAddr = String(base.address || '').trim()
      const addrChanged = nextAddr !== baseAddr
      const localScope = String(addressScope || '')
      const baseLocal = localScope && localScope === String(base.addressScope || '')
        ? String(base.addressLocal || '')
        : String(detail?.person?.addresses?.[localScope] || '')
      const nextLocal = String(addressLocal || '').trim()
      const localChanged = Boolean(localScope) && nextLocal !== baseLocal.trim()
      let r = { ok: true, message: '' }
      let touched = false
      if (Object.keys(diff).length) {
        r = await quick('persona.edit', { key, patch: diff })
        touched = true
      }
      if (r?.ok !== false) {
        if (addrChanged) {
          await quick('persona.address', { key, scope: '*', value: nextAddr })
          touched = true
        }
        if (localChanged) {
          await quick('persona.address', { key, scope: localScope, value: nextLocal })
          touched = true
        }
      }
      toast(r?.message || (r?.ok === false ? '没存上' : (touched ? '已保存' : '没有改动')), r?.ok === false ? 'err' : 'ok')
      if (r?.ok !== false) {
        setEditForm(null)
        setEditBase(null)
        await openPerson(picked) // 重读详情，刷新四栏
        if (reload) reload()
      }
    } finally { setEditBusy(false) }
  }
  const toggleNoMemory = async (on) => {
    if (!picked) return
    const key = picked.key || picked.name
    const r = await quick('persona.noMemory', { key, enabled: !on })
    toast(r?.message || '已更新', r?.ok === false ? 'err' : 'ok')
    if (r?.ok !== false) { await openPerson(picked); await loadForgetState(); if (reload) reload() }
  }
  /**
   * 归档 / 彻底遗忘：先看影响面、再确认。
   *
   * 为什么不直接调：`hard` 不可恢复（正文抹掉、事实删除），
   * 而用户点按钮时并不知道会动多少条。所以先拿 `/person/forget/plan`
   * 的计数摆在确认框里，看清楚再点。
   */
  const forgetAs = async (mode) => {
    if (!picked) return
    const key = picked.key || picked.name
    setForgetBusy('mode')
    try {
      let plan = null
      try { plan = await get('/person/forget/plan?id=' + encodeURIComponent(key)) } catch { plan = null }
      const tail = plan?.message ? ('\n影响面：' + plan.message) : ''
      const ask = mode === 'hard'
        ? '彻底遗忘不可恢复：日记正文会被抹掉，关于他的事实会被删除。' + tail + '\n\n继续？'
        : '会把这个人当前的状态归档一份快照（留档核对用），然后不再提起他；数据仍然不删，随时可以「恢复记住」。' + tail + '\n\n继续？'
      if (!globalThis.confirm(ask)) return
      const r = await post('/person/forget', { id: key, mode, confirm: mode === 'hard' })
      toast(r?.message || '已处理', r?.ok === false ? 'err' : 'ok')
      if (r?.ok !== false) { await openPerson(picked); await loadForgetState(); if (reload) reload() }
    } finally { setForgetBusy('') }
  }
  const stateWordOf = (at) => {
    if (!at) return '没记过时间'
    const d = (Date.now() - at) / DAY
    return d <= 7 ? '7 天内互动' : d <= 30 ? '30 天内互动' : '久未联系'
  }
  const tagPool = collectTags(profiles)
  const wall = filterPeople(profiles, { q: wallQ, tags: wallTags })
    .filter((p) => {
      if (wallState === 'all') return true
      const d = p.at ? (Date.now() - p.at) / DAY : Infinity
      return wallState === 'idle' ? d > 30 : d <= Number(wallState)
    })
  /**
   * 好感度列（044）：按 openid 归户，与人物墙同一个键。
   *
   * 只放**分数 + 等级 + 趋势 + 最近原因**：因果链（哪天因为什么从几分到几分）
   * 是点开某个人才需要的信息，铺在列表里 200 行读不下去。
   */
  const affRows = aff?.rows || []
  const affMap = (() => {
    const m = new Map()
    for (const r of affRows) m.set(String(r.key || ''), r)
    return m
  })()
  const affOf = (p) => affMap.get(String(p?.key || p?.name || '')) || null
  /** 趋势只用一个箭头：+0（含推不动、手改）一律当持平，不画第二条曲线 */
  const trendOf = (row) => (Number(row?.lastDelta) > 0 ? '↑' : Number(row?.lastDelta) < 0 ? '↓' : '→')
  /**
   * 备注（notes）：主人手写的一段话，**只在这个面板里看得见，不进提示词**。
   *
   * 草稿单独放一个 state、失焦才写盘：边打字边发请求会打断中文输入法，
   * 而且备注是"编辑"不是"累积"，写多少次都该只有一段。
   * `null` = 还没动过，直接显示档案里的原值；切人时清回 null，免得 A 的草稿串到 B。
   */
  const [notesDraft, setNotesDraft] = useState(null)
  const [notesBusy, setNotesBusy] = useState(false)
  const saveNotes = async () => {
    if (!picked || notesDraft === null) return
    const key = picked.key || picked.name
    const before = String(detail?.person?.notes ?? '')
    const v = String(notesDraft).trim()
    /** 没改过（或只是多了空格）就不写盘：每次失焦都存一遍会把 at 刷得没意义 */
    if (v === before) { setNotesDraft(null); return }
    setNotesBusy(true)
    try {
      const r = await quick('persona.edit', { key, patch: { notes: v } })
      toast(r?.message || (r?.ok === false ? '没存上' : '备注已保存'), r?.ok === false ? 'err' : 'ok')
      if (r?.ok !== false) {
        setNotesDraft(null)
        /** 服务端会按码点截到 NOTES_MAX，这里跟着截一次，免得面板显示的和库里不一致 */
        const saved = Array.from(v).slice(0, NOTES_MAX).join('')
        if (detail?.person) setDetail({ ...detail, person: { ...detail.person, notes: saved } })
        if (reload) reload()
      }
    } finally { setNotesBusy(false) }
  }
  /**
   * 人物详情的单调序号：切人比切会话更快、更随意（墙上连点两个人），
   * 先点那个的 `/person` 晚回来就会把后点的人覆盖掉。规则与 `loadSeqRef` 同一套。
   */
  const personSeqRef = useRef(0)
  const openPerson = async (p) => {
    if (!p) return
    /** 同步取号；`setDetail(null)` 是「立刻清屏」，它属于这次点击，不需要判 */
    const seq = ++personSeqRef.current
    setPicked(p)
    setDetail(null)
    setEditForm(null) // 切人必清表单，免得 A 群草稿串到 B 群
    setEditBase(null)
    setNotesDraft(null) // 备注草稿同理
    setMemPage(null)
    setMemBusy(false)
    setDetailBusy(true)
    try {
      const r = await get('/person?key=' + encodeURIComponent(p.key || p.name)
        + '&chatId=' + encodeURIComponent(mem?.chatId || ''))
      if (seq !== personSeqRef.current) return
      if (r?.ok === false) {
        setDetail({ err: r.message || '读不到详情' })
        setMemPage(null)
      } else {
        setDetail(r)
        setMemPage(r?.memories || { list: [], total: 0, hasMore: false, offset: 0, limit: 20 })
      }
    } catch (e) {
      if (seq !== personSeqRef.current) return
      setDetail({ err: e.message })
      setMemPage(null)
    } finally {
      /**
       * `finally` 也要判：迟到的 `finally` 会把后一次的 busy 提前关掉——
       * 表现为「转圈没了，内容还是旧的」的时机错觉。
       */
      if (seq === personSeqRef.current) setDetailBusy(false)
    }
  }
  /** U45 B1：详情「记忆」栏按 offset 追加下一页（只读，不重复不丢） */
  const loadMoreMemories = async () => {
    if (!picked || memBusy) return
    const cur = memPage || detail?.memories
    if (!cur) return
    const offset = (Number(cur.offset) || 0) + (cur.list || []).length
    const limit = Number(cur.limit) || 20
    const key = picked.key || picked.name
    const seq = personSeqRef.current
    setMemBusy(true)
    try {
      const r = await get('/person?key=' + encodeURIComponent(key)
        + '&chatId=' + encodeURIComponent(mem?.chatId || '')
        + '&memLimit=' + limit + '&memOffset=' + offset)
      if (seq !== personSeqRef.current) return
      if (r?.ok === false) { toast(r.message || '加载失败', 'err'); return }
      const next = r?.memories || {}
      setMemPage({
        ...cur,
        list: [...(cur.list || []), ...(next.list || [])],
        total: Number(next.total) >= 0 ? Number(next.total) : cur.total,
        hasMore: next.hasMore === true,
        offset: Number(cur.offset) || 0,
        limit,
        ...(next.truncated || cur.truncated ? { truncated: true } : {}),
      })
    } catch (e) {
      if (seq === personSeqRef.current) toast('加载失败：' + e.message, 'err')
    } finally {
      if (seq === personSeqRef.current) setMemBusy(false)
    }
  }
  const memBlock = memPage || detail?.memories || null
  const memList = Array.isArray(memBlock?.list) ? memBlock.list : []
  /**
   * U45 B2：按记忆重写档案。只覆盖模型字段（印象/性格/说话方式/怎么相处/雷区），
   * 不动备注、标签、称呼、地址；确认后 `POST /person/rebuild`（owner-only）。
   */
  const rebuildProfile = async () => {
    if (!picked || rebuildBusy) return
    const person = detail?.person
    if (!person || person.noMemory) return
    const key = picked.key || picked.name
    const ask = '按记忆重写档案？\n\n只会改模型字段：印象、性格、说话方式、怎么相处、雷区。\n备注、标签、称呼和地址都不会动。'
    if (!globalThis.confirm(ask)) return
    setRebuildBusy(true)
    try {
      const r = await post('/person/rebuild', { key, chatId: mem?.chatId || '' })
      if (r?.ok === false) { toast(r?.message || '重建失败', 'err'); return }
      toast(r?.message || '按记忆重写好了', 'ok')
      await openPerson(picked)
      if (reload) reload()
    } catch (e) {
      toast('重建失败：' + (e?.message || e), 'err')
    } finally { setRebuildBusy(false) }
  }

  if (!mem) return h('div', null,
    h('div', { className: 'roost-empty' }, '读取人物数据…'),
    h('div', { className: 'roost-note' }, '一直停在这儿的话，去「排障」页看看 /memory 有没有报错。'),
    h('button', {
      type: 'button', className: 'roost-btn',
      onClick: () => { if (reload) reload() },
    }, '重试'),
  )

  return h('div', null,
    /** 4.1 人物墙：点人看详情。原来的三节全保留，顺延到 03/04/05 */
    h(Sec, {
      n: '01', title: `人物墙（${wall.length}）`,
      right: h('button', { type: 'button', className: 'roost-btn', onClick: () => reload && reload() }, '刷新'),
    },
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 } },
        h('input', {
          className: 'roost-input', style: { flex: '1 1 200px' },
          placeholder: '搜名字', value: wallQ,
          onChange: (e) => setWallQ(e.target.value),
        }),
        [['all', '全部'], ['7', '7 天内'], ['30', '30 天内'], ['idle', '久未联系']].map(([v, label]) =>
          h('button', {
            key: v, type: 'button',
            className: wallState === v ? 'roost-primary' : 'roost-btn',
            onClick: () => setWallState(v),
          }, label)),
        /** 有任何一个筛选在生效才出现：没筛的时候多一个按钮只会让人以为它在做事 */
        (wallQ || wallTags.length || wallState !== 'all')
          ? h('button', {
              type: 'button', className: 'roost-btn',
              onClick: () => { setWallQ(''); setWallTags([]); setWallState('all') },
            }, '清空筛选')
          : null),
      /**
       * 标签 chips：池子来自档案里**真的存了**的标签（不是预设词表）。
       * 全不选 = 不筛；选中多个 = 命中任一即显示（并集），见 `filterPeople`。
       */
      tagPool.length
        ? h('div', { className: 'ov-filter', style: { marginBottom: 8 } },
            h('span', { className: 'roost-muted', style: { fontSize: 12 } }, '标签'),
            tagPool.map((t) => h('button', {
              key: t, type: 'button', className: 'roost-chip',
              'data-on': wallTags.includes(t) ? '1' : '0',
              onClick: () => setWallTags(wallTags.includes(t)
                ? wallTags.filter((x) => x !== t)
                : [...wallTags, t]),
            }, t)))
        : null,
      wall.length
        ? h('div', { className: 'roost-people-grid' },
            wall.map((p, i) => h('div', {
              key: i, className: 'roost-item',
              style: { cursor: 'pointer', flexDirection: 'column', alignItems: 'stretch', gap: 2,
                borderColor: picked && picked.name === p.name ? 'var(--accent)' : undefined },
              onClick: () => openPerson(p),
            },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8 } },
                h('b', null, p.name || p.key || '(未命名)'),
                h('span', { className: 'd' }, stateWordOf(p.at))),
              h('span', { className: 't', style: { fontSize: 12 } },
                p.impression || p.tips || '还没有印象'),
              /**
               * 好感列（044）：没记过分的人不编一行「好感 60」——
               * 那会让人以为「她被这个人打动了」，实际只是初始值。
               */
              affOf(p)
                ? h('span', { className: 'd', style: { fontSize: 11.5 } },
                    `好感 ${affOf(p).score}（${affOf(p).label}）${trendOf(affOf(p))}`
                    + (affOf(p).lastReason ? ` · ${affOf(p).lastReason}` : ''))
                : null,
            )))
        : h('div', { className: 'roost-empty' },
            profiles.length ? '没有符合条件的人' : '还没写过人物档案。'),
      h('div', { className: 'roost-note', style: { marginTop: 8 } },
        '档案是跨群按 openid 归户的，没有群维度；搜索匹配名字 / 称呼 / 备注，标签筛选可多选（命中任一即算），'
        + '标签池只来自档案里手填过的那些，不造假维度。'),
      /**
       * 2026-11-26：`profiles`（给熟人写小档案）从权限页搬来。
       * 它管的就是这一页展示的东西「要不要自动攒」，放这里才对得上。
       */
      h('div', { style: { marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--line-soft)' } },
        h(FeatureGroup, { feat, quick, toast, reload: reloadCaps, busy, ids: ['profiles'] }),
      ),
    ),

    /** 4.1 详情四栏：档案 / 关系 / 经历 / 记忆，数据与记忆页同源只是按人过滤；只读 */
    h(Sec, { n: '02', title: picked ? `详情：${picked.name || picked.key}` : '详情' },
      !picked
        ? h('div', { className: 'roost-empty' }, '在人物墙里点一个人，看档案 / 关系 / 经历 / 记忆四栏。')
        : detailBusy
          ? h('div', { className: 'roost-empty' }, '读取中…')
          : detail?.err
            ? h('div', { className: 'roost-empty', style: { color: 'var(--bad)' } }, detail.err)
            : !detail
              ? null
              : h('div', null,
                  h('div', { className: 'roost-note', style: { marginBottom: 8 } },
                    '档案可以在这里改（印象/称呼/相处/雷区/标签/备注）；关系与日记的逐条操作仍在「记忆」页。'),
                  h('div', { style: { display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))' } },
                    h('div', null,
                      h('div', { className: 'roost-diag-h' },
                        '档案',
                        h('button', {
                          type: 'button', className: 'roost-btn', style: { marginLeft: 8 },
                          onClick: () => (editForm ? setEditForm(null) : startEdit(detail.person)),
                        }, editForm ? '收起' : '编辑'),
                        detail.person && !detail.person.noMemory
                          ? h('button', {
                              type: 'button', className: 'roost-btn', style: { marginLeft: 6 },
                              disabled: rebuildBusy, onClick: rebuildProfile,
                            }, rebuildBusy ? '重写中…' : '按记忆重写档案')
                          : null,
                      ),
                      editForm
                        ? h('div', null,
                            /**
                             * 称呼（T4）：两栏分开——「通用」写 `addresses['*']`，
                             * 「这个群」写 `addresses[选中的群]`。
                             * 以前只有一个 `alias` 输入框，而且 `render()` 根本不读它，
                             * 填了等于没填；现在两栏都真的进注入，且互不串群。
                             */
                            h('label', { style: { display: 'block', marginBottom: 6, fontSize: 12 } }, '称呼（通用）',
                              h('input', {
                                className: 'roost-input', value: editForm.address || '',
                                placeholder: '你平时怎么叫他',
                                style: { display: 'block', width: '100%', marginTop: 2 },
                                onChange: (e) => setEditForm({ ...editForm, address: e.target.value }),
                              })),
                            h('label', { style: { display: 'block', marginBottom: 6, fontSize: 12 } }, '这个群里的称呼',
                              h('div', { style: { display: 'flex', gap: 4, marginTop: 2 } },
                                h(Dropdown, {
                                  className: 'roost-input',
                                  style: { width: 'auto', padding: '3px 8px', fontSize: 11.5, flex: '0 0 auto' },
                                  value: editForm.addressScope || '',
                                  onChange: (e) => {
                                    const s = e.target.value
                                    setEditForm({
                                      ...editForm,
                                      addressScope: s,
                                      /** 切场景时把该场景已存的值带出来，别让人重打一遍 */
                                      addressLocal: (detail?.person?.addresses?.[s]) || '',
                                    })
                                  },
                                },
                                  h('option', { value: '' }, '（不单独设）'),
                                  (chatProfiles || []).map((c) => h('option', { key: c.chatId, value: c.chatId }, c.name || c.chatId)),
                                ),
                                h('input', {
                                  className: 'roost-input', value: editForm.addressLocal || '',
                                  placeholder: '只在这个群这么叫',
                                  style: { flex: '1 1 auto', minWidth: 0 },
                                  onChange: (e) => setEditForm({ ...editForm, addressLocal: e.target.value }),
                                }),
                              )),
                            ...[
                              ['impression', '印象'],
                              ['persona', '性格'], ['style', '说话方式'],
                              ['tips', '怎么相处'], ['dislikes', '雷区（别踩）'],
                            ].map(([k, label]) => h('label', { key: k, style: { display: 'block', marginBottom: 6, fontSize: 12 } },
                              label,
                              h('input', {
                                className: 'roost-input', value: editForm[k] || '',
                                style: { display: 'block', width: '100%', marginTop: 2 },
                                onChange: (e) => setEditForm({ ...editForm, [k]: e.target.value }),
                              }))),
                            h('div', { style: { fontSize: 12, marginTop: 6 } }, '标签',
                              h('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 4 } },
                                editForm.tags.map((t, i) => h('button', {
                                  key: i, type: 'button', className: 'roost-btn',
                                  onClick: () => setEditForm({ ...editForm, tags: editForm.tags.filter((_, j) => j !== i) }),
                                }, t + ' ×')),
                                ['喜欢', '讨厌'].filter((t) => !editForm.tags.includes(t)).map((t) => h('button', {
                                  key: t, type: 'button', className: 'roost-btn',
                                  onClick: () => setEditForm({
                                    ...editForm,
                                    tags: [...editForm.tags.filter((x) => x !== (t === '喜欢' ? '讨厌' : '喜欢')), t],
                                  }),
                                }, '+ ' + t)),
                              ),
                              h('div', { style: { display: 'flex', gap: 4, marginTop: 4 } },
                                h('input', {
                                  className: 'roost-input', value: editTagInput, placeholder: '自定义标签（回车）',
                                  onChange: (e) => setEditTagInput(e.target.value),
                                  onKeyDown: (e) => {
                                    if (e.key !== 'Enter') return
                                    const t = editTagInput.trim()
                                    if (t && !editForm.tags.includes(t)) setEditForm({ ...editForm, tags: [...editForm.tags, t] })
                                    setEditTagInput('')
                                  },
                                })),
                            ),
                            h('button', {
                              type: 'button', className: 'roost-btn roost-primary', disabled: editBusy,
                              style: { marginTop: 8 }, onClick: saveEdit,
                            }, editBusy ? '保存中…' : '保存'),
                            h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 10, fontSize: 12 } },
                              h('input', {
                                type: 'checkbox', checked: Boolean(detail.person?.noMemory),
                                onChange: (e) => toggleNoMemory(e.target.checked),
                              }),
                              '不再记住这个人（只断链：不再提起他，数据不删，可恢复）'),
                            h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 } },
                              h('button', {
                                type: 'button', className: 'roost-btn', disabled: forgetBusy === 'mode',
                                onClick: () => forgetAs('archive'),
                              }, '归档后遗忘'),
                              h('button', {
                                type: 'button', className: 'roost-btn',
                                style: { color: 'var(--bad)' }, disabled: forgetBusy === 'mode',
                                onClick: () => forgetAs('hard'),
                              }, '彻底遗忘…')),
                          )
                        : h('div', null,
                            detail.person?.impression || detail.person?.tips || detail.person?.dislikes || detail.person?.alias || detail.person?.style || detail.person?.persona || detail.person?.notes || (detail.person?.tags || []).length
                              ? h('div', { className: 'roost-note' },
                                  /**
                                   * 称呼分两档显示：通用（`addresses['*']`，老数据在 `alias`）
                                   * + 各群单独的称呼。别名只作展示——它是"别人怎么叫他"，
                                   * 拿来当自己的称呼就是错的。
                                   */
                                  (() => {
                                    const p = detail.person
                                    const addr = p.addresses && typeof p.addresses === 'object' ? p.addresses : {}
                                    const global = addr['*'] || p.alias || ''
                                    const locals = Object.entries(addr).filter(([s, v]) => s !== '*' && v)
                                    const nicks = Object.values(p.nicknames && typeof p.nicknames === 'object' ? p.nicknames : {})
                                      .flat().filter(Boolean)
                                    return (global ? `称呼：${global}；` : '')
                                      + (locals.length ? `本群称呼：${locals.map(([, v]) => v).join('、')}；` : '')
                                      + (nicks.length ? `别人的叫法：${[...new Set(nicks)].join('、')}；` : '')
                                  })()
                                  + (detail.person.impression || '（没有印象）')
                                  + (detail.person.persona ? `（性格：${detail.person.persona}）` : '')
                                  + (detail.person.style ? `（说话方式：${detail.person.style}）` : '')
                                  + (detail.person.tips ? `（相处：${detail.person.tips}）` : '')
                                  + (detail.person.dislikes ? `（别踩：${detail.person.dislikes}）` : '')
                                  + (detail.person.notes ? `（备注：${detail.person.notes}）` : '')
                                  + ((detail.person.tags || []).length ? ` [${detail.person.tags.join('、')}]` : ''))
                              : h('div', { className: 'roost-empty' }, '档案里还没写过这个人'),
                            detail.person?.noMemory
                              ? h('div', { className: 'roost-note', style: { color: 'var(--bad)' } }, '已标记「不再记住」')
                              : null,
                            /**
                             * 备注：主人自己写的一段话（"这人是我同事，别聊工作"）。
                             *
                             * 失焦才存——边打字边发请求会打断中文输入法；写的是**覆盖值**
                             * 不是累积（服务端 `edit()` 对 notes 直接赋值，不走 accumulate）。
                             * 它**不进提示词**，只是面板里的记事本。
                             */
                            h('div', { style: { marginTop: 10 } },
                              h('div', { style: { fontSize: 12, marginBottom: 2 } }, '备注（只在这里看得见，不进提示词）'),
                              h('textarea', {
                                className: 'roost-input', rows: 4,
                                style: { display: 'block', width: '100%', marginTop: 2, resize: 'vertical', fontSize: 12 },
                                placeholder: '写给自己看的备注，比如「这人是我同事，别聊工作」',
                                value: notesDraft !== null ? notesDraft : (detail.person?.notes || ''),
                                onChange: (e) => setNotesDraft(e.target.value),
                                onBlur: saveNotes,
                                disabled: notesBusy,
                              }),
                              h('div', { className: 'roost-note', style: { margin: '4px 0 0' } },
                                notesBusy ? '保存中…' : `最多 ${NOTES_MAX} 字，改完点别处自动保存`)),
                            ),
                          ),
                    h('div', null,
                      h('div', { className: 'roost-diag-h' }, '关系'),
                      (detail.edges || []).length
                        ? detail.edges.map((e, i) => h('div', { key: i, className: 'roost-note' },
                            `· ${e.src} —${e.rel}→ ${e.dst}${e.chatId ? '（' + e.chatId + '）' : ''}`))
                        : h('div', { className: 'roost-empty' }, '图谱里没有这个人参与的现在成立的关系')),
                    h('div', null,
                      h('div', { className: 'roost-diag-h' }, '经历（本会话说过的）'),
                      (detail.said || []).length
                        ? detail.said.map((s, i) => h('div', { key: i, className: 'roost-note' },
                            '· ' + (s.at ? shortTime(s.at) : '') + ' ' + s.text))
                        : h('div', { className: 'roost-empty' },
                            '当前会话里没归到这个人名下的发言（跨会话聚合等数据模型支持了再补）')),
                    h('div', null,
                      h('div', { className: 'roost-diag-h' }, '记忆（关于这个人）'),
                      /**
                       * U45 B1：「关于此人的记忆」分页块（`detail.memories`）。
                       * 首屏来自详情；hasMore 时出「加载更多」按 offset 追加。
                       * 不改 01–06 节号，也不新增 HTTP 路由。
                       */
                      h('div', { className: 'roost-note', style: { marginTop: 0 } },
                        `共 ${Number(memBlock?.total) || 0} 条`
                        + (memBlock?.truncated ? '（日记只扫到最近 5000 条，可能不全）' : '')),
                      memList.length
                        ? memList.map((m, i) => h('div', { key: i, className: 'roost-note' },
                            '· ' + (m.at ? shortTime(m.at) : '') + (m.kind === 'fact' ? ' [事实] ' : ' ') + m.text))
                        : h('div', { className: 'roost-empty' }, '还没有关于这个人的记忆'),
                      memBlock?.hasMore
                        ? h('button', {
                            type: 'button', className: 'roost-btn', style: { marginTop: 6 },
                            disabled: memBusy, onClick: loadMoreMemories,
                          }, memBusy ? '加载中…' : '加载更多')
                        : null,
                      (detail.mentions || []).length
                        ? h('div', { style: { marginTop: 8 } },
                            h('div', { className: 'roost-note', style: { margin: '0 0 2px', fontSize: 12 } }, '提到这个人的日记'),
                            detail.mentions.map((m, i) => h('div', { key: i, className: 'roost-note' },
                              '· ' + (m.at ? shortTime(m.at) : '') + ` [${m.level || ''}] ` + m.text
                              + (m.why ? `（${m.why}）` : ''))))
                        : null))),
    ),

    /**
     * F2 B2：后台任务小卡（列表/进度/取消/通知态）。
     * 206（F2 B3b）：底部追加 DSH 后台作业只读区（来源 DSH、状态/时间/通知态，
     * 无取消按钮）；`dshJobs.enabled=false` 且无历史时隐藏。
     * 不新增页签、不引组件库；沿用人物页既有 Sec/roost-item 样式。
     */
    h(Sec, { title: '后台任务', right: h('button', {
      type: 'button', className: 'roost-btn', disabled: bgBusy, onClick: loadBgTasks,
    }, bgBusy ? '…' : '刷新') },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '后台任务由队列串行执行；这里只看最近 20 条，运行/排队中可取消，',
        '完成回执走主人私聊（已发送 / 审核中 / 未送达）。'),
      h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 } },
        h('button', { type: 'button', className: 'roost-btn', disabled: bgBusy, onClick: loadBgTasks }, '看后台任务')),
      bgErr ? h('div', { className: 'roost-note', style: { color: 'var(--bad)' } }, bgErr) : null,
      bgTasks?.enabled === false
        ? h('div', { className: 'roost-note', style: { marginBottom: 6 } },
            '后台任务未开启（在配置 background.enabled 打开后才入队；下面是历史记录）')
        : null,
      !bgTasks
        ? h('div', { className: 'roost-muted', style: { fontSize: 11 } }, '点「看后台任务」拉列表')
        : (bgTasks.tasks || []).length
          ? h('div', {}, (bgTasks.tasks || []).map((t) => h('div', {
              key: t.id, className: 'roost-item',
              style: { marginBottom: 4, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' },
            },
            h('span', { className: 't' }, String(t.label || t.kind || '后台任务')),
            h('span', { className: 'd roost-tl-chip' }, BG_STATUS_TEXT[t.status] || String(t.status || '')),
            h('span', { className: 'roost-muted', style: { fontSize: 10.5 } }, String(t.id || '')),
            t.progress && (t.status === 'running' || t.status === 'queued')
              ? h('span', { className: 'roost-muted', style: { fontSize: 11 } },
                  `进度 ${Number(t.progress.done) || 0}/${Number(t.progress.total) || 0}${t.progress.text ? ` · ${t.progress.text}` : ''}`)
              : null,
            t.result?.summary
              ? h('span', { className: 'roost-muted', style: { fontSize: 11 } }, String(t.result.summary).slice(0, 100))
              : null,
            t.error?.message
              ? h('span', { className: 'roost-muted', style: { fontSize: 11, color: 'var(--bad)' } }, String(t.error.message).slice(0, 100))
              : null,
            (t.status === 'done' || t.status === 'failed')
              ? h('span', { className: 'roost-muted', style: { fontSize: 11 } },
                  `通知：${BG_NOTIFY_TEXT[t.notify?.state] || '未发送'}`)
              : null,
            t.finishedAt || t.createdAt
              ? h('span', { className: 'roost-muted', style: { fontSize: 10.5 } },
                  new Date(Number(t.finishedAt || t.createdAt)).toLocaleString('zh-CN'))
              : null,
            (t.status === 'queued' || t.status === 'running')
              ? h('button', {
                  type: 'button', className: 'roost-btn', disabled: bgBusy,
                  onClick: () => cancelBgTask(t.id),
                }, '取消')
              : null,
          )))
          : h('div', { className: 'roost-empty' }, '还没有后台任务'),
      bgTasks?.dshJobs && (bgTasks.dshJobs.enabled === true || (bgTasks.dshJobs.rows || []).length > 0)
        ? h('div', { style: { marginTop: 10 } },
            h('div', { className: 'roost-note', style: { marginBottom: 6 } },
              'DSH 后台作业镜像（来源 DSH · 只读终态历史 · 不可在此取消'
              + (bgTasks.dshJobs.enabled === true ? ' · 桥接已启用' : ' · 桥接未开启（background.dshJobs=false）')
              + '）：回执仅主人私聊。'),
            (bgTasks.dshJobs.rows || []).length
              ? h('div', {}, (bgTasks.dshJobs.rows || []).map((j) => h('div', {
                  key: 'dsh-' + String(j.id || ''),
                  className: 'roost-item',
                  style: { marginBottom: 4, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' },
                },
                h('span', { className: 'd roost-tl-chip' }, 'DSH'),
                h('span', { className: 't' }, String(j.label || j.kind || '后台作业')),
                h('span', { className: 'd roost-tl-chip' }, BG_STATUS_TEXT[j.status] || String(j.status || '')),
                h('span', { className: 'roost-muted', style: { fontSize: 10.5 } }, String(j.id || '').slice(0, 80)),
                j.detail
                  ? h('span', { className: 'roost-muted', style: { fontSize: 11 } }, String(j.detail).slice(0, 120))
                  : null,
                j.notify?.state
                  ? h('span', { className: 'roost-muted', style: { fontSize: 11 } },
                      `通知：${BG_NOTIFY_TEXT[j.notify.state] || String(j.notify.state)}`)
                  : null,
                j.finishedAt || j.startedAt
                  ? h('span', { className: 'roost-muted', style: { fontSize: 10.5 } },
                      new Date(Number(j.finishedAt || j.startedAt)).toLocaleString('zh-CN'))
                  : null,
              )))
              : h('div', { className: 'roost-muted', style: { fontSize: 11 } }, '还没有 DSH 后台作业记录'),
          )
        : null,
    ),

    h(Sec, {
      n: '03', title: `熟人小档案（${profiles.length}）`,
      right: h('button', { type: 'button', className: 'roost-btn', onClick: () => reload && reload() }, '刷新'),
    },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '每天凌晨从聊天里攒一小段印象和相处建议，跨群共用；同一天里不改提示词。开关关着也能在这儿查看和清空已有的。'),
      profiles.length
        ? h('div', { style: { display: 'grid', gap: 4, marginBottom: 8 } },
            profiles.map((p, i) => h('div', { key: i, className: 'roost-note' },
              '· ' + p.name + '：' + (p.impression || '') + (p.tips ? `（相处：${p.tips}）` : '') + (p.dislikes ? `（别踩：${p.dislikes}）` : ''))))
        : h('div', { className: 'roost-empty', style: { marginBottom: 8 } }, '还没写过人物档案。'),
      h(ConfirmLink, {
        label: '清空人物档案', confirmLabel: '确认清空档案', disabled: busy,
        onConfirm: async () => {
          const r = await quick('profiles.clear')
          toast(r.message || '清了')
          reload()
        },
      }),
    ),

    h(Sec, { n: '04', title: '她知道的关系' },
      gp?.stats?.enabled === false
        ? h('div', { className: 'roost-empty' }, '图谱没启用（当前 Node 没有 node:sqlite）')
        : h('div', null,
            gp?.stats
              ? h('div', { className: 'roost-muted', style: { fontSize: 12, marginBottom: 6 } },
                  `${gp.stats.entities} 个实体 · ${gp.stats.edges} 条现在成立 · ${gp.stats.ended || 0} 条已结束 · ${gp.stats.episodes} 段原始记录`)
              : null,
            (gp?.edges || []).length
              ? h('div', { className: 'roost-list' },
                  /**
                   * 2026-11-13：关系图不再单独画。人物 / 实体 / 关系连线
                   * 都并进「记忆」页那张记忆星图了，这里只保留文字清单——
                   * 同一个关系画两遍，用户得先判断在哪页看才算数。
                   */
                  gp.edges.slice(0, 12).map((e) => h('div', { key: e.id, className: 'roost-item' },
                    h('span', { className: 't' }, `${e.src} —${e.rel}→ ${e.dst}`),
                    h('span', { className: 'd' }, dayOf(e.from)),
                  )))
              : h('div', { className: 'roost-empty' }, '还没有关系。聊得多了巩固时会自己抽出来。'),
            (gp?.edges || []).length > 12
              ? h('div', { className: 'roost-note' }, `只列前 12 条，共 ${gp.edges.length} 条；完整清单在「记忆」页。`)
              : null,
            h('div', { className: 'roost-note' },
              '这里只读。删关系、撤销「不要再记」、看以前成立过的，都在「记忆」页。',
              h('button', {
                type: 'button', className: 'roost-btn', style: { marginLeft: 8 },
                onClick: goMemory,
              }, '去记忆页管理')),
          ),
    ),

    h(Sec, {
      n: '05', title: `她最近做过的事（${events.length}）`,
      right: h('button', { type: 'button', className: 'roost-btn', onClick: () => reload && reload() }, '刷新'),
    },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '只记动作、不记说过的话；24 小时后自动删。开关关着也能在这儿查看和清空已有的。'),
      events.length
        ? h('div', { style: { display: 'grid', gap: 4, marginBottom: 8 } },
            events.map((e, i) => h('div', { key: i, className: 'roost-note' },
              '· ' + shortTime(e.at) + ' ' + e.where + ' ' + e.label + (e.count > 1 ? `（${e.count} 次）` : ''))))
        : h('div', { className: 'roost-empty', style: { marginBottom: 8 } }, '最近没记下什么。'),
      h(ConfirmLink, {
        label: '清空这些经历', confirmLabel: '确认清空经历', disabled: busy,
        onConfirm: async () => {
          const r = await quick('events.clear')
          toast(r.message || '清了')
          reload()
        },
      }),
    ),

    /**
     * 好感度（044）：放在 03/04/05 之后、遗忘之前，但**不编号**——
     * 人物页 01–06 的编号被 `client-render.test.js` 钉死，插一节会把它改红；
     * 群印象那张总览卡也是同一个理由走无编号（见上一条注释）。
     */
    h(Sec, {
      title: `好感度（${affRows.length} 人）`,
      right: h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
        h('span', { className: 'roost-note', style: { margin: 0 } }, decayInfoText()),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: affBusy === 'export',
          onClick: exportAffinity,
        }, affBusy === 'export' ? '导出中…' : '导出好感度'),
        h('button', {
          type: 'button', className: 'roost-btn', disabled: affBusy === 'decay',
          onClick: async () => {
            setAffBusy('decay')
            try {
              const r = await post('/affinity/decay', { force: true })
              toast(r?.ok === false ? (r.message || '没跑成') : `衰减完成：动了 ${r?.changed ?? 0} 人`,
                r?.ok === false ? 'err' : 'ok')
              await loadAffinity()
            } finally { setAffBusy('') }
          },
        }, affBusy === 'decay' ? '衰减中…' : '立即衰减')),
    },
      h('div', { className: 'roost-note', style: { marginTop: 0 } },
        '她是**分别**记得每个人的：模型写 `<<affinity: +2 原因>>` 才动分，下一轮把分数注进提示词。'
        + '分数只是内部量，模型读的是「等级」。'),
      /**
       * 观测（044 §3.7）：治「模型不写标签」。没有这一句，
       * 「一直没变」到底是模型没写、还是写了没认出来，谁也说不清。
       */
      aff?.diag
        ? h('div', { className: 'roost-note', style: { margin: 0 } },
            `最近 ${aff.diag.turns ?? 0} 轮：${aff.diag.withTag ?? 0} 轮带标签 / ${aff.diag.noTag ?? 0} 轮没有`
            + (aff.diag.budgetRejected ? ` · 预算拒了 ${aff.diag.budgetRejected} 次` : '')
            + (aff.diag.lastRaw ? ` · 最近一次没认出来：「${aff.diag.lastRaw}」` : ''),
            h('button', {
              type: 'button', className: 'roost-btn', style: { marginLeft: 8 },
              onClick: async () => {
                /** 观测是**进程内**的计数，跟列表不是同一份数据，所以单独刷 */
                try {
                  const d = await get('/affinity/diag')
                  if (d?.ok) setAff({ ...(aff || {}), diag: d })
                } catch { /* 刷不动就保留上一次的读数 */ }
              },
            }, '刷新观测'))
        : null,
      affRows.length
        ? h('div', { className: 'roost-list', style: { marginTop: 8 } },
            h('div', { className: 'roost-item', style: { fontSize: 11.5, opacity: 0.75 } },
              h('span', { className: 't' }, '人'),
              h('span', { className: 'd' }, '分数 / 等级'),
              h('span', { className: 'd' }, '最近原因')),
            affRows.map((r) => h('div', {
              key: r.key, className: 'roost-item',
              style: { alignItems: 'center', justifyContent: 'space-between' },
            },
              h('span', { className: 't', style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, r.key),
              h('span', { className: 'd' }, `${r.score} · ${r.label}${trendOf(r)}`),
              h('span', { className: 'd', style: { flex: '1 1 auto', textAlign: 'right' } },
                r.lastReason || '（没写原因）'),
              h('button', {
                type: 'button', className: 'roost-btn', style: { marginLeft: 6 },
                disabled: affBusy === 'one',
                onClick: () => openAff(r.key),
              }, '详情'),
            )))
        : h('div', { className: 'roost-empty', style: { marginTop: 8 } },
            '还没有好感记录。模型在回复里写 `<<affinity: +2 被夸了>>` 才会记分。'),
      /**
       * 因果链 + 手改 + 清零（点「详情」才展开）。
       * 因果链是「哪天 · 从几分到几分（变了多少）· 为什么 · 在哪个会话」——
       * 这是「她为什么对这个人这样」唯一的证据链。
       */
      affPick
        ? affPick.err
          ? h('div', { className: 'roost-empty', style: { color: 'var(--bad)' } }, affPick.err)
          : h('div', { style: { marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--line-soft)' } },
              h('div', { className: 'roost-diag-h' },
                `因果链：${affPick.key}（${affPick.score} · ${affPick.label}，共 ${affPick.hits || 0} 次）`),
              (affPick.events || []).length
                ? h('div', { style: { display: 'grid', gap: 3 } },
                    affPick.events.slice(-30).reverse().map((e, i) => h('div', {
                      key: i, className: 'roost-note', style: { margin: 0, fontSize: 12 },
                    },
                      `${shortTime(e.at)} · ${e.from}→${e.to}（${e.delta > 0 ? '+' : ''}${e.delta}）`
                      + ` · ${e.reason || '没写原因'}${e.chatId ? ` · 会话 ${e.chatId}` : ''}`)))
                : h('div', { className: 'roost-empty' }, '还没有变动记录。'),
              h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' } },
                h('span', { style: { fontSize: 12 } }, '手改分数'),
                h('input', {
                  className: 'roost-input', type: 'number', min: -100, max: 100,
                  style: { width: 90 }, value: affDraft ?? '',
                  onChange: (e) => setAffDraft(e.target.value),
                }),
                h('button', {
                  type: 'button', className: 'roost-btn roost-primary', disabled: affBusy === 'set',
                  onClick: async () => {
                    setAffBusy('set')
                    try {
                      const r = await post('/affinity/set', {
                        key: affPick.key, score: Number(affDraft), reason: '面板手改',
                      })
                      /** 回显的是**夹取后**的值（填 500 → 100），别把 500 显示回去 */
                      toast(r?.ok === false ? (r.message || '没改上') : `已改成 ${r?.to}（${r?.label}）`,
                        r?.ok === false ? 'err' : 'ok')
                      await loadAffinity()
                      await openAff(affPick.key)
                    } finally { setAffBusy('') }
                  },
                }, '保存'),
                h('button', {
                  type: 'button', className: 'roost-btn', style: { color: 'var(--bad)' },
                  disabled: affBusy === 'clear',
                  onClick: async () => {
                    setAffBusy('clear')
                    try {
                      const r = await post('/affinity/clear', { key: affPick.key })
                      toast(r?.ok === false ? '没清掉' : `已清零 ${affPick.key}`, r?.ok === false ? 'err' : 'ok')
                      setAffPick(null)
                      setAffDraft(null)
                      await loadAffinity()
                    } finally { setAffBusy('') }
                  },
                }, '清零此人')),
            )
        : null,
      /** 清空全部：二次确认（不可恢复，而且一次动 200 人） */
      affRows.length
        ? h('div', { style: { marginTop: 8 } },
            h(ConfirmLink, {
              label: '清空全部好感度', confirmLabel: '确认清空全部', disabled: affBusy === 'clearall',
              onConfirm: async () => {
                setAffBusy('clearall')
                try {
                  const r = await post('/affinity/clear', {})
                  toast(r?.ok === false ? '没清掉' : '已清空', r?.ok === false ? 'err' : 'ok')
                  setAffPick(null); setAffDraft(null)
                  await loadAffinity()
                } finally { setAffBusy('') }
              },
            }))
        : null,
    ),

    /** 阶段6：群印象用无编号总览卡（人物页 01–05 编号被测试钉死，不插节） */
    h(Sec, { title: `群印象（${chatProfiles.length}）` },
      h('div', { className: 'roost-note', style: { marginTop: 0 } },
        '她对每个群的印象：气氛、常聊什么、整体印象。自动整理会顺带生成（对话中自动整理开启时由对话中整理/补漏写，关闭时由凌晨巩固写）；手改过的栏会锁定，自动生成不再覆盖；清空该栏或点「交还自动生成」即可恢复自动更新。注入默认关闭；开启后每轮会多带一小段群印象，在配置 memory.chatImpressionInject 打开。可按群设置自动整理开关（跟随全局 / 开启 / 关闭）；「开启」仅表示本群不单独关闭，全局自动整理/群印象关闭时仍不生成；清空只清该群三栏、保留空行，不动记忆本体。'),
      chatProfiles.length
        ? h('div', { style: { display: 'grid', gap: 8 } },
            chatProfiles.map((c) => {
              const locked: string[] = Array.isArray(c.ownerFields) ? c.ownerFields : []
              const isEmpty = !String(c.vibe || '').trim() && !String(c.topics || '').trim() && !String(c.impression || '').trim()
              const autoVal = c.autoUpdate === true ? 'true' : c.autoUpdate === false ? 'false' : 'default'
              const autoDisabled = c.autoUpdate === false
              return h('div', { key: c.chatId, className: 'roost-item' },
                h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
                  h('b', null, c.name || c.chatId),
                  isEmpty
                    ? h('div', { className: 'roost-note', style: { margin: 0 } }, '（已清空）')
                    : h('div', { className: 'roost-note', style: { margin: 0 } },
                        ...[['vibe', '气氛'], ['topics', '常聊'], ['impression', '印象']].map(([k, label]) =>
                          h('span', { key: k, style: { marginRight: 8 } },
                            `${label}：${c[k] || '（还没写）'}`,
                            h('span', { style: { marginLeft: 4, fontSize: 11, opacity: 0.75 } },
                              locked.includes(k) ? '［手改锁定］' : '［自动］')))),
                  h('div', { className: 'roost-note', style: { margin: '4px 0 0', display: 'flex', alignItems: 'center', gap: 4 } },
                    h('span', null, '自动整理：'),
                    h(Dropdown, {
                      value: autoVal,
                      onChange: async (e) => {
                        const v = String(e?.target?.value ?? 'default')
                        const autoUpdate = v === 'true' ? true : v === 'false' ? false : null
                        try {
                          const r = await quick('chatprofile.save', { chatId: c.chatId, autoUpdate })
                          toast(r?.message || '已保存', r?.ok === false ? 'err' : 'ok')
                          if (r?.ok !== false) reload && reload()
                        } catch (err) { toast('保存失败：' + err.message, 'err') }
                      },
                      style: { fontSize: 12 },
                    },
                      h('option', { value: 'default' }, '跟随全局'),
                      h('option', { value: 'true' }, '开启'),
                      h('option', { value: 'false' }, '关闭'),
                    )),
                  chatEditId === c.chatId
                    ? h('div', null,
                        h('div', { className: 'roost-note', style: { margin: '4px 0 0' } },
                          '手改后锁定，清空该栏交还自动。'),
                        ...[['vibe', '气氛'], ['topics', '常聊什么'], ['impression', '印象']].map(([k, label]) => h('label', {
                          key: k, style: { display: 'block', marginTop: 4, fontSize: 12 },
                        }, label + (locked.includes(k) ? '（手改锁定）' : '（自动）'),
                          h('input', {
                            className: 'roost-input', value: chatEditForm?.[k] || '',
                            style: { display: 'block', width: '100%', marginTop: 2 },
                            onChange: (e) => setChatEditForm({ ...chatEditForm, [k]: e.target.value }),
                          }))),
                        h('button', {
                          type: 'button', className: 'roost-btn roost-primary', disabled: chatEditBusy, style: { marginTop: 6 },
                          onClick: () => saveChatProfile(c.chatId),
                        }, chatEditBusy ? '保存中…' : '保存'),
                        h('button', {
                          type: 'button', className: 'roost-btn', style: { marginLeft: 6 },
                          onClick: () => { setChatEditId(''); setChatEditForm(null) },
                        }, '取消'),
                        h(ChatClearConfirm, {
                          label: '清空这个群的印象', confirmLabel: '确认清空',
                          autoDisabled,
                          onConfirm: async ({ disableAuto }) => {
                            const r = await quick('chatprofile.clear', { chatId: c.chatId, disableAuto: disableAuto === true })
                            toast(r?.ok === false ? ('没清掉：' + (r?.message || '请稍后再试')) : (r?.message || '清了'))
                            setChatEditId(''); setChatEditForm(null); reload && reload()
                          },
                        }),
                      )
                    : null,
                ),
                h('button', {
                  type: 'button', className: 'roost-btn',
                  onClick: () => {
                    if (chatEditId === c.chatId) { setChatEditId(''); setChatEditForm(null) }
                    else { setChatEditId(c.chatId); setChatEditForm({ vibe: c.vibe || '', topics: c.topics || '', impression: c.impression || '' }) }
                  },
                }, chatEditId === c.chatId ? '收起' : '编辑'),
                locked.length
                  ? h('button', {
                      type: 'button', className: 'roost-btn', disabled: chatUnlockBusy === c.chatId,
                      style: { marginLeft: 6 },
                      onClick: async () => {
                        setChatUnlockBusy(c.chatId)
                        try {
                          const r = await quick('chatprofile.unlock', { chatId: c.chatId })
                          toast(r?.message || '已交还自动生成', r?.ok === false ? 'err' : 'ok')
                          if (r?.ok !== false) reload && reload()
                        } finally { setChatUnlockBusy('') }
                      },
                    }, chatUnlockBusy === c.chatId ? '处理中…' : '交还自动生成')
                  : null,
              )
            }))
        : h('div', { className: 'roost-empty' }, '还没写下群印象。'),
    ),

    /**
     * 遗忘与身份别名（2026-11-27）。
     *
     * 为什么单独一节、而不是塞进人物详情的一个勾选框：遗忘是**跨模块**
     * 动作（身份 / 日记 / 事实 / 档案 / 图谱），点一下到底动了多少东西
     * 必须能看见；而且「待确认的别名」不属于任何一个人，是全局队列。
     */
    h(Sec, { n: '06', title: '遗忘与身份别名' },
      h('div', { className: 'roost-note', style: { marginBottom: 8 } },
        '默认「不再记住」只断链：不再提起他、不参与回忆，但数据一个字都不删，随时可恢复。'),
      h('div', { className: 'roost-diag-h' }, '已遗忘的人'),
      (forgotten?.items || []).length
        ? (forgotten.items).map((p) => h('div', {
            key: p.id, className: 'roost-item',
            style: { alignItems: 'center', justifyContent: 'space-between' },
          },
            h('span', null,
              (p.names || []).join('、') || p.id,
              h('span', { className: 'd' }, p.at ? ' ' + shortTime(p.at) : '')),
            h('button', {
              type: 'button', className: 'roost-btn', disabled: forgetBusy === p.id,
              onClick: async () => {
                setForgetBusy(p.id)
                try {
                  const r = await post('/person/forget/restore', { id: p.id })
                  toast(r?.message || '已恢复', r?.ok === false ? 'err' : 'ok')
                  await loadForgetState()
                  if (reload) reload()
                } finally { setForgetBusy('') }
              },
            }, '恢复记住')))
        : h('div', { className: 'roost-empty' }, '还没有人被遗忘。'),
      h('div', { className: 'roost-diag-h', style: { marginTop: 12 } }, '最近归档'),
      (forgotten?.archived || []).length
        ? (forgotten.archived).map((a, i) => h('div', {
            key: 'ar' + i, className: 'roost-note',
          }, '· ' + (a.id || '') + '　' + (a.at ? shortTime(a.at) : '')
            + '　档案 ' + (a.hasProfile ? 1 : 0) + ' 条 / 事实 ' + (a.facts || 0) + ' 条'))
        : h('div', { className: 'roost-empty' }, '还没有归档。归档只留一份快照（可导出核对），不会删数据。'),
      h('div', { className: 'roost-diag-h', style: { marginTop: 12 } }, '待确认的别名（模型猜的「显示名 ≈ QQ」，确认后才用于清理老数据）'),
      (aliasQueue || []).length
        ? (aliasQueue).map((a) => h('div', {
            key: a.alias + '|' + a.person, className: 'roost-item',
            style: { alignItems: 'center', justifyContent: 'space-between' },
          },
            h('span', null, a.alias + ' → ' + a.person,
              h('span', { className: 'd' }, ' 提到 ' + a.hits + ' 次')),
            h('span', null,
              h('button', {
                type: 'button', className: 'roost-btn roost-primary',
                onClick: async () => {
                  const r = await post('/person/alias/confirm', { alias: a.alias, person: a.person })
                  toast(r?.message || '已确认', r?.ok === false ? 'err' : 'ok')
                  await loadForgetState()
                },
              }, '确认'),
              h('button', {
                type: 'button', className: 'roost-btn', style: { marginLeft: 6 },
                onClick: async () => {
                  await post('/person/alias/ignore', { alias: a.alias, person: a.person })
                  await loadForgetState()
                },
              }, '忽略'))))
        : h('div', { className: 'roost-empty' },
            '没有待确认的别名。老数据的显示名不会被自动猜成某个人——猜错等于删错人。'),
      h('div', { style: { marginTop: 10 } },
        h('button', {
          type: 'button', className: 'roost-btn', disabled: forgetBusy === 'backfill',
          onClick: async () => {
            setForgetBusy('backfill')
            try {
              const r = await post('/person/alias/backfill', {})
              toast(r?.message || '已补归属', r?.ok === false ? 'err' : 'ok')
            } finally { setForgetBusy('') }
          },
        }, '用已确认别名补旧数据归属')),
    ),

    /** 事实 / 日记 / 召回记录仍只在记忆页：那是「记了什么」，不是「记得谁」 */
    h('div', { className: 'roost-note' },
      '事实、日记、召回记录、导入旧版记忆和清空，都还在「记忆」页；这一页只放「她记得哪些人」。',
      h('button', {
        type: 'button', className: 'roost-btn', style: { marginLeft: 8 },
        onClick: goMemory,
      }, '去记忆页'),
    ),
  )
}

export { PeopleTab, collectTags, filterPeople }
