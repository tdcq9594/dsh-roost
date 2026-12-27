import { h, useEffect, useRef, useState } from './runtime.mjs'
import { post } from './requests.mjs'
import { Dropdown } from './controls.mjs'

/**
 * 人物页：记忆页里那三块（熟人档案 / 关系 / 经历）原先夹在
 * 「04 从旧版导入」和「05 召回记录」中间，既没编号也不是 Sec，
 * 一屏看过去像页面少渲染了一截。现在给它们一个正门。
 *
 * **记忆页那三块原地保留**（2.3 是并列入口，不是搬家）。
 * 数据仍是同一份 /memory 快照，不新开接口、不复制状态：
 * 两页看到的是同一批 profiles / graph / events，任一边改了都刷新同一处。
 *
 * 关系这里只做**只读概览**。删关系 / 撤销屏蔽 / 标结束仍在记忆页——
 * 同一个写操作摆两个地方，用户得先判断在哪页动手才算数（§0.5 A10 的教训）。
 */
/* ---------------- 记忆星图（2D / 3D） ---------------- */

/**
 * 2026-11-13：关系图不再单独做，全部并进这一张记忆星图。
 *
 * 参照 aurabot-beta `client.js:5137 smDraw` 的 3D 透视投影
 * （yaw/pitch 旋转 → 透视除法 → depth 裁剪 → 近大远小），
 * 但**数据全用我们 `/memory` 快照里真实有的字段**：
 *
 *   · 跨群事实 / 本会话事实 / 已被取代的事实（factsDetail）
 *   · 重要日记片段（journal.top）
 *   · 人物与实体（graph.entities）+ 关系连线（graph.edges）
 *   · 熟人档案（profiles）
 *
 * 不造 aurabot 那套 tier / cluster / importance / brightness 字段——
 * 我们没有层级、没有手动重要度，凭空生成就是"面板在撒谎"。
 * 亮度只由**真实存在的**权重 × 时间衰减算出来（和 memory.js 的
 * `scoreOfFact` 同一条公式：w × 0.5^(age/40天)），位置按上面六种
 * 真实来源分星团。
 *
 * 2D / 3D 是同一批星、同一份筛选，只是投影函数不同：
 *   · 3D：透视 + 自动旋转 + 拖拽转视角 + 景深（功能完整版）
 *   · 2D：正交 + 拖拽平移 + 标签避让（轻量版，低配机器也不卡）
 * 自动旋转、景深、星团光环这些**只在 3D 有意义**的开关，就在 2D
 * 下禁用并写明原因，不做个假动画糊弄。
 */
const STAR_GROUPS = [
  { id: 'global', label: '跨群事实', color: '#7fd1ff' },
  { id: 'chat', label: '本会话', color: '#9d8bff' },
  { id: 'entity', label: '人物与实体', color: '#5ce1b0' },
  { id: 'episode', label: '重要片段', color: '#ffc46b' },
  { id: 'profile', label: '熟人档案', color: '#ff8fb1' },
  { id: 'history', label: '已被取代', color: '#8a93a8' },
]
const STAR_DAY = 86_400_000
const STAR_HALF_LIFE = 40
const STAR_R = 240

/** 和 src/memory.js:64 scoreOfFact 同一条公式；前端只用来画亮度，不参与淘汰 */
function starScoreOf({ w = 1, at = 0, until = 0, score }: any = {}, now = Date.now()) {
  if (Number.isFinite(score)) return Math.max(0.01, Number(score))
  const days = at ? Math.max(0, (now - at) / STAR_DAY) : 0
  const base = (Number(w) > 0 ? Number(w) : 1) * 0.5 ** (days / STAR_HALF_LIFE)
  return until ? base * 0.35 : base
}

/**
 * `/memory` 快照 → 星图数据（纯函数，导出给测试）。
 *
 * 坐标是确定性的：星团中心按圆周均布，团内用黄金角球面撒点，
 * 不用 Math.random —— 同一份数据每次画出同一片星空。
 */
