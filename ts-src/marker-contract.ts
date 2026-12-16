/**
 * 内置标记契约（order 900 的兜底正文）。
 *
 * ## 为什么需要这份东西
 *
 * 标记（`<<remember:>>` / `<<skip>>` …）的语法一直由**调用方**通过
 * `payload.system` 传进来（ai-chat 插件转发的那份）。纯 dsh-roost 部署
 * （直连框架、或扩展自己 `/v1/message` 投消息）时 `payload.system` 是空的，
 * 模型**完全不知道有标记可用**——于是「记住了」只写在话里、不落盘，
 * 不想回话时硬憋出一句，图库/语音那几段教了写法却和 `<<…>>` 家族对不上。
 *
 * 所以宿主自己存一份最小契约：调用方给了 system 就用它的（那份更全、且
 * 和它的解析侧配套），没给才注入这份。
 *
 * ## 只写「别处没写」的
 *
 * 图库（901）、卡片 / 语音（900 后面紧跟的两段）、发言方式（907）都已有
 * 专门段落。这里再写一遍只会让模型在两份措辞之间犹豫——实测过：同一段
 * system 里「写完整路径」和「只写序号」并存时，选哪个全看运气。
 *
 * ## 028：按会话能力裁剪
 *
 * 2026-12-11 之前这里是一整条常量：不管这一轮能不能执行都教给模型，于是
 * 群里教 `<<mood:>>`（写了会被 `apply-markers` 静默摘掉）、频道里教
 * `<<button:>>` / `<<quote:>>`（通道没有按钮回传与引用能力）、工具没挂上
 * 时教 `<<retract>>`。**教了做不到** 比不教更糟：模型会照着写，然后发现
 * 没反应，再写，再没反应。
 *
 * 现在正文拆成带能力标签的行（`MARKER_LINES`），由 `markerCaps()` 按**运行态**
 * 算这一轮支持哪些，`pickMarkerContract()` 只拼该拼的。判据一律取运行态
 * （会话 kind / 本轮注册工具 / 主人档 / 框架是否连上），**不维护平台能力表**
 * ——那张表一定会过期。
 */

/**
 * 每行的能力标签。
 *
 * 标签只决定「给不给」，不决定「怎么写」：`text` 一个字都别改。
 * `cont` / `after` 只为一处字节兼容存在——`remember-here` 在 1.4.13 的契约里
 * 是**续在** `remember` 那一行末尾的（`…（所有会话都记得）；只想在这个群记得：…`）。
 * 两条都在时按旧写法接上，只有它自己时才单独成行（前面补 `· `）。
 */
export type MarkerLine = {
  /** 能力标签，`markerCaps()` 返回的集合按它过滤 */
  cap: string;
  /** 整行文本（含行首 `· `），原样搬，不改措辞 */
  text: string;
  /** 与上一行合并时的写法（不带行首 `· `） */
  cont?: string;
  /** `cont` 要接在哪个标签的行后面 */
  after?: string;
  /**
   * 按**配置现算**的文案（只有好感度这一行用）。
   *
   * `text` 是默认值版本：`MARKER_CONTRACT` 在模块加载时用它拼死；
   * `pickMarkerContract` 拿到 `vars` 时改用这个函数——幅度、判定口径都是
   * 用户可改的，写死在常量里等于「面板改了、模型看到的还是旧值」。
   */
  render?: (vars: any) => string;
};

/**
 * 好感度那一段的文案拼装。
 *
 * 为什么要费这个劲（044 第一件必须修的事）：043 只做了注入（`好感 62（友善）`），
 * **没有一句教过模型可以写 `<<affinity: …>>`**。链路全通、模型不写，等于功能
 * 不存在——这和 `<<mood:>>` 曾经「能解析但没人教写法」是同一个病。
 *
 * 三段结构（写法 / 正例反例 / 判定口径）：
 *   · 写法必须连**幅度**一起给，否则模型一定往 +10 上写；
 *   · 正例给**完整标签**，治「记得有这功能、忘了怎么写」；
 *   · 反例点明两种最常见的写歪（超幅度 / 乱点名）；
 *   · 判定口径按 `mode` 换，三档共用前两段。
 */
