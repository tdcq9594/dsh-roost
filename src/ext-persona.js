/**
 * 扩展侧的人格接口（`/v1/personas*` 与 `/v1/session.configure`）
 * =================================================================
 *
 * 为什么单独一个模块：`host.js` 一万多行，而这一组是**纯逻辑**——校验入参、
 * 读改写配置、调人格库。抽出来才能单测（`test/ext-persona.test.js`），
 * 也才不会为了加一个字段又去动那个文件。
 *
 * ## 它补的是什么缺口
 *
 * `/v1/session.configure` 早在路由表里声明过（scope `prompt:write`），但一直
 * 没接线，恒回 501。扩展想「把某个群换成另一个人格」时没有任何入口，
 * 而面板那边 `/personas/use` 是现成的——两边能力不对等，反馈里说的
 * 「没有修改人格接口」就是这件事。
 *
 * 第一版只补了「切」和「改正文」，用户接着问「新建人格呢」——确实缺。
 * 现在这一组是完整的一套：**列 / 读 / 改 / 建 / 删 / 切**。
 *
 * ## 三条口径，全部照抄面板，不另立一套
 *
 * 1. **整份写而不是 `patchConfig`**：`merge` 对对象是深合并，用它删 `byChat`
 *    的键删不掉（旧键会从磁盘补回来）。面板为此专门改成 `saveConfig(整份)`。
 * 2. **基线取磁盘而不是内存 `cfg`**：用户运行期手改过 `config.json` 的话，
 *    拿旧快照整份写会把他的修改回滚掉。
 * 3. **切完给下一轮一句提示**：旧 system 和历史都还在，模型容易沿用旧语气。
 *    面板用 `keywordNote` / `switchNote`，这里通过 `onSwitched` 回调交回去。
 *
 * ## 安全
 *
 * · `chatId` 会被当对象键写进 `byChat`，所以 `__proto__` / `constructor` /
 *   `prototype` 一律拒（原型污染）；
 * · `chatId` **传了但是空的**要报错，不能悄悄当成「改全局」——前端拼错一个
 *   空键就把全局人格换了，用户完全看不出发生了什么（面板同款口径）；
 * · 人格正文有长度上限，一次写 10MB 会把配置文件撑爆；
 * · `save` 只改已存在的，`create` 只建不存在的：分开两条端点，是因为
 *   「拼错一个字母」在合并成一条时**会静默多出一份空人格**，而主人以为只是
 *   改了一份。面板的 `/personas/save` 就有这个毛病，接口层不跟；
 * · 删除要 `confirm: true`：这是不可逆动作（虽有备份），而扩展可能被模型
 *   驱动着乱调；
 * · scope 统一 `prompt:write`：能改提示词来源的人，本来就能看到它。
 */
import { pickPersonaId, nextByChatWithKeys } from './personas.js';
/** 人格正文上限。正常人写不出 20 万字符，超了基本是拿错文件或者脚本跑飞 */
export const MAX_PERSONA_CHARS = 200_000;
/** 会话 id 上限。官方 openid 三四十字符，128 已经很宽松 */
export const MAX_CHAT_ID = 128;
/** 会被当成对象键的入参必须挡掉的三个名字（原型污染） */
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** 统一错误形状，和 `ext-api-hooks.js` 的 `bad()` 保持一致 */
function bad(message, status = 400, error = 'bad_request') {
    return { status, body: { ok: false, error, message } };
}
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
/**
 * 读一个会话 id：**不截断**，超长直接报错。
 *
 * 截断在这里是最坏的一种「宽容」：`chatId` 会被当键写进 `byChat`，一个超长
 * 的 id 被切短之后可能正好等于**另一个真实会话**的 id，于是「给 A 群换人格」
 * 变成了「给 B 群换人格」，而两边都收到 `ok:true`。
 */
