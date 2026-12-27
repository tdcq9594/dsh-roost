/**
 * 消息合并：连着发的几句话攒成一段再回。
 *
 * 为什么必须有：真人不会在你打字打到一半时插话。不合并的话
 * 「在吗」→「问你个事」→「那个报错怎么办」会被回三次，
 * 或者更糟——第一条还在想，后两条被排队锁当成「同一轮」丢掉。
 *
 * 规则抄 ai-chat 的 `merge.js`（用户已经习惯那个手感）：
 *   · `waitSec`  停多久算说完，每来一条重新计时
 *   · `maxSec`   最多等多久，从第一条算，对方一直发也不会无限等
 *   · **私聊 / 被 @ / 命令不等待**——那是在明确叫你，再等 1.5 秒就是迟钝
 *
 * 与 ai-chat 的差别：那边是「等待者」模型（`add()` 返回 Promise，只有第一个
 * 拿到 batch），这边是纯事件驱动，用回调 `onFlush` 把整批交出去。
 * 语义一样，但少一层 Promise 挂起，卸载时也不会有永远等着的 handler。
 */
import { decodeFaceTags } from './face-table.js';
import { isConversationLeadIn, looksComplete } from './completeness.js';
/**
 * 028：去抖判定点（单函数）。函数体 = aurabot V2 `isConversationLeadIn` 的正则
 * （`packages/modules/chat/turn/completeness.ts` 末尾）+ 我方现有规则。
 * 030 交付小模型去抖模块后，由 031 只替换这个函数体，调用方不用动。
 */
const V2_LEAD_IN = /^(?:[哦噢喔哎诶啊嗯][，,、 ]*)?(?:对了|我(?:突然|刚刚|刚才)?想起来了|我想说(?:的是)?|是这样的|就是|比如(?:说)?|还有(?:一件事|个事)|话说)[，,。.…：:\s]*$/u;
export function judgeIncomplete(text) {
    const s = String(text ?? '').trim();
    if (!s)
        return false;
    if (/^\s*[/\\]/.test(s))
        return false;
    if (/[。！？!?~～…]$/.test(s))
        return false;
    return V2_LEAD_IN.test(s) || isConversationLeadIn(s);
}
/** B3a（159 §7.2）：忙时补充合并窗口 —— 最后一条后 1.5s 合并 */
export const SUPPLEMENT_WAIT_MS = 1500;
/** 同一补充链从第一条算最长 10s，超过不再无限延长本轮 */
export const SUPPLEMENT_MAX_MS = 10000;
/** 撤回 / 纠正后的重打窗口 2s（同用户继续发的修正合并进同一批） */
export const RETYPE_MS = 2000;
/** 批次 mode 优先级：整批取最高（must > engaged > interject > 空串），忽略缺失/未知值 */
const MODE_RANK = { must: 3, engaged: 2, interject: 1 };
function batchModeOf(items) {
    let best = '';
    let rank = 0;
    for (const it of items) {
        const m = String(it?.mode ?? '').trim();
        const r = MODE_RANK[m] || 0;
        if (r > rank) {
            rank = r;
            best = m;
        }
    }
    return best;
}
/** 一批消息里，附件要跨条合并——用户先发图、再补一句话，图不能凭空消失 */
export function batchOf(items) {
    const last = items[items.length - 1];
    return {
        items,
        /** 回复挂到最后一条：它的 msgId 最新，被动窗口最稳 */
        msg: last,
        text: items.length === 1 ? textOf(items[0]) : items.map(lineOf).join('\n'),
        /**
         * 给模型看的带序号版本（只用于 `payload.rendered`，**不进日记/检索**）。
         *
         * 2026-11-27 的引用错位就是这么来的：一批里有好几句，她回的是前面那句，
         * 自动引用却固定挂末条。让模型按 `#N` 明确选一条才是对的——序号和正文
         * 必须同时出现在模型眼前，否则它只能猜。
         *
         * 单条时不编号：本来就只有一句，加个 #1 只会让措辞变啰嗦。
         */
        numberedText: items.length === 1
            ? textOf(items[0])
            : items.map((it, i) => `#${i + 1} ${lineOf(it)}`).join('\n'),
        /**
         * `#N` → 本条自己的 `msg_idx`（`REFIDX_xxx`）。模型只写 `#N`，映射由程序做：
         * 让它自己抄 135 字符的索引必错，而且 2026-11-26 就栽过一次截断。
         * 没有 msgIdx 的事件（频道 / 主动轮）留空串，出站层判空不引用。
         */
        refs: items.map((it, i) => ({ n: i + 1, refIdx: String(it?.scene?.msgIdx ?? '') })),
        /**
         * 插话专用文本：无论几条都带发言人名。
         *
         * `text` 单条时不带名字（日记/检索用，避免 openid 进 FTS 变噪音），
         * 但群聊 steer 插进正在跑的轮时，模型必须知道「谁刚说的」——
         * 否则多人群里插一句「好的」，模型不知道是谁在应。私聊的 `lineOf()`
         * 也会带名字，但 onSteer 会按 kind 决定用不用它。
         */
        steerText: items.map(lineOf).join('\n'),
        /**
         * G1-24：入站判定的只读 `mode`（`must` / `engaged` / `interject` / `none`）。
         * 049：整批取最高优先级（先 @ 的 must 不能被后补的普通消息冲掉），
         * 缺失/未知值忽略，全无有效模式时为空串（不伪造 `must`）。
         * 只随批次传给 `onSteer` / `deliverBatch`，不写日记 / 不进 payload / 不持久化。
         */
        mode: batchModeOf(items),
        /** 049：本批各条在判定器里的 pending 标识，回复/跳过按批结算，避免误清下一批 */
        pendingIds: items.map((it) => String(it?.pendingId ?? '').trim()).filter(Boolean),
        count: items.length,
        /** 多条就算「批次」。上层据此不再在外面套统一的发送者标签 */
        multi: items.length > 1,
        attachments: items.flatMap((it) => it.attachments ?? []),
        elements: items.flatMap((it) => it.elements ?? []),
        senders: [...new Set(items.map((it) => it?.sender?.name).filter(Boolean))],
    };
}
/**
 * 这条消息「说了什么」。
 *
 * **纯语音 / 纯图片消息的 `content` 是空串**，内容全在 attachments 里
 * （语音看 `asrText`，官方白给的转写）。不看这里的话，用户发一段语音
 * 模型收到的是空字符串。
 *
 * 表情在这一层就转成 `【表情: 名字】`，**不能留到渲染层**：
 * journal、记忆、摘要、决策全都从这份 text 派生，晚一步转，历史里就
 * 永久存着 `<faceType=6,faceId="0" ext="…">` 原文，模型只能照着抄。
 * dsh-qqbot 在 `middleware-setup.ts` 里也标了同一件事
 * （"若解析放后面, 历史里存的就是原文"）。
 */
