/**
 * QQ 动作工具的挂载状态、逐轮收走清单，以及 907 段「发言方式」提示词。
 *
 * 从 `host.js` 的 `apply()` 闭包里抽出来，是为了能单测：2026-11-10 那次
 * 私聊 `unknown tool` 的三处成因（注册竞态、全局状态串味、提示词与调用期
 * 掩码不同步）都出在这段逻辑里，埋在闭包内只能靠重启后碰运气验证。
 *
 * 这里只管状态与文本，不碰配置、不碰 QQ 通道、不注册工具。
 */
import { writeJsonAtomic } from './atomic.js';
import { join } from 'node:path';
import { OUTPUT_TOOLS, shouldHideOutputPrompt, toolWasDenied, readToolSchemas } from './permissions.js';
/** 落盘最多保留多少个会话的挂载结果，避免长期运行无限增长 */
const MAX_SESSIONS = 50;
const WAIT_TIMEOUT = Symbol('qq-tool-wait-timeout');
/**
 * 读 DSH 报的工具名（批28 · 258 起走兼容层：旧内核 `schemas()`，新内核 `getAll(scope)`）。
 *
 * 注意它报的是**注册清单**，读不到 `restrict({deny})` 的调用期掩码——
 * 所以只能当跨版本兜底，判「本轮能不能用」必须另看逐轮 deny 清单。
 * 两个 API 都没有 / 调用抛错 / 返回非数组时返回 null，调用方按旧行为处理。
 *
 * @param {object} agent
 * @returns {Set<string>|null}
 */
export function registeredToolNames(agent) {
    const read = readToolSchemas(agent?.ctx?.tools, { scope: agent });
    if (!read.ok || !Array.isArray(read.schemas))
        return null;
    /** 各版本形状不一：对象、{tool:{name}}、以及直接给字符串 */
    const names = read.schemas
        .map((s) => (typeof s === 'string' ? s : String(s?.name ?? s?.tool?.name ?? '')))
        .filter(Boolean);
    return new Set(names);
}
/**
 * 生成 907 段「发言方式」提示词；返回空串表示这一轮整块不注入。
 *
 * 纯函数：所有输入显式传入，不读配置、不碰 agent 状态，方便单测。
 * 「整块闭嘴」的条件：
 *   · 这个 agent 的工具没挂上；
 *   · 本轮 deny 命中任一输出通道（`qq_send` / `qq_close`）；
 *   · 拿到了注册清单却缺任一输出通道（跨版本兜底）。
 *
 * 只收走 `qq_send_file` 时不闭嘴，但把提到文件工具的两处字句摘掉——
 * 「发文件」是独立开关，关掉它不该连分段发言一起关掉。
 *
 * @param {object} [opts]
 * @param {{ok:boolean}} [opts.mounted] 这个 agent 的挂载结果
 * @param {Set<string>|string[]|null} [opts.denied] 本轮实际被收走的工具名
 * @param {Set<string>|null} [opts.registeredNames] schemas() 报的注册清单
 * @param {boolean} [opts.ttsEnabled] 语音是否开启
 * @param {boolean} [opts.longThinkHint] 是否注入「想久了先用 qq_send 说一句」
 * @param {boolean} [opts.longTaskHint] 是否注入长程任务活动窗口说明
 * @param {string} [opts.longTaskIdleText] 空闲窗口的人话时长（如「5 分钟」），不传就不写死数字
 * @param {boolean} [opts.memoryWrite] 这一轮能不能写记忆（只有主人档为真）
 * @param {string[]} [opts.deferredNames] 171 工具折叠：manifest 里可被 load_tools 加载的
 *   延迟工具名。不传（默认关）时输出与旧版逐字节一致；传了才把 deferred 工具视作
 *   「可加载」继续教，并追加一句先 `load_tools` 再调用的提示。
 * @returns {string}
 */
