/**
 * 通道抽象：把「怎么把话说出去」和「说什么」分开。
 *
 * 为什么抽这一层：主动说话、面板测试消息、扩展回话三处都要发消息，
 * 散着写必然重复；能力表和降级链也只该维护一份。
 *
 * **capabilities 必须如实声明**，这是这层最重要的东西：
 * QQ 没有"拍一拍"、没有"合并转发"、没有历史消息接口。
 * 上层如果不知道，就会写出"调一个根本不存在的功能"的代码，
 * 而失败方式还是静默的（`poke: false` 之后什么都不发生）。
 * 所以能力表先摆出来，上层用之前先问。
 *
 * 这一层不做重试、不做限频——那是调用方的事（官方配额是按关系/按群算的，
 * 只有调用方知道自己在花谁的额度）。这里只负责：能发、不能说清楚为什么不能发。
 */
/**
 * QQ 的真实能力表。**每一项都要有出处**（`docs/官方接口限制.md` / `src/endpoints.js`）。
 *
 * `stream` / `retract` 是分场景的，所以给的是值不是布尔：
 *   stream: 'c2c'   —— 流式消息只支持单聊（50 QPS），群聊没有
 *   retract: '2min' —— 群聊撤回限 2 分钟，单聊也有限制
 */
/**
 * 把 `【表情: 名字】` 从正文里删掉（不是编码成真表情）。
 *
 * 这是本文件唯一的外部依赖：`face-table.js` 是纯函数 + 纯数据，
 * 不 import 任何东西，所以不会形成循环。放在这里而不是各调用方，
 * 是因为「发出去的那一步」只有一个（见 `send()` 里的说明）。
 *
 * **为什么是删而不是编码**：`0x14 + id` 这套私有协议只有手机 QQ 认，
 * PC QQ 会画成豆腐块，markdown 通道两端都会吞掉控制字符。既然不知道
 * 对方用什么设备看，发出去就是"要么空气、要么乱码"，索性整个不做。
 */
import { createHash } from 'node:crypto';
import { stripFaceMarks } from './face-table.js';
/**
 * 出站两道清洗，都放在 `send()` 里——它是四条出站路唯一的汇合点
 * （主动消息 / 主回复 / `qq_send` / 扩展 `/v1/send` 全经过）。
 *
 * 分工：
 *   · `guardOutgoing` 判「这条该不该发」：思考前缀、退化复读、协议残渣、草稿标记；
 *   · `cleanOutbound({level:'light'})` 剥「不该出现在正文里的东西」：
 *     注入块、消息头回显、显式思考块。
 * 两道都是纯函数、幂等，重复跑不会越删越多。
 */
import { guardOutgoing } from './outbound-guard.js';
import { cleanOutbound } from './outbound-clean.js';
import { createOutboundDedupe } from './outbound-dup.js';
import { stripAwaitReply } from './roost-decide.js';
/** 框架协议认可的四种会话类型（与 bot/src/host/dispatch.js 的 CHAT_KINDS 一致） */
const SEND_KINDS = new Set(['group', 'c2c', 'guild', 'dm']);
export const QQ_CAPABILITIES = Object.freeze({
    text: true,
    image: true,
    voice: true,
    file: true,
    video: true,
    markdown: true,
    button: true,
    panel: true,
    stream: 'c2c',
    retract: '2min',
    /** 以下都是"官方没有"，写 false 是为了让上层能明确判断，而不是 try 一下看报错 */
    poke: false,
    forward: false,
    space: false,
    history: false,
    /** 群主动需要 group_push 授权，否则发不出去 */
    groupPushNeedsAuthz: true,
});
/**
 * 判一个能力能不能在当前场景用。
 *
 * 为什么不让上层直接读 `capabilities.markdown`：`stream` 是 `'c2c'` 这种
 * 带条件的值，"真值即支持"会在群聊里误判。统一走这个函数。
 *
 * @param {object} caps
 * @param {string} name 能力名
 * @param {'c2c'|'group'} [scene]
 */
export function can(caps, name, scene = 'c2c') {
    const v = caps?.[name];
    if (v === undefined || v === null || v === false)
        return false;
    if (v === true)
        return true;
    // 带场景的值：'c2c' 表示只有单聊能用
    if (typeof v === 'string')
        return v === scene || v === 'all';
    return Boolean(v);
}
/**
 * 降级链：某个能力用不了时，退成什么。
 *
 * 为什么能力表不够（第 3 批 E4）：`capabilities` 只回答"能不能"，
 * 不回答"不能时怎么办"。结果是降级逻辑散在发消息的地方
 * （框架里 `mdToPlain` 就在 `message.js` 里自己判一次），
 * 加平台就得再写一遍。
 *
 * 对照：NoneBot-Alconna 用 adapter + exporter 做段类型映射，
 * Satori 把平台差异收在协议层——上层都不自己判。
 */
export const QQ_FALLBACKS = Object.freeze({
    markdown: 'text',
    button: 'text',
    panel: 'text',
    stream: 'text',
    voice: 'text',
    image: 'text',
    file: 'text',
    video: 'text',
    retract: 'none',
});
/**
 * 把"想用什么"降级成"这个场景真能用什么"。
 *
 * @param {object} caps 能力表
 * @param {string} intent 想用的能力
 * @param {'c2c'|'group'} [scene]
 * @param {object} [fallbacks]
 * @returns {string|null} 能用的能力名；连 text 都不行（理论上不会）返回 null
 */
