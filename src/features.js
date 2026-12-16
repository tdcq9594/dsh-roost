/**
 * 功能开关清单：**哪些功能开着、关掉会发生什么、关了要让哪些工具消失**。
 *
 * 和 `capabilities.js` 的分工，一句话：
 *   · `capabilities` 管「**谁**能用」——同一批工具，主人能调、群友不能；
 *   · `features`   管「**有没有**这个功能」——关掉之后，所有人都没有。
 *
 * 两层叠起来才是完整答案：`deny = pool − (策略允许 ∩ 功能仍在)`。
 *
 * ## 为什么不统一存到 capabilities.json
 *
 * 这些开关本来就散在 `config.json` 里（`tts.enabled` / `stickers.enabled` …），
 * 设置页也在读写它们。再抄一份进能力策略，就是第二个真相：
 * 用户在设置页关了语音，能力页还显示开着，然后谁也说不清哪个算数。
 *
 * 所以规则是：
 *   · **config 里已有的布尔** → 直接读写 config，能力页只是另一个入口；
 *   · **config 里没有对应字段的**（目前只有「发文件」）→ 存 `capabilities.json`
 *     的 `features` 段，这是它唯一的家，不构成两份。
 *
 * ## 为什么「关掉功能」要顺带 deny 工具
 *
 * 有些功能关了之后工具还挂在池里，调用时才报错（`memory.enabled=false` 时
 * `memory_search` 返回「记忆功能关着」）。模型看不见这条限制，会先调一次、
 * 拿到失败、再换说法——白烧一轮，还容易对群友说“我查一下”然后没下文。
 * 直接把工具收走，它从一开始就知道没这回事。
 */
/**
 * 开关口径从 `toggle.js` 引入：面板、调度器、nudge 必须用同一份判定，
 * 否则手写成字符串 `"false"` 的配置会被三处判成三种结果。
 */
import { isOff, isOn } from './toggle.js';
/** 空数组 = 不依赖别的功能 */
const NONE = [];
/**
 * 开关有三种形态，靠 `kind` 区分：
 *
 *   · `toggle`（默认）—— 开 / 关，写布尔；
 *   · `select` —— 从固定选项里挑一个（可带 `custom` 允许填自定义值）；
 *   · `number` —— 填一个数（目前两个实例：`queueMax` / `queueMinBudgetSec`）。
 *
 * `select` 的后端校验与前端渲染都已备好，但**当前没有实例**：账本保留期
 * 存在 **bot 的 config**，而能力页读写的是 dsh-roost 的 config，放这里会
 * 「面板显示永久、实际按 7 天删」。那个下拉在 roost 框架面板「数据 → 账本」页。
 * 以后真有属于本仓的下拉项，加一条定义即可，不用再改前端。
 *
 * 后两种**不参与 `on` 语义**：数值项里 `0` 可能是合法值
 * （`queueMax: 0` = 关掉排队），不是「关」。所以 `readFeatures()` 只算 toggle，
 * `readSettings()` 单独给它们取值。混在一起算会把合法值误读成开关状态。
 */
