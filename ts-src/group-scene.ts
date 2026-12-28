/**
 * 群聊场景归属引擎（移植自 aurabot V2 `src/chat/policy/rules/group-scene.ts`，MIT 许可）。
 *
 * 出处：https://github.com/amethyst-lab/aurabot（upstream/v2 分支）——原文件 MIT 许可，
 * 本仓按 028 任务书「整体换成 V2 形态」移植，仅做两处适配：
 *   1. TypeScript 化（本仓 ts-src 编译到 src）；
 *   2. `quietPeriod` 无历史样本时返回 0：028 §3.2 约定「`merge.waitSec` 保留给无历史/私聊」，
 *      由合并器回落到 `decide.merge.waitSec`，而不是 V2 的 5 秒写死值；
 *      有样本时仍按 P80 公式并 clamp 到 3.5–15 秒。
 *
 * 职责：把每条群消息归到 5 种场景之一（direct / continue / candidate / ambiguous /
 * background），维护上下文关系、并行对话、trials、期望回复（expect）与自适应等待时长。
 * 零配置、零 IO、纯内存。
 */

declare global {
  interface Array<T> {
    findLast(predicate: (value: T, index: number, obj: T[]) => unknown, thisArg?: any): T | undefined
  }
}

export type SceneKind = 'direct' | 'continue' | 'candidate' | 'ambiguous' | 'background'
export type SceneExpectation = { uid: string; kind: 'image' | 'message' }
export interface SceneInput {
  mid: string
  uid: string
  at: number
  text: string
  replyId?: string
  atIds?: string[]
  called?: boolean
  quotedBot?: boolean
  hasImage?: boolean
  mediaOnly?: boolean
  pendingSceneIds?: string[]
  activeSceneId?: string
  retrySceneId?: string
}

export interface SceneDecision {
  kind: SceneKind
  sceneId: string
  candidates: string[]
  reason: string
  waitMs: number
  duplicate: boolean
  anchored?: boolean
  directFollowup?: boolean
  engagedRun?: number
}

type Delivery = {
  at: number
  text: string
  participants: string[]
  sceneId?: string
  sourceIds?: string[]
  receipts?: { mid: string; text: string }[]
  messageIds?: string[]
  expect?: SceneExpectation
  mode?: string
}

interface SceneRow {
  at: number
  mid: string
  uid: string
  text: string
  bot: boolean
  targets: string[]
  receipts?: { mid: string; text: string }[]
  ids: string[]
  scene: string
  candidates: string[]
  kind: SceneKind
  batchContext?: boolean
  position: number
}

interface Scene {
  id: string
  at: number
  lastBotAt?: number
  lastMode?: string
  engagedRun: number
  directBatchAt?: number
  closed?: boolean
  preceding?: { scene: string; until: number }
  people: Set<string>
  expect?: SceneExpectation
}

type Trial = { position: number; gap: number | null; uid: string }
type PendingTrial = { at: number; position: number; scene: string }
interface Room {
  scenes: Map<string, Scene>
  rows: SceneRow[]
  trials: Trial[]
  pending: Map<string, PendingTrial>
  lastAt: number
}

const SCENE_LIFETIME = 10 * 60_000
const ACTIVE_EXCHANGE = 120_000
const QUIET_COMMENT = 4 * 60_000
const PACE_HORIZON = 16_000
const SHARED_CALL_WINDOW = 2000
const MAX_ROOMS = 256
const MAX_SCENES = 12
const MAX_ROWS = 96
const MAX_TRIALS = 256
const MAX_PEOPLE = 32

function validIds(ids: string[] = []) {
  return [...new Set(ids.filter((id) => id && id !== '0').map(String))]
}

function addPeople(scene: Scene, ids: string[]) {
  for (const id of ids) {
    if (!id || id === 'all') continue
    scene.people.delete(id)
    scene.people.add(id)
    if (scene.people.size > MAX_PEOPLE) scene.people.delete(scene.people.values().next().value!)
  }
}

function sample(room: Room, uid: string, pending: PendingTrial, gap: number | null) {
  room.trials.push({ uid, position: pending.position, gap })
  if (room.trials.length > MAX_TRIALS) room.trials.shift()
}

function settleQuiet(room: Room, now: number) {
  for (const [uid, pending] of room.pending) {
    if (now - pending.at <= PACE_HORIZON) continue
    sample(room, uid, pending, null)
    room.pending.delete(uid)
  }
}

/**
 * 自适应停顿窗口（V2 原公式）：同人 ≥4 条样本或同位置 ≥12 条样本时取间隔 P80 + 1s，
 * clamp [3500, 15000]；无样本返回 0（028 §3.2：无历史回落 `merge.waitSec`）。
 */