export function downgrade(caps, intent, scene = 'c2c', fallbacks = QQ_FALLBACKS) {
    if (can(caps, intent, scene))
        return intent;
    let cur = intent;
    const seen = new Set();
    while (fallbacks?.[cur] && !seen.has(cur)) {
        seen.add(cur);
        cur = fallbacks[cur];
        if (cur === 'none')
            return null;
        if (can(caps, cur, scene))
            return cur;
    }
    return null;
}
/**
 * Markdown 被服务端明确拒（4xx 且非 429）时才降级纯文本。
 *
 * 5xx / 网络错误可能已经送达，重发就是重复消息——和框架 `replyMarkdown`
 * 里那条规则保持一致。协议层的 `BAD_PARAMS` / `NO_SCOPE` 是参数或权限问题，
 * 重发纯文本也不会成功，别白花一次调用。
 */
function isMarkdownRejection(e) {
    if (['BAD_PARAMS', 'NO_SCOPE', 'NOT_FOUND', 'NOT_READY'].includes(String(e?.code ?? '')))
        return false;
    const status = Number(e?.http ?? 0);
    if (status >= 400 && status < 500 && status !== 429)
        return true;
    return /(40034008|304061|22006|40034\d{3}|markdown)/i.test(String(e?.message ?? e ?? ''));
}
/**
 * 单条主动消息的正文上限。
 *
 * 取 1500 与框架 `message.js` 的 `MAX_CHUNK` 对齐：那条路径是**分段**发完，
 * 而 `msg.send` 没有分段能力，只能截断。两边同一个阈值，行为可预期。
 */
const MAX_OUTBOUND_TEXT = 1500;
/**
 * 超长正文截断，切点尽量落在句子/段落边界。
 *
 * 为什么不是直接 `slice(0, N)`：模型写长回答时经常在句子中间断开，
 * 「……所以我觉」这种结尾比少说两句更糟。优先在换行、句号处切；
 * 边界太靠前（不到一半）才退回硬切，避免只剩一句话。
 *
 * @param {string} s
 * @returns {{text: string, cut: boolean}}
 */