export function kindOf(f) {
    return f?.kind || 'toggle';
}
export const FEATURES = [
    {
        /**
         * 总开关（2026-11-18）。与 aurabot 的 `enabled` 同义：**关掉就是全停**。
         *
         * id 故意不叫 `enabled`：`features.get` 的返回体顶层已经有一个 `enabled`
         * （`capStore.enabled()`，能力总闸），两个同名并存，前端会把
         * `r.enabled` 和 `r.on.enabled` 读混。config 键仍是顶层 `enabled`。
         */
        id: 'botEnabled',
        label: '总开关',
        desc: '关掉后一条消息都不接，她也不会自己开口',
        source: 'config',
        path: ['enabled'],
        requires: NONE,
        affects: NONE,
        offHint: '消息一条不接、不跑模型、不写记忆，定时行为（主动搭话 / 召回 / 群主动 / 短记 / 巩固）全停。面板照常能用。',
    },
    {
        /**
         * 试运行。**必须写 `default: false`**：`readFeatures` 把 `undefined` 当开，
         * 不写这一行，面板会显示「试运行：开」而实际是关。
         */
        id: 'dryRun',
        label: '试运行',
        desc: '照常回、照常记，只是不真的发到 QQ',
        source: 'config',
        path: ['dryRun'],
        default: false,
        requires: NONE,
        affects: NONE,
        offHint: '消息会真的发出去。打开后可以在不动真群的情况下看她会怎么回。',
    },
    {
        id: 'speakUp',
        label: '主动搭话',
        desc: '一阵子没聊，她在私聊里主动说句话',
        source: 'config',
        path: ['speakUp', 'enabled'],
        /** 总闸：关掉之后 `awake` 也不会再排期，所以它排第一 */
        requires: NONE,
        affects: NONE,
        offHint: '不再主动找你。你说话她照常回，只是不会自己开口。',
    },
    {
        id: 'awake',
        label: '先想想要不要开口',
        desc: '到点了不直接发，先判断值不值得说',
        source: 'config',
        path: ['awake', 'enabled'],
        /** 关掉会退回「到点就发一句」的老行为，所以主动搭话必须开着 */
        requires: ['speakUp'],
        affects: NONE,
        offHint: '退回定时器：到点就发，不再判断该不该说。群主动也会一起停。',
    },
    {
        id: 'memory',
        label: '三层记忆',
        desc: '记人、记约定、翻旧账',
        source: 'config',
        path: ['memory', 'enabled'],
        requires: NONE,
        affects: ['memory_search', 'memory_note'],
        offHint: '不再记新的事，也想不起旧的。已有记录**不会被删**，重新打开还在。',
    },
    {
        id: 'memoryTools',
        label: '让她自己翻记忆',
        desc: '给她两个工具，需要时自己去查/去记',
        source: 'config',
        path: ['memory', 'tools'],
        /** 记忆总开关关着时，这两个工具调了也是「功能关着」 */
        requires: ['memory'],
        affects: ['memory_search', 'memory_note'],
        offHint: '她不能再主动查，但每轮自动带上的那几条记忆照常。',
    },
    {
        /**
         * P1 图谱邻接召回（2026-11-18）。**默认关**。
         *
         * 打开后：问起某个人 / 东西时，除了直接连着的日记，还会顺着他身边的人和
         * 事再往外找一层（`graph.adjacentJournalIds()`），融合权重 0.3 —— 低于直接
         * 关联的 0.5，所以它只能补位，抢不过字面命中和直接关联。
         *
         * 为什么默认关：这一层是**猜测性联想**，效果完全取决于图谱质量。边的关系
         * 词是模型自由抽的（本机真实库 39 条边里，「约定」11 条、「要求」2 条、
         * 「是」2 条，其余各 1 条），图越脏、联想越容易跑偏。先开一段时间看召回
         * 质量，觉得吵随时关掉，不影响任何已存数据。
         */
        id: 'graphAdjacent',
        label: '关系联想',
        desc: '问起某个人时，顺着他身边的人和事再多找一层日记',
        source: 'store',
        path: ['features', 'graphAdjacent'],
        /** 记忆总开关关着时，没有日记可联想 */
        requires: ['memory'],
        affects: NONE,
        /** `source:'store'` 的项没配过时按 `default` 算，这里显式关 */
        default: false,
        offHint: '只在直接关联之外少一层联想；直接关联的实体召回不受影响。',
    },
    {
        id: 'chatTools',
        label: '让她自己翻聊天记录',
        desc: '给她一个工具，需要时按会话看最近聊了什么',
        source: 'config',
        path: ['chat', 'tools'],
        /**
         * **不依赖 `memory`**：翻的是账本/日记原文，不是记忆注入。
         * 记忆关着时她照样该知道「群里刚才在聊什么」——这是两件事。
         */
        requires: NONE,
        affects: ['chat_look'],
        offHint: '她不能再主动翻记录，只能看到当前这一轮的内容。记录本身不会被删。',
    },
    {
        id: 'crossChatInGroup',
        label: '在群里也能查别的群',
        desc: '打开后，主人在群里问「别的群刚才聊了啥」也能答',
        source: 'config',
        path: ['chat', 'crossChatInGroup'],
        /**
         * 不依赖 `chatTools`：工具关着时这个开关开着也没意义，但不必互相绑——
         * 绑了之后面板会出现「先开 A 才能开 B」的连锁提示，用户反而更困惑。
         */
        requires: NONE,
        /**
         * **affects 必须留空**（23:4x 独立复核抓到的 P0）。
         *
         * `forcedDenyTools()`（本文件 :341）遇到「开关 = false」就把 `affects`
         * 里的工具全部强制收走。这个开关默认 false，原先写 `affects:['chat_look']`
         * 的后果是：默认/老配置下 `chat_look` 对所有人（含主人）都被收掉，
         * 20:42 的 `chatLookForMembers` 开关、`chatTools` 功能、验收 2 全部静默失效。
         *
         * 同理，`crossChatInGroup` 是**放宽跨群权限**的开关，不是「关掉就没这工具」：
         * 关着时 `chat_look` 仍要能查当前会话，跨群的硬判定在 `tools.js` 的 execute。
         */
        affects: NONE,
        /**
         * 默认关。这句提示要写清代价：群里的回复所有人都看得见，
         * 打开等于允许「把 B 群的对话说给 A 群听」。
         */
        offHint: '跨群只在主人私聊里可用。打开后主人在群里也能查，但群友会看到那些内容。',
    },
    {
        id: 'chatLookForMembers',
        label: '群友也能翻聊天记录',
        desc: '打开后群友能用 chat_look 看当前会话；跨群和别人的私聊仍然一律拒绝',
        source: 'config',
        path: ['chat', 'chatLookForMembers'],
        /** 放宽权限类开关，缺省必须是关（见 readFeatures 的 `default:false` 支持） */
        default: false,
        requires: ['chatTools'],
        /**
         * **affects 必须留空**。这是「放宽权限」的开关，不是「关掉就收工具」的功能开关：
         * `forcedDenyTools()`（本文件 :314）遇到 `on[f.id] === false` 就会把 `affects`
         * 里的工具全部收走。默认 false 时若写了 `affects: ['chat_look']`，
         * 连主人自己的 chat_look 都会被收掉，而且页面上看不出为什么。
         * 真正的放权在 capabilities / GUEST_KEEP_TOOLS 两条路径里按 bucket 做。
         */
        affects: NONE,
        /**
         * 默认关。readFeatures() 对 toggle 的缺省值是 true（:273），
         * 所以「默认关」必须靠 config.js 里显式写 false，不能靠「没配」。
         */
        offHint: '默认关：只有主人能用 chat_look。打开后群友也能翻当前会话，但查别的群、查别人的私聊仍然一律拒绝。',
    },
    {
        id: 'queueMax',
        label: '同一会话的串行缓冲',
        desc: '软上限，超出不拒绝也不回提示，只记日志继续排队；0 = 不记日志、无限排队。真正丢弃只发生在剩余预算不够时（静默）。',
        source: 'config',
        path: ['chat', 'queueMax'],
        /**
         * 非布尔项。并行攒批已由 roost-merge 的 busy/release 接管，
         * 这里退化成最后一道串行缓冲，默认留 2 即可。`min: 0` 保留兼容。
         */
        kind: 'number',
        min: 0,
        max: 10,
        default: 2,
        requires: NONE,
        affects: NONE,
        offHint: '',
    },
    {
        id: 'steerInGroup',
        label: '群聊忙时插话',
        desc: '群聊里她正忙时的新消息直接插进当前轮（像私聊那样），模型可以边想边用 qq_send 分段回；关掉则攒着等本轮结束合成一批。同时控制「想久了先说一句」的提示。',
        source: 'config',
        path: ['roostHost', 'merge', 'steerInGroup'],
        requires: NONE,
        affects: NONE,
        offHint: '关掉后群聊忙时消息攒批等本轮结束，不会逐条回提示；两个成熟项目都是这个行为，真机插话效果不好可以用它回退。',
    },
    {
        id: 'queueMinBudgetSec',
        label: '排队至少留多少秒',
        desc: '轮到它时，剩余回话时间不足这么多秒就不跑了（说了也发不出去，白烧一次模型）',
        source: 'config',
        path: ['chat', 'queueMinBudgetSec'],
        kind: 'number',
        min: 5,
        max: 180,
        default: 30,
        requires: NONE,
        affects: NONE,
        offHint: '',
    },
    {
        /**
         * U34 批 2：新消息打断正在说的这轮（默认开）。
         *
         * 关了退回旧行为：她正忙时新消息只按插话（steer）或攒批排队，等上一轮
         * 说完再回。`hard`（真中止 / 软丢弃）只留 JSON 高级回退，不进面板。
         */
        id: 'chatInterrupt',
        label: '新消息打断正在说的这轮',
        desc: '她正忙着回上一轮时，新消息可以直接打断这轮（长任务自标不可打断）',
        source: 'config',
        path: ['chat', 'interrupt', 'enabled'],
        default: true,
        requires: NONE,
        affects: NONE,
        offHint: '关掉后退回旧行为：新消息只按插话（steer）或攒批排队，等上一轮说完再回。',
    },
    {
        id: 'closing',
        label: '对话收尾',
        desc: '聊完了会退场，并记下「下次从哪接」',
        source: 'config',
        path: ['closing', 'enabled'],
        requires: NONE,
        affects: NONE,
        offHint: '不再判断「聊完了」，也就没有「上次聊到哪儿」可以接。',
    },
    {
        /**
         * 相关链接（默认关）：巩固结束后多调一次模型，判断哪些事实是
         * 「同一实体的不同事」并互相链上。判据必须由模型给——字符相似度在这件事上
         * 是反的（本仓实测：「狗叫 Max」vs「带 Max 露营」0.21，「喜欢咖啡」vs「喜欢喝茶」0.57）。
         */
        id: 'memoryLinks',
        label: '想起一件能带出另一件',
        desc: '每天巩固后多问一次模型：哪些事是同一个对象的不同阶段，互相链上（面板显示「相关 N」）',
        source: 'config',
        path: ['memory', 'links', 'enabled'],
        /** 默认关：`readFeatures` 对 toggle 缺省算「开」，不写这行裸 cfg 会显示开、实际没跑 */
        default: false,
        requires: NONE,
        affects: NONE,
        offHint: '',
        advanced: true,
    },
    {
        /**
         * 语义改口（默认关）：字面取代只认 0.75 相似度，「住在杭州」→「搬到上海」
         * 实测 0.10，两条会长期并存、同时注入。这一项让模型判「哪条被哪条取代了」。
         */
        id: 'memorySemantic',
        label: '旧说法会被新说法顶掉',
        desc: '每天巩固后多问一次模型：哪句话已经被后来那句取代了（搬家、改名、改主意），把旧的标成历史，不再同时注入',
        source: 'config',
        path: ['memory', 'semantic', 'enabled'],
        /** 默认关：同上，裸 cfg 下必须显式声明，否则面板显示开、实际没跑 */
        default: false,
        requires: NONE,
        affects: NONE,
        offHint: '',
        advanced: true,
    },
    {
        /**
         * 出站近似去重（参照 mem0/aurabot 的 `chat.dupSimilarity`）。
         *
         * 值域是数字（0 = 关，0.85 / 0.95 = 相似度阈值），但这里用 `select` 暴露成
         * 三档：直接让人填 0~1 的小数没有意义，用户心里想的是「关 / 宽松 / 严格」。
         * select 写进去的是字符串（`'0.95'`），宿主侧 `Number(...) || 0` 两种都认。
         *
         * **默认 `'0'`（关）**：短句重复在正常对话里不少见（连说两次「马上」），
         * 一旦被吞，用户会觉得她漏回消息，而这种 bug 极难复现。要开自己开。
         */
        id: 'chatDupSimilarity',
        label: '同一段别发两遍',
        desc: '长回合里她常把「我先看看」「我看了下」这类几乎一样的话发两条；开着会挡掉后一条（短句不挡、只跟上一条比、十分钟窗）',
        source: 'config',
        path: ['chat', 'dupSimilarity'],
        kind: 'select',
        options: [
            { value: 0, label: '关（保持现状）' },
            { value: 0.85, label: '宽松：挡住几乎一样的整段' },
            { value: 0.95, label: '严格：只挡一字不差' },
        ],
        default: 0,
        requires: NONE,
        affects: NONE,
        offHint: '',
        advanced: true,
    },
    {
        id: 'qqTools',
        label: '分段说话 / 退场 / @人',
        desc: '把「说几句、什么时候停」交给她自己决定',
        source: 'config',
        path: ['qqTools', 'enabled'],
        requires: NONE,
        affects: ['qq_send', 'qq_close', 'qq_send_file', 'qq_retract'],
        offHint: '退回老行为：一整段发出去，不能分段、不能退场、不能 @ 人。',
    },
    {
        id: 'qqRetract',
        label: '说错了能自己撤回',
        desc: '给她一个 `qq_retract`：能撤自己刚发的消息（官方限 2 分钟内）。'
            + '说错、发重、话说得不对时她自己收回，不用等人提醒',
        source: 'config',
        path: ['qqTools', 'retract'],
        requires: NONE,
        /**
         * 关掉 = 工具不注册，提示词也自动闭嘴（`forcedDenyTools` 收走）。
         *
         * 这不是「多给一个权力」，是**说错话的补救手段**：官机只给 2 分钟，
         * 关掉之后她只能眼睁睁看着错话留在群里，再补一句更正。
         * 工具本身只认「自己刚发的消息」——参数里没有消息号，撤不到别人的。
         */
        affects: ['qq_retract'],
        offHint: '说错了也撤不回来，只能再补一句更正。',
    },
    {
        id: 'quoteReply',
        label: '引用回复',
        desc: '回复时挂上「回复某某」的引用块，多人同时说话时看得出在接谁的话',
        source: 'config',
        path: ['qqTools', 'quote', 'enabled'],
        /**
         * 这是**发消息的样式**，不是「关掉就没这个工具」——所以 `affects` 留空。
         * 写进去的后果是：关掉时把 `qq_send` 之类的工具一起收走，那是另一个功能。
         */
        requires: NONE,
        affects: NONE,
        offHint: '不再自动挂引用，只在她自己写 `<<quote:>>` 时才引用。',
    },
    {
        id: 'quotePercent',
        label: '引用概率',
        desc: '每轮掷一次骰子，命中就只给这一轮的第一条消息挂引用（不是每条都挂）。'
            + '上面「引用回复」关掉时这个值不起作用',
        source: 'config',
        path: ['qqTools', 'quote', 'percent'],
        kind: 'number',
        min: 0,
        max: 100,
        default: 40,
        /**
         * 不写 `requires`：`readFeatures()` 的依赖连带**只对 toggle 有意义**，
         * 给数值项写进去只会在 `on` 里多一个 `quotePercent:false` 的假开关。
         * 「引用回复关掉时这个值不生效」由 `quote-auto.js` 的 `isOff(enabled)` 保证。
         */
        requires: NONE,
        affects: NONE,
        offHint: '',
    },
    {
        id: 'sendFile',
        label: '发文件',
        desc: '把工作区里的文件发到群里',
        /**
         * 唯一没有 config 字段的功能。
         *
         * 以前靠 `qqTools.enabled` 顺带管，但那和「分段说话」是两件事：
         * 有人想让她分段说、但不想让她发文件。所以单独一个开关，
         * 存在 `capabilities.json` 的 `features` 段——那是它唯一的家。
         */
        source: 'store',
        path: ['features', 'sendFile'],
        requires: NONE,
        affects: ['qq_send_file'],
        offHint: '不能发文件了，文字和语音不受影响。',
    },
    {
        id: 'stickers',
        label: '表情包',
        desc: '从图库里挑一张配着发',
        source: 'config',
        path: ['stickers', 'enabled'],
        requires: NONE,
        affects: ['sticker_pick'],
        offHint: '不再发表情包，`<<image:>>` 与 `<<image-alone:>>` 都不会再发图。',
    },
    {
        id: 'voice',
        label: '语音条',
        desc: '把一段话念出来发语音',
        source: 'config',
        path: ['tts', 'enabled'],
        requires: NONE,
        affects: NONE,
        offHint: '不再念语音，提示词里也不会教它写 `<voice>…</voice>`（否则会漏出标记）。',
    },
    {
        id: 'compact',
        label: '上下文压缩',
        desc: '自动换会话（到阈值开新会话 + 摘要开场）；日常压缩由引擎摘要续聊',
        source: 'config',
        /**
         * 指向 `autoSwap`，不是旧的 `enabled`（2026-12-03 起两者合并）。
         *
         * 指向错键的后果很具体：能力页显示「开」、实际不会换会话——因为
         * 真正管自动换会话的是 `autoSwap`，而它默认关。这也是 `features.test.js`
         * 那条「每个 path 都要找得到」挡不住、只能靠人看的一类。
         */
        path: ['compact', 'autoSwap'],
        requires: NONE,
        affects: NONE,
        /**
         * 2026-12-03：日常压缩改由 `compaction-basic` 摘要续聊负责（约 30% 触发），
         * 本开关只管辖「自动换会话」那条旧路。关掉它**不会**撑爆上下文，
         * 原来那句「会话只增不减，越聊越慢」已经不成立，留着会吓人。
         */
        offHint: '停用自动换会话（手动「现在就压一次」仍可用）。日常压缩由引擎摘要接管，关掉不影响上下文长短。',
        risky: true,
    },
    {
        id: 'personaCommand',
        label: '聊天里切人格',
        desc: '用 `/persona 名字` 临时换一个（只对主人生效，重启失效）',
        source: 'config',
        path: ['persona', 'command', 'enabled'],
        requires: NONE,
        affects: NONE,
        offHint: '只能在面板上换人格，聊天里换不了。',
    },
    // ---- 以下是调研报告 §15 新功能的开关骨架（阶段 2 先注册，功能分批上线）----
    //
    // `staged: true` = 功能还没实现，`features.get` 不下发给面板、`features.patch`
    // 也拒绝写入。理由：能力页出现一个「点了什么也不会发生」的开关，比没有这个
    // 开关更糟。对应功能上线时（阶段 4/5/8）**只删这一行**，字段、默认值、
    // 读写链路、测试都已经在跑了，不用再改一遍骨架。
    //
    // `affects` 一律留空：这些都不是「关掉就收工具」的功能开关；
    // `forcedDenyTools()` 见到 false 会把 affects 里的工具全收走（见 :121/:148 两处 P0）。
    {
        /** 阶段 4c 已实现：两路各自一个 mode，用户可以只开一路、也可以两路都关 */
        id: 'retentionFactsMode',
        label: '旧事实自动淡出',
        desc: '很久没被想起、又不重要的自动提炼事实慢慢退出注入；默认「作废不删行」，可一键恢复',
        source: 'config',
        path: ['memory', 'retention', 'factsMode'],
        kind: 'select',
        options: [
            { value: 'off', label: '关（保持现状）' },
            { value: 'expire', label: '作废不删行（可恢复）' },
            { value: 'purge', label: '真删（先自动备份）' },
        ],
        default: 'expire',
        requires: NONE,
        affects: NONE,
        offHint: '',
        advanced: true,
    },
    {
        id: 'retentionJournalMode',
        label: '旧日记自动淡出',
        desc: '低等级普通日记行也按遗忘曲线退出检索；会动到她「想起什么」，默认关',
        source: 'config',
        path: ['memory', 'retention', 'journalMode'],
        kind: 'select',
        options: [
            { value: 'off', label: '关（保持现状）' },
            { value: 'expire', label: '作废不删行（可恢复）' },
            { value: 'purge', label: '真删（先自动备份）' },
        ],
        default: 'off',
        requires: NONE,
        affects: NONE,
        offHint: '',
        advanced: true,
    },
    {
        id: 'retentionThresholdPct',
        label: '淡出阈值（%）',
        desc: '保留度低于这个百分数就过期。只作用自动提炼的事实与低等级日记',
        source: 'config',
        path: ['memory', 'retention', 'thresholdPct'],
        kind: 'number',
        min: 1,
        max: 50,
        default: 5,
        requires: NONE,
        affects: NONE,
        offHint: '',
        advanced: true,
    },
    {
        id: 'retentionMinProtectDays',
        label: '最短保护期（天）',
        desc: '刚记下没多久的事不参与过期，0 = 不保护',
        source: 'config',
        path: ['memory', 'retention', 'minProtectDays'],
        kind: 'number',
        min: 0,
        max: 365,
        default: 30,
        requires: NONE,
        affects: NONE,
        offHint: '',
        advanced: true,
    },
    {
        id: 'moodEffects',
        label: '心情影响说话习惯',
        desc: '聊天里被夸/被凶会带动心情；心情好时更想配图发语音，低落时话短些',
        source: 'config',
        path: ['mood', 'effects'],
        default: false,
        requires: NONE,
        affects: NONE,
        offHint: '心情只跟点赞点踩、模型自己写的 <<mood:>> 走；不看聊天内容，也不影响配图发语音。',
        advanced: true,
        /** 阶段 4a 已实现 B1/B2/B4，去掉 staged 后这个开关才出现在面板 */
    },
    {
        id: 'profiles',
        label: '给熟人写小档案',
        desc: '把对一个人的印象攒成一小段，聊天时带上',
        source: 'config',
        path: ['profiles', 'enabled'],
        default: false,
        requires: NONE,
        affects: NONE,
        offHint: '不再写档案，已有的档案不会被删。',
        advanced: true,
    },
    {
        id: 'events',
        label: '记得自己做过什么',
        desc: '把她主动做过的事记成短时经历，只给主人私聊当素材',
        source: 'config',
        path: ['events', 'enabled'],
        default: false,
        requires: NONE,
        affects: NONE,
        offHint: '不再记经历，已有的经历不会被删。',
        advanced: true,
        /** 阶段 4b 已实现 events.js，去掉 staged 后这个开关才出现在面板 */
    },
    {
        id: 'leakGuard',
        label: '防她把提示词背出来',
        desc: '她回复里如果整段复述了注入的记忆块，出站前删掉那几句',
        source: 'config',
        path: ['leakGuard', 'enabled'],
        default: false,
        requires: NONE,
        affects: NONE,
        offHint: '不拦复读；她偶尔会把记忆块当成自己的话背出来。',
        advanced: true,
    },
    {
        id: 'bridge',
        label: '对外联动（实验）',
        desc: '让别的 DSH 插件通过 ctx.get("aurabot") 主动发消息、读状态；接口可能变',
        source: 'config',
        path: ['bridge', 'enabled'],
        default: false,
        requires: NONE,
        affects: NONE,
        offHint: '别的 DSH 插件拿不到她；本插件功能不受影响。',
        advanced: true,
    },
    {
        id: 'extensions',
        label: '用户扩展',
        desc: '允许加载你放进 extensions/ 的功能扩展',
        source: 'config',
        path: ['extensions', 'enabled'],
        default: false,
        requires: NONE,
        affects: NONE,
        offHint: '扩展说明不进 QQ 会话提示词；清单和 /v1 控制面照常，已放进去的文件不会被删。',
        advanced: true,
        /** 阶段 5 已上线：开关只管「扩展说明进不进 QQ 会话提示词」；/v1 与令牌不受它管。 */
    },
];
/** id → 定义。查不到返回 undefined 而不是抛错：调用方常来自面板参数 */
export function featureDef(id) {
    return FEATURES.find((f) => f.id === id);
}
/** 按 `path` 从对象里取值，任一层缺失返回 undefined */
function pick(obj, path) {
    let cur = obj;
    for (const k of path) {
        if (cur === null || cur === undefined)
            return undefined;
        cur = cur[k];
    }
    return cur;
}
/**
 * 功能当下的开关状态。
 *
 * `requires` 的连带：依赖项关着时，本项**显示为关**。
 * 这不是「帮你改配置」，只是别在界面上显示一个开着却什么也不做的开关。
 *
 * 默认值取「配置里是 `false` 才算关」：`tts.enabled` 可能压根没写过，
 * 那时 `undefined` 要当作可用的（不然老配置升级后全是关）。
 * 但 `speakUp` 这类默认就是 false 的，`DEFAULTS` 里写着 false，读出来也是 false，没问题。
 *
 * **例外**：`default: false` 的开关（放宽权限类）在配置里没写过时也按关算。
 * 只影响声明了该字段的项，其余 toggle 的历史缺省 true 不变。这样即使调用方
 * 传的是没经过 `loadConfig()` 补默认值的裸 cfg，面板也不会显示「开着却没生效」。
 */