const AFFINITY_GALGAME = '判定偏包容：把善意往好里解释，玩笑、调侃不扣分，除非明显冒犯。';
const AFFINITY_REALISTIC = '判定有边界：刷屏、反复求夸不涨分；辱骂、探隐私、反复质问这类越界立刻扣。';

function affinityLine(vars: any): string {
  const a = vars?.affinity && typeof vars.affinity === 'object' ? vars.affinity : {};
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  const upMin = num(a.upMin, 1);
  const upMax = num(a.upMax, 3);
  const downMin = num(a.downMin, 1);
  const downMax = num(a.downMax, 5);
  const custom = String(a.customPrompt ?? '').trim();
  const mode = String(a.mode ?? '').trim();
  /**
   * `custom` 为空必须回退 galgame：留一段空判定，模型就只能自己编口径，
   * 而「自己编」在好感度这件事上等于随机扣分。
   */
  const judge = mode === 'realistic'
    ? AFFINITY_REALISTIC
    : (mode === 'custom' && custom ? custom : AFFINITY_GALGAME);
  return '· 想改某个人的好感（只有态度真的变了才写，不是每句都写）：`<<affinity: +2 被夸了>>`；'
    + '也可以点名，但名字必须是本轮说话人或被 @ 的人：`<<affinity: 小李 +3 帮了大忙>>`。'
    + `幅度：往上 +${upMin}～+${upMax}，往下 -${downMin}～-${downMax}`
    + '（往下比往上大，明显冒犯才大扣；超幅度会被夹到上限）。'
    + '正例：`<<affinity: +2 被夸了>>`、`<<affinity: 小李 +3 帮了大忙>>`、`<<affinity: -2 说话有点冲>>`。'
    + '反例：`<<affinity: +10 超喜欢>>`（超建议幅度）、'
    + '`<<affinity: 群里那位 +2>>`（名字必须是本轮说话人或被 @ 的人，认不准整条忽略）。'
    + `${judge}`;
}

/** 默认值版本（`MARKER_CONTRACT` 用）；与 `render({})` 逐字节相同 */
const AFFINITY_LINE_DEFAULT = affinityLine({});