export function quietPeriod(room: Room, uid: string, position: number, engaged: boolean) {
  const group = room.trials.filter((trial) => trial.position === position)
  const person = group.filter((trial) => trial.uid === uid)
  const trials = person.length >= 4 ? person : group.length >= 12 ? group : []
  if (!trials.length) return 0
  const gaps = trials
    .flatMap((trial) => (trial.gap === null ? [] : [trial.gap]))
    .sort((a, b) => a - b)
  if (gaps.length / trials.length < 0.25) return position === 1 ? 5000 : 3500
  const p80 = gaps[Math.floor((gaps.length - 1) * 0.8)]
  return Math.min(15_000, Math.max(3500, p80 + 1000))
}

function pushRow(room: Room, row: SceneRow) {
  const later = room.rows.findIndex((known) => known.at > row.at)
  if (later < 0) room.rows.push(row)
  else room.rows.splice(later, 0, row)
  if (room.rows.length > MAX_ROWS) room.rows.shift()
}

function rowById(room: Room, id?: string) {
  if (!id || id === '0') return undefined
  return room.rows.findLast((row) => row.ids.includes(id))
}

function decision(
  kind: SceneKind,
  reason: string,
  scene?: Scene,
  candidates: string[] = [],
): SceneDecision {
  return { kind, reason, sceneId: scene?.id || '', candidates, waitMs: 0, duplicate: false }
}

/** `observe` 的前置读取结果（纯读取，不写 room） */
interface ObserveContext {
  targets: string[]
  addressed: boolean
  quotedScene?: Scene
  recent: SceneRow[]
  own?: SceneRow
  previous?: Scene
  botTurn?: SceneRow
  botScene?: Scene
  expectations: Scene[]
  competing?: SceneRow
  collecting: boolean
  direct: boolean
  last?: SceneRow
  batch?: Scene
  nearbyCalls: boolean
}

function expectationFor(scene: Scene, input: SceneInput): boolean {
  return (
    scene.expect?.uid === input.uid &&
    input.at >= (scene.lastBotAt as number) &&
    input.at - (scene.lastBotAt as number) <= SCENE_LIFETIME &&
    (scene.expect?.kind === 'message' || Boolean(input.hasImage))
  )
}

function competingRowOf(
  room: Room,
  input: SceneInput,
  recent: SceneRow[],
  expectations: Scene[],
): SceneRow | undefined {
  if (expectations.length !== 1) return undefined
  const expected = expectations[0]
  return recent.findLast(
    (row) =>
      row.at > (expected.lastBotAt as number) &&
      !row.bot &&
      row.targets.includes(input.uid) &&
      row.scene !== expected.id &&
      room.scenes.has(row.scene),
  )
}

function canCollect(
  input: SceneInput,
  targets: string[],
  previous: Scene,
  own: SceneRow,
): boolean {
  if (input.replyId || targets.length) return false
  if (previous.closed) return false
  const inScene =
    input.pendingSceneIds?.includes(previous.id) || input.activeSceneId === previous.id
  if (!inScene) return false
  return input.at - own.at <= PACE_HORIZON
}

function hasCollectBlocker(
  recent: SceneRow[],
  input: SceneInput,
  previous: Scene,
  own: SceneRow,
): boolean {
  return recent.some(
    (row) =>
      row.at >= own.at &&
      row !== own &&
      (row.targets.includes(input.uid) || (row.scene === previous.id && row.bot)),
  )
}

function isCollecting(opts: {
  input: SceneInput
  targets: string[]
  previous: Scene | undefined
  own: SceneRow | undefined
  recent: SceneRow[]
}): boolean {
  const { input, targets, previous, own, recent } = opts
  if (!previous || !own) return false
  return canCollect(input, targets, previous, own) && !hasCollectBlocker(recent, input, previous, own)
}

function isDirectBatchRow(last: SceneRow | undefined): boolean {
  return last?.kind === 'direct' || Boolean(last?.batchContext)
}

function nearbyCallCandidate(
  input: SceneInput,
  targets: string[],
  last: SceneRow | undefined,
): boolean {
  return !input.replyId && !targets.length && !last?.bot
}

function hasNearbyCalls(opts: {
  input: SceneInput
  targets: string[]
  last: SceneRow | undefined
  batch: Scene | undefined
}): boolean {
  const { input, targets, last, batch } = opts
  if (!nearbyCallCandidate(input, targets, last)) return false
  if (!isDirectBatchRow(last)) return false
  if (batch?.directBatchAt === undefined) return false
  if (input.at - batch.directBatchAt > SHARED_CALL_WINDOW) return false
  return Boolean(input.pendingSceneIds?.includes(batch.id))
}

function recentRowsOf(room: Room, input: SceneInput): SceneRow[] {
  return room.rows.filter((row) => row.at <= input.at && input.at - row.at <= ACTIVE_EXCHANGE)
}

function quoteSceneOf(room: Room, input: SceneInput): Scene | undefined {
  const quoted = rowById(room, input.replyId)
  return room.scenes.get(quoted?.scene || '')
}