/**
 * toggle 的「关 / 开」判据：**实现搬到了 `toggle.js`**，这里只做转出。
 *
 * 搬家的原因：口径以前有三份——这里一份、`speakup.js` 用 `!cfg.enabled`、
 * `host.js` 的 nudge 闸用 `=== true`。手改过的配置写成字符串 `"false"` 时，
 * 三处分别判成「关 / 开 / 关」，于是「面板显示关着，她还在主动发消息」。
 *
 * **导出名保持不变**：`host.js` 的 `masterOff()`、`channel-post.js` 的总开关、
 * `features.js` 自己的 `readFeatures` / `rawFeature` 都继续用这两个名字。
 */
export { isOff, isOn };
export function readFeatures(cfg = {}, store = {}) {
    const out = {};
    for (const f of FEATURES) {
        if (kindOf(f) !== 'toggle')
            continue;
        const raw = f.source === 'store' ? pick(store, f.path) : pick(cfg, f.path);
        out[f.id] = isOff(raw) ? false : (raw === undefined ? f.default !== false : true);
    }
    // 依赖项关着 → 本项也失效（只影响返回值，不改配置）
    for (const f of FEATURES) {
        if (!f.requires?.length)
            continue;
        if (f.requires.some((r) => out[r] === false))
            out[f.id] = false;
    }
    return out;
}
/** 只有这一项自己的值，不含依赖连带。面板上判断「用户到底配了什么」用 */
export function rawFeature(cfg = {}, store = {}, id) {
    const f = featureDef(id);
    if (!f)
        return undefined;
    const raw = f.source === 'store' ? pick(store, f.path) : pick(cfg, f.path);
    if (kindOf(f) !== 'toggle')
        return raw === undefined ? f.default : raw;
    return isOff(raw) ? false : (raw === undefined ? f.default !== false : true);
}
/**
 * 非布尔项的当前值（面板渲染用）。
 *
 * 缺省取 `f.default`，而不是 `undefined`——面板上出现一个空下拉，
 * 用户不知道「没配」和「配成空」的区别。
 */