/** 正文各行。结尾那句**单独留**：`<<pick:>>` 要插在它前面 */
export const MARKER_LINES: MarkerLine[] = [
  { cap: 'core', text: '· 不想接这句、或者没什么可说的：只写 `<<skip>>`，别写别的。这是正常结局，不是失败。' },
  { cap: 'core', text: '· 想让这个群安静一阵：`<<silence: 2h>>`（时长写 `30m` / `2h` / `1d`）。' },
  /**
   * U34：新消息可打断当前轮（默认可打断）。模型只在即将做耗时的多步任务时
   * 自标 `<interruptible value="false"/>` 把这一轮锁成不可打断——所以文案
   * 必须强调「在决定做的那一步就写」，等到工具跑起来再写来不及。
   * `apply-markers` 已在出站统一摘掉该标签（批 1），不会发给对方。
   */
  {
    cap: 'interrupt',
    text: '· 接下来要做需要较长时间的多步任务（跑命令、翻很多资料、批量处理）时，在**决定做的那一步**就写 `<interruptible value="false"/>` 把这一轮标成不可打断；普通回答不用写，默认可以被新消息打断。这个标签不会发给对方。',
  },
  /**
   * `remember` 与 `replace` / `forget` 同属「全局事实写入」，`apply-markers.js`
   * 对三者是**同一个闸门**：`canWriteFacts`（`bucket === 'owner'`）不满足就
   * `denyFact()` 静默摘掉。所以三者共用一个 `memory` 标签，要教一起教。
   */
  { cap: 'memory', text: '· 要记住一件以后都用得上的事：`<<remember: 内容>>`（所有会话都记得）；' },
  {
    cap: 'memoryHere',
    text: '· 只想在这个群记得：`<<remember-here: 内容>>`。',
    /** 与 `remember` 同时出现时接在它后面，保持 1.4.13 的逐字节输出 */
    cont: '只想在这个群记得：`<<remember-here: 内容>>`。',
    after: 'memory',
  },
  { cap: 'memory', text: '· 要纠正之前记错的说法：`<<replace: 旧说法 | 新说法>>`。' },
  { cap: 'memory', text: '· 要忘掉某件事：`<<forget: 内容>>`。' },
  { cap: 'persona', text: '· 想在这个群里换一种说话方式：`<<persona: 一两句人设>>`；要清掉这个群的记忆和人设：`<<clear>>`。' },
  /**
   * 心情：`apply-markers.js` 一直在解析它，`host.js` 的注释也写着「模型只要把
   * `<<mood:>>` 写进 qq_send」——但从来没有任何一段教过写法，等于能力不存在。
   *
   * 两个必须写清的点：
   *   · **只有主人说话那一轮才算**（`canWriteFacts` 硬判），群里写了会被静默摘掉，
   *     不写这句模型会在群友面前反复用它；
   *   · 取值范围照 `mood.js` 的 clamp（valence -1~1，另外两个 0~1），
   *     写 `valence=5` 不会报错、只会被夹到 1，模型以为「特别高兴」生效了。
   */
  {
    cap: 'mood',
    text: '· 心情变了（被夸、被凶、聊得开心或不开心）：`<<mood: valence=-0.5 reason=被凶了>>`——'
      + 'valence 是情绪好坏（-1～1），energy 是精力、sociability 是想不想说话（都是 0～1），reason 一句话说明。'
      + '只有跟主人说话时才算数；不想变就不写，别硬凑。',
  },
  { cap: 'close', text: '· 这段对话告一段落：`<<close: 收在哪 | 下次怎么接>>`（给自己看的备忘，不发给对方）。' },
  /**
   * 2026-11-28：一批攒了好几句时，自动引用固定挂末条会「回 A 却引用 B」。
   * 现在模型按本轮消息前的 `#N` 选；序号必须真出现在眼前，编的不认。
   */
  {
    cap: 'quote',
    text: '· 要引用本轮某句再回：`<<quote: #序号>>`（序号就是那几句前面的 #1、#2）；'
      + '只写 `<<quote>>` 引用刚发来的那条；本轮没有这个序号就别写，不要猜。',
  },
  { cap: 'retract', text: '· 想撤回自己刚发的那条：`<<retract>>`（只能在发下一条时一起用）。' },
  /**
   * 按钮：`outbound-actions.js` 的 `<<button:>>` 是 type:2 指令型——点下去
   * **data 会当成一条用户消息发出来**，走 message 通道，不依赖框架的交互事件，
   * 所以可以无条件教。措辞必须把这个语义说清楚，否则模型会把「按钮文字」
   * 和「点击后发出的话」写反。
   */
  {
    cap: 'button',
    text: '· 想让对方点一下就替他说一句话：`<<button: 按钮上显示的字|点下去会发出的那句话>>`'
      + '（一条消息最多 4 个）。点下去那句话算他说，所以右侧要写成他会说的话。',
  },
  /**
   * 好感度（B1b / 044）：**这一行是 043 漏掉的那一半**。
   *
   * 043 只做了「注入当前好感」，契约里 0 处提及 `affinity`——模型不知道能写，
   * 于是 `affinity.json` 永远是空的。文案见 `affinityLine()`：写法 / 幅度 /
   * 3 条正例 / 2 条反例 / 判定口径，其中幅度与口径**现读配置**。
   */
  { cap: 'affinity', text: AFFINITY_LINE_DEFAULT, render: affinityLine },
];