export function buildOutputPrompt({ mounted, denied, registeredNames = null, ttsEnabled = false, longThinkHint = false, longTaskHint = false, longTaskIdleText = '', memoryWrite = false, deferredNames = [], } = {}) {
    if (!mounted?.ok)
        return '';
    /** 报「挂上了」却没挂 qq_send 时也不能注入，否则又是教模型调不存在的工具 */
    if (Array.isArray(mounted.names) && mounted.names.length && !mounted.names.includes('qq_send'))
        return '';
    if (shouldHideOutputPrompt(denied))
        return '';
    if (registeredNames && OUTPUT_TOOLS.some((n) => !registeredNames.has(n)))
        return '';
    /** 171：折叠开启时 deferred 工具不在 schemas 里，但仍可通过 load_tools 加载后调用 */
    const deferredList = Array.isArray(deferredNames) ? deferredNames.filter((n) => typeof n === 'string' && n) : [];
    const deferredSet = new Set(deferredList);
    const hasTool = (n) => !registeredNames || registeredNames.has(n) || deferredSet.has(n);
    const fileDenied = toolWasDenied(denied, 'qq_send_file');
    const fileRegistered = hasTool('qq_send_file');
    /**
     * `qq_who` 是**可选**的只读工具，所以不进 `OUTPUT_TOOLS`（那个是「缺一个就
     * 整段不注入」的硬清单）。没挂上就少教一句，不影响发言规则。
     */
    const whoDenied = toolWasDenied(denied, 'qq_who');
    const whoRegistered = hasTool('qq_who');
    const lines = [
        '【发言方式】',
        '你手上有这几个工具：`qq_send`（发一段话）、`qq_close`（给这段对话收尾）'
            + (!fileDenied && fileRegistered
                ? '，以及（装了的话）`qq_send_file`（发一个文件）。'
                : '。'),
        '· 想说话就调 `qq_send`，一次发一段，按需要可以分多次。**别把要发的话写进正文**。',
        '· 调过 `qq_send` 之后，你回复的正文**不会**再发出去——正文只当思考用。',
        ...(longThinkHint
            ? [
                /**
                 * 2026-11-26 主人要的「思考久就用 qq_send 中间回话」引导。
                 *
                 * 措辞要点（按提示词专项验证的四问）：
                 *   · 用「如果 / 可以」不命令——不能压正常短回复，简单问题还是一句答完；
                 *   · 明确「这是同一轮」，不要写成「等下一条消息」，免得模型以为要等用户；
                 *   · 放在 910 安全段之前、907 工具段内，指代「上面」不会圈进权限规则；
                 *   · **绝不能出现「正文」二字**：同段 :91 已写「调过 qq_send 正文不会发出去」，
                 *     说「把正文说出来」会诱导模型把答案写进正文 → 用户只收到空话。
                 *   · **不说「我想想哈」之类的拖延话术**（2026-11-26 主人二次定稿）：
                 *     先发的必须是**已经想到的内容**，不是「我在想」这种空话。
                 *     空话既占一次被动回话额度，又让人觉得机器人只会敷衍。
                 *   · 不写「轮次中间收到新消息就应一句」：高频群这是常态，会逼出刷屏；
                 *     只说「确实要回应时」并且仍然走 qq_send 分段，交给模型判断。
                 *   · 只是软引导：真边界是 qq_send 的权限与轮次护栏，不靠这段话兜底。
                 */
                '· 如果这件事要想比较久，可以先把已经想到的部分用 `qq_send` 发出。这还是同一轮，无需等回复，想好再用 `qq_send` 把剩下的说出来。',
                '· 中途确有新消息需回应，也可用 `qq_send` 把能答的部分先答了，再继续思考。',
            ]
            : []),
        ...(longTaskHint
            ? [
                /**
                 * 时长必须跟着配置走：`idleSec` 可被面板改成 60～3600 秒，
                 * 写死「5 分钟」会让模型按错节奏汇报——设成 120 秒时会直接被截断。
                 */
                `· 如果是长程任务，可以分多次 \`qq_send\` 持续汇报，不必一次想完；${longTaskIdleText ? `每 ${longTaskIdleText}` : '每个活动窗口内'}至少成功发送一次真实进度，系统会在到时前提醒你。`,
                '· 收到「长程任务提醒」时，先用 `qq_send` 把已经想到的真实内容发出去，再接着做，仍然是同一轮。',
            ]
            : []),
        /**
         * **必须写「只在私聊」**：`closing.js` 的 `acceptClose` 是
         * `kind !== 'c2c'` 直接拒。旧文案没写场景，群里聊到自然结束模型就会
         * 调一次、拿一个「只做私聊」回来——白烧一轮，而且它下一轮还会再试。
         * 工具 description 里有这句，但 907 权重更高，两边必须一致。
         */
        '· **只在私聊里**、聊到自然结束对方要走的时候，可以用 `qq_close` 记一句「收在哪 / 下次怎么接」，然后不说话。群里没有「聊完」这回事，别用。',
        '· 一个工具都不调时，正文会照常发出去（旧方式）。**不要又调工具又写正文**——那样只发工具那条，正文会被丢掉。',
        /**
         * 语音写法已经由 900 段（roostVoiceHintText）每轮教会模型，这里只讲工具模式下
         * 「写进 qq_send 的 text」这一个差异，不重复整套标记说明——重复两遍会让模型
         * 犹豫哪份才算数。
         *
         * 旧的 `<<say:>>` 在工具模式下两头都走不通：qq_send 拦 say，正文又不会被发。
         * `<voice>` 成对标签不在 SEND_BLOCKED、stripUnknown 也放过，写进 qq_send
         * 的 text 就能随工具一起进出站层被 TTS 合成。
         */
        ...(ttsEnabled
            ? ['· 想发**语音条**时，按前面语音说明的 `<voice>…</voice>` 写法，'
                    + '把要念的话写进 `qq_send` 的 text 里（和要说的话同一段也行）；'
                    + '语音就是这段文字本身，别在正文里再重复一遍。']
            : []),
    ];
    if (!fileDenied && fileRegistered) {
        lines.push('· 要发文件（文档、表格、压缩包、图片都算）就调 `qq_send_file`，参数是**绝对路径**，一轮最多一个。'
            + '路径要来自你确实看到过的文件，别凭印象拼；它发不出去会直接告诉你。');
    }
    /**
     * 认人：昵称会重名、也能随便改，身份以 QQ 号 / openid 为准。
     * 头像给的是**本地路径**——模型拿 URL 既读不了也发不出去。
     */
    if (!whoDenied && whoRegistered) {
        lines.push('· 查身份或头像用只读 `qq_who`，不填 openid 默认查当前发言人。返回昵称、群昵称、QQ 号、openid 和头像本地路径，可用 `<<image: 路径>>` 发图。');
    }
    /**
     * 搜历史：只在工具真的挂上时教。
     *
     * 描述里必须把**权限差异**说清楚：普通群成员的视野是「自己的消息」，
     * 不是「当前会话」。不写这句，模型会在群里承诺「我翻翻你们以前的聊天」，
     * 然后被工具的收窄打了个空，看起来像失忆。
     */
    const searchDenied = toolWasDenied(denied, 'qq_search');
    const searchRegistered = hasTool('qq_search');
    /**
     * 权限句必须和 `qq-tools.js` 的 execute 一致，**别再写「只在当前会话范围内」**。
     *
     * 2026-11-16 主人定的是「其他人也要可以跨会话」——非特权用户跨会话
     * 只暴露「这个群存在」，不暴露别人的消息，边界是「谁的消息」而不是
     * 「哪个会话」。旧文案把边界说反了，模型在群里会主动示弱
     * （「我只能查本群」），而它其实能查到自己别处的发言。
     */
    if (!searchDenied && searchRegistered) {
        lines.push('· 查聊天账本用只读 `qq_search`。**普通成员跨会话也只能搜到自己的消息**，只有主人和管理员能按别人查，不得承诺越权检索。');
    }
    /**
     * 撤回：只在工具真挂上时教，且**只教撤自己的**。
     *
     * 措辞上的三条硬约束：
     *   · 不写「可以撤别人的」——官机只有群管理员能撤普通成员，而模型没有
     *     稳定的成员消息号来源，教了也做不到，只会让它答应做不到的事；
     *   · 必须写「2 分钟」——这是官方硬限（`40064004`）。不写的话，模型会
     *     在十分钟后还想撤，然后拿到一次失败、再试、再失败；
     *   · 必须写「撤了不代表没说过」——不然它会把撤回当成「可以随便说」的
     *     许可，而群里的人其实已经看见了。
     */
    const retractDenied = toolWasDenied(denied, 'qq_retract');
    const retractRegistered = hasTool('qq_retract');
    if (!retractDenied && retractRegistered) {
        lines.push('· 发错、发重或不宜保留时，`qq_retract` 只能撤回**你自己刚发的**消息（默认最近一条，可选倒数第 2～5 条），撤不了别人的。'
            + '超过 2 分钟别重试，直接补充更正。看过的人已经看过，撤回不等于没说过。');
    }
    /**
     * 翻记忆 / 记一笔。
     *
     * 为什么必须在这儿说：903 段只注入 facts **数据**，不注入「你能自己翻」。
     * 模型看得到记忆内容，却不知道有一把能主动检索的钥匙——被问「上周那个方案」
     * 时只要没进 TopK，就只会答「不记得」。工具 description 里写了，但它是
     * 「调用前才读」的，不会主动提醒；这一句是每轮都在的。
     *
     * `memory_note` 只给主人（`tools.js` 的 `canWrite` 硬判），所以由调用方
     * 用 `memoryWrite` 传入，别在这里猜档位。
     */
    const memSearchDenied = toolWasDenied(denied, 'memory_search');
    const memSearchRegistered = hasTool('memory_search');
    if (!memSearchDenied && memSearchRegistered) {
        lines.push(
        /**
         * 措辞要和 `qq_search` 分开：上一句已经用了「想不起来以前说过什么」，
         * 这里再用同一句开头，模型会以为是同一件事的两种说法，不知道该调哪个。
         * 两者的差别是**搜什么**：`qq_search` 搜聊天账本原文，这里搜她自己记下的事。
         */
        '· 回忆往事先用 `memory_search` 查记录，不要直接说「我不记得」。');
    }
    const memNoteDenied = toolWasDenied(denied, 'memory_note');
    const memNoteRegistered = hasTool('memory_note');
    if (memoryWrite && !memNoteDenied && memNoteRegistered) {
        lines.push('· 长期偏好、约定或重要日期用 `memory_note` 记录，闲聊不记。');
    }
    /**
     * 写提案：自驱引擎的出口，挂在 QQ 会话里，但之前从没在任何提示词里出现过。
     *
     * 主人的真实问法（「你能不能加个功能」）会让模型直接答「我做不到」——
     * 而它其实有一条正规通道。只教「写提案」，**不承诺会被采纳**，
     * 也明确「框架代码你改不到」，免得它答应一个自己做不到的改动。
     */
    const proposeDenied = toolWasDenied(denied, 'autotelic_propose');
    const proposeRegistered = hasTool('autotelic_propose');
    if (!proposeDenied && proposeRegistered) {
        lines.push('· 框架代码你改不到，申请新能力、工具或改动只能用 `autotelic_propose` 说明需求和理由，由主人定夺。');
    }
    /** 171：只有开启工具折叠（deferredNames 非空）才追加；默认关不改变旧输出 */
    if (deferredList.length) {
        lines.push('· 上面提到的部分工具默认收起在工具组里：需要时先调 `load_tools` 按组加载，下一步再按定义调用。');
    }
    return lines.join('\n');
}
/**
 * 按会话管理 QQ 工具状态。
 *
 * @param {object} opts
 * @param {() => string} opts.dirOf 数据目录（传函数，运行时现取）
 * @param {(msg:string) => void} [opts.log] 警告日志
 * @param {number} [opts.waitMs] 等挂载的超时毫秒数
 */