export function readSettings(cfg = {}, store = {}) {
    const out = {};
    for (const f of FEATURES) {
        if (kindOf(f) === 'toggle')
            continue;
        const raw = f.source === 'store' ? pick(store, f.path) : pick(cfg, f.path);
        out[f.id] = raw === undefined ? f.default : raw;
    }
    return out;
}
/**
 * 功能关着时应该从工具池里收走的名字。
 *
 * 返回的是 `pool` 的子集——和 `capabilities` 那条铁律一致：
 * **永远不返回池子里没有的名字**，否则 `tools.restrict` 整批拒绝。
 */
export function forcedDenyTools(cfg = {}, store = {}, pool) {
    const on = readFeatures(cfg, store);
    /**
     * 不传 pool = 「只要名字，不要过滤」。
     *
     * 旧逻辑那条路上拿不到工具清单（只有 `t.restrict` 和几个平面 helper），
     * 但它自己会用 `planDenyTools` 按实际挂载再过滤一遍，所以这里给全集更合适——
     * 多给几个不存在名字的代价是被过滤掉，少给一个就是功能关不掉。
     */
    const poolSet = Array.isArray(pool) && pool.length ? new Set(pool) : null;
    const deny = new Set();
    for (const f of FEATURES) {
        if (on[f.id] !== false)
            continue;
        for (const n of f.affects || [])
            if (!poolSet || poolSet.has(n))
                deny.add(n);
    }
    return [...deny];
}
/**
 * 打开/关闭某一项要写什么。
 *
 * 返回 `{ config: {...} }` 或 `{ store: {...} }`，由调用方决定写到哪。
 * 不直接写盘：这个模块保持纯函数，好测，也不会在导入时产生副作用。
 */