/** `session.configure` 会话键解析：接受原始 chatId 或 sessionKey，输出 canonical 映射键 keyId 与存储键 sessionKey */
function resolveConfigureKeyPair(rawChatId, resolveKeys) {
    const input = String(rawChatId || '').trim();
    if (!input)
        return { keyId: '', sessionKey: '' };
    const useHook = typeof resolveKeys === 'function';
    const pair = useHook ? (resolveKeys(input) || {}) : { chatId: input, sessionKey: input };
    return {
        keyId: String(pair.chatId || input).trim(),
        sessionKey: String(pair.sessionKey || input).trim(),
    };
}
/** 写/删 `model.byChat`（值是对象，不走字符串 byChat helper）：先清 canonical 与旧 sessionKey 两键，需要时再写 canonical */
function nextModelByChat(byChat, keyId, sessionKey, modelSpec = null) {
    const out = { ...(byChat && typeof byChat === 'object' ? byChat : {}) };
    for (const k of [keyId, sessionKey].filter(Boolean))
        delete out[k];
    if (!keyId)
        return out;
    if (!modelSpec)
        return out;
    out[keyId] = modelSpec;
    return out;
}
function applyWantPersonaChange(next, o) {
    if (!o.wantPersona)
        return [];
    if (o.senderId)
        next.persona.bySender[o.senderId] = o.wantPersona;
    else if (o.keyId)
        next.persona.byChat = nextByChatWithKeys(next.persona.byChat, { personaKey: o.keyId, sessionKey: o.sessionKey }, o.wantPersona);
    else
        next.persona.current = o.wantPersona;
    return ['persona'];
}
function applyModelChange(next, o) {
    if (!o.hasModelField)
        return [];
    next.model.byChat = nextModelByChat(next.model.byChat, o.keyId, o.sessionKey, o.modelSpec);
    if (!o.keyId)
        next.model.default = o.modelSpec || {};
    return ['model'];
}
function clearSessionPersona(next, o) {
    if (o.senderId) {
        delete next.persona.bySender[o.senderId];
        return;
    }
    if (o.keyId) {
        next.persona.byChat = nextByChatWithKeys(next.persona.byChat, { personaKey: o.keyId, sessionKey: o.sessionKey }, '');
        return;
    }
    /** 全局没有「不选」这一档：清掉就是回到内置默认 */
    next.persona.current = 'default';
}
function applyOneClearChange(next, what, o) {
    if (what === 'persona') {
        clearSessionPersona(next, o);
        return 'persona';
    }
    if (what !== 'model')
        return '';
    next.model.byChat = nextModelByChat(next.model.byChat, o.keyId, o.sessionKey, null);
    if (!o.keyId)
        next.model.default = {};
    return 'model';
}
function applyClearChanges(next, clear, o) {
    /** 不认识的键经 applyOneClearChange 返回空串后过滤掉，静默忽略 */
    return clear.map((w) => applyOneClearChange(next, w, o)).filter(Boolean);
}
function fallbackPersonaId(senderId, keyId, sessionKey, effectiveOf) {
    if (senderId)
        return '';
    if (keyId)
        return String(effectiveOf(keyId, '', sessionKey) || 'default');
    return 'default';
}
function personaLabelOf(findPersona, id) {
    return findPersona(id)?.label || id;
}
/** 切/清人格成功后要回调宿主的信息；clear 覆盖写入（按最终清除态回调一次） */
function switchedInfoFor({ wantPersona, clear, senderId, keyId, sessionKey, effectiveOf, findPersona }) {
    if (clear.includes('persona')) {
        const finalId = fallbackPersonaId(senderId, keyId, sessionKey, effectiveOf);
        const label = senderId ? '默认设定' : personaLabelOf(findPersona, finalId);
        return { id: finalId, chatId: keyId, senderId, label, cleared: true };
    }
    if (!wantPersona)
        return null;
    return { id: wantPersona, chatId: keyId, senderId, label: personaLabelOf(findPersona, wantPersona) };
}
function readChatId(raw, label = 'chatId') {
    const v = String(raw ?? '').trim();
    if (v.length > MAX_CHAT_ID) {
        return { error: `${label} 太长了（${v.length} 字符，上限 ${MAX_CHAT_ID}）` };
    }
    return { value: v };
}
/**
 * 模型字段归一。
 *
 * 只收三个已知键，其余**静默丢弃**（和 `patchSelfExpression` 同一套态度：
 * 未知字段进来不报错也不落盘，免得把配置写成垃圾场）。空串 = 这一项不设，
 * 不是「设成空」——`model.byChat[x] = {}` 与不设是等价的，但前者会占一个键。
 */
