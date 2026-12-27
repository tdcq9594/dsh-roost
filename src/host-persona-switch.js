import { pickPersonaId } from './personas.js';
/**
 * 009（002 ⑤-2）：换人格后是否需要清掉该会话的 DSH 会话映射（纯函数）。
 *
 * 返回要清的**会话存储键 `sessionKey`**；空串 = 不重置。规则：
 *   · 开关不是显式 `true`（默认关）→ 不重置（旧行为逐字节不变）；
 *   · 没有 sessionKey/chatId（全局人格切换无法定位单个会话）→ 不重置，保持原行为；
 *   · 前后人格相同（no-op）或新人格为空 → 不重置；
 *   · 否则返回 trim 后的 sessionKey（缺省兼容取 chatId），由调用方执行 `resetSessionFor`。
 */
export function personaSwitchResetTarget({ enabled = false, chatId = '', sessionKey = '', prevPersona = '', nextPersona = '' } = {}) {
    if (enabled !== true)
        return '';
    const cid = String(sessionKey || chatId || '').trim();
    if (!cid)
        return '';
    const next = String(nextPersona ?? '').trim();
    if (!next)
        return '';
    const prev = String(prevPersona ?? '').trim();
    if (prev === next)
        return '';
    return cid;
}
function mapGetOrEmptyStr(map, key) {
    return map ? map.get(key) || '' : '';
}
/** 读临时切人格缓存：先查原始 chatId，再回退 sessionKey（兼容旧混写内存键） */
export function runtimePickOf(pickMap, chatId, sessionKey) {
    const direct = mapGetOrEmptyStr(pickMap, chatId);
    if (direct)
        return direct;
    const sk = String(sessionKey || '').trim();
    if (!sk)
        return '';
    if (sk === chatId)
        return '';
    return mapGetOrEmptyStr(pickMap, sk);
}
/** 按统一键口径求某会话当前生效人格：原始 chatId 查 byChat/keywordPick，sessionKey 作旧键回退 */
export function pickSessionPersonaId(personaCfg, pickMap, chatId, sessionKey) {
    return String(pickPersonaId({
        persona: personaCfg || {}, chatId, sessionKey,
        runtimePick: runtimePickOf(pickMap, chatId, sessionKey),
    }) || '');
}
export function deleteMapKeys(map, keys) {
    for (const k of keys.filter(Boolean))
        map.delete(k);
}
export function setNoteForKeys(noteMap, keys, note) {
    if (!note)
        return;
    for (const k of keys.filter(Boolean))
        noteMap.set(k, note);
}
export function resetKeyList(pa, pb) {
    return [...new Set([pa.chatId, pa.sessionKey, pb.chatId, pb.sessionKey].filter(Boolean))];
}
function rowMatchesResetKey(row, keySet) {
    /** keySet 是精确的存储键（人格隔离下已带 `::p:<人格>` 后缀），不再按 unscopeKey 泛匹配同群其它人格/共享键 */
    return keySet.has(String(row.chatId));
}
export function liveResetRows(rows, keySet) {
    return rows.filter((r) => rowMatchesResetKey(r, keySet)).filter((r) => Boolean(r.sessionId));
}
export function resetRowOpts(row) {
    return {
        preset: row.preset || '', title: row.title || '', kind: row.kind || '',
        originChatId: row.originChatId || '',
    };
}
export function mergeSessionKeyEntry(out, key, rawOrigin, rawKind) {
    if (!key)
        return;
    const prev = out.get(key);
    out.set(key, {
        chatId: key, sessionKey: key,
        originChatId: String(rawOrigin || prev?.originChatId || ''),
        kind: String(rawKind || prev?.kind || ''),
    });
}
function extSwitchNote(label, cleared) {
    return cleared
        ? '说话方式刚回到全局设定。回一句确认即可。'
        : `说话方式刚换成「${label}」，从这一轮起按新的来，别延续之前的语气。`;
}
/**
 * 扩展 `session.configure` 切人格后的宿主收尾（由 `onSwitched` 调用，独立导出供离线直测真实链路）。
 * `chatId`（personaKey）管 `keywordPick`/`keywordNote` 与 `byChat`，`sessionKey` 管会话重置；两者分离。
 * `cleared`（可选）：清除人格时写回落到全局/默认的提示；`remember`（可选）：刷新会话人格缓存。
 * `deps` = `{ prevCfg, cfg, keywordPick, keywordNote, resolveKeys, switchEnabled, resetSession, remember? }`。
 */
