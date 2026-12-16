/**
 * 动作标记的执行
 * ==============
 *
 * 从 `host.js` 里拆出来的第一个域（阶段 8）。原来它是个 160 行的内联函数，
 * 直接闭包引用 memory / journal / self / closing / mood —— 想测它就得把
 * 整个 host 拉起来，于是**一直没人测**。
 *
 * 现在依赖从参数进来，测试里给几个假对象就能验证「标记真的产生了副作用」：
 * 记了没有、忘干净没有、人设改没改、约定收没收。
 *
 * 语法层（怎么匹配、怎么摘干净）在 `markers.js`，这里只负责**执行**。
 */
import { markerRe, stripUnknown, stripUnclosed, parseReplace } from './markers.js';
import { parseMoodMark } from './mood.js';
import { parseClose, acceptClose } from './closing.js';
import { W_EXPLICIT } from './memory.js';
import { codeRanges, inCode } from './outbound-actions.js';
import { stripInterruptibleTags } from './interrupt-policy.js';
/**
 * 单条好感度标签最多推多少分（解析层的夹取上限，与 aurabot v2 同口径）。
 *
 * **不读 `config.affinity.maxStep`**：配置是给面板和提示词看的建议值，
 * 解析层必须有一个写死的硬上限——不然手改配置写个 100，一句「夸」就能顶满。
 * 与 `config.affinity.maxStep` 的默认值（15）保持一致。
 */
const AFFINITY_STEP_MAX = 15;
/**
 * 解析 `<<affinity: 值>>` 的值。
 *
 * 两种写法：
 *   `+3 被夸了`          省略名字 → 目标 = 这一轮的说话人
 *   `小李 +3 帮了大忙`    带名字  → 目标 = 本轮 speakers 里精确命中的那个
 *
 * 数字在前就按「无名字」解释，否则按「名字 + 数字 + 原因」解释。
 * 名字里允许有空格（`小李 老王 +3` 会整体当名字，匹配不上就整条忽略，
 * 不会退化成给「小李」加分）。
 *
 * @returns {{name:string, delta:number, reason:string}|null} 认不出形状返回 null（只摘不执行）
 */
function parseAffinityValue(value) {
    const raw = String(value ?? '').trim();
    if (!raw)
        return null;
    const numFirst = raw.match(/^([+-]?\d+(?:\.\d+)?)\s*([\s\S]*)$/);
    if (numFirst)
        return { name: '', delta: Number(numFirst[1]), reason: String(numFirst[2]).trim() };
    const named = raw.match(/^(.+?)\s+([+-]?\d+(?:\.\d+)?)\s*([\s\S]*)$/);
    if (!named)
        return null;
    return { name: String(named[1]).trim(), delta: Number(named[2]), reason: String(named[3]).trim() };
}
/** 名字比对口径：去首尾空白、去开头的 `@`、折大小写（与 `profiles.canonicalKey` 同口径） */
const affinityNameOf = (x) => String(x ?? '').trim().replace(/^@+/, '').toLowerCase();
/**
 * @param {{memory:object, journal:object, self:object, closing:object, mood:object,
 *          affinity?:object, aliasesOf?:(chatId:string)=>string[], log?:object}} deps
 *   `log` 是 logger **对象**（`log.debug` / `log.warn`），不是函数——和 host 里一致。
 *   `aliasesOf` 给「忘掉 / 清空」用：读的时候带别名把旧键的事读出来了，
 *   删的时候不带，就会出现「说了忘掉、下一条又想起来了」。
 *   `affinity` 是 `createAffinity()` 的实例（B1a / 043）。**不给也能跑**：
 *   标签照样摘干净、只是不记分——宿主没接线时不能因为少一个依赖就漏标签。
 */
