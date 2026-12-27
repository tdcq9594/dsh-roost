/* ---------------- 设置 ---------------- */

const JSON_SECTIONS = [
  ['outboundPolicy', '出站策略', 'tier(pass/gate/broker) + activePolicy，决定扩展能不能直接私聊主人；主动搭话页有控件'],
  ['ext', '扩展配置', 'ext.purpose.*（目的引擎：enabled/carrier/pacing/nudge 等）与 ext.autotelic.*（自驱）都落这里；'
    + '这是唯一「原样保留」的段——写什么存什么，不会被裁剪掉。日常在「主动搭话」和「自驱引擎」页点，这里只给手改'],
  ['memory', '记忆', '日记寿命、注入条数、多少轮全量重注、记忆工具开关'],
  ['security', '安全防护', 'dangerousConfirm：删根目录/格式化/关机/下载后执行这类命令先在 QQ 里问一句「确认」，只放一次；ssrf：出站 URL 逐 IP 校验（默认拒内网），自建服务用 allowPrivate 或 allowHosts 显式放开'],
  ['mood', '心情', 'effects 打开后聊天里被夸/被凶会带动心情；halfLifeHours 是回中性半衰期、baseline 是衰减落点（心情页有控件）；日常在「权限」页的高级组里点'],
  ['offpeak', '错峰', 'mode self=谷时窗口+安静期（默认）；official=官方峰时（工作日 9–12/14–18 高峰，节假日与周末全天空闲，和账单档位同一份判据）；deferHeavy 开了才把压库/过期压缩限到谷时跑；holidays 可覆盖节假日表'],
  ['usage', '用量金额', '概览的「今日花费」只折算 pricing 里有的模型（内置 DeepSeek 官方价）；键是模型名子串，值是 peak/idle 两档的 元/百万 tokens，价格会过期以官网为准'],
  ['recall', '召回参数', '每路取几条/实体上限/每实体联想几条/三个注入预算（字）；默认就是原写死值，调坏了在记忆页点「恢复默认」；没有「最低相关度」——RRF 名次融合没有跨路可比的分数，那个旋钮调了也没反应'],
  ['backup', '备份', 'schedule：每天到点自动导 zip（hour 时刻、keep 留几份）；remote：先 AES-GCM 加密再推 Gitee 私有仓（推前硬校验 private）或 WebDAV，passphrase 没配拒推不推明文；maxBytes 是推送体积上限（备份页 05 有控件）'],
  ['events', '经历', 'enabled：记不记她主动做过的事（找过人、发过文件）。24 小时自动过期，只给主人私聊当素材；关着也能在「记忆」页查看和清空已有的'],
  ['profiles', '人物档案', 'enabled：要不要把对熟人的印象攒成一小段，聊天时带上。每天凌晨巩固时提炼、跨群共用，同一天里提示词不变；关着也能在「记忆」页查看和清空已有的'],
  ['stability', '人格稳定度', '只读观测（默认开）：按锚点与当前正文/补全/档案的差异算 0~100 稳定度，不进提示词；'
    + 'anchorAuto 首次读报告自动建 first-seen 锚点；maxEvents 事件环形上限；'
    + 'guard.mode 三档 off/warn/clamp（批 A 只记录事件，不改任何既有写入）'],
  ['affinity', '好感度', 'enabled：要不要记「她对每个人的好感度」（模型写 <<affinity: +3 原因>> 才动，独立 affinity.json，覆盖 200 人、超了按最久没互动淘汰）。inject：当前说话人那一轮提示词里带一行「好感 62（友善）」，关掉也照样记分。mode：判定口径（galgame 偏包容 / realistic 有边界 / custom 用 customPrompt 原文，空则回退 galgame）。decay：太久没互动慢慢掉分（mode linear 统一 / tiers 用 rules 分层；idleDays 多少天开始、step 每天掉多少、floor 掉到哪停住；只按整日走，重启不双扣，也不改 lastAt）。budget：全库总分上限，到顶后正向拒、负向照常（maxTotal 至少有「人数×10」的下限）。levels：九档可改，非法整份回退内置。initial/ownerInitial 是普通人/主人首次的起始分，min/max 是区间（越界在落盘前截断），upMin~downMax 是给模型的建议幅度，maxStep 是单条标签上限（解析层另有写死 ±15 的硬上限）。面板在「人物」页；衰减与档位的细项在设置页 05 高级配置'],
  ['compact', '上下文压缩', '自动换会话（默认关，日常交给引擎摘要）、开场带几条原话'],
  ['awake', '主动说话', '清醒时段、机会分门槛、群白名单（开着时 speakUp.prompt 会当额外要求一起给）'],
  ['wakeup', '互动召回', 'enabled 默认关。官方口径：用户主动说过话之后 30 天内，当天 / 1–3 天 / 3–7 天 / 7–30 天四个窗口各 1 条（共 4 条），超 30 天没额度；idleHours 是「多久没说话才召回」的额外门槛，默认 72 小时所以实际只命中后两档。和 speakUp 是两本账'],
  ['speakUp', '私聊排期', '主人 openid、间隔/免打扰/每日上限、followUps（说几次没回就不再追）'],
  ['extProactive', '扩展主动消息', '扩展只投递素材，措辞、门闸、额度、审批都在宿主。enabled 默认开；maxPerDay 是这条通道自己的每日额度（和 speakUp 两本账）；approval 开了群分享要主人回「发 1」或去面板点批准；allowGroup 关掉后素材只能发私聊'],
  ['shareAppid', '手填的机器人 AppID', '「加机器人进频道」那条链接只由 appid 拼成。'
    + '正常情况下从框架读；读不到（外接协议断开 / 框架配置没填）时可以在这里填一次，'
    + '面板「频道总览 → 01」也能直接填'],
  ['ownerAliases', '主人的其他渠道 id', '同一个人的 id 在群/私聊（openid）和频道（author.id）是两套标识，'
    + '框架 owners 只认一种，所以主人在频道里会被算成普通成员。这里登记的 id 命中就按主人算（只影响本插件）；'
    + '面板「群与频道 → 频道总览 → 我在频道里是谁」可以直接点选，不用手填'],
  ['channelPost', '频道发帖', 'enabled：允不允许发；guildId / channelId 是目标频道与论坛版块（面板「发帖」页选）；'
    + 'timesPerDay / windowStart / windowEnd / minGapMinutes 是每天几篇与排期；minChars / maxChars 是正文字数；'
    + 'dryRun 试运行（默认开，只记账不外发）；allowTools 允不允许她在对话里自己发；askFirst 每次发前要不要先点头'],
  ['closing', '收尾', '对话冷掉前自己补一句：多久算冷（coolMinutes）、盯几个会话（maxChats）、记录留几天（ttlDays）'],
  ['leakGuard', '防复读', 'enabled：她回复里整段复述了注入的记忆块，出站前删掉那几句。默认关，日常在「权限」页高级组里点'],
  ['bridge', '对外联动（实验）', 'enabled：让别的 DSH 插件通过 ctx.get("aurabot") 主动发消息、读状态；接口可能变，默认关'],
  ['autotelic', '自驱引擎（实验）', '默认全关。enabled 开了她才会有自己的时间；allowAct 决定能不能动手（关着只能想）；'
    + 'maxPerDay 一天最多推进几次、failLimit 连续失败几次自动卡住、stuckHours 卡多久；'
    + 'heartbeatMin 是自动心跳间隔（0 = 只能手动点）；seeds 是她可以琢磨的方向，空就不立项。'
    + '所有动作都进 autotelic-ledger.jsonl 的哈希链账本，面板能看链完整性和断在第几条'],
  ['commands', '聊天命令', 'enabled：把 /model、/dstatus 这些基础指令注册到 roost 侧，群里直接发就能用（要框架 1.2.0 以上；老的会被忽略）。'
    + 'disabled 按英文命令名单条关（model / silent / reset…），中文别名跟着主名一起关。改完要重连一次才重新上报'],
  ['model', '模型', '三层回退：byChat[chatId] > byKind.c2c / byKind.group > default > DSH 全局默认模型。'
    + 'default 是「所有聊天都用它」（面板「聊天用的模型」那张卡）。'
    + 'effort 是全局思考强度（off / minimal / low / medium / high / xhigh / max，空 = 不传）：哪一级显式写了 reasoningEffort 就以它为准。'
    + '真正下传前会先问 DSH 这个模型支持哪几档，不支持就不传，避免整轮直接报错'],
  ['persona', '人格', '当前用哪个人格、按群指定；换人格去「人格」页点「用这个」'
    + '（name / text 是 0.10.0 之前的旧字段，只在人格文件读不出正文时才兜底）'],
  ['selfExpression', '她自己的资料', 'menu / sign / name / avatar 四段的 enabled（工具注册不注册）与 cooldownMin'
    + '（两次写至少隔几分钟，0 = 完全不限——这里不设默认值，也不编平台次数）；'
    + 'sign / name / avatar 另有 confirm（改前私聊问一句，点「确认改」按钮才执行）与 unattended'
    + '（主动搭话 / 夜间巩固这类没人看着的轮次允不允许改，默认简介开、昵称头像关，面板可逐项改）；'
    + 'avatar.anyPath 决定本机图片能不能超出数据目录（默认允许，关掉后只能用数据目录里的图当头像）；'
    + 'awareness.mood / silence 只影响她「知不知道」自己的状态，不触发动作；'
    + 'proactive.enabled 允许她在主动搭话那一轮顺手改，fields 决定能动哪几项'],
  ['stickers', '图库', '图放哪、要不要注入；线上那份留不留'],
  ['gallery', '图库', 'keepUploads：发图时往官方素材池传的那份留不留。'
    + '默认 true＝留着复用（同一张图第二次发不重传、不占新配额）；'
    + 'false＝用完即删，只在配额特别紧（多个插件共用一个机器人）时才值得'],
  ['guild', '频道', 'enabled：频道总开关，**默认关**。关着时只在 dsh-roost 入口丢弃频道事件，不动框架的 intents 订阅（框架照常收、照常推给别的插件）；'
    + 'sessionMode：guild = 一个频道一个会话（同一频道的子频道/论坛/公告共用）、channel = 一个子频道一个会话；频道私信固定一人一个。'
    + 'intentsPreset：面板勾选的订阅位预设；overrides：按频道覆写，键用 guild:<guildId>'],
  ['permissions', '权限', '主人/管理员/成员各能用什么工具'],
  ['qqTools', 'QQ 工具', '给 AI 的工具总开关；`qq_send` 不设段数硬上限、按需要分段，旧配置里的 maxParts 已作废'],
  ['quota', '次数限制', '语音/发文件/表情包的额度覆盖。默认值在代码里（quota.js 的 QUOTA_DEFAULTS），'
    + '这里只填要改的；日常用「权限」页调，这里是手改的口子'],
  ['sendFile', '发文件', '能发哪些文件：restrictPaths 默认关＝全盘都能发；'
    + '开了只允许 workspace / images / extraRoots 里的路径'],
  ['channel', '通道', '只保留 roost（框架外接协议直连）；老配置里的 qq 会自动归一'],
  ['roostHost', '直连 roost', 'enabled：要不要连框架的外接协议（地址和 token 在 roost 面板「外接」页，'
    + '端口是 6800+hash，每只鸟不一样）。url 形如 http://127.0.0.1:6801；'
    + 'vision 三态：true 总是发图 / false 只给文字提示 / "auto" 按 DSH 声明的模型能力决定；'
    + 'maxImages 是一次最多看几张（0 关，上限 8）；'
    + 'imageMaxMB 是单张上限（默认 5，1–50），超过先压缩；'
    + 'compressImages 默认开：超过上限的图先用功能包里的 ffmpeg 压一轮，压不下来就只给模型一句「图太大」；'
    + 'markdown 关掉后加粗列表和真 @ 都会退化成纯文字。'
    + '**只有 enabled 一个开关**：关了就不连，开着就连（`channel.current` 已废弃，'
    + '只剩 roost 一条通道，老配置里的 qq 会自动归一）。'
    + 'merge：连发几句攒成一段再回（私聊和被 @ 不等）。'
    + 'decide：接话判定配置。policy 放主动接话 / 继续回应 / 插话概率 / 冷却 / 每小时上限 / 连聊次数 / 突发 / 必回上限 / 静默时段 / 对外静默 / 忽略 @ 别人时的名字唤醒；'
    + 'triggers 是五个触发开关（private / mention / quote / name / poke）；'
    + 'responseMode 是响应模式（chat 正常 / modules 仅扩展模块 / off 不回复仍旁听）；'
    + 'ignoreWords 忽略词、wakeWords 全局唤醒词、overrides 按群覆写（只 4 键）、merge 连发合并与自适应等待。'
    + '日常在「群聊 → 群聊策略」页改'],
  ['group', '群聊补充', 'briefMaxItems：主人私聊问「某群刚聊了什么」回几条。'
    + '群聊接话相关的配置都在 roostHost.decide（按群覆写在 decide.overrides），'
    + '日常在「群聊 → 群聊策略」的「单个群 / 所有群默认」页签里改'],
  ['chat', '会话', '一轮最多等多久；上游 502/429 时的补重试（attempts 是「补几次」，budgetSec 是整轮总预算）'],
  ['workspace', '工作区', '机器人会话挂哪个工作区：dir 留空单开、__default__ 用默认'],
  ['server', '服务', '端口与密钥'],
  ['tts', '语音合成', '默认关闭；在「语音」页的「语音合成」卡里改（也可以在这里手改）'],
  ['setup', '接入', '装在哪、用哪种接入方式；webuiPublicUrl 是面板对外的站点根（手机/反代用），只放链接不带 key'],
  ['update', '更新源', 'npm 源（registry）。留空跟随 pnpm 配置的源（国内常是镜像，同步有延迟）；'
    + '版本检查会同时问官方源、取较新者，装包仍优先走你配的源'],
  ['extensions', '用户扩展', 'enabled：扩展说明要不要进 QQ 会话提示词。关着时清单还在、/v1 与已发令牌照常，只是不挂 usage section'],
  /**
   * 脚本总开关（任务 032）。日常在「扩展 → 市场」的脚本段点，
   * 这里列出来是为了满足那条对齐断言：**后端有的配置段，设置页就要能改**。
   * 不列的话，`scripts` 会变成「只存在于 config.json、面板改不到」的漏网段。
   */
  ['scripts', '单文件脚本', 'enabled：脚本（一个 index.mjs，宿主 import 进来直接调）的总开关。默认开；关掉后市场不展示脚本、已装的不加载。'
    + 'runtime / perScript / limits.*：脚本执行形态与 worker 资源上限（heartbeatMs / maxQueue 下批生效）。'
    + '日常在「扩展 → 市场」的脚本段点，这里只给手改'],
]

export { JSON_SECTIONS }