export function runExtPersonaSwitch(deps, chatId, label, opts = {}) {
    const { prevCfg, cfg, keywordPick, keywordNote, resolveKeys, switchEnabled, resetSession } = deps;
    const cid = String(chatId || '').trim();
    if (!cid)
        return { target: '' };
    const sk = String(resolveKeys(cid).sessionKey || cid);
    const cleared = opts?.cleared === true;
    const prevId = pickSessionPersonaId(prevCfg?.persona || cfg.persona, keywordPick, cid, sk);
    deleteMapKeys(keywordPick, [cid, sk]);
    keywordNote.set(cid, extSwitchNote(label, cleared));
    const nextId = pickSessionPersonaId(cfg.persona, null, cid, sk);
    const target = personaSwitchResetTarget({
        enabled: switchEnabled === true, chatId: cid, sessionKey: sk, prevPersona: prevId, nextPersona: nextId,
    });
    if (target)
        resetSession(cid, target, [prevId, nextId]);
    if (typeof deps.remember === 'function')
        deps.remember(sk, nextId);
    return { personaKey: cid, sessionKey: sk, prevId, nextId, target, cleared };
}
/** 该发送者在指定会话/人格配置下的实际生效人格（bySender > byChat > current，临时选择最高） */
function senderEffectiveId(job) {
    return String(pickPersonaId({
        persona: job.personaCfg || {}, chatId: job.chatId, sessionKey: job.sessionKey, senderId: job.senderId,
        runtimePick: runtimePickOf(job.keywordPick, job.chatId, job.sessionKey),
    }) || 'default');
}
function bySenderNoteOf(id) {
    return id
        ? `说话方式刚换成「${id}」，从这一轮起按新的来，别延续之前的语气。`
        : '说话方式刚回到全局设定。回一句确认即可。';
}
function resetBySenderChange(deps, item) {
    const target = personaSwitchResetTarget({
        enabled: deps.switchEnabled === true,
        chatId: item.personaKey, sessionKey: item.sessionKey,
        prevPersona: item.prevId, nextPersona: item.nextId,
    });
    if (target)
        deps.resetSession(item.personaKey, target, [item.prevId, item.nextId]);
}
function bySenderTargetKeys(base, explicit, resolveKeys, input) {
    const keys = explicit || resolveKeys(base);
    const personaKey = String(keys.chatId || base).trim();
    const sessionKey = String(keys.sessionKey || base).trim();
    return { personaKey, sessionKey, keyList: [personaKey, sessionKey, base, input].filter(Boolean) };
}
function bySenderAffectedOf(job) {
    const { deps, base, explicit, senderId, input, id } = job;
    const { prevCfg, cfg, keywordPick, keywordNote, resolveKeys } = deps;
    const { personaKey, sessionKey, keyList } = bySenderTargetKeys(base, explicit, resolveKeys, input);
    const prevId = senderEffectiveId({ personaCfg: prevCfg?.persona || cfg.persona, chatId: personaKey, sessionKey, senderId, keywordPick });
    if (explicit)
        deleteMapKeys(keywordPick, keyList);
    const nextId = senderEffectiveId({ personaCfg: cfg.persona, chatId: personaKey, sessionKey, senderId, keywordPick });
    if (prevId === nextId)
        return null;
    const item = { personaKey, sessionKey, prevId, nextId };
    resetBySenderChange(deps, item);
    setNoteForKeys(keywordNote, keyList, bySenderNoteOf(id));
    return item;
}
/** 会话行归并成可判定归属的条目（兼容旧调用只给 sessionBases 字符串列表） */
function normalizeSessionEntry(row) {
    return typeof row === 'string'
        ? { chatId: row, sessionKey: row, originChatId: '', kind: '' }
        : row;
}
function hasSessionEntryKey(row) {
    return Boolean(row && (row.chatId || row.sessionKey));
}
function sessionRows(deps) {
    if (typeof deps.sessionEntries === 'function')
        return deps.sessionEntries() || [];
    if (typeof deps.sessionBases === 'function')
        return deps.sessionBases() || [];
    return [];
}
function bySenderSessionEntries(deps) {
    return sessionRows(deps).map(normalizeSessionEntry).filter(hasSessionEntryKey);
}
function entryKindExcluded(entry) {
    const kind = String(entry?.kind || '').trim().toLowerCase();
    return kind === 'group' || kind === 'guild';
}
function entrySenderIds(base, resolved, entry) {
    return [base, resolved?.chatId, resolved?.sessionKey, entry?.chatId, entry?.originChatId]
        .map((x) => String(x || '').trim()).filter(Boolean);
}
function entrySessionKey(base, resolved, entry) {
    return String(resolved?.sessionKey || entry?.sessionKey || base || '').trim();
}
/**
 * 能否确认这个会话属于该发送者：只认私聊/私信这类可明确对应的键关系；
 * 群聊 / 频道 / 来源不明的会话一律不直接动（留待发送者下次真实发言再判）。
 */