function ownContextOf(room: Room, recent: SceneRow[], input: SceneInput) {
  const own = recent.findLast((row) => row.uid === input.uid && !row.bot)
  return { own, previous: room.scenes.get(own?.scene || '') }
}

function botContextOf(room: Room, input: SceneInput) {
  const botTurn = room.rows.findLast((row) => row.bot && row.at <= input.at)
  return { botTurn, botScene: room.scenes.get(botTurn?.scene || '') }
}

function expectationsOf(room: Room, input: SceneInput): Scene[] {
  return [...room.scenes.values()].filter((scene) => expectationFor(scene, input))
}

function latestContextOf(
  room: Room,
  input: SceneInput,
  targets: string[],
  recent: SceneRow[],
): { last: SceneRow | undefined; batch: Scene | undefined; nearbyCalls: boolean } {
  const last = recent.at(-1)
  const batch = room.scenes.get(last?.scene || '')
  return { last, batch, nearbyCalls: hasNearbyCalls({ input, targets, last, batch }) }
}

function observeContextOf(room: Room, input: SceneInput): ObserveContext {
  const targets = validIds(input.atIds).filter((id) => id !== 'all')
  const addressed = targets.length > 0 || Boolean(input.replyId)
  const quotedScene = quoteSceneOf(room, input)
  const recent = recentRowsOf(room, input)
  const { own, previous } = ownContextOf(room, recent, input)
  const { botTurn, botScene } = botContextOf(room, input)
  const expectations = expectationsOf(room, input)
  const competing = competingRowOf(room, input, recent, expectations)
  const collecting = isCollecting({ input, targets, previous, own, recent })
  const direct = Boolean(input.called || input.quotedBot)
  const { last, batch, nearbyCalls } = latestContextOf(room, input, targets, recent)
  return {
    targets,
    addressed,
    quotedScene,
    recent,
    own,
    previous,
    botTurn,
    botScene,
    expectations,
    competing,
    collecting,
    direct,
    last,
    batch,
    nearbyCalls,
  }
}

function hasInterveningTurn(
  recent: SceneRow[],
  own: SceneRow,
  scene: Scene | undefined,
  input: SceneInput,
): boolean {
  return recent.some(
    (row) =>
      row !== own &&
      row.at >= own.at &&
      row.scene === scene?.id &&
      (row.bot || row.uid !== input.uid),
  )
}

function canAdvancePosition(opts: {
  input: SceneInput
  ctx: ObserveContext
  scene: Scene | undefined
  own: SceneRow
  interveningTurn: boolean
}): boolean {
  const { input, ctx, scene, own, interveningTurn } = opts
  if (!scene || ctx.previous !== scene || interveningTurn) return false
  return input.at - own.at <= PACE_HORIZON
}

function advancePosition(
  input: SceneInput,
  ctx: ObserveContext,
  scene: Scene | undefined,
): { position: number; interveningTurn: boolean } {
  const own = ctx.own
  const interveningTurn = own ? hasInterveningTurn(ctx.recent, own, scene, input) : false
  const canAdvance = own
    ? canAdvancePosition({ input, ctx, scene, own, interveningTurn })
    : false
  const position = canAdvance && own ? Math.min(3, own.position + 1) : 1
  return { position, interveningTurn }
}

function duePendingSample(
  pending: PendingTrial,
  strong: boolean,
  scene: Scene | undefined,
  interveningTurn: boolean,
): boolean {
  if (!strong || interveningTurn) return false
  return pending.scene === scene?.id
}

function clearResolvedPending(room: Room, input: SceneInput, result: SceneDecision): void {
  for (const [uid, trial] of room.pending) {
    if (trial.at > input.at) continue
    if (trial.scene === result.sceneId || result.candidates.includes(trial.scene)) {
      room.pending.delete(uid)
    }
  }
}

function clearPendingForObserve(opts: {
  room: Room
  input: SceneInput
  targets: string[]
  result: SceneDecision
  strong: boolean
  scene: Scene | undefined
  interveningTurn: boolean
}): void {
  const { room, input, targets, result, strong, scene, interveningTurn } = opts
  const pending = room.pending.get(input.uid)
  if (pending) {
    if (pending.at <= input.at) {
      if (duePendingSample(pending, strong, scene, interveningTurn)) {
        sample(room, input.uid, pending, input.at - pending.at)
      }
      room.pending.delete(input.uid)
    }
  }
  for (const uid of targets) room.pending.delete(uid)
  clearResolvedPending(room, input, result)
}

function isDirectFollowup(
  input: SceneInput,
  ctx: ObserveContext,
  scene: Scene,
  result: SceneDecision,
): boolean {
  const last = ctx.last
  if (result.kind !== 'continue' || !last?.bot) return false
  if (last.scene !== scene.id || !last.targets.includes(input.uid)) return false
  if (input.at - last.at > PACE_HORIZON || scene.lastMode !== 'must') return false
  return true
}