export function textOf(evt) {
    const said = decodeFaceTags(String(evt?.content ?? '')).trim();
    if (said)
        return said;
    return (evt?.attachments ?? [])
        .map((a) => String(a?.asrText ?? '').trim())
        .filter(Boolean)
        .join(' ');
}
/** 多人批次里每条都带发言人 + openid：模型要 @ 人时得有个 handle */
function lineOf(evt) {
    const text = textOf(evt);
    const name = String(evt?.sender?.name ?? '').trim();
    if (!name)
        return text;
    const id = String(evt?.sender?.openid ?? '').trim();
    const uin = String(evt?.sender?.uin ?? '').replace(/\D/g, '');
    /**
     * 有 QQ 号时号码排在 openid 前面：openid 换机器人就全变，号码不会。
     * 只给 openid 的话，换一次机器人它就把老朋友当陌生人了。
     */
    if (uin)
        return id ? `${name}(QQ ${uin} / ${id})：${text}` : `${name}(QQ ${uin})：${text}`;
    return id ? `${name}(${id})：${text}` : `${name}：${text}`;
}
/**
 * ## 她还在回上一条时（照 aurabot 的 hub.js）
 *
 * 老做法是「排队满了就逐条回『上一条还在想』」——突发 @ 时会刷一屏。
 * aurabot 没有这句话：它把这一轮期间来的消息**继续攒在 pending 里**，
 * 等这一轮结束（`release()`）再合成一批交出去；私聊则直接 `steer` 插话。
 * 这里照搬这套：
 *   · busy 为真 → 不另开一轮。能 steer（私聊）就插话，否则打 `waiting`
 *     标记继续攒，**不回任何提示**。
 *   · `release(chatId)` 在 handleTurn 的 finally 里调，把攒着的交出去。
 *   · busy 在 **flush 那一刻同步置上**（不是等 task 真的跑起来）——
 *     deliverBatch 是异步的，两条被 @ 的消息可能都还没到排队那一步，
 *     靠队列自身的 busy 判断会漏。aurabot 也是 flush 时就置。
 *   · 一轮卡死 release 永远不来时有看门狗强放，攒批不会饿死。
 *
 * `trackBusy` 默认关：老的调用方（和单测）多条 add 仍照旧合批、不受影响；
 * 只有 host 打开它，才启用「busy 攒批 + release」这套。
 *
 * @param {object} o
 * @param {number|(()=>number)} [o.waitSec]
 * @param {number|(()=>number)} [o.maxSec]
 * @param {number|(()=>number)} [o.groupWaitSec]  群聊停顿窗口（缺省同 waitSec）
 * @param {number|(()=>number)} [o.groupMaxSec]   群聊最长窗口（缺省同 maxSec）
 * @param {number|(()=>number)} [o.supplementWaitMs] 忙时补充：最后一条后等多久（ms，默认 1500）
 * @param {number|(()=>number)} [o.supplementMaxMs]  忙时补充：从第一条算最长多久（ms，默认 10000）
 * @param {number|(()=>number)} [o.retypeMs]         撤回/纠正重打窗口（ms，默认 2000）
 * @param {boolean|(()=>boolean)} [o.supplementMode] 忙时是否启用补充合并窗口（默认 false = 旧行为）
 * @param {boolean} [o.trackBusy]                 是否启用 busy 攒批（host 打开）
 * @param {boolean|(()=>boolean)} [o.steerInGroup] 群聊忙时是否也 steer（默认 false，host 打开）
 * @param {number|(()=>number)} [o.steerMaxPerTurn] 一轮最多插话几次，防吊死（默认 8）
 * @param {number|(()=>number)} [o.steerMaxMs]    一轮多久不再插话，防吊死（默认 60s）
 * @param {number|(()=>number)} [o.busyMaxMs]     一轮多久没 release 就强放
 * @param {(chatId:string)=>boolean} [o.busyOf]   额外的 busy 来源（可选）
 * @param {(chatId:string, batch:object)=>Promise<boolean>|boolean} [o.onSteer]
 *   私聊插话：返回 true 表示这条已被当前轮接走；false/没有就攒着等 release
 * @param {(chatId:string, batch:object)=>void} o.onFlush
 * @param {(text:string)=>Promise<{incomplete?:boolean, source?:string}>|{incomplete?:boolean, source?:string}} [o.judgeFragment]
 *   031：去抖小模型判定注入（可选）。只在 force 分支的普通文本上调用；
 *   `incomplete === true` 且 `source` 不是 `unavailable` / `rule` 时延长等待，
 *   其余（完整 / 回退 / 抛错 / 超时）一律按完整立即 flush。不传时行为与旧版一致。
 * @param {()=>number} [o.now]
 * @param {(msg:string)=>void} [o.log]
 */