export function createQqToolState({ dirOf, log = () => { }, waitMs = 2000 } = {}) {
    /** agent -> 挂载结果；工具是按 agent 注册的，不能用全局单例 */
    const byAgent = new WeakMap();
    /** agent -> 挂载 Promise */
    const ready = new WeakMap();
    /** agent -> 本轮被收走的工具名 */
    const denied = new WeakMap();
    /** chatId -> 最近一次挂载结果 */
    const sessions = new Map();
    /**
     * 最新在前。Map 由 note() 按「最近使用」维护，直接倒序即可：
     * 同一毫秒写入的多个会话时间戳相同，靠时间戳排序会退化成插入顺序，
     * 限量时就会把刚写入的当前会话当成最旧的删掉。
     */
    function ordered() {
        return [...sessions.values()].reverse();
    }
    /**
     * 面板 /status 用的汇总。以前是「最后一次挂载」，多会话时会串味：
     * 一个会话挂成功就把全局置 ok，另一个失败也看不出来。
     */
    function summary() {
        const all = ordered();
        const failed = all.filter((s) => !s.ok);
        const last = all[0];
        return {
            /** 全部已记录会话都挂成功才算 ok；失败的另有明细 */
            ok: all.length > 0 && failed.length === 0,
            failedCount: failed.length,
            sessionCount: all.length,
            names: last?.names || [],
            reason: failed.map((s) => `${s.chatId}：${s.reason}`).join('；'),
            sessions: all,
        };
    }
    /** 落盘：顶层保留最后一次挂载（兼容既有排查脚本），另附全部会话明细 */
    function note(chat, r) {
        const entry = {
            at: Date.now(),
            chatId: String(chat?.chatId || ''),
            ok: !!r?.ok,
            names: Array.isArray(r?.names) ? r.names : [],
            mode: String(r?.mode || ''),
            reason: String(r?.reason || ''),
        };
        /** 先删再插：同一个会话重挂载也算「最近使用」，移到 Map 末尾 */
        sessions.delete(entry.chatId);
        sessions.set(entry.chatId, entry);
        /** 超限时删 Map 头部（最久未更新的），当前会话一定保留 */
        while (sessions.size > MAX_SESSIONS) {
            const oldest = sessions.keys().next().value;
            if (oldest === undefined)
                break;
            sessions.delete(oldest);
        }
        try {
            writeJsonAtomic(join(dirOf(), 'tool-state.json'), {
                at: entry.at,
                chatId: entry.chatId,
                ok: entry.ok,
                names: entry.names,
                mode: entry.mode,
                reason: entry.reason,
                sessions: ordered(),
            }, { indent: 2, mkdir: false });
        }
        catch (e) {
            /** 落盘只是可观测性；失败不影响主流程，但不能一声不吭 */
            log(`工具挂载状态写盘失败：${e?.message || e}`);
        }
        return entry;
    }
    function setMounted(agent, chat, r) {
        const state = {
            ok: !!r?.ok,
            names: Array.isArray(r?.names) ? r.names : [],
            reason: String(r?.reason || ''),
        };
        byAgent.set(agent, state);
        note(chat, r);
        return state;
    }
    function setReady(agent, promise) { ready.set(agent, promise); }
    function mountedOf(agent) { return byAgent.get(agent); }
    function setDenied(agent, names) { denied.set(agent, new Set(names)); }
    function deniedOf(agent) { return denied.get(agent); }
    /**
     * 包一层「轮末还原」：先撤销 `restrict` 掩码，成功后才清本轮状态。
     * 顺序反过来的话，`off()` 抛异常时状态已清、掩码还在，
     * 提示词会重新教模型去调一个仍不可用的工具。
     */
    function wrapRestore(agent, off) {
        return () => {
            try {
                off();
            }
            catch (e) {
                log(`还原工具权限失败：${e?.message || e}；本轮状态先留着`);
                throw e;
            }
            denied.delete(agent);
        };
    }
    /** 轮次开始前等挂载完成；超时不阻塞回话，但记一笔，别静默降级 */
    async function waitFor(agent) {
        const p = ready.get(agent);
        if (!p)
            return;
        let timer;
        try {
            const winner = await Promise.race([
                /** 挂载失败不该把整轮回话带崩；失败原因已由 setMounted 落盘 */
                Promise.resolve(p).catch(() => { }),
                new Promise((r) => { timer = setTimeout(() => r(WAIT_TIMEOUT), waitMs); }),
            ]);
            if (winner === WAIT_TIMEOUT) {
                log(`等 QQ 工具挂载超过 ${waitMs} 毫秒：这一轮先不注入发言方式，工具挂完后下一轮自动恢复`);
            }
        }
        finally {
            /** ready 先完成时把定时器收掉，别让每一轮都留一个挂起 */
            clearTimeout(timer);
        }
    }
    return {
        summary, setMounted, setReady, mountedOf,
        setDenied, deniedOf, wrapRestore, waitFor,
    };
}