function buildStarMap(mem, { now = Date.now(), radius = STAR_R } = {}) {
  const raw = []
  const push = (o) => { if (o && String(o.text || '').trim()) raw.push(o) }
  const factsOf = (scope) => (Array.isArray(mem?.factsDetail?.[scope]) ? mem.factsDetail[scope] : [])
  for (const [scope, group] of [['global', 'global'], ['chat', 'chat']]) {
    factsOf(scope).forEach((f, i) => {
      /** 被取代（until）和主动归档（archivedAt）都算「已被取代」那一团 */
      const archived = Number(f.until) > 0 || Number(f.archivedAt) > 0;
      push({
        id: `${group}:${i}`,
        factId: String(f.id || ''),
        scope,
        text: String(f.text || ''),
        group: archived ? 'history' : group,
        w: Number(f.w) || 1,
        at: Number(f.at) || 0,
        until: Number(f.until) || 0,
        src: f.src || null,
        kind: 'fact',
        /** 数据扩展后的真实字段；老库没有就给默认 */
        tier: String(f.tier || 'long'),
        pin: Number(f.pin) || 0,
        archivedAt: Number(f.archivedAt) || 0,
        reviewedAt: Number(f.reviewedAt) || 0,
        /**
         * 4a：两个来源分开带过去。
         *   hitDays     —— 模型真的在回复里引用过（G8 记账，真检索信号）
         *   reviewCount —— 用户自己点过几次复习
         * 合成一个数就回到了「同名不同物」那个坑，详情里必须分两处显示。
         */
        hitDays: Number(f.hitDays) || 0,
        reviewCount: Number(f.reviewCount) || 0,
        lastReviewAt: Number(f.lastReviewAt) || 0,
        /** 证据演化（阶段1 算好的）：星点详情里展示趋势与出处，别让它在 UI 层丢掉 */
        trend: String(f.trend || ''),
        confidence: Number.isFinite(Number(f.confidence)) ? Number(f.confidence) : 1,
        evidence: Array.isArray(f.evidence) ? f.evidence : [],
        /** 亮度直接用后端算好的（w×30 天半衰期 + pin + 复习 + 层级），不再前端另算一套 */
        trueBrightness: Number(f.brightness) > 0 ? Number(f.brightness) : 0,
      });
    })
  }
  for (const [i, t] of (Array.isArray(mem?.journal?.top) ? mem.journal.top : []).entries()) {
    push({
      id: `episode:${i}`,
      /** 日记行 id：详情里「作废这条」要用它 */
      journalId: String(t.id || ''),
      text: String(t.text || ''),
      group: 'episode',
      w: 1,
      at: Number(t.at) || 0,
      score: Number(t.score) || 0,
      accessed: Number(t.accessed) || 0,
      kind: 'episode',
    })
  }
  for (const [i, e] of (Array.isArray(mem?.graph?.entities) ? mem.graph.entities : []).entries()) {
    push({
      id: `entity:${i}`,
      entityId: Number(e.id) || 0,
      text: String(e.name || ''),
      group: 'entity',
      w: 1,
      at: Number(e.lastSeen) || 0,
      kind: 'entity',
      /** 关系连线要用名字找星，见下面的 links */
      name: String(e.name || ''),
    })
  }
  for (const [i, p] of (Array.isArray(mem?.profiles) ? mem.profiles : []).entries()) {
    push({
      id: `profile:${i}`,
      /** 档案的 key：详情里「忘掉这个人」要用它 */
      profileKey: String(p.key || ''),
      text: `${String(p.name || '某个人')}${p.impression ? '：' + String(p.impression).slice(0, 40) : ''}`,
      group: 'profile',
      w: 1,
      at: Number(p.at) || 0,
      kind: 'profile',
    })
  }

  /** 亮度：按本组最大值归一化，别让「重要片段」的 score 把事实全压暗 */
  const scored = raw.map((s) => ({ ...s, score: s.trueBrightness > 0 ? s.trueBrightness : starScoreOf(s, now) }))
  const maxOf = {}
  for (const s of scored) maxOf[s.group] = Math.max(maxOf[s.group] || 0.01, s.score)
  scored.forEach((s) => {
    /** 事实有后端算好的真实亮度，别再按组内最大值归一化（那会把它压成相对值） */
    s.brightness = s.trueBrightness > 0
      ? Math.max(0.14, Math.min(1, s.trueBrightness))
      : Math.max(0.14, Math.min(1, s.score / maxOf[s.group]))
  })

  /** 星团中心：圆周均布，稍微错开高度，3D 转起来才看得出是分层的 */
  const byGroup = new Map()
  for (const g of STAR_GROUPS) byGroup.set(g.id, [])
  for (const s of scored) byGroup.get(s.group)?.push(s)
  const used = STAR_GROUPS.filter((g) => byGroup.get(g.id).length)
  const GA = Math.PI * (3 - Math.sqrt(5))
  const stars = []
  used.forEach((g, gi) => {
    const a = (gi / used.length) * Math.PI * 2
    /** X/Z 摊得开、Y 压得扁：画布是宽屏（1000×420），纵向撑满会裁掉星星 */
    const cx = Math.cos(a) * radius * 0.8
    const cz = Math.sin(a) * radius * 0.8
    const cy = (gi % 2 ? 1 : -1) * radius * 0.12
    const arr = byGroup.get(g.id)
    arr.forEach((s, j) => {
      const phi = Math.acos(1 - 2 * (j + 0.5) / arr.length)
      const th = GA * j
      const r = radius * (0.18 + 0.22 * Math.sqrt((j + 1) / arr.length))
      stars.push({
        ...s,
        groupLabel: g.label,
        color: g.color,
        x: cx + r * Math.sin(phi) * Math.cos(th),
        y: cy + r * Math.cos(phi) * 0.55,
        z: cz + r * Math.sin(phi) * Math.sin(th),
        /** 归档的不参与注入，画成暗星 */
        archived: s.group === 'history',
      })
    })
  })

  /** 关系连线并入星图：端点按实体名找，找不到就不画（不造假节点） */
  const atName = new Map(stars.filter((s) => s.kind === 'entity').map((s) => [s.name, s.id]))
  const links = (Array.isArray(mem?.graph?.edges) ? mem.graph.edges : [])
    .map((e) => ({ a: atName.get(String(e.src || '')), b: atName.get(String(e.dst || '')), rel: String(e.rel || '') }))
    .filter((l) => l.a && l.b && l.a !== l.b)

  const stats = {
    total: stars.length,
    live: stars.filter((s) => !s.archived).length,
    archived: stars.filter((s) => s.archived).length,
    bright: stars.filter((s) => s.brightness >= 0.7).length,
    dim: stars.filter((s) => s.brightness < 0.35).length,
    groups: used.map((g) => ({ id: g.id, label: g.label, color: g.color, count: byGroup.get(g.id).length })),
  }
  return { stars, links, stats, radius }
}

/** 星图筛选（纯函数，导出给测试）：搜索 / 星团 / 只看快忘了或最近 7 天 */
function filterStars(stars, { q = '', group = '', quick = '', tier = '', now = Date.now() } = {}) {
  const kw = String(q || '').trim().toLowerCase()
  const out = []
  for (const s of stars || []) {
    if (group && s.group !== group) continue
    /** 层级只作用于事实（日记/人物/档案没有层级），选了就只看这一档的事实 */
    if (tier && s.kind === 'fact' && s.tier !== tier) continue
    if (tier && s.kind !== 'fact') continue
    if (quick === 'dim' && s.brightness >= 0.35) continue
    if (quick === 'recent' && !(s.at && now - s.at <= 7 * STAR_DAY)) continue
    if (kw) {
      const hit = String(s.text || '').toLowerCase().includes(kw)
        || String(s.groupLabel || '').toLowerCase().includes(kw)
      if (!hit) continue
    }
    out.push(s)
  }
  return { stars: out, matched: new Set(out.map((s) => s.id)) }
}

/**
 * 投影（纯函数，导出给测试）。
 *
 * 3D 用 aurabot `smDraw` 的那套：先绕 Y 轴转 yaw，再绕 X 轴转 pitch，
 * 透视除法 k = focal × zoom / (camZ - z2)，depth < 60 直接丢（相机背后）。
 * 2D 是同一批 (x,y,z) 的正交投影：忽略透视、忽略近大远小，只留 z 做
 * 前后绘制顺序——所以两版的星的相对位置是对得上的，切模式不会"跳一下"。
 */
function projectStars(stars, view: any = {}, { W = 640, H = 420, mode = '3d', radius = STAR_R } = {}) {
  const yaw = Number(view.yaw) || 0
  const pitch = Number(view.pitch) || 0
  const zoom = Number(view.zoom) > 0 ? Number(view.zoom) : 1
  const pan = view.pan || { x: 0, y: 0 }
  const cam = view.cam || { x: 0, y: 0, z: 0 }
  const cyw = Math.cos(yaw), syw = Math.sin(yaw)
  const cp = Math.cos(pitch), sp = Math.sin(pitch)
  const camZ = radius * 3
  /** 视场按短边算，但别让它超过画布宽度——窄侧栏里星星不能被推出画面 */
  const focal = Math.min(W, H * 2.1)
  /** 2D 正交同样随宽度自适应：面板窄时不硬撑同一个倍率 */
  const flat = Math.min(1.25, W / 800) * zoom
  const out = []
  for (const star of stars || []) {
    if (mode === '2d') {
      out.push({
        star,
        x: W / 2 + (star.x - cam.x) * flat + pan.x,
        /** 星团在 Y 上压得扁，正交投影纵向拉开一点，别挤成中间一条 */
        y: H / 2 - (star.y - cam.y) * flat * 1.35 + pan.y,
        k: flat,
        depth: 1 + (star.z || 0) / (radius * 8),
        t: Math.max(0, Math.min(1, ((star.z || 0) / radius + 1) / 2)),
      })
      continue
    }
    const wx = star.x - cam.x, wy = star.y - cam.y, wz = star.z - cam.z
    const x1 = wx * cyw + wz * syw
    const z1 = -wx * syw + wz * cyw
    const y2 = wy * cp - z1 * sp
    const z2 = wy * sp + z1 * cp
    const depth = camZ - z2
    if (depth < 60) continue
    const k = focal * zoom / depth
    out.push({
      star,
      x: W / 2 + x1 * k + pan.x,
      y: H / 2 - y2 * k + pan.y,
      k,
      depth,
      t: Math.max(0, Math.min(1, (z2 / radius + 1) / 2)),
    })
  }
  /** 远的先画，近的盖在上面；2D 用 z 当深度，顺序也不乱 */
  return out.sort((a, b) => b.depth - a.depth)
}

