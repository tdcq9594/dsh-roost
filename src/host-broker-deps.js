import { trimPersonaBody } from './personas.js';
/* ---------------- 代发决断（brokerReview）依赖组装与主人档案查找（任务 020） ---------------- */
function brokerDepField(obj, key, fallback = undefined) {
    if (obj == null)
        return fallback;
    return obj[key] == null ? fallback : obj[key];
}
function brokerDepText(v) {
    return v == null ? '' : String(v);
}
function brokerDepSafe(fn, fallback) {
    try {
        const v = fn();
        return v === undefined ? fallback : v;
    }
    catch {
        return fallback;
    }
}
function brokerProfileMatches(r, want) {
    if (r == null || !want)
        return false;
    const key = brokerDepText(r.key).trim().toLowerCase();
    if (key === want)
        return true;
    const aliases = brokerDepField(r, 'aliases', []);
    if (!Array.isArray(aliases))
        return false;
    return aliases.some((a) => brokerDepText(a).trim().toLowerCase() === want);
}
function brokerProfileExcluded(r, isForgottenFn) {
    if (r == null)
        return true;
    if (brokerDepField(r, 'noMemory', false))
        return true;
    if (typeof isForgottenFn !== 'function')
        return false;
    /** 遗忘名单查询失败时按「已遗忘」排除，与 profiles.render 隐私口径一致 */
    return brokerDepSafe(() => isForgottenFn(brokerDepText(r.key)) === true, true);
}
function brokerProfileMatchRow(r, want, isForgottenFn) {
    if (brokerProfileExcluded(r, isForgottenFn))
        return false;
    return brokerProfileMatches(r, want);
}
function brokerHasRecentApi(obj) {
    return obj != null && typeof obj.recent === 'function';
}
/** 找主人档案：过滤 noMemory 与已遗忘行，与 profiles.render 口径一致（调用方负责 profiles.enabled 开关） */
export function findBrokerProfile(profilesObj, ownerKey, isForgottenFn) {
    const want = brokerDepText(ownerKey).trim().toLowerCase();
    if (!want)
        return null;
    if (!brokerHasRecentApi(profilesObj))
        return null;
    const rows = brokerDepSafe(() => profilesObj.recent(), []);
    const list = Array.isArray(rows) ? rows : [];
    return list.find((r) => brokerProfileMatchRow(r, want, isForgottenFn)) || null;
}
/** 与主会话同一套人格解析：keywordPick > bySender > byChat > current（personaCfgFor），再叠 getPersonaOverride */
function brokerPersonaBodyText(e, chatId, senderId) {
    const personaCfg = e.personaCfgFor({ chatId, senderId });
    const persona = e.personasOf().resolve(chatId, personaCfg) || {};
    const cfg = e.cfgOf() || {};
    const rawMax = Number(cfg.persona?.maxChars);
    const maxChars = rawMax > 0 ? rawMax : 0;
    const override = brokerDepSafe(() => e.memoryOf().getPersonaOverride(chatId, e.aliasesOf(chatId)), '');
    const overrideText = typeof override === 'string' ? override : '';
    if (overrideText)
        return `（本群临时人设）\n${overrideText}`;
    return trimPersonaBody(persona.body, maxChars);
}
function brokerProfEnabled(e) {
    const cfg = e.cfgOf();
    return cfg?.profiles?.enabled === true;
}
function brokerMemClosed(e, chatId) {
    return e.memoryOff(chatId, e.ownerId()) === true;
}
function brokerMemoryOffFlag(e, chatId, senderId) {
    const sid = senderId || e.ownerId();
    return e.memoryOff(chatId, sid) === true;
}
function brokerOwnerName(e) {
    const cfg = e.cfgOf();
    return brokerDepText(cfg?.ownerName || '主人');
}
function brokerMoodText(e) {
    const m = e.moodOf();
    return brokerDepText(m ? m.text() : '');
}
function brokerProfileOf(e, ownerKey) {
    if (!brokerProfEnabled(e))
        return null;
    return findBrokerProfile(e.profilesOf(), ownerKey, e.isForgotten);
}
function brokerMemoryOf(e, chatId) {
    if (brokerMemClosed(e, chatId))
        return null;
    return e.memoryOf();
}
function brokerRecentChatOf(e, chatId, limit) {
    if (brokerMemClosed(e, chatId))
        return [];
    // listChat 一次取回 chat + bot proactive，由 broker-review 内过滤 digest/占位/角色（避免漏掉 bot 主动话导致复读误判）
    return e.journalOf().listChat(chatId, limit, e.aliasesOf(chatId));
}
/**
 * brokerReview 依赖闭包工厂（从 apply 抽出便于行为测试；所有数据源经零参 getter 惰性读取，避开 TDZ）。
 * 双层收口中的「源头不读」层：即便上层绕开谓词直调提供器，关闭态 memoryOf/profileOf/recentChatOf 也不读数据。
 */
export function buildBrokerReviewDeps(env) {
    const e = env || {};
    return {
        enabledOf: () => e.extPanelOf().enabled(),
        ownerIdOf: () => brokerDepText(e.ownerId()),
        ownerNameOf: () => brokerOwnerName(e),
        memoryOffOf: (chatId, senderId) => brokerMemoryOffFlag(e, chatId, senderId),
        profilesEnabledOf: () => brokerProfEnabled(e),
        personaTextOf: (chatId, senderId) => brokerPersonaBodyText(e, chatId, senderId),
        moodTextOf: () => brokerMoodText(e),
        profileOf: (ownerKey) => brokerProfileOf(e, ownerKey),
        memoryOf: (chatId) => brokerMemoryOf(e, chatId),
        aliasesOf: (chatId) => e.aliasesOf(chatId),
        recentChatOf: (chatId, limit) => brokerRecentChatOf(e, chatId, limit),
        runTurn: (prompt, opts) => e.runTurn(prompt, opts),
        log: e.log,
    };
}
