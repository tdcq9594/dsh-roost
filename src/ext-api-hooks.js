/**
 * `/v1` 业务端点实现（阶段 8：把自重查出来的「10 条恒 501」补上）。
 *
 * 为什么单开一个模块而不是往 `host.js` 里塞 9 个 hook：
 *   1. 这些 hook 要碰 mood / memory / journal / channel / speakUp / agentFor，
 *      全塞进 `host.js` 会让那个已经 7000 行的文件再胀一圈；
 *   2. 抽出来后每个端点都能用假依赖单测，不必起整个宿主；
 *   3. **安全守卫集中在一处**，review 时一眼能看完。
 *
 * 四条硬约束（都是自查时发现的，别改回去）：
 *
 *  1. **`sender` 绝不能来自请求体。** `bucketOf()` 直接信任 `payload.sender.bucket`
 *     （`permissions.js:355`），把外部输入透进去等于「扩展自报 owner 就拿到主人档」。
 *     这里一律写成最低档 `member`，扩展想要更高能力只能靠 scope，不靠自称。
 *  2. **主动消息必须先过 `shouldFire()`。** `speakUp.fire()` 本身跳过清醒时段 /
 *     今日次数 / 静默 / 免打扰（`speakup.js:225` 的注释写明面板「立刻走一次」
 *     就是直调它）。绕过去就是刷屏入口。
 *  3. **群主动必须真算 `group_push` 授权。** `channel.send()` 的 `hasGroupAuthz`
 *     默认 `true`，传默认值等于跳过官方硬前置。
 *  4. **`/v1/message` 的回复走通道回退**，不让扩展指定回话地址 ——
 *     `postReply` 收的是 `payload.reply.url` 的 HTTP 地址，外部可控就是 SSRF 面。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, statSync, mkdirSync, openSync, readSync, closeSync, } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { shouldFire } from './speakup.js';
import { currentBotId, sharedDir } from './config.js';
import { chatOf, isPrivateKind, normalizeKind } from './inbound.js';
import { historyRowOf } from './ledger-read.js';
import { EXT_ID_RE } from './ext-registry.js';
import { tuwenProblem } from './tuwen.js';
import { writeFileAtomic } from './atomic.js';
import { shouldBrokerReview } from './broker-review.js';
import { classifyRoostCall, resolveExtTarget, narrowMsgSend, EXT_ROOST_READONLY, EXT_ROOST_CALLABLE, EXT_ROOST_SEND, } from './ext-roost.js';
/** 规则本体搬到 `tuwen.js`（模型侧的 `<<card:>>` 也用同一份），这里继续对外导出。 */
export { tuwenProblem };
/* 014：扩展代发决断门控（仅 `scene==='c2c' && target===ownerId` 的代发路径） */
/**
 * 028：扩展事件钩子清单（`group/decide`，对应 aurabot V2 `hooks.groupDecide`）。
 *
 * 扩展只能注册清单里的名字；宿主在接话判定最终放行前同步调用
 * `runGroupDecide(decision, info)`，钩子可 veto（`{ reply: false }`）或改写判定。
 * 异常 / 超时 / 返回 Promise（同步判定链无法等待）一律 fail-open：不改变原判定并记日志。
 */
export const EXT_EVENT_HOOKS = Object.freeze(['group/decide']);
/** 单个事件钩子的默认同步执行超时（毫秒）：超过就丢弃本次改写并记日志。导出供文档与测试复用。 */
export const EXT_HOOK_TIMEOUT_MS = 300;
/** 048（P2-12）：钩子入参隔离副本；优先 structuredClone，遇函数/循环等不可克隆值回落递归复制。 */
function cloneDecideValue(v, seen = new WeakMap()) {
    if (v === null || typeof v !== 'object')
        return v;
    if (typeof structuredClone === 'function') {
        try {
            return structuredClone(v);
        }
        catch { /* 含不可克隆值：走递归兜底 */ }
    }
    if (seen.has(v))
        return seen.get(v);
    if (Array.isArray(v)) {
        const arr = [];
        seen.set(v, arr);
        for (const one of v)
            arr.push(cloneDecideValue(one, seen));
        return arr;
    }
    const out = {};
    seen.set(v, out);
    for (const k of Object.keys(v))
        out[k] = cloneDecideValue(v[k], seen);
    return out;
}
/** 048：钩子名校验集中一处，注册表与进程内扩展的暂存提交共用同一口径。 */
function validateHookSpec(name, fn) {
    const hookName = String(name ?? '');
    if (!EXT_EVENT_HOOKS.includes(hookName))
        return { ok: false, reason: `未知钩子：${hookName}` };
    if (typeof fn !== 'function')
        return { ok: false, reason: '钩子必须是函数' };
    return { ok: true, name: hookName };
}
/** 048：预分配 token（正整数才认，否则 0 表示由注册表现场递增）。 */
function preallocatedTokenOf(meta) {
    const pre = Number(meta?.token);
    return Number.isInteger(pre) && pre > 0 ? pre : 0;
}
/** 048：只有普通对象（非数组）才按既有规则合并进判定。 */
function isHookResultObject(v) {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}
/**
 * 创建扩展事件钩子注册表（宿主一份）。
 *
 * @param {{ log?: (m:string)=>void, timeoutMs?: number }} [opt]
 */
export function createExtHookRegistry({ log = () => { }, timeoutMs = EXT_HOOK_TIMEOUT_MS } = {}) {
    const hooks = new Map();
    let seq = 0;
    /** 048：预分配稳定 token（进程内扩展的 hooks.on 需要立刻返回 token，提交时再落注册表）。 */
    function allocateToken() {
        return ++seq;
    }
    function register(name, fn, meta = {}) {
        const spec = validateHookSpec(name, fn);
        if (!spec.ok)
            return spec;
        const hookName = spec.name;
        const pre = preallocatedTokenOf(meta);
        const token = pre || ++seq;
        if (token > seq)
            seq = token;
        const id = String(meta?.id ?? `hook-${token}`);
        const owner = String(meta?.owner ?? id);
        const list = hooks.get(hookName) || [];
        /** 同 id（同一扩展）重复注册 = 替换，不叠加执行。 */
        const kept = list.filter((h) => h.id !== id);
        kept.push({ id, owner, fn, token });
        hooks.set(hookName, kept);
        return { ok: true, id, token };
    }
    /**
     * 注销钩子：不给 id 清空该事件全部钩子；给 id 清该 id 的全部条目（兼容旧调用）；
     * 同时给 token 时只清那一次注册（避免旧注销句柄误删同 id 的新注册）。
     */
    function unregister(name, id, token) {
        const hookName = String(name ?? '');
        const list = hooks.get(hookName) || [];
        if (!id) {
            hooks.delete(hookName);
            return list.length;
        }
        const kept = list.filter((h) => !(h.id === id && (token === undefined || h.token === token)));
        if (kept.length)
            hooks.set(hookName, kept);
        else
            hooks.delete(hookName);
        return list.length - kept.length;
    }
    /** 按归属（扩展 id）反注册名下全部钩子：停用 / 卸载 / 重载时兜底清理。 */
    function unregisterOwner(owner) {
        const who = String(owner ?? '');
        if (!who)
            return 0;
        let removed = 0;
        for (const [name, list] of [...hooks.entries()]) {
            const kept = list.filter((h) => h.owner !== who);
            removed += list.length - kept.length;
            if (kept.length)
                hooks.set(name, kept);
            else
                hooks.delete(name);
        }
        return removed;
    }
    function runGroupDecide(decision, info) {
        const list = hooks.get('group/decide') || [];
        /** 048（P2-12）：返回新对象，且不共享传入 decision 的嵌套引用 */
        let current = cloneDecideValue(decision);
        for (const entry of list) {
            /** 每个钩子拿独立副本：直接改入参只影响副本，不能污染 current / decision / 其它钩子 */
            const input = cloneDecideValue(current);
            const started = Date.now();
            try {
                const out = entry.fn(input, info);
                if (out && typeof out.then === 'function') {
                    Promise.resolve(out).catch((e) => {
                        log(`groupDecide 钩子（${entry.id}）异步失败，已忽略：${e?.message ?? e}`);
                    });
                    log(`groupDecide 钩子（${entry.id}）返回了 Promise，同步判定链不等待，保持原判定`);
                    continue;
                }
                if (Date.now() - started > timeoutMs) {
                    log(`groupDecide 钩子（${entry.id}）超时（>${timeoutMs}ms），丢弃本次改写`);
                    continue;
                }
                if (isHookResultObject(out)) {
                    current = { ...current, ...out, reply: out.reply === undefined ? current.reply : out.reply !== false };
                }
            }
            catch (e) {
                log(`groupDecide 钩子（${entry.id}）出错，保持原判定：${e?.message ?? e}`);
            }
        }
        return current;
    }
    return {
        register,
        unregister,
        unregisterOwner,
        runGroupDecide,
        validate: validateHookSpec,
        allocateToken,
        list() {
            const out = {};
            for (const [name, entries] of hooks)
                out[name] = entries.map((e) => e.id);
            return out;
        },
        clear() {
            hooks.clear();
        },
    };
}
function brokerOwnerKeyOf(ownerOf) {
    try {
        return ownerOf ? String(ownerOf()) : '';
    }
    catch {
        return '';
    }
}
function brokerHookRunnerOf(brokerReviewOf) {
    if (typeof brokerReviewOf !== 'function')
        return null;
    const b = brokerReviewOf();
    if (!b)
        return null;
    return typeof b.brokerReview === 'function' ? b : null;
}
function brokerHookModuleId(client) {
    const id = client ? client.extId : '';
    return id ? String(id) : '';
}
async function guardBrokerReviewSend(opts = {}) {
    const box = opts || {};
    const { scene, target } = box;
    const ownerKey = brokerOwnerKeyOf(box.ownerOf);
    if (!shouldBrokerReview({ scene, target, ownerId: ownerKey }))
        return null;
    const broker = brokerHookRunnerOf(box.brokerReviewOf);
    if (!broker)
        return null;
    const verdict = await broker.brokerReview({
        text: String(box.replyText == null ? '' : box.replyText),
        scene,
        target,
        ownerId: ownerKey,
        moduleId: brokerHookModuleId(box.client),
    });
    if (verdict == null)
        return null;
    if (verdict.send !== false)
        return null;
    return { ok: false, reason: 'broker_review_declined', message: '代发决断（brokerReview）未放行，这条没有发出' };
}
const MAX_TEXT = 4000;
const MAX_FACT = 500;
const MAX_ROWS = 20;
/**
 * 一次最多发几个文件。
 *
 * 上限不是为了省流量，是为了防「扩展写错循环把整个目录发出去」——
 * 4 个足够「一张图 + 一句语音」，再多就该让扩展自己合并或分批发。
 */
const MAX_FILES = 4;
/** 单个文件上限，与官方软限对齐：再大也会被降级成文件发送，且传得极慢 */
const MAX_FILE_BYTES = 20 * 1024 * 1024;
/**
 * 不许扩展发出去的扩展名。
 *
 * 扩展是第三方代码，`/v1/media` 等于给了它一个「往用户群里投递任意文件」的口子。
 * 允许图片 / 语音 / 视频 / 文档是功能需要；可执行文件没有任何正当用途，
 * 而收到的人点一下就是本机执行——这条黑名单比白名单宽松，但挡住了真正的风险面。
 */
