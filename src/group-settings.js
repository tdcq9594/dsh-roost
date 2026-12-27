import { resolvePolicy } from './roost-decide.js';
import { isOff, isOn } from './toggle.js';
const WRITE_COOLDOWN_MS = 60_000;
const MAX_OVERRIDE_ENTRIES = 500;
function isProbability(value) {
    return Number.isFinite(value) && value >= 0 && value <= 1;
}
// 工具声明与运行时校验共用白名单，Map 不接受原型链上的键。
const settings = new Map([
    ['interjectChance', { type: 'number', description: '旁听插话概率，0 到 1', valid: isProbability }],
    ['engagedEnabled', { type: 'boolean', description: '是否允许续接', valid: value => typeof value === 'boolean' }],
]);
function settingParameters() {
    return Object.fromEntries(Array.from(settings, ([key, { type, description }]) => [key, { type, description }]));
}
function humanMessage(message) {
    const id = message?.id;
    return !!id && !/^api-/i.test(id);
}
function groupOwnerId(s, chatId) {
    if (s?.chatKind !== 'group' || s.chatId !== chatId)
        return null;
    if (s.bucket !== 'owner')
        return null;
    return s.payload?.sender?.id;
}
function ownerMessages(s, chatId) {
    const uid = groupOwnerId(s, chatId);
    if (!uid || !humanMessage(s.payload))
        return [];
    if (!Array.isArray(s.turnMessages))
        return [];
    return s.turnMessages.filter(humanMessage).filter(m => m.senderId === uid);
}
/** 写入确认前复核：撤回/失效的消息不能再作为本轮确认依据。 */
function activeMessages(store, chatId, messages) {
    return messages.filter((message) => {
        const id = String(message?.id ?? '');
        if (!id)
            return false;
        try {
            if (typeof store.isRevoked === 'function' && store.isRevoked(chatId, message) === true)
                return false;
            if (typeof store.isRecalled === 'function' && store.isRecalled(chatId, message) === true)
                return false;
        }
        catch {
            return false;
        }
        return true;
    });
}
function parseChange(key, value) {
    if (!settings.get(key)?.valid(value))
        return null;
    return { readOnly: false, key, value, expected: `确认群设置 ${key}=${value}` };
}
function parseRequest(args) {
    if (!args || typeof args !== 'object')
        return null;
    if (Array.isArray(args))
        return null;
    const keys = Object.keys(args);
    if (!keys.length)
        return { readOnly: true };
    if (keys.length !== 1)
        return null;
    const [key] = keys;
    return parseChange(key, args[key]);
}
function withGroupOverride(cfg, chatId, key, value) {
    const host = cfg.roostHost;
    const { decide } = host;
    const group = { ...decide.overrides?.[chatId], [key]: value };
    const overrides = { ...decide.overrides, [chatId]: group };
    return { ...cfg, roostHost: { ...host, decide: { ...decide, overrides } } };
}
function overrideTable(cfg) {
    const table = cfg?.roostHost?.decide?.overrides;
    return table && typeof table === 'object' && !Array.isArray(table) ? table : {};
}
function hasOverride(cfg, chatId) {
    return Object.prototype.hasOwnProperty.call(overrideTable(cfg), chatId);
}
function overrideCount(cfg) {
    return Object.keys(overrideTable(cfg)).length;
}
function savedSetting(cfg, chatId, key, value) {
    const entry = overrideTable(cfg)[chatId];
    if (!entry)
        return false;
    if (entry[key] !== value)
        return false;
    return resolvePolicy(cfg, chatId)[key] === value;
}
/** 只有保存并读回成功才占用本群的写入冷却。 */
function persistSetting(store, { cfg, chatId, policy }, { key, value }) {
    const t = store.now();
    const last = store.last.get(chatId);
    if (last !== undefined && t - last < WRITE_COOLDOWN_MS)
        return { ok: false, code: 'cooldown' };
    if (!hasOverride(cfg, chatId) && overrideCount(cfg) >= MAX_OVERRIDE_ENTRIES) {
        return { ok: false, code: 'capacity', message: `群设置覆写已达上限 ${MAX_OVERRIDE_ENTRIES} 条，无法新增本群` };
    }
    store.save(withGroupOverride(cfg, chatId, key, value));
    if (!savedSetting(store.read(), chatId, key, value))
        return { ok: false, code: 'storage_error' };
    store.last.set(chatId, t);
    return { ok: true, code: 'updated', [key]: value, detail: `${key} ${policy[key]} -> ${value}` };
}
function writeSetting(store, group, request, messages) {
    const { key, value, expected } = request;
    if (!messages.some(m => String(m.text).trim() === expected)) {
        return { ok: false, code: 'confirmation_required', message: `请主人在本群单独说“${expected}”` };
    }
    if (group.policy[key] === value)
        return { ok: true, code: 'unchanged' };
    if (isOn(group.cfg.dryRun))
        return { ok: false, code: 'dry_run' };
    return persistSetting(store, group, request);
}
function applyRequest(store, chatId, request, messages) {
    try {
        const cfg = store.read();
        const policy = resolvePolicy(cfg, chatId);
        if (isOff(cfg.enabled) || policy.responseMode !== 'chat')
            return { ok: false, code: 'disabled' };
        if (!request.readOnly)
            return writeSetting(store, { chatId, cfg, policy }, request, messages);
        const { interjectChance, engagedEnabled } = policy;
        return { ok: true, code: 'read', interjectChance, engagedEnabled };
    }
    catch {
        return { ok: false, code: 'storage_error' };
    }
}
function executeSetting(store, chatId, speaker, args) {
    const messages = ownerMessages(speaker(), chatId);
    if (!messages.length)
        return { ok: false, code: 'forbidden' };
    const request = parseRequest(args);
    if (!request)
        return { ok: false, code: 'invalid' };
    return applyRequest(store, chatId, request, activeMessages(store, chatId, messages));
}
function auditResult(audit, chatId, { detail, ...response }) {
    const note = [response.code, detail].filter(Boolean).join(' ');
    audit({ op: 'group_settings', chatId, note });
    return response;
}
function groupTool(store, chatId, speaker) {
    return {
        name: 'group_settings',
        description: '主人查询本群接话设置时空参调用。一次只改一个键，须主人本轮原话“确认群设置 键=值”，例如“确认群设置 interjectChance=0.1”。',
        parameters: settingParameters(),
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(args = {}) {
            const result = executeSetting(store, chatId, speaker, args);
            return auditResult(store.audit, chatId, result);
        },
    };
}
/** 只允许当轮主人原话中逐字确认的单键写入。冷却按宿主/群共享，不跟 agent 重挂重置。 */
export function createGroupSettings({ read, save, audit, now = Date.now, isRecalled, isRevoked }) {
    const store = { read, save, now, audit, isRecalled, isRevoked, last: new Map() };
    return (chatId, speaker) => groupTool(store, chatId, speaker);
}