export function normalizeModelSpec(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return null;
    const out = {};
    const provider = str(raw.provider, 40);
    const model = str(raw.model, 120);
    const effort = str(raw.reasoningEffort, 16);
    if (provider)
        out.provider = provider;
    if (model)
        out.model = model;
    /** 062：标准 7 档（off/minimal/low/medium/high/xhigh/max）；别的值传进去 DSH 也会忽略，不如在这里就挡住 */
    if (effort && ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort.toLowerCase())) {
        out.reasoningEffort = effort.toLowerCase();
    }
    return Object.keys(out).length ? out : null;
}
/** frontmatter 里的一行：值不能带换行（会把头撑断），也不能为空 */
const fmLine = (key, value) => {
    const v = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
    return v ? `${key}: ${v}` : '';
};
/**
 * 拼一份人格文件：可选 frontmatter + 正文。
 *
 * `raw` 自己带头（以 `---` 开头）时**原样用**：调用方可能整份是从别处拷来的
 * 角色卡，我们再补一个头就变成两个头，`parsePersona` 只认第一个，
 * 第二个会当成正文开头，白搭。
 */
export function composePersonaText({ raw = '', label = '', selfName = '', tags = [] } = {}) {
    const body = String(raw ?? '');
    if (/^\s*---[ \t]*\r?\n/.test(body))
        return body;
    const lines = [
        fmLine('label', label),
        fmLine('selfName', selfName),
        Array.isArray(tags) && tags.length
            ? fmLine('tags', tags.map((t) => str(t, 24)).filter(Boolean).join(', '))
            : '',
    ].filter(Boolean);
    if (!lines.length)
        return body;
    return `---\n${lines.join('\n')}\n---\n\n${body}`;
}
/**
 * @param {object} p
 * @param {object} p.personas              `createPersonas()` 的实例（list/read/save/remove）
 * @param {()=>object} p.cfgOf             当前内存配置
 * @param {()=>object} p.loadDiskCfg       磁盘配置（整份写的基线）
 * @param {(next:object)=>object} p.saveCfg 整份保存并回写内存，返回新的 cfg
 * @param {(ids:string[])=>void} [p.clearRefs] 删人格后清 `byChat` 里的失效引用
 * @param {(info:{id:string,chatId:string,senderId:string,label:string,cleared?:boolean})=>void} [p.onSwitched] `chatId` 为映射后的 canonical 原始 chatId（未提供 `resolveKeys` 时等于入参）；`clear` 包含 `persona` 时也回调并带 `cleared:true`
 * @param {(chatId:string)=>({chatId:string,sessionKey:string})} [p.resolveKeys] 会话键解析：入参可为原始 chatId 或 sessionKey，返回人格映射键与存储/重置键
 * @param {(info:{kind:'save'|'create'|'remove',id:string,chars:number})=>void} [p.onWrite] 写成功后通知（默认 no-op，失败不调用）
 * @param {(m:string)=>void} [p.log]
 */
