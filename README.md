<div align="center">

# dsh-roost

> 给 QQ 机器人接上 DSH 的全部能力：工具、记忆、上下文压缩、主动搭话。

[![npm version](https://img.shields.io/npm/v/dsh-roost?color=6c5ce7)](https://www.npmjs.com/package/dsh-roost) [![npm downloads](https://img.shields.io/npm/dm/dsh-roost?color=4b6fff)](https://www.npmjs.com/package/dsh-roost) [![CI](https://github.com/roost-qq/dsh-roost/actions/workflows/ci.yml/badge.svg)](https://github.com/roost-qq/dsh-roost/actions/workflows/ci.yml) [![GitHub stars](https://img.shields.io/github/stars/roost-qq/dsh-roost?color=eab308)](https://github.com/roost-qq/dsh-roost) [![DSH plugin](https://img.shields.io/badge/dsh--plugin-✅-green)](https://github.com/topics/dsh-plugin) [![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](package.json) [![License](https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg)](LICENSE)

**零依赖，装在 DSH 里**：权限、记忆、人格、扩展、排期都在侧栏面板里点着配。

[快速开始](#快速开始) ｜ [使用手册](docs/USER-MANUAL.md) ｜ [常见问题](#常见问题) ｜ [文档](#文档) ｜ [贡献](https://github.com/roost-qq/dsh-roost/blob/main/CONTRIBUTING.md)

</div>

| 🛡️ 官方接口，不碰风控                  | 🎚️ 逐条权限，不整群一刀切     | 🧠 三层记忆，跨重启不丢         | 🔌 四步一键接入                 |
| ------------------------------ | ------------------- | --------------------- | ------------------------- |
| 走 QQ 开放平台 + 外接协议直连，不 hook 客户端 | 每句先判身份再收工具，认不出一律最低档 | 事实 / 日记 / 知识图谱，凌晨自动巩固 | 首次启动向导 + 一键直连自动生成密钥和端口 |

![dsh-roost 概览页](docs/images/overview.png)

> **侧栏「概览」页**：最上面是接入进度与一键启动，接着是八格状态（托管会话 / 今日 Token / 今日花费 / 排队并发 / 缓存命中 / 她现在 / 最近一轮 / 工具挂载）、**7/30/90 天用量趋势**（一次拉 90 天、本地切换范围）、8 周活跃度、Token 构成（含缓存命中率条）与耗时拆分、**来源构成 / 模型构成**、会话卡片与筛选，最后是快捷、端口与最近动态；用量图配可读屏/复制的 `<details>` 数据表回退，旧账本只有已定价模型时明确提示「旧账本只含已定价模型」。所有用量只统计 dsh-roost 自己创建的会话。换图要求见 [docs/images/README.md](docs/images/README.md)。

---

## 它做什么

给每个 QQ 会话建一个长期存在的 DSH 会话——一个群、一个私聊各对应一个，断线重连、重启之后映射还在。之后的每一轮：

1. **认人**：判断这句话是谁说的，按档位收好这一轮能用的工具
2. **交给 DSH**：把消息送进对应会话，等 AI 说完；工具、记忆、上下文压缩、人格都由 DSH 提供
3. **送回去**：通过框架外接协议回话，分几段说、配图、发语音、要不要收尾，都由模型自己调工具决定

能力从哪来，一眼看清：

| 你要的能力                                         | 由谁提供                                                                                                                  |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 收发 QQ 消息、语音 ASR、引用 / 合并转发、切段、防吵（冷却 / 配额 / 认领） | [Roost](https://github.com/roost-qq/qq-bot-roost) 框架的外接协议 `roost-host/1` |
| 会话、工具（文件 / 命令）、三层记忆、上下文压缩、人格                  | DSH                                                                                                                   |
| 会话映射、逐条权限、侧栏面板、一键接入、主动搭话与排期                  | **dsh-roost**                                                                                                         |

**为什么值得接**：让 QQ 消息直接进 DSH 会话之后，AI 不只能聊天，还能用 DSH 的工具（文件、命令）、三层记忆、上下文压缩——这是这一层接入存在的全部理由。

<details>

<summary>数据怎么走（链路图）</summary>

```
QQ ⇄ Roost 框架 ⇄ 外接协议事件流 / RPC ⇄ dsh-roost ⇄ DSH 会话 ⇄ DeepSeek
```

协议帧、方法表与鉴权见 Roost 仓库的 `docs/宿主协议v1.md`。本仓库只做客户端。

</details>

只支持 QQ；通道抽象已备好，但还没接第二个平台。需要多平台可以看 [AstrBot](https://github.com/AstrBotDevs/AstrBot) 或 [Koishi](https://github.com/koishijs/koishi)。

---

## 特性

| 能力                       | 一句话                                                                                                       |
| ------------------------ | --------------------------------------------------------------------------------------------------------- |
| 🗨️ 一个 QQ 会话 = 一个 DSH 会话 | 映射存盘，断线重连、重启之后会话不丢                                                                                        |
| 🧭 首次启动向导              | 新装和升级都要走一遍；四步引导 + 一键直连，密钥和端口自动生成，直连自测通过才算完成                                                       |
| 🔐 逐条权限判定                | 每一句都告诉 AI「谁在说、什么档位」，并按档位收本地工具                                                                             |
| 🛡️ 敏感操作授权中继（U61 · P1）    | 扩展群管与面板群管高危操作需主人私聊一次性票据（5 分钟、内存、只发主人 c2c、单次兑换、结算前复核配置/主人）；面板 `/approvals` 只读摘要与结算先到先赢；旧 `confirm:true` 过渡兼容；见 [使用手册 · 敏感操作授权中继](docs/USER-MANUAL.md#敏感操作授权中继u61--p1) |
| 🗂️ 工具定义折叠（默认关）          | 开启后只常驻 8 个工具（7 个核心 + `roost_task`，后者仅后台任务委派开关打开时注册）+ `load_tools`，其余宿主工具按组延迟加载（最多 3 组 / 3 轮 / 5 分钟），权限收窄照常生效；见 [使用手册 · 工具定义折叠](docs/USER-MANUAL.md#工具定义折叠默认关) |
| ⚙️ 后台任务委派（默认开）            | 长任务 / 耗时多步交给后台子会话，主会话默认直接处理（本机文件/命令工具交给后台子会话；联网/MCP 等取决于子预设，默认 `roost-subagent` 未挂）；强制委派（默认关）才收走主会话本机/联网工具，完成主动回报。需较新 DSH 提供 `ctx.subagents`，不支持则自动降级为本机处理并提示一次；仅主人私聊默认可用。见 [使用手册 · 后台任务与子智能体](docs/USER-MANUAL.md#后台任务与子智能体) |
| 🧵 DSH 后台作业镜像（默认关）        | `background.dshJobs` 默认 `false`：开启后仅把 DSH `ctx.jobs` 的终态（`settled`）镜像进 `background/dsh-jobs.json` 并在面板「后台任务」卡只读展示，仅 owner 私聊发一次 c2c 回执；`cordis.patch.yml` 的 roost 私聊/群聊 preset 已挂 `tool-jobs`（`quiet`，改后须重启 DSH，`dshJobs:false` 不停工具面）。见 [使用手册 · DSH 后台作业镜像](docs/USER-MANUAL.md#dsh-后台作业镜像默认关) |
| 🧠 三层记忆                  | 跨群 / 本群事实 + 日记（三级衰减 + 关键词 / 向量检索）+ 知识图谱                                                                   |
| 🧩 混合式整理（默认开）          | 对话中按需整理 + 夜间摘要/图谱/自述：`memory_review` 工具（仅主人）与 15 分钟后台补漏共享每日 12 批预算，凌晨巩固只做摘要/压缩/自述/链接/向量/保留；记忆页「混合式整理」卡可调开关/上限并手动「现在整理一次」；`memory.review.enabled=false` 回到旧版；见 [使用手册 · 混合式整理](docs/USER-MANUAL.md#记忆混合式整理默认开) |
| 🛠️ 记忆工具                 | `memory_search` / `memory_note`，让模型主动翻旧账                                                                  |
| 🫥 按人遗忘                  | 人物页三档：默认「断链」（不再提起他，数据一个字不删、可恢复）/ 归档留快照 / 彻底删（不可逆，二次确认）；事实、日记、档案、关系、自述一起生效 |
| 🌙 凌晨巩固                  | 打分、升降级、到期压缩、抽三元组、提取约定，不花白天的额度                                                                             |
| 🌅 觉醒                    | 约定 / 想你 / 随性三类机会打分，到点「问她要不要说」，不是硬发                                                                        |
| 💬 对话收尾                  | 记一句「收在哪 / 下次怎么接」，不发言、不动记忆；刚说完晚安 90 分钟内不重复冒出                                                               |
| 🗣️ 发言走工具                | `qq_send` / `qq_close` 由模型自己调，**调几次就是几条独立消息**，不是一段文本被动切段                                                  |
| 🧹 出站近似去重（默认关）           | 同一目标短时间内几乎一样的话只留第一条（开启后默认阈值 0.45、最近 3 条 / 10 分钟窗）；短句、URL/代码、媒体/卡片、模型标记、引用、否定/数字改口一律放行，被拦不入已发记录；旧 `chat.dupSimilarity` 自动迁移；见 [使用手册 · 出站近似去重](docs/USER-MANUAL.md#出站近似去重默认关) |
| 📎 能发文件                  | `qq_send_file`，可选路径白名单；发之前先问对面支不支持，一轮一个、200MB 上限、超 5MB 自动分片                                               |
| ↩️ 撤回                    | `qq_retract` 撤她自己刚发的消息（默认最近一条，也可撤倒数第 2–5 条）；主人还能让她撤别人的消息（`qq_retract_other`）；都受官方 2 分钟限制，撤别人的还要求机器人是管理员且对方不是群主/管理员 |
| 📣 能 @ 人                 | `at` 参数；`[昵称 (openid)]` 由宿主拼，模型不碰 id 语法，降级时会告诉它为什么                                                        |
| 🗨️ 引用回复                  | 回复时挂上「回复某某」的引用块；默认开、概率 40%，每轮命中只给第一条消息挂，引用目标是正在回的那条消息本身 |
| 🛡️ 群管                   | 群信息 / 成员名单 / 禁言状态谁都能问；禁言、撤回普通成员、全员禁言、黑名单与入群审批仅主人（踢人在面板）。目标可填昵称或 @，重名会让你澄清；全员禁言按「读基线 → 写 → 回读」三态回报。可选**群管工具聚合**（`chat.groupTools.aggregate`，默认关）：开启后旧 8 名收为 `qq_group`（只读）+ `qq_group_admin`（主人写），能力页默认档位/危险名单自动迁移，见 [使用手册 · 群管工具聚合](docs/USER-MANUAL.md#群管工具聚合u64--默认关) |
| 📝 频道发帖                  | `qq_post_thread`：往频道的一个**论坛版块**里发一篇有标题的帖子（不是发消息），每天几篇、窗口内随机；日记换日可设 00:00–06:00，跨零点窗口下凌晨仍算前一天；发出去要过审核，面板分「已提交 / 已上线 / 没看到」三态；只有主人能在面板里指定版块，模型改不了目标 |
| 🗂️ 官方图文卡片               | 模型写 `<<card: 标题\|描述\|https://链接\|https://图片>>` 发出带封面、标题和跳转的卡片（`msg_type=8`）；四项必填、链接与封面必须 https，一轮最多一张；扩展也可经 `/v1/send { card }` 发同一张卡片 |
| 🗜️ 上下文压缩                | 日常由引擎在约 20% 占用时把最旧那段换成摘要、同会话续聊；需要整段重开时用面板「现在就压一次」（开新会话 + 摘要开场，旧会话保留）。压缩前的缓存命中率记进面板 |
| 📱 侧栏面板                  | 七个一级分组：概览 / 人设 / 表达 / 群与频道 / 能力 / 扩展 / 系统，都在 DSH 里点着配；菜单显隐与顺序（含扩展页）、强调色、卡片背景（颜色 / 透明度）、扩展页跟随主题、动效在「概览 → 个性化」；强调色/卡片背景/动效即时预览 + 应用/取消（扩展页主题应用后生效，切页丢弃未应用草稿）；接入与账号迁移从按钮打开整页；扩展 → 指令管理在框架支持时只读展示框架插件命令（来源 / 名称 / 说明 / 权限，不可编辑），旧框架自动不显示该区 |
| 🧬 人格四段式                 | 性格 / 开场白 / 说话示例 / 世界书；世界书命中才注入，聊几十轮人设也不被冲淡                                                                |
| 📖 梗库与回复体检              | 全局梗库命中才注入、换人格不丢，模型可按需查（支持拼音首字母）；回复体检标出模板句式与套话位置，只提示不改写                                                              |
| 🔄 人格库一键更新               | 独立仓库 [dsh-roost-personas](https://github.com/roost-qq/dsh-roost-personas) 推个 commit，面板点一下就拿到，不用发版；只覆盖没改过的 |
| ⬆️ 本体自更新                 | 设置页查最新版一键装，失败回滚 `package.json` + lock；符号链接装的开发机自动禁用                                                       |
| 🧩 扩展 + 可调设置             | 扩展是标准 MCP server；在 `plugin.json` 声明字段后，面板直接按声明画表单，值宿主代存、密钥单独存且不回显，改完重启生效；inprocess 扩展还能每轮拿到本轮用户文本、用宿主向量与自己的数据目录；市场支持一键更新全部可更新项；想自己写见 [docs/写一个扩展.md](docs/写一个扩展.md)（面板里也能一键复制全文、复制给 DSH 让它写） |
| 🎭 双人格 preset            | 私聊 `roost-private` / 群聊 `roost-social` 各一套提示词                                                             |
| 🖼️ 图库                    | 图丢进目录就能用，文件名或侧车 `.tags` 当标签，子目录即分类；每张图一个序号 + 描述，她按序号发图、自己存图、自己整理，加图不冲提示词缓存                     |
| 🔊 语音合成（选装，默认关）          | 十二种声音来源（豆包/火山支持自定义复刻音色），不配就完全静默，配好后模型用 `<voice>要念的内容</voice>` 发语音条                              |
| 🧪 轻量代发决断 | 仅扩展经 `/v1/message` 私聊主人的回话有轻量代发决断（brokerReview：随扩展总开关 `extensions.enabled` 启停、无独立配置、无日志/面板，`/v1/send` 直发不经过；只认「原样」或「/」、不改正文、异常按原文放行，被拦返回 `reason:'broker_review_declined'`；附带记忆/最近聊天跟随记忆开关、主人档案跟随 `profiles.enabled`，关闭时不读不注入），其余发送不再经模型审核；见 [使用手册 · 轻量代发决断](docs/USER-MANUAL.md#轻量代发决断) |
| 🫧 按群自动整理                    | 群印象按群存「气氛 / 常聊什么 / 印象」，逐群设置自动整理（跟随全局 / 开启 / 关闭）；清空只清该群三栏、不动记忆本体；见 [使用手册 · 特性逐条说明](docs/USER-MANUAL.md#特性逐条说明) |
| 🔑 账号迁移                  | 把 QQ号 / 群号和 openid 对上，换 AppID 后旧记忆照样读得到；绑定完全自愿、非必需                                                        |

**接话判定（028 起：aurabot V2 形态）**：`roostHost.decide` 换成「场景归属（direct / continue / candidate / ambiguous / background + 并行对话 + 自适应等待）+ 策略裁决」两段式；策略 12 键（`interjectChance 0.22` / `cooldownSec 60` / `maxPerHour 10` / `quietHours [1,8]` / `engagedMax 4` / `burstMax 8` / `burstWindowSec 120` / `mustMaxPerHour 100` / `ignoreAtOthers` / 对外静默）、5 个触发开关（私聊 / @ / 引用 / 唤醒词 / 戳一戳 20s 去抖）、人格卡 `wakeWords` 优先、`mood.chatty` 乘概率、`<await-reply>` 期望标记、扩展钩子 `group/decide`；响应模式 `chat / modules / off`（off 仍旁听）；`/silent N` 时长静音（`mutes.json`，上限 7 天）、`/quiet /chatty /normal` 节奏档；旧配置自动迁移（`_schema:2` + `_migrated`）。去抖由本地小模型（debouncer-small，不可用时回退规则）判断，模型首次使用时自动准备。详见 [使用手册 · 群聊接话判定](docs/USER-MANUAL.md#群聊接话判定028-起aurabot-v2-形态)。

36 条特性的完整说明、配置全文、十二种声音来源的字段、表情包侧车语法、账号改写备份路径、面板明细等，全部在 **[使用手册](docs/USER-MANUAL.md)**（[特性逐条说明](docs/USER-MANUAL.md#特性逐条说明)）。

### 扩展资源作用域

扩展（含 inprocess 脚本）由宿主按实例维护一份**资源作用域**：脚本用受控 `api.timer` 起的计时器、带 `http` 权限的 `api.http.fetch` 请求，以及登记的订阅，会在扩展**停用 / 卸载 / 重载 / 宿主 teardown** 时统一释放；重载先建新代再停旧代，旧代释放不影响新代。开关与参数在 `config.extensions.resourceScope`（默认开启；`enabled:false` 一键退回旧行为，不建作用域、不挂 `api.timer`）。配置表与边界见 [使用手册](docs/USER-MANUAL.md#扩展资源作用域停用--卸载--重载回收)。

> 边界：这只是**资源回收 + 显式 API**，不是安全沙箱——inprocess 仍与宿主同进程，能直接 `import('node:fs')` / 用全局计时器；真隔离仍走 worker 形态。

---

## 快速开始

**你需要**：DSH 桌面版 / Web 组合（要有 `sessionController` 和 `agents`）、Node 22+、一个 QQ 开放平台机器人（AppID / AppSecret）。Roost 不用提前准备 —— 首次启动向导里会装。

### 1. 装插件

DSH 插件市场里输入包名 `dsh-roost`，或命令行：

```bash
dsh plugin --profile web add dsh-roost
```

从源码装也行：`git clone https://github.com/roost-qq/dsh-roost.git`（零依赖，不用 `npm install`）。

### 2. 找到入口

装好后**首次打开面板会强制走一遍「首次接入向导」**：新装和老版本升级都会弹，因为这一版移除了 ai-chat 中间层，老配置的接入方式已不存在，不重接就是哑的。四步：接入说明 → 确认 Roost 装好并启动 → 一键直连 → 自测完成。**完成必须由后端真跑一次直连自测**，前端点「完成」只是发请求，不能自己宣布成功。老版本 Roost 没有外接协议时可以「暂时跳过」进面板去升级，概览页会一直提示。

之后在 **DSH 侧栏「Roost → 接入」** 是六步路径，能自动的都自动做掉：

| 步 | 做什么                    | 自动？                         |
| - | ---------------------- | --------------------------- |
| 1 | 装 Roost（下载解压，零依赖）      | ✅ 点一下 · 已装过可点「已装过？」填路径绑定    |
| 2 | 启动 Roost               | ✅ 点一下（没填凭据也能起，正好用来扫码）       |
| 3 | 扫码 / 填 AppID、AppSecret | ✋ 开放平台拿；存完自动重启 Roost 让新凭据生效 |
| 4 | 一键直连（推荐）              | ✅ 点一下：自动开协议、生成密钥、读回真实端口      |
| 5 | 去群里说句话                 | ✋ 群主在手机 QQ 开「接收所有消息」+ 机器人进群 |
| 6 | 配置主人                   | ✅ 点一下，直接跳到 Roost 面板的「主人与群组」 |

顶上的「**一键就绪**」把 1、2、4 连着做完，卡在 3 就停下来提示你扫码或填。每一步也能单独点，跳着点不会把东西搞坏（每步先检测前置条件）。第 2 步「启动」之后，旁边按钮直接**打开 Roost 的 WebUI**（带上面板密钥）。

**为什么先启动再填凭据**：扫码走的是 Roost 自己的 `/qr/start`，没启动就没有这个接口；反过来，没 AppID 也能先起一个空面板专门用来扫码。这个顺序以前是反的，两边互相等死。

**下载地址**：优先 GitHub Release（自动补 `v` 前缀、自动查最新版），拿不到就回退 npm 包。**装到哪**：默认 `~/.dsh/dsh-roost/roost`，可在设置里改 `setup.roostDir`。

### 3. 升级

面板「设置」页顶部就是**更新**：本体和人格库都能查最新版、一键装。本体走 DSH 自己的 `pluginManager`，装完提示重启；人格库更新不用发版。开发机（符号链接装的）会自动禁用自更新。

> 装完没回话？先看 [常见问题](#常见问题) 里「两边地址和密钥要对上」那一条。

---

## 安全与隐私

| 关注点             | 实际情况                                                                                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **不是插件沙箱**      | 权限层约束的是「AI 这一轮能调哪些工具」，不是「插件代码能做什么」。dsh-roost 作为 DSH 插件运行在你的账户下，拥有与本机同等的文件、命令和网络权限。真要隔离只能靠外部进程 + 系统级沙箱，本项目没有做。详见 [手册 · 权限](docs/USER-MANUAL.md#权限ai-知道是谁在说话)。 |
| **数据都在本机**      | 配置、记忆、日记、图谱、人格、表情包默认在 `~/.dsh/dsh-roost/`，可用 `DSH_ROOST_DATA` 改目录；多机器人实例可设环境变量 `DSH_ROOST_BOT=<id>`，每只鸟独立状态放在 `bots/<id>/`，共享的模型/扩展/依赖留在根（`extensions/`、`deps/`、`roost/`、`tts-*`、`onnx-*` 等）；老数据可在面板向导里显式请求迁移（先备份、重启 DSH 生效、可回滚，路由见 `/per-bot/status`、`/per-bot/migrate`、`/per-bot/rollback`）；不上传、不共享。备份 zip 也只写到你自己指定的位置。 |
| **绑定 QQ 号完全自愿** | QQ 官方接口不提供 QQ号 / 群号，本项目不会获取、推算或抓取；号码只来自本人主动提供。不绑定不影响任何功能，昵称候选只提示不自动绑。详见 [手册 · 账号迁移](docs/USER-MANUAL.md#账号迁移v100)。                                           |
| **语音会发文本给谁**    | 本地 `sherpa` 完全离线；微软 `edge` 会把要念的文本发到微软服务器；OpenAI 兼容 / 小米 MiMo 发给你自己填的上游。不配 TTS 就完全静默。                                                                        |
| **密钥**          | `server.token` 是固定服务（`/v1` 控制面、TTS）的共享密钥；`roostHost.token` 是外接协议的 bearer 凭证，两者都别贴进 issue 或截图。                                              |
| **敏感操作授权中继（U61 · P1）** | 扩展群管与面板群管高危操作走「主人私聊一次性票据」：默认 5 分钟、只在内存、只发主人 c2c（按钮 + 文本「确认/取消」）、只认主人私聊、参数摘要绑定、单次兑换，结算前现读配置与主人复核；面板 `GET /approvals` 只读脱敏摘要 + `POST /approvals/resolve` 先到先赢。配置在 `security.approval`（`enabled` / `ttlMs` / `maxPendingPerChat` / `maxPendingGlobal` / `viaPanel` / `legacyConfirmFlags`，默认开）；旧 `confirm:true` 过渡兼容见 [使用手册 · 敏感操作授权中继](docs/USER-MANUAL.md#敏感操作授权中继u61--p1)。 |
| **管理员文件确认 / 换人格新开会话（009，默认关）** | `security.adminFileConfirm.enabled`（默认 `false`）：管理员档被授予文件写工具时逐次在主人私聊确认，`tools` 可追加工具名；`persona.switchNewSession`（默认 `false`）：换人格确实变化时清该会话 DSH 映射并重新套用模型，全局切换不重置。说明见 [使用手册 · 权限](docs/USER-MANUAL.md#权限ai-知道是谁在说话)。 |

---

## 文档

| 文档                                                                      | 内容                                                    |
| ----------------------------------------------------------------------- | ----------------------------------------------------- |
| [使用手册](docs/USER-MANUAL.md)                                             | 配置全文、十二种声音来源、权限页、面板明细、账号迁移、备份、表情包、目录结构、开发测试 |
| [接入说明](docs/接入说明.md)                                                    | 接入链路与排障（旧版 `/inbound` 契约已废弃，见文首说明）                    |
| [自驱引擎](docs/自驱引擎.md)                                                   | v1.4.5 起成链：目的引擎默认开、自驱子项默认关；面板入口、配置段、账本     |
| [群接话设置与回访](docs/接话判定第二波.md) | 主人确认群设置、扩展请求无工具回合、自驱按计划回访原群 |
| [聊天内切人格指令](docs/聊天内切人格指令.md)                                         | `persona.command`，默认关                       |
| [面板样式约定](docs/面板样式约定.md)                                            | 面板样式与主题交接契约：令牌体系、外观设置边界、无障碍与验收                |
| [参与贡献](https://github.com/roost-qq/dsh-roost/blob/main/CONTRIBUTING.md) | 本地跑起来、PR 前检查、代码约定                                   |

设计方案、调研、与其它项目的对照、阶段进度与交接记录**不入库**，归档在开发机 `D:\WorkBuddy\_archive\` 下，需要时查 git 历史。

---

## 常见问题


<details>

<summary>装好了但一句都不回 / 全部 401</summary>

先看**概览 → 直连状态**：`seq` 不动就是事件没进来，`state=error` 会带出具体原因（常见是 Roost 没开外接协议、token 对不上、依赖 `ws` 没装）。固定服务的 `server.token` 不对会让 `/capabilities`、`/tts` 返 401；端口被占用时会自动顺延（`lease.js`），以启动日志和面板为准，**不是固定 17321**。还没走完首次接入向导的话，先走完它。详见 [手册 · 配置](docs/USER-MANUAL.md#配置)。

</details>

<details>

<summary>「逐条权限」是不是把插件关进沙箱了</summary>

不是。它只约束「AI 这一轮能调哪些工具」，插件代码本身运行在你账户下，拥有与本机同等的文件、命令和网络权限。见 [安全与隐私](#安全与隐私)。

</details>

<details>

<summary>DeepSeek 抽风 / 502 了怎么办</summary>

**模型服务挂了插件救不了**。网关 502 时补重试能救回一部分，整体挂掉只能等它恢复；这种时候插件回一句「模型服务那边暂时抽风了」，不会把内部报错糊给你。可以先点面板「概览」里的**跑一次自测**——它不经过 QQ，直接跑一轮 DSH 对话，能区分是「会话建不起来」还是「QQ 那半边没通」。


</details>

<details>

<summary>表情包发出去为什么不是收藏表情</summary>

是**普通图片消息**，对方收到的是图，不会进他的「表情」收藏夹——协议层的限制，插件改不了。另外超过 20MB 会被降级成**文件**发送。详见 [手册 · 表情包与图库](docs/USER-MANUAL.md#表情包与图库)。

</details>

<details>

<summary>不绑定 QQ 号 / 群号会有影响吗</summary>

完全没有影响。官方只给 `openid`，本项目不会猜、不会抓；绑定只为换 AppID 之后还能读到旧记忆，且任何绑定都可随时解绑。详见 [手册 · 账号迁移](docs/USER-MANUAL.md#账号迁移v100)。

</details>

<details>

<summary>语音要钱 / 要 API Key 吗</summary>

本地 `sherpa` 和微软 `edge` 都不用 Key（前者完全离线，后者把文本发到微软服务器）；OpenAI 兼容和 GPT-SoVITS 用你自己的服务；小米 MiMo 需要一个 API Key。默认 `tts.enabled: false`，不配就完全静默。详见 [手册 · 配置](docs/USER-MANUAL.md#配置)。

</details>

<details>

<summary>装不上 / 六步卡住了看哪</summary>

第 3 步的 AppID / AppSecret 要去 QQ 开放平台拿，第 5 步要请群主在最新版手机 QQ 里给群开「接收所有消息」并让机器人进群——这两步是手动的（这个开关在群主客户端里，不在开放平台，也不是 intents 位）。其余步骤都能单点点，跳着点不会搞坏（每步先检测前置条件）。下载优先 GitHub Release，拿不到才回退 npm 包。日志在面板「排障」页，按级别筛。

</details>

<details>

<summary>怎么升级 / 换电脑</summary>

升级走面板「设置」顶部「更新」；换电脑用面板「备份」页的「导出备份（zip）」，新机器在那页「导入备份（zip）」后**下次启动**才换上，可以取消反悔；也可以用命令行 `node scripts/backup.mjs export|import|cancel`。详见 [手册 · 一键备份](docs/USER-MANUAL.md#一键备份换电脑)。

</details>

---

## 参与贡献

欢迎提 issue、改文档、修 bug。本地怎么跑、PR 前要过哪些检查、代码约定，都写在 **[CONTRIBUTING.md](https://github.com/roost-qq/dsh-roost/blob/main/CONTRIBUTING.md)**。

### 源码结构与 TypeScript

`src/`、`client/` 里的 `.js` **是编译产物，不要直接改**。源码在 `*-src/` 里：

| 源码（改这里） | 产物（构建生成） | 覆盖范围 |
|---|---|---|
| `ts-src/*.ts` | `src/*.js` | 服务端：宿主入口、会话投递、账本、TTS、面板接口 |
| `client-src/modules/*.mts` 与 `client-src/client.ts` 的入口、导出 | `client/client.js` | 面板前端（浏览器端） |

```bash
npm run build:ts       # 面板自动检查类型、在内存中装配并编译为单脚本
npm run check:ts-sync  # 只校验「产物与源码是否同步」，不写文件（CI 跑这个）
```

面板沿用宿主同步加载的单脚本。页面、通用控件、请求与导航只在 `client-src/modules/*.mts` 中维护，使用同名静态导入和末尾具名导出。新增模块时，按初始化顺序在 `client-src/client.ts` 顶部导入一次。入口不直接引用的模块也要写 `import './modules/模块名.mjs'`。构建会检查模块边界和装配后的工厂作用域，不改写入口。提交源码、`client-src/.build-manifest.json` 和 `client/client.js` 即可。

面板同步检查覆盖模块增删、入口、类型声明、装配与编译脚本、配置及单脚本内容。安装开发依赖后还可用 `node client-src/assemble.mts --check` 在内存中重编并逐字核对面板产物（Node 22.18+ 或 24）。

三条要知道的：

1. **产物由 `npm run build:ts` 生成**，`npm run check:ts-sync` 用内容哈希清单校验同步。
   改了源码忘了构建，CI 的「产物与 TS 源码一致」那步会红。
2. **发布物只有产物**：`package.json` 的 `files` 白名单不含 `ts-src` / `client-src`，
   用户装到的全是编译好的 JS——**安装和运行都不需要 TypeScript**（`typescript` 只在
   `devDependencies` 里，供构建与 CI 类型检查用）。
3. **改代码请改源文件**，改完必须 `npm run build:ts`。直接改 `src/*.js` 会被下一次
   构建整份覆盖。服务端的 `check:ts-sync` 只比源码哈希，**服务端产物被手改过它不会报错**，
   看上去一切正常，实际改动已经丢了。

---

## 💬 交流群

安装踩坑、用法讨论、人格与扩展的开发想法都欢迎来聊。提问时尽量带上版本号和相关日志。

群号：**1130901545**

<div align="center">
<img src="docs/images/qq-group.jpg" alt="roost 交流群二维码" width="240" />
</div>

---

## 致谢

角色设计参考了 [Aurabot（dsh-aurabot-qq）](https://github.com/aureth-labs/dsh-aurabot-qq)：一个 QQ 会话对一个 DSH 会话、人格独占系统提示词、安全默认、按会话挂东西、用 `agent.followup` + `sessions.flush` 投递、从 `session/event` 取回复。这些思路让我们少走了不少弯路，在此致谢。

QQ 侧依托自家的 [栖 Roost](https://github.com/roost-qq/qq-bot-roost)，通过它的外接协议 `roost-host/1` 直连，不再经过任何中间插件；许可也沿用 Roost 的 AGPL-3.0-only。

---

## 和 Aurabot 的对比

**传输层完全不同**：Aurabot 走 OneBot（SnowLuma，hook 本机 QQ 客户端），这里走 QQ 官方接口 + 框架自有外接协议。所以 Aurabot 里那批 OneBot 特有的东西（数字 QQ 号、base64 语音段）这里一个都不需要。首次启动向导参考了 Aurabot 的 `setupDone` 机制，但用递增版本号让老用户升级也必须重走。

一句话：**传输层我们更稳（官方接口），对话体验它更成熟。** 只想用现成的，先去试试 Aurabot。

---

## 已知限制

- 只支持 QQ（`channel.current` 恒为 `roost`），通道抽象已备好但还没接第二个平台
- 语音靠官方 ASR（`asr_refer_text`），没有本地语音模型；TTS 音色在面板「表达」页设置
- 面板的配置正文仍是 JSON 直编辑（不是逐字段表单），代价是要看得懂结构——所以配了分节说明；「权限」页那批（档位、功能开关、次数限制、分群例外）已经是可点的
- **模型服务挂了插件救不了**：网关整体挂掉时只能等它自己恢复
- 表情包发出去是**普通图片消息**，不是 QQ 收藏表情（协议层限制）
- **排队只存内存**：进程重启时正在排的那条会丢
- **巩固不进队列**：`memory.consolidateChat` 配成私聊 openid 时，撞上正在跑的一轮仍会失败（次日补跑）

---

<details>

<summary>旧版 README 的章节导航（链接保留，内容已迁到使用手册）</summary>

### 配置

见 [使用手册 · 配置](docs/USER-MANUAL.md#配置)（含十二种声音来源的全部字段）。

### 权限：AI 知道是谁在说话

见 [使用手册 · 权限](docs/USER-MANUAL.md#权限ai-知道是谁在说话)。

### 面板

见 [使用手册 · 面板](docs/USER-MANUAL.md#面板)。

### 账号迁移（v1.0.0）

见 [使用手册 · 账号迁移](docs/USER-MANUAL.md#账号迁移v100)。

### 一键备份（换电脑）

见 [使用手册 · 一键备份](docs/USER-MANUAL.md#一键备份换电脑)。

### 表情包

见 [使用手册 · 表情包与图库](docs/USER-MANUAL.md#表情包与图库)。

聊天图片也可以单独指定一个「看图模型」转述成带标注的文字再交给当前聊天模型；**留空 = 跟随聊天模型**。见 [使用手册 · 表情包与图库](docs/USER-MANUAL.md#表情包与图库)。

### 目录结构

见 [使用手册 · 目录结构](docs/USER-MANUAL.md#目录结构)。

### 开发与测试

见 [使用手册 · 开发与测试](docs/USER-MANUAL.md#开发与测试) 与 [CONTRIBUTING.md](https://github.com/roost-qq/dsh-roost/blob/main/CONTRIBUTING.md)。

日常开发用 `npm run test:affected -- --list` 预览选测，去掉 `--list` 执行。默认基准依次为 `origin/main`、`main`，也可指定 `--base <ref>`、`--files <a,b>` 或 `--full`。显式坏基准或空参数会报错。选测包含固定 smoke，保留重命名两端，追踪运行时静态相对路径和测试中的动态导入、读盘引用。无法静态定位的读盘调用会让该测试随源码改动执行。未知配置、无法界定的动态导入、Git 查询失败、默认基准缺失等情况回退全量。静态扫描不能证明覆盖全部运行时依赖，合并前和 CI 仍须跑全量。

全量用 `npm test` 或 `npm run test:parallel`，串行复现用 `npm run test:serial`。并行入口保留每项 120 秒超时，默认按可用 CPU 数减一调度，最少 1 路、最多 8 路。共享机器可以用 `--jobs 4` 限制并行度。重文件先启动，分片时依次放入预估总耗时最短的一片。

`test:parallel` 和 `test:shard` 自动为每个文件分配独立的用户目录、临时区、离线 npm 缓存和空启动器目录，并通过宿主的离线开关禁用去抖模型自动下载。需要 UTC 时只设 `TZ=UTC`。每个文件另有 120 秒硬上限，可用 `--file-timeout <毫秒>` 单独调整。查看 `[suite]` 的分片、轮次和文件名定位卡住的文件，或查看报告的 `runs[].files`。超时会回收该文件的进程树并记为失败。

```sh
npm run test:parallel -- --report suite.json
npm run test:shard -- 1/4 --timings suite.json --list
npm run test:shard -- 1/4 --timings suite.json --report shard-1.json
npm run test:parallel -- --repeat 10 --report stress.json test/ext-worker.test.js test/script-wire.test.js
```

各片须使用同一份测试树与同一份输入报告，按 1/4 到 4/4 分别执行，输出到不同路径。没有报告时用内置估值。报告的 `timings` 为文件平均毫秒数，`runs` 记录每轮用例数、最慢 20 项和失败，`flakes` 列出压力运行中同时有成功与失败的用例。任何一轮失败都会返回非零。报告留在仓库外可避免未跟踪的 JSON 触发全量回退。

</details>

---

## 许可

沿用 [Roost](https://github.com/roost-qq/qq-bot-roost) 的许可：**GNU Affero General Public License v3.0 only（AGPL-3.0-only）**。允许商业使用与收费分发，但分发或通过网络提供服务时必须同样以 AGPL-3.0-only 开源并提供完整对应源码。全文见 [LICENSE](LICENSE)。