/**
 * 正文第一句（说明「标记会被摘掉、别解释」）。
 *
 * 它不属于任何可选标签：**任何裁剪结果都带它**。少了这句，模型会把
 * `<<skip>>` 之类的写法当成对话内容讲给对方听。
 */
const CONTRACT_HEAD = '【回复里的标记】下面这些写在回复里的标记，宿主会执行并从消息里摘掉，对方看不到；不要向对方解释它们。';

/** 收尾那句。单独放，`<<pick:>>` 要插在它前面 */
const CONTRACT_TAIL = '这些标记要单独写清楚，别套在句子里，也别写进代码块。';

/** 全部标签。全能力拼接与「旧行为」都用它，与 `MARKER_LINES` 永远同源 */
const ALL_CAPS = new Set(MARKER_LINES.map((l) => l.cap));

/**
 * 按标签集合拼正文（不含首句与收尾句）。
 *
 * 纯函数：不读配置、不碰运行态，标签为 `null` 时才由调用方走全量分支。
 * `cont` 只在「上一行是它的 `after`」时使用——见 `MarkerLine` 的说明。
 *
 * `vars` 只影响带 `render` 的行：不给就用 `text`（默认值），
 * 于是 `MARKER_CONTRACT` 与「运行时没传配置」两条路都保持旧输出。
 */
function buildBody(caps: Set<string>, vars?: any): string {
  const out: string[] = [];
  let prev = '';
  for (const l of MARKER_LINES) {
    if (!caps.has(l.cap)) continue;
    const line = l.render && vars ? l.render(vars) : l.text;
    if (l.cont && l.after && prev === l.after && out.length) {
      out[out.length - 1] += l.cont;
    } else {
      out.push(line);
    }
    prev = l.cap;
  }
  return out.join('\n');
}

/** 这些标记会被宿主摘掉，不会出现在对方看到的消息里。全能力 = 1.4.13 的输出 */
export const MARKER_CONTRACT = `${CONTRACT_HEAD}\n\n${buildBody(ALL_CAPS)}\n\n${CONTRACT_TAIL}`;

/**
 * `<<pick:>>` 单独一行，**只在框架交互通道连上时追加**。
 *
 * 它是 type:1 回调型：点击产生 `INTERACTION_CREATE`，要靠外接协议推回来
 * 才能结算（`pick-channel.js`）。纯直连部署没有这条回传，按钮点下去
 * 什么都不会发生——教了就是教一个死按钮，和仓库一贯的「教了就要做得到」
 * 相反。所以默认不写，由调用方按 `roost.connected` 决定。
 */
export const PICK_CONTRACT_LINE = '· 想给对方几个选项、选了就替你传回来：'
  + '`<<pick: 选项文字|值>>`（同一组点一个，其余变灰）。';

/** `markerCaps()` 的入参。全部取自运行态，缺省即「不知道」→ 按最保守处理 */
export type MarkerCapInput = {
  /** 会话类型：`c2c` / `dm` / `group` / `guild`（`host.ts` 传 `scene.kind`） */
  kind?: string;
  /**
   * 本轮**能用**的工具名；`null` / 缺省 = 读不到，按「都有」处理（与旧行为一致）。
   * 调用方应先用 `usableToolNames()` 扣掉本轮 deny，别直接传 `registeredToolNames()`。
   */
  tools?: Set<string> | string[] | null;
  /** 框架交互通道是否连上（`<<pick:>>` 的回传靠它） */
  connected?: boolean;
  /** 这一轮是不是主人档（`bucket === 'owner'`，与 `apply-markers` 的闸门同一判据） */
  canWriteFacts?: boolean;
  /**
   * 好感度功能是否开着（`config.affinity.enabled !== false`）。
   *
   * 判据**不用 `inject`**：`inject` 只管提示词里那行「好感 62（友善）」，
   * 关了注入照样能记分（主人只是不想让她把分数看到）。功能整体关掉才不教。
   *
   * 缺省按**开**处理：与 `tools: null`（读不到就当都有）同一套保守口径——
   * 传漏了这个字段的调用方不该突然少教一条。
   */
  affinityOn?: boolean;
  /**
   * 新消息打断功能是否开着（`config.chat.interrupt.enabled !== false`，经
   * `isOff` 口径）。关掉后不教 `<interruptible>`（宿主不再按它打断，教了
   * 做不到就违背「教了就要做得到」）。缺省按**开**处理——`test/marker-caps.test.js`
   * 的防漂移守卫在缺省入参下要求每个 `MARKER_LINES` 的 cap 都被认领。
   */
  interruptOn?: boolean;
};