/** 滚轮缩放档位（纯函数）。原生 passive:false 监听调用，见组件里 */
function wheelZoom(cur, deltaY, { min = 0.6, max = 2.6 } = {}) {
  const z = Number(cur) > 0 ? Number(cur) : 1
  const next = z * (Number(deltaY) > 0 ? 0.9 : 1.1)
  return Math.max(min, Math.min(max, Math.round(next * 1000) / 1000))
}

/**
 * 标签避让（纯函数，导出给测试）。2D 模式用；3D 只给选中/悬停的星标字。
 * 贪心：按亮度从高到低试放，放不下就跳过，宁可留白不叠字。
 */
function placeLabels(nodes, { maxLabels = 26, font = 11, maxChars = 6, pad = 2 } = {}) {
  const est = (s) => {
    let wpx = 0
    for (const ch of s) wpx += /[\x00-\xff]/.test(ch) ? font * 0.55 : font
    return wpx + 6
  }
  const picked = []
  const order = [...(nodes || [])].sort((a, b) => ((b.brightness ?? b.deg ?? 0) - (a.brightness ?? a.deg ?? 0)) || String(a.name || '').localeCompare(String(b.name || '')))
  for (const n of order) {
    if (picked.length >= maxLabels) break
    const text = String(n.name || n.text || '').slice(0, maxChars)
    if (!text) continue
    const w = est(text)
    const h = font + 4
    const box = { name: text, full: n.full || n.name || n.text, x: n.x - w / 2, y: n.y - (n.r || 6) - h - 3, w, h }
    const hit = picked.some((p) => !(box.x + box.w + pad < p.x || p.x + p.w + pad < box.x
      || box.y + box.h + pad < p.y || p.y + p.h + pad < box.y))
    if (hit || box.x < 0 || box.y < 0) continue
    picked.push(box)
  }
  return picked
}

/** 面板偏好：存本地，切页回来不重置；localStorage 不可用就静默用默认 */
function starPref(key, fallback) {
  try {
    const v = localStorage.getItem('roost.star.' + key)
    return v === null ? fallback : JSON.parse(v)
  } catch { return fallback }
}
function saveStarPref(key, value) {
  try { localStorage.setItem('roost.star.' + key, JSON.stringify(value)) } catch {}
}

/**
 * 记忆星图组件。数据来自记忆页同一份 `/memory` 快照，不新开路由。
 * 点星出详情；写操作只调**已经存在**的 `memory.remove` / `/memory/add`，
 * 不新造后端能力（编辑文字 / 改重要度 / 复习 / 层级这些我们没有，见文档）。
 */
/**
 * G8 批量复习/改档：把选中的星点拆成服务端能寻址的 op 列表。
 * 服务端 reviewMany/tierMany 只吃单一 scope，所以 global / chat 必须分开调；
 * chatId 由面板 quick() 统一注入，这里绝不自己拼。
 * 没有 factId 的老数据直接跳过，不用正文当 id（会误改别的群的同名事实）。
 */
function batchPlan(stars, kind, tier) {
  const ids = { global: [], chat: [] }
  for (const s of (Array.isArray(stars) ? stars : [])) {
    if (!s || s.kind !== 'fact' || !s.factId) continue
    const scope = s.scope === 'chat' ? 'chat' : 'global'
    if (ids[scope].length < 200) ids[scope].push(String(s.factId))
  }
  const out = []
  for (const scope of ['global', 'chat']) {
    if (!ids[scope].length) continue
    const arg: any = { ids: ids[scope], scope }
    if (kind === 'tier') arg.tier = ['short', 'long', 'core'].includes(tier) ? tier : 'long'
    out.push({ op: kind === 'tier' ? 'memory.tierMany' : 'memory.reviewMany', arg })
  }
  return out
}