const DENY_EXT = new Set([
    '.exe', '.msi', '.bat', '.cmd', '.com', '.scr', '.pif', '.vbs', '.vbe',
    '.js', '.jse', '.wsf', '.wsh', '.ps1', '.psm1', '.jar', '.dll', '.sh', '.app',
]);
/**
 * 扩展数据目录（`extension-data/<id>/`）的三个数。
 *
 * 和上面「发文件」那套**故意不同**，别合并：
 *   · 发文件是往用户群里投递，宁可严（20MB、黑名单）；
 *   · 存数据是自己那一格，要够用（配置、索引元信息、小文档）。
 * 所以这里用**白名单**而不是黑名单：数据目录里根本不该出现可执行文件，
 * 而 `.sqlite` / `.bin` 这类黑名单想不全的东西又必须放行。
 *
 * **512KB 不是随手定的**：`/v1` 的 HTTP 层有 `MAX_BODY_BYTES = 2MB` 的硬限制
 * （`api-v1.js`），base64 还会膨胀 4/3。写成 8MB 是自欺欺人——2026-12-04 对抗
 * 测试（当时上限 1MB）实测：text 到 1MB 就 413，base64 1.2MB 直接 ECONNRESET。
 * 真要传大文件，扩展已经拿到绝对路径（`ext.data.path`），自己 `fs` 写就行，
 * 那条路不受这个限制。
 */
const DATA_MAX_BYTES = 512 * 1024;
/** 一次读回多少：和写上限对齐，写进去的一定能完整读回来 */
const DATA_READ_MAX = 512 * 1024;
const DATA_ALLOW_EXT = new Set([
    '.json', '.jsonl', '.md', '.txt', '.log', '.csv', '.tsv',
    '.html', '.htm', '.yaml', '.yml',
    '.sqlite', '.sqlite3', '.db', '.bin', '.vec', '.npy',
]);
const str = (v, max = MAX_TEXT) => String(v ?? '').slice(0, max);
const sceneOf = (body) => (body?.scene === 'group' ? 'group' : 'c2c');
/** 目标优先 `target`，退回 `chatId`（两个名字都收，减少扩展写错的概率）。 */
const targetOf = (body, query) => String(body?.target ?? body?.chatId ?? query?.target ?? query?.chatId ?? '').trim();
/**
 * `POST /v1/mood/nudge` 单次 `delta` 的幅度上限（D5）。
 *
 * 一次调用最多推动 valence 0.5（再夹到 -1..1）：扩展可以「唱完歌让她开心一点」，
 * 但不能一次调用把心情钉死在 +1 或 -1——那会让之后所有会话的语气被一次请求绑架。
 * 导出来供测试与文档引用，改上限只改这一处。
 */
export const MOOD_NUDGE_MAX = 0.5;
/** 卡片的字段校验见 `tuwen.js`，这里只负责把它用在 `/v1/send` 上。 */
/**
 * @param {object} deps 全部是**函数**，在调用时才求值 ——
 *   `host.js` 里这些实例（mood / memory / channels / speakUp）都声明在本模块
 *   之后，直接传值会撞 TDZ。
 */