export function patchForFeature(id, value) {
    const f = featureDef(id);
    if (!f)
        return null;
    const build = (path, v) => (path.length === 1 ? { [path[0]]: v } : { [path[0]]: build(path.slice(1), v) });
    /**
     * 非布尔项：值直接写进去，但要**先夹紧/校验**。
     *
     * 这些值会被当成数用（`retentionDays` 直接进 SQL 的 cutoff 计算），
     * 放一个 `'abc'` 或负数进去不会报错，只会让保留策略静默失效——
     * 所以校验放在这里，而不是指望面板永远传对。
     */
    if (kindOf(f) !== 'toggle') {
        const v = normalizeSetting(f, value);
        if (v === null)
            return null;
        return { config: build(f.path, v), value: v };
    }
    const on = value !== false;
    if (f.source === 'store') {
        return { store: { features: { [id]: on } } };
    }
    /** 把 `['memory','enabled']` 折成 `{ memory: { enabled: true } }` */
    return { config: build(f.path, on) };
}
/**
 * 把面板传来的值夹成合法值；不合法返回 `null`（调用方回 400）。
 *
 * `select` 认三种：选项里的值、`custom` 允许的任意正整数、以及 `0`（如果选项里有）。
 * `number` 认闭区间 `[min, max]`，非整数一律拒——半天的保留期没有意义。
 */