/**
 * 从注册清单里扣掉**本轮被收走**的工具。
 *
 * 为什么需要这一步：`registeredToolNames()` 读的是 `agent.ctx.tools.schemas()`，
 * 那是**注册清单**，看不到 `restrict({ deny })` 的调用期掩码（见
 * `qq-tool-state.ts:22-24`）。追问轮 `noTools` 收走 `qq_retract` 之后，注册清单
 * 照旧报它，900 段就照旧教 `<<retract>>`——又一例「教了做不到」。
 *
 * 权威来源是 `qqToolRegistry.deniedOf(agent)`，它返回 `Set<string> | undefined`
 * （`qq-tool-state.ts:365-366`）。这里只做集合差，不读运行态、不碰配置，方便单测。
 *
 * `reg` 为 `null`（读不到注册清单）时原样返回 `null`：沿用「不知道就当都有」的
 * 旧行为，宁可多教也不静默少教。`denied` 为空同样直接返回 `reg`，不复制集合。
 *
 * @param {Set<string>|string[]|null} reg 注册清单（`registeredToolNames()` 的返回）
 * @param {Set<string>|null} [denied] 本轮被收走的工具名（`deniedOf()` 的返回）
 * @returns {Set<string>|string[]|null} 这一轮真正能用的工具名
 */
export function usableToolNames(
  reg: Set<string> | string[] | null,
  denied?: Set<string> | null,
): Set<string> | string[] | null {
  if (!reg) return reg;
  if (!denied || denied.size === 0) return reg;
  const keep = (n: string) => !denied.has(n);
  return reg instanceof Set ? new Set([...reg].filter(keep)) : reg.filter(keep);
}

/**
 * 算这一轮该教哪些能力。
 *
 * 只认运行态，不查平台能力表——那张表会过期，而过期在这里的后果是
 * 「教了一条点不动的」。判据逐条对应解析侧的真实现：
 *
 * | 标签 | 判据 | 依据 |
 * |---|---|---|
 * | `core` / `persona` | 永远 | 任何会话都执行 |
 * | `memory` / `memoryHere` / `mood` | `canWriteFacts` | `apply-markers.js` 的 `denyFact()` |
 * | `close` | 私聊 | 群里的「告一段落」没有承接方 |
 * | `quote` / `button` | 非频道 | 频道通道没有引用与按钮回传 |
 * | `retract` | 非频道且工具在 | `qq_retract` 没挂上就点不动 |
 * | `affinity` | `affinityOn`（`config.affinity.enabled !== false`） | 功能关着记不了分 |
 *
 * `pick` 不在这里：它由 `picks` 参数单独控制（同一份 `connected` 判据）。
 *
 * @returns {Set<string>} 标签集合，直接喂 `pickMarkerContract({ caps })`
 */
