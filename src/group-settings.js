import { resolvePolicy } from './roost-decide.js';
import { isOff, isOn } from './toggle.js';
const WRITE_COOLDOWN_MS = 60_000;
function humanMessage(id) {
    return !!id && !/^api-/i.test(id);
}
function ownerMessages(s, chatId) {
    if (s?.chatKind !== 'group' || s.chatId !== chatId || s.bucket !== 'owner')
        return [];
    const uid = s.payload?.sender?.id;
    if (!uid || !humanMessage(s.payload.id) || !Array.isArray(s.turnMessages))
        return [];
    return s.turnMessages.filter(m => humanMessage(m?.id) && m.senderId === uid);
}
function valid(key, value) {
    if (key === 'interjectChance')
        return Number.isFinite(value) && value >= 0 && value <= 1;
    return key === 'engagedEnabled' && typeof value === 'boolean';
}
function parseRequest(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args))
        return null;
    const keys = Object.keys(args);
    if (!keys.length)
        return { readOnly: true };
    if (keys.length !== 1)
        return null;
    const [key] = keys;
    const value = args[key];
    return valid(key, value) ? { readOnly: false, key, value } : null;
}
function withGroupOverride(cfg, chatId, key, value) {
    const host = cfg.roostHost;
    const { decide } = host;
    const group = { ...decide.overrides?.[chatId], [key]: value };
    const overrides = { ...decide.overrides, [chatId]: group };
    return { ...cfg, roostHost: { ...host, decide: { ...decide, overrides } } };
}
function writeSetting(store, { chatId, cfg, policy, request, messages }) {
    const { key, value } = request;
    const expected = `确认群设置 ${key}=${value}`;
    if (!messages.some(m => String(m.text).trim() === expected)) {
        return { ok: false, code: 'confirmation_required', message: `请主人在本群单独说“${expected}”` };
    }
    if (policy[key] === value)
        return { ok: true, code: 'unchanged' };
    if (isOn(cfg.dryRun))
        return { ok: false, code: 'dry_run' };
    const t = store.now();
    const last = store.last.get(chatId);
    if (last !== undefined && t - last < WRITE_COOLDOWN_MS)
        return { ok: false, code: 'cooldown' };
    store.save(withGroupOverride(cfg, chatId, key, value));
    store.last.set(chatId, t);
    return { ok: true, code: 'updated', [key]: value, detail: `${key} ${policy[key]} -> ${value}` };
}
function applyRequest(store, chatId, speaker, args) {
    const messages = ownerMessages(speaker(), chatId);
    if (!messages.length)
        return { ok: false, code: 'forbidden' };
    const request = parseRequest(args);
    if (!request)
        return { ok: false, code: 'invalid' };
    try {
        const cfg = store.read();
        const policy = resolvePolicy(cfg, chatId);
        if (isOff(cfg.enabled) || policy.responseMode !== 'chat')
            return { ok: false, code: 'disabled' };
        if (!request.readOnly)
            return writeSetting(store, { chatId, cfg, policy, request, messages });
        const { interjectChance, engagedEnabled } = policy;
        return { ok: true, code: 'read', interjectChance, engagedEnabled };
    }
    catch {
        return { ok: false, code: 'storage_error' };
    }
}
/** 只允许当轮主人原话中逐字确认的单键写入。冷却按宿主/群共享，不跟 agent 重挂重置。 */
export function createGroupSettings({ read, save, audit, now = Date.now }) {
    const store = { read, save, now, last: new Map() };
    return (chatId, speaker) => ({
        name: 'group_settings',
        description: '主人查询本群接话设置时空参调用。一次只改一个键，须主人本轮原话“确认群设置 键=值”，例如“确认群设置 interjectChance=0.1”。',
        parameters: {
            interjectChance: { type: 'number', description: '旁听插话概率，0 到 1' },
            engagedEnabled: { type: 'boolean', description: '是否允许续接' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(args = {}) {
            const { detail = '', ...response } = applyRequest(store, chatId, speaker, args);
            const note = [response.code, detail].filter(Boolean).join(' ');
            audit({ op: 'group_settings', chatId, note });
            return response;
        },
    });
}