function StarMap({ mem, toast, reload, quick, busy }) {
  const ref = useRef(null)
  const hits = useRef([])
  /** 拖拽中的 window 监听清理器：切页签卸载时也要撤，否则残留监听会拿空 ref 抛错 */
  const dragCleanup = useRef(null)
  const [mode, setMode] = useState(() => starPref('mode', '3d') === '2d' ? '2d' : '3d')
  const [spin, setSpin] = useState(() => starPref('spin', true) !== false)
  /** 流动星尘只在 3D 成立（透视才有前后漂移），2D 下禁用 */
  const [motion, setMotion] = useState(() => starPref('motion', true) !== false)
  /** motion 单独开、spin 关时也要触发重绘 */
  const [frame, setFrame] = useState(0)
  const [glow, setGlow] = useState(() => starPref('glow', true) !== false)
  const [edgeOn, setEdgeOn] = useState(() => starPref('edgeOn', true) !== false)
  const [labels, setLabels] = useState(() => starPref('labels', true) !== false)
  const [q, setQ] = useState('')
  const [group, setGroup] = useState('')
  const [quickF, setQuickF] = useState('')
  const [tierFilter, setTierFilter] = useState('')
  /** 关系线三档 + 强度（aurabot 有，我们之前只有开关） */
  const [edgeMode, setEdgeMode] = useState('normal')
  const [edgeStrength, setEdgeStrength] = useState(0.5)
  const [zoom, setZoom] = useState(1)
  const [yaw, setYaw] = useState(0.45)
  const [pitch, setPitch] = useState(0.24)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [sel, setSel] = useState(null)
  const [hover, setHover] = useState('')
  const [tick, setTick] = useState(0)
  const [addText, setAddText] = useState('')
  const [addScope, setAddScope] = useState('global')
  const [addImp, setAddImp] = useState(0.5)
  const [addTier, setAddTier] = useState('long')
  const [addBusy, setAddBusy] = useState(false)
  /** G8：服务端早有 reviewMany/tierMany，面板一直没入口 */
  const [batchOn, setBatchOn] = useState(false)
  const [picked, setPicked] = useState([])
  const [batchTier, setBatchTier] = useState('long')
  const [batchBusy, setBatchBusy] = useState(false)

  const built = buildStarMap(mem)
  const shown = filterStars(built.stars, { q, group, quick: quickF, tier: tierFilter })
  const byId = new Map(shown.stars.map((s) => [s.id, s]))
  const sig = shown.stars.map((s) => s.id).join('|') + '#' + tick
  const H = 420
  const is3d = mode === '3d'

  const setModeAndSave = (v) => { setMode(v); saveStarPref('mode', v) }
  const toggle = (setter, key) => (e) => {
    const v = Boolean(e.target.checked)
    setter(v); saveStarPref(key, v)
  }

  /**
   * 滚轮：原生 passive:false。React 的 onWheel 是 passive，
   * preventDefault 拦不住，缩图时整页会跟着滚。
   */
  useEffect(() => {
    const cv = ref.current
    if (!cv || typeof cv.addEventListener !== 'function') return
    const onWheel = (ev) => {
      if (typeof ev.preventDefault === 'function') ev.preventDefault()
      setZoom((z) => wheelZoom(z, ev.deltaY))
    }
    try { cv.addEventListener('wheel', onWheel, { passive: false }) } catch { return }
    return () => { try { cv.removeEventListener('wheel', onWheel) } catch {} }
  }, [])

  /** 拖拽中切页签：撤掉挂在 window 上的监听，残留回调会在 ref 变 null 后抛 TypeError */
  useEffect(() => () => {
    try { dragCleanup.current?.() } catch {}
    dragCleanup.current = null
  }, [])

  /**
   * 自动旋转与流动星尘都只在 3D 有意义；选中星星时停下，方便读详情。
   * spin 开着时 setYaw 每帧就会触发重绘；spin 关但 motion 开时靠
   * setFrame 触发。弹窗关闭 → 组件卸载 → rAF 一并取消，不后台空转。
   */
  useEffect(() => {
    if (!is3d || (!spin && !motion) || sel) return
    let raf = 0
    let alive = true
    const step = () => {
      if (!alive) return
      if (spin) setYaw((v) => v + 0.0025)
      else setFrame((f) => f + 1)
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => { alive = false; cancelAnimationFrame(raf) }
  }, [is3d, spin, motion, Boolean(sel)])

  useEffect(() => {
    const cv = ref.current
    if (!cv) return
    const W = cv.clientWidth || 640
    const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1)
    cv.width = Math.round(W * dpr)
    cv.height = Math.round(H * dpr)
    const ctx = cv.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, W, H)

    const bg = ctx.createRadialGradient(W * 0.5, H * 0.45, 20, W * 0.5, H * 0.5, Math.max(W, H) * 0.75)
    bg.addColorStop(0, '#141d33'); bg.addColorStop(1, '#0a0f1c')
    ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H)
    let seed = 20261113
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
    /** 3D 才让星尘慢慢漂；关掉时用固定 seed 画静止星空，不跑动画 */
    const drift = motion && is3d ? Date.now() * 0.001 : 0
    for (let i = 0; i < 170; i++) {
      const a = 0.05 + rnd() * 0.2
      const speed = 0.3 + rnd()
      const x = (rnd() * W + (drift ? Math.sin(drift * 0.2 + i) * 2 : 0)) % W
      const y = (rnd() * H + (drift ? (drift * 4 * speed) % H : 0)) % H
      ctx.fillStyle = `rgba(200,220,255,${a.toFixed(3)})`
      ctx.fillRect(x, y, 1, 1)
    }

    const projected = projectStars(shown.stars, { yaw, pitch, zoom, pan }, { W, H, mode, radius: built.radius })
    hits.current = projected
    const pos = new Map(projected.map((p) => [p.star.id, p]))

    if (!projected.length) {
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
      ctx.font = '12px ui-sans-serif,system-ui,sans-serif'
      ctx.fillStyle = 'rgba(226,234,255,.45)'
      ctx.fillText('这里还没有记忆，或筛选后一颗都不剩', W / 2, H / 2)
      return
    }

    /** 星团光环：3D 专属（2D 正交下画圈会变成一堆套圈，反而乱） */
    if (is3d) {
      for (const g of built.stats.groups) {
        const pts = projected.filter((p) => p.star.group === g.id)
        if (!pts.length) continue
        const cx = pts.reduce((a, p) => a + p.x, 0) / pts.length
        const cy = pts.reduce((a, p) => a + p.y, 0) / pts.length
        const rr = Math.max(28, Math.sqrt(pts.reduce((a, p) => a + (p.x - cx) ** 2 + (p.y - cy) ** 2, 0) / pts.length) * 1.5)
        ctx.beginPath(); ctx.arc(cx, cy, Math.min(rr, 180), 0, Math.PI * 2)
        ctx.strokeStyle = g.color + '1f'; ctx.lineWidth = 1; ctx.stroke()
      }
    }

    /** 关系线：只在两端都画得出来时连；3D 里按深度淡出 */
    if (edgeOn) {
      for (const l of built.links) {
        const a = pos.get(l.a), b = pos.get(l.b)
        if (!a || !b) continue
        const on = !sel && !hover ? true : [l.a, l.b].includes(sel) || [l.a, l.b].includes(hover)
        /** 三档：focus 只画选中相关的；subtle 全部微光；normal 常规 */
        if (edgeMode === 'focus' && !on) continue
        const base = edgeMode === 'subtle' ? 0.18 : 0.42
        const alpha = (on ? base : base * 0.28) * edgeStrength
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y)
        ctx.strokeStyle = `rgba(140,190,255,${alpha.toFixed(3)})`
        ctx.lineWidth = on ? 1.2 : 0.8; ctx.stroke()
      }
    }

    for (const p of projected) {
      const s = p.star
      const focus = sel === s.id || hover === s.id
      const dim = (sel && sel !== s.id) || (q && !shown.matched.has(s.id))
      const r = Math.max(1.6, Math.min(11, (2.2 + s.brightness * 5.2) * (is3d ? p.k * 1.5 : 1)))
      ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2)
      ctx.fillStyle = s.color
      ctx.globalAlpha = dim ? 0.22 : 0.35 + 0.65 * s.brightness
      if (glow) { ctx.shadowColor = s.color; ctx.shadowBlur = focus ? 20 : 9 }
      ctx.fill(); ctx.shadowBlur = 0; ctx.globalAlpha = 1
      if (focus) {
        ctx.beginPath(); ctx.arc(p.x, p.y, r + 4, 0, Math.PI * 2)
        ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.4; ctx.stroke()
      }
      p.r = r
    }

    /** 标签：两版都用矩形避让；3D 少放几个，避免旋转时名字跟着飘成一片 */
    const labelNodes = projected.map((p) => ({ ...p, name: p.star.text, brightness: p.star.brightness, r: p.r }))
    if (labels) {
      const picked = placeLabels(labelNodes, { maxLabels: is3d ? 14 : 22, font: 11, maxChars: 7 })
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
      ctx.font = '11px ui-sans-serif,system-ui,sans-serif'
      for (const b of picked) {
        ctx.fillStyle = 'rgba(8,12,22,.7)'; ctx.fillRect(b.x, b.y, b.w, b.h)
        ctx.fillStyle = 'rgba(232,240,255,.94)'
        ctx.fillText(b.name, b.x + b.w / 2, b.y + b.h / 2 + 0.5)
      }
    }

    /** 角标：统计 + 视角 + 3D/2D 标记 */
    ctx.textAlign = 'right'; ctx.fillStyle = 'rgba(226,234,255,.58)'
    ctx.fillText(`${shown.stars.length} 颗星 · ${built.links.length} 条关系 · ${Math.round(zoom * 100)}% · ${is3d ? '3D' : '2D'}`, W - 12, 16)
    ctx.textAlign = 'left'; ctx.fillStyle = 'rgba(226,234,255,.42)'
    ctx.fillText(is3d ? '拖拽转视角 · 滚轮缩放 · 点星看详情' : '拖拽平移 · 滚轮缩放 · 点星看详情', 12, H - 12)
  }, [sig, mode, zoom, yaw, pitch, pan, labels, glow, edgeOn, hover, sel, q, is3d, motion, frame])

  const localOf = (ev) => {
    const r = ref.current.getBoundingClientRect()
    return { x: ev.clientX - r.left, y: ev.clientY - r.top }
  }
  const hitAt = (x, y) => {
    let best = null, bestD = Infinity
    for (const p of hits.current) {
      const d = (p.x - x) ** 2 + (p.y - y) ** 2
      if (d < (p.r + 10) ** 2 && d < bestD) { best = p.star; bestD = d }
    }
    return best
  }

  const forget = async (star) => {
    if (!star || star.kind !== 'fact') return toast('这条不是事实，不能在这儿删')
    const r = await quick('memory.remove', star.text)
    toast(r?.ok === false ? (r.message || '没删掉') : (r.message || '删了'))
    setSel(null)
    if (reload) reload()
  }
  const addStar = async () => {
    const text = addText.trim()
    if (!text) return toast('先写点什么')
    setAddBusy(true)
    try {
      /**
       * 字段名必须是 `fact`：后端读的是它，而这里以前传 `text`，
       * 于是「加上去」长期 400「缺 fact」——点了没反应。
       */
      const body: any = {
        fact: text, text, scope: addScope,
        importance: Number(addImp) || 0, tier: addTier,
      }
      if (addScope === 'chat' && mem?.chatId) body.chatId = mem.chatId
      const r = await post('/memory/add', body)
      if (r?.ok === false) return toast(r.message || '没记上')
      toast('记上了')
      setAddText('')
      if (reload) reload()
    } catch (e) { toast('没记上：' + e.message) } finally { setAddBusy(false) }
  }

  const detail = sel ? byId.get(sel) : null
  const fmt = (at) => at ? new Date(at).toLocaleDateString('zh-CN') : '没记时间'
  /** 逐条编辑：编辑文字 / 改重要度 / 复习 / 层级 / 归档恢复，共用一个路由 */
  const [edit, setEdit] = useState(null)
  const [showEvidence, setShowEvidence] = useState(false)
  const [factBusy, setFactBusy] = useState(false)
  /** 非事实节点（日记/实体/档案）的操作中状态 */
  const [nodeBusy, setNodeBusy] = useState(false)
  const nodeAct = async (kind, id) => {
    if (!id || nodeBusy) return
    setNodeBusy(true)
    try {
      const r = await post('/memory/node', { kind, id, chatId: mem?.chatId || '' })
      /** 后端失败可能只给 why（旧字段），两个都读，别让用户只看到「没做成」 */
      toast(r?.ok === false ? (r.message || r.why || '没做成') : (r.message || '已处理'))
      if (r?.ok) { setSel(null); if (reload) reload() }
    } catch (e) {
      toast('没做成：' + e.message)
    } finally {
      setNodeBusy(false)
    }
  }
  const factAct = async (action, extra = {}) => {
    if (!detail || factBusy) return
    setFactBusy(true)
    try {
      const r = await post('/memory/fact', {
        action,
        id: detail.factId || detail.text,
        scope: detail.scope || 'global',
        chatId: mem?.chatId || '',
        ...extra,
      })
      /**
       * 复习要把**实际变化**报出来（亮度 / τ / 保留度 / 第几次）。
       * 只回一句「已更新」的话，用户点完看不出发生了什么，也就不会再点。
       */
      toast(r?.ok === false
        ? (r.message || '没改上')
        : (action === 'review' ? (r.message || '已复习') : '已更新'))
      setEdit(null)
      if (r?.ok && reload) reload()
    } catch (e) {
      toast('没改上：' + e.message)
    } finally {
      setFactBusy(false)
    }
  }

  /** 批量复习/改档：按 scope 拆开走 quick，chatId 由 quick 自己注入 */
  const batchAct = async (kind) => {
    if (batchBusy) return
    const stars = picked.map((id) => byId.get(id)).filter(Boolean)
    const plan = batchPlan(stars, kind, batchTier)
    if (!plan.length) { toast('先勾几条有 id 的事实'); return }
    setBatchBusy(true)
    try {
      let done = 0
      let sample = ''
      const failed = []
      for (const call of plan) {
        const r = await quick(call.op, call.arg)
        if (r?.ok === false) { failed.push(...call.arg.ids); continue }
        done += Number(r?.done || 0)
        if (Array.isArray(r?.failed)) failed.push(...r.failed)
        /** 4a：服务端只回一条样例，批量时用它说明「这次复习到底改了什么」 */
        if (!sample && r?.sample?.message) sample = String(r.sample.message)
      }
      const tail = failed.length ? `，${failed.length} 条没处理` : ''
      if (!done) toast('一条都没改上')
      else if (kind === 'review') {
        /** 样例文案自带「复习过：」前缀，拼进去会重复，剥掉再拼 */
        toast(`已复习 ${done} 条${tail}${sample ? ` · ${sample.replace(/^复习过：/, '')}` : ''}`)
      } else toast(`已处理 ${done} 条${tail}`)
      if (done && reload) reload()
    } catch (e) {
      toast('没做成：' + e.message)
    } finally {
      setBatchBusy(false)
    }
  }

  return h('div', null,
    h('div', { className: 'roost-note', style: { marginBottom: 8 } },
      '把记忆画成星空：越亮记得越牢（亮度 = 权重 × 时间衰减，和淘汰用的是同一条公式）。位置按真实来源分星团：跨群事实 / 本会话 / 人物与实体 / 重要片段 / 熟人档案 / 已被取代。',
      is3d ? '3D 下可拖拽转视角、自动旋转、看景深与星团光环。' : '2D 是正交投影：没有旋转和景深，但标签不叠、低配机器也不卡。'),
    /* 第一行：模式 + 搜索 + 筛选 */
    h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 6 } },
      h('div', { style: { display: 'inline-flex', gap: 2, padding: 2, border: '1px solid var(--line)', borderRadius: 8 } },
        ['2d', '3d'].map((m) => h('button', {
          key: m, type: 'button', className: 'roost-btn',
          'data-on': mode === m ? '1' : '0',
          style: { padding: '2px 10px', background: mode === m ? 'var(--accent)' : 'transparent', color: mode === m ? '#fff' : 'inherit' },
          onClick: () => setModeAndSave(m),
        }, m.toUpperCase()))),
      h('input', {
        className: 'roost-input', style: { width: 150, padding: '3px 8px', fontSize: '11.5px' },
        placeholder: '搜星星：内容 / 分类', value: q,
        onChange: (e) => setQ(e.target.value),
      }),
      h(Dropdown, {
        className: 'roost-input', style: { width: 'auto', padding: '3px 8px', fontSize: '11.5px' },
        value: group, onChange: (e) => setGroup(e.target.value),
      },
        h('option', { value: '' }, '全部区域'),
        built.stats.groups.map((g) => h('option', { key: g.id, value: g.id }, `${g.label}（${g.count}）`)),
      ),
      h(Dropdown, {
        className: 'roost-input', title: '按层级筛（只作用于事实）',
        style: { width: 'auto', padding: '3px 8px', fontSize: '11.5px' },
        value: tierFilter, onChange: (e) => setTierFilter(e.target.value),
      },
        h('option', { value: '' }, '全部层级'),
        h('option', { value: 'short' }, '临时'),
        h('option', { value: 'long' }, '长期'),
        h('option', { value: 'core' }, '永久'),
      ),
      h(Dropdown, {
        className: 'roost-input', style: { width: 'auto', padding: '3px 8px', fontSize: '11.5px' },
        value: quickF, onChange: (e) => setQuickF(e.target.value),
      },
        h('option', { value: '' }, '不筛选'),
        h('option', { value: 'dim' }, '只看快忘了'),
        h('option', { value: 'recent' }, '只看最近 7 天'),
      ),
      h('button', {
        type: 'button', className: 'roost-btn',
        onClick: () => { setZoom(1); setYaw(0.45); setPitch(0.24); setPan({ x: 0, y: 0 }); setTick((t) => t + 1) },
      }, '重置视角'),
      h('span', { className: 'roost-muted', style: { fontSize: 11.5, marginLeft: 'auto' } },
        `共 ${built.stats.total} 颗 · 清晰 ${built.stats.bright} · 快忘了 ${built.stats.dim} · 已被取代 ${built.stats.archived}`),
    ),
    /* 第二行：显示开关。3D 专属的在 2D 下禁用并说明 */
    h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', fontSize: 11.5, marginBottom: 6 } },
      h('label', { title: is3d ? '' : '自动旋转只在 3D 有意义', style: { opacity: is3d ? 1 : 0.45, display: 'inline-flex', alignItems: 'center', gap: 4 } },
        h('input', { type: 'checkbox', checked: is3d && spin, disabled: !is3d, onChange: toggle(setSpin, 'spin') }),
        '自动旋转（仅 3D）'),
      h('label', { title: is3d ? '' : '流动星尘只在 3D 有意义', style: { opacity: is3d ? 1 : 0.45, display: 'inline-flex', alignItems: 'center', gap: 4 } },
        h('input', { type: 'checkbox', checked: is3d && motion, disabled: !is3d, onChange: toggle(setMotion, 'motion') }),
        '流动星尘（仅 3D）'),
      h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
        h('input', { type: 'checkbox', checked: glow, onChange: toggle(setGlow, 'glow') }), '辉光'),
      h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
        h('input', { type: 'checkbox', checked: edgeOn, onChange: toggle(setEdgeOn, 'edgeOn') }), '关系线'),
      edgeOn
        ? h(Dropdown, {
            className: 'roost-input', title: '关系线显示方式',
            style: { width: 'auto', padding: '2px 6px', fontSize: 11 },
            value: edgeMode, onChange: (e) => setEdgeMode(e.target.value),
          },
            h('option', { value: 'focus' }, '只在选中时'),
            h('option', { value: 'subtle' }, '微光'),
            h('option', { value: 'normal' }, '标准'))
        : null,
      edgeOn && edgeMode !== 'focus'
        ? h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
            '强度',
            h('input', {
              type: 'range', min: 0.05, max: 1, step: 0.05, value: edgeStrength,
              style: { width: 56 },
              onChange: (e) => setEdgeStrength(Number(e.target.value)),
            }))
        : null,
      h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
        h('input', { type: 'checkbox', checked: labels, onChange: toggle(setLabels, 'labels') }), '显示名字'),
    ),
    h('canvas', {
      ref,
      title: is3d ? '拖拽转视角 · 滚轮缩放 · 点星看详情' : '拖拽平移 · 滚轮缩放 · 点星看详情',
      style: { width: '100%', height: H, borderRadius: 10, border: '1px solid rgba(120,160,220,.28)', display: 'block', cursor: 'grab', touchAction: is3d ? 'none' : 'pan-y', overscrollBehavior: 'contain' },
      /* wheel 由原生 passive:false 监听处理，这里不挂 onWheel */
      /* pointer events 同时覆盖鼠标与触屏；2D 保留纵向滚页，3D 拖满两轴 */
      onPointerDown: (ev) => {
        if (ev.pointerType === 'mouse' && ev.button !== 0) return
        if (typeof ev.currentTarget?.setPointerCapture === 'function') ev.currentTarget.setPointerCapture(ev.pointerId)
        const start = localOf(ev)
        const from = { pan: { ...pan }, yaw, pitch }
        let moved = false
        /** 统一收口：正常松手与组件卸载都走这里，不留下半挂的 window 监听 */
        const detach = () => {
          /** 未松手就切页签时，指针捕获还挂在 canvas 上；一并释放，别拦后续手势 */
          try {
            if (ref.current && typeof ref.current.releasePointerCapture === 'function') {
              ref.current.releasePointerCapture(ev.pointerId)
            }
          } catch {}
          if (typeof window !== 'undefined') {
            window.removeEventListener('pointermove', mv)
            window.removeEventListener('pointerup', up)
            window.removeEventListener('pointercancel', up)
          }
          if (dragCleanup.current === detach) dragCleanup.current = null
        }
        const mv = (e2) => {
          /** 组件卸载后 ref.current 为 null：别再算坐标，顺手清理 */
          if (!ref.current) return detach()
          const p = localOf(e2)
          const dx = p.x - start.x, dy = p.y - start.y
          if (Math.abs(dx) + Math.abs(dy) > 3) moved = true
          if (is3d) { setYaw(from.yaw + dx * 0.006); setPitch(Math.max(-1.2, Math.min(1.2, from.pitch - dy * 0.005))) }
          else setPan({ x: from.pan.x + dx, y: from.pan.y + dy })
        }
        const up = (e2) => {
          detach()
          /** 浏览器接管手势（2D 纵向滚页）发的 cancel 不是「点星」 */
          if (!e2 || e2.type === 'pointercancel' || moved || !ref.current) return
          const p = localOf(e2)
          const s = hitAt(p.x, p.y)
          setSel(s ? s.id : null)
        }
        if (typeof window !== 'undefined') {
          /** 同一时刻只会有一轮拖拽：换手先撤上一轮，避免清理器指错对象 */
          if (dragCleanup.current) dragCleanup.current()
          window.addEventListener('pointermove', mv)
          window.addEventListener('pointerup', up)
          window.addEventListener('pointercancel', up)
          dragCleanup.current = detach
        }
      },
      onMouseMove: (ev) => {
        const p = localOf(ev)
        const s = hitAt(p.x, p.y)
        const next = s ? s.id : ''
        if (next !== hover) setHover(next)
      },
      onMouseLeave: () => setHover(''),
    }),
    /* 图例：色点 + 数量，画布缩放/旋转也不会把它弄丢 */
    h('div', { className: 'roost-muted', style: { fontSize: 11.5, marginTop: 5, display: 'flex', gap: 10, flexWrap: 'wrap' } },
      built.stats.groups.map((g) => h('span', { key: g.id, style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
        h('span', { style: { width: 8, height: 8, borderRadius: 4, background: g.color, display: 'inline-block' } }),
        `${g.label} ${g.count}`))),
    /**
     * 没选中星时的引导 + 列表。
     *
     * 星密的时候直接点画布很难点中，用户会以为「弹窗里没有编辑」。
     * 这里按亮度列前 12 颗，点一下等同于点中那颗星。
     */
    !detail && shown.stars.length
      ? h('div', { style: { marginTop: 10 } },
          h('div', { className: 'roost-muted', style: { fontSize: 11.5, marginBottom: 6 } },
            '点画布上的星，或从下面直接点一颗 —— 详情里可以编辑、复习、改层级、归档。'),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            [...shown.stars].sort((a, b) => b.brightness - a.brightness).slice(0, 12).map((st) => h('button', {
              key: st.id, type: 'button', className: 'roost-btn',
              style: { fontSize: 11.5, padding: '3px 8px', maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
              title: st.text,
              onClick: () => setSel(st.id),
            }, st.text.slice(0, 14)))),
        )
      : null,
    /* G8 批量入口：服务端 reviewMany/tierMany 已有，面板之前没有调用处 */
    h('div', { className: 'roost-batch' },
      h('div', { className: 'roost-batch-h' },
        h('button', {
          type: 'button', className: 'roost-btn', disabled: Boolean(busy),
          onClick: () => { setBatchOn((v) => !v); setPicked([]) },
        }, batchOn ? '收起批量' : '批量复习 / 改档'),
        batchOn
          ? h('span', { className: 'roost-muted', style: { fontSize: 11 } },
              `已选 ${picked.length} 条 · 只处理有 id 的事实，每类最多 200 条`)
          : null,
      ),
      batchOn
        ? h('div', null,
            h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 6 } },
              h('button', {
                type: 'button', className: 'roost-btn',
                onClick: () => setPicked(shown.stars.filter((s) => s.kind === 'fact' && s.factId).map((s) => s.id)),
              }, '全选事实'),
              h('button', {
                type: 'button', className: 'roost-btn', onClick: () => setPicked([]),
              }, '清空'),
              h('button', {
                type: 'button', className: 'roost-btn', disabled: batchBusy,
                onClick: () => batchAct('review'),
              }, `批量复习（${picked.length}）`),
              h(Dropdown, {
                className: 'roost-input', style: { width: 'auto', padding: '3px 8px', fontSize: 11.5 },
                value: batchTier, onChange: (e) => setBatchTier(e.target.value),
              },
                h('option', { value: 'short' }, '临时'),
                h('option', { value: 'long' }, '长期'),
                h('option', { value: 'core' }, '永久')),
              h('button', {
                type: 'button', className: 'roost-btn', disabled: batchBusy,
                onClick: () => batchAct('tier'),
              }, '批量改档'),
            ),
            h('div', { className: 'roost-batch-list' },
              shown.stars.filter((s) => s.kind === 'fact').map((s) => h('label', {
                key: s.id, className: 'roost-batch-row',
              },
                h('input', {
                  type: 'checkbox', checked: picked.includes(s.id), disabled: !s.factId,
                  onChange: () => setPicked((v) => v.includes(s.id) ? v.filter((x) => x !== s.id) : [...v, s.id]),
                }),
                h('span', { style: { minWidth: 0, overflowWrap: 'anywhere' } },
                  (s.scope === 'chat' ? '本会话 · ' : '跨群 · ') + (s.text || ''))))),
          )
        : null,
    ),
    /* 点星后的详情：事实可以逐条编辑；其它来源只读，去对应分节操作 */
    detail
      ? h('div', { style: { marginTop: 10, padding: 10, border: '1px solid var(--line)', borderRadius: 8 } },
          h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 4 } }, detail.text),
          h('div', { className: 'roost-muted', style: { fontSize: 11.5, marginBottom: 8 } },
            `${detail.groupLabel} · 亮度 ${Math.round(detail.brightness * 100)}% · 权重 ×${detail.w || 1} · ${fmt(detail.at)}`
            + (detail.kind === 'fact' ? ` · 层级 ${({ short: '临时', long: '长期', core: '永久' })[detail.tier] || '长期'}` : '')
            + (detail.kind === 'fact' && detail.pin > 0 ? ` · 重要度 ${Math.round(detail.pin * 100)}%` : '')
            + (detail.kind === 'fact' && detail.hitDays > 0 ? ` · 被引用 ${detail.hitDays} 天` : '')
            + (detail.reviewCount > 0
              ? ` · 复习 ${detail.reviewCount} 次${detail.lastReviewAt ? `（最近 ${fmt(detail.lastReviewAt)}）` : ''}`
              : (detail.reviewedAt ? ` · 复习于 ${fmt(detail.reviewedAt)}` : ''))
            + (detail.archived ? ' · 已归档/被取代，不参与注入' : '')
            + ({ strengthening: ' · 证据增强中', weakening: ' · 证据走弱', stale: ' · 证据陈旧' }[detail.trend] || '')
            + (detail.kind === 'fact' && Number(detail.confidence) < 0.99
              ? ` · 信念 ${Math.round(Number(detail.confidence) * 100)}%` : '')),
          detail.kind === 'fact'
            ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 6 } },
                h('button', {
                  type: 'button', className: 'roost-btn', disabled: factBusy,
                  /**
                   * 4a：把话说清楚。以前这个按钮只写一个 `reviewedAt`，
                   * 用户以为等于「她真的想起来了」，其实只是把衰减起点拉回今天。
                   * 真正的「被想起」由注入链路自动记账，在上一行「被引用 N 天」。
                   */
                  title: '把衰减起点拉回今天，并小幅提高保留度（最多让 τ 变成 1.5 倍）。不等于「她真的想起了这条」',
                  onClick: () => factAct('review'),
                }, '还记得（复习）'),
                h(Dropdown, {
                  className: 'roost-input', title: '改层级', disabled: factBusy,
                  style: { width: 'auto', padding: '3px 8px', fontSize: 11.5 },
                  value: detail.tier || 'long',
                  onChange: (e) => factAct('tier', { tier: e.target.value }),
                },
                  h('option', { value: 'short' }, '临时'),
                  h('option', { value: 'long' }, '长期'),
                  h('option', { value: 'core' }, '永久')),
                h('button', {
                  type: 'button', className: 'roost-btn', disabled: factBusy,
                  onClick: () => factAct(detail.archivedAt ? 'restore' : 'archive'),
                }, detail.archivedAt ? '恢复' : '归档'),
                h('button', {
                  type: 'button', className: 'roost-btn', disabled: factBusy,
                  onClick: () => setEdit({ text: detail.text, pin: detail.pin || 0, tier: detail.tier || 'long' }),
                }, '编辑'),
                h('button', {
                  type: 'button', className: 'roost-btn', disabled: Boolean(busy) || factBusy,
                  onClick: () => forget(detail),
                }, '忘掉这条'),
              )
            : h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 6 } },
                detail.kind === 'episode'
                  ? h('button', {
                      type: 'button', className: 'roost-btn', disabled: nodeBusy,
                      onClick: () => nodeAct('episode', detail.journalId),
                    }, '作废这条日记')
                  : null,
                detail.kind === 'entity'
                  ? h('button', {
                      type: 'button', className: 'roost-btn', disabled: nodeBusy,
                      /** 优先按实体 id 删：名字可能重名，也可能来自别名会话 */
                      onClick: () => nodeAct('entity', detail.entityId || detail.text),
                    }, '删掉这个实体（连同关系）')
                  : null,
                detail.kind === 'profile'
                  ? h('button', {
                      type: 'button', className: 'roost-btn', disabled: nodeBusy,
                      onClick: () => nodeAct('profile', detail.profileKey),
                    }, '忘掉这个人')
                  : null,
                h('span', { className: 'roost-muted', style: { fontSize: 11.5 } },
                  detail.kind === 'episode'
                    ? '日记原话不提供「编辑」——改原话等于篡改历史，只能作废。'
                    : detail.kind === 'entity'
                      ? '删掉后这条关系线也会消失，巩固时不会再抽回来。'
                      : '只删这条档案，不动聊天记录。'),
              ),
          /** 证据明细：阶段1 算出的 evidence 一直没露出来，这里让用户能核对出处 */
          detail.kind === 'fact' && Array.isArray(detail.evidence) && detail.evidence.length
            ? h('div', { style: { marginBottom: 6 } },
                h('button', {
                  type: 'button', className: 'roost-btn',
                  onClick: () => setShowEvidence(!showEvidence),
                }, showEvidence ? '收起证据' : `看证据（${detail.evidence.length}）`),
                showEvidence
                  ? h('div', { style: { marginTop: 6, fontSize: 11.5, lineHeight: 1.8 } },
                      detail.evidence.map((ev, i) => h('div', {
                        key: i, className: 'roost-muted',
                        style: { paddingLeft: 8, borderLeft: '2px solid var(--line)', marginBottom: 3 },
                      },
                        `${ev.kind || '证据'} · ${fmt(ev.at)}`
                        + (ev.journalId ? ` · 原文 ${ev.journalId}` : '')
                        + (ev.quote ? ` · 「${String(ev.quote).slice(0, 60)}」` : ''))))
                  : null,
              )
            : null,
          detail.kind === 'fact' && edit
            ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 6 } },
                h('input', {
                  className: 'roost-input', style: { flex: '1 1 220px', padding: '3px 8px', fontSize: 11.5 },
                  value: edit.text, onChange: (e) => setEdit({ ...edit, text: e.target.value }),
                }),
                h('input', {
                  className: 'roost-input', type: 'number', min: 0, max: 1, step: 0.05,
                  title: '重要度 0–1（0 表示只用自动权重）',
                  style: { width: 78, padding: '3px 8px', fontSize: 11.5 },
                  value: edit.pin,
                  onChange: (e) => setEdit({ ...edit, pin: e.target.value }),
                }),
                h('button', {
                  type: 'button', className: 'roost-btn', disabled: factBusy,
                  onClick: () => factAct('update', { text: edit.text, pin: Number(edit.pin) || 0, tier: edit.tier }),
                }, '保存'),
                h('button', { type: 'button', className: 'roost-btn', onClick: () => setEdit(null) }, '取消'),
              )
            : null,
          h('button', { type: 'button', className: 'roost-btn', onClick: () => { setSel(null); setEdit(null) } }, '收起'),
        )
      : null,
    /* 在星图上加一颗：复用 /memory/add（新增事实，可带重要度与层级） */
    h('div', { style: { marginTop: 12 } },
      h('div', { className: 'roost-muted', style: { fontSize: 11.5, marginBottom: 5 } }, '在星图上加一颗'),
      h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
      h('input', {
        className: 'roost-input', style: { flex: '1 1 180px', padding: '3px 8px', fontSize: 11.5 },
        placeholder: '加一条记忆…', value: addText,
        onChange: (e) => setAddText(e.target.value),
      }),
      h('input', {
        className: 'roost-input', type: 'number', min: 0, max: 1, step: 0.05,
        title: '重要度 0–1（0 = 只用自动权重）',
        style: { width: 74, padding: '3px 8px', fontSize: 11.5 },
        value: addImp, onChange: (e) => setAddImp(e.target.value),
      }),
      h(Dropdown, {
        className: 'roost-input', title: '层级', style: { width: 'auto', padding: '3px 8px', fontSize: 11.5 },
        value: addTier, onChange: (e) => setAddTier(e.target.value),
      },
        h('option', { value: 'short' }, '临时'),
        h('option', { value: 'long' }, '长期'),
        h('option', { value: 'core' }, '永久')),
      h(Dropdown, {
        className: 'roost-input', title: '记到哪一层', style: { width: 'auto', padding: '3px 8px', fontSize: 11.5 },
        value: addScope, onChange: (e) => setAddScope(e.target.value),
      },
        h('option', { value: 'global' }, '跨群'),
        h('option', { value: 'chat' }, '本会话')),
      h('button', { type: 'button', className: 'roost-btn', disabled: addBusy, onClick: addStar }, addBusy ? '记…' : '加上去'),
      ),
    ),
  )
}

export { StarMap, batchPlan, buildStarMap, filterStars, placeLabels, projectStars, starScoreOf, wheelZoom }