export function createExtPersona({ personas, cfgOf, loadDiskCfg, saveCfg, clearRefs = () => { }, onSwitched = () => { }, onWrite = () => { }, log = () => { }, resolveKeys = null, } = {}) {
    if (!personas || typeof personas.save !== 'function')
        throw new Error('人格接口需要 personas');
    if (typeof cfgOf !== 'function')
        throw new Error('人格接口需要 cfgOf');
    if (typeof loadDiskCfg !== 'function')
        throw new Error('人格接口需要 loadDiskCfg');
    if (typeof saveCfg !== 'function')
        throw new Error('人格接口需要 saveCfg');
    const findPersona = (id) => personas.list().find((p) => p.id === id) || null;
    /** 当前生效的人格 id（按会话覆盖优先） */
    /**
     * 这个会话 / 这个人**实际**会用哪个人格。
     *
     * 必须和宿主同一套优先级（`pickPersonaId`）：只看 `byChat` + `current` 的话，
     * 给某人指定了专属人格，这里还会回报全局那个——调用方以为没设上，或者以为
     * 设错了人。
     */
    const effectiveOf = (chatId, senderId = '', sessionKey = '') => {
        const c = cfgOf() || {};
        return pickPersonaId({ persona: c.persona, chatId, sessionKey, senderId });
    };
    /** 长度闸：超上限直接抛，正常返回字数。调用方统一 catch 转 400 */
    const checkChars = (raw) => {
        const chars = Array.from(raw).length;
        if (chars > MAX_PERSONA_CHARS) {
            throw Object.assign(new Error(`人格正文太长了：${chars} 字，上限 ${MAX_PERSONA_CHARS}`), { code: 'too_long' });
        }
        return chars;
    };
    return {
        /**
         * `GET /v1/personas` —— 有哪些人格、现在用哪个。
         *
         * 不给正文：扩展要先「知道有哪些」才能提切换，正文另走 `personas.read`。
         * 一页几十个人格各带几千字正文，响应会大到没人想要。
         */
        async 'personas.list'({ query } = {}) {
            const got = readChatId(query?.chatId);
            if (got.error)
                return bad(got.error);
            const chatId = got.value;
            if (chatId && BAD_KEYS.has(chatId))
                return bad('chatId 不合法');
            /** 可选：想知道「某个人」实际用哪个人格，就带上他的 openid */
            const gotSender = readChatId(query?.senderId, 'senderId');
            if (gotSender.error)
                return bad(gotSender.error);
            const senderId = gotSender.value;
            if (senderId && BAD_KEYS.has(senderId))
                return bad('senderId 不合法');
            const c = cfgOf() || {};
            const rows = personas.list().map((p) => ({
                id: p.id,
                label: p.label || p.name || p.id,
                name: p.name || p.label || p.id,
                /** 角色卡自报的名字（没写是空串） */
                selfName: p.selfName || '',
                tags: Array.isArray(p.tags) ? p.tags.slice(0, 12) : [],
                chars: Number(p.chars) || 0,
            }));
            return {
                status: 200,
                body: {
                    ok: true,
                    current: String(c.persona?.current || 'default'),
                    effective: effectiveOf(chatId, senderId),
                    chatId: chatId || null,
                    senderId: senderId || null,
                    byChat: { ...(c.persona?.byChat || {}) },
                    /**
                     * 按人指定那一层也要回。
                     *
                     * 只回 `byChat` 的话，扩展看到的是一份**少了最高优先级那一层**的
                     * 配置：它算出来的 `current` 与实际生效的对不上，会以为自己「没设上」
                     * 或者重复设一遍。两层一起给，调用方自己也能按同一套优先级算。
                     */
                    bySender: { ...(c.persona?.bySender || {}) },
                    rows,
                },
            };
        },
        /** `GET /v1/personas/read?id=` —— 读一份人格的正文 */
        async 'personas.read'({ query } = {}) {
            const id = str(query?.id, 200);
            if (!id)
                return bad('缺 id');
            const p = personas.read(id);
            if (!p)
                return bad(`没有「${id}」这个人格`, 404, 'not_found');
            const raw = String(p.raw ?? '');
            return {
                status: 200,
                body: {
                    ok: true,
                    id,
                    label: p.label || p.name || id,
                    name: p.label || p.name || id,
                    raw,
                    chars: Array.from(raw).length,
                    /** 正文里的自称（角色卡用），面板「自称：X」读的就是它 */
                    selfName: p.selfName || '',
                    tags: Array.isArray(p.tags) ? p.tags : [],
                },
            };
        },
        /**
         * `POST /v1/personas/save` —— 改一份**已经存在**的人格。
         *
         * 整份替换，不做「分节合并」：分节是面板的编辑体验（`splitPersonaText` +
         * `joinPersonaBlocks`），接口层给扩展一个「原文进、原文出」的口子就够了，
         * 把切分规则也暴露出去只会让两边漂移。
         *
         * 不存在就 404，**不顺手新建**：`personas.save` 本身会新建，拼错一个字母
         * 就多出一份空人格，而调用方收到的是 `ok:true`，谁也不会去查。
         */
        async 'personas.save'({ body } = {}) {
            const b = body && typeof body === 'object' ? body : {};
            const id = str(b.id, 200);
            if (!id)
                return bad('缺 id');
            if (!('raw' in b))
                return bad('缺 raw（要写的内容；清空就传空串）');
            if (typeof b.raw !== 'string')
                return bad('raw 必须是字符串');
            if (!personas.read(id)) {
                return bad(`没有「${id}」这个人格；要新建请用 POST /v1/personas/create`, 404, 'not_found');
            }
            let chars = 0;
            try {
                chars = checkChars(b.raw);
                personas.save(id, b.raw);
            }
            catch (e) {
                /** id 非法（含路径分隔符 / Windows 保留字符）在 save 里抛，原样转给调用方 */
                return bad(String(e?.message ?? e));
            }
            try {
                onWrite({ kind: 'save', id, chars });
            }
            catch { }
            log(`[ext-persona] 扩展改写人格 ${id}（${chars} 字）`);
            return { status: 200, body: { ok: true, id, chars, message: '已保存' } };
        },
        /**
         * `POST /v1/personas/create` —— 新建一份人格。
         *
         * 入参：`id`（必填）、`raw`（正文，可空）、`label` / `selfName` / `tags`
         * （写进 frontmatter）。已存在时回 409，要覆盖就显式传 `overwrite: true`
         * ——那等同于 `save`，但让人写出来。
         *
         * id 的合法性交给 `personas.save`（它会 `safeId` + 原样校验），
         * 这里只额外挡原型污染的三个名字。
         */
        async 'personas.create'({ body } = {}) {
            const b = body && typeof body === 'object' ? body : {};
            const id = str(b.id, 200);
            if (!id)
                return bad('缺 id');
            if (BAD_KEYS.has(id))
                return bad('id 不合法');
            if ('raw' in b && typeof b.raw !== 'string')
                return bad('raw 必须是字符串');
            const existed = Boolean(personas.read(id));
            if (existed && b.overwrite !== true) {
                return bad(`「${id}」已经存在；要覆盖就传 overwrite: true，或者用 POST /v1/personas/save`, 409, 'conflict');
            }
            const text = composePersonaText({
                raw: 'raw' in b ? b.raw : '',
                label: b.label,
                selfName: b.selfName,
                tags: Array.isArray(b.tags) ? b.tags : [],
            });
            let chars = 0;
            try {
                chars = checkChars(text);
                personas.save(id, text);
            }
            catch (e) {
                return bad(String(e?.message ?? e));
            }
            try {
                onWrite({ kind: 'create', id, chars });
            }
            catch { }
            log(`[ext-persona] 扩展${existed ? '覆盖' : '新建'}人格 ${id}（${chars} 字）`);
            return {
                status: 200,
                body: { ok: true, id, chars, created: !existed, overwritten: existed, message: existed ? '已覆盖' : '已新建' },
            };
        },
        /**
         * `POST /v1/personas/remove` —— 删一份人格。
         *
         * 两道闸：
         *   1. `confirm: true` 必填。扩展的动作可能由模型驱动，一句「把没用的人格
         *      清一清」就能连删十个；显式确认让调用方至少写下一个 true。
         *   2. 默认人格不许删（`personas.remove` 自己会抛，这里先挡一道给出人话）。
         *
         * 删完要**级联清 `byChat`**：不清的话那些群会一直指向一个不存在的 id，
         * 每轮静默回退到默认人格，用户看不出发生了什么（面板同款）。
         */
        async 'personas.remove'({ body } = {}) {
            const b = body && typeof body === 'object' ? body : {};
            const id = str(b.id, 200);
            if (!id)
                return bad('缺 id');
            if (b.confirm !== true)
                return bad('删人格是不可逆动作，要显式传 confirm: true', 400, 'need_confirm');
            if (id === 'default')
                return bad('默认人格不能删', 400, 'forbidden');
            if (!personas.read(id))
                return bad(`没有「${id}」这个人格`, 404, 'not_found');
            let r;
            try {
                r = personas.remove(id);
            }
            catch (e) {
                /** 备份失败也走这里：`personas.remove` 宁可抛也不删，别吞掉 */
                return bad(String(e?.message ?? e), 409, 'conflict');
            }
            clearRefs([r?.id || id]);
            try {
                onWrite({ kind: 'remove', id: r?.id || id, chars: 0 });
            }
            catch { }
            log(`[ext-persona] 扩展删除人格 ${id}`);
            return { status: 200, body: { ok: true, id: r?.id || id, message: '已删除' } };
        },
        /**
         * `POST /v1/session.configure` —— 切人格 / 设模型 / 清覆盖。
         *
         * 三件事共用一条端点，因为它们改的是同一份东西（这个会话该怎么说话），
         * 分成三条会让扩展「切人格 + 换模型」要发两次请求、中间还有半套状态。
         */
        async 'session.configure'({ body } = {}) {
            const b = body && typeof body === 'object' ? body : {};
            const hasChat = Object.prototype.hasOwnProperty.call(b, 'chatId');
            const got = readChatId(b.chatId);
            if (got.error)
                return bad(got.error);
            const chatId = got.value;
            /** 传了但是空的 → 报错。不能悄悄当成「改全局」（面板同款） */
            if (hasChat && !chatId) {
                return bad('chatId 不能为空；要改全局就别传这个字段');
            }
            if (chatId && BAD_KEYS.has(chatId))
                return bad('chatId 不合法');
            /** 键职责拆分：传原始 chatId 或 sessionKey 都兼容；映射写 keyId，会话重置用 sessionKey（onSwitched 反查） */
            const { keyId, sessionKey } = resolveConfigureKeyPair(chatId, resolveKeys);
            if (BAD_KEYS.has(keyId))
                return bad('chatId 不合法');
            const wantPersona = 'persona' in b ? str(b.persona, 200) : '';
            const modelSpec = normalizeModelSpec(b.model);
            const hasModelField = 'model' in b;
            const clear = Array.isArray(b.clear)
                ? [...new Set(b.clear.map((x) => str(x, 20)).filter(Boolean))]
                : [];
            /**
             * 按**人**指定人格（单人专属人设）：`senderId` 是发送者 openid。
             *
             * 和 `chatId` 是两个不同的东西，别混：群里 `chatId` 是**群 openid**，
             * 给它换人格是「整个群换」，而用户要的是「这个人走到哪都用他那一套」。
             *
             * 只对 `persona` 生效——`model` 是按会话的（`model.byChat`），
             * 混进来会让人以为模型也能按人配，实际写进去的是另一个键。
             */
            const gotSender = readChatId(b.senderId, 'senderId');
            if (gotSender.error)
                return bad(gotSender.error);
            const senderId = gotSender.value;
            if (senderId && BAD_KEYS.has(senderId))
                return bad('senderId 不合法');
            /**
             * 两个都给就说不清要改哪一层。宁可报错也不猜——猜错的表现是
             * 「以为改了某个群，实际改的是某个人」，事后完全看不出来。
             */
            if (senderId && chatId) {
                return bad('chatId 和 senderId 只能给一个：前者改会话，后者改人');
            }
            if (senderId && hasModelField) {
                return bad('model 只能按会话配（chatId），不能和 senderId 一起用');
            }
            if (senderId && clear.includes('model')) {
                return bad('clear 里的 model 只能按会话清（chatId），不能和 senderId 一起用');
            }
            if (!wantPersona && !hasModelField && !clear.length) {
                return bad('至少给一项：persona / model / clear');
            }
            if (wantPersona && !findPersona(wantPersona)) {
                return bad(`没有「${wantPersona}」这个人格`, 404, 'not_found');
            }
            /** 基线取磁盘：内存 cfg 可能是几小时前的快照，整份写会回滚用户手改 */
            const next = structuredClone(loadDiskCfg());
            next.persona = next.persona && typeof next.persona === 'object' ? next.persona : {};
            next.persona.byChat = next.persona.byChat && typeof next.persona.byChat === 'object'
                ? next.persona.byChat
                : {};
            next.persona.bySender = next.persona.bySender && typeof next.persona.bySender === 'object'
                ? next.persona.bySender
                : {};
            next.model = next.model && typeof next.model === 'object' ? next.model : {};
            next.model.byChat = next.model.byChat && typeof next.model.byChat === 'object'
                ? next.model.byChat
                : {};
            /** 严格按原顺序执行 persona 写入 → model 写入 → clear 清理（clear 在后保持覆盖语义），touched 响应时去重 */
            const changeOpts = { wantPersona, keyId, sessionKey, senderId, modelSpec, hasModelField };
            const touched = [
                ...applyWantPersonaChange(next, changeOpts),
                ...applyModelChange(next, changeOpts),
                ...applyClearChanges(next, clear, changeOpts),
            ];
            const saved = saveCfg(next);
            const info = switchedInfoFor({ wantPersona, clear, senderId, keyId, sessionKey, effectiveOf, findPersona });
            if (info) {
                try {
                    onSwitched(info);
                }
                catch (e) {
                    /** 提示写不进去不影响人格已经换了 */
                    log(`[ext-persona] 切换提示没写上：${e?.message ?? e}`);
                }
            }
            return {
                status: 200,
                body: {
                    ok: true,
                    chatId: chatId || null,
                    senderId: senderId || null,
                    touched: [...new Set(touched)],
                    persona: {
                        current: String(saved?.persona?.current || 'default'),
                        effective: effectiveOf(keyId, senderId, sessionKey),
                        byChat: { ...(saved?.persona?.byChat || {}) },
                    },
                    model: {
                        default: { ...(saved?.model?.default || {}) },
                        byChat: { ...(saved?.model?.byChat || {}) },
                    },
                },
            };
        },
    };
}