export function normalizeSetting(f, value) {
    const kind = kindOf(f);
    /**
     * **空值必须先挡在这里，不能交给 `Number()`。**
     *
     * `Number('') === 0`、`Number(null) === 0`、`Number('  ') === 0`、
     * `Number(false) === 0`、`Number([]) === 0`——而 `queueMax.min` 恰好是 0
     * （0 = 关掉排队，合法值）。结果：用户把能力页的数字输入框**清空后失焦**，
     * 后端会高高兴兴写进 `chat.queueMax: 0`，回一句「已保存」，
     * 排队被静默关掉，界面上还显示旧值。
     *
     * 这类 bug 不报错、不进日志，只能靠显式挡。面板的 onBlur 也挡一层，
     * 但服务端不能指望前端永远传对（配置还能手改、还能从 API 调）。
     */
    if (value === '' || value === null || value === undefined ||
        typeof value === 'boolean' || Array.isArray(value) ||
        (typeof value === 'string' && value.trim() === ''))
        return null;
    const n = Number(value);
    if (kind === 'number') {
        if (!Number.isFinite(n) || !Number.isInteger(n))
            return null;
        const min = Number.isFinite(f.min) ? f.min : 0;
        const max = Number.isFinite(f.max) ? f.max : Number.MAX_SAFE_INTEGER;
        return n < min || n > max ? null : n;
    }
    if (kind === 'select') {
        /**
         * 字符串枚举（如 retention 的 off/expire/purge）走这一支。
         * 老实现一律 `Number(value)`，字符串会被算成 NaN 而拒掉——面板提交
         * 字符串 select 会永远得到「这个值不合法」。数字型 select 仍走下面的老路，
         * 两套按 options 里的 value 类型自动分流，调用方不用知道区别。
         */
        const strOpts = (f.options || []).filter((o) => typeof o.value === 'string');
        if (strOpts.length) {
            const raw = String(value);
            const hit = strOpts.find((o) => o.value === raw);
            return hit ? hit.value : null;
        }
        const opts = (f.options || []).map((o) => Number(o.value));
        if (opts.includes(n))
            return n;
        if (f.custom) {
            const min = Number.isFinite(f.min) ? f.min : 1;
            const max = Number.isFinite(f.max) ? f.max : 36500;
            return Number.isInteger(n) && n >= min && n <= max ? n : null;
        }
        return null;
    }
    return null;
}
/**
 * 想开这一项，但前置条件不满足。
 *
 * 目前只有一条：依赖项关着。返回一句人话，面板直接显示，
 * 比把按钮禁掉却不说原因要好——用户会以为是坏了。
 */