function resetDirectSceneState(scene: Scene): void {
  scene.engagedRun = 0
  scene.closed = false
}

function rememberPending(opts: {
  room: Room
  input: SceneInput
  scene: Scene
  strong: boolean
  position: number
}): void {
  const { room, input, scene, strong, position } = opts
  if (!strong || room.pending.has(input.uid)) return
  room.pending.set(input.uid, { at: input.at, position, scene: scene.id })
  if (room.pending.size > MAX_ROWS) room.pending.delete(room.pending.keys().next().value!)
}

function updateSceneWait(
  room: Room,
  input: SceneInput,
  result: SceneDecision,
  position: number,
): void {
  if (result.kind === 'background') return
  result.waitMs = quietPeriod(room, input.uid, position, result.kind === 'continue')
}

function applySceneUpdate(opts: {
  room: Room
  input: SceneInput
  ctx: ObserveContext
  result: SceneDecision
  scene: Scene | undefined
  strong: boolean
  position: number
}): void {
  const { room, input, ctx, result, scene, strong, position } = opts
  if (!scene) return
  scene.at = Math.max(scene.at, input.at)
  addPeople(scene, [input.uid, ...ctx.targets])
  if (ctx.direct) resetDirectSceneState(scene)
  if (isDirectFollowup(input, ctx, scene, result)) result.directFollowup = true
  result.engagedRun = scene.engagedRun
  if (ctx.expectations.includes(scene) && result.kind !== 'background') delete scene.expect
  rememberPending({ room, input, scene, strong, position })
  updateSceneWait(room, input, result, position)
}

function continuesAnchor(
  input: SceneInput,
  ctx: ObserveContext,
  anchorScene: Scene | undefined,
  lastBotForUser: SceneRow | undefined,
): boolean {
  if (!anchorScene || anchorScene.closed) return false
  return (
    lastBotForUser?.scene === anchorScene.id ||
    input.activeSceneId === anchorScene.id ||
    Boolean(input.pendingSceneIds?.includes(anchorScene.id))
  )
}

function botJustSpoke(room: Room, input: SceneInput, ctx: ObserveContext): boolean {
  const botTurn = ctx.botTurn
  if (!ctx.botScene || !botTurn || ctx.botScene.closed) return false
  return botTurn === room.rows.at(-1) && input.at - botTurn.at <= QUIET_COMMENT
}

function deliveryTargetsOf(sent: { participants?: string[] }): string[] {
  return validIds(sent.participants).slice(-MAX_PEOPLE)
}

function deliveryExpectOf(
  sent: { expect?: SceneExpectation },
  targets: string[],
): SceneExpectation | undefined {
  if (!sent.expect?.uid || !targets.includes(sent.expect.uid)) return undefined
  return { ...sent.expect }
}

function clearDeliveredPending(room: Room, scene: Scene, targets: string[]): void {
  for (const [uid, pending] of room.pending) {
    if (pending.scene === scene.id || targets.includes(uid)) room.pending.delete(uid)
  }
}

function deliveryRowOf(
  sent: Delivery,
  scene: Scene,
  targets: string[],
  ids: string[],
): SceneRow {
  return {
    receipts: sent.receipts
      ?.slice(-12)
      .map(({ mid, text }) => ({ mid, text: text.slice(0, 600) })),
    mid: ids[0] || '',
    ids,
    at: sent.at,
    uid: '',
    text: sent.text.slice(0, 600),
    bot: true,
    targets,
    scene: scene.id,
    candidates: [],
    kind: 'direct',
    position: 1,
  }
}

function applyDelivery(room: Room, sent: Delivery, scene: Scene, ids: string[]): void {
  scene.lastBotAt = sent.at
  scene.lastMode = sent.mode
  delete scene.directBatchAt
  if (sent.mode === 'engaged') scene.engagedRun++
  if (sent.mode === 'must') scene.engagedRun = 0
  scene.at = Math.max(scene.at, sent.at)
  const targets = deliveryTargetsOf(sent)
  addPeople(scene, targets)
  scene.expect = deliveryExpectOf(sent, targets)
  clearDeliveredPending(room, scene, targets)
  pushRow(room, deliveryRowOf(sent, scene, targets, ids))
}

function precedingRows(room: Room, sceneId: string): SceneRow[] {
  const preceding = room.scenes.get(sceneId)?.preceding
  if (!preceding) return []
  return room.rows
    .filter((row) => row.scene === preceding.scene && row.at <= preceding.until)
    .slice(-4)
}

function relatedScenesOf(room: Room, sceneId: string): Set<string> {
  const related = new Set([sceneId])
  for (const row of room.rows) {
    if (row.candidates.includes(sceneId)) for (const id of row.candidates) related.add(id)
  }
  return related
}