function senderOwnedSessionOf(senderId, base, resolved, entry) {
    const sid = String(senderId || '').trim();
    if (!sid || entryKindExcluded(entry))
        return false;
    const sk = entrySessionKey(base, resolved, entry);
    if (sk.startsWith('guild:'))
        return false;
    return entrySenderIds(base, resolved, entry).includes(sid) || sk === `dm:${sid}`;
}
function bySenderMapId(personaCfg, sid) {
    const map = personaCfg?.bySender && typeof personaCfg.bySender === 'object' ? personaCfg.bySender : {};
    return String(map[sid] || '').trim();
}
function clonePersonaCfg(personaCfg) {
    try {
        return structuredClone(personaCfg || {});
    }
    catch {
        return { ...(personaCfg || {}) };
    }
}
/** 未带 chatId 的按人改/清：登记待发送者下次真实发言时再按会话判定 */
function registerPendingBySenderChange(deps, sid, id) {
    const pending = deps.pending;
    if (!pending || typeof pending.set !== 'function')
        return;
    if (bySenderMapId(deps.prevCfg?.persona, sid) === bySenderMapId(deps.cfg?.persona, sid))
        return;
    pending.delete(sid);
    pending.set(sid, {
        prevPersona: clonePersonaCfg(deps.prevCfg?.persona || deps.cfg?.persona),
        id: String(id || '').trim(),
        done: new Set(),
    });
    if (pending.size > 300)
        pending.delete(pending.keys().next().value);
}
function recordChange(batch, base, keys, input) {
    const { deps, senderId, id } = batch;
    const explicit = input ? keys : null;
    const item = bySenderAffectedOf({ deps, base, explicit, senderId, input, id });
    if (item)
        batch.affected.push(item);
    batch.processed.push(String(keys.chatId || base || '').trim(), String(keys.sessionKey || base || '').trim());
}
function resolveSession(deps, base) {
    if (typeof deps.resolveKeys === 'function')
        return deps.resolveKeys(base);
    return { chatId: base, sessionKey: base };
}
function processKnownSessions(batch) {
    const { deps, senderId, id } = batch;
    for (const entry of bySenderSessionEntries(deps)) {
        const base = String(entry.sessionKey || entry.chatId || '').trim();
        if (!base)
            continue;
        const keys = resolveSession(deps, base);
        if (senderOwnedSessionOf(senderId, base, keys, entry))
            recordChange(batch, base, keys, '');
        else
            batch.deferred++;
    }
    registerPendingBySenderChange(deps, senderId, id);
}
function markBySenderProcessed(deps, sid, keys) {
    const rec = deps.pending && typeof deps.pending.get === 'function' ? deps.pending.get(sid) : null;
    if (!rec)
        return;
    if (!rec.done)
        rec.done = new Set();
    for (const k of keys.filter(Boolean))
        rec.done.add(k);
}
/**
 * `/personas/by-sender` 改/清后的收尾（与 use/unuse 同一口径，独立导出供离线直测）：
 * 显式带 `chatId` 只处理该会话（036-2a）；未带时只直接处理能确认属于该发送者的私聊/私信会话，
 * 群聊/频道/来源不明的会话登记待处理，等发送者下次真实发言时按当时生效人格再判，不误清无关会话。
 * `deps` = `{ prevCfg, cfg, keywordPick, keywordNote, resolveKeys, sessionEntries?, sessionBases?, switchEnabled, resetSession, pending? }`。
 */