function clampOutbound(s) {
    const str = String(s ?? '');
    if (str.length <= MAX_OUTBOUND_TEXT)
        return { text: str, cut: false };
    const head = str.slice(0, MAX_OUTBOUND_TEXT);
    const at = Math.max(head.lastIndexOf('\n'), head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'), head.lastIndexOf('；'));
    const end = at > MAX_OUTBOUND_TEXT * 0.5 ? at + 1 : MAX_OUTBOUND_TEXT;
    return { text: `${str.slice(0, end).trimEnd()}…`, cut: true };
}
/** 降级时把 Markdown 记号去掉，别把 `**加粗**` 原样发给用户 */
function plainOf(s) {
    return String(s ?? '')
        .replace(/<qqbot-at-user\b[^>]*\/?>/gi, '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/^\s{0,3}#{1,6}\s+/gm, '')
        .replace(/\*\*|__|`/g, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}
/**
 * 按扩展名判 `fileType`（1 图 / 2 视频 / 3 语音 / 4 文件）。
 *
 * 协议默认是 1（图片），所以**判错会把 zip 当图片发**，官方回 40035001，
 * 而报错点离调用处很远（要翻到协议侧才看得见）。这里一次判准。
 *
 * 语音只认 `silk` / `amr`：协议对 `fileType=3` 会走语音上传链路，
 * 给个 mp3 会在转码那一步失败，不如当普通文件发出去（对方能听）。
 */
function fileTypeOfName(p) {
    const path = String(p ?? '').toLowerCase();
    if (/\.(png|jpe?g|gif|webp|bmp)$/.test(path))
        return 1;
    if (/\.(mp4|mov|avi|mkv|flv)$/.test(path))
        return 2;
    if (/\.(silk|amr)$/.test(path))
        return 3;
    return 4;
}
/**
 * 框架外接协议通道：直连 Roost，不经过任何中间层。
 *
 * 通道实现对外接口固定为 `send` / `delivery` / `ping` / `sendFile`，
 * 上层（`awake` / `speakup` / 面板发测试消息 / 扩展回话）只认这一套。
 * 能力表按官方接口如实声明——换的是入口不是能力。
 *
 * @param {object} o
 * @param {object} o.host  `createRoostHost()` 的实例（要有 rpc）
 * @param {(m:string)=>void} [o.log]
 * @param {()=>boolean} [o.dryRunOf]     试运行开关（宿主注入，热读）
 * @param {()=>boolean} [o.masterOffOf]  总开关是否关着（宿主注入，热读）
 */
export function createRoostHostChannel({ host, log = () => { }, markdownEnabled = true, dryRunOf = () => false, masterOffOf = () => false, 
/** 近似去重阈值（热读，0 = 关）：兼容旧入参，新配置优先走 dedupeConfigOf */
dupSimilarityOf = () => 0, 
/** 出站去重配置热读（`chat.outboundDedup`）；给了就优先于旧阈值回调 */
dedupeConfigOf = null, } = {}) {
    const dedupe = createOutboundDedupe({ similarityOf: dupSimilarityOf, dedupeConfigOf });
    if (!host?.rpc)
        throw new Error('roost 通道需要 createRoostHost 实例');
    /** 旧 ai-chat 面板的 `markdown` 开关；热读，面板关掉下一轮就生效 */
    const wantMarkdown = () => (typeof markdownEnabled === 'function' ? markdownEnabled() : markdownEnabled);
    /** 试运行；宿主那侧是 `() => isOn(cfg.dryRun)`，这里只管调 */
    const isDry = () => dryRunOf() === true;
    /** 总开关；宿主那侧是 `() => isOff(cfg.enabled)` */
    const isMasterOff = () => masterOffOf() === true;
    /**
     * 「没 manage 权限」只提醒一次（见 `deleteImage`）。
     * 放在工厂闭包里而不是模块级：换令牌 / 重建通道后应该重新提醒一次。
     */
    let deleteScopeWarned = false;
    return {
        name: 'roost',
        capabilities: { ...QQ_CAPABILITIES },
        fallbacks: QQ_FALLBACKS,
        /**
         * 发一条。
         *
         * `msgId` / `receivedAt` 是可选的**被动回复**参数：带上它们，框架会把这条
         * 当成对某条消息的回复（不占主动额度）；不带就是主动消息。
         * 是否被动回复显式传，不靠 payload 里的隐式字段，更好排查。
         *
         * `silenceMs` 先设再发：她决定的是「别说话」，不是「发完这条再说」，
         * 所以发送失败也该生效。
         */
        async send({ 
        /**
         * `scene` 仍是 group/c2c 两态（选人设、@ 标签、额度口径用）；
         * `kind` 是框架的四态会话类型，直接决定消息打到哪个官方接口。
         * 频道消息必须传 `kind:'guild'` / `'dm'`，否则会被当成群/单聊发错端点。
         */
        scene = 'c2c', kind = '', target, text, hasGroupAuthz = true, silenceMs = 0, requestId = '', msgId = '', receivedAt = 0, 
        /** 3.7：事件被动回复（好友申请/入群审核等只有 event_id 的事件），
         *  同样不占主动额度；msgId 与 eventId 二选一，都有时优先 msgId */
        eventId = '', 
        /** 4.6：互动召回（官方 is_wakeup）；和 eventId 一样只加字段，不改别的 */
        isWakeup = false, markdown = true, keyboard = null, 
        /**
         * 引用回复（`<<quote:>>`）。官方是独立字段 `message_reference`，
         * 不是 msg_id 那套被动回复；framework 的 methods.js 白名单已放行，
         * buildSendPayload 会原样写进 body。默认 null = 不挂引用，行为不变。
         */
        messageReference = null, 
        /**
         * 官方图文卡片（`msg_type=8`，2026-10-28 官方新增，群聊/单聊都支持）。
         *
         * `{title, description, url, picUrl}` 四个字段都必填，框架的
         * `buildSendPayload()` 会把它包成 `card: {type:'tuwen', content:{…}}`
         * 并把 `msg_type` 置 8。**和 `markdown` 互斥**：一条消息只能有一种
         * 富文本，同时给会被平台按其中一种渲染、另一种静默丢失，所以这里
         * 有 card 就完全不发 markdown（`content` 也置空，照官方示例）。
         */
        card = null, 
        /** 出站动作层传来的媒体/标记元信息（带图/语音/卡片/标记整条豁免去重） */
        hasMedia = false, 
        /** 原始正文（未清洗/未去标记），用于豁免判定（`<<...>>` 标记、URL、代码、引用） */
        rawText = '', 
        /** 系统通知/模板回执/委派回执/同请求重试：放行且重置基准 */
        dedupeExempt = false,
        /**
         * 带图正文被拒 markdown 时，是否允许按纯文本降级（会把 `![](…)` 剥掉）。
         *
         * 默认 `false`：出站动作层要先作废旧线上副本、重传、重试一次，不能
         * 直接降级把图静默吞掉。只有「重传重试仍失败」后出站动作层才会带
         * `true` 再调一次走既有降级路径。
         */
        allowImageStrip = false, } = {}) {
            const raw = String(text ?? '').trim();
            /** `<await-reply …/>` 是内部控制标记：判污染/去重/外发前先剥离，日志也不落原文/ID */
            const guardText = stripAwaitReply(raw);
            /**
             * **出站污染闸**（2026-11-26）。
             *
             * 放在这里而不是 `outActions` 里：主动消息（`sendOut`）和扩展 `/v1/send`
             * **不经过动作层**，只有 `send()` 四条路全盖。判定逻辑与来源见
             * `outbound-guard.js` 头注释（移植自 aurabot，两处有意偏离）。
             *
             * 拦下时的处置是**当空文本**，交给下面既有的「没有内容可发」分支：
             * 返回 `ok:false`，主回复据此不写日记、主动轮据此记失败。不自造新的
             * 返回形状，免得每个调用方都要多学一种失败。
             */
            const guard = guardOutgoing(guardText);
            if (!guard.ok && guard.reason !== 'empty') {
                log(`出站拦下（${guard.reason}）：${guardText.replace(/\s+/g, ' ').slice(0, 40)}`);
            }
            /**
             * 注入块 / 消息头回显 / 显式思考块，四条出站路统一剥一遍。
             *
             * 以前只在 `qq_send` 那条跑（`cleanOutbound` 的 full 档），主回复和扩展
             * 直发都漏。这里用 `light` 档：不做「最终回答：」截断，理由见函数头。
             */
            const body = cleanOutbound(guard.ok ? guard.text : '', { level: 'light' }).trim();
            /**
             * 单条正文上限。
             *
             * 框架对**被动回复**有 1500 字分段（`message.js` 的 `MAX_CHUNK`），但
             * `msg.send` 这条主动通道没有——正文一口气发出去，超平台单条上限就被拒，
             * 用户看到的是「一个字都没回」，日志里只有一条 400。
             *
             * 这里选择**截断而不是分段**：主动消息本来就该短，分三条连发比截断更吵。
             * 切点尽量落在句子/段落边界，别把一句话砍成两半。
             */
            const clamped = clampOutbound(body);
            /**
             * 表情标记一律删掉（`【表情: 呲牙】` → 空串）。
             *
             * 为什么在这里：注释里那句「四条出站路唯一的汇合点」——主动消息、
             * 主回复、`qq_send`、扩展 `/v1/message` 全经过这个 `send()`。
             * 放 `outbound-clean.js` 只有 `qq_send` 那条生效，主回复会漏。
             *
             * 提示词已经不教这个语法了，但模型仍可能从旧会话历史、记忆正文、
             * 或者群友发表情（入站会翻成 `【表情: 名字】`）学到。学到的标记
             * 若原样发出去，用户看到的是那串中文；若让框架编码又变成 PC 上的
             * 豆腐块。所以出站统一清掉，不留任何形态。
             *
             * 顺序必须是「先截断、后清理」：截断按人眼字数算（`【表情: 呲牙】`
             * 算 7 个字），清完只剩 0~2 字。反过来的话字数算不准，日志里写
             * 「截断到 12 字」而用户看到的是 40 字。
             * 代价是截断点可能落在标记中间——`stripFaceMarks` 末尾会清掉残缺尾巴。
             */
            const t = stripFaceMarks(clamped.text);
            if (clamped.cut) {
                /**
                 * 报**清理前**的长度（`clamped.text`）。用 `t.length` 会说谎：
                 * `【表情: 呲牙】` 是 7 个字，清完一个字不剩，
                 * 日志会写「截断到 12 字」而用户看到的是 40 字——按这个数去查
                 * 「为什么截这么短」永远查不到。
                 */
                log(`正文 ${raw.length} 字超过单条上限 ${MAX_OUTBOUND_TEXT}，已截断到 ${clamped.text.length} 字`);
            }
            const hasCard = Boolean(card && typeof card === 'object');
            if (!target)
                return { ok: false, message: '缺 target' };
            /**
             * 近似去重（`chat.outboundDedup`，默认关；旧 `chat.dupSimilarity` 由配置层迁移）。
             *
             * 放这里是因为**四条出站路最后都掉进这个 `send`**（主动消息 / 主回复 /
             * `qq_send` / 扩展 `/v1/message`）——只改其中一条等于没改。
             * 判的是清洗/去标记后的纯文本 `t`；原始 `rawText` 与 `hasCard`/`hasMedia`
             * 传给豁免判定（URL/代码/标记/引用/卡片/媒体不参与也不覆盖基准）。
             * 拦下时返回 `ok:true`：从"该不该发"的角度它已经处理完了；
             * 另带 `skipped:'duplicate'` 让日志和账本能分清"发了"与"按重复跳过"。
             */
            const dup = dedupe.check(String(target), t, {
                hasCard,
                hasMedia: hasMedia === true,
                rawText: rawText ? String(rawText) : guardText,
                requestId,
                dedupeExempt: dedupeExempt === true,
            });
            if (dup.skip) {
                /** 日志目标用短 hash，不落 openid 明文 */
                const tag = createHash('sha256').update(String(target)).digest('hex').slice(0, 8);
                log(`出站去重：与最近发送相似 ${Math.round(dup.score * 100)}%，已跳过（目标=${tag}）`);
                return { ok: true, message: '内容与上一条重复，已跳过', skipped: 'duplicate' };
            }
            /**
             * 只有静默、没有正文是合法的——`<<silence:2h>>` 单独出现就是
             * 「我要安静，没什么要说的」。不该拦，也不该发一条空消息。
             * 卡片同理：它自带标题和描述，正文本来就是空的。
             */
            if (!t && !hasCard && !(Number(silenceMs) > 0)) {
                /**
                 * 拦下和「本来就没话」要分得开：都返回 `ok:false`，但 message 里
                 * 带上闸的原因，日志里一眼能看出是模型吐了脏东西还是这一轮真的空。
                 */
                const why = !guard.ok && guard.reason !== 'empty' ? `出站内容被拦下（${guard.reason}）` : '没有内容可发';
                return { ok: false, message: why };
            }
            if (scene === 'group' && !hasGroupAuthz) {
                return { ok: false, message: '这个群没有 group_push 授权，主动消息发不出去' };
            }
            /**
             * 幂等键。前缀 `rh-`（roost host）和前两个通道分开，日志里一眼能看出谁发的。
             * 允许调用方传进来：重试同一条要复用同一个 id，否则账本记成两条、还会真发两遍。
             */
            const rid = String(requestId || '').trim()
                || `rh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            /**
             * 总开关（2026-11-18 复查补上）。`judge()` 只拦**新进来的消息**，
             * `sendOut()` 只拦**主动**发送；两个都盖不住「模型已经在跑、主人才
             * 关掉开关」这条：那一轮跑完仍会走到这里，把话发出去。总开关说的是
             * 关掉就是关掉，这个时间窗（几秒到几十秒）也得堵。
             *
             * 返回 `ok:false` 而不是像试运行那样 `ok:true`——关掉期间不该留下任何
             * 记账（记忆 / 日记 / 惦记），对应 §5.4 矩阵里 `enabled=❌` 那一行。
             * 位置与试运行相邻：都在 `rid` 之后、`gate.silence` 之前，不打点、
             * 不改任何服务端状态。
             */
            if (isMasterOff()) {
                log(`总开关关着：本来要发到 ${scene}/${target}，已拦下`);
                return { ok: false, code: 'disabled', message: '总开关关着，这条没发' };
            }
            /**
             * 试运行：模型照跑、记忆照写，消息**不真的发**。
             *
             * 拦在这里而不是 `sendOut`：这是四条出站路唯一的汇合点——主动消息走
             * `sendOut`，主回复走 `outActions` 的裸通道，`qq_send` 与扩展
             * `/v1/message` 走 `postReply`。放在 `sendOut` 只能拦住主动的那一条，
             * 被动回复会照发，试运行就成了假话。
             *
             * 返回 `{ok:true, pending:false}` 是**故意的**：上游 `sendOut` 后面
             * 那三块记账（事件 / 惦记 / 日记）判的是 `r.ok && !r.pending`，
             * 这样记忆与日记照写，只有真正落到 QQ 的那一步被跳过。
             *
             * 位置在 `gate.silence` 之前：试运行不该改变任何服务端状态。
             */
            if (isDry()) {
                log(`试运行：本来要发到 ${scene}/${target}${t ? `（${t.length} 字）` : '（卡片/仅静默）'}，已拦下`);
                return {
                    ok: true, scene, target, id: '', pending: false, requestId: rid, dryRun: true,
                    ...(t || hasCard ? {} : { silentOnly: true }),
                };
            }
            if (Number(silenceMs) > 0) {
                await host.rpc('gate.silence', { chatId: String(target), ms: Number(silenceMs) })
                    .catch((e) => log(`设静默失败（不影响这条发送）：${e?.message ?? e}`));
            }
            /**
             * 只有正文为空、**并且没有卡片**时才算「只设静默、不说话」。
             *
             * 漏掉 `!hasCard` 的后果：模型写 `<skip>` + `<<card: …>>`（只发卡片不带
             * 正文）或扩展 `POST /v1/send {card}` 时，这里直接返回 `ok:true`，
             * 一次 `msg.send` 都没打——上游按 `ok` 记账，面板显示「发出去了」，
             * 群里什么都没有。卡片分支在下面（`msgType: 8`）。
             */
            if (!t && !hasCard)
                return { ok: true, scene, target, id: '', pending: false, requestId: rid, silentOnly: true };
            const base = {
                kind: SEND_KINDS.has(kind) ? kind : (scene === 'group' ? 'group' : 'c2c'),
                chatId: String(target),
                /** 卡片消息的正文必须是空的（官方示例里 `msg_type=8` 根本没有 content） */
                content: hasCard ? '' : t,
                requestId: rid,
                ...(msgId ? { msgId: String(msgId) } : {}),
                /** 3.7：msgId 缺席时用 event_id 走被动——两条路框架都认（bot methods 已支持） */
                ...(eventId && !msgId ? { eventId: String(eventId) } : {}),
                ...(receivedAt ? { receivedAt: Number(receivedAt) } : {}),
                ...(isWakeup ? { isWakeup: true } : {}),
                ...(messageReference ? { messageReference } : {}),
            };
            /**
             * Markdown 是 ai-chat 时代的默认出口：`@` 标签、图文同条、按钮都只在
             * `msg_type=2` 里生效。框架的 `buildSendPayload` 看到 `markdown` 会自己
             * 把 `content` 置空并改成 2，所以这里只管传，不去猜 msgType。
             */
            const useMd = !hasCard && markdown !== false && wantMarkdown() !== false;
            const okResult = (r, usedRid) => ({
                ok: true,
                scene,
                target,
                id: String(r?.id ?? ''),
                pending: Boolean(r?.pending),
                requestId: String(r?.requestId || usedRid),
                markdown: useMd,
            });
            try {
                /** 卡片先走：它和 markdown 互斥，`msgType` 显式给 8 是为了让账本记对类型 */
                if (hasCard) {
                    const r = await host.rpc('msg.send', { ...base, msgType: 8, card });
                    return { ...okResult(r, rid), card: true };
                }
                const r = await host.rpc('msg.send', useMd
                    ? { ...base, markdown: { content: t }, ...(keyboard ? { keyboard } : {}) }
                    : base);
                return okResult(r, rid);
            }
            catch (e) {
                /**
                 * 4xx 且非 429 = 服务端明确拒了 markdown（官方 40034008 / 304061）。
                 * 降级成纯文本重发，**不带 keyboard**（框架那条规则也是这样）。
                 * 用派生幂等键：失败的那条可能已经进了投递账本，复用原键会被吞。
                 */
                if (useMd && isMarkdownRejection(e)) {
                    const hasImage = /!\[[^\]]*\]\([^)]*\)/.test(t);
                    const plain = plainOf(t);
                    /**
                     * 正文含图时**不在这里剥图降级**：`plainOf` 会把 `![](…)` 整段删掉，
                     * 用户只看到文字、图静默丢失。返回 `markdownRejected` 让出站动作层
                     * 作废旧线上副本、重传、重试一次；只有 `allowImageStrip`（重试仍失败
                     * 后的最终降级）才允许按纯文本重发。纯文字消息行为完全不变。
                     */
                    if (plain && (!hasImage || allowImageStrip === true)) {
                        try {
                            const r = await host.rpc('msg.send', { ...base, content: plain, requestId: `${rid}:md` });
                            log('markdown 被拒，已降级纯文本重发');
                            return { ...okResult(r, `${rid}:md`), markdown: false };
                        }
                        catch (e2) {
                            log(`降级纯文本也失败：${e2?.message ?? e2}`);
                        }
                    }
                    else if (hasImage) {
                        log('markdown 被拒且正文含图，不直接降级纯文本（会吞图），交回出站动作层重传重试');
                        return {
                            ok: false,
                            markdownRejected: true,
                            hasImage: true,
                            message: e?.message ?? String(e),
                            code: e?.code ?? '',
                            qqCode: e?.qqCode ?? e?.code ?? '',
                            network: false,
                            requestId: rid,
                        };
                    }
                }
                const network = e?.code === 'NETWORK';
                log(`roost 发送失败：${e?.message ?? e}`);
                return { ok: false, message: e?.message ?? String(e), code: e?.code ?? '', network, requestId: rid };
            }
        },
        /**
         * 上传 Markdown 素材图，返回 `qqbot-media://` 引用。
         *
         * `retain` 由调用方决定，**默认 `true`**（和框架 `media.markdownImage` 的
         * 语义一致：可复用、默认保留）：
         *
         *   · `true`：这份留在官方素材池里，同一张图下次发直接复用引用，不重传；
         *   · `false`：一次性素材（`own` 类），官方按有效期回收，适合配额吃紧、
         *     或调用方自己发完就删的场合。
         *
         * 早先这里写死了 `false` 并在出站侧「用完即删」，等于把素材池当临时车道——
         * 同一张图每发一次白占一格配额、白传一遍，100 张很快见底。
         */
        async uploadMarkdownImage({ scene = 'c2c', target, path: p, retain = true } = {}) {
            if (!p)
                return { url: '' };
            return await host.rpc('media.markdownImage', {
                scene: scene === 'group' ? 'group' : 'c2c',
                target: String(target || 'markdown'),
                path: String(p),
                retain: retain === true,
            });
        },
        /**
         * 5.13 单聊「正在输入」（`msg_type=6`）。
         *
         * 只对私聊有意义：群里没有这个语义，官方也不支持。
         * 直连协议侧、**不走 outbound**——它不是消息，不该占主动额度、
         * 也不该进投递账本（进了会让幂等和「待确认」判断错乱）。
         */
        async sendTyping({ scene = 'c2c', target } = {}) {
            if (scene === 'group')
                return { ok: false, message: '群聊没有「正在输入」' };
            if (!target)
                return { ok: false, message: '缺 target' };
            /**
             * 总开关 / 试运行（2026-11-19 自检补）。
             *
             * 调用点在入站路径上，`judge()` 已经把总开关关着时的消息挡住了，正常
             * 走不到这里。但它和 `sendFile` / `sendVoice` 一样**直接打 rpc、不经过
             * `send`**，留个没判据的入口迟早被别处调用；而且「正在输入」闪一下
             * 然后一个字都没有，比什么都不做更让人困惑。
             */
            if (isMasterOff())
                return { ok: false, code: 'disabled', message: '总开关关着' };
            if (isDry())
                return { ok: true, dryRun: true, pending: false };
            try {
                return await host.rpc('msg.typing', { chatId: String(target) });
            }
            catch (e) {
                return { ok: false, message: String(e?.message || e) };
            }
        },
        /**
         * 发一条语音。`path` 是已经是 silk/amr 的本地文件；`dataBase64` 给 TTS
         * 刚合成出来的 WAV/MP3，协议侧会转码成 silk（要可选的 silk-wasm）。
         * 两条都走 `media.send` → `outbound`，额度、账本、被动窗口一样不缺。
         */
        async sendVoice({ scene = 'c2c', target, path: p = '', dataBase64 = '', fileName = '', msgId = '', receivedAt = 0, eventId = '', isWakeup = false } = {}) {
            if (!target || (!p && !dataBase64))
                return { ok: false, message: '缺 target 或音频' };
            /**
             * 总开关 / 试运行（2026-11-18 复查补上）。`<<voice:>>` 与 `<<say>>`
             * 同 `sendFile` 一样直接打 `media.send`，不经过 `send`——不判就出现
             * 「试运行只拦住文字、语音照发」。返回值形状与 `send` 对齐。
             */
            if (isMasterOff()) {
                log(`总开关关着：本来要发语音到 ${scene}/${target}，已拦下`);
                return { ok: false, code: 'disabled', message: '总开关关着，这条语音没发' };
            }
            if (isDry()) {
                log(`试运行：本来要发语音到 ${scene}/${target}，已拦下`);
                return { ok: true, id: '', pending: false, dryRun: true };
            }
            try {
                const r = await host.rpc('media.send', {
                    scene: scene === 'group' ? 'group' : 'c2c',
                    target: String(target),
                    ...(p ? { path: String(p) } : { dataBase64: String(dataBase64) }),
                    fileType: 3,
                    voice: true,
                    ...(fileName ? { fileName: String(fileName) } : {}),
                    ...(msgId ? { msgId: String(msgId) } : {}),
                    ...(eventId && !msgId ? { eventId: String(eventId) } : {}),
                    ...(receivedAt ? { receivedAt: Number(receivedAt) } : {}),
                    ...(isWakeup ? { isWakeup: true } : {}),
                }, { timeout: 120_000 });
                return { ok: true, id: String(r?.id ?? ''), pending: Boolean(r?.pending) };
            }
            catch (e) {
                log(`roost 发语音失败：${e?.message ?? e}`);
                return { ok: false, message: e?.message ?? String(e) };
            }
        },
        /**
         * 官方 Markdown 素材池清单（机器人级，上限 100 张）。
         *
         * 这是**共享**资源：别的插件、上一次进程、其它通道都往同一个池子里放。
         * 所以这里只读不删，删要走 `deleteImage` 且由人显式确认。
         *
         * 只读档（`read`），不会因为令牌没 manage 就失败——面板至少要能
         * 看见「配额被谁占了」，哪怕他暂时删不了。
         */
        async listImages({ cursor = '' } = {}) {
            try {
                const r = await host.rpc('media.image.list', { cursor: String(cursor ?? '') });
                return {
                    ok: true,
                    images: Array.isArray(r?.images) ? r.images : [],
                    nextCursor: String(r?.nextCursor ?? ''),
                    total: Number(r?.total) || 0,
                    quota: Number(r?.quota) || 100,
                    /**
                     * 老的框架不带 remaining，按 total/quota 自己算一遍。
                     *
                     * **先判 `null`，不能只判 `isFinite(Number(...))`**：`Number(null)` 是
                     * `0` 且 `isFinite(0)` 为真，字段缺失时会被读成「剩 0 张」——面板显示
                     * 「已满」并标红，用户以为素材池爆了，其实一格没占。
                     */
                    remaining: r?.remaining != null && Number.isFinite(Number(r.remaining))
                        ? Number(r.remaining)
                        : Math.max(0, (Number(r?.quota) || 100) - (Number(r?.total) || 0)),
                };
            }
            catch (e) {
                const code = String(e?.code ?? '');
                return {
                    ok: false,
                    code,
                    images: [],
                    total: 0,
                    quota: 100,
                    remaining: 0,
                    /**
                     * NOT_FOUND 说明框架版本旧、还没有这套接口。**别报成「连不上」**：
                     * 那是两种完全不同的处理（升级 vs 查网络）。
                     */
                    message: code === 'NOT_FOUND'
                        ? '当前框架版本没有素材池接口（升级框架后可用）'
                        : `查不了素材池：${e?.message ?? e}`,
                };
            }
        },
        /**
         * 删掉刚上传的 Markdown 素材，把官方配额还回去。
         *
         * `outbound-actions.js` 早就写了「用完即删」，但那里的守卫是
         * `typeof ch.deleteImage === 'function'`——本文件从来没导出过这个方法，
         * 于是那段一直是空转：每发一张 `<<image:>>` 就白占一格官方配额
         * （机器人级共 100 张），直到官方按 `expires_at` 自己回收。发图勤的群
         * 一天就能把配额顶满，顶满之后**所有**发图都会失败，报错还是
         * 「上传失败」这种查不到原因的话。
         *
         * 和 `retract` 一样不抛：`media.image.delete` 在框架侧是 `manage` 档，
         * token 没配 manage 会 403 / `NO_SCOPE`。删不掉只是少回收一格，
         * 绝不该影响已经发出去的那条消息。
         *
         * 顺带一提，`uploadMarkdownImage` 传的是 `retain:false`（own 类），
         * 官方会自己过期回收；这个方法是**提前**回收，不是唯一保险。
         */
        async deleteImage(imageId) {
            const id = String(imageId ?? '').trim();
            if (!id)
                return { ok: false, message: '缺 imageId' };
            try {
                await host.rpc('media.image.delete', { imageId: id, confirm: true });
                return { ok: true };
            }
            catch (e) {
                const code = String(e?.code ?? '');
                /**
                 * 权限不足只说一次。每张图都刷一行「没权限」，用户会以为是 bug；
                 * 实际是他从没在框架侧给这个令牌开 manage。
                 */
                if (code === 'NO_SCOPE') {
                    if (!deleteScopeWarned) {
                        deleteScopeWarned = true;
                        log('发完即删素材需要 manage 权限，当前令牌没有——素材会由官方按有效期自行回收');
                    }
                    return { ok: false, code, message: '令牌没有 manage 权限' };
                }
                log(`清理素材失败（不影响发送）：${e?.message ?? e}`);
                return { ok: false, code, message: e?.message ?? String(e) };
            }
        },
        /** `<<retract>>` / `qq_retract`：撤回自己发的一条（消息 id 由出站动作层记着） */
        async retract({ chatId, msgId, kind = 'c2c' } = {}) {
            if (!chatId || !msgId)
                return { ok: false, message: '缺 chatId 或 msgId' };
            try {
                await host.rpc('msg.retract', {
                    chatId: String(chatId), msgId: String(msgId),
                    kind: SEND_KINDS.has(kind) ? kind : (kind === 'group' ? 'group' : 'c2c'),
                });
                return { ok: true };
            }
            catch (e) {
                log(`roost 撤回失败：${e?.message ?? e}`);
                /**
                 * `code` / `qqCode` 都要带出去。
                 *
                 * 以前只回 `message`，`qq_retract` 工具就只能把「HTTP 400」这种话转给
                 * 模型——它读不懂，只能瞎猜着换个说法再试。官方四个码是有明确含义的：
                 * `40064004` 超 2 分钟、`40062003` 没权限（不是自己的消息 / 不是管理员）、
                 * `40064009` 已被其他成员撤回、`40064010` 已被自己撤回，
                 * 工具据此能直接告诉模型「这条撤不回来了，别重试」。
                 */
                return {
                    ok: false,
                    code: String(e?.code ?? ''),
                    qqCode: Number(e?.qqCode) || 0,
                    message: e?.message ?? String(e),
                };
            }
        },
        /**
         * 直接问框架的投递账本，且多分块会聚合（`parts` 是切片数）。
         */
        async delivery(requestId) {
            const rid = String(requestId ?? '').trim();
            if (!rid)
                return { ok: false, gone: true, message: '缺 requestId' };
            try {
                return await host.rpc('delivery.get', { requestId: rid });
            }
            catch (e) {
                return { ok: false, message: `查不了：${e?.message ?? e}`, network: e?.code === 'NETWORK' };
            }
        },
        /**
         * 发一个本地文件 / 图片 / 视频。
         *
         * 直连没有「轮末统一上传」的回调，所以直接调协议 `media.send`。
         * 协议内部会 `uploadLocalFileSharded` → `outbound`，所以额度、账本、
         * 被动窗口、审核识别照样参与——不是绕过调度器直发。
         *
         * `fileType` **必须传对**：协议默认按 1（图片）处理，把 `.zip` 当图片
         * 上传会被官方拒（40035001），而且报错点离调用处很远。
         *
         * @param {object} o
         * @param {string} o.path 框架本机路径（dsh-roost 与 roost 同机时才有意义）
         */
        async sendFile({ scene = 'c2c', target, path, fileName = '', msgId = '', receivedAt = 0, eventId = '', isWakeup = false, requestId = '' } = {}) {
            const p = String(path ?? '').trim();
            if (!target)
                return { ok: false, message: '缺 target' };
            if (!p)
                return { ok: false, message: '缺 path' };
            const rid = String(requestId || '').trim()
                || `rf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            /**
             * 总开关 / 试运行（2026-11-18 复查补上）。
             *
             * `<<file:>>` 与 `<<image>>` 走的是**另一条 rpc**（`media.send`），
             * 不经过上面的 `send`——于是「试运行开着、文件照样真发到 QQ」。
             * 两条判据与 `send` 同形：总开关 → `ok:false` 不记账；试运行 →
             * `ok:true` 让出站动作层照常 `onSent()`，只有落 QQ 那一步被跳过。
             */
            if (isMasterOff()) {
                log(`总开关关着：本来要发文件到 ${scene}/${target}，已拦下`);
                return { ok: false, code: 'disabled', message: '总开关关着，这个文件没发' };
            }
            if (isDry()) {
                log(`试运行：本来要发文件 ${p} 到 ${scene}/${target}，已拦下`);
                return { ok: true, id: '', pending: false, requestId: rid, dryRun: true };
            }
            try {
                const r = await host.rpc('media.send', {
                    scene: scene === 'group' ? 'group' : 'c2c',
                    target: String(target),
                    path: p,
                    fileType: fileTypeOfName(p),
                    ...(fileName ? { fileName: String(fileName) } : {}),
                    ...(msgId ? { msgId: String(msgId) } : {}),
                    ...(eventId && !msgId ? { eventId: String(eventId) } : {}),
                    ...(receivedAt ? { receivedAt: Number(receivedAt) } : {}),
                    ...(isWakeup ? { isWakeup: true } : {}),
                    requestId: rid,
                }, { timeout: 120_000 });
                return {
                    ok: true,
                    id: String(r?.id ?? ''),
                    pending: Boolean(r?.pending),
                    requestId: String(r?.requestId || rid),
                };
            }
            catch (e) {
                log(`roost 发文件失败：${e?.message ?? e}`);
                return { ok: false, message: e?.message ?? String(e), code: e?.code ?? '', requestId: rid };
            }
        },
        /** 健康检查：问一句 `system.ping`。不参与发送决策，只给面板看 */
        async ping() {
            const t0 = Date.now();
            try {
                await host.rpc('system.ping', {}, { timeout: 3000 });
                return { ok: true, status: 200, ms: Date.now() - t0 };
            }
            catch (e) {
                return { ok: false, message: e?.message ?? String(e) };
            }
        },
    };
}
/**
 * 假通道：测试用，把发出去的东西记下来。
 *
 * 为什么需要它：主动说话的逻辑（该不该说、说几次、什么时候说）
 * 全靠"有没有真的发出去"来判断，真发就会往群里扔消息。
 * 这个实现让整条链路在测试里跑通而一个字节都不出机器。
 */
export function createFakeChannel({ failWith = '', pending = false, states = {} } = {}) {
    const sent = [];
    /** 假账本：`delivery()` 从这里查，测「等确认 → 有结果」整条链路 */
    const ledger = new Map(Object.entries(states));
    return {
        name: 'fake',
        capabilities: { ...QQ_CAPABILITIES },
        sent,
        ledger,
        async send(payload) {
            const requestId = String(payload?.requestId || `fake-${sent.length + 1}`);
            if (failWith) {
                sent.push({ ...payload, ok: false, message: failWith });
                return { ok: false, message: failWith, requestId };
            }
            sent.push({ ...payload, ok: true, pending });
            return { ok: true, scene: payload?.scene, target: payload?.target, pending, requestId };
        },
        async delivery(requestId) {
            const id = String(requestId ?? '').trim();
            if (!id)
                return { ok: false, gone: true, message: '缺 requestId' };
            const st = ledger.get(id);
            if (!st)
                return { ok: false, gone: true, message: '没有这条投递记录' };
            return typeof st === 'string' ? { ok: true, state: st, parts: 1 } : { ok: true, ...st };
        },
        async ping() {
            return { ok: true, status: 200 };
        },
    };
}
/**
 * 通道注册表：按名字存实现，按配置挑一个。
 *
 * 现在只有 `roost` 一个实现，看起来是多余的间接层。留它的理由是
 * **以后加平台时上层不用改**：`awake` / `speakup` 只认 `registry.active()`，
 * 新平台注册进来即可，不必回头改调用点。
 *
 * @param {object} o
 * @param {Record<string, object>} o.impls
 * @param {() => string} [o.pick] 当前用哪个（配置项）
 */
export function createChannelRegistry({ impls = {}, pick = () => 'roost', log = () => { } } = {}) {
    function resolve(name) {
        const n = String(name || '') || pick();
        if (impls[n])
            return impls[n];
        /**
         * 只注册了一个实现时，配置里写着别的名字（例如老配置的 `qq`）也回退到它。
         *
         * 这不是为了兼容旧通道，而是为了**不让升级变成哑巴**：移除 ai-chat 之后
         * 老配置仍可能带 `channel.current='qq'`，返回 null 会让主动搭话、面板测试
         * 消息全在 `channel.send` 处抛错，而用户只看到「突然一个字都不回」。
         * 配置层另有 `migrateChannel()` 负责把它改回 `roost`，这里是第二道兜底。
         */
        const keys = Object.keys(impls);
        if (keys.length === 1)
            return impls[keys[0]];
        log(`没有叫「${n}」的通道，可用的有：${keys.join('、') || '（空）'}`);
        return null;
    }
    return {
        get: resolve,
        active: () => resolve(pick()),
        names: () => Object.keys(impls),
        /** 面板用：每个通道的能力表，让人一眼看出"这个平台能干什么" */
        describe: () => Object.fromEntries(Object.entries(impls).map(([k, v]) => [k, v?.capabilities ?? {}])),
    };
}
