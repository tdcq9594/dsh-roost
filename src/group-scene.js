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
const SCENE_LIFETIME = 10 * 60_000;
const ACTIVE_EXCHANGE = 120_000;
const QUIET_COMMENT = 4 * 60_000;
const PACE_HORIZON = 16_000;
const SHARED_CALL_WINDOW = 2000;
const MAX_ROOMS = 256;
const MAX_SCENES = 12;
const MAX_ROWS = 96;
const MAX_TRIALS = 256;
const MAX_PEOPLE = 32;
function validIds(ids = []) {
    return [...new Set(ids.filter((id) => id && id !== '0').map(String))];
}
function addPeople(scene, ids) {
    for (const id of ids) {
        if (!id || id === 'all')
            continue;
        scene.people.delete(id);
        scene.people.add(id);
        if (scene.people.size > MAX_PEOPLE)
            scene.people.delete(scene.people.values().next().value);
    }
}
function sample(room, uid, pending, gap) {
    room.trials.push({ uid, position: pending.position, gap });
    if (room.trials.length > MAX_TRIALS)
        room.trials.shift();
}
function settleQuiet(room, now) {
    for (const [uid, pending] of room.pending) {
        if (now - pending.at <= PACE_HORIZON)
            continue;
        sample(room, uid, pending, null);
        room.pending.delete(uid);
    }
}
/**
 * 自适应停顿窗口（V2 原公式）：同人 ≥4 条样本或同位置 ≥12 条样本时取间隔 P80 + 1s，
 * clamp [3500, 15000]；无样本返回 0（028 §3.2：无历史回落 `merge.waitSec`）。
 */