export function runBySenderPersonaChange(deps, senderId, chatIdInput, id) {
    const sid = String(senderId || '').trim();
    if (!sid)
        return { changed: 0, affected: [], deferred: 0 };
    const input = String(chatIdInput || '').trim();
    const explicit = input ? deps.resolveKeys(input) : null;
    const batch = { deps, senderId: sid, id, affected: [], processed: [], deferred: 0 };
    if (explicit)
        recordChange(batch, explicit.sessionKey || explicit.chatId, explicit, input);
    else
        processKnownSessions(batch);
    markBySenderProcessed(deps, sid, batch.processed);
    return { changed: batch.affected.length, affected: batch.affected, deferred: batch.deferred };
}
function pendingRecordFor(deps, sid) {
    const pending = deps?.pending;
    if (!sid || !pending || typeof pending.get !== 'function')
        return null;
    return pending.get(sid) || null;
}
function pendingTurnKeys(chatId, sessionKey) {
    const cid = String(chatId || '').trim();
    const sk = String(sessionKey || cid).trim();
    if (!cid && !sk)
        return null;
    return { cid, sk, doneKey: sk || cid };
}
function pendingDoneAdd(rec, doneKey) {
    if (!rec.done)
        rec.done = new Set();
    rec.done.add(doneKey);
    if (rec.done.size > 300)
        rec.done.delete(rec.done.values().next().value);
}
function pendingEffectiveId(personaCfg, sid, cid, sk, pick) {
    return String(pickPersonaId({
        persona: personaCfg || {}, chatId: cid, sessionKey: sk, senderId: sid, runtimePick: pick,
    }) || 'default');
}
/**
 * 发送者下次在某个会话真实发言时，处理之前登记未确认的按人改/清：
 * 比较该会话在旧/新配置下的实际生效人格，确实变化才按开关重置旧/新人格键并只给该会话写提示，
 * 同时刷新人格缓存；同一发送者同一会话只处理一次（done 去重），未变化不动作。
 */
export function runPendingBySenderPersonaForTurn(deps, senderId, chatId, sessionKey) {
    const sid = String(senderId || '').trim();
    const rec = pendingRecordFor(deps, sid);
    if (!rec)
        return { changed: false };
    const keys = pendingTurnKeys(chatId, sessionKey);
    if (!keys)
        return { changed: false };
    if (rec.done && rec.done.has(keys.doneKey))
        return { changed: false, skipped: true };
    pendingDoneAdd(rec, keys.doneKey);
    return applyPendingChange(deps, rec, keys, sid);
}
function applyPendingChange(deps, rec, keys, sid) {
    const { cid, sk } = keys;
    const pick = runtimePickOf(deps.keywordPick, cid, sk);
    const prevId = pendingEffectiveId(rec.prevPersona, sid, cid, sk, pick);
    const nextId = pendingEffectiveId(deps.cfg?.persona, sid, cid, sk, pick);
    if (prevId === nextId)
        return { changed: false, prevId, nextId };
    const item = { personaKey: cid, sessionKey: sk, prevId, nextId };
    resetBySenderChange(deps, item);
    setNoteForKeys(deps.keywordNote, [cid, sk], bySenderNoteOf(rec.id));
    if (typeof deps.remember === 'function')
        deps.remember(sk, nextId);
    return { changed: true, ...item };
}