export function markerCaps({
  kind = '', tools = null, connected = false, canWriteFacts = false, affinityOn = true, interruptOn = true,
}: MarkerCapInput = {}) {
  const has = (n: string) => !tools || (tools instanceof Set ? tools.has(n) : tools.includes(n));
  const k = String(kind || '').trim().toLowerCase();
  const isPrivate = k === 'c2c' || k === 'dm';
  /** `guild` 与 `channel` 都算频道（`normalizeKind` 实际只产 `guild`，宁严不松） */
  const isGuild = k === 'guild' || k === 'channel';
  const caps = new Set(['core', 'persona']);
  /**
   * 好感度（044）在**任何会话**都能写：群里记分与私聊记分是同一套数据，
   * 而「关掉功能仍要剥离标签」由 `apply-markers` 保证，与教不教无关。
   */
  if (affinityOn) caps.add('affinity');
  /**
   * U34：新消息打断总开关关着时不教 `<interruptible>`；缺省按开（与
   * `affinityOn` 同一套保守口径：漏传的调用方不该突然少教一条）。
   */
  if (interruptOn) caps.add('interrupt');
  /**
   * `remember-here` 与 `remember` / `replace` / `forget` 在解析侧是**同一道闸门**
   * （`apply-markers.ts:60` 的 `if (!canWriteFacts) return denyFact('remember-here')`），
   * 所以必须同进同出。028 把它留在「永远」那一组，等于群里教一句写了会被静默
   * 摘掉的标记——正是 028 要消灭的「教了做不到」。034 补上。
   */
  if (canWriteFacts) {
    caps.add('memory');
    caps.add('memoryHere');
    caps.add('mood');
  }
  if (isPrivate) caps.add('close');
  /**
   * 频道里 `quote` / `button` 点了不会有回传，`retract` 也没有对应能力
   * （`CHANNEL_QQ_FALLBACK` 只列 `retractChannelMessage` / `retractDmMessage`，
   * 不是 `qq_retract` 走的那条）。工具清单在频道里照样报 `qq_retract`
   * （`capabilities.js` 的 admin/member 档都允许），所以这里必须**同时**看
   * 会话类型，只判工具会把「教了做不到」原样留下。
   */
  if (!isGuild) {
    caps.add('quote');
    caps.add('button');
    if (has('qq_retract')) caps.add('retract');
  }
  if (connected) caps.add('pick');
  return caps;
}

/** `pickMarkerContract()` 的选项 */
export type PickContractOpts = {
  /** 框架交互通道连上时补 `<<pick:>>` 那一行 */
  picks?: boolean;
  /** `markerCaps()` 的结果；缺省（`null`）走全量，与旧行为逐字节一致 */
  caps?: Set<string> | null;
  /** 配置 `marker.legacyContract`：强制回到全量，忽略 `caps` */
  legacy?: boolean;
  /**
   * 现算文案要用的配置（目前只有 `{ affinity: config.affinity }`）。
   *
   * 只影响带 `render` 的行；不给就是默认值版本。`legacy` 优先——
   * 那条路的意义就是「回到旧输出」，不允许再掺动态值。
   */
  vars?: any;
};

/**
 * 取 900 段要用的契约正文。
 *
 * 三条分支，优先级从高到低：
 *   1. 调用方给了 `payload.system` → **原样返回，一个字节都不裁**（那份和
 *      调用方的解析侧配套，我们不知道它教了什么、解析侧认什么）；
 *   2. `legacy` 或没给 `caps` → 全量常量（= 1.4.13 的输出，逐字节相同）；
 *   3. 否则按 `caps` 过滤行。
 *
 * @param {string} [callerSystem] 调用方（插件 / 扩展）通过 `payload.system` 给的正文
 * @returns {{text:string, source:'caller'|'builtin'}} `source` 只用于日志与排查
 */
export function pickMarkerContract(
  callerSystem: any,
  { picks = false, caps = null, legacy = false, vars = null }: PickContractOpts = {},
): { text: string; source: 'caller' | 'builtin' } {
  const base = String(callerSystem ?? '').trim();
  if (base) return { text: base, source: 'caller' };
  const body = !caps || legacy ? buildBody(ALL_CAPS) : buildBody(caps, vars);
  return {
    text: picks
      ? `${CONTRACT_HEAD}\n\n${body}\n${PICK_CONTRACT_LINE}\n\n${CONTRACT_TAIL}`
      : `${CONTRACT_HEAD}\n\n${body}\n\n${CONTRACT_TAIL}`,
    source: 'builtin',
  };
}