export function quietPeriod(room, uid, position, engaged) {
    const group = room.trials.filter((trial) => trial.position === position);
    const person = group.filter((trial) => trial.uid === uid);
    const trials = person.length >= 4 ? person : group.length >= 12 ? group : [];
    if (!trials.length)
        return 0;
    const gaps = trials
        .flatMap((trial) => (trial.gap === null ? [] : [trial.gap]))
        .sort((a, b) => a - b);
    if (gaps.length / trials.length < 0.25)
        return position === 1 ? 5000 : 3500;
    const p80 = gaps[Math.floor((gaps.length - 1) * 0.8)];
    return Math.min(15_000, Math.max(3500, p80 + 1000));
}
function pushRow(room, row) {
    const later = room.rows.findIndex((known) => known.at > row.at);
    if (later < 0)
        room.rows.push(row);
    else
        room.rows.splice(later, 0, row);
    if (room.rows.length > MAX_ROWS)
        room.rows.shift();
}
function rowById(room, id) {
    if (!id || id === '0')
        return undefined;
    return room.rows.findLast((row) => row.ids.includes(id));
}
function decision(kind, reason, scene, candidates = []) {
    return { kind, reason, sceneId: scene?.id || '', candidates, waitMs: 0, duplicate: false };
}
function expectationFor(scene, input) {
    return (scene.expect?.uid === input.uid &&
        input.at >= scene.lastBotAt &&
        input.at - scene.lastBotAt <= SCENE_LIFETIME &&
        (scene.expect?.kind === 'message' || Boolean(input.hasImage)));
}
function competingRowOf(room, input, recent, expectations) {
    if (expectations.length !== 1)
        return undefined;
    const expected = expectations[0];
    return recent.findLast((row) => row.at > expected.lastBotAt &&
        !row.bot &&
        row.targets.includes(input.uid) &&
        row.scene !== expected.id &&
        room.scenes.has(row.scene));
}
function canCollect(input, targets, previous, own) {
    if (input.replyId || targets.length)
        return false;
    if (previous.closed)
        return false;
    const inScene = input.pendingSceneIds?.includes(previous.id) || input.activeSceneId === previous.id;
    if (!inScene)
        return false;
    return input.at - own.at <= PACE_HORIZON;
}
function hasCollectBlocker(recent, input, previous, own) {
    return recent.some((row) => row.at >= own.at &&
        row !== own &&
        (row.targets.includes(input.uid) || (row.scene === previous.id && row.bot)));
}
function isCollecting(opts) {
    const { input, targets, previous, own, recent } = opts;
    if (!previous || !own)
        return false;
    return canCollect(input, targets, previous, own) && !hasCollectBlocker(recent, input, previous, own);
}
function isDirectBatchRow(last) {
    return last?.kind === 'direct' || Boolean(last?.batchContext);
}
function nearbyCallCandidate(input, targets, last) {
    return !input.replyId && !targets.length && !last?.bot;
}
function hasNearbyCalls(opts) {
    const { input, targets, last, batch } = opts;
    if (!nearbyCallCandidate(input, targets, last))
        return false;
    if (!isDirectBatchRow(last))
        return false;
    if (batch?.directBatchAt === undefined)
        return false;
    if (input.at - batch.directBatchAt > SHARED_CALL_WINDOW)
        return false;
    return Boolean(input.pendingSceneIds?.includes(batch.id));
}
function recentRowsOf(room, input) {
    return room.rows.filter((row) => row.at <= input.at && input.at - row.at <= ACTIVE_EXCHANGE);
}
function quoteSceneOf(room, input) {
    const quoted = rowById(room, input.replyId);
    return room.scenes.get(quoted?.scene || '');
}
function ownContextOf(room, recent, input) {
    const own = recent.findLast((row) => row.uid === input.uid && !row.bot);
    return { own, previous: room.scenes.get(own?.scene || '') };
}
function botContextOf(room, input) {
    const botTurn = room.rows.findLast((row) => row.bot && row.at <= input.at);
    return { botTurn, botScene: room.scenes.get(botTurn?.scene || '') };
}
function expectationsOf(room, input) {
    return [...room.scenes.values()].filter((scene) => expectationFor(scene, input));
}
function latestContextOf(room, input, targets, recent) {
    const last = recent.at(-1);
    const batch = room.scenes.get(last?.scene || '');
    return { last, batch, nearbyCalls: hasNearbyCalls({ input, targets, last, batch }) };
}
function observeContextOf(room, input) {
    const targets = validIds(input.atIds).filter((id) => id !== 'all');
    const addressed = targets.length > 0 || Boolean(input.replyId);
    const quotedScene = quoteSceneOf(room, input);
    const recent = recentRowsOf(room, input);
    const { own, previous } = ownContextOf(room, recent, input);
    const { botTurn, botScene } = botContextOf(room, input);
    const expectations = expectationsOf(room, input);
    const competing = competingRowOf(room, input, recent, expectations);
    const collecting = isCollecting({ input, targets, previous, own, recent });
    const direct = Boolean(input.called || input.quotedBot);
    const { last, batch, nearbyCalls } = latestContextOf(room, input, targets, recent);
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
    };
}
function hasInterveningTurn(recent, own, scene, input) {
    return recent.some((row) => row !== own &&
        row.at >= own.at &&
        row.scene === scene?.id &&
        (row.bot || row.uid !== input.uid));
}
function canAdvancePosition(opts) {
    const { input, ctx, scene, own, interveningTurn } = opts;
    if (!scene || ctx.previous !== scene || interveningTurn)
        return false;
    return input.at - own.at <= PACE_HORIZON;
}
function advancePosition(input, ctx, scene) {
    const own = ctx.own;
    const interveningTurn = own ? hasInterveningTurn(ctx.recent, own, scene, input) : false;
    const canAdvance = own
        ? canAdvancePosition({ input, ctx, scene, own, interveningTurn })
        : false;
    const position = canAdvance && own ? Math.min(3, own.position + 1) : 1;
    return { position, interveningTurn };
}
function duePendingSample(pending, strong, scene, interveningTurn) {
    if (!strong || interveningTurn)
        return false;
    return pending.scene === scene?.id;
}
function clearResolvedPending(room, input, result) {
    for (const [uid, trial] of room.pending) {
        if (trial.at > input.at)
            continue;
        if (trial.scene === result.sceneId || result.candidates.includes(trial.scene)) {
            room.pending.delete(uid);
        }
    }
}
function clearPendingForObserve(opts) {
    const { room, input, targets, result, strong, scene, interveningTurn } = opts;
    const pending = room.pending.get(input.uid);
    if (pending) {
        if (pending.at <= input.at) {
            if (duePendingSample(pending, strong, scene, interveningTurn)) {
                sample(room, input.uid, pending, input.at - pending.at);
            }
            room.pending.delete(input.uid);
        }
    }
    for (const uid of targets)
        room.pending.delete(uid);
    clearResolvedPending(room, input, result);
}
function isDirectFollowup(input, ctx, scene, result) {
    const last = ctx.last;
    if (result.kind !== 'continue' || !last?.bot)
        return false;
    if (last.scene !== scene.id || !last.targets.includes(input.uid))
        return false;
    if (input.at - last.at > PACE_HORIZON || scene.lastMode !== 'must')
        return false;
    return true;
}
function resetDirectSceneState(scene) {
    scene.engagedRun = 0;
    scene.closed = false;
}
function rememberPending(opts) {
    const { room, input, scene, strong, position } = opts;
    if (!strong || room.pending.has(input.uid))
        return;
    room.pending.set(input.uid, { at: input.at, position, scene: scene.id });
    if (room.pending.size > MAX_ROWS)
        room.pending.delete(room.pending.keys().next().value);
}
function updateSceneWait(room, input, result, position) {
    if (result.kind === 'background')
        return;
    result.waitMs = quietPeriod(room, input.uid, position, result.kind === 'continue');
}
function applySceneUpdate(opts) {
    const { room, input, ctx, result, scene, strong, position } = opts;
    if (!scene)
        return;
    scene.at = Math.max(scene.at, input.at);
    addPeople(scene, [input.uid, ...ctx.targets]);
    if (ctx.direct)
        resetDirectSceneState(scene);
    if (isDirectFollowup(input, ctx, scene, result))
        result.directFollowup = true;
    result.engagedRun = scene.engagedRun;
    if (ctx.expectations.includes(scene) && result.kind !== 'background')
        delete scene.expect;
    rememberPending({ room, input, scene, strong, position });
    updateSceneWait(room, input, result, position);
}
function continuesAnchor(input, ctx, anchorScene, lastBotForUser) {
    if (!anchorScene || anchorScene.closed)
        return false;
    return (lastBotForUser?.scene === anchorScene.id ||
        input.activeSceneId === anchorScene.id ||
        Boolean(input.pendingSceneIds?.includes(anchorScene.id)));
}
function botJustSpoke(room, input, ctx) {
    const botTurn = ctx.botTurn;
    if (!ctx.botScene || !botTurn || ctx.botScene.closed)
        return false;
    return botTurn === room.rows.at(-1) && input.at - botTurn.at <= QUIET_COMMENT;
}
function deliveryTargetsOf(sent) {
    return validIds(sent.participants).slice(-MAX_PEOPLE);
}
function deliveryExpectOf(sent, targets) {
    if (!sent.expect?.uid || !targets.includes(sent.expect.uid))
        return undefined;
    return { ...sent.expect };
}
function clearDeliveredPending(room, scene, targets) {
    for (const [uid, pending] of room.pending) {
        if (pending.scene === scene.id || targets.includes(uid))
            room.pending.delete(uid);
    }
}
function deliveryRowOf(sent, scene, targets, ids) {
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
    };
}
function applyDelivery(room, sent, scene, ids) {
    scene.lastBotAt = sent.at;
    scene.lastMode = sent.mode;
    delete scene.directBatchAt;
    if (sent.mode === 'engaged')
        scene.engagedRun++;
    if (sent.mode === 'must')
        scene.engagedRun = 0;
    scene.at = Math.max(scene.at, sent.at);
    const targets = deliveryTargetsOf(sent);
    addPeople(scene, targets);
    scene.expect = deliveryExpectOf(sent, targets);
    clearDeliveredPending(room, scene, targets);
    pushRow(room, deliveryRowOf(sent, scene, targets, ids));
}
function precedingRows(room, sceneId) {
    const preceding = room.scenes.get(sceneId)?.preceding;
    if (!preceding)
        return [];
    return room.rows
        .filter((row) => row.scene === preceding.scene && row.at <= preceding.until)
        .slice(-4);
}
function relatedScenesOf(room, sceneId) {
    const related = new Set([sceneId]);
    for (const row of room.rows) {
        if (row.candidates.includes(sceneId))
            for (const id of row.candidates)
                related.add(id);
    }
    return related;
}
function relationOf(row, sceneId, before) {
    if (row.scene === sceneId)
        return '本段';
    if (before.includes(row))
        return '前一段，是否承接待判断';
    return row.scene ? '并行对话' : '指向待定';
}
function forgetPersonInRoom(room, uid) {
    const involved = new Set([...room.scenes.values()].filter((s) => s.people.has(uid)).map((s) => s.id));
    for (const id of involved)
        room.scenes.delete(id);
    room.rows = room.rows.filter((row) => row.uid !== uid &&
        !row.targets.includes(uid) &&
        !involved.has(row.scene) &&
        !row.candidates.some((id) => involved.has(id)));
    room.trials = room.trials.filter((trial) => trial.uid !== uid);
    for (const [user, trial] of room.pending) {
        if (user === uid || involved.has(trial.scene))
            room.pending.delete(user);
    }
}
export function createGroupScenes() {
    const rooms = new Map();
    let serial = 0;
    function roomAt(scope, now) {
        let room = rooms.get(scope);
        if (!room) {
            room = { scenes: new Map(), rows: [], pending: new Map(), trials: [], lastAt: now };
        }
        rooms.delete(scope);
        rooms.set(scope, room);
        if (rooms.size > MAX_ROOMS)
            rooms.delete(rooms.keys().next().value);
        room.lastAt = Math.max(now, room.lastAt);
        const cutoff = room.lastAt - SCENE_LIFETIME;
        for (const [id, scene] of room.scenes)
            if (scene.at < cutoff)
                room.scenes.delete(id);
        room.rows = room.rows.filter((row) => row.at >= cutoff);
        settleQuiet(room, now);
        return room;
    }
    function newScene(room, at) {
        const scene = { id: 's' + ++serial, at, people: new Set(), engagedRun: 0 };
        if (room.scenes.size >= MAX_SCENES) {
            const scenes = [...room.scenes.values()].sort((a, b) => a.at - b.at);
            const oldest = scenes.find((s) => s.lastBotAt === undefined) || scenes.find((s) => !s.expect) || scenes[0];
            room.scenes.delete(oldest.id);
        }
        room.scenes.set(scene.id, scene);
        return scene;
    }
    function isSimultaneousCall(ctx, input) {
        return ctx.nearbyCalls && ctx.last?.uid !== input.uid;
    }
    function expectedImageOf(input, ctx) {
        if (input.replyId || !input.hasImage)
            return undefined;
        return ctx.expectations.length === 1 ? ctx.expectations[0] : undefined;
    }
    function retrySceneOf(room, input, ctx) {
        if (input.replyId || ctx.targets.length || !input.retrySceneId)
            return undefined;
        return room.scenes.get(input.retrySceneId);
    }
    function resumesRetry(room, input, retry) {
        if (!retry || retry.closed)
            return false;
        const previousCaller = room.rows.findLast((row) => row.uid === input.uid);
        if (previousCaller?.scene !== retry.id)
            return false;
        return !room.rows.some((row) => row.at > previousCaller.at && row.scene !== retry.id && row.targets.includes(input.uid));
    }
    function connectedDirectScene(opts) {
        const { ctx, simultaneous, expectedImage, retry, resumes } = opts;
        if (ctx.quotedScene)
            return ctx.quotedScene;
        if (expectedImage)
            return expectedImage;
        return directFallbackScene(ctx, simultaneous, retry, resumes);
    }
    function directFallbackScene(ctx, simultaneous, retry, resumes) {
        if (resumes && retry)
            return retry;
        if (ctx.collecting && ctx.previous)
            return ctx.previous;
        if (simultaneous && ctx.batch)
            return ctx.batch;
        return undefined;
    }
    function markDirectScene(opts) {
        const { room, input, ctx, scene, connected } = opts;
        if (shouldMarkDirectBatch(input, ctx, connected))
            scene.directBatchAt = input.at;
        if (ctx.targets.length || input.replyId)
            delete scene.directBatchAt;
        if (shouldMarkPreceding(room, input, ctx, connected)) {
            scene.preceding = { scene: ctx.botScene.id, until: input.at };
        }
    }
    function shouldMarkDirectBatch(input, ctx, connected) {
        return !connected && !input.replyId && !ctx.targets.length;
    }
    function hasRecentBotTurn(room, ctx) {
        return room.rows.indexOf(ctx.botTurn) >= room.rows.length - 5;
    }
    function shouldMarkPreceding(room, input, ctx, connected) {
        if (connected || input.replyId || !ctx.botScene)
            return false;
        return hasRecentBotTurn(room, ctx);
    }
    function directOutcome(room, input, ctx) {
        const simultaneous = isSimultaneousCall(ctx, input);
        const expectedImage = expectedImageOf(input, ctx);
        const retry = retrySceneOf(room, input, ctx);
        const resumes = resumesRetry(room, input, retry);
        const connected = connectedDirectScene({ ctx, simultaneous, expectedImage, retry, resumes });
        const scene = connected || newScene(room, input.at);
        markDirectScene({ room, input, ctx, scene, connected: Boolean(connected) });
        return { result: decision('direct', '被直接叫到', scene), strong: !simultaneous };
    }
    function isKnownTargetRow(row, input, ctx) {
        if (row.kind !== 'background' || row.uid !== input.uid)
            return false;
        if (!ctx.targets.length)
            return false;
        return ctx.targets.every((id) => row.targets.includes(id));
    }
    function addressedOutcome(room, input, ctx) {
        const knownTarget = ctx.recent.findLast((row) => isKnownTargetRow(row, input, ctx));
        const scene = ctx.quotedScene || room.scenes.get(knownTarget?.scene || '') || newScene(room, input.at);
        return {
            result: decision('background', '群友有明确的其他收件人', scene),
            strong: Boolean(ctx.quotedScene || ctx.targets.length),
        };
    }
    function anchorOf(input, ctx) {
        const lastBotForUser = ctx.recent.findLast((row) => row.bot && row.targets.includes(input.uid));
        const anchor = ctx.own && (!lastBotForUser || ctx.own.at > lastBotForUser.at) ? ctx.own : lastBotForUser;
        return { anchor, lastBotForUser };
    }
    function incomingSceneOf(room, input, ctx, anchor) {
        const calledBy = ctx.recent.findLast((row) => !row.bot && row.uid !== input.uid && row.targets.includes(input.uid));
        if (!calledBy || (anchor && calledBy.at < anchor.at))
            return undefined;
        return room.scenes.get(calledBy.scene);
    }
    function ambiguousAnchorOutcome(room, anchor, incoming) {
        if (anchor?.kind !== 'ambiguous')
            return undefined;
        const ids = anchor.candidates.filter((id) => room.scenes.has(id));
        if (incoming && !ids.includes(incoming.id))
            ids.push(incoming.id);
        return decision('ambiguous', '继续保留尚未确定的归属', undefined, ids);
    }
    function isParallelIncoming(incoming, anchorScene) {
        return Boolean(incoming && anchorScene && incoming !== anchorScene);
    }
    function isBackgroundAnchor(anchor, anchorScene) {
        return Boolean(anchorScene && !anchorScene.closed && anchor?.kind === 'background');
    }
    function anchorRelatedOutcome(opts) {
        const { input, ctx, anchor, anchorScene, incoming, lastBotForUser } = opts;
        if (isParallelIncoming(incoming, anchorScene)) {
            return decision('ambiguous', '同时有人向此人接话，保留两种归属', undefined, [
                anchorScene.id,
                incoming.id,
            ]);
        }
        if (incoming)
            return decision('background', '对方正在接另一位群友的话', incoming);
        if (isBackgroundAnchor(anchor, anchorScene)) {
            return decision('background', '延续群友之间的对话', anchorScene);
        }
        if (continuesAnchor(input, ctx, anchorScene, lastBotForUser)) {
            return decision('continue', '接续同一人的对话', anchorScene);
        }
        return undefined;
    }
    function passiveOutcome(room, input, ctx) {
        if (ctx.nearbyCalls) {
            return {
                result: decision('background', '同时呼叫期间的旁听原话', ctx.batch),
                batchContext: true,
            };
        }
        if (botJustSpoke(room, input, ctx)) {
            const result = decision('candidate', 'ta说完后未转场，可能在评价ta', ctx.botScene);
            result.anchored = true;
            return { result, batchContext: false };
        }
        const publicScene = ctx.last?.kind === 'candidate' ? room.scenes.get(ctx.last.scene) : undefined;
        const scene = publicScene && !publicScene.closed ? publicScene : newScene(room, input.at);
        return {
            result: decision('candidate', '群内公开发言，等待查看机会', scene),
            batchContext: false,
        };
    }
    function freeTalkOutcome(room, input, ctx) {
        const { anchor, lastBotForUser } = anchorOf(input, ctx);
        const anchorScene = room.scenes.get(anchor?.scene || '');
        const incoming = incomingSceneOf(room, input, ctx, anchor);
        const ambiguous = ambiguousAnchorOutcome(room, anchor, incoming);
        if (ambiguous)
            return { result: ambiguous, batchContext: false };
        const related = anchorRelatedOutcome({ input, ctx, anchor, anchorScene, incoming, lastBotForUser });
        if (related)
            return { result: related, batchContext: false };
        return passiveOutcome(room, input, ctx);
    }
    function isMediaOnlyMessage(input) {
        if (input.mediaOnly)
            return true;
        return !input.text.trim() && Boolean(input.hasImage);
    }
    function isCollectingSpeakerKind(ctx) {
        return ctx.own?.kind === 'direct' || ctx.own?.kind === 'continue';
    }
    function collectingMediaScene(room, input, ctx) {
        if (ctx.collecting && isCollectingSpeakerKind(ctx)) {
            return decision('continue', '同一人给正在收集的发言补充媒体', ctx.previous);
        }
        return decision('background', '没有指向ta的独立媒体', newScene(room, input.at));
    }
    function uncalledOutcome(room, input, ctx) {
        if (ctx.competing) {
            return {
                result: decision('ambiguous', '对方也收到了另一段对话的请求', undefined, [
                    ctx.expectations[0].id,
                    ctx.competing.scene,
                ]),
                batchContext: false,
                strong: false,
            };
        }
        if (ctx.expectations.length === 1) {
            return {
                result: decision('continue', '对方回应了ta正在等的消息', ctx.expectations[0]),
                batchContext: false,
                strong: true,
            };
        }
        if (ctx.expectations.length > 1) {
            return {
                result: decision('ambiguous', '同一人有多个未完成的回应', undefined, ctx.expectations.map((s) => s.id)),
                batchContext: false,
                strong: false,
            };
        }
        if (isMediaOnlyMessage(input)) {
            return { result: collectingMediaScene(room, input, ctx), batchContext: false, strong: false };
        }
        return { ...freeTalkOutcome(room, input, ctx), strong: false };
    }
    function observe(scope, input) {
        const room = roomAt(scope, input.at);
        if (rowById(room, input.mid))
            return { ...decision('background', '消息已观察'), duplicate: true };
        const ctx = observeContextOf(room, input);
        let strong = false;
        let batchContext = false;
        let result;
        if (ctx.direct) {
            const out = directOutcome(room, input, ctx);
            result = out.result;
            strong = out.strong;
        }
        else if (ctx.addressed) {
            const out = addressedOutcome(room, input, ctx);
            result = out.result;
            strong = out.strong;
        }
        else {
            const out = uncalledOutcome(room, input, ctx);
            result = out.result;
            batchContext = out.batchContext;
            strong = out.strong;
        }
        const scene = room.scenes.get(result.sceneId);
        const { position, interveningTurn } = advancePosition(input, ctx, scene);
        clearPendingForObserve({
            room,
            input,
            targets: ctx.targets,
            result,
            strong,
            scene,
            interveningTurn,
        });
        applySceneUpdate({ room, input, ctx, result, scene, strong, position });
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
        });
        return result;
    }
    function deliverySceneOf(room, sent) {
        const source = validIds(sent.sourceIds)
            .map((id) => rowById(room, id))
            .findLast((row) => row && room.scenes.has(row.scene));
        return (room.scenes.get(sent.sceneId || '') ||
            room.scenes.get(source?.scene || '') ||
            newScene(room, sent.at));
    }
    function deliver(scope, sent) {
        const room = roomAt(scope, sent.at);
        const ids = validIds(sent.messageIds);
        const repeated = ids.map((id) => rowById(room, id)).find((row) => row?.bot);
        if (repeated)
            return repeated.scene;
        const scene = deliverySceneOf(room, sent);
        applyDelivery(room, sent, scene, ids);
        return scene.id;
    }
    function context(scope, sceneId) {
        const room = rooms.get(scope);
        if (!sceneId || !room?.scenes.has(sceneId))
            return [];
        const before = precedingRows(room, sceneId);
        const related = relatedScenesOf(room, sceneId);
        return room.rows
            .filter((row) => before.includes(row) || related.has(row.scene) || row.candidates.includes(sceneId))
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
        }));
    }
    /** 049：清某场景的等待期望与待采样 trial（撤回消息不再作为【期望回复】依据） */
    function clearSceneRecallState(room, sceneId, removedAts) {
        const scene = room.scenes.get(sceneId);
        const sceneEmpty = !room.rows.some((row) => row.scene === sceneId);
        if (scene && sceneEmpty) {
            delete scene.expect;
            delete scene.directBatchAt;
        }
        clearPendingTrialsAt(room, sceneId, removedAts);
    }
    function clearPendingTrialsAt(room, sceneId, removedAts) {
        for (const [uid, trial] of room.pending) {
            if (trial.scene === sceneId && removedAts.has(trial.at))
                room.pending.delete(uid);
        }
    }
    /**
     * 049：撤回按消息 ID 清场景状态：删该消息的 row，必要时清其场景的 expectation /
     * directBatchAt / 对应 pending trial，避免撤回消息继续作为【期望回复】依据。
     */
    function forgetMessage(scope, mid) {
        const room = rooms.get(scope);
        const id = String(mid ?? '').trim();
        if (!room || !id)
            return 0;
        const hit = room.rows.filter((row) => row.mid === id || row.ids.includes(id));
        if (!hit.length)
            return 0;
        room.rows = room.rows.filter((row) => !hit.includes(row));
        const sceneIds = new Set(hit.map((row) => row.scene).filter(Boolean));
        const removedAts = new Set(hit.map((row) => row.at));
        for (const sceneId of sceneIds)
            clearSceneRecallState(room, sceneId, removedAts);
        return hit.length;
    }
    /** 049：后续正文段更新已投递场景的等待期望（不新增 bot row） */
    function setExpect(scope, sent) {
        const room = rooms.get(scope);
        const scene = room?.scenes.get(String(sent?.sceneId ?? ''));
        if (!scene)
            return '';
        const targets = deliveryTargetsOf(sent);
        const expect = deliveryExpectOf(sent, targets);
        if (expect)
            scene.expect = expect;
        else
            delete scene.expect;
        const at = Number(sent?.at);
        if (Number.isFinite(at))
            scene.lastBotAt = Math.max(scene.lastBotAt ?? at, at);
        return scene.id;
    }
    return {
        observe,
        deliver,
        setExpect,
        forgetMessage,
        context,
        close(scope, sceneId) {
            const room = rooms.get(scope);
            const scene = room?.scenes.get(sceneId);
            if (!scene)
                return;
            scene.closed = true;
            delete scene.expect;
            delete scene.directBatchAt;
            for (const [uid, pending] of room.pending)
                if (pending.scene === sceneId)
                    room.pending.delete(uid);
        },
        confirmedQuote(scope, id, now) {
            const room = rooms.get(scope);
            const row = room && rowById(room, id);
            if (!row?.bot || now - row.at > SCENE_LIFETIME)
                return undefined;
            return row.receipts?.find((receipt) => receipt.mid === id)?.text;
        },
        clear(scope) {
            if (scope === undefined)
                rooms.clear();
            else
                rooms.delete(scope);
        },
        forgetRoom(chatId) {
            for (const key of rooms.keys()) {
                let id = key;
                try {
                    id = JSON.parse(key)[3] ?? key;
                }
                catch { }
                if (id === chatId)
                    rooms.delete(key);
            }
        },
        forgetPerson(uid) {
            for (const [key, room] of rooms) {
                forgetPersonInRoom(room, uid);
                if (!room.rows.length && !room.trials.length)
                    rooms.delete(key);
            }
        },
    };
}