function relationOf(row: SceneRow, sceneId: string, before: SceneRow[]): string {
  if (row.scene === sceneId) return '本段'
  if (before.includes(row)) return '前一段，是否承接待判断'
  return row.scene ? '并行对话' : '指向待定'
}

function forgetPersonInRoom(room: Room, uid: string): void {
  const involved = new Set(
    [...room.scenes.values()].filter((s) => s.people.has(uid)).map((s) => s.id),
  )
  for (const id of involved) room.scenes.delete(id)
  room.rows = room.rows.filter(
    (row) =>
      row.uid !== uid &&
      !row.targets.includes(uid) &&
      !involved.has(row.scene) &&
      !row.candidates.some((id) => involved.has(id)),
  )
  room.trials = room.trials.filter((trial) => trial.uid !== uid)
  for (const [user, trial] of room.pending) {
    if (user === uid || involved.has(trial.scene)) room.pending.delete(user)
  }
}

export function createGroupScenes() {
  const rooms = new Map<string, Room>()
  let serial = 0

  function roomAt(scope: string, now: number) {
    let room = rooms.get(scope)
    if (!room) {
      room = { scenes: new Map(), rows: [], pending: new Map(), trials: [], lastAt: now }
    }
    rooms.delete(scope)
    rooms.set(scope, room)
    if (rooms.size > MAX_ROOMS) rooms.delete(rooms.keys().next().value!)
    room.lastAt = Math.max(now, room.lastAt)
    const cutoff = room.lastAt - SCENE_LIFETIME
    for (const [id, scene] of room.scenes) if (scene.at < cutoff) room.scenes.delete(id)
    room.rows = room.rows.filter((row) => row.at >= cutoff)
    settleQuiet(room, now)
    return room
  }

  function newScene(room: Room, at: number) {
    const scene: Scene = { id: 's' + ++serial, at, people: new Set(), engagedRun: 0 }
    if (room.scenes.size >= MAX_SCENES) {
      const scenes = [...room.scenes.values()].sort((a, b) => a.at - b.at)
      const oldest =
        scenes.find((s) => s.lastBotAt === undefined) || scenes.find((s) => !s.expect) || scenes[0]
      room.scenes.delete(oldest.id)
    }
    room.scenes.set(scene.id, scene)
    return scene
  }

  function isSimultaneousCall(ctx: ObserveContext, input: SceneInput): boolean {
    return ctx.nearbyCalls && ctx.last?.uid !== input.uid
  }

  function expectedImageOf(input: SceneInput, ctx: ObserveContext): Scene | undefined {
    if (input.replyId || !input.hasImage) return undefined
    return ctx.expectations.length === 1 ? ctx.expectations[0] : undefined
  }

  function retrySceneOf(room: Room, input: SceneInput, ctx: ObserveContext): Scene | undefined {
    if (input.replyId || ctx.targets.length || !input.retrySceneId) return undefined
    return room.scenes.get(input.retrySceneId)
  }

  function resumesRetry(room: Room, input: SceneInput, retry: Scene | undefined): boolean {
    if (!retry || retry.closed) return false
    const previousCaller = room.rows.findLast((row) => row.uid === input.uid)
    if (previousCaller?.scene !== retry.id) return false
    return !room.rows.some(
      (row) =>
        row.at > previousCaller.at && row.scene !== retry.id && row.targets.includes(input.uid),
    )
  }

  function connectedDirectScene(opts: {
    ctx: ObserveContext
    simultaneous: boolean
    expectedImage: Scene | undefined
    retry: Scene | undefined
    resumes: boolean
  }): Scene | undefined {
    const { ctx, simultaneous, expectedImage, retry, resumes } = opts
    if (ctx.quotedScene) return ctx.quotedScene
    if (expectedImage) return expectedImage
    return directFallbackScene(ctx, simultaneous, retry, resumes)
  }

  function directFallbackScene(
    ctx: ObserveContext,
    simultaneous: boolean,
    retry: Scene | undefined,
    resumes: boolean,
  ): Scene | undefined {
    if (resumes && retry) return retry
    if (ctx.collecting && ctx.previous) return ctx.previous
    if (simultaneous && ctx.batch) return ctx.batch
    return undefined
  }

  function markDirectScene(opts: {
    room: Room
    input: SceneInput
    ctx: ObserveContext
    scene: Scene
    connected: boolean
  }): void {
    const { room, input, ctx, scene, connected } = opts
    if (shouldMarkDirectBatch(input, ctx, connected)) scene.directBatchAt = input.at
    if (ctx.targets.length || input.replyId) delete scene.directBatchAt
    if (shouldMarkPreceding(room, input, ctx, connected)) {
      scene.preceding = { scene: (ctx.botScene as Scene).id, until: input.at }
    }
  }

  function shouldMarkDirectBatch(
    input: SceneInput,
    ctx: ObserveContext,
    connected: boolean,
  ): boolean {
    return !connected && !input.replyId && !ctx.targets.length
  }

  function hasRecentBotTurn(room: Room, ctx: ObserveContext): boolean {
    return room.rows.indexOf(ctx.botTurn as SceneRow) >= room.rows.length - 5
  }

  function shouldMarkPreceding(
    room: Room,
    input: SceneInput,
    ctx: ObserveContext,
    connected: boolean,
  ): boolean {
    if (connected || input.replyId || !ctx.botScene) return false
    return hasRecentBotTurn(room, ctx)
  }

  function directOutcome(room: Room, input: SceneInput, ctx: ObserveContext) {
    const simultaneous = isSimultaneousCall(ctx, input)
    const expectedImage = expectedImageOf(input, ctx)
    const retry = retrySceneOf(room, input, ctx)
    const resumes = resumesRetry(room, input, retry)
    const connected = connectedDirectScene({ ctx, simultaneous, expectedImage, retry, resumes })
    const scene = connected || newScene(room, input.at)
    markDirectScene({ room, input, ctx, scene, connected: Boolean(connected) })
    return { result: decision('direct', '被直接叫到', scene), strong: !simultaneous }
  }

  function isKnownTargetRow(row: SceneRow, input: SceneInput, ctx: ObserveContext): boolean {
    if (row.kind !== 'background' || row.uid !== input.uid) return false
    if (!ctx.targets.length) return false
    return ctx.targets.every((id) => row.targets.includes(id))
  }

  function addressedOutcome(room: Room, input: SceneInput, ctx: ObserveContext) {
    const knownTarget = ctx.recent.findLast((row) => isKnownTargetRow(row, input, ctx))
    const scene =
      ctx.quotedScene || room.scenes.get(knownTarget?.scene || '') || newScene(room, input.at)
    return {
      result: decision('background', '群友有明确的其他收件人', scene),
      strong: Boolean(ctx.quotedScene || ctx.targets.length),
    }
  }

  function anchorOf(input: SceneInput, ctx: ObserveContext) {
    const lastBotForUser = ctx.recent.findLast((row) => row.bot && row.targets.includes(input.uid))
    const anchor =
      ctx.own && (!lastBotForUser || ctx.own.at > lastBotForUser.at) ? ctx.own : lastBotForUser
    return { anchor, lastBotForUser }
  }

  function incomingSceneOf(
    room: Room,
    input: SceneInput,
    ctx: ObserveContext,
    anchor: SceneRow | undefined,
  ): Scene | undefined {
    const calledBy = ctx.recent.findLast(
      (row) => !row.bot && row.uid !== input.uid && row.targets.includes(input.uid),
    )
    if (!calledBy || (anchor && calledBy.at < anchor.at)) return undefined
    return room.scenes.get(calledBy.scene)
  }

  function ambiguousAnchorOutcome(
    room: Room,
    anchor: SceneRow | undefined,
    incoming: Scene | undefined,
  ): SceneDecision | undefined {
    if (anchor?.kind !== 'ambiguous') return undefined
    const ids = anchor.candidates.filter((id) => room.scenes.has(id))
    if (incoming && !ids.includes(incoming.id)) ids.push(incoming.id)
    return decision('ambiguous', '继续保留尚未确定的归属', undefined, ids)
  }

  function isParallelIncoming(incoming: Scene | undefined, anchorScene: Scene | undefined): boolean {
    return Boolean(incoming && anchorScene && incoming !== anchorScene)
  }

  function isBackgroundAnchor(anchor: SceneRow | undefined, anchorScene: Scene | undefined): boolean {
    return Boolean(anchorScene && !anchorScene.closed && anchor?.kind === 'background')
  }

  function anchorRelatedOutcome(opts: {
    input: SceneInput
    ctx: ObserveContext
    anchor: SceneRow | undefined
    anchorScene: Scene | undefined
    incoming: Scene | undefined
    lastBotForUser: SceneRow | undefined
  }): SceneDecision | undefined {
    const { input, ctx, anchor, anchorScene, incoming, lastBotForUser } = opts
    if (isParallelIncoming(incoming, anchorScene)) {
      return decision('ambiguous', '同时有人向此人接话，保留两种归属', undefined, [
        (anchorScene as Scene).id,
        (incoming as Scene).id,
      ])
    }
    if (incoming) return decision('background', '对方正在接另一位群友的话', incoming)
    if (isBackgroundAnchor(anchor, anchorScene)) {
      return decision('background', '延续群友之间的对话', anchorScene)
    }
    if (continuesAnchor(input, ctx, anchorScene, lastBotForUser)) {
      return decision('continue', '接续同一人的对话', anchorScene as Scene)
    }
    return undefined
  }

  function passiveOutcome(room: Room, input: SceneInput, ctx: ObserveContext) {
    if (ctx.nearbyCalls) {
      return {
        result: decision('background', '同时呼叫期间的旁听原话', ctx.batch),
        batchContext: true,
      }
    }
    if (botJustSpoke(room, input, ctx)) {
      const result = decision('candidate', 'ta说完后未转场，可能在评价ta', ctx.botScene)
      result.anchored = true
      return { result, batchContext: false }
    }
    const publicScene = ctx.last?.kind === 'candidate' ? room.scenes.get(ctx.last.scene) : undefined
    const scene = publicScene && !publicScene.closed ? publicScene : newScene(room, input.at)
    return {
      result: decision('candidate', '群内公开发言，等待查看机会', scene),
      batchContext: false,
    }
  }

  function freeTalkOutcome(room: Room, input: SceneInput, ctx: ObserveContext) {
    const { anchor, lastBotForUser } = anchorOf(input, ctx)
    const anchorScene = room.scenes.get(anchor?.scene || '')
    const incoming = incomingSceneOf(room, input, ctx, anchor)
    const ambiguous = ambiguousAnchorOutcome(room, anchor, incoming)
    if (ambiguous) return { result: ambiguous, batchContext: false }
    const related = anchorRelatedOutcome({ input, ctx, anchor, anchorScene, incoming, lastBotForUser })
    if (related) return { result: related, batchContext: false }
    return passiveOutcome(room, input, ctx)
  }

  function isMediaOnlyMessage(input: SceneInput): boolean {
    if (input.mediaOnly) return true
    return !input.text.trim() && Boolean(input.hasImage)
  }

  function isCollectingSpeakerKind(ctx: ObserveContext): boolean {
    return ctx.own?.kind === 'direct' || ctx.own?.kind === 'continue'
  }

  function collectingMediaScene(room: Room, input: SceneInput, ctx: ObserveContext): SceneDecision {
    if (ctx.collecting && isCollectingSpeakerKind(ctx)) {
      return decision('continue', '同一人给正在收集的发言补充媒体', ctx.previous)
    }
    return decision('background', '没有指向ta的独立媒体', newScene(room, input.at))
  }

  function uncalledOutcome(room: Room, input: SceneInput, ctx: ObserveContext) {
    if (ctx.competing) {
      return {
        result: decision('ambiguous', '对方也收到了另一段对话的请求', undefined, [
          ctx.expectations[0].id,
          ctx.competing.scene,
        ]),
        batchContext: false,
        strong: false,
      }
    }
    if (ctx.expectations.length === 1) {
      return {
        result: decision('continue', '对方回应了ta正在等的消息', ctx.expectations[0]),
        batchContext: false,
        strong: true,
      }
    }
    if (ctx.expectations.length > 1) {
      return {
        result: decision(
          'ambiguous',
          '同一人有多个未完成的回应',
          undefined,
          ctx.expectations.map((s) => s.id),
        ),
        batchContext: false,
        strong: false,
      }
    }
    if (isMediaOnlyMessage(input)) {
      return { result: collectingMediaScene(room, input, ctx), batchContext: false, strong: false }
    }
    return { ...freeTalkOutcome(room, input, ctx), strong: false }
  }

  function observe(scope: string, input: SceneInput): SceneDecision {
    const room = roomAt(scope, input.at)
    if (rowById(room, input.mid)) return { ...decision('background', '消息已观察'), duplicate: true }
    const ctx = observeContextOf(room, input)
    let strong = false
    let batchContext = false
    let result: SceneDecision
    if (ctx.direct) {
      const out = directOutcome(room, input, ctx)
      result = out.result
      strong = out.strong
    } else if (ctx.addressed) {
      const out = addressedOutcome(room, input, ctx)
      result = out.result
      strong = out.strong
    } else {
      const out = uncalledOutcome(room, input, ctx)
      result = out.result
      batchContext = out.batchContext
      strong = out.strong
    }
    const scene = room.scenes.get(result.sceneId)
    const { position, interveningTurn } = advancePosition(input, ctx, scene)
    clearPendingForObserve({
      room,
      input,
      targets: ctx.targets,
      result,
      strong,
      scene,
      interveningTurn,
    })
    applySceneUpdate({ room, input, ctx, result, scene, strong, position })
    pushRow(room, {
      mid: input.mid,
      ids: validIds([input.mid]),
      uid: input.uid,
      text: input.text.slice(0, 600),
      at: input.at,
      bot: false,
      targets: ctx.targets,
      scene: result.sceneId,
      candidates: result.candidates,
      kind: result.kind,
      position,
      batchContext,
    })
    return result
  }

  function deliverySceneOf(room: Room, sent: Delivery): Scene {
    const source = validIds(sent.sourceIds)
      .map((id) => rowById(room, id))
      .findLast((row) => row && room.scenes.has(row.scene))
    return (
      room.scenes.get(sent.sceneId || '') ||
      room.scenes.get(source?.scene || '') ||
      newScene(room, sent.at)
    )
  }

  function deliver(scope: string, sent: Delivery): string {
    const room = roomAt(scope, sent.at)
    const ids = validIds(sent.messageIds)
    const repeated = ids.map((id) => rowById(room, id)).find((row) => row?.bot)
    if (repeated) return repeated.scene
    const scene = deliverySceneOf(room, sent)
    applyDelivery(room, sent, scene, ids)
    return scene.id
  }

  function context(scope: string, sceneId: string) {
    const room = rooms.get(scope)
    if (!sceneId || !room?.scenes.has(sceneId)) return []
    const before = precedingRows(room, sceneId)
    const related = relatedScenesOf(room, sceneId)
    return room.rows
      .filter(
        (row) => before.includes(row) || related.has(row.scene) || row.candidates.includes(sceneId),
      )
      .slice(-14)
      .sort((a, b) => a.at - b.at)
      .map((row) => ({
        mid: row.mid,
        uid: row.uid,
        text: row.text,
        at: row.at,
        bot: row.bot,
        targets: [...row.targets],
        relation: relationOf(row, sceneId, before),
      }))
  }

  /** 049：清某场景的等待期望与待采样 trial（撤回消息不再作为【期望回复】依据） */
  function clearSceneRecallState(room: Room, sceneId: string, removedAts: Set<number>): void {
    const scene = room.scenes.get(sceneId)
    const sceneEmpty = !room.rows.some((row) => row.scene === sceneId)
    if (scene && sceneEmpty) {
      delete scene.expect
      delete scene.directBatchAt
    }
    clearPendingTrialsAt(room, sceneId, removedAts)
  }

  function clearPendingTrialsAt(room: Room, sceneId: string, removedAts: Set<number>): void {
    for (const [uid, trial] of room.pending) {
      if (trial.scene === sceneId && removedAts.has(trial.at)) room.pending.delete(uid)
    }
  }

  /**
   * 049：撤回按消息 ID 清场景状态：删该消息的 row，必要时清其场景的 expectation /
   * directBatchAt / 对应 pending trial，避免撤回消息继续作为【期望回复】依据。
   */
  function forgetMessage(scope: string, mid: string): number {
    const room = rooms.get(scope)
    const id = String(mid ?? '').trim()
    if (!room || !id) return 0
    const hit = room.rows.filter((row) => row.mid === id || row.ids.includes(id))
    if (!hit.length) return 0
    room.rows = room.rows.filter((row) => !hit.includes(row))
    const sceneIds = new Set(hit.map((row) => row.scene).filter(Boolean))
    const removedAts = new Set(hit.map((row) => row.at))
    for (const sceneId of sceneIds) clearSceneRecallState(room, sceneId, removedAts)
    return hit.length
  }

  /** 049：后续正文段更新已投递场景的等待期望（不新增 bot row） */
  function setExpect(
    scope: string,
    sent: { sceneId?: string; participants?: string[]; expect?: SceneExpectation; at?: number },
  ): string {
    const room = rooms.get(scope)
    const scene = room?.scenes.get(String(sent?.sceneId ?? ''))
    if (!scene) return ''
    const targets = deliveryTargetsOf(sent)
    const expect = deliveryExpectOf(sent, targets)
    if (expect) scene.expect = expect
    else delete scene.expect
    const at = Number(sent?.at)
    if (Number.isFinite(at)) scene.lastBotAt = Math.max(scene.lastBotAt ?? at, at)
    return scene.id
  }

  return {
    observe,
    deliver,
    setExpect,
    forgetMessage,
    context,
    close(scope: string, sceneId: string) {
      const room = rooms.get(scope)
      const scene = room?.scenes.get(sceneId)
      if (!scene) return
      scene.closed = true
      delete scene.expect
      delete scene.directBatchAt
      for (const [uid, pending] of room.pending)
        if (pending.scene === sceneId) room.pending.delete(uid)
    },
    confirmedQuote(scope: string, id: string, now: number) {
      const room = rooms.get(scope)
      const row = room && rowById(room, id)
      if (!row?.bot || now - row.at > SCENE_LIFETIME) return undefined
      return row.receipts?.find((receipt) => receipt.mid === id)?.text
    },
    clear(scope?: string) {
      if (scope === undefined) rooms.clear()
      else rooms.delete(scope)
    },
    forgetRoom(chatId: string) {
      for (const key of rooms.keys()) {
        let id = key
        try {
          id = JSON.parse(key)[3] ?? key
        } catch {}
        if (id === chatId) rooms.delete(key)
      }
    },
    forgetPerson(uid: string) {
      for (const [key, room] of rooms) {
        forgetPersonInRoom(room, uid)
        if (!room.rows.length && !room.trials.length) rooms.delete(key)
      }
    },
  }
}