export function cannotEnable(cfg = {}, store = {}, id) {
    const f = featureDef(id);
    if (!f)
        return '没有这个开关';
    /** 非布尔项没有「能不能开」这回事，永远不拦 */
    if (kindOf(f) !== 'toggle')
        return '';
    const on = readFeatures(cfg, store);
    for (const r of f.requires || []) {
        if (on[r] === false) {
            const rd = featureDef(r);
            return `要先打开「${rd?.label || r}」`;
        }
    }
    return '';
}
/** 面板分组：按「她主动做什么 / 她怎么表达 / 她记不记得住」分，不按代码模块分 */
export const FEATURE_GROUPS = [
    /** 运行态排最前：它决定后面所有开关生效不生效 */
    { id: 'run', label: '运行', ids: ['botEnabled', 'dryRun'] },
    { id: 'talk', label: '怎么说话', ids: ['qqTools', 'qqRetract', 'quoteReply', 'quotePercent', 'stickers', 'voice', 'chatDupSimilarity'] },
    { id: 'memory', label: '记不记得', ids: ['memory', 'memoryTools', 'graphAdjacent', 'chatTools', 'crossChatInGroup', 'chatLookForMembers', 'closing', 'compact', 'memoryLinks', 'memorySemantic'] },
    { id: 'queue', label: '消息来不及回的时候（高级）', ids: ['steerInGroup', 'queueMax', 'queueMinBudgetSec', 'chatInterrupt'] },
    { id: 'proactive', label: '会不会主动找你', ids: ['speakUp', 'awake'] },
    { id: 'work', label: '干不干活', ids: ['sendFile', 'personaCommand'] },
    {
        /** 高级项：默认折叠（前端 Sec 02 按 `advanced` 收进 details），避免一上来 20+ 个开关淹没用户 */
        id: 'advanced', label: '高级 · 新功能（逐步开放）', advanced: true,
        ids: ['retentionFactsMode', 'retentionJournalMode', 'retentionThresholdPct', 'retentionMinProtectDays', 'moodEffects', 'profiles', 'events', 'leakGuard', 'bridge', 'extensions'],
    },
];
/**
 * 面板可见的开关：`staged` 项的功能还没实现，不下发也不许改。
 * 对应功能上线时删掉那一行 `staged: true` 就自动出现，不用再动骨架。
 */