export function createExtApiHooks({ cfgOf = () => ({}),
/**
 * 扩展注册的上下文段（`ext-prompt.js` 的实例）。
 *
 * **函数**而不是值：实例在 `host.js` 里比本模块晚创建。为 null 时
 * `/v1/prompt.context` 回 501 而不是假装成功——静默成功会让扩展以为
 * 自己注入生效了，排查时无从下手。
 */
promptContextsOf = null,
/**
 * 宿主的向量能力（`embed.js` 的实例）。为 null 或 `enabled()` 为 false 时
 * `/v1/embed` 回 501 —— 让扩展明确知道"宿主没配向量"，自己回落纯关键词，
 * 而不是以为算出了空向量。
 */
embedderOf = null,
/**
 * 扩展加长期规则的存储（`ext-rules.js` 的实例）。
 *
 * 和 `promptContextsOf` 分开两个注入，因为它们是两件事：上下文是「知道什么」，
 * 规则是「怎么做」。合成一个 store 会让「这段到底算资料还是约束」变得含糊，
 * 而模型对这两种东西的反应完全相反（资料照抄，约束照做）。
 */
rulesOf = null, moodOf = () => ({}), moodTextOf = () => '',
/**
 * 心情写入口（`POST /v1/mood/nudge`，D5）：宿主的 `mood.set(patch)`（绝对值接口，
 * 自带落盘 / 历史 / updatedAt）。为 null（老宿主 / 单测未注入）时端点回 501
 * `not_configured`，不静默成功——否则扩展会以为心情改了。
 */
moodSetOf = null, memoryOf = null, journalOf = null, aliasesOf = () => [], channelOf = null, speakUpOf = null,
/**
 * 出站动作层（`createActionRunner` 的产物）。
 *
 * 发文件走它而不是直接 `channel.sendFile`：`outActions` 里还管着「同一张图
 * 不重复发」的去重、`onSent` 的冷却记录、以及 `requestId` 透传给账本。
 * 绕过它自己调 sendFile，这些都会静默缺失。
 */
outActionsOf = null,
/** 扩展数据根目录（`<dataDir>/extensions/<id>/` 的上一层）。发文件要校验越界 */
dataDirOf = () => '',
/**
 * 代发决断（brokerReview，014）。传**函数**：实例在 `host.js` 里比本模块晚创建。
 * 仅 `/v1/message` 回复目标为 `scene==='c2c' && target===ownerId` 时调用；为 null 时直发。
 */
brokerReviewOf = null, agentFor = null, mount = null, onInbound = null, lastBucketOf = () => '', setupOf = () => ({}),
/** 扩展主动消息通道（0.4）。由 host.js 注入，延迟取值避开 TDZ。 */
proactiveQueueOf = null, proactiveDispatcherOf = null,
/** 扩展页面按钮的动作队列。宿主只排队，扩展自己来取，宿主不替它执行业务。 */
uiActionsOf = null,
/**
 * 直连协议（`roost-host/1`）转发。**必须是函数**：`roost` / `caps` 在
 * `host.js` 里比 `createExtApiHooks()` 晚一千多行才创建，直接传值会撞 TDZ。
 * 返回 `{ rpc, caps }`；没连上时 `caps` 可能为 null，hook 会如实回 503。
 */
roostOf = null,
/** 主人 openid：扩展用 `target:"owner"` 时由宿主补，扩展自己拿不到 */
ownerOf = () => '',
/** 「最近说话的群」解析（可选，仅 `target:"recent"` 时用） */
resolveRecentGroupOf = null,
/**
 * 账本只读视图（`ledger-read.js` 的实例）。
 *
 * `/v1/history` 与 `chat_look` 用**同一份** reader：两个实例各记各的连接，
 * 账本滚动 / 迁移时会漂，而且「同一个群在两条路里查出来不一样」这种问题
 * 最难查。
 */
ledgerOf = null,
/** 会话映射（`sessions.entry`），历史出口用它判「目标是不是群」 */
sessionOf = null,
/**
 * 最近一个真实说话的会话（`chat_look` 的「当前会话」同口径）。
 *
 * 扩展没有自己的会话，`/v1/history` 不传 `chatId` 时就落在这里；
 * 跨会话判定也以它为「当前」——和 `chat_look` 的 `want !== me.chatId`
 * 是同一条规则。
 */
lastChatOf = () => '', log = () => { }, } = {}) {
    /**
     * 校验「扩展要发的这个文件」确实在它自己的目录里。
     *
     * 三道关，缺一不可：
     *   1. `resolve()` 先挡住 `../` —— 相对路径拼出来跑出目录的直接不认；
     *   2. `realpathSync()` 再解软链 —— 扩展可以在自己目录里建一个指向
     *      `C:\Users\…\身份证.jpg` 的符号链接，只查字符串前缀是挡不住的；
     *   3. 大小与扩展名 —— 见 `DENY_EXT` 的注释。
     *
     * Windows 大小写不敏感，前缀比较统一转小写；`sep` 要带上，否则
     * `…/extensions/bili-evil` 会被认成在 `…/extensions/bili` 下面。
     *
     * @returns {{ok:true, file:string, bytes:number}|{ok:false, reason:string}}
     */
    /**
     * 058：共享根（extensions / deps）。设了 bot 身份后 dataDirOf() 是每鸟目录，
     * 共享资产必须回 sharedDir()；未设身份时 dataDirOf() 就是根（单测只注入
     * dataDirOf 的夹具也沿用它，保持既有隔离）。
     */
    const sharedRoot = () => {
        const injected = String(dataDirOf() || '').trim();
        return injected && !currentBotId() && !process.env.DSH_ROOST_BOT ? injected : sharedDir();
    };
    const checkExtFile = (extId, input) => {
        const raw = String(input ?? '').trim();
        if (!raw)
            return { ok: false, reason: '文件路径是空的' };
        const rootRaw = join(sharedRoot(), 'extensions', extId);
        if (!existsSync(rootRaw))
            return { ok: false, reason: `扩展 ${extId} 的目录不存在` };
        let root;
        try {
            root = realpathSync(rootRaw);
        }
        catch (e) {
            return { ok: false, reason: `读不到扩展目录：${e?.message ?? e}`, internal: true };
        }
        const abs = resolve(root, raw);
        if (!existsSync(abs))
            return { ok: false, reason: `文件不存在：${raw}` };
        let real;
        try {
            real = realpathSync(abs);
        }
        catch (e) {
            return { ok: false, reason: `读不到文件：${e?.message ?? e}` };
        }
        const lowerRoot = root.toLowerCase();
        const lowerReal = real.toLowerCase();
        if (lowerReal !== lowerRoot && !lowerReal.startsWith(lowerRoot.endsWith(sep) ? lowerRoot : lowerRoot + sep)) {
            return { ok: false, reason: '只能发扩展自己目录里的文件' };
        }
        let st;
        try {
            st = statSync(real);
        }
        catch (e) {
            return { ok: false, reason: `读不到文件信息：${e?.message ?? e}` };
        }
        if (!st.isFile())
            return { ok: false, reason: '只能发文件，不能发目录' };
        if (st.size > MAX_FILE_BYTES) {
            return { ok: false, reason: `文件太大（${Math.round(st.size / 1024 / 1024)}MB，上限 20MB）` };
        }
        if (DENY_EXT.has(extname(real).toLowerCase())) {
            return { ok: false, reason: `不许发可执行文件（${extname(real)}）` };
        }
        return { ok: true, file: real, bytes: st.size };
    };
    /** 解真实路径；解不开（不存在 / 没权限）返回空串，由调用方决定怎么办 */
    const realpathOr = (p) => {
        try {
            return realpathSync(p);
        }
        catch {
            return '';
        }
    };
    /**
     * 扩展**自己那一格**数据目录：`<dataDir>/extension-data/<id>/`。
     *
     * 和上面 `checkExtFile` 用的 `<dataDir>/extensions/<id>/` 是两个地方，别混：
     *   · `extensions/<id>/` 是**安装目录**，市场更新时整目录 rename 替换；
     *   · `extension-data/<id>/` 是**用户数据**，更新不动它，备份会带上它
     *     （`backup.js` 的 SKIP 里没有 `extension-data`）。
     * 往里写用户文档的扩展必须用后者。
     */
    const extDataRootOf = (extId, { create = true } = {}) => {
        const base = String(dataDirOf() || '').trim();
        if (!base)
            return { ok: false, reason: '宿主数据目录不可用', internal: true };
        /**
         * **extId 也要校验**：它会被拼进路径。正常路径上 `store.verify()` 读到的记录
         * 已经由 `EXT_ID_RE` 把关过，但这里是拼路径的最后一站，不该假设上游永远正确
         * —— 2026-12-04 第二轮对抗测试实测：把令牌记录里的 extId 改成 `..\..\evil`，
         * 文件就写到 dataDir 外面去了。
         */
        if (!EXT_ID_RE.test(String(extId ?? ''))) {
            return { ok: false, reason: `扩展 id 不合法：${extId || '(空)'}` };
        }
        const dir = join(base, 'extension-data', extId);
        /** 提前建出来：下面的真实路径校验要拿它的 realpath，不存在就无从判断 */
        if (create) {
            try {
                mkdirSync(dir, { recursive: true });
            }
            catch { /* 建不了留给后面报错 */ }
        }
        return { ok: true, dir };
    };
    /**
     * 校验「扩展要当语音发出去的文件」确实在它自己的**数据目录**里。
     *
     * 和 `checkExtFile` 唯一的区别是 base 目录：发文件走安装目录
     * `extensions/<id>/`（市场更新会整目录 rename 覆盖），而语音是扩展异步
     * 流水线跑出来的产物，必须放用户数据目录 `extension-data/<id>/`——更新
     * 不动它，备份会带上（见 `extDataRootOf` 的注释）。其余几道关逐条照抄：
     * `resolve()` 挡 `../`、`realpathSync()` 解软链、大小写不敏感前缀比较
     * （Windows）、`statSync` 判文件/大小、`DENY_EXT` 判扩展名。
     *
     * 复用 `extDataRootOf` 顺带拿到它的 extId 校验（`EXT_ID_RE`）；传
     * `create:false`，校验不该有「顺手建目录」这种副作用。
     *
     * @returns {{ok:true, file:string, bytes:number}|{ok:false, reason:string, internal?:boolean}}
     */
    const checkExtDataFile = (extId, input) => {
        const raw = String(input ?? '').trim();
        if (!raw)
            return { ok: false, reason: '语音文件路径是空的' };
        const rootInfo = extDataRootOf(extId, { create: false });
        if (!rootInfo.ok) {
            return {
                ok: false,
                reason: String(rootInfo.reason ?? '扩展数据目录不可用'),
                internal: Boolean(rootInfo.internal),
            };
        }
        const rootRaw = rootInfo.dir;
        if (!existsSync(rootRaw))
            return { ok: false, reason: `扩展 ${extId} 的数据目录不存在` };
        let root;
        try {
            root = realpathSync(rootRaw);
        }
        catch (e) {
            return { ok: false, reason: `读不到扩展数据目录：${e?.message ?? e}`, internal: true };
        }
        const abs = resolve(root, raw);
        if (!existsSync(abs))
            return { ok: false, reason: `文件不存在：${raw}` };
        let real;
        try {
            real = realpathSync(abs);
        }
        catch (e) {
            return { ok: false, reason: `读不到文件：${e?.message ?? e}` };
        }
        const lowerRoot = root.toLowerCase();
        const lowerReal = real.toLowerCase();
        if (lowerReal !== lowerRoot && !lowerReal.startsWith(lowerRoot.endsWith(sep) ? lowerRoot : lowerRoot + sep)) {
            return { ok: false, reason: '只能发扩展自己数据目录里的语音' };
        }
        let st;
        try {
            st = statSync(real);
        }
        catch (e) {
            return { ok: false, reason: `读不到文件信息：${e?.message ?? e}` };
        }
        if (!st.isFile())
            return { ok: false, reason: '只能发文件，不能发目录' };
        if (st.size > MAX_FILE_BYTES) {
            return { ok: false, reason: `文件太大（${Math.round(st.size / 1024 / 1024)}MB，上限 20MB）` };
        }
        if (DENY_EXT.has(extname(real).toLowerCase())) {
            return { ok: false, reason: `不许发可执行文件（${extname(real)}）` };
        }
        return { ok: true, file: real, bytes: st.size };
    };
    /**
     * 把扩展传的相对路径收窄到它自己那一格。
     *
     * **这是本模块唯一的安全边界**，2026-12-04 对抗测试打穿过两轮，写法别简化：
     *
     * 1. **入口拒绝对路径**。`relative()` 在「两个不同 root」之间返回的是
     *    **绝对路径**，而 Windows 上 `\\?\C:\x` 和 UNC `\\server\share\x` 算出来
     *    既不以 `..` 开头也不带盘符 —— 只靠出口判断会漏。实测：
     *    `{"path":"\\\\?\\C:\\Windows\\win.ini"}` 读到了任意文件，
     *    `{"path":"\\\\?\\C:\\…\\data\\api-clients.json"}` 更是能改令牌表自提权。
     * 2. **出口用 `isAbsolute` 兜**（不是正则）：它认盘符、UNC、`\\?\` 三种。
     *3. **再核一次真实路径**。目录 junction（`mklink /J`）不需要管理员权限，
     *    指向外面之后 `relative` 依然算得进来 —— 实测能读写外部文件。
     *
     * @param {boolean} [forWrite] 写的时候目标文件可能还不存在，只能核最近的
     *   存在的父目录；读的时候直接核文件本身。
     */
    const resolveDataPath = (extId, rel, { forWrite = false } = {}) => {
        const r = extDataRootOf(extId);
        if (!r.ok)
            return r;
        const raw = String(rel ?? '').trim();
        if (!raw)
            return { ok: false, reason: '缺 path（相对数据目录的路径）' };
        if (raw.includes('\0'))
            return { ok: false, reason: 'path 里有非法字符' };
        /** ① 入口拒绝一切绝对形式：`/x`、`\x`、`\\?\…`、`C:x`、`~` */
        if (raw.startsWith('/') || raw.startsWith('\\') || raw.startsWith('~') || /^[a-zA-Z]:/.test(raw)) {
            return { ok: false, reason: '只能传相对数据目录的路径' };
        }
        const abs = resolve(r.dir, raw);
        const back = relative(r.dir, abs);
        /** ② 出口：`..` 用全等而不是 startsWith —— 否则 `.hidden.json` 这种合法名字被误伤 */
        if (!back || back === '..' || back.startsWith(`..${sep}`) || isAbsolute(back)) {
            return { ok: false, reason: '只能读写自己数据目录里的文件' };
        }
        /**
         * ③ 真实路径：解掉 junction / 符号链接之后必须仍在**锚点**下。
         *
         * 锚点必须是 `realpath(<dataDir>/extension-data) + extId`，**不能**用
         * `realpath(r.dir)` 自己跟自己比 —— 那样在「extId 目录本身被换成 junction」
         * 时，把「外部」定义成了「内部」，检查恒真。2026-12-04 第二轮对抗测试实测：
         * 把 `extension-data/kb` 换成指向外部的 junction 后，读写全部 200，
         * 外部文件被覆盖成 "PWNED"。
         */
        const rootReal = realpathOr(r.dir);
        if (!rootReal)
            return { ok: false, reason: '数据目录不可用', internal: true };
        const anchor = realpathOr(join(String(dataDirOf() || '').trim(), 'extension-data'));
        if (anchor) {
            const expect = join(anchor, String(extId));
            if (rootReal.toLowerCase() !== expect.toLowerCase()) {
                return { ok: false, reason: '数据目录指向了别处，拒绝读写' };
            }
        }
        let probe = forWrite ? dirname(abs) : abs;
        let real = realpathOr(probe);
        /** 目标（或它的父目录）还不存在是正常的：一路退到最近的存在的祖先 */
        while (!real && probe !== dirname(probe)) {
            probe = dirname(probe);
            real = realpathOr(probe);
        }
        if (real) {
            const lowRoot = rootReal.toLowerCase();
            const lowReal = real.toLowerCase();
            if (lowReal !== lowRoot && !lowReal.startsWith(lowRoot.endsWith(sep) ? lowRoot : lowRoot + sep)) {
                return { ok: false, reason: '只能读写自己数据目录里的文件（检测到目录指向外部）' };
            }
        }
        return { ok: true, dir: r.dir, abs, rel: back.split(sep).join('/') };
    };
    const memory = () => {
        if (typeof memoryOf !== 'function')
            throw new Error('记忆服务不可用');
        return memoryOf();
    };
    const journal = () => {
        if (typeof journalOf !== 'function')
            throw new Error('日记服务不可用');
        return journalOf();
    };
    const channel = () => {
        if (typeof channelOf !== 'function')
            throw new Error('发送通道不可用');
        return channelOf();
    };
    /** 统一的业务错误返回（400 = 参数问题，可让扩展自己改；500 才是宿主故障）。 */
    const bad = (message, status = 400, error = 'bad_request') => ({ status, body: { ok: false, error, message } });
    return {
        /** 只读：在线 / 绑定 / 心情 / 最近一次说话的档位。 */
        async state() {
            const setup = setupOf() ?? {};
            let owner = false;
            try {
                owner = Boolean(String(setup.roostOwner?.() ?? '').trim());
            }
            catch { /* 未就绪 */ }
            /**
             * 可选目标列表（D4）：只给脱敏 label + 宿主已认的别名 `owner`
             * （`resolveExtTarget` 解析成主人私聊），**绝不回 openid / QQ 号 / uins**。
             * 没配主人时为空数组：扩展可据此隐藏「发给主人」的选项。
             */
            const targets = owner ? [{ label: '主人私聊', target: 'owner' }] : [];
            return {
                status: 200,
                body: {
                    ok: true,
                    mood: moodOf() ?? {},
                    moodText: String(moodTextOf() ?? ''),
                    bindings: {
                        roostOwner: owner,
                        ownersConfigured: Boolean(setup.ownersConfigured),
                    },
                    targets,
                    /**
                     * 档位只给「最近一次真实说话的档位」，并显式标注它不是当前请求的。
                     * 扩展没有 QQ 身份，硬编一个档位回去只会让人误会。
                     */
                    lastBucket: String(lastBucketOf() ?? ''),
                    lastBucketNote: '这是宿主最近一次处理真实消息时的档位，不代表本请求的身份',
                },
            };
        },
        /** 只读：心情。 */
        async mood() {
            return { status: 200, body: { ok: true, ...(moodOf() ?? {}) } };
        },
        /**
         * 写：调一下当前心情（`POST /v1/mood/nudge`，D5）。
         *
         * 只改 `valence`：取当前值 + 夹后的 `delta`（±0.5），再夹到 -1..1，作为
         * **绝对值**交给注入的 `moodSetOf`（宿主 `mood.set`，自带落盘 / 历史）。
         * 请求体里的 `energy` / `sociability` / 自定义情绪键一律不透传——否则等于
         * 给扩展开了一条绕过 `mood:write` 语义的任意心情写入口。
         *
         * 零 delta / 非数字直接 400 且不调 `mood.set`：避免留下「什么都没变」的历史。
         * 未注入 `moodSetOf` 回 501 `not_configured`，不假装成功。
         */
        async 'mood.nudge'({ body }) {
            if (typeof moodSetOf !== 'function') {
                return bad('宿主未注入心情写入', 501, 'not_configured');
            }
            const delta = body?.delta;
            if (typeof delta !== 'number' || !Number.isFinite(delta) || delta === 0) {
                return bad('delta 必须是非零有限数字');
            }
            const step = Math.max(-MOOD_NUDGE_MAX, Math.min(MOOD_NUDGE_MAX, delta));
            const cur = moodOf() ?? {};
            const base = typeof cur?.valence === 'number' && Number.isFinite(cur.valence) ? cur.valence : 0;
            const next = Math.max(-1, Math.min(1, base + step));
            const reason = body?.reason == null ? '' : String(body.reason).trim().slice(0, 60);
            const patch = { valence: next };
            if (reason)
                patch.reason = reason;
            let out;
            try {
                out = await moodSetOf(patch);
            }
            catch (e) {
                return bad(`写心情失败：${e?.message ?? e}`, 500, 'internal');
            }
            return { status: 200, body: { ok: true, applied: true, ...(out ?? {}) } };
        },
        /** 只读：会话上下文摘要（最近 N 条，正文截断）。 */
        async context({ body, query }) {
            const chatId = targetOf(body, query);
            if (!chatId)
                return bad('缺 chatId / target');
            const limit = Math.min(Math.max(Number(body?.limit) || 10, 1), MAX_ROWS);
            let rows = [];
            try {
                rows = journal().recent(chatId, limit, 'chat', aliasesOf(chatId)) ?? [];
            }
            catch (e) {
                return bad(`读上下文失败：${e?.message ?? e}`, 500, 'internal');
            }
            return {
                status: 200,
                body: {
                    ok: true,
                    chatId,
                    count: rows.length,
                    recent: rows.map((r) => ({
                        at: Number(r?.at) || 0,
                        text: str(r?.text, 200),
                    })),
                },
            };
        },
        /**
         * 写：注册 / 覆盖 / 删除一段「上下文补充」（`POST /v1/prompt.context`）。
         *
         * 和 `/v1/message` 的区别：那条是把话送进对话历史、跑一整轮模型；这条
         * 只往 system prompt 尾部加一段**参考资料**，不产生消息、不进记忆。
         *
         * 权限：`prompt:write` 是敏感 scope，安装时逐条告知。但这里的能力是
         * **只追加**——改不了人格、改不了规则、改不了别的扩展的段；顺序上还排在
         * 人格与安全边界之前（order 895），压不过宿主自己的约束。
         */
        async 'prompt.context'({ body, client }) {
            const store = promptContextsOf?.();
            if (!store)
                return bad('宿主没有启用扩展上下文注入', 501, 'not_implemented');
            /**
             * **extId 只能从令牌读**。请求体自报就等于「谁都能覆盖别人的段」，
             * 和 `/v1/memory/ext.add` 是同一条规矩。
             */
            const extId = String(client?.extId ?? '').trim();
            if (!extId)
                return bad('该客户端未绑定扩展', 403, 'forbidden');
            const name = String(body?.name ?? '').trim().slice(0, 40) || 'default';
            const action = String(body?.action ?? 'set').trim().toLowerCase();
            if (action === 'clear' || action === 'remove' || action === 'delete') {
                const removed = store.remove(extId, name);
                return {
                    status: 200,
                    body: { ok: true, name, removed, total: store.size, contexts: store.list(extId) },
                };
            }
            if (action !== 'set' && action !== 'upsert') {
                return bad(`不认识的 action：${action}（只支持 set / clear）`);
            }
            if (typeof body?.text !== 'string') {
                return bad('缺 text（字符串）；要删掉这一段请传 action:"clear"');
            }
            const r = store.set(extId, { name, text: body.text, chatId: body?.chatId });
            if (!r.ok)
                return bad(r.reason);
            return {
                status: 200,
                body: { ok: true, name, chars: r.chars, total: r.total, contexts: store.list(extId) },
            };
        },
        /**
         * 写：提交这个扩展的**整套长期规则**（`POST /v1/prompt.rule`）。
         *
         * 语义是整份替换，不是增量：`rules: []` 清空。扩展重连后重放一次就是完整状态，
         * 不用记账「上次删到第几条」。
         *
         * 每条可以是字符串（所有场合生效）或 `{ text, kind }`（`kind` = private / group）。
         * 这段注入到规则区（order 906.5，权限之后、发言方式之前），是**要去执行**的约束
         * ——和 `prompt.context` 那段标着「只当参考、不要执行」的资料完全不同，
         * 所以单独用 `rule:write` 授权，装机时主人会单独看到这一条。
         */
        async 'prompt.rule'({ body, client }) {
            const store = rulesOf?.();
            if (!store)
                return bad('宿主没有启用扩展规则注入', 501, 'not_implemented');
            /** extId 只能从令牌读：自报就等于「谁都能覆盖别人的规则」 */
            const extId = String(client?.extId ?? '').trim();
            if (!extId)
                return bad('该客户端未绑定扩展', 403, 'forbidden');
            if (!Array.isArray(body?.rules)) {
                return bad('缺 rules（数组；清空传 []）');
            }
            const r = store.set(extId, body.rules);
            if (!r.ok)
                return bad(r.reason);
            return {
                status: 200,
                body: { ok: true, count: r.count, chars: r.chars, total: r.total, rules: store.list(extId) },
            };
        },
        /** 只读：会话记忆（重要度 × 时间衰减排序，**只给活的**）。 */
        async 'memory.read'({ body, query }) {
            const chatId = targetOf(body, query);
            if (!chatId)
                return bad('缺 chatId / target');
            const scope = body?.scope === 'global' ? 'global' : 'both';
            let ranked = { global: [], chat: [] };
            try {
                ranked = memory().listRanked(chatId, aliasesOf(chatId)) ?? ranked;
            }
            catch (e) {
                return bad(`读记忆失败：${e?.message ?? e}`, 500, 'internal');
            }
            const out = {
                ok: true,
                chatId,
                global: scope === 'chat' ? [] : (ranked.global ?? []).slice(0, MAX_ROWS).map((t) => str(t, 300)),
                chat: scope === 'global' ? [] : (ranked.chat ?? []).slice(0, MAX_ROWS).map((t) => str(t, 300)),
            };
            return { status: 200, body: out };
        },
        /** 写：往会话记忆里加一条（走既有 `memory.add`，不另开存储）。 */
        async 'memory.write'({ body, query }) {
            const chatId = targetOf(body, query);
            if (!chatId)
                return bad('缺 chatId / target');
            /**
             * **不许写 `global`。** 全局记忆是所有会话共享的一份，扩展有了
             * `memory:write`（默认就给了）就能污染每一个群 —— 这是权限放大。
             * 要写自己的东西请走 `/v1/memory/ext.add`（extId 由令牌绑定）。
             */
            if (body?.scope === 'global') {
                return bad('扩展不能写全局记忆（会影响所有会话）；要记自己的东西请用 /v1/memory/ext.add', 403, 'forbidden');
            }
            const fact = String(body?.fact ?? body?.text ?? '').trim().slice(0, MAX_FACT);
            if (!fact)
                return bad('缺 fact / text');
            const scope = 'chat';
            let ok = false;
            try {
                ok = memory().add(chatId, fact, scope, { w: 1, src: { via: 'ext-api' } });
            }
            catch (e) {
                return bad(`写记忆失败：${e?.message ?? e}`, 500, 'internal');
            }
            /**
             * `add()` 现在**如实返回落盘结果**：记忆文件读不动 / 写不进去时回 false。
             * 不看它就会回一个假的 `ok:true`——而那条事实在锁解除后的重读里会被
             * 盘上内容替换掉，扩展以为记上了，其实什么都没有。
             */
            if (ok === false) {
                return bad('记忆文件正被占用或写不进去，这条没记上，稍后重试', 503, 'internal');
            }
            return { status: 200, body: { ok: true, chatId, scope, chars: [...fact].length } };
        },
        /**
         * 写：给某条已存在的事实设 / 撤「待跟进」。
         *
         * **不许碰全局**（跟 `memory.write` 同一个理由，虽然路径不同）：
         * `dueFollowUps` 对任何会话都会读全局事实，而 `question` 是会被原样
         * 注入提示词的——扩展只要在一条全局事实上挂个问题，就能把任意文本
         * 塞进**所有会话**（含主人私聊）的【该问的事】，等于提示注入。
         * 要给自己群加待跟进就写本会话的事实。
         */
        async 'memory.followUp'({ body, query }) {
            const chatId = targetOf(body, query);
            if (!chatId)
                return bad('缺 chatId / target');
            if (body?.scope === 'global') {
                return bad('扩展不能给全局事实设待跟进（会注入到所有会话）；请用本会话的事实', 403, 'forbidden');
            }
            const fact = String(body?.fact ?? body?.text ?? '').trim().slice(0, MAX_FACT);
            if (!fact)
                return bad('缺 fact / text');
            const scope = 'chat';
            try {
                if (body?.cancel === true) {
                    const r = memory().clearFollowUp(chatId, fact, aliasesOf(chatId));
                    return r.ok ? { status: 200, body: { ok: true, ...r } } : bad(r.message || '没撤成');
                }
                const r = memory().setFollowUp(chatId, fact, {
                    at: Number(body?.at) || 0,
                    inDays: Number(body?.inDays) || 0,
                    question: String(body?.question ?? ''),
                }, scope, aliasesOf(chatId));
                return r.ok ? { status: 200, body: { ok: true, ...r } } : bad(r.message || '没设成');
            }
            catch (e) {
                return bad(`设待跟进失败：${e?.message ?? e}`, 500, 'internal');
            }
        },
        /**
         * 让机器人主动说一句。
         *
         * 群场景**必须**真算 `group_push` 授权：`channel.send()` 的默认值是 `true`，
         * 照默认传等于跳过官方硬前置，发不出去还要等到上游报错。
         */
        async say({ body, query }) {
            const scene = sceneOf(body);
            const target = targetOf(body, query);
            if (!target)
                return bad('缺 target / chatId');
            const text = String(body?.text ?? '').slice(0, MAX_TEXT).trim();
            if (!text)
                return bad('缺 text');
            let hasGroupAuthz = true;
            if (scene === 'group') {
                try {
                    hasGroupAuthz = Boolean(memory().hasAuthz(target, 'group_push', aliasesOf(target)));
                }
                catch (e) {
                    return bad(`查群授权失败：${e?.message ?? e}`, 500, 'internal');
                }
                if (!hasGroupAuthz) {
                    return bad('这个群没有 group_push 授权，主动消息发不出去', 403, 'forbidden');
                }
            }
            try {
                const ch = channel().get?.();
                if (!ch?.send)
                    return bad('发送通道不可用', 500, 'internal');
                const r = await ch.send({
                    scene,
                    target,
                    text,
                    hasGroupAuthz,
                    requestId: str(body?.requestId, 80),
                    rawText: text,
                    dedupeExempt: body?.dedupeExempt === true,
                });
                return { status: r?.ok ? 200 : 400, body: r ?? { ok: false, message: '发送通道没有返回结果' } };
            }
            catch (e) {
                return bad(`发送失败：${e?.message ?? e}`, 500, 'internal');
            }
        },
        /**
         * 扩展直接往会话发东西：文本 / 文件 / 官方图文卡片，**不跑模型**。
         *
         * 三条内容至少给一个。文本与文件可以同发（先文本后文件，和模型回话的
         * 顺序一致）；卡片独占一条消息——平台侧一条消息只有一种富文本。
         *
         * 文件只认扩展自己目录里的（见 `checkExtFile`）：这是这个端点唯一
         * 能造成「往外投递任意文件」的口子，必须卡死在扩展自己的地盘里。
         */
        async send({ body, client }) {
            const rawTarget = targetOf(body);
            /**
             * `target:"owner"`：扩展不该知道主人的 openid，由宿主在这里补上。
             * 没写别名时行为与以前完全一致（空 target 照样报错）。
             */
            const resolved = resolveExtTarget(rawTarget, {
                scene: sceneOf(body),
                ownerOf,
                resolveRecentGroup: typeof resolveRecentGroupOf === 'function' ? resolveRecentGroupOf : null,
            });
            if (!resolved.ok)
                return bad(resolved.why);
            let scene = resolved.scene;
            let target = resolved.target;
            if (resolved.recent) {
                try {
                    target = String((await resolveRecentGroupOf()) || '').trim();
                }
                catch (e) {
                    return bad(`找「最近说话的群」失败：${e?.message ?? e}`);
                }
                if (!target)
                    return bad('没有可发的群：最近没有群说过话，或者都没有 group_push 授权');
            }
            const text = str(body?.text, MAX_TEXT).trim();
            const card = body?.card && typeof body.card === 'object' && !Array.isArray(body.card) ? body.card : null;
            const rawFiles = Array.isArray(body?.files) ? body.files : [];
            /** 语音只收单个路径字符串（不收数组，避免与 files 的 MAX_FILES 口径打架） */
            const rawVoice = typeof body?.voice === 'string' ? body.voice.trim() : '';
            if (!text && !card && !rawFiles.length && !rawVoice)
                return bad('text / files / card / voice 至少给一个');
            if (rawFiles.length > MAX_FILES)
                return bad(`一次最多发 ${MAX_FILES} 个文件`);
            if (card) {
                const why = tuwenProblem(card);
                if (why)
                    return bad(`图文卡片不合格：${why}`);
            }
            /** 文件必须在扩展自己的目录里；没绑 extId 的令牌（面板客户端）一律不许发文件 */
            const checked = [];
            if (rawFiles.length) {
                const extId = String(client?.extId ?? '').trim();
                if (!extId)
                    return bad('这个令牌没有绑定扩展，不能发文件', 403, 'forbidden');
                for (const one of rawFiles) {
                    const v = checkExtFile(extId, one);
                    if (!v.ok) {
                        return v.internal ? bad(v.reason, 500, 'internal') : bad(v.reason, 400);
                    }
                    checked.push(v.file);
                }
            }
            /**
             * 语音文件必须在扩展自己的**数据目录**里（不是安装目录，见 `checkExtDataFile`）；
             * 没绑 extId 的令牌同样不许发——与 files 口径一致。
             */
            let voiceFile = '';
            if (rawVoice) {
                const extId = String(client?.extId ?? '').trim();
                if (!extId)
                    return bad('这个令牌没有绑定扩展，不能发语音', 403, 'forbidden');
                const v = checkExtDataFile(extId, rawVoice);
                if (!v.ok) {
                    return v.internal ? bad(v.reason, 500, 'internal') : bad(v.reason, 400);
                }
                voiceFile = v.file;
            }
            let hasGroupAuthz = true;
            if (scene === 'group') {
                try {
                    hasGroupAuthz = Boolean(memory().hasAuthz(target, 'group_push', aliasesOf(target)));
                }
                catch (e) {
                    return bad(`查群授权失败：${e?.message ?? e}`, 500, 'internal');
                }
                if (!hasGroupAuthz) {
                    return bad('这个群没有 group_push 授权，主动消息发不出去', 403, 'forbidden');
                }
            }
            const requestId = str(body?.requestId, 80);
            const out = { ok: true, scene, target, text: null, files: [], card: null, voice: null };
            try {
                const ch = channel().get?.();
                if (!ch)
                    return bad('发送通道不可用', 500, 'internal');
                /** ① 文本：有 card 就不发正文（一条消息只能一种富文本） */
                if (text && !card) {
                    const r = await ch.send({
                        scene, target, text, hasGroupAuthz, requestId,
                        rawText: text,
                        dedupeExempt: body?.dedupeExempt === true,
                    });
                    out.text = { ok: Boolean(r?.ok), id: String(r?.id ?? ''), message: r?.message ?? '' };
                    if (!r?.ok)
                        out.ok = false;
                    /** B3a：扩展代发成功也记进已发短窗上下文（sendOut/qq_send/主动之外的 ext 路径） */
                    if (r?.ok && r?.id) {
                        try {
                            const run = typeof outActionsOf === 'function' ? outActionsOf() : null;
                            run?.noteSent?.(target, { id: String(r.id), kind: scene === 'group' ? 'group' : 'c2c', at: Date.now(), text, source: 'ext' });
                        }
                        catch { /* 记账失败不影响发送 */ }
                    }
                }
                /** ② 文件：走 outActions，它管着去重、冷却记录和账本 requestId */
                if (checked.length) {
                    const run = typeof outActionsOf === 'function' ? outActionsOf() : null;
                    if (typeof run !== 'function')
                        return bad('出站动作层不可用', 500, 'internal');
                    const r = await run({ text: '', extra: { files: checked, requestId }, scene, target });
                    out.files = checked.map((f) => ({ file: f, ok: Boolean(r?.ok) }));
                    if (!r?.ok)
                        out.ok = false;
                }
                /**
                 * ③ 语音：走 `channel.sendVoice`（内部已判总开关与试运行，这里不重复判）。
                 * 只传 `{scene,target,path}`——它的签名没有 `requestId`/`hasGroupAuthz`，
                 * 照抄 `ch.send` 会带多余键；幂等键本次不处理（另起议题）。
                 */
                if (voiceFile) {
                    const r = await ch.sendVoice({ scene, target, path: voiceFile });
                    out.voice = { ok: Boolean(r?.ok), id: String(r?.id ?? ''), message: r?.message ?? '' };
                    if (!r?.ok)
                        out.ok = false;
                }
                /** ④ 卡片：独占一条 */
                if (card) {
                    const r = await ch.send({
                        scene,
                        target,
                        hasGroupAuthz,
                        requestId,
                        card: {
                            title: String(card.title).trim(),
                            description: String(card.description).trim(),
                            url: String(card.url).trim(),
                            picUrl: String(card.picUrl ?? card.pic_url).trim(),
                        },
                    });
                    out.card = { ok: Boolean(r?.ok), id: String(r?.id ?? ''), message: r?.message ?? '' };
                    if (!r?.ok)
                        out.ok = false;
                }
            }
            catch (e) {
                return bad(`发送失败：${e?.message ?? e}`, 500, 'internal');
            }
            return { status: out.ok ? 200 : 400, body: out };
        },
        /**
         * 列直连协议能力表。
         *
         * 扩展要知道框架现在挂了哪些插件工具（`tool.*`）才能调用；能力表是连上
         * 之后从框架拉的，插件热重载后框架会推 `capabilities.changed` 让它刷新。
         * 这里只报「可扩展调用」的那一半，写/管理面仍不出现在清单里。
         */
        'roost.capabilities'({ query }) {
            const link = typeof roostOf === 'function' ? roostOf() : null;
            const caps = link?.caps ?? null;
            if (!caps) {
                return bad('还没连上 roost 外接协议，拿不到能力表', 503, 'internal');
            }
            const all = caps.list();
            const filter = String(query?.filter ?? '').trim().toLowerCase();
            const match = (n) => !filter || n.toLowerCase().includes(filter);
            const tools = all.filter((m) => m.name.startsWith('tool.') && match(m.name));
            const withDesc = (list) => list
                .filter((n) => caps.has(n) && match(n))
                .map((n) => ({ name: n, scope: 'read', desc: (all.find((m) => m.name === n)?.desc ?? '') }));
            /**
             * 两份清单，别只报短的。
             *
             * `readonly` 是 `roost.read`（默认 `state:read`）能调的；身份 / 账本 /
             * 投递那批在 `callable` 里——它们要 `message:write`，`roost.call` 仍能调。
             * 只报 `readonly` 的话，拿 message:write 的扩展按能力表看不到 `msg.get`
             * 之类，以为框架没有这个能力（2026-11 复核）。
             */
            const readonly = withDesc(EXT_ROOST_READONLY);
            const callableOnly = withDesc(EXT_ROOST_CALLABLE).filter((m) => !EXT_ROOST_READONLY.includes(m.name));
            return {
                status: 200,
                body: {
                    ok: true,
                    connected: Boolean(link?.connected),
                    updatedAt: caps.lastAt(),
                    tools: tools.map((m) => ({ name: m.name, scope: m.scope, desc: m.desc, parameters: m.parameters })),
                    readonly,
                    /** 这些**只能**走 `roost.call`（要 message:write） */
                    callableOnly,
                    send: EXT_ROOST_SEND.slice(),
                    note: '用 POST /v1/roost.call 调用；readonly 也可用 /v1/roost.read（只要 state:read）。写 / 管理面不对扩展开放',
                },
            };
        },
        /**
         * 代扩展调一个直连协议方法。
         *
         * 框架地址和令牌只在宿主手里；扩展拿到的永远是这份受白名单约束的转发。
         * `msg.send` 额外走参数收窄（目标 / 被动窗口 / 账本键都不许自报）。
         */
        async 'roost.call'({ body, client }) {
            const link = typeof roostOf === 'function' ? roostOf() : null;
            if (!link || typeof link.rpc !== 'function') {
                return bad('还没连上 roost 外接协议', 503, 'internal');
            }
            const method = String(body?.method ?? '').trim();
            const verdict = classifyRoostCall(method, link.caps ?? null);
            if (!verdict.ok)
                return bad(verdict.why, 403, 'forbidden');
            const input = body?.params && typeof body.params === 'object' && !Array.isArray(body.params)
                ? body.params : {};
            let params = input;
            if (verdict.kind === 'send') {
                const resolved = resolveExtTarget(input.target ?? input.chatId ?? '', {
                    scene: input.scene ?? input.kind,
                    ownerOf,
                    allowEmpty: true,
                    resolveRecentGroup: typeof resolveRecentGroupOf === 'function' ? resolveRecentGroupOf : null,
                });
                if (!resolved.ok)
                    return bad(resolved.why);
                let target = resolved.target;
                if (resolved.recent) {
                    try {
                        target = String((await resolveRecentGroupOf()) || '').trim();
                    }
                    catch (e) {
                        return bad(`找「最近说话的群」失败：${e?.message ?? e}`);
                    }
                    if (!target)
                        return bad('没有可发的群：最近没有群说过话，或者都没有 group_push 授权');
                }
                if (resolved.scene === 'group') {
                    let ok = false;
                    try {
                        ok = Boolean(memory().hasAuthz(target, 'group_push', aliasesOf(target)));
                    }
                    catch (e) {
                        return bad(`查群授权失败：${e?.message ?? e}`, 500, 'internal');
                    }
                    if (!ok)
                        return bad('这个群没有 group_push 授权，主动消息发不出去', 403, 'forbidden');
                }
                const narrowed = narrowMsgSend(input, { ...resolved, target });
                if (!narrowed.ok)
                    return bad(narrowed.why);
                /** 协议直通也不能绕过 `/v1/send` 那份卡片校验：字段不合格平台会静默拒 */
                if (narrowed.params.card) {
                    const why = tuwenProblem(narrowed.params.card);
                    if (why)
                        return bad(`图文卡片不合格：${why}`);
                }
                /**
                 * 幂等键由**宿主**生成，扩展不许自报（`narrowMsgSend` 会把自报的丢掉）。
                 *
                 * 以前这里压根没给，于是扩展直发的消息在框架 `outbound.send()` 里
                 * 走「没有 requestId」那条分支：只进消息账本、不进 deliveries 表，
                 * 面板「投递」里查不到，审核结果也没人跟踪终态。
                 *
                 * 每次调用给一个新 UUID：既不会把「连点两次」误判成重复，
                 * 又让每条直发都有可查的终态。
                 */
                params = {
                    ...narrowed.params,
                    requestId: `ext-${String(client?.extId ?? 'ext').slice(0, 40)}-${randomUUID()}`,
                };
            }
            else if (verdict.kind === 'tool') {
                /** 协议约定：插件工具的参数统一包成 `{ args }` */
                params = { args: input };
            }
            try {
                const data = await link.rpc(method, params);
                return { status: 200, body: { ok: true, method, data: data ?? null } };
            }
            catch (e) {
                return bad(`协议调用失败（${method}）：${String(e?.message ?? e).slice(0, 180)}`, 502, 'internal');
            }
        },
        /**
         * 只读版：只放 `readonly`，不发消息、不调插件工具。
         *
         * 参数不需要 `narrowMsgSend` 那套收窄——只读方法没有目标 / 账本键，
         * 直接把 `params` 透传给 `link.rpc`。路由层用的是 `state:read`，
         * 所以扩展读运行状态不必先拿到 `message:write`。
         */
        async 'roost.read'({ body }) {
            const link = typeof roostOf === 'function' ? roostOf() : null;
            if (!link || typeof link.rpc !== 'function') {
                return bad('还没连上 roost 外接协议', 503, 'internal');
            }
            const method = String(body?.method ?? '').trim();
            /** `surface:'read'`：`PRIVATE` 那批（身份/账本/投递）在这里要提示改用 roost.call */
            const verdict = classifyRoostCall(method, link.caps ?? null, { surface: 'read' });
            if (!verdict.ok)
                return bad(verdict.why, 403, 'forbidden');
            if (verdict.kind !== 'readonly') {
                return bad('roost.read 只接受只读方法；发消息 / 插件工具请用 roost.call', 403, 'forbidden');
            }
            const input = body?.params && typeof body.params === 'object' && !Array.isArray(body.params)
                ? body.params : {};
            try {
                const data = await link.rpc(method, input);
                return { status: 200, body: { ok: true, method, data: data ?? null } };
            }
            catch (e) {
                return bad(`协议调用失败（${method}）：${String(e?.message ?? e).slice(0, 180)}`, 502, 'internal');
            }
        },
        /**
         * 投递一条消息进 QQ 会话，跑完整一轮，回复发回同一目标。
         *
         * `sender.bucket` **写死 `member`**：`bucketOf()` 信任 payload 里的这个字段，
         * 一旦让它来自请求体，扩展自报 `owner` 就能以主人身份跑这一轮（拿到
         * `edit` / `write` / `bash` 这些工具）。要更高能力请走 scope，不靠自称。
         */
        async message({ body, client }) {
            const scene = sceneOf(body);
            const target = targetOf(body);
            if (!target)
                return bad('缺 target / chatId');
            const text = String(body?.text ?? '').slice(0, MAX_TEXT).trim();
            if (!text)
                return bad('缺 text');
            if (typeof onInbound !== 'function')
                return bad('入站链路不可用', 500, 'internal');
            const payload = {
                /**
                 * `id` 必须给且唯一：`handleTurn` 用它派生 `requestId`（`${payload.id}:main`）
                 * 和 journal 的主键。缺了会变成 `undefined:main` —— 所有 `/v1/message`
                 * 共用同一个投递 id，从第二条起被框架的幂等账本当重复而静默丢弃。
                 */
                id: `api-${String(client?.extId ?? 'ext')}-${randomUUID()}`,
                /** `target` 是宿主的「这条消息发往哪里」，`handleTurn` 用它记 pending / awake。 */
                target,
                /**
                 * **正文写在 `text` 里**。`renderInbound()` 只读 `p.text`
                 * （`inbound.js:13`）；写成 `said` 会让模型收到空消息 —— 上一版就是
                 * 这个错，测试因为断言自己造的字段而没抓到。
                 */
                text,
                said: text,
                chat: {
                    chatId: target,
                    kind: scene,
                    uin: '',
                    groupUin: scene === 'group' ? target : '',
                    aliases: [],
                },
                sender: { bucket: 'member', level: '', name: str(body?.senderName, 40) || '扩展消息' },
                /**
                 * 扩展没有 HTTP 回话窗口，`reply` 留空；`postReply` 见到
                 * `__channel.send` 就改走发送通道（`server.js` 的回退分支）。
                 * 这里给的是**函数**而不是 URL —— 回话地址一旦外部可控就是 SSRF 面。
                 */
                reply: null,
                __channel: {
                    send: async (replyText, meta) => {
                        const ch = channel().get?.();
                        if (!ch?.send)
                            return { ok: false, message: '发送通道不可用' };
                        /**
                         * 代发决断（014 对齐 aurabot brokerReview）：仅「私聊主人」目标过 `brokerReview`；
                         * 群聊、私聊非主人都直发，不调模型。模型判 `/` 时不发（只回 `{ ok:false }`），
                         * 判 `原样` 或异常 fail-open 时按**原文**发（绝不拿模型输出替换正文）。
                         */
                        const brokerBlock = await guardBrokerReviewSend({ scene, target, replyText, client, ownerOf, brokerReviewOf });
                        if (brokerBlock)
                            return brokerBlock;
                        let authz = true;
                        if (scene === 'group') {
                            try {
                                authz = Boolean(memory().hasAuthz(target, 'group_push', aliasesOf(target)));
                            }
                            catch {
                                authz = false;
                            }
                        }
                        const sentReply = await ch.send({
                            scene,
                            target,
                            text: replyText,
                            hasGroupAuthz: authz,
                            /** 转交框架投递账本的幂等键（`postReply` 传进来的 `extra.requestId`）。 */
                            requestId: str(meta?.requestId, 80),
                            rawText: String(replyText ?? ''),
                            dedupeExempt: meta?.dedupeExempt === true,
                        });
                        /** B3a：扩展消息轮回复成功也记进已发短窗上下文 */
                        if (sentReply?.ok && sentReply?.id) {
                            try {
                                const run = typeof outActionsOf === 'function' ? outActionsOf() : null;
                                run?.noteSent?.(target, { id: String(sentReply.id), kind: scene === 'group' ? 'group' : 'c2c', at: Date.now(), text: replyText, source: 'ext' });
                            }
                            catch { /* 记账失败不影响发送 */ }
                        }
                        return sentReply;
                    },
                },
                __fromApi: { extId: client?.extId ?? null },
            };
            try {
                onInbound(payload);
            }
            catch (e) {
                return bad(`投递失败：${e?.message ?? e}`, 500, 'internal');
            }
            return {
                status: 202,
                body: {
                    ok: true,
                    accepted: true,
                    target,
                    note: '已入队；这一轮结束后回复会发到同一目标（异步，不在本响应里返回正文）',
                },
            };
        },
        /**
         * 扩展主动消息素材通道（0.4）。
         *
         * 扩展只投递「有什么值得说」；排队、门闸、群授权、措辞、结算全在宿主。
         * 扩展拿不到 target 也能主动推，因为目标是宿主按 owner / 群配置解析的，
         * 不是扩展自报的会话。返回 200 只表示**收下了**，发没发出去看 delivery。
         */
        /**
         * 取走面板上点过的按钮动作。
         *
         * **读即消费**：扩展取走之后队列清空，否则它每轮轮询都会重复执行同一个
         * 点击。`extId` 只信令牌 —— 扩展读不到别的扩展的动作。
         *
         * 动作名本身不在这里校验：入队时已经比对过清单里的 `ui.actions`，
         * 这里再查一次只会让「扩展改了清单、宿主没重载」这种情况变得难以解释。
         */
        async 'ext-ui.actions'({ client, query }) {
            if (typeof uiActionsOf !== 'function')
                return bad('扩展动作通道不可用', 500, 'internal');
            const extId = String(client?.extId ?? '').trim();
            if (!extId)
                return bad('这个令牌没有绑定扩展，不能取动作', 403, 'forbidden');
            const q = uiActionsOf();
            const first = q.take(extId);
            if (first.actions.length)
                return { status: 200, body: first };
            /**
             * 带 `wait` 就挂住这个请求，动作一入队立刻返回（长轮询）。
             * 扩展没带 `wait`（老版本 / 手动 curl）时立刻返回空，行为不变。
             */
            const waitMs = Math.max(0, Math.min(30_000, Number(query?.wait) || 0));
            if (!waitMs)
                return { status: 200, body: first };
            await q.wait(extId, waitMs);
            return { status: 200, body: q.take(extId) };
        },
        /**
         * 向量：把一批文本换成向量。
         *
         * 只对**已装扩展**开放（令牌必须绑 extId）—— 这是"扩展算相似度"，
         * 不是给外部当通用 embedding API 用。
         *
         * 宿主没配向量就回 501：扩展据此回落纯关键词，不能假装成功
         * （返回空向量会让所有相似度算成 0，表现成"检索莫名其妙变差"）。
         */
        async embed({ body, client }) {
            const extId = String(client?.extId ?? '').trim();
            if (!extId)
                return bad('该客户端未绑定扩展，不能用向量', 403, 'forbidden');
            const e = typeof embedderOf === 'function' ? embedderOf() : null;
            if (!e || typeof e.enabled !== 'function' || !e.enabled()) {
                return bad('宿主没有可用的向量能力（面板 → 记忆 → 向量：装本地模型或填 API）', 501, 'not_implemented');
            }
            const raw = Array.isArray(body?.texts) ? body.texts : null;
            if (!raw || !raw.length)
                return bad('缺 texts（字符串数组）');
            if (raw.length > 32)
                return bad(`一次最多 32 条（给了 ${raw.length}）`);
            const texts = raw.map((t) => String(t ?? '').slice(0, 2000));
            if (texts.every((t) => !t.trim()))
                return bad('texts 全是空的');
            let vecs;
            try {
                vecs = await e.many(texts);
            }
            catch (err) {
                /** 上游（HTTP 端点）失败：502，让扩展知道是"外面不通"而不是"参数错" */
                return bad(`向量算不出来：${err?.message ?? err}`, 502, 'upstream');
            }
            if (!Array.isArray(vecs) || !vecs.length) {
                return bad('向量算不出来（宿主没返回结果）', 500, 'internal');
            }
            return {
                status: 200,
                body: {
                    ok: true,
                    model: String(e.modelId?.() ?? ''),
                    dim: vecs[0]?.length ?? 0,
                    count: vecs.length,
                    vectors: vecs.map((v) => Array.from(v)),
                },
            };
        },
        /**
         * 只读：拿到自己那一格数据目录的绝对路径 + 共享依赖目录。
         *
         * 首次调用会建目录——扩展取路径就是为了往里写，第一次不存在很正常，
         * 让它自己 `mkdir` 反而多一步且容易漏。
         */
        async 'ext.data.path'({ client }) {
            const extId = String(client?.extId ?? '').trim();
            if (!extId)
                return bad('这个令牌没有绑定扩展，拿不到数据目录', 403, 'forbidden');
            const r = extDataRootOf(extId);
            if (!r.ok)
                return bad(r.reason, 500, 'internal');
            try {
                mkdirSync(r.dir, { recursive: true });
            }
            catch (e) {
                return bad(`建不了数据目录：${e?.message ?? e}`, 500, 'internal');
            }
            return {
                status: 200,
                body: {
                    ok: true,
                    id: extId,
                    dir: r.dir,
                    /** 共享依赖目录：原生二进制（vec0.dll 之类）从这里 loadExtension */
                    depsDir: join(sharedRoot(), 'deps'),
                    note: '这是你自己那一格：市场更新扩展不会动它，备份会带上它',
                },
            };
        },
        /**
         * 只读：读自己目录里的一个文件。
         *
         * 返回 `text` 而不是字节：调这个端点的场景（读配置、读索引元信息）都是文本；
         * 真要读二进制，扩展已经拿到了绝对路径，自己 `fs` 更直接。
         * 超过 512KB 截断并标 `truncated`——不截的话扩展一次拉回 8MB 塞进模型上下文。
         */
        async 'ext.data.read'({ body, client }) {
            const extId = String(client?.extId ?? '').trim();
            if (!extId)
                return bad('这个令牌没有绑定扩展，读不到数据目录', 403, 'forbidden');
            const p = resolveDataPath(extId, body?.path);
            if (!p.ok)
                return bad(p.reason, p.internal ? 500 : 400, p.internal ? 'internal' : 'bad_request');
            if (!existsSync(p.abs))
                return bad(`文件不存在：${p.rel}`, 404, 'not_found');
            let st;
            try {
                st = statSync(p.abs);
            }
            catch (e) {
                return bad(`读不到文件信息：${e?.message ?? e}`, 500, 'internal');
            }
            if (!st.isFile())
                return bad('只能读文件，不能读目录');
            /**
             * 只读前 512KB：以前是 `readFileSync` 整份读回来再截断，
             * 一个 8MB 的文件会整份进内存——读接口不该有这种放大。
             *
             * `bytes` 报的是**这次真读到多少**，不是 `stat` 时的大小：扩展自己就在写
             * 这个目录，读的瞬间文件可能被截短/重写，拿旧 stat 当结论会出现
             * 「bytes=307200 但 text 只有 100 字节、truncated=false」这种自相矛盾
             * （2026-12-04 第二轮对抗测试实测 784 次读里 125 次不一致）。
             */
            let text = '';
            let truncated = false;
            let readBytes = 0;
            try {
                const fd = openSync(p.abs, 'r');
                try {
                    const want = Math.min(st.size, DATA_READ_MAX);
                    const buf = Buffer.allocUnsafe(Math.max(want, 1));
                    readBytes = readSync(fd, buf, 0, want, 0);
                    text = buf.subarray(0, readBytes).toString('utf8');
                    truncated = st.size > readBytes || readBytes >= DATA_READ_MAX;
                }
                finally {
                    closeSync(fd);
                }
            }
            catch (e) {
                return bad(`读取失败：${e?.message ?? e}`, 500, 'internal');
            }
            return {
                status: 200,
                body: {
                    ok: true,
                    path: p.rel,
                    bytes: readBytes,
                    sizeAtStat: st.size,
                    truncated,
                    text,
                },
            };
        },
        /**
         * 写：写自己目录里的一个文件（白名单后缀、≤512KB、tmp→rename 原子替换）。
         *
         * `text` 与 `base64` 二选一：文本用前者，sqlite / 向量表用后者。
         * 原子替换不是洁癖——写到一半崩了会留下半个 JSON，下次读就是解析失败，
         * 而扩展通常只在启动时读一次，表现成「数据莫名其妙没了」。
         */
        async 'ext.data.write'({ body, client }) {
            const extId = String(client?.extId ?? '').trim();
            if (!extId)
                return bad('这个令牌没有绑定扩展，写不了数据目录', 403, 'forbidden');
            const p = resolveDataPath(extId, body?.path, { forWrite: true });
            if (!p.ok)
                return bad(p.reason, p.internal ? 500 : 400, p.internal ? 'internal' : 'bad_request');
            const ext = extname(p.abs).toLowerCase();
            if (!DATA_ALLOW_EXT.has(ext)) {
                return bad(`不许写 ${ext || '无后缀'} 文件（只允许数据类后缀：json/md/txt/sqlite 等）`);
            }
            let buf;
            if (typeof body?.text === 'string') {
                buf = Buffer.from(body.text, 'utf8');
            }
            else if (typeof body?.base64 === 'string') {
                /**
                 * 同时接受标准 base64 与 base64url：Node 生态里 token / 哈希普遍用
                 * base64url（`-` `_`、可能没有 `=` 填充），只认标准形式会把
                 * `Buffer.toString('base64url')` 的输出全拒掉。
                 * 但**不能像 `Buffer.from(s,'base64')` 那样静默丢非法字符**——
                 * `"!!!abc!!!"` 能解出 3 个字节并写成功，扩展拿到垃圾文件却以为存好了。
                 */
                const b64 = body.base64.replace(/\s+/g, '');
                if (!/^[A-Za-z0-9+/\-_]*={0,2}$/.test(b64) || b64.length % 4 === 1) {
                    return bad('base64 格式不合法（只允许 A-Za-z0-9+/ 或 base64url 的 -_，可带 = 填充）');
                }
                buf = Buffer.from(b64.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
            }
            else {
                return bad('缺 text 或 base64（二选一）');
            }
            if (buf.length > DATA_MAX_BYTES) {
                /** 报实际字节数：`Math.round(x/1024)` 会把 512KB+1 舍成 512KB，提示自相矛盾 */
                return bad(`内容太大（${buf.length} 字节，上限 ${DATA_MAX_BYTES} 字节 = ${DATA_MAX_BYTES / 1024}KB）`);
            }
            try {
                /** 原子写（随机独占 tmp + Windows 占用重试）；失败时 tmp 由 writeFileAtomic 清理 */
                writeFileAtomic(p.abs, buf);
            }
            catch (e) {
                /**
                 * 文件名过长 / NTFS 备用数据流这类是**参数问题**（400），不是宿主故障。
                 * 报 500 会让扩展以为宿主坏了、不敢重试正确写法。
                 */
                const code = String(e?.code ?? '');
                const isParam = code === 'EINVAL' || code === 'ENAMETOOLONG' || code === 'ENOENT' || code === 'EEXIST';
                return bad(`写入失败：${e?.message ?? e}`, isParam ? 400 : 500, isParam ? 'bad_request' : 'internal');
            }
            return { status: 200, body: { ok: true, path: p.rel, bytes: buf.length } };
        },
        async 'proactive.submit'({ body, client }) {
            if (typeof proactiveQueueOf !== 'function' || typeof proactiveDispatcherOf !== 'function') {
                return bad('扩展主动消息通道不可用', 500, 'internal');
            }
            /** 来源只信令牌：body 里写 extId / scene 一律忽略并留日志 */
            const extId = String(client?.extId ?? '').trim();
            if (!extId)
                return bad('这个令牌没有绑定扩展，不能投递素材', 403, 'forbidden');
            if (Object.hasOwn(body, 'extId') || Object.hasOwn(body, 'scene')) {
                log.warn?.('proactive.submit：extId / scene 由宿主决定，忽略请求体里的自报值');
            }
            const r = proactiveQueueOf().submit({
                extId,
                cause: str(body?.cause, 60),
                key: str(body?.key, 160),
                text: str(body?.text, 4000),
                target: str(body?.target, 60),
                approve: body?.approve === true,
                note: str(body?.note, 200),
            });
            if (!r.ok)
                return bad(r.why, r.duplicate ? 409 : 400, r.duplicate ? 'conflict' : 'bad_request');
            let d = { sent: 0, why: '排队中' };
            try {
                d = await proactiveDispatcherOf().drain();
            }
            catch (e) {
                log.warn?.(`素材通道消费失败（条目已入队，下次 tick 会再试）：${e?.message ?? e}`);
            }
            return {
                status: 200,
                body: {
                    ok: true, id: r.id, state: r.state, queued: r.queued,
                    delivery: { sent: d.sent ?? 0, why: d.why ?? '', awaiting: d.awaiting ?? 0 },
                    /** 门闸没过 ≠ 投递失败，扩展据此决定要不要退避重试 */
                    retry: Boolean(d.retry),
                },
            };
        },
        /**
         * 主动消息。
         *
         * **先 `shouldFire()` 再 `fire()`**：`fire()` 自身跳过清醒时段、今日次数、
         * 静默期、免打扰、主人刚说过话这五道门。直调它等于给扩展一个刷屏开关。
         */
        async proactive() {
            if (typeof speakUpOf !== 'function')
                return bad('主动消息模块不可用', 500, 'internal');
            const sp = speakUpOf();
            if (!sp?.fire)
                return bad('主动消息模块不可用', 500, 'internal');
            let decision;
            try {
                /**
                 * 优先用 `speakUp.canFire()`：它内部用的是 `cfgNow()` —— 已合并 `DEFAULTS`
                 * 并从 `ownerOf()` 补好 `chatId`。自己拿 `cfgOf().speakUp` 拼会漏掉这两步，
                 * 结果是「配置里没写 chatId」时端点永远回 429，看起来像频次拦的，实际是配置没读到。
                 */
                decision = typeof sp.canFire === 'function'
                    ? sp.canFire()
                    : shouldFire(sp.state?.() ?? {}, cfgOf()?.speakUp ?? {}, Date.now());
            }
            catch (e) {
                return bad(`判定主动消息能否发送失败：${e?.message ?? e}`, 500, 'internal');
            }
            if (!decision?.fire) {
                return {
                    status: 429,
                    body: { ok: false, error: 'rate_limited', message: `现在不能主动说话：${decision?.why ?? '未到时间'}` },
                };
            }
            try {
                const r = await sp.fire('api');
                return { status: r?.ok ? 200 : 400, body: r ?? { ok: false, message: '没有返回结果' } };
            }
            catch (e) {
                return bad(`主动消息发送失败：${e?.message ?? e}`, 500, 'internal');
            }
        },
        /**
         * 只读的主动搭话状态（阶段 2）：扩展查「现在能不能主动开口 / 今天用了几次」，
         * 不必靠发送失败的回执反推。只调 canFire()（纯判定）与 state()（读快照），
         * **绝不调 fire()**——那是写、会真的发消息。scope 复用 state:read。
         */
        async 'proactive.status'() {
            if (typeof speakUpOf !== 'function')
                return bad('主动消息模块不可用', 500, 'internal');
            const sp = speakUpOf();
            if (!sp?.state)
                return bad('主动消息模块不可用', 500, 'internal');
            let decision = null;
            try {
                decision = typeof sp.canFire === 'function'
                    ? sp.canFire()
                    : shouldFire(sp.state?.() ?? {}, cfgOf()?.speakUp ?? {}, Date.now());
            }
            catch (e) {
                return bad(`判定主动消息状态失败：${e?.message ?? e}`, 500, 'internal');
            }
            const st = sp.state?.() ?? {};
            return {
                status: 200,
                body: {
                    ok: true,
                    canFire: Boolean(decision?.fire),
                    why: decision?.fire ? '' : String(decision?.why ?? '未到时间'),
                    todayCount: Number(st.todayCount) || 0,
                    maxPerDay: Number(cfgOf()?.speakUp?.maxPerDay) || 0,
                    nextAt: st.nextAt ? new Date(st.nextAt).toISOString() : null,
                },
            };
        },
        /** 确保会话存在（建/复用 DSH 会话并挂好工具），不跑模型。 */
        async 'session.ensure'({ body, query }) {
            const chatId = targetOf(body, query);
            if (!chatId)
                return bad('缺 chatId / target');
            if (typeof agentFor !== 'function')
                return bad('会话服务不可用', 500, 'internal');
            /**
             * 用真实的 `chatOf()` 构造，不要手写：
             * 它会按 kind 派生 `preset`（c2c → `roost-private`，group → `roost-social`）
             * 以及 `identityId`。手写漏了 `preset`，`agentFor()` 就会用默认人格建会话 ——
             * 表面上「会话建好了」，实际上跟真人说话时用的不是同一个人格。
             */
            const chat = chatOf({
                chat: {
                    chatId,
                    kind: normalizeKind(body?.kind),
                    name: str(body?.name, 60),
                },
            });
            try {
                const { agent } = await agentFor(chat);
                if (typeof mount === 'function' && agent)
                    mount(agent, chat);
                /**
                 * 工具是异步挂的：不等这一下，扩展紧接着发 `/v1/message` 会拿到空工具表。
                 * 这里只等「挂完」，不跑任何模型轮次。
                 */
                return { status: 200, body: { ok: true, chatId, kind: chat.kind, ready: true } };
            }
            catch (e) {
                return bad(`确保会话失败：${e?.message ?? e}`, 500, 'internal');
            }
        },
        /**
         * 历史消息只读出口（045）：`recent` / `chats` / `search` / `around` 四种取法。
         *
         * ## 为什么单开一条路由而不是拆四条
         *
         * 四种取法共用**同一套**参数（`chatId` / `limit` / `cursor` / `from` / `to` /
         * `uid` / `include`）与同一份权限判定。拆成四条的话，跨会话判定与 `include`
         * 裁剪要抄四遍——抄第三遍时必然有一份忘了加 `crossChat` 判断。
         *
         * ## 失败必须给 reason
         *
         * 空数组既可能是「这段真没消息」，也可能是「你没权限 / 账本没开 / 消息不存在」。
         * 两者混在一起，扩展只能猜，用户看到的是「她说没有」——这正是 008 系列
         * 那批静默失效的形状。所以每一种拒绝都有自己的码，并且**非 200**。
         *
         * | reason | HTTP | 何时 |
         * |---|---|---|
         * | `history_disabled` | 403 / 503 | 宿主关了出口 / 这个 bot 没开账本 |
         * | `scope_denied` | 403 | 没授 `history:read`（`scopeRequired:false` 时 `memory:read` 也行） |
         * | `cross_chat_denied` | 403 | 查了别的会话且没开 `crossChat`，或目标是私聊 |
         * | `no_chat` | 400 | 没传 `chatId`，且当前没有「最近说话的会话」 |
         * | `not_found` | 404 | `around` 的 `messageId` 不在这个会话里 |
         * | `retention_expired` | 400 | `from` 早于保留期 |
         * | `query_failed` | 500 | 查库抛错（账本损坏 / 权限不对） |
         *
         * ## 附件只给类型与描述
         *
         * 整形在 `historyRowOf()`（`ledger-read.js`）里一次做完：`payload` 的
         * base64、`media` 的本地路径都不会出现在返回值里。这条边界与 `/v1/media`
         * 是同一个立场——历史是「知道发生过什么」，不是「拿到原始文件」。
         */
        async history({ body, client }) {
            const conf = cfgOf?.()?.extensions?.history ?? {};
            if (conf.enabled === false) {
                return {
                    status: 403,
                    body: {
                        ok: false,
                        error: 'forbidden',
                        reason: 'history_disabled',
                        message: '宿主关掉了历史出口（config.extensions.history.enabled = false）',
                    },
                };
            }
            /**
             * scope 判定放在 hook 里而不是路由表上：`scopeRequired:false` 时
             * `memory:read` 也放行，这是**配置相关**的判定，路由层的静态 scope
             * 表达不了。代价是这一条在文档的 scope 列里显示成「任意有效令牌」，
             * 所以 `ROUTE_NOTES` 里把两个 scope 都写明。
             */
            const scopes = Array.isArray(client?.scopes) ? client.scopes : [];
            const needScope = conf.scopeRequired !== false;
            const okScope = scopes.includes('history:read')
                || (!needScope && scopes.includes('memory:read'));
            if (!okScope) {
                return {
                    status: 403,
                    body: {
                        ok: false,
                        error: 'forbidden',
                        reason: 'scope_denied',
                        message: needScope
                            ? '缺 scope：history:read（读历史要单独授权）'
                            : '缺 scope：history:read（或 memory:read，当前配置允许用它代替）',
                    },
                };
            }
            const src = typeof ledgerOf === 'function' ? ledgerOf() : null;
            if (!src?.available?.()) {
                return {
                    status: 503,
                    body: {
                        ok: false,
                        error: 'unavailable',
                        reason: 'history_disabled',
                        message: '这个机器人没开账本（找不到 events.db），历史读不到',
                    },
                };
            }
            const op = String(body?.op ?? 'recent').trim() || 'recent';
            if (!['recent', 'chats', 'search', 'around'].includes(op)) {
                return bad(`不认识的 op：${op}（可用 recent / chats / search / around）`);
            }
            const maxLimit = Math.min(Math.max(Math.round(Number(conf.maxLimit) || 500), 1), 2000);
            const asked = Math.max(Math.round(Number(body?.limit) || 100), 1);
            const limit = Math.min(asked, maxLimit);
            /**
             * 只有真被夹过才带这个字段：扩展要能区分「我要的它给了」和「被砍了」。
             * `around` 的窗口按 `before/after` 单独夹（见下面），与无关的 `limit` 无关，
             * 不能沿用这里的 `clampedTo`（否则传个大 `limit` 会误报）。
             */
            const clampedTo = op !== 'around' && asked > maxLimit ? maxLimit : 0;
            const include = Array.isArray(body?.include) && body.include.length
                ? body.include.map((x) => String(x)).filter((x) => ['text', 'sender', 'time', 'attachments'].includes(x))
                : (Array.isArray(conf.defaultInclude) && conf.defaultInclude.length
                    ? conf.defaultInclude.map((x) => String(x))
                    : ['text', 'sender', 'time']);
            const ownerId = String(ownerOf?.() ?? '');
            const from = Math.max(Number(body?.from) || 0, 0);
            const to = Math.max(Number(body?.to) || 0, 0);
            const retentionDays = Math.max(Number(conf.retentionDays) || 0, 0);
            if (retentionDays > 0 && from > 0) {
                const oldest = Date.now() - retentionDays * 24 * 3600 * 1000;
                if (from < oldest) {
                    return {
                        status: 400,
                        body: {
                            ok: false,
                            error: 'bad_request',
                            reason: 'retention_expired',
                            message: `from 早于保留期（${retentionDays} 天，最早只能从 ${new Date(oldest).toISOString()} 起）`,
                        },
                    };
                }
            }
            const want = String(body?.chatId ?? '').trim();
            const current = String(lastChatOf?.() ?? '').trim();
            const crossChat = conf.crossChat === true;
            /** `chats` 是「跨会话」的能力本身：列得出别的会话，就等于放开了跨会话 */
            if (op === 'chats') {
                if (!crossChat) {
                    return {
                        status: 403,
                        body: {
                            ok: false,
                            error: 'forbidden',
                            reason: 'cross_chat_denied',
                            message: '列会话清单属跨会话能力，宿主没开 config.extensions.history.crossChat',
                        },
                    };
                }
                const rows = (src.chats({ limit, cap: maxLimit }) || [])
                    /** 私聊永不出现在清单里：列出来就等于告诉扩展「有这么个人在跟她私聊」 */
                    .filter((r) => !isPrivateKind(String(r.kind ?? '')));
                return {
                    status: 200,
                    body: {
                        ok: true,
                        op,
                        rows: rows.map((r) => ({
                            chatId: r.chatId,
                            kind: r.kind,
                            count: r.count,
                            lastAt: r.lastAt,
                            lastAtText: new Date(r.lastAt).toISOString().slice(0, 16).replace('T', ' '),
                        })),
                        next: '',
                        hasMore: false,
                        ...(clampedTo ? { clampedTo } : {}),
                    },
                };
            }
            const chatId = want || current;
            if (!chatId) {
                return {
                    status: 400,
                    body: {
                        ok: false,
                        error: 'bad_request',
                        reason: 'no_chat',
                        message: '缺 chatId，而且现在没有「最近说话的会话」可以兜底',
                    },
                };
            }
            /**
             * 跨会话判定，与 `chat_look` 同一条红线：
             *   · 当前会话（`want === current`）不问 kind —— 她正在这个会话里说话，
             *     读它自己的上下文不算越界（私聊也照此，`chat_look` 同样只拦跨的）；
             *   · 别的会话要 `crossChat=true`，**而且只能是群 / 频道**；
             *     别人的私聊任何配置下都不开。
             */
            if (want && want !== current) {
                if (!crossChat) {
                    return {
                        status: 403,
                        body: {
                            ok: false,
                            error: 'forbidden',
                            reason: 'cross_chat_denied',
                            message: '只能查当前会话；跨会话要在面板「扩展 → 历史消息出口」里打开',
                        },
                    };
                }
                const kind = String(sessionOf?.(want)?.kind ?? '').trim()
                    || String((src.chats({ onlyChatId: want, limit: 1 }) || [])[0]?.kind ?? '');
                if (!kind) {
                    return {
                        status: 403,
                        body: {
                            ok: false,
                            error: 'forbidden',
                            reason: 'cross_chat_denied',
                            message: '找不到这个会话，先列一遍能看的会话再挑 chatId',
                        },
                    };
                }
                if (isPrivateKind(kind)) {
                    return {
                        status: 403,
                        body: {
                            ok: false,
                            error: 'forbidden',
                            reason: 'cross_chat_denied',
                            message: '只能查群聊。别人的私聊任何情况下都不查',
                        },
                    };
                }
            }
            const cursor = Math.max(Number(String(body?.cursor ?? '').replace(/[^\d]/g, '')) || 0, 0);
            const uid = String(body?.uid ?? '').trim();
            const q = String(body?.q ?? '').trim();
            if (op === 'around') {
                const messageId = String(body?.messageId ?? '').trim();
                if (!messageId)
                    return bad('around 需要 messageId');
                /**
                 * `before: 0` 是合法请求（只要中心那一条），所以不能写
                 * `Number(x) || 20` —— 那会把 0 当成「没传」。NaN 才回默认值。
                 */
                const num = (v, d) => {
                    const n = Number(v);
                    return Number.isFinite(n) ? n : d;
                };
                const wantBefore = Math.min(Math.max(num(body?.before, 20), 0), 200);
                const wantAfter = Math.min(Math.max(num(body?.after, 20), 0), 200);
                /**
                 * 窗口总行数（中心 + 前 + 后）超过 `maxLimit` 时按上限夹：
                 * 保中心、按比例分配前后，余量先补「后」再补「前」（不浪费额度）。
                 */
                let before = wantBefore;
                let after = wantAfter;
                let aroundClampedTo = 0;
                if (wantBefore + wantAfter + 1 > maxLimit) {
                    const avail = maxLimit - 1;
                    const span = wantBefore + wantAfter;
                    let b2 = span === 0 ? 0 : Math.min(wantBefore, Math.floor((avail * wantBefore) / span));
                    let a2 = Math.min(wantAfter, avail - b2);
                    if (b2 + a2 < avail) {
                        a2 += Math.min(wantAfter - a2, avail - b2 - a2);
                        if (b2 + a2 < avail)
                            b2 += Math.min(wantBefore - b2, avail - b2 - a2);
                    }
                    before = b2;
                    after = a2;
                    aroundClampedTo = maxLimit;
                }
                const got = src.historyAround({ chatId, messageId, before, after, from, to });
                if (got.error) {
                    return { status: 500, body: { ok: false, error: 'internal', reason: 'query_failed', message: '账本查询失败（已记日志）' } };
                }
                if (!got.found) {
                    return {
                        status: 404,
                        body: {
                            ok: false,
                            error: 'not_found',
                            reason: 'not_found',
                            message: `这个会话里没有 id / msgId 为「${messageId.slice(0, 60)}」的消息`,
                        },
                    };
                }
                /**
                 * 防御：按上限分配后 `historyAround` 正常不会超；万一超了（账本实现变动），
                 * 以中心为锚裁到 `maxLimit`，保证任何输入 `rows.length <= maxLimit`。
                 */
                let aroundRows = got.rows;
                if (aroundClampedTo && aroundRows.length > maxLimit) {
                    let centerAt = aroundRows.findIndex((r) => [r?.msgId, r?.msg_id, r?.id].some((v) => v != null && String(v) === messageId));
                    if (centerAt < 0)
                        centerAt = Math.min(before, aroundRows.length - 1);
                    const start = Math.max(0, Math.min(centerAt - before, aroundRows.length - maxLimit));
                    aroundRows = aroundRows.slice(start, start + maxLimit);
                }
                return {
                    status: 200,
                    body: {
                        ok: true,
                        op,
                        chatId,
                        rows: aroundRows.map((r) => historyRowOf(r, { include, ownerId })),
                        next: got.next,
                        hasMore: got.hasMore,
                        ...(aroundClampedTo ? { clampedTo: aroundClampedTo } : {}),
                    },
                };
            }
            if (op === 'search' && !q)
                return bad('search 需要 q（关键词）');
            const got = op === 'search'
                ? src.historySearch({
                    chatId, q, limit, beforeSeq: cursor, from, to, uid, searchAttachments: conf.searchAttachments === true,
                })
                : src.historyRecent({ chatId, limit, beforeSeq: cursor, from, to, uid });
            if (got.error) {
                return { status: 500, body: { ok: false, error: 'internal', reason: 'query_failed', message: '账本查询失败（已记日志）' } };
            }
            return {
                status: 200,
                body: {
                    ok: true,
                    op,
                    chatId,
                    rows: got.rows.map((r) => historyRowOf(r, { include, ownerId })),
                    next: got.next,
                    hasMore: got.hasMore,
                    ...(clampedTo ? { clampedTo } : {}),
                },
            };
        },
    };
}