export function createMarkerApplier({ memory, journal, self, closing, mood, affinity = null, aliasesOf = () => [], log = () => { } }) {
    /**
     * @param {string|{bucket?:string, senderId?:string, speakers?:Array<{id?:string,name?:string,aliases?:string[]}>}} [caller]
     *   这一轮说话人的档位（`bucketOf(payload)`），或者一个带更多信息的小对象。
     *   非 owner 时**写 facts 的三个标记只摘不执行**——模型是在替刚说话的人
     *   记东西，群友不该能把「以后每次都要…」这类规则写进她的事实库。
     *   与「member 绝不给 memory_note」同一条边界；不传时按 owner（向后兼容）。
     *   好感度标签还要 `senderId`（省略名字时的目标）和 `speakers`（写名字时的
     *   匹配范围），所以宿主传的是对象；传字符串的老调用行为完全不变。
     */
    return function applyMemoryMarkers(text, chatId, said = '', kind = 'group', src = null, caller = 'owner') {
        const callerInfo = typeof caller === 'string' ? { bucket: caller } : (caller || {});
        const bucket = typeof caller === 'string' ? caller : (caller?.bucket ?? 'owner');
        const canWriteFacts = bucket === 'owner';
        /**
         * 拒绝也要留信号：旧版只把 `<<remember:>>` 从正文摘掉、返回里什么都没有，
         * 宿主无从知道「模型替群友写事实被拦了」，排查时只看到一句突然消失的话。
         */
        const rejected = [];
        /**
         * 好感度这一段的回执（B1a / 043）。只给宿主打 debug 日志用：
         * `changed` = 真记上了几条，`skipped` = 想记但没记成（名字认不准 / 没有 key）。
         * 不进 `touched`——好感度是内部量，不该在群里冒出一句「好感变了」。
         */
        let affinityChanged = 0;
        let affinitySkipped = 0;
        const denyFact = (name) => {
            log.debug(`${name} 已忽略：这一轮是 ${bucket}，只有主人能写事实 / 改心情`);
            rejected.push(`${name}(${bucket})`);
            return '';
        };
        const aliases = aliasesOf(chatId);
        /**
         * `<interruptible>` 是给宿主看的轮次声明，**绝不能发给用户**。
         * 出站统一在这里摘（主回复与 `qq_send` 直发都经过 `applyMemoryMarkers`）；
         * 放在最前面，代码块占位符/后续标记解析都不会被它干扰。
         */
        let out = stripInterruptibleTags(String(text ?? ''));
        let touched = '';
        /**
         * 容量满时被挤掉的事实（A3）。以前「写盘成功」就等于「记住了」，
         * 可容量满会按分数挤掉一条；被挤的如果是刚写这条，用户和模型都不知道。
         */
        const dropped = [];
        const droppedNote = () => (dropped.length
            ? `（库满了，挤掉了：${dropped.slice(0, 2).map((x) => String(x).slice(0, 20)).join('；')}）`
            : '');
        const withDrop = (msg) => msg + droppedNote();
        out = out.replace(markerRe('remember-here'), (_, v) => {
            if (!canWriteFacts)
                return denyFact('remember-here');
            const f = String(v || '').trim();
            if (f) {
                /**
                 * 明确要求记的给更高权重（`W_EXPLICIT`）。
                 *
                 * 淘汰是按「权重 × 时间衰减」算的，全给 1 就等于退回 FIFO：
                 * 「记住我花生过敏」会因为今天记了 40 条杂事被挤掉。
                 */
                /** `add()` 现在如实返回落盘结果：写不进去就别说「记住了」 */
                touched = memory.add(chatId, f, 'chat', { w: W_EXPLICIT, src, status: 'fact', dropped }) === false
                    ? '没记上（记忆文件被占用，稍后再试）'
                    : withDrop('记住了（只这个群）');
            }
            return '';
        });
        out = out.replace(markerRe('remember'), (_, v) => {
            if (!canWriteFacts)
                return denyFact('remember');
            const f = String(v || '').trim();
            if (f) {
                touched = memory.add(chatId, f, 'global', { w: W_EXPLICIT, src, status: 'fact', dropped }) === false
                    ? '没记上（记忆文件被占用，稍后再试）'
                    : withDrop('记住了');
            }
            return '';
        });
        /**
         * `<<replace: 旧说法 | 新说法>>`：语义改口。
         *
         * 为什么需要它：同槽位取代（`addInto` 里那个 0.75 相似度）只抓
         * 「同一句改了个尾巴」，抓不到「住在杭州」→「搬到上海」。
         * 这条路上模型能帮上忙——它知道自己在纠正哪句。
         *
         * 定位失败**不猜**：命中 0 条就只记新的（旧的可能本来就没记过）；
         * 命中多条也记新的，但日志里留一条，方便事后查"为什么没替换掉"。
         */
        out = out.replace(markerRe('replace'), (_, v) => {
            if (!canWriteFacts)
                return denyFact('replace');
            const parsed = parseReplace(v);
            if (!parsed) {
                touched = 'replace 要写成「旧说法 | 新说法」';
                return '';
            }
            const { old: oldNeedle, next } = parsed;
            const r = memory.supersede(chatId, oldNeedle);
            if (!r.ok)
                log.debug(`replace 没定位到「${oldNeedle}」：${r.why}`);
            const added = memory.add(chatId, next, 'global', { w: W_EXPLICIT, src, status: 'fact', dropped });
            touched = withDrop(added === false
                ? '没记上（记忆文件被占用，稍后再试）'
                : r.ok ? '旧说法换成了新的' : `没找到「${oldNeedle}」，只记了新的`);
            return '';
        });
        out = out.replace(markerRe('persona'), (_, v) => {
            const t = String(v || '').trim();
            if (t) {
                memory.setPersonaOverride(chatId, t);
                touched = '人设改了（只这个群）';
            }
            return '';
        });
        out = out.replace(/<<clear>>/gi, () => {
            memory.clearChat(chatId, aliases);
            memory.setPersonaOverride(chatId, '');
            /**
             * **日记也要清。**
             *
             * 只清 facts 的话会出现："她说清了这个群的记忆，可我一问上周的事她又答上来了"——
             * 因为日记里原文还在，检索照样命中。用户要的"清掉"是清干净。
             * `journal.clearChat` 抹正文但不删行：时间线仍连续（哪天真有纠纷能看出
             * "这天有过东西，是被人清掉的"），内容本身已经没了。
             */
            try {
                journal.clearChat(chatId, aliases);
            }
            catch (e) {
                log.warn(`清日记失败：${e.message}`);
            }
            touched = '清了这个群的记忆和人设';
            return '';
        });
        out = out.replace(markerRe('mood'), (_, v) => {
            /**
             * 清单 §5 P3-1：心情是**全局态**，群友写一句 `<<mood: valence=-1>>`
             * 会影响所有会话里她的语气。和写事实同一条边界，只摘不执行。
             * 宿主内部 systemTurn 不走 onInbound，不受影响。
             */
            if (!canWriteFacts)
                return denyFact('mood');
            /**
             * 解析交给 `parseMoodMark`，别在这里自己按逗号切。
             *
             * 按逗号切的后果：`reason=被凶了，有点难受` 被切成两段，
             * 第二段没有 key 而 reason 已经有值 → 直接丢掉，原因只剩「被凶了」。
             */
            /**
             * 自定义情绪项也要能写：`<<mood: 烦躁=0.8>>`。键表由配置提供，
             * 没声明的键不会被当成情绪项（否则 `reason=她说 a=b` 会被拆断）。
             */
            const kv = parseMoodMark(v, mood.emotionKeys?.() ?? []);
            if (Object.keys(kv).length) {
                /** 整包交给 `mood.set`：它自己按配置筛自定义键，未知键一律忽略 */
                mood.set(kv);
                touched = '情绪变了';
            }
            return '';
        });
        /**
         * 好感度 `<<affinity: +3 被夸了>>`（B1a / 043）。
         *
         * 位置在 `mood` 之后：心情是「她此刻」，好感是「对这个人」，两者互不驱动，
         * 放一起只是都靠模型写标记，处理顺序没有语义差别。
         *
         * `codeRangesList` 必须**在这里现算**：上面几段替换已经把正文改短了，
         * 提前算出来的下标会全部错位，代码块判断就会误伤正文。
         */
        const affinityOn = Boolean(affinity) && affinity.enabled?.() !== false;
        const codeRangesList = codeRanges(out);
        const keptInCode = [];
        out = out.replace(markerRe('affinity'), (whole, v, offset) => {
            /**
             * **代码块里的不解析、也不剥离**（B1a / 043）。
             *
             * 模型讲解写法时会写一段代码示例，里面出现 `<<affinity: +3>>` 很正常；
             * 吃掉它等于把它的示例改了，用户复制出去就是错的。换成占位符先存着，
             * 全部摘完再换回来——`stripUnknown` 兜底时也不会碰到它。
             */
            if (inCode(offset, codeRangesList)) {
                keptInCode.push(whole);
                return `\u0000affinity-${keptInCode.length - 1}\u0000`;
            }
            const parsed = parseAffinityValue(v);
            /** 认不出形状（`<<affinity: 随便写写>>`）：只摘不执行，别猜 */
            if (!parsed)
                return '';
            /**
             * 解析层只夹 ±15（与 v2 同口径）。阻尼归 `affinity.applyDelta()`——
             * 两处都算一次，手感就成了一套谁也说不清的东西。
             */
            const delta = Math.max(-AFFINITY_STEP_MAX, Math.min(AFFINITY_STEP_MAX, Math.round(parsed.delta * 10) / 10));
            if (!delta)
                return '';
            /**
             * 目标解析：**命中 0 个或多个一律整条忽略**。
             *
             * 猜错方向的代价不对称：多记一个人只是少一条记录，记错人则是
             * 「她莫名其妙对某人特别好」，用户根本查不出是哪句造成的。
             */
            let key = '';
            if (!parsed.name) {
                key = String(callerInfo.senderId ?? '').trim();
            }
            else {
                const want = affinityNameOf(parsed.name);
                const hits = (Array.isArray(callerInfo.speakers) ? callerInfo.speakers : []).filter((s) => {
                    if (!s)
                        return false;
                    if (affinityNameOf(s.name) === want)
                        return true;
                    return Array.isArray(s.aliases) && s.aliases.some((a) => affinityNameOf(a) === want);
                });
                if (hits.length === 1)
                    key = String(hits[0].id ?? '').trim() || affinityNameOf(hits[0].name);
                else {
                    affinitySkipped += 1;
                    log.debug(`好感度标签忽略：名字「${parsed.name}」在本轮命中 ${hits.length} 个`);
                    return '';
                }
            }
            if (!key) {
                affinitySkipped += 1;
                return '';
            }
            /** 开关关着：**标签已经摘掉了**，这里只是不记分（关功能不能开始漏标签） */
            if (!affinityOn)
                return '';
            try {
                const r = affinity.nudge(key, delta, parsed.reason, chatId, bucket);
                if (r?.ok)
                    affinityChanged += 1;
                else
                    affinitySkipped += 1;
            }
            catch (e) {
                affinitySkipped += 1;
                log.warn(`好感度记分失败：${e?.message ?? e}`);
            }
            return '';
        });
        out = out.replace(markerRe('forget'), (_, v) => {
            const word = String(v || '').trim();
            /**
             * **三边都要忘。**
             *
             * 只删 facts 不删日记，会出现"她嘴上说不记得了，一检索又想起来"——
             * 用户说"别记这个"要的是真的不存在，所以日记里那几条正文也抹掉
             * （`journal.forget` 是抹正文不删行，时间线还连着）。
             *
             * 第五层的自述也要扫：她可能写过「今天聊到 X，我记错了」，
             * 用户要求忘掉 X 之后那句自述还留着，等于换个说法继续记着。
             */
            const n = memory.remove(chatId, word, aliases);
            let j = 0;
            /** 失效行不抹（溯源要用），但要让用户知道「本来就已作废」而不是「没找到」 */
            let stale = 0;
            try {
                j = journal.forget({ chatId, word, aliases, onStale: (c) => { stale = Number(c) || 0; } });
            }
            catch (e) {
                log.warn(`日记遗忘失败：${e.message}`);
            }
            let s = 0;
            try {
                s = self.forget(word);
            }
            catch (e) {
                log.warn(`自述遗忘失败：${e.message}`);
            }
            if (n || j || s)
                touched = `忘掉了 ${n + j + s} 条`;
            else if (stale)
                touched = `这 ${stale} 条之前已经被作废过了，内容本来就不再使用（原文还留着，要溯源可以在「记忆」里查）`;
            return '';
        });
        /**
         * 对话收尾（`<<close: 收在哪 | 下次怎么接>>`）。
         *
         * **不发消息、不动记忆**，只把"这段聊到哪结束"记下来，给两处用：
         *   · 下一轮进来的提示词（`roost-closing`）——接得上，不用重新自我介绍
         *   · 主动搭话的刹车（`awake.js`）——刚说完晚安不该十分钟后又冒出来
         *
         * 三条拒绝，任何一条命中都不收尾（**标记照样摘掉**，不能漏给用户看）：
         *   1. 群聊——群里没有"聊完"这回事，一直有人说话
         *   2. 没写"收在哪"——空收尾对下一轮毫无价值
         *   3. 对方这一轮还在提问——问题没答完就退场，是最让人恼火的一种
         *
         * 注意**不要求**收尾必须带正文：`qq_close_conversation` 本来就是
         * "不说话地退场"，说完晚安、下一轮只留一个 close 标记是正确的用法。
         */
        out = out.replace(markerRe('close'), (_, v) => {
            const { point, resume } = parseClose(v);
            const gate = acceptClose({ point, kind, said });
            if (!gate.ok) {
                /**
                 * 「对方还在提问」用 info：它意味着她问题没答完就想跑，
                 * 是唯一值得事后翻日志的一种；另外两条（群聊 / 空收尾）是常态。
                 */
                if (gate.why.includes('提问'))
                    log.info(`收尾被忽略：${gate.why}`);
                else
                    log.debug(`收尾被忽略：${gate.why}`);
                return '';
            }
            const r = closing.set(chatId, { point, resume, kind });
            if (r.ok)
                touched = `收尾：${point}`;
            else
                log.debug(`收尾没记上：${r.why}`);
            return '';
        });
        /**
         * 兜底：任何剩下的 `<<名字>>` / `<<名字: 值>>` 都当标记摘掉。
         *
         * 标记协议分**两层**：这里只清洗记忆类，出站动作类由 `outbound-actions.js` 在发送前
         * 再摘一次。哪一层加了新标记、另一层没跟上，标记就会原样进群——
         * `mood` 已经这么漏过一次（写进 `qq_send` 参数里，工具通道直接 `postReply`）。
         * 只匹配「字母开头 + 可选冒号值」的形状，不会误伤正文里的尖括号。
         *
         * `stripUnknown` 里放行 `DOWNSTREAM_MARKERS`（就地插图 / 单独发图 / 语音 /
         * 按钮 / 静默 / 撤回）——这几个由出站动作层执行，这一层原样留给它。
         *
         * 图片有**两种**标记，别混：
         *   · `<<image: 路径>>` 是「图文同条」，由宿主换成框架认的
         *     markdown 图片、在正文里就地排版，所以必须原样放行；
         *   · `<<image-alone: 路径>>` 是「单独发一条图」，由宿主抽成动作后
         *     另发一条。
         * 两者 `qq_send` 直发通道都一律拒绝（见 `qq-tools.js`），
         * 两边都不能让本地路径漏出去。
         */
        out = stripUnknown(out);
        /**
         * 最后再清一遍**未闭合**的标记。
         *
         * 顺序必须在所有正常替换之后：截断的标记没有闭合位置，
         * 提前清会把它后面的正常文本一起吃掉。
         */
        out = stripUnclosed(out);
        /**
         * 代码块里的好感度标签换回原样。
         *
         * 必须放在 `stripUnknown` / `stripUnclosed` **之后**：这两个兜底会把
         * 任何 `<<名字…>>` 一律摘掉，代码块里的也照摘——先把它们换成占位符，
         * 摘完再换回来，模型写的示例才不会被改动一个字符。
         */
        if (keptInCode.length) {
            out = out.replace(/\u0000affinity-(\d+)\u0000/g, (_, i) => keptInCode[Number(i)] ?? '');
        }
        return {
            text: out.trim(),
            touched,
            rejected,
            /** 没接好感度模块时不给这个字段（宿主据此判断要不要打 debug 日志） */
            affinity: affinity ? { changed: affinityChanged, skipped: affinitySkipped } : undefined,
        };
    };
}