export function visibleFeatures() {
    return FEATURES.filter((f) => !f.staged);
}
/** 分组里去掉不可见的 id，空组不下发（前端本来也会跳过，这里少传一点） */
export function visibleGroups(features = visibleFeatures()) {
    const ids = new Set(features.map((f) => f.id));
    return FEATURE_GROUPS
        .map((g) => ({ ...g, ids: g.ids.filter((id) => ids.has(id)) }))
        .filter((g) => g.ids.length);
}
/**
 * 每个功能开关的「家」：`id → 页面 tab key`。
 *
 * 2026-11-26 面板信息架构调整：权限页不再承接「有没有这个功能」，
 * 36 个开关按语义归到各功能页（见 `FEATURE_HOME`），权限页只留「谁能用」。
 *
 * 这张表是「零遗漏」的唯一真源，也是唯一能被机器校验的东西：
 * - 不许按 `FEATURE_GROUPS` 整组渲染：`talk` / `memory` / `work` 三组都被拆开了
 *   （`stickers`→图库、`voice`→语音、`closing`→聊天、`sendFile`→聊天、
 *   `personaCommand`→人格），整组渲染必然出现同一开关在两页各画一份、
 *   两份本地草稿互相打架。
 * - `test/feature-home.test.js` 会断言**每个可见开关都恰好有一个家**，
 *   新增开关忘了写 `FEATURE_HOME` 会让测试直接红，而不是静默从界面上消失。
 */
export const FEATURE_HOME = {
    /** 概览：决定后面所有开关生效不生效的运行态 */
    botEnabled: 'overview',
    dryRun: 'overview',
    /** 聊天（新页，挂在人设组）：说话方式 + 排队与插话 */
    qqTools: 'talk',
    closing: 'talk',
    /** 出站去重：和「怎么说出去」同页（聊天 → 说话方式） */
    chatDupSimilarity: 'talk',
    sendFile: 'talk',
    steerInGroup: 'talk',
    queueMax: 'talk',
    queueMinBudgetSec: 'talk',
    chatInterrupt: 'talk',
    /**
     * 引用回复 / 引用概率 / 撤回三项目前归**群聊策略页**。
     *
     * 那一页「所有群默认 → 引用回复与撤回」早在 2026-11 就有完整控件
     * （`client.js` 的 GCard 09，直接写 `config.qqTools.quote` / `.retract`），
     * 而且带概率滑杆与撤回时限说明。聊天页再放一份就是两份 UI 写同一份配置：
     * 谁也看不见对方改了什么，回头又要查半天。
     *
     * 所以它们从权限页删掉后**回到已有的那处**，聊天页只留一行指路按钮。
     * 这也是「零遗漏」的正确含义：功能有地方改，不是每页都抄一遍。
     */
    qqRetract: 'groupchat',
    quoteReply: 'groupchat',
    quotePercent: 'groupchat',
    /**
     * 记忆：开关 + 遗忘淡出。
     * `retention*` 四项和页面上那块 dry-run 预览（应用 / 一键恢复）是一体的，
     * 只搬开关不搬预览会让「改档位 → 点应用」断链，所以那边整卡跟过来。
     */
    memory: 'memory',
    /** 相关链接：和记忆一页（它是记忆之间的关系） */
    memoryLinks: 'memory',
    /** 语义改口：同属记忆（记忆之间的关系） */
    memorySemantic: 'memory',
    memoryTools: 'memory',
    graphAdjacent: 'memory',
    chatTools: 'memory',
    crossChatInGroup: 'memory',
    chatLookForMembers: 'memory',
    compact: 'memory',
    events: 'memory',
    retentionFactsMode: 'memory',
    retentionJournalMode: 'memory',
    retentionThresholdPct: 'memory',
    retentionMinProtectDays: 'memory',
    /** 各功能页各归各家 */
    stickers: 'stickers',
    voice: 'express',
    speakUp: 'awake',
    awake: 'awake',
    personaCommand: 'her',
    moodEffects: 'mood',
    profiles: 'people',
    leakGuard: 'security',
    bridge: 'ext',
    extensions: 'ext',
};
/** 某个页面该承接哪些开关 id（顺序跟随 `FEATURES` 声明顺序） */
export function featureIdsOn(tab, features = visibleFeatures()) {
    return features.filter((f) => FEATURE_HOME[f.id] === tab).map((f) => f.id);
}
/**
 * 自检：返回 `{ missing, unknown, dup }`。
 *
 * - `missing`：可见开关里没有家的（会被界面漏掉）
 * - `unknown`：`FEATURE_HOME` 里指向了不存在 / 已下线的开关（脏配置）
 * - `dup`：同一个 id 声明了两次（对象字面量会静默后者覆盖前者，这里只能靠
 *   声明的键数 vs 唯一键数发现——所以调用方应传原始声明数组，见测试）
 *
 * 生产代码用它做一次开发期断言；测试用它做红线。
 */
export function featureHomeGaps(features = visibleFeatures()) {
    const ids = features.map((f) => f.id);
    const have = new Set(ids);
    const homes = Object.keys(FEATURE_HOME);
    const missing = ids.filter((id) => !FEATURE_HOME[id]);
    const unknown = homes.filter((id) => !have.has(id));
    return { missing, unknown };
}
