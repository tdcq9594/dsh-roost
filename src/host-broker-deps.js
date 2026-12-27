import { trimPersonaBody } from './personas.js';
/* ---------------- 代发决断（brokerReview）依赖组装与主人档案查找（任务 020） ---------------- */
function brokerDepText(value) {
    return String(value ?? '');
}
function profileKey(value) {
    return brokerDepText(value).trim().toLowerCase();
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
function brokerProfileMatches(row, want) {
    if (profileKey(row.key) === want)
        return true;
    if (!Array.isArray(row.aliases))
        return false;
    return row.aliases.some(alias => profileKey(alias) === want);
}
/** 遗忘名单查询失败时按「已遗忘」排除，与 profiles.render 隐私口径一致。 */
function profilePermission(isForgotten) {
    const forgotten = typeof isForgotten === 'function' ? isForgotten : undefined;
    return (row) => {
        if (row == null || row.noMemory)
            return false;
        return brokerDepSafe(() => forgotten?.(brokerDepText(row.key)) !== true, false);
    };
}
function recentProfiles(profiles) {
    if (typeof profiles?.recent !== 'function')
        return [];
    const rows = brokerDepSafe(() => profiles.recent(), []);
    return Array.isArray(rows) ? rows : [];
}
/** 找主人档案：过滤 noMemory 与已遗忘行，与 profiles.render 口径一致（调用方负责 profiles.enabled 开关） */
export function findBrokerProfile(profilesObj, ownerKey, isForgottenFn) {
    const want = profileKey(ownerKey);
    if (!want)
        return null;
    const canRead = profilePermission(isForgottenFn);
    const match = recentProfiles(profilesObj).find(row => canRead(row) && brokerProfileMatches(row, want));
    return match ?? null;
}
function personaLimit(cfg) {
    const limit = Number(cfg?.persona?.maxChars);
    return limit > 0 ? limit : 0;
}
/** 与主会话同一套人格解析：keywordPick > bySender > byChat > current（personaCfgFor），再叠 getPersonaOverride */
function brokerPersonaBodyText(e, chatId, senderId) {
    const personaCfg = e.personaCfgFor({ chatId, senderId });
    const persona = e.personasOf().resolve(chatId, personaCfg);
    const maxChars = personaLimit(e.cfgOf());
    const override = brokerDepSafe(() => e.memoryOf().getPersonaOverride(chatId, e.aliasesOf(chatId)), '');
    if (typeof override === 'string' && override)
        return `（本群临时人设）\n${override}`;
    return trimPersonaBody(persona?.body, maxChars);
}
/** 直调提供器和上层检查共用同一开关。每次读取时再取当前主人和配置。 */
function brokerHistoryReaders(e) {
    const profilesEnabledOf = () => e.cfgOf()?.profiles?.enabled === true;
    const memoryOffOf = (chatId, senderId) => e.memoryOff(chatId, senderId || e.ownerId()) === true;
    return {
        memoryOffOf, profilesEnabledOf,
        profileOf(ownerKey) {
            if (!profilesEnabledOf())
                return null;
            return findBrokerProfile(e.profilesOf(), ownerKey, e.isForgotten);
        },
        memoryOf(chatId) {
            if (memoryOffOf(chatId))
                return null;
            return e.memoryOf();
        },
        recentChatOf(chatId, limit) {
            if (memoryOffOf(chatId))
                return [];
            // 保留 bot 主动话，digest、占位和角色仍由 broker-review 过滤。
            return e.journalOf().listChat(chatId, limit, e.aliasesOf(chatId));
        },
    };
}
/**
 * brokerReview 依赖闭包工厂（从 apply 抽出便于行为测试；所有数据源经零参 getter 惰性读取，避开 TDZ）。
 * 双层收口中的「源头不读」层：即便上层绕开谓词直调提供器，关闭态 memoryOf/profileOf/recentChatOf 也不读数据。
 */
export function buildBrokerReviewDeps(env) {
    const e = env || {};
    const history = brokerHistoryReaders(e);
    return {
        enabledOf: () => e.extPanelOf().enabled(),
        ownerIdOf: () => brokerDepText(e.ownerId()),
        ownerNameOf: () => brokerDepText(e.cfgOf()?.ownerName || '主人'),
        memoryOffOf: history.memoryOffOf,
        profilesEnabledOf: history.profilesEnabledOf,
        personaTextOf: (chatId, senderId) => brokerPersonaBodyText(e, chatId, senderId),
        moodTextOf: () => {
            const mood = e.moodOf();
            return brokerDepText(mood ? mood.text() : '');
        },
        profileOf: history.profileOf,
        memoryOf: history.memoryOf,
        aliasesOf: (chatId) => e.aliasesOf(chatId),
        recentChatOf: history.recentChatOf,
        runTurn: (prompt, opts) => e.runTurn(prompt, opts),
        log: e.log,
    };
}