export function createMerger({ waitSec = 1.5, maxSec = 10, groupWaitSec = null, groupMaxSec = null,
/** 028：自适应等待开关（decide.merge.adaptive）；true 且无场景 waitMs 时回落 waitSec；false 退回固定窗口（旧值 5/15 秒） */
adaptive = true,
/** 去抖：明显没说完的话头/碎片，force 也多等一小会儿（默认关，老调用方行为不变） */
checkCompleteness = false, incompleteWaitSec = 0.8, supplementWaitMs = SUPPLEMENT_WAIT_MS, supplementMaxMs = SUPPLEMENT_MAX_MS, retypeMs = RETYPE_MS, supplementMode = false, trackBusy = false, steerInGroup = false, steerMaxPerTurn = 8, steerMaxMs = 60_000, busyMaxMs = 210_000, busyOf = () => false, onSteer = null, onFlush = () => { }, judgeFragment = null, now = () => Date.now(), log = () => { }, } = {}) {
    /** chatId → { items, waitTimer, maxTimer, firstAt, notBefore, waiting } */
    const pending = new Map();
    /** chatId → { at, timer, steers }：flush 置上、release 清掉的一轮锁 */
    const busy = new Map();
    /** chatId → 重打窗口截止时间（撤回/纠正后 2s 内继续发的消息合并等待取 RETYPE_MS） */
    const retypeHold = new Map();
    const busyMax = () => {
        const n = Number(typeof busyMaxMs === 'function' ? busyMaxMs() : busyMaxMs);
        return Number.isFinite(n) && n > 0 ? n : 210_000;
    };
    /** 配置项允许传函数：面板改完下一轮生效，不用重启 DSH */
    const cfgVal = (v, dflt) => {
        const n = Number(typeof v === 'function' ? v() : v);
        return Number.isFinite(n) && n > 0 ? n : dflt;
    };
    /** 毫秒配置：允许 0（测试用短窗口 / 关闭），只拒绝非数字 */
    const msVal = (v, dflt) => {
        const n = Number(typeof v === 'function' ? v() : v);
        return Number.isFinite(n) && n >= 0 ? n : dflt;
    };
    const steerCap = () => cfgVal(steerMaxPerTurn, 8);
    const steerWindow = () => cfgVal(steerMaxMs, 60_000);
    const allowGroupSteer = () => typeof steerInGroup === 'function' ? steerInGroup() === true : steerInGroup === true;
    const supplementOn = () => typeof supplementMode === 'function' ? supplementMode() === true : supplementMode === true;
    const retypeActive = (chatId) => {
        const until = Number(retypeHold.get(chatId) || 0);
        if (!until)
            return false;
        if (until <= now()) {
            retypeHold.delete(chatId);
            return false;
        }
        return true;
    };
    const isBusy = (chatId) => busy.has(chatId) || (trackBusy && busyOf(chatId));
    /**
     * 插话次数 / 时长护栏。
     *
     * 为什么必须有：DSH 的 `steer()` 把消息塞进正在跑的轮，但不改 turn/end 的
     * 到达时间。高频群如果每条都 steer，一轮可能被不断插话吊到看门狗 210s
     * 才强放，期间所有人都在等——比逐条回「还在想」更糟。
     * 触顶就退回攒批，release 后合成下一批，既不吊死也不丢。
     */
    const canSteer = (chatId, entry) => {
        if (!entry)
            return false;
        if (entry.steers >= steerCap()) {
            log(`${chatId.slice(0, 8)}：这一轮已插话 ${entry.steers} 次，达上限，改攒批`);
            return false;
        }
        if (now() - entry.at > steerWindow()) {
            log(`${chatId.slice(0, 8)}：这一轮已跑 ${Math.round((now() - entry.at) / 1000)}s，插话超时，改攒批`);
            return false;
        }
        return true;
    };
    function markBusy(chatId) {
        if (!trackBusy)
            return;
        const entry = { at: now(), timer: null, steers: 0 };
        busy.set(chatId, entry);
        /**
         * 看门狗：batch 没走到 handleTurn（quiet.skip / 没 chatId），或这一轮
         * 真卡死导致 release 不来时，兜底强放——否则攒批永远出不去。
         */
        const t = setTimeout(() => {
            if (busy.get(chatId) !== entry)
                return;
            log(`${chatId.slice(0, 8)}：一轮 ${Math.round(busyMax() / 1000)}s 没结束，强放攒批`);
            clearBusy(chatId);
            const b = pending.get(chatId);
            if (b?.waiting) {
                b.waiting = false;
                flush(chatId, true);
            }
        }, busyMax());
        t.unref?.();
        entry.timer = t;
    }
    function clearBusy(chatId) {
        const entry = busy.get(chatId);
        if (entry?.timer)
            clearTimeout(entry.timer);
        busy.delete(chatId);
    }
    /**
     * 两个窗口都允许传函数：host 传的是「现读 cfg 的箭头函数」。
     *
     * 为什么不是构造时读一次：面板把 `roostHost.merge.*` 露出来之后，用户改了
     * 「停顿多久算说完」却要重启才生效，那个输入框就是假的。decider 本来就是
     * `cfg: () => cfg` 现读，合并器跟它对齐；每来一条消息读一次，开销可忽略。
     * 传数字的老调用方（和它的测试）行为不变。
     */
    const secOf = (v, dflt) => {
        const n = Number(typeof v === 'function' ? v() : v);
        return Number.isFinite(n) && n > 0 ? n : dflt;
    };
    const adaptiveOn = () => (typeof adaptive === 'function' ? adaptive() === true : adaptive === true);
    /**
     * 028 §3.2：群聊自适应等待由 decider 的 `verdict.waitMs`（场景引擎 P80，3.5–15s）给；
     * 无历史 / 私聊回落到 `waitSec`；`adaptive: false` 退回旧固定窗口（群 5/15 秒）。
     */
    const waitMs = (isGroup, sceneWaitMs = 0) => {
        if (isGroup && adaptiveOn() && sceneWaitMs > 0)
            return sceneWaitMs;
        if (isGroup && !adaptiveOn())
            return secOf(groupWaitSec != null ? groupWaitSec : 5, 5) * 1000;
        return secOf(waitSec, 1.5) * 1000;
    };
    const maxMs = (isGroup) => {
        if (isGroup && !adaptiveOn())
            return secOf(groupMaxSec != null ? groupMaxSec : 15, 15) * 1000;
        return secOf(maxSec, 10) * 1000;
    };
    const suppWaitMs = () => msVal(supplementWaitMs, SUPPLEMENT_WAIT_MS);
    const suppMaxMs = () => msVal(supplementMaxMs, SUPPLEMENT_MAX_MS);
    const retypeWindow = () => msVal(retypeMs, RETYPE_MS);
    /**
     * 把这条会话攒着的消息交出去（合成一批）。
     *
     * `bypassBusy`：只有 `release()` 会传 true——那一轮已经结束了，busy 锁
     * 此刻还占着（锁的清除在 task 的 finally，比 release 稍晚），放行时必须
     * 跳过 busy 判断，否则攒批会被自己挡住、永远交不出去。
     */
    function flush(chatId, bypassBusy = false) {
        const b = pending.get(chatId);
        if (!b)
            return false;
        /** 031：已有 flush 发生 → 作废在飞的模型判定 */
        bumpJudgeToken(b);
        const items = b.items.slice();
        if (!items.length) {
            pending.delete(chatId);
            return false;
        }
        clearTimeout(b.waitTimer);
        clearTimeout(b.maxTimer);
        /** 她还在回上一条：不另开一轮。能插话就插话，否则继续攒着等 release */
        if (!bypassBusy && isBusy(chatId)) {
            /**
             * 私聊一律插话（aurabot：`p.chat.kind === 'private'`）。
             * 群聊 2026-11-26 起也插话（主人定，`steerInGroup` 默认开）：
             * 多人语义靠 `lineOf()` 的「名字(QQ/openid)：」前缀兜，不再攒批等 release。
             * 关掉开关或护栏触顶时退回攒批——这是真机效果不好时的回退路径。
             */
            const kind = String(items[items.length - 1]?.chat?.kind ?? '');
            const privateChat = kind === 'c2c' || kind === 'dm';
            const entry = busy.get(chatId);
            const canSteerHere = privateChat || allowGroupSteer();
            if (onSteer && canSteerHere && canSteer(chatId, entry)) {
                /**
                 * 先摘掉 pending 再试：steer 成功 = 这条已被当前轮接走；
                 * 失败要原样放回去（连同期间新攒的），等这一轮结束再交。
                 *
                 * 计数在**发起前**加：steer 是异步的，并发的几条都进来时若等成功再
                 * 计数，会一起通过护栏（同一 tick 内 entry.steers 都还是 0）。
                 * 失败的那条把计数退回，避免失败也占额度。
                 */
                if (entry)
                    entry.steers += 1;
                /** 存下发起时的序号：异步回调里再读 entry.steers 已是最终值，日志会全写「第 N 次」 */
                const seq = entry?.steers ?? '?';
                pending.delete(chatId);
                Promise.resolve()
                    .then(() => onSteer(chatId, batchOf(items)))
                    .then((ok) => {
                    if (!ok) {
                        if (entry)
                            entry.steers = Math.max(0, entry.steers - 1);
                        restoreWaiting(chatId, items);
                    }
                    else
                        log(`${chatId.slice(0, 8)}：${items.length} 条消息已插进当前轮（第 ${seq} 次）`);
                })
                    .catch((e) => {
                    if (entry)
                        entry.steers = Math.max(0, entry.steers - 1);
                    log(`${chatId.slice(0, 8)}：插话失败，改攒着等这轮结束（${e?.message ?? e}）`);
                    restoreWaiting(chatId, items);
                });
                return false;
            }
            /** 攒着等 release——忙类提示一律静默，只走日志（见 canSteer 的触顶日志） */
            b.waiting = true;
            pending.set(chatId, b);
            return false;
        }
        pending.delete(chatId);
        markBusy(chatId);
        try {
            onFlush(chatId, batchOf(items));
            return true;
        }
        catch {
            /* 单批失败不能影响后面的消息：锁要退回，否则这一会话永远攒着 */
            if (trackBusy)
                clearBusy(chatId);
            return false;
        }
    }
    /**
     * steer 失败后把消息放回去，和这期间新来的合成一批。
     *
     * 正常路径：这一轮还在跑（busy 还在），设 `waiting=true` 等 release 放行。
     * 抢跑路径：steer 是异步的，`release()` 可能已经先跑完并清掉了 busy——
     *   那一刻 pending 已被摘走，release 扑空；等这里把消息放回去，已经没有
     *   下一次 release 会再来，守门狗也被 release 一起清了 → 消息永久卡死。
     *   所以放回后必须复查 busy：已经不在忙就自己 bypass 放行，别干等。
     */
    function restoreWaiting(chatId, items) {
        let b = pending.get(chatId);
        if (!b) {
            b = { items: [], waitTimer: null, maxTimer: null, firstAt: now(), notBefore: 0, waiting: false, judging: false };
            pending.set(chatId, b);
        }
        b.items.unshift(...items);
        /** 这一轮已经结束（release 抢跑）：直接放行，不要再设 waiting 干等 */
        if (trackBusy && !isBusy(chatId)) {
            b.waiting = false;
            return flush(chatId, true);
        }
        b.waiting = true;
        /** 不再设定时器：这一轮结束会 release；重复设反而会在忙时反复空转 */
        clearTimeout(b.waitTimer);
        clearTimeout(b.maxTimer);
        b.waitTimer = null;
        b.maxTimer = null;
        return false;
    }
    /** 031：递增判定序号，作废在飞的模型判定（新消息 / flush / 移除消息时调用） */
    function bumpJudgeToken(b) {
        b.judgeToken = (b.judgeToken || 0) + 1;
        b.judging = false;
        return b.judgeToken;
    }
    /** 去抖开关现读（允许传函数） */
    function completenessOn() {
        return typeof checkCompleteness === 'function' ? checkCompleteness() === true : checkCompleteness === true;
    }
    /** 命令（/ 或 \ 开头）或空白文本不交给模型去抖 */
    function isCommandOrBlank(text) {
        return !text.trim() || /^\s*[/\\]/.test(text);
    }
    /** 批内最后一条的文本（模型判定输入） */
    function lastTextOf(b) {
        const last = b.items[b.items.length - 1];
        return String(last?.content ?? last?.text ?? '');
    }
    function isGroupKind(kind) {
        return kind !== 'c2c' && kind !== 'dm';
    }
    /** 可放行定时器：回调校验批次身份，旧批回调不得误伤新批 */
    function setWaitTimer(chatId, b, delay) {
        b.waitTimer = setTimeout(() => {
            if (pending.get(chatId) !== b)
                return;
            flush(chatId);
        }, Math.max(0, delay));
        b.waitTimer.unref?.();
    }
    /** 硬上限定时器：同样校验批次身份；overflow 时标记补合并溢出 */
    function setMaxTimer(chatId, b, delay, overflow = false) {
        b.maxTimer = setTimeout(() => {
            if (pending.get(chatId) !== b)
                return;
            if (overflow)
                b.overflow = true;
            flush(chatId);
        }, Math.max(0, delay));
        b.maxTimer.unref?.();
    }
    /** 从 firstAt 算的硬上限定时器：只在缺失时补设，不无限延长 */
    function ensureMaxTimer(chatId, b, leftMax) {
        if (b.maxTimer || leftMax <= 0)
            return;
        setMaxTimer(chatId, b, leftMax);
    }
    /** 031：模型结论才算数；unavailable / rule（回退规则）按完整处理 */
    function isIncompleteVerdict(r) {
        if (!r || r.incomplete !== true)
            return false;
        return r.source !== 'unavailable' && r.source !== 'rule';
    }
    /**
     * 031：判定「没说完」后延长等待。`extra` 与 `maxSec` 剩余时间取小，
     * 并给 maxTimer 补硬上限（原 force 分支不设 maxTimer，延长后必须补上）。
     * 两个定时器都校验批次身份：期间已 flush / 被新批替换时旧回调不得误伤新批。
     */
    function extendIncomplete(chatId, b, isGroup, extraMs) {
        const leftMax = Math.max(0, maxMs(isGroup) - (now() - b.firstAt));
        const extra = Math.min(Math.max(0, Number(extraMs) || 0), leftMax);
        clearTimeout(b.waitTimer);
        setWaitTimer(chatId, b, extra);
        ensureMaxTimer(chatId, b, leftMax);
        log(`${chatId.slice(0, 8)}：判定还没说完，多等 ${Math.round(extra)}ms`);
    }
    /**
     * 031：模型去抖判定（异步、竞态安全）。
     *
     * · 软超时 = min(incompleteWaitSec, maxSec 剩余)：模型卡住也不无限等，按完整放行；
     * · 判定期间 `b.judgeToken` 记录本次序号；新消息进入 / flush / 释放都会递增或换批，
     *   回来时身份或序号对不上就丢弃旧结果（不重复 flush、不冲掉新批、不越过 maxMs）；
     * · 任何抛错 / 拒绝 / 非模型结论（unavailable / rule）都按完整处理，不卡人。
     */
    function scheduleModelJudge(chatId, b, lastText, isGroup) {
        const extra = secOf(incompleteWaitSec, 0.8) * 1000;
        const leftMax = Math.max(0, maxMs(isGroup) - (now() - b.firstAt));
        if (leftMax <= 0) {
            flush(chatId);
            return;
        }
        /** 判定期间由软超时兜底，旧的 waitTimer 不再抢跑；硬上限 maxTimer 同时补设 */
        clearTimeout(b.waitTimer);
        b.waitTimer = null;
        ensureMaxTimer(chatId, b, leftMax);
        const token = bumpJudgeToken(b);
        b.judging = true;
        let settled = false;
        let timer = null;
        const finish = (incomplete) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            if (pending.get(chatId) !== b || b.judgeToken !== token)
                return;
            b.judging = false;
            if (incomplete)
                extendIncomplete(chatId, b, isGroup, extra);
            else
                flush(chatId);
        };
        timer = setTimeout(() => finish(false), Math.min(extra, leftMax));
        timer.unref?.();
        let result;
        try {
            result = Promise.resolve(judgeFragment(lastText));
        }
        catch {
            finish(false);
            return;
        }
        result.then((r) => finish(isIncompleteVerdict(r)), () => finish(false));
    }
    /** 049：判定挂起期间撤回后是否需要用剩余最后一条重新判定 */
    function shouldRejudge(wasJudging, text) {
        if (!wasJudging)
            return false;
        if (!completenessOn())
            return false;
        if (isCommandOrBlank(text))
            return false;
        return typeof judgeFragment === 'function';
    }
    /**
     * 049：撤回移除了部分消息后，为剩余条目重新安排判定/兜底放行。
     * 判定在飞时旧 token 已作废（不会再来 flush），必须用剩余最后一条重判；
     * 否则补一个 waitTimer，并保证从 firstAt 算的 maxTimer 硬上限存在。
     */
    function rescheduleAfterRemoval(chatId, b, wasJudging) {
        const last = b.items[b.items.length - 1];
        const isGroup = isGroupKind(String(last?.chat?.kind ?? ''));
        const leftMax = Math.max(0, maxMs(isGroup) - (now() - b.firstAt));
        if (leftMax <= 0) {
            flush(chatId);
            return;
        }
        const lastText = lastTextOf(b);
        if (shouldRejudge(wasJudging, lastText)) {
            scheduleModelJudge(chatId, b, lastText, isGroup);
            return;
        }
        ensureMaxTimer(chatId, b, leftMax);
        if (!b.waitTimer)
            setWaitTimer(chatId, b, Math.min(leftMax, waitMs(isGroup, 0)));
    }
    return {
        /**
         * 放一条进窗口。
         *
         * @param {object} evt roost 的 message 事件 data
         * @param {{force?:boolean, delayMs?:number}} [o]
         *   force   空闲时立刻放行（私聊 / 被 @ / 命令）；**忙时照样攒批**——
         *           这是「一次刷一屏还在想」的根因：被 @ 的几条都 force，
         *           以前各自 onFlush → 各自入队 → 队列满逐条回话
         *   delayMs 冷却期内攒着：压到冷却结束再一起交出去，**不是丢掉**
         */
        add(evt, { force = false, delayMs = 0, waitMs: sceneWaitMs = 0 } = {}) {
            const chatId = String(evt?.chat?.chatId ?? '');
            if (!chatId)
                return;
            const kind = String(evt?.chat?.kind ?? '');
            const isGroup = kind !== 'c2c' && kind !== 'dm';
            let b = pending.get(chatId);
            if (!b) {
                b = { items: [], waitTimer: null, maxTimer: null, firstAt: now(), notBefore: 0, waiting: false, judging: false };
                pending.set(chatId, b);
            }
            b.items.push(evt);
            /** 031：新消息进入同一批 → 作废在飞的模型判定（旧结果不得再延长/提前 flush） */
            bumpJudgeToken(b);
            /**
             * 已经在等这一轮结束的攒批：只往里加消息，不重设窗口。
             * 窗口定时器早就在第一次撞上 busy 时清掉了，重设反而会在忙时
             * 反复触发 flush → 反复看见 busy，纯空转。
             */
            if (b.waiting)
                return;
            /**
             * B3a（159 §7.2）：忙时补充合并窗口。
             *
             * 当前会话有 active turn 且 `supplementMode()` 开时，**所有新消息**
             * （含私聊 / 被 @ / 命令这类 force）都不再立即 flush 到 `onSteer`，
             * 而是进补充窗口：最后一条后等 1.5s 合并、从首条算最长 10s；
             * 到期一次 `onSteer` 合并文本（群带名字）。期间当前轮结束由
             * `release()` 直接 flush 成新轮。撤回/纠正 2s 窗口内等待取 RETYPE_MS。
             */
            if (trackBusy && isBusy(chatId) && supplementOn()) {
                const wait = retypeActive(chatId) ? retypeWindow() : suppWaitMs();
                clearTimeout(b.waitTimer);
                setWaitTimer(chatId, b, wait);
                if (!b.maxTimer)
                    setMaxTimer(chatId, b, Math.max(0, suppMaxMs() - (now() - b.firstAt)), true);
                return;
            }
            /**
             * force（私聊 / 被 @ / 命令）：**无论忙闲都走 flush**——
             *   · 空闲 → 立刻放行，保持被 @ 的即时性；顺便 markBusy，
             *     紧随其后的几条才会被判为忙、进入攒批（这是不刷屏的关键）
             *   · 忙 → flush 内部走 steer / waiting，不再逐条回「还在想」
             * 以前空闲分支直接 onFlush、不置忙，突发 @ 时每条都当第一条，
             * 各自入队把队列撑满——正是「一次发一堆还在想」的根因。
             */
            if (force) {
                /**
                 * 去抖（opt-in）：明显还没说完的话头/碎片，force 也不立刻 flush，
                 * 给一个短延长窗口等下一句；命令（/xxx）在 looksComplete 里判完整，
                 * 仍立即回，保住被叫到的即时性。
                 *
                 * force 分支原本不设 maxTimer（空闲即放行，无需上限），延长后必须
                 * 补上——否则话头一条接一条，会绕开原有的 `maxSec` 硬上限无限等。
                 * 窗口到期照常 flush，期间再来消息由下面的 waitTimer 分支接管。
                 */
                const lastText = lastTextOf(b);
                if (completenessOn() && !isCommandOrBlank(lastText)) {
                    /** 同步规则优先：明显话头 / 未完整直接延长，不先 await 模型（保持即时性） */
                    if (judgeIncomplete(lastText) || looksComplete(b.items).complete === false) {
                        extendIncomplete(chatId, b, isGroup, secOf(incompleteWaitSec, 0.8) * 1000);
                        return;
                    }
                    /** 普通文本：交给注入的模型判定（模型优先、规则兜底）；未注入时保持旧行为 */
                    if (typeof judgeFragment === 'function') {
                        scheduleModelJudge(chatId, b, lastText, isGroup);
                        return;
                    }
                }
                flush(chatId);
                return;
            }
            /**
             * 冷却期攒着的消息：别早于 `notBefore` 放行。
             *
             * 比如冷却还剩 12 秒，这三句就等到 12 秒后再一起交出去——
             * 不是丢掉，也不是立刻回（立刻回等于冷却没生效）。
             */
            if (delayMs > 0)
                b.notBefore = Math.max(b.notBefore || 0, now() + delayMs);
            const untilNotBefore = Math.max(0, (b.notBefore || 0) - now());
            /** 每来一条重新计时：说到一半就别急着回 */
            clearTimeout(b.waitTimer);
            setWaitTimer(chatId, b, Math.max(0, waitMs(isGroup, Number(sceneWaitMs) || 0), untilNotBefore));
            /** 从第一条算的最长等待，只设一次（但也不能早于冷却结束） */
            if (!b.maxTimer) {
                const left = Math.max(0, maxMs(isGroup) - (now() - b.firstAt));
                setMaxTimer(chatId, b, Math.max(left, untilNotBefore));
            }
        },
        /**
         * 这一轮结束了——把期间攒着的消息合成一批交出去。
         * host 在 `handleTurn` 的 finally 里调它（aurabot 的 `release()`）。
         * 没有攒批就是空操作，多调无害。
         *
         * B3a：撤回/纠正后的 2s 重打窗口未到点时，先挂定时器到窗口结束再放行，
         * 让同用户的修正合并进同一批新轮输入（避免模型拿半截纠正重跑）。
         */
        release(chatId) {
            if (trackBusy)
                clearBusy(chatId);
            const b = pending.get(chatId);
            if (!b)
                return false;
            if (!b.waiting && !(trackBusy && supplementOn()))
                return false;
            b.waiting = false;
            const holdUntil = Number(retypeHold.get(chatId) || 0);
            if (holdUntil > now()) {
                b.waiting = true;
                clearTimeout(b.waitTimer);
                clearTimeout(b.maxTimer);
                b.waitTimer = setTimeout(() => {
                    if (pending.get(chatId) !== b)
                        return;
                    retypeHold.delete(chatId);
                    b.waiting = false;
                    flush(chatId, true);
                }, Math.max(0, holdUntil - now()));
                b.waitTimer.unref?.();
                return false;
            }
            return flush(chatId, true);
        },
        /**
         * 撤回/纠正后设置重打窗口（ms，默认 RETYPE_MS=2000）。
         * 窗口内同一会话新消息的合并等待取 retypeMs；release 也等到窗口结束。
         */
        holdForRetype(chatId, ms = retypeWindow()) {
            const k = String(chatId ?? '');
            if (!k)
                return 0;
            const d = Math.max(0, Number.isFinite(Number(ms)) ? Number(ms) : RETYPE_MS);
            retypeHold.set(k, now() + d);
            return d;
        },
        /** 撤回：从待合并批里移除匹配的消息（连同其附件/引用），返回移除条数 */
        removePending(chatId, match) {
            const k = String(chatId ?? '');
            const b = k ? pending.get(k) : null;
            if (!b || !Array.isArray(b.items))
                return 0;
            const fn = typeof match === 'function' ? match : () => false;
            const kept = b.items.filter((it) => !fn(it));
            const removed = b.items.length - kept.length;
            if (!removed)
                return 0;
            if (!kept.length) {
                clearTimeout(b.waitTimer);
                clearTimeout(b.maxTimer);
                bumpJudgeToken(b);
                pending.delete(k);
                return removed;
            }
            b.items = kept;
            const wasJudging = b.judging === true;
            bumpJudgeToken(b);
            if (b.waiting)
                return removed;
            rescheduleAfterRemoval(k, b, wasJudging);
            return removed;
        },
        /** 卸载时用：**只清定时器，不触发发送**——插件都卸了，不该再往外说话 */
        dispose() {
            for (const [, b] of pending) {
                clearTimeout(b.waitTimer);
                clearTimeout(b.maxTimer);
            }
            pending.clear();
            retypeHold.clear();
            for (const [, e] of busy)
                if (e.timer)
                    clearTimeout(e.timer);
            busy.clear();
        },
        /** 正在攒的会话数，面板/测试用 */
        get size() {
            return pending.size;
        },
    };
}
