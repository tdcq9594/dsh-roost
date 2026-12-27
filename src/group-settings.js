import { resolvePolicy } from './roost-decide.js';
import { isOff, isOn } from './toggle.js';
function ownerMessages(s, chatId) {
    const uid = s?.payload?.sender?.id;
    if (s?.chatKind !== 'group' || s.chatId !== chatId || s.bucket !== 'owner'
        || !uid || !s.payload.id || /^api-/i.test(s.payload.id) || !Array.isArray(s.turnMessages))
        return [];
    return s.turnMessages.filter(m => m?.id && !/^api-/i.test(m.id) && m.senderId === uid);
}
function valid(key, value) {
    if (key === 'interjectChance')
        return Number.isFinite(value) && value >= 0 && value <= 1;
    return key === 'engagedEnabled' && typeof value === 'boolean';
}
/** 只允许当轮主人原话中逐字确认的单键写入。冷却按宿主/群共享，不跟 agent 重挂重置。 */
export function createGroupSettings({ read, save, audit, now = Date.now }) {
    const last = new Map();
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
            const finish = (ok, code, extra = {}, detail = '') => {
                audit({ op: 'group_settings', chatId, note: [code, detail].filter(Boolean).join(' ') });
                return { ok, code, ...extra };
            };
            const messages = ownerMessages(speaker(), chatId);
            if (!messages.length)
                return finish(false, 'forbidden');
            if (!args || typeof args !== 'object' || Array.isArray(args))
                return finish(false, 'invalid');
            const keys = Object.keys(args);
            const key = keys[0];
            if (keys.length > 1 || (keys.length && !valid(key, args[key])))
                return finish(false, 'invalid');
            try {
                const cfg = read();
                const policy = resolvePolicy(cfg, chatId);
                if (isOff(cfg.enabled) || policy.responseMode !== 'chat')
                    return finish(false, 'disabled');
                if (!keys.length)
                    return finish(true, 'read', {
                        interjectChance: policy.interjectChance, engagedEnabled: policy.engagedEnabled,
                    });
                const value = args[key];
                const expected = `确认群设置 ${key}=${value}`;
                if (!messages.some(m => String(m.text).trim() === expected)) {
                    return finish(false, 'confirmation_required', { message: `请主人在本群单独说“${expected}”` });
                }
                if (policy[key] === value)
                    return finish(true, 'unchanged');
                if (isOn(cfg.dryRun))
                    return finish(false, 'dry_run');
                const t = now();
                if (last.has(chatId) && t - last.get(chatId) < 60_000)
                    return finish(false, 'cooldown');
                const host = cfg.roostHost;
                const decide = host.decide;
                const overrides = { ...decide.overrides, [chatId]: { ...decide.overrides?.[chatId], [key]: value } };
                save({ ...cfg, roostHost: { ...host, decide: { ...decide, overrides } } });
                last.set(chatId, t);
                return finish(true, 'updated', { [key]: value }, `${key} ${policy[key]} -> ${value}`);
            }
            catch {
                return finish(false, 'storage_error');
            }
        },
    });
}
