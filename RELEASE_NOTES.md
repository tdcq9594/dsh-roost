## v1.5.4：工具权限门禁收口、群唤醒与错误提示修正

一句话：本版收口工具权限门禁——PTC 预设根改为中止本轮、致命失败对主人档同样中止、能力策略异常回退仍保留强制禁用项；群唤醒只处理成功占位的群，群回复仅展示固定错误类别；修复媒体缓存测试在临时目录名含消息编号时的偶发失败，并更正 v1.5.3 发布说明中关于执行守卫的表述。

### 升级注意

1. **工具权限门禁收口**：PTC 预设（工具清单仅返回保留程序入口 `run_code`）无法校验工具权限，本轮直接中止并提示切回 `standard` 预设；执行守卫或工具限制无法验证（含主人档）时同样中止本轮，不再降级继续。外来自有层工具验证失败仍按告警容忍，并由执行守卫拒绝执行。
2. **对 v1.5.3 发布说明的更正**：v1.5.3 说明中「执行仍由执行守卫拒绝」仅适用于执行守卫安装成功且工具掩码生效的情况；外来自有层工具在声明层仍可能可见，模型能看到其名称但调用会被执行守卫拒绝。守卫无法安装或校验失败时，本版按失败关闭中止本轮。
3. **群回复提示**：权限门禁中止时的群回复只展示固定错误类别（当前会话预设暂不支持工具校验、工具校验暂不可用、工具权限校验未通过），完整原因仅写入日志；同一会话同一类别只提示一次。
4. **无配置与数据破坏性变更**：本版不新增或变更配置项，不修改数据格式。

### 工具权限门禁（#068）

- **PTC 根改为致命失败**：仅返回保留入口 `run_code` 的 PTC 预设不再跳过掩码继续执行，改为返回致命失败 `E_PTC_UNSUPPORTED` 并在模型调用前中止本轮（含主人档）；混合工具池仍过滤 `run_code` 并由执行守卫拒绝调用。
- **致命失败不区分档位**：`restrictTurnSkipReason` 调整为致命失败（含工具清单不可读、PTC 不支持、守卫或限制安装失败）对所有档位中止本轮；主人档仅对非致命软失败与已验证容忍项放宽继续。
- **回退保留强制禁用项**：能力策略关闭或计算异常回退旧档位规则时，`capabilities.json` 的 `forceDeny`（含通配模式）按当前实际工具名展开后并入拒绝清单，市场撤回与面板强制禁用不再丢失；输出通道保护口径不变。

### 群唤醒与错误提示（#069）

- **群唤醒只处理占位群**：受控回合的唤醒只处理成功加锁的群，`wakeGroups` 接受群集合过滤，正在运行、排队或唤醒中的群不会被重复唤醒与发送；宿主定时群主动检查与手动触发均传入配置群列表。
- **错误类别固定文案**：新增错误类别映射纯函数，权限门禁中止回复只展示三类固定类别，不再拼接内部错误、工具名或路径；完整原因保留在日志，去重键改为会话与类别组合。

### 测试

- **媒体缓存测试去除随机路径依赖**：端到端用例只归一消息 ID 造成的落盘文件名差异，不再对包含随机临时目录的整段文本做替换，消除临时目录名含消息编号时的偶发失败。

## v1.5.3：修复审核汇总问题与工具权限门禁放宽

一句话：本版修复回访与群设置撤回识别、独立会话重建归属与预设/模型选择、受控回合去重与群阻塞、命令别名占位、图库提示与旧框架下线接口展示，并把工具权限门禁改为分档放宽、容忍 DSH 外来自有层工具（执行仍由执行守卫拒绝），解决升级 1.5.2 后部分用户每轮回复「工具权限检查暂时没通过」的问题。

### 升级注意

1. **工具权限门禁放宽**：主人档限制未落地、能力策略异常或外来自有层工具（如 DSH CUA 的 `cua_run_code`）验证失败时不再中止整轮，改为告警继续并保留执行守卫；非主人档仅在完全无法收工具时仍失败关闭。权限提示会带简短原因，同一会话同一原因只回复一次。
2. **无配置与数据破坏性变更**：日记库启动时自动为旧 SQLite 库补充 `msg_ids` 列（JSONL 兼容），老行按空值处理；其余配置项与数据格式不变。

### 回访、撤回与群设置（#064）

- **回访与群设置撤回识别**：日记行新增保存合并批全部 QQ 消息 ID（`msgIds`），回访过滤按 `eventId`/`msgId` 全量匹配，合批首条或中间条撤回后整行不再进入回访上下文；撤回通知按当前会话从账本反查对应事件 ID 一并记录，群设置确认句任一 ID 命中撤回即失效；回访输出若含仍被撤回行的原文片段则拒发。

### 独立会话重建、模型与预设（#065）

- **重建归属与占用**：重建候选 id 跳过已被其他逻辑会话或快照占用的项，`already exists` 时仅在能证明属于本逻辑会话且预设一致时才复用，不再共享其他会话的活 agent；`restore` 跳过已占用的实际会话 id。
- **恢复误判与模型选择**：仅把会话级 not found 或无 cwd 错误判为不可恢复，provider/model/preset not found 等保留原 id；独立会话模型选择走会话级入口，不再调用会改写全局默认模型的 `sessionController.selectModel`；空 cwd 时仍携带 `agentPreset`，复用与恢复时核验预设一致。

### 工具权限门禁（#066）

- **分档放宽与外来工具容忍**：工具掩码改为先装限制与执行守卫再验证；宿主自有工具掩码失效或非主人档清单读不到仍失败关闭；外来自有层工具验证失败只告警一次并由执行守卫拒绝调用；能力策略异常回退旧档位规则。
- **保留入口与提示治理**：工具池与拒绝清单过滤 PTC 保留入口 `run_code`，仅剩该入口时识别为 PTC 根并跳过掩码、提示切回 standard 预设；权限提示附带简短原因且同一会话同一原因只回复一次。

### 受控回合、命令目录与频道接口（#067）

- **去重与群隔离**：`/v1/message` 检查 10 分钟冷却并统一正文与背景内容哈希；受控回合与唤醒占用改为按群隔离，宿主定时与手动群主动触发传入配置群列表，A 群运行或唤醒不再阻塞 B 群。
- **命令与提示词**：停用命令的名称与别名不再占用命名；图库提示按写工具（`gallery_save`/`gallery_edit`/`gallery_remove`）本轮可用性裁剪，不可用时只给只读说明。
- **旧框架下线接口过滤**：频道方法表与调用校验统一过滤已下线的 5 个日程接口与 2 个频道全局公告接口，并透传框架下发的 `deprecated` 标记。

## v1.5.2：收紧 DSH 版本要求并移除 0.4 之前旧版兼容

一句话：本版将 DSH 最低版本要求收紧至 0.4.0-rc.1，并按该基线移除旧宿主请求栅栏、旧版独立会话参数回退与旧桌面版模型选择入口等兼容代码，在保持 DSH 0.4 及以上行为不变的前提下精简面板鉴权与独立会话实现，同时同步测试夹具与扩展 API 文档。

### 升级注意

1. **DSH 版本要求提升至 0.4.0-rc.1**：`engines.dsh` 由 `>=0.2.0` 调整为 `>=0.4.0-rc.1`。DSH 0.3.x 及更早版本将在安装或升级阶段被明确拒绝；已安装旧版本的用户需先升级 DSH，或回退至 dsh-roost 1.5.0。
2. **无配置与数据变更**：本版仅收紧安装要求并清理旧版 DSH 兼容代码，不新增或变更配置项，不修改数据格式；升级后按常规重启 DSH 即可。

### DSH 版本基线与旧版兼容清理（#246）

- **DSH 版本要求收紧**：`package.json` 的 `engines.dsh` 由 `>=0.2.0` 提升至 `>=0.4.0-rc.1`，与 1.5.1 起工具权限掩码所依赖的 DSH 0.4 内核接口保持一致，避免旧内核安装后每轮因权限校验失败而拒绝回复。
- **面板路由鉴权简化**：删除旧宿主本地请求栅栏 `fence.ts` 及其测试；`route()` 移除 handler 仅接收 `(req, res)` 时的回退分支，`auth: 'required'` 路由在缺少宿主交回 Peer 时按失败关闭返回 403，非 owner Peer 与 `Origin: null` 仍保持拒绝；`PEER` 符号移入独立模块 `peer.ts`；`/status` 的 `fenceDegraded` 字段恒为 `false`，并移除前端不可达的降级提示分支。
- **独立会话创建与恢复简化**：`agent-v1` 创建独立会话仅发送 DSH 0.4 识别的 `sessionId`、`meta`（`cwd`、`agentPreset`）与 `agentOptions`，移除旧版顶层字段及未知字段参数形状回退重试；移除向 `agents.resume` 传入字符串的失效尝试与 `selectForNextRequest` 模型选择回退；保留旧会话不可恢复时的 `-v2` 确定性重建与 `session-` 前缀恢复逻辑。
- **模型选择回退收口**：`applyDefaultModel` 的 `selectModelFallback` 仅保留 DSH 0.4 的 `sessionController.selectModel`，移除旧桌面版 `remote.session.selectModel` 回退，并同步提示文案与注释。
- **测试与文档同步**：路由测试夹具补充 owner Peer，删除旧宿主栅栏与 DSH 0.3 兼容用例，新增 Peer 缺少 `principal` 时沿用历史语义放行的断言，更新版本与静态契约断言，重建 TypeScript、前端产物及扩展 API 文档。

## v1.5.1：移除逐句审核、接话判定对齐 V2、委派改为可选、官方接口对齐与 DSH 0.4 兼容

一句话：这一版移除逐句发送前审核并保留轻量代发决断，将接话判定内核、面板与去抖模型对齐 aurabot V2，默认关闭强制委派以恢复主会话本机工具，补齐回访记忆、群设置、受控回合、人格隔离、看图与提示词注入按可用工具裁剪，并对齐 QQ 官方接口变更与 DSH 0.4 独立会话接口；升级后须重启 DSH 以加载新预设与压缩阈值。

### 升级注意

1. **发送前审核已整体移除**：`review` 配置段、审核内核、`/review/*` 路由、「系统 → 审核」页、本地审核日志、`quota.review` 与逐句模型审核均已删除，旧配置中的相关键被忽略；仅保留面向扩展与模块代发主人私聊的轻量决断 `brokerReview`（800 字上限、仅认可「原样」或 `/`、无工具轮 120 秒、失败放行、不写日志与配置），且该决断现已遵守 `memoryOff` 与 `profiles.enabled` 开关。
2. **强制委派默认关闭并一次性迁移旧配置**：`chat.subagent.forceDelegate` 由 `true` 改为 `false`，`normalizeChatSubagent()` 以 `_schema: 2` 对旧配置（无标记或 `_schema < 2`）一次性迁回 `false`；主会话恢复本机文件、命令、联网与 MCP 工具，`roost_task` 保留为长任务按需派发入口。显式写入 `_schema: 2` 且 `forceDelegate: true` 的配置仍按高级开关生效。
3. **接话判定迁移至 V2 契约**：`normalizeDecide()` 以 `_schema: 2` 迁移旧配置，旧 `interjectChance` 100 迁为 `0.22`、静默时段默认 `[1, 8]`、旧话题相关度四键清空并告警；按群与按频道覆写收窄为 4 个白名单键，面板按 V2 形态重画；旧 `mode` 四档、`maxRepliesPerMin`、`shortAskMustReply`、`replyToMe`、`observe` 档与 24 键覆写下架，需按新面板重新设置。
4. **需要重启 DSH**：`cordis.patch.yml` 四个预设的压缩阈值由 `0.3` 下调至 `0.2`（保留率 `0.16`），两个子智能体预设与新增 `tool-web`、`tool-jobs` 工具面仅在重启后加载；对话收尾 `closing.text` 改为每段会话仅注入一次，重启后生效。
5. **新增默认关闭开关与独立配置项**：`security.adminFileConfirm`（管理员文件写工具逐次确认，默认 `false`）、`persona.switchNewSession`（换人格重置会话与模型套用标记，默认 `false`）、`roostHost.visionModel`（单独看图模型，留空沿用默认模型）。
6. **发布包内容变化**：D1、D4、D7 新增的 8 个运行时模块与文档入包（含 `group-settings`、`turn-request`、`autotelic-revisit`、`ext-command-catalog`、`host-online-media`、`host-broker-deps`、`host-persona-switch` 与 `docs/接话判定第二波.md`），打包文件数由 364 增至 372；前端 `client-src/client.ts` 由 38,391 行收敛至 350 行并拆分为 67 个 `client-src/modules/*.mts` 模块，二次开发需按 `client-src/assemble.mts` 装配口径进行。
7. **DSH 0.4 独立会话兼容**：独立会话创建同时携带旧版字段与 0.4 的 `meta.cwd`、`agentOptions`，在未注册旧会话因缺少 `cwd` 无法恢复时自动改用 `-v2` 等新 id 重建（旧版 DSH 可恢复的会话仍沿用原 id），旧会话数据保留不删；模型选择新增 `sessionController.selectModel` 回退。框架侧同步移除已下线的频道日程 5 接口与频道全局公告 2 接口，并区分「接收消息范围」与「主动消息开关」两个事件。

### 发送前审核移除与轻量代发决断（#233、020）

- **移除逐句 AI 审核层**：删除 `ts-src/review.ts` 及其构建产物、`review` 配置段、`quota.review`、审核队列与日志、`/review/log`、`/review/release`、`/review/clear` 路由、「系统 → 审核」面板页与相关文档；主回复、`qq_send`、脚本与扩展代发、频道发帖、主动发言等外发链路不再执行逐句模型审核，`brokerReview` 仅覆盖扩展或模块代发主人私聊场景。
- **代发决断接入记忆与人格开关**：`brokerReview` 复用 `memoryOff` 与 `profiles.enabled`，关闭记忆或档案时不再读取并注入旧聊天、事实与人物档案；`findBrokerProfile` 过滤禁用记忆的档案；最近聊天按来源与 `kind` 过滤并标注来源，传闻内容显式标注，去除 `list`/`recall` 的猜测性兜底；人格解析复用主会话的按人、按关键词与临时覆盖逻辑，按人切换人格时一并生效。

### 后台任务委派与工具权限门禁（#236、005、006、022、034、047）

- **委派改为可选**：`forceDelegate` 默认 `false` 并加入 `_schema: 2` 迁移；`TASK_TOOL_DESCRIPTION` 改为「仅长任务与耗时多步才派」，非强制默认轮不再注入 `TASK_TURN_HINT`；面板后台任务卡、README 与用户手册同步；`forceDelegate: true` 仍保留原生子代理与本机工具收拢行为。
- **委派实时资格复核**：`taskEligible` 在快照 `task.bucket` 之外增加带 TTL 缓存的异步实时档位查验（`roles.resolve`），仅在明确降权时中断或拒绝唤醒，查询失败与未知档位不误杀；接入 `wakeTaskReview`、低频运行中复核与配置保存路径。
- **收工具失败一律关闭放行**：`planByCapabilities` 与 `restrictTurnTools` 区分「合法无工具」与「清单读取失败」，后者统一判为致命错误；强制委派、一般主轮以及主动搭话、提醒、巩固、觉醒、自测等内部轮在限制未落地时均不运行模型轮并安全收尾，提醒轮不标记已发送以便重试。
- **主会话权限门禁收口**：实际工具清单为空时不因预知名放行；默认非强制轮同样执行权限校验并在读取失败时早退；原生子代理 `RAW_SUBAGENT_DENY` 与 `forceDelegate` 解耦、始终禁用；强制与非强制委派提示按本轮实际权限生成，子预设文案注明联网与 MCP 工具取决于子预设；强制委派保留只读工具时亦按实际权限生成提示。
- **第二位框架主人豁免与确认来源**：静默窗口豁免并入 `setup.roostOwners()` 全量主人集合并先解析角色；管理员确认提示附可信来源群名或会话短编号。

### 接话判定内核、面板与去抖模型对齐 V2（#237、#238、#240、028–033、038–040、049）

- **内核整体对齐 aurabot V2**：新增场景归属引擎 `group-scene.ts` 与 `decideGroupReply` 等价裁决；接入 V2 策略 12 键与 5 个触发开关（含戳一戳入口）、人格级唤醒词、时长静音 `/silent N` 与 `pace`、`quietPeriod` 自适应等待、`<await-reply>` 期望标记、`hooks.groupDecide`、`mood.chatty`、`mustMaxPerHour`、`ignoreAtOthers`，并将待处理插话计入配额；删除旧话题相关度、群冷清、`mode` 四档、`maxRepliesPerMin`、`shortAskMustReply`、`replyToMe`、`observe` 档与 24 键覆写；保留忽略词、决策链、`<<skip>>`、模拟判定与旁听记录。
- **面板按 V2 契约重画**：群聊策略页首屏展示主动接话、继续回应三态、插话概率、响应模式三档与五个触发开关，高级折叠区展示冷却、每小时上限、突发、必回上限、静默时段、对外静默、忽略 @ 别人、忽略词、唤醒词、自适应等待与按群/按频道 4 键覆写；决策链输出改为 `kind`/`tier`/`decision`/`reason` 中文化结构，并给出一次性 `_migrated.cleared` 提示；后续修复频道插话概率保存提交完整配置与版本标记、静默起止时间草稿成对提交，以及对外静默起止时间的本地草稿与成对保存（空白即双 `null`）。
- **去抖小模型独立模块与攒批接线**：新增 `debouncer-small` 与可选 tokenizer，实现 ONNX 分类器、WordPiece 分词、`ruleIncomplete` 规则回退、带 SHA-256 校验的模型下载（临时文件原子重命名、并发合并）、串行推理与失败退避；`roost-merge.ts` 判定点改为模型优先、规则兜底，命令与斜杠立即冲刷，异步判定带竞态失效与超时上限；首次判定按需后台安装、启动不联网，并提供 `DSH_ROOST_DEBOUNCER_OFFLINE=1` 沙箱零外呼开关。
- **接话遗留修复与结构清理**：按 V2 `joinTopic=3min` 与 `leaveTopic` 补全 `engagedUntil`/`joined`；`/active` 在全局 `responseMode=off` 时通过会话级覆写真正恢复；`mutes.json` 纳入 `DSH_CLEAR_NAMES`；面板旧键扫描收窄并还原运行期拼接键名；对 `group-scene`、tokenizer 与 `debouncer-small` 做零行为变化的结构清理。
- **审核修复的判定核心**：限流上限 `0` 视为不限；静默豁免先解析主人角色（含第二位框架主人）；统一 `mentions` 让「忽略 @ 他人」压住唤醒词；`<<skip>>` 释放判定状态，合批按真实模式计限额；引用归属独立于最近 8 条消息；撤回第二条后剩余消息不再卡死（重排判定与独立上限），`leaveTopic` 清理 `engagedRun`，按消息 ID 清除判定器待回复状态，按实际批次结算待处理消息，合批取最高优先级模式，`qq_send` 后续正文段更新等待信息且回复次数只计一次。
- **外发控制标记剥离**：所有 QQ 发送、`qq_send` 与 markdown 发送前解析并剥离 `<await-reply>` 内部控制标记与用户 ID，仅在发送成功后记录等待状态，发送失败或正文为空时不记录、不发送。

### 上下文分层、压缩与提示词按可用性裁剪（#230、#243、054、055）

- **收尾注入与压缩阈值**：`closing.text` 由每段会话重复注入改为每段会话仅注入一次（`createClosingOnce`/`closingTurnText`），重启、换会话或记录更新时可再次注入；`cordis.patch.yml` 四处 `thresholdRatio` 由 `0.3` 下调至 `0.2`，文档与面板同步「约 20%」口径。
- **提示词按本轮工具可用性裁剪**：现场教学提醒 `TEACH_REMINDER` 仅在 `persona_supplement` 本轮可用（挂载成功、未被拒绝且已注册）时注入；表情包段新增 `stickersHintText`，按 `gallery_list`/`gallery_show` 与 `sticker_pick` 的本轮可用性决定提供序号提示、路径清单或整段留空；主人档位规则句 `rulesFor` 在本轮无业务工具（仅剩输出通道）时不再承诺「可以正常使用工具」；`docs/上下文分层.md` 同步登记稳定段与动态段分工。
- **发言方式去重与措辞规范**：稳定段标题改为【发言方式·摘要】并指向上文唯一的【发言方式】正文，消除同名段落与悬空「动态上下文」引用；好感度文案由「夹到上限」改为「夹到允许范围」，避免误解为硬性截断。
- **工具权限掩码端到端复核**：新增真实 DSH 0.4 内核 20 项回归测试，覆盖 `chatOnly`、`deny`、人格空集与扩展 `deny` 四类场景的 D2 掩码，确认预测拒绝与实际发送工具一致、无工具集泄漏；测试框架矩阵同步注入被测内核并改用动态扩展端口，工具数边界复核 26/26 通过。
- **上下文 token 优化**：对接外部协作 D5 的上下文开销优化，按稳定段与易变段分工减少快照重发与重复注入。

### 人格、会话键与身份解析（#232、024、036、044）

- **换人格重置会话开关**：新增 `persona.switchNewSession`（默认 `false`），开启后经面板 `/personas/use`、扩展 `session.configure`、`/persona` 指令与人格切换回调四条入口重置会话并清除模型套用标记。
- **会话键职责统一**：区分会话键 `sessionKey` 与原始 `chatId`，面板、扩展与指令入口兼容解析，保留旧键映射；`/reset` 只清除当前人格键，清除人格 API 触发切换回调并按最终人格重置、清除临时人格。
- **按人指定人格作用域收窄**：按人指定人格仅处理可确认归属的会话，归属不确定时延迟到下次发言按实际会话判定；清除人格同样触发 `onSwitched` 收尾；扩展切换人格后同步刷新 `personaByChat` 缓存，防止 `/reset` 清错会话；代发决断中审核昵称不再把扩展使用的「你」误认作主人。
- **图片编号修正**：图片原始编号标签改为字符串拼接以避免注入标题漂移护栏误判，并在引用图混排场景中按原始索引编号。

### 管理员确认、安全与扩展钩子（#232、021、035、037、041、048、051、052）

- **管理员文件确认与并发隔离**：新增 `security.adminFileConfirm`（默认 `false`），开启后管理员文件写工具需逐次主人确认；确认闸门改为请求编号与队列多槽，避免并发请求互相覆盖；`consume` 先验后删，待确认、已批准、去重与消费均绑定来源会话与票据类型，A/B 群及危险命令与管理员文件之间互不消费；批准放行后继续走配额，复核按对应开关类型执行；写盘失败不再返回成功，`markSending` 失败不开启新轮。
- **外来配置合并与重复安装防护**：`ext-patch` 兼容 CRLF 配置、保留受管块内独立 `- insert:` 与用户 `mcp-*` 条目，增加重复 ID 校验防止重复安装及卸载残留；受管块重绘保留 DSH 设置页写入的模型配置项。
- **扩展钩子生命周期与文档**：`group/decide` 钩子接入注册与卸载，文档补充 `createActions({ hooks })`、`hooks.on('group/decide', fn)` 契约并同步 `docs/API.md` 与 `docs/extension.d.ts`；预热与注册前校验启用状态和撤回，初始化成功后才提交注册，失败或超时完整回滚，入参传副本且仅合并成功未超时的结果，集成修正超时定时器在 Node 22 下的挂起问题。
- **群设置与受控回合修复**：群设置确认重验撤回消息，增加 500 群容量校验与读回校验，停用命令释放已占用触发词；受控回合超时先以 `unknown` 占额、迟到结果按真实结局覆盖同一回执键，未送达释放额度；空消息仅在受理成功（2xx 且 `ok !== false`）后写入 10 分钟冷却，被拒释放冷却并计入忙碌状态；统一请求号来源，支持 `x-request-id` 请求头兜底，请求体与请求头不一致返回 400。

### 回访记忆、看图与提醒（#232、023、043、050）

- **回访记忆与旁听修复**：回访记忆增加 `memoryOff` 读取与发送前检查，撤回消息按消息 ID 排除；人格隔离读取键经 `unscopeKey` 归一为逻辑 `chatId`，覆盖真实回访链与记忆观察行；旁听 `observeFromRoost` 刷新用户活跃状态，人工日记命令写入的记录排除出观察；补首群被拒后跳转第二群的回归测试。
- **独立看图模型**：新增 `roostHost.visionModel`（留空沿用默认模型），设置后聊天图片由 `llmVision` 转述为文本交给聊天模型，`auto` 改询看图模型能力，失败回退且不丢正文；面板视觉设置区增加下拉，手册与 README 同步；大图不再静默丢弃，给出未看说明、压缩与编号提示。
- **入站图片失败占位**：`collectImages` 下载失败或非图片内容保留 `failed` 占位并标注原因，`planVisionEntries` 按图片原始 `index` 编号，引用图混排或首图失败不再错号。

### 市场、面板与前端体验（#232、008、011、025、046、D1、D3、D7、D9）

- **扩展市场分页与失败态**：前端市场改为每页 30 项、上下分页，筛选自动回到第 1 页，不超过 30 项时隐藏分页条；`updateAll` 透传 `warnings` 并区分未更新原因、已更新有警告、已更新但加载预热失败与需单独确认四类结果；批量更新进度不再残留旧安装终态，索引失败时保留旧列表与页码，三处进度清理定时器共用同一句柄。
- **面板目标选择与样式契约**：按群人格与按会话模型目标输入升级为搜索选择器，显示群名、平台与机器人，未选定只改草稿，未命中给出提示，候选为空时允许手填；新增 `docs/面板样式约定.md` 规范主题 token、边界与无障碍验收契约；损坏的提醒文件隔离为 `.bad-<ts>`（上限 3、隔离失败拒写、旧格式仅告警）。
- **外部协作前端与站点重构**：`client-src/client.ts` 拆分为 67 个 `client-src/modules/*.mts` 模块并由 `client-src/assemble.mts` 统一装配与漂移校验；面板交互、扩展架构与站点体验按 D1、D3、D7、D9 交付同步优化，桌面侧仅提供体验与可测试性建议。

### 测试、CI 与工程基建（#231、#234、012、016、026、042、D6、D8）

- **受影响选测与并行测试入口**：新增 `scripts/test-affected.mjs` 与 `test:affected`、`test:parallel`、`test:serial` 命令，基于差异文件与静态引用选取测试并支持未知回退全量；后续加固动态 `import()` 拼接与嵌套常量扫描、无法解析一律回退全量、重命名保留新旧路径、参数严格校验与基准校验；`test-affected` 去除写死版本断言。
- **覆盖率与 CI 稳定性**：新增 Codecov OIDC 覆盖率上传 job 与配置，按 8 片生成 lcov 并串行执行以规避单进程 OOM，覆盖率上传步骤容错且不设强制门禁；收窄 R5 高熵哨兵的整对象扫描为结果承载字段并加固落盘断言，放宽 `roost-host` SSE 等待至 20 秒，修复 Node 22 下定时器 `unref` 引发的测试运行器兼容问题；`release.yml` 发后自检轮询窗口由 32 次调整为 48 次（12 分钟），避免 npm 传播延迟误报。
- **测试套件性能与框架演进**：按 D6 将 `scripts/test-suite.mjs` 改造为按 `--shard i/n` 分片、默认最多 8 路并发作业、120 秒单文件硬超时、进程树回收与 flake 记录；按 D8 演进真机测试框架，支持注入被测内核、扩展动态端口与提示词—工具结果矩阵；补齐夜间静默时间敏感测试夹具与固定时间回归；新增仓库级 `AGENTS.md` CodeScene 改码健康度检查指令。

### 提示词注入收口、接口下线联动与 DSH 0.4 兼容（#244、057、058、063）

- **提示词各段按本轮工具可用性裁剪**：人格参考图提示 `roost-persona-refs` 增加 `persona_view_reference_images` 本轮可用性门控；管理员、群管与助手档位规则句在本轮无业务工具时不再承诺「可以用工具查信息」；订阅播报引用行仅在 `subscription_cancel` 本轮可用时才附调用指引；自我表达段按 `qq_menu`、`qq_sign`、`qq_name`、`qq_avatar` 逐项收紧；工具可用性快照在挂载标志缺失但注册清单可读时按注册清单判定，避免关闭 QQ 动作工具时误伤其它工具；稳定摘要改为指向「上文【发言方式】」。
- **宿主接口下线联动与撤回错误码**：`CHANNEL_QQ_FALLBACK` 移除 5 个频道日程方法与 2 个频道全局公告方法，保留子频道公告；`explainRetractFailure` 新增 `40064009`（已被其他成员撤回）与 `40064010`（已被本机器人撤回）提示，均不引导重试；日志「不接」前缀由笼统的「外接消息」改为来源会话名（群名或私聊昵称，缺失时回退会话 id 短码），场景判定理由中的示例代称改为中性「ta」。
- **DSH 0.4 独立会话兼容**：独立会话创建同时携带旧字段与 0.4 所需的 `meta.cwd`、`agentOptions`，仅在参数校验拒绝未知字段时回退单次重试；`already exists` 兜底优先恢复原会话，仅当恢复失败明确为「会话不存在 / 无 cwd」时改用 `-v2` 等新 id 并以 `<数据目录>/workspace` 为工作目录重建，会话映射、快照与恢复流程同步适配；模型选择回退顺序为 `agent.model.select` → `sessionController.selectModel` → `remote.session.selectModel`；句柄无可用 agent 时提前抛出明确错误。旧版 DSH 的创建、恢复与原 id 复用路径保持不变。

## v1.5.0：发送前审核、后台任务委派、混合式记忆整理与扩展体系升级

> **需要知悉的默认行为变化**（均从 **1.4.13** 正式版直接对比，配置文件中缺少对应新键时按下列新默认值生效；已显式写死的值保持不变）：
> ① **发送前审核默认开启**（`review.enabled: true`、`mode: 'tone'`），外发文本会先经一次模型审核，`tone`/`rewrite` 档默认「模型审核失败第 1 次即拦下不发」；不想要可在「系统 → 审核」关闭或改为 `passthrough`。
> ② **后台任务委派默认开启且默认强制委派**（`chat.subagent.enabled: true`、`forceDelegate: true`）：主人私聊中的多步/本机任务默认交给后台子会话执行，主会话在本机工具被收走时只保留聊天、派活与验收；需要 DSH **0.3.0-rc.3+** 的子智能体能力，不支持时自动降级为本会话直接工具处理并向主人提示一次。
> ③ **混合式记忆整理默认开启**（`memory.review.enabled: true`）：记忆整理前移到对话过程中与每 15 分钟补漏，凌晨巩固不再重复写入事实、人物档案与群印象；设为 `false` 可回退旧版凌晨巩固。
> ④ **新消息打断与纠正默认开启**（`chat.interrupt.enabled: true`、`hard: true`），消息合并最大窗口 `roostHost.merge.maxSec` 默认值由 `6` 改为 `10`（秒）。
> ⑤ **敏感操作授权中继默认开启**（`security.approval.enabled: true`）：扩展调用 `/v1/group/mute`、`/v1/group/kick` 时，原先带 `confirm: true` 直接执行，现在默认返回 HTTP `202` 并改为向主人私聊发一次性授权票据。
> ⑥ **提示词标记契约改为按会话能力动态裁剪**（`chat.marker.legacyContract` 默认 `false`），不再在所有会话教全部标记；设回 `true` 可恢复 1.4.13 的全量固定文案。
> ⑦ `cordis.patch.yml` 的私聊/群聊预设新增 `tool-web`（联网搜索/网页读取）与 `tool-jobs`（后台作业工具面），并新增两个子智能体预设，**必须重启 DSH 后才会加载**。

一句话：这一版新增默认开启的发送前审核、后台子会话委派与混合式记忆整理，补齐好感度、人格现场补全与稳定度观测、扩展脚本运行时与信任链、订阅中心、授权中继和一批面板与工具修复；**升级后建议先重启 DSH**，并按「升级注意」核对审核、委派、群管票据与备份范围的变化。

---

### 发送前审核（新增，默认开启）

1.4.13 没有发送前审核能力。本版新增 `review` 配置段、审核内核、「系统 → 审核」页与本地审核日志，覆盖主回复、`qq_send`、脚本与扩展代发、频道发帖、主动发言等外发链路（代码中共 7 处送审调用点）。

- **三种审核档位与四个场景**：`review.mode` 支持 `proofread`（只校对错字与用词，失败时走本地兜底改写后照发）、`tone`（调整语气，默认）与 `rewrite`（允许调整结构）；`review.scopes` 下 `group` / `c2c` / `guild` / `proactive` 四个场景默认全部开启，可分别关闭。`review.timeoutMs` 默认 `4000`（夹在 1000–30000 毫秒），超时预算从模型实际开始输出时起算，**不含排队等待时间**；排队等待上限为 `max(200, timeoutMs/2)`，排队超时记为 `busy` 并直接发送原文、不计入失败次数。
- **失败处理与降级语义（`review.onRepeatedFailure`）**：仅模型超时、模型报错、返回非合法 JSON 三类计入连续失败 `failStreak`，审核成功即清零；`busy` 排队超时与配额超支不计失败。`proofread` 档失败 → 本地校对错字后照发（`fallback`）；`tone`/`rewrite` 档默认 `onRepeatedFailure: 'block'`，**第 1 次模型失败即拦下不发**；若改为 `'passthrough'`，第 1、2 次仍拦下，**连续第 3 次起**才降级直发原文。发送消费点只拦截 `decision === 'blocked'` 的结果。
- **防误改护栏 `diffGuard`**：改写稿在采用前会核对数字集合、链接集合、`@` 集合是否守恒，以及非 `rewrite` 档下的否定词总次数、**分句位置向量**（防止把否定词挪到另一句改变意思）与长度下限（原文不少于 8 字时，改写长度掉到原文 60% 以下判为异常）。中文否定词统计先做非否定复合词最长匹配遮罩（如「别人」「特别」「非常规律」「休息」等豁免，明确不豁免「未必」「未免」「无法」等真否定），英文核对 22 个常见否定词并兼容弯引号与词边界。护栏拒绝改写时不算模型失败、也不拦发，而是把结果回退为**发送原文**（日志标记 `LOCAL_DIM_UNSAFE_REWRITE`）。
- **不送审的情况**：去空白后少于 4 字、纯表情/标点/纯数字、整条纯链接、整条纯 `@` 某人的内容自动跳过；超过 `review.maxInputChars`（默认 2000，夹在 200–20000 字）的内容记为 `skipped`（`too_long`），不截断后硬审。审核配额 `quota.review` 默认 `{ window: 'day', max: -1, per: 'chat' }` 即**不限次数**；用户自行配置额度后，超限记 `quota_exceeded` 并直发原文。
- **审核模型与提示词隔离**：`review.model` 默认空串表示跟随默认模型；支持 `provider/model` 或裸 `model` 写法（裸模型名用默认 provider 补齐，格式非法时告警并回退默认模型）。审核轮与插件过滤生成轮在 1.5.0 收口阶段改为**无状态直调 `llm.stream`**（独立 system 参数 + 单条 user 消息、不传工具、拒绝工具块，超时自请求开始起算，用量仅实跑时记录一次，`review.model` 用量归 `source: 'review'`），不再借用 DSH 会话，也不会把审核指令写进聊天上下文。其余走会话的系统轮（扩展 `runInProcessAction`）也已收口：运行前仅保留 `roost_task`、其余工具全部拒绝并在 `finally` 还原，读不到工具清单或限制未落地时不调用模型（失败关闭）。
- **审核页、路由与被拦回执**：「系统 → 审核」页提供状态卡、默认最近 50 条记录（接口 `limit` 默认 50，夹 1–200）、放行被拦原文与清空日志。对应面板路由（外部前缀 `/roost/api`，下同）为 `GET /review/log`、`POST /review/release`、`POST /review/clear`。日志落盘 `<dataDir>/review-log.json` 环形保留 200 条，前后文各截断至 1000 字。放行采用 `releasing` 原子占位（并发重复放行返回 `releasing`，超过 120 秒未完成的陈旧占位可重新领取；发送失败回滚为 `blocked`），放行写盘失败会中止发送不再硬发。`qq_send` 被审核拦下时向模型返回结构化回执 `{ ok: false, code: 'review_blocked', message: '…别原样重发，换个说法。' }`，避免模型原样重试。`humanAuthored: true` 强制按 `proofread` 审核的规则已在内核实现，但当前版本尚无接线的主人手写发送入口。

### 后台任务委派与异步执行（新增，默认开启）

1.4.13 没有子智能体委派。本版新增 `chat.subagent` 配置段（16 个配置键）、工具 `roost_task`、两个子智能体预设、任务台账与面板卡片。

- **默认开启与工具分工**：`chat.subagent.enabled: true`、`forceDelegate: true`（默认仅主人私聊可用：`allowInGroup: false`、`allowAdmin: false`）。开启且模型支持时，多步或需要本机文件/命令的任务通过 `roost_task` 派到独立子会话执行（工具支持 `start` 派活、`status` 查进度、`steer` 补充要求、`cancel` 取消、`resume` 继续、`retry` 重做、`accept` 验收、`rework` 返工共 8 个动作），主会话专注对话与验收；强制委派开启时主会话收走本机文件/命令类工具（若读不到工具清单则失败关闭，不带着本机工具硬跑）。显式把 `enabled` 或 `forceDelegate` 设为 `false` 不会被默认值覆盖。
- **DSH 版本要求与降级边界**：依赖 DSH **0.3.0-rc.3+** 的 `ctx.subagents`（`startActivation`）与可续聊 `spawn` provider。探测不到子智能体服务或缺少必要方法时标记降级，改为本会话直接工具处理，并向主人发送一次提示「当前宿主版本不支持后台子任务，已改用直接方式处理。」（进程内只提示一次）；`PRESET_UNAVAILABLE` 等能力/部署类启动失败同样走降级分类，容量、深度、权限、重复等业务失败不降级。子 preset 只在加载 `cordis.patch.yml` 时读取，升级后**必须重启 DSH**；若子 preset 未加载成功导致不可用，运行时会按 `PRESET_UNAVAILABLE` 降级并提示，不会静默回退继承父级 QQ 人格预设。
- **并发、超时与预算**：默认 `maxActive: 6`（全局同时在跑上限）、`maxActivePerUser: 2`（单用户上限）、`taskTimeoutMin: 30`（任务超时分钟数）、`dedupeWindowSec: 60`（重复派活窗口）、`resultMaxChars: 4000`、`maxTaskChars: 8000`、`reviewTimeoutSec: 120`（验收轮超时秒数，夹在 10–600 秒，兼容读入中间构建使用过的旧键 `timeoutSec` 并优先采用新键；中间构建的 `maxPerTurn` 读入忽略）。子会话模型用量单独归集到用量来源 `other`（按子会话 `meterKey` 记账）。
- **子智能体预设隔离**：新增 `roost-subagent`（带时间上下文、`tool-fs`、按平台启停的 bash/pwsh 与压缩/裁剪，无 QQ 人格、无 QQ 出站工具、无子级再派工具，且**未挂载** `tool-fs-search` 以避免本机缺该包时整个预设加载失败）与 `roost-subagent-workspace`（仅时间上下文与压缩/裁剪，供纯文本工作区任务使用），压缩参数与主预设一致（`thresholdRatio: 0.3`、`retainRatio: 0.16`）。
- **结果文件安全落盘（不自动发送）**：派活时可传可选参数 `filename`（纯文件名不超过 64 字符，字符集限中英文/数字/点/下划线/连字符，扩展名仅允许 `txt`、`md`、`csv`，拒绝 `..`、首尾点与 Windows 保留名）。子任务成功后把最终文本以独占新建（`wx`）方式写到 `<dataDir>/delegation/files/<taskId>/<filename>`（目录权限 `0700`、文件 `0600`、UTF-8 不超过 2MB，拒绝符号链接并核验 `realpath` 不越界，同名文件不覆盖）。文件只落盘、不自动发送；任务摘要和验收提示会给出相对落盘位置或中文失败原因（落盘失败不影响任务本身为成功终态）。
- **面板与只读接口**：聊天设置中的「后台任务」卡挂载即拉取任务摘要（卡内展示最近 5 条，无需先切到全部页签）并可查看只读列表；新增只读面板路由 `GET /tasks`（返回脱敏白名单字段 `id` / `state` / 时间 / 耗时 / 通知状态，不含目标、结果、指令与完整会话或用户标识，活跃优先、最多 20 条，非 `GET` 返回 405）。任务持久化在 `<dataDir>/delegation/tasks.json`，重启恢复时按中断语义收尾，不自动重跑。

### 对话打断、连发补充与提示词契约

- **新消息打断与补充默认开启**（`chat.interrupt: { enabled: true, hard: true }`）：1.4.13 在模型生成过程中收到新消息主要依赖原有排队/合并逻辑。本版对忙时新消息按 `1.5` 秒合并（同一条补充链最长 `10` 秒）；命中「不对 / 说错了 / 改成 / 算了 / 别发 / 停止 / 等一下」等纠正意图且本轮尚未调用工具时丢弃旧稿重新思考（硬纠正可中止当前模型轮，同一条链只硬重想一次，并保留 2 秒重打窗口）；平台撤回事件会把被撤回内容从待处理与引用候选中移除。判定允许本轮保持沉默（`<<skip>>` 或空正文）；最近 180 秒已发出的消息会作为背景注入下一轮（默认最多 5 条、每条 800 字，受 `chat.subagent.sentContextWindowSec` 控制，设为 `0` 可关闭）。出站统一兼容剥离模型偶发输出的历史 `<interruptible>` 标签（该标签从未在 1.4.13 正式版中启用，1.4.13 用户不存在标签失效问题）。另修复入站判定 `must` 模式此前未随批次透传到打断权限门的问题（现通过只读 `batch.mode` 传递，旧字段兜底）。
- **消息合并最大窗口默认值调整**：`roostHost.merge.maxSec` 由 `6` 秒改为 `10` 秒（连发碎片去抖等待 `incompleteWaitSec` 未变），显式配置过的值不变。
- **标记契约按会话能力裁剪（`chat.marker.legacyContract` 默认 `false`）**：1.4.13 的 900 段标记教学是一整条固定常量，不区分当前会话类型、工具与说话人档位，模型会被教一些当前用不了的标记。本版按会话能力生成教学行：群成员等非主人档不再教授只有 `canWriteFacts` 才能写、写了也会被静默摘除的 `remember`、`remember-here`、`replace`、`forget`、`mood` 标记；私聊专属的「告一段落」不进群聊教学；频道会话不教引用回复与按钮标记；未挂载撤回工具或框架交互未连接时不教对应标记。设为 `chat.marker.legacyContract: true` 可逐字节恢复 1.4.13 的全量固定文案（同时不拼接动态好感度文案）。另修复人物详情/记忆列表在快速切换时迟到响应覆盖最新选择的问题（加单调序号保护），以及会话标题本身已带「QQ · 」前缀时重复叠加成「QQ · QQ · …」的问题。

- **上下文按稳定与易变分层，减少重复注入**：DSH 会把 `systemPrompt.context` 各段合成一条 user 快照，任一易变段变化都会导致整份快照重新追加。本版将 `systemPrompt.context` 由 15 段收敛为 11 个低频稳定段（扩展上下文与规则、标记卡片与语音提示、表情包说明、人格参考图提示、记忆稳定段、人格正文与示例、自我表达、发言方式固定说明、近处指令、安全边界），把随轮次或说话人变化的内容——当前说话人与权限、好感度、订阅引用、场景、情绪、世界书与梗库命中、现场教学短提醒、按本轮能力裁剪的标记契约与发言方式、切人格当轮提示——改由当轮动态上下文拼入本轮用户消息；文案与顺序保持一致，主动搭话、提醒、后台整理、追问与子任务验收等非主轮路径也按同一口径注入。5 轮群聊实测中 runtime-context 快照由每轮追加（5 条、累计约 23K 字）降为仅首轮追加 1 条（约 2.8K 字），累计请求字符数减少约 44%；`memory.freezeSystem: false` 旧配置行为保持不变。

### 记忆整理、群印象与记忆工具（混合式整理默认开启）

- **混合式记忆整理（`memory.review` 默认开启）**：1.4.13 主要依靠凌晨集中巩固提炼事实、人物档案与群印象。本版把记忆提炼前移为「对话中按需整理 + 后台定时补漏 + 凌晨轻量收尾」：
  - **工具与手动入口**：注册仅主人可用的 `memory_review` 工具（同轮最多调用 1 次、同会话冷却 10 分钟）；面板「记忆 → 混合式整理」卡与 `POST /memory/review` 可手动触发整理并查看状态（手动不占每日批数预算）。群聊策略/记忆相关开关中新增 `memory.review` 功能开关项（`memoryReview`）。
  - **后台补漏与共享日预算**：每 15 分钟检查一次补漏窗口，默认候选行数达到 `catchUpMinLines: 50` 且距上次整理/尝试超过 `catchUpCooldownHours: 6` 小时才执行。`memory_review` 工具与后台补漏共享每日 `dailyBatches: 12` 批预算（按日预算状态先落盘再调模型，模型失败也计入已消耗批次，防止失败重试超额消耗每日额度）。窗口默认私聊回看 `privateWindowHours: 2` 小时、群聊 `groupWindowHours: 24` 小时，单批上限 `maxLines: 80` / `maxChars: 6000`。
  - **短期印象**：`memory.review.shortTerm` 默认开启（`enabled: true, inject: true, hours: 2, chars: 150`），仅私聊抽取 2 小时窗口短期印象并注入易变段 `memoryDynamic`（上限 150 字，不落长期 facts）。
  - **凌晨巩固瘦身与单写者**：开启混合式整理时，凌晨 `consolidate` 只做摘要、重要性打分/升降级、到期压缩、自述、相关链接、向量与保留策略，不再重复写入 facts、人物档案与群印象（避免双写者互相覆盖）；错过的日期由 `dueDay` 跨日最多回溯补跑 14 天。设为 `memory.review.enabled: false` 可退回旧版凌晨巩固写入路径，但关闭期间跳过的整理窗口不会事后自动补写。
- **群印象自动生成与按群控制**：`memory.chatImpression` 默认 `true`（自动生成开启，私聊/频道不建行，整理提示词顺带产出、不增加独立模型请求），`memory.chatImpressionChars` 默认 `120`（夹在 20–1000 字，落盘另按各栏上限截断）。`memory.chatImpressionInject` **默认 `false`**：群印象默认只积累、不注入提示词，显式开启后才加入当前群的稳定段 `memoryStatic`，与生成开关互不影响。
  - 群印象字段（气氛/常聊内容/印象）支持人工编辑锁定：手改过的字段记入 `ownerFields`（面板显示锁徽章），后续自动整理不覆盖锁定字段；quick-action `chatprofile.unlock`（或面板「交还自动」）可只解锁并保留文本，交还后恢复自动更新。
  - 每群支持 `autoUpdate` 控制（`true` / `false` / `null` 跟随全局，对应面板「自动整理：跟随全局 / 开启 / 关闭」）；自动写入在 `autoUpdate === false` 时跳过。
  - 防过期回写：每群维护 `editRevision` 版本号，自动整理前记录版本、写回时比对，若生成期间主人手改或清空过群印象，旧模型结果判为 `stale` 作废（不覆盖人工修改，并在 `chatSkipped` 统计中体现）。`chatprofile.clear` 现在保留该群的空行记录（三栏清空、清 `ownerFields`、递增版本号，面板显示「（已清空）」，可附 `disableAuto` / `noRegen` 同时关闭该群自动整理），注入提示词时跳过全空行。
- **「可能有关的旧事」不再自我回声**：1.4.13 在每轮检索日记前先写入本轮原话，导致刚入库的当前消息被搜回来、以「当时：……」的口吻重复注入提示词。本版在写入召回状态与渲染提示词前，按本轮入站事件 id 交集（短句如「好」也生效）与正文包含关系双重过滤自命中项；面板召回预览不传当前正文、行为不变，日记本体与撤回遗忘记录不受影响。
- **facts 向量候选扩充翻一翻**：只读浏览接口 `GET /memory/browse`（「翻一翻」）在关键词候选之外，可选叠加向量余弦相似度候选（默认阈值取嵌入配置的 `minScore`、缺省 `0.4`，固定取 topK `50` 条使翻页候选集合稳定），总超时 `1500` 毫秒或向量服务异常时回落纯关键词检索。向量只缓存在进程内 LRU（上限 `512` 条），零落盘，彻底遗忘后无向量残留；不改变 facts 存储结构与原有排序分页语义。
- **重排失败按模式退避**：记忆召回开启重排（`recall.rerank.enabled` 仍默认 `false`）后，1.4.13 在本地 cross-encoder 或向量重排失败时静默回落规则排序且每轮重试。本版在失败后按模式独立退避（配置 `recall.rerank.backoffMin`，默认 `5` 分钟，`0` 表示不退避；本地与向量各自计时、绑定失败时的模型实例引用），退避期内直接跳到下一优先级，成功一次即清除退避；重启进程即清零。
- **记忆导入与粘贴人格的隐私打码**：新增 5 类敏感信息识别（顺序固定为邮箱 → 身份证 → 手机号 → 银行卡 → QQ 号），邮箱保留首字符与域名，身份证需通过校验位、银行卡需通过 Luhn 校验，QQ 号必须带「QQ / 扣扣 / 企鹅号」标签才打码（避免误伤群号与时间戳），其余命中部分替换为等长 `*`，重复打码幂等。仅在记忆导入 `POST /memory/import`（配置 `memory.importMask` 默认 `true`，返回值附 `masked` 条数）与人格保存来源为粘贴导入（`origin: 'paste'`）时执行，普通手动编辑与新建不打码。

### 人物档案、好感度、心情与人格表达

- **好感度系统（新增，默认开启）**：新增 `affinity` 配置段与独立存储 `<dataDir>/affinity.json`（不并入上限 50 人的 `profiles.json`，好感度独立上限 200 人，超出按最近互动时间淘汰最旧并写日志；每人保留最近 100 条变动历史）。
  - 模型在回复中写 `<<affinity: +2 被夸了>>` 或点名 `<<affinity: 小李 +3 帮了大忙>>`（点名对象仅限本轮说话人或被 @ 的人，认不准忽略整条），宿主剥离标记并记分。功能开启（`affinity.enabled !== false`）时，标记契约动态教学段会写入对应标记写法、建议幅度、正反例与判定口径（`galgame` 偏包容默认 / `realistic` 有边界 / `custom` 自定义单段不超过 800 字）；若 `affinity.enabled` 关闭则不再教授，但**模型输出的标签仍会被剥离**，只是不计分。
  - 初始分：普通人首次记分 `initial: 60`，主人首次记分 `ownerInitial: 85`；分数范围 `-100` 至 `100`，内置九档等级名（极度排斥、厌恶、讨厌、反感、冷淡、熟识、友善、亲近、挚爱）。单条标记硬上限 `maxStep: 15`（解析层同样写死 ±15）；向外推分带渐近阻尼（70 分以上逐步阻尼，越接近满分越难涨）。提示词只对当前说话人注入一行「好感 N（等级名）」（`affinity.inject: true`）。
  - 建议幅度 `upMin/upMax`（默认 1–3）与 `downMin/downMax`（默认 1–5）写给模型参考，不作硬限制；`levels` 支持自定义九档表（默认空数组 `[]` 表示使用内置九档，空数组归一不再误报「档位非法」告警；非法非空表整份回退内置并写日志）。
  - 默认关闭的两项可选规则：`affinity.decay`（闲置掉分，默认 `enabled: false`，开启后支持 `linear` 或分档 `tiers` 模式、`idleDays` / `step` / `floor` 等参数）与 `affinity.budget`（全库总分预算，默认 `enabled: false`，默认 `maxTotal: 12000`）。
  - 面板入口：人物页新增好感列与「好感度」专节（分数、等级、趋势、最近原因，点开看因果链详情、手改分数、清零），支持 tiers 逐档编辑器、下次衰减倒计时、好感度导出（`GET /affinity/export` 直接下载 JSON）与设置项分组；共 7 条好感度路由 `/affinity`、`/affinity/one`、`/affinity/set`、`/affinity/clear`、`/affinity/decay`、`/affinity/diag`、`/affinity/export`。好感度数据只供主人面板查看，不向扩展开放读取路由。

- **人物备注、标签与详情闭环**：
  - 人物档案新增主人手写备注 `notes`（覆盖式写入、最多 `200` 字，`profiles.ts` `NOTES_MAX = 200`）与标签筛选。`notes` 只供面板查看，**不注入提示词**（不占 token、不打破提示词缓存），与其它手填字段一样记入 `ownerFields` 防模型自动覆盖，清空即交还自动提炼；「不再记住某人」会连同备注、标签等一并清除。
  - 人物详情路由 `/person` 补齐 `notes`、`style`、`persona` 等字段与「关于此人的记忆」分页块 `memories`（`offset` / `limit` / `hasMore` / `total` / `truncated`），`/memory` 的人物列表补齐同名备注等字段供编辑表单与备注搜索使用；跨会话按人检索日记改为 SQL 下推 sender 过滤（保留 5000 行扫描窗口与 `truncated` 语义，避免每次把全库拉进内存过滤）。编辑表单只提交改动字段（diff），人物记忆列表支持「加载更多」。已修复 `chat_look` 在异常分支中因 `refund` 声明在 `try` 块内导致 `catch` 抛 `ReferenceError`、真错误被覆盖且调用额度不退回的问题（现将 `refund` 提升到 `try` 外，查库失败或账本未开启时退回次数额度）。
  - **按记忆重写档案**：新增 `POST /person/rebuild`（仅面板路由，不开放 `/quick` 给扩展调用）。从跨会话日记（按 sender 身份匹配）与 facts（按 `about` 精确归属）取材，素材少于 `3` 条直接拒绝、不调用模型（最多取最近 60 条、每条截 200 字）。只让模型重写 `impression` / `tips` / `dislikes` / `style` / `persona` 五个字段，跳过 `ownerFields` 锁定字段，空值不覆盖旧值，备注/标签/称呼映射等一律不动；采用覆盖写而非追加。带同人冷却与全局单飞限制（冷却中返回 429，已有重建进行中返回 409），模型调用走后台用量来源 `source: 'background'`；模型返回后再次复核 `forgetVersion` 与「不再记住」状态，若期间被遗忘则丢弃结果并返回 409。已设为「不再记住」的人需先撤回该设置才能重建。

- **人格现场教学与补全（`persona.teach` 默认开启）**：
  - 新增 `persona_supplement` 工具与 `persona-supplement` 存储：补全内容写在侧车文件 `<dataDir>/personas/.supplements/<人格id>.md`（全局补全）与 `<人格id>/groups/<会话哈希>.md`（本群补全），**不改动人格主文件** `personas/<id>.md`。支持 `append` / `edit` / `remove` / `replace` / `clear` / `skip` 动作与按精确历史记录撤销（`undo`）。
  - 每个范围上限 `40` 行 / `4000` 字 / 单行 `200` 字，写满直接拒绝而不截断；每个范围保留最近 `50` 条变更历史；内容清空时删除空文件并原子写入。开关 `persona.teach.enabled: true`、`confirmDestructive: true` 默认开启：破坏性动作 `replace` / `clear` 需要同一人 120 秒内回复「确认」二次确认（可通过配置关闭二次确认）。工具调用走既有的主人教学权限门控。
  - 面板入口在人格编辑区（支持「当前人格 / 本群补全」视角切换与补全预览），新增 3 条路由：`GET/POST /personas/supplement`（POST 支持替换与清空，面板对整份替换/清空提供内联二次确认）、`POST /personas/supplement/remove`、`POST /personas/supplement/undo`。人格补全注入提示词时会随注入头登记管理。

- **人格参考图（新增）**：新增侧车素材库 `<dataDir>/personas/.refs/<人格id>/`（内容寻址存储，删除人格时级联清理）。只接收魔数校验通过的 PNG / JPEG / WebP（拒绝 GIF、SVG），单张不超过 `5MB`、每个人格最多 `8` 张，单张备注不超过 60 字。新增 5 条面板路由：`/personas/refs/list`、`/personas/refs/upload`、`/personas/refs/save`、`/personas/refs/delete`、`/personas/refs/file`（按图片 id 查表并带 `nosniff` 回传）。
  - 模型工具 `persona_view_reference_images`：仅当当前人格存在参考图且当前模型支持看图时挂载，每次最多读取 `5` 张（默认 3 张，`limit` 夹在 1–5，只返回 `reference !== false` 的图，工具内统一压缩到不超过 1MB 再送入模型）。工具 `limit` 参数声明中的 `minimum`/`maximum` 已按 DSH DSL 要求移除（否则 DSH 会因不支持数值约束关键字而拒绝注册整只工具）。

- **人格稳定度观测与写入护栏**：
  - 新增 `persona-stability` 模块与 `<dataDir>/persona-stability.json`：为当前人格正文、人格补全、人物档案记录锚点并保存事件环形日志（上限 `maxEvents: 500` 条）。稳定度分数 0–100（权重正文 `0.5`、补全 `0.3`、人物档案 `0.2`），分档为 ≥90 稳定、70–89 轻度漂移、50–69 明显漂移、0–49 大幅漂移、无锚点时 `unknown`。面板人格页新增稳定度卡片与锚点刷新入口，对应 `GET /persona/stability` 与 `POST /persona/stability/anchor` 路由。
  - 自动写入护栏默认 `stability.guard.mode: 'warn'`（**只记告警，不改写内容**）；可选设为 `'clamp'`（按日上限截断自动写入的新句与锚点漂移限幅，日新增人物档案句数默认 `maxNewProfileSentencesPerDay: 1`，自动锚点相似度下限 `0.35` / 人格自身 `0.6`，告警变更行阈值 `warnChangedLinesPerDay: 8`）或 `'off'`（连同 `stability.enabled: false` 完全关闭）。事实记忆信念限幅 `stability.guard.facts` 默认 `false`（开启后单日正向置信净增上限 `maxConfidenceUpPerDay: 0.5`）。手动改称呼映射、删除/撤销补全、手存群印象等操作也会补记对应层级的锚点与稳定度事件（旁路失败只记日志不影响保存结果）。

- **心情历史与自定义情绪项**：
  - `mood.json` 新增心情历史 `history`（三维 `valence` / `energy` / `sociability` 加 `reason` 与时间戳，最多 `200` 条按时间升序只留最新）。仅在反馈、冷却期外被触动、或 `set` 真正改变数值时记录，自动衰减不记录；从没产生过历史时不写 `history` 键，老部署的 `mood.json` 升级后逐字节不变。`mood.get()` 返回值不附带历史以免撑大提示词，面板心情页「变化记录」改读该历史（最多 200 行），「清空心情历史」只清历史不动当前心情数值，同时停写旧的独立心情环文件（旧文件保留不删，清数据白名单仍兼容清理）。
  - 新增自定义情绪项 `mood.emotions`（默认 `[]`，最多 `7` 项）：每项 `{ key, label, default }`，值域统一 `0`–`1`（默认落点 `0.5`），键名不能与内置 `valence`/`energy`/`sociability`/`reason` 等保留键冲突。模型可在 `<<mood: …>>` 标记中写自定义键（如 `烦躁=0.8`），或在面板拖动滑块设置，状态落盘到 `mood.json` 并随 `/mood` 接口下发；**当前版本只落盘与展示，不注入提示词**。
  - 来源统计新增「按场景」维度（`stats.sources` 返回 `scenes`，按群聊 / 私聊 / 频道（含频道私信 `dm:`）/ 未知拆分，与原有来源统计共用同一计数判据，扩展记忆等无会话来源归入未知），面板来源统计卡新增「按场景」四行小表。

- **梗库拼音首字母匹配与试查**：梗库匹配在字面匹配之外新增声母首字母检索（基于 `Intl.Collator('zh-CN')` 边界字表与多音字表计算首字母，不做全拼，环境不支持时退回纯字面匹配）与有限 ASCII 模糊匹配（如输入 `pf` 可命中「破防」）。自动注入每次最多 2 条；模型工具 `lookup_meme` 每轮最多查询 3 次。新增只读试查路由 `GET /memes/lookup`：面板「梗库」区可直接试查命中效果，不改动词条、不占用模型调用次数。

- **图库识图缩略图与并发上限修复**：图库整理时，前端生成缩略图的最小原图阈值调整为 `300,000` 字节（与后端视觉输入上限对齐，消除「原图超限但前端不生成缩略图」的区间死区）；超限时错误文案区分「图片尺寸问题（建议打开一次图库页生成缩略图）」与模型能力问题。同时修复连续 streak 类操作的并发封顶，避免并发堆积。

### 扩展系统、脚本运行时与扩展市场

本版扩展与脚本相关改动较多，面板集中在「扩展」一级分组下的「已装扩展」「扩展市场」「接口与令牌」等既有页签中，入口与旧版保持一致。

- **脚本形态接入与默认开启（`scripts.enabled: true`）**：市场索引中的脚本条目可安装、卸载与更新，扩展页新增脚本分区与权限确认文案。脚本权限为封闭集合 `SCRIPT_PERMS`（`fs:data`、`http`、`llm`、`panel:action`、`context:inject`、`memory:read`、`history:read` 共 7 项），安装与加载按声明拼出受限 `api`，未声明的权限不挂载；入口文件上限 256KB。关掉 `scripts.enabled` 后市场不展示脚本段、已装脚本不加载（不执行 `import`）；该开关不影响存量 `inprocess` 扩展。
  - 脚本窄接口 `api.llm` / `api.action` / `api.memory` 已接线：模型回退顺序与宿主主模型一致（含宿主全局默认模型）；`journal.inRange` 在作用域清单 `PLAN.journal` 登记并支持 `offset` 分页（`byDay` 等明确不登记）。相较开发中间版曾设过的硬限制，正式版放宽为：LLM prompt 只拒空字符串、不再设 8000 字上限，`maxTokens`（缺省 800）与 `temperature`（缺省 0.7）不再硬夹、非法值回默认，`system` 不截断，模型报超上下文时翻译为 `context_overflow`；`memory.search` 去掉 50 条上限并支持 `offset` 分页，返回值带 `offset`/`limit`；脚本 `send` 上限仍为 1200 字，但超长不再静默截断，而是返回 `{ ok: false, reason: 'too_long' }` 且不调用发送、**不扣发送额度**。异常统一转为 `{ ok: false, error }` 如实报错。
  - **执行形态（worker 与 inprocess）**：支持在独立 `worker_threads` 线程中运行脚本（`ext-worker-runtime` / `ext-worker-host` 双通道通信：上下文结果只走专用 `ctxPort`，`api.fs`/`api.http` 在 worker 内执行，`llm`/`action`/`memory`/`history` 通过 RPC 代理回宿主；动作超时默认 30000ms 终止 worker、上下文单次默认 2000ms 超时只放弃本轮不杀 worker、默认内存上限 96MB）。面板扩展行显示形态徽章并支持切换单脚本形态（写入 `scripts.perScript[id].runtime`）。
  - **形态兜底顺序（存量脚本不受影响）**：运行时形态判定顺序为 `scripts.perScript[id].runtime` > 脚本安装来源文件 `.source.json` 中记录的 `runtime` > **回落 `'inprocess'`**。`scripts.runtime` 默认 `'worker'` 只在安装那一刻写入新装脚本的 `.source.json`，不参与存量兜底——因此在 1.4.13 已存在或没有 `runtime` 字段的老脚本升级后仍按原进程内方式运行，不会被整体搬进 worker。
  - **worker 监督层**：带心跳监测（默认静默阈值 `scripts.limits.heartbeatMs: 6000` 毫秒、单脚本排队上限 `maxQueue: 4`）；崩溃后按 `1、2、4、8、16、30` 秒阶梯退避重启（假死不立即重开进程）；连续崩溃达到 3 次或连续假死达到 3 次时触发一次**持久化停用**（写入 `scripts.perScript` 配置，避免重启后反复拉起），任意一次运行成功即清零计数。面板可看到「退避中 / 已停用」状态与停用时间，`POST /scripts/retry` 或面板「重试」会清除持久化停用、清零计数并立即预热脚本。worker 内 `killing` 后不再复用旧实例，卸载时清理内部 id 集合。

- **扩展加载失败可见、可重试与五态健康标识**：
  - 预热或加载失败的扩展会被记入扩展健康表（原因截断至 300 字并记录失败阶段），不再只是日志里一闪而过。`extensions.get` 返回每行 `serviceState` 与顶层 `health` 汇总、`loadErrors` 列表，`extensions.status` 也附带 `loadErrors`；脚本市场列表同样补齐 `serviceState`。面板「已装扩展」顶部红字列出「N 个扩展加载/预热失败」及逐条原因与「重试」按钮。
  - 新增 quick-action `extensions.retry`：清除该扩展的退避与旧错误记录并异步重新触发预热（立即返回 `{ ok: true, waiting: true }`，未知扩展返回 404）；`POST /scripts/retry` 则面向脚本监督层恢复。
  - 静态服务健康归纳将扩展状态分为 5 态（优先级从高到低）：`disabled`（已停用，含工具被禁用/权限撤销/令牌停用等细分原因）> `broken`（加载/预热失败或配置/依赖/令牌缺失等异常）> `unconfigured`（必填配置未填）> `ok`（正常），输入信息不足时为 `unknown`。面板徽章固定使用中文说明文案（原因字段限长，不直接拼接原始异常堆栈或内部绝对路径），`broken` 状态徽章提供重试入口与原因悬浮提示。

- **严格模式 `extensions.strictRequired`（默认关闭）**：1.4.13 对缺少必填配置的扩展只在面板标红点提示。本版新增 `strictRequired: false`：开启后，必填配置缺失的扩展**禁止新启用或安装**，拒绝响应中通过 `reason: 'strict_required'` 与 `missing` 数组点名缺哪几项。
  - 判定只挂在启用/安装链上：**不拦截保存配置**（避免永远补不上必填项的死锁），**启动时也不自动停用存量已启用扩展**。
  - 覆盖链路包括面板启用闸（`enableGate`）、扩展市场安装内层闸 `install` / `installInner`（下载、备份、落位前拒闸，返回 `skipped: 'strict-required'`）、源码直装 `installFromSource`（先解包到暂存再过闸，拒闸不落位、不备份、不写令牌）以及「全部更新」`updateAll`（前置逐条过闸且每个 `install` 调用再传同一道闸兜底；闸抛错或返回异常时保守拒绝该项并记 `reason: 'gate_failed'`、`skipped: 'strict-required'`，不中断整批其余扩展）。市场 `installInner` 拒闸结果也统一补齐 `skipped: 'strict-required'` 字段，便于调用方区分跳过与硬失败。
  - 面板安装路由前置闸只对符合扩展 id 规则的条目过闸（被拒返回 HTTP 400），脚本 id（如 `9cron`）跳过扩展闸走脚本安装路径，避免误拦脚本。首次安装（无已装配置）天然放行。

- **扩展市场索引信任链与安装状态机**：
  - 新增 Ed25519 索引签名验证（`ts-src/ext-trust.ts`）。`extensions.marketVerify` 默认开启（不等于 `false` 即开启），`extensions.marketPubkey` 留空时使用内置官方公钥，支持三种公钥格式：PEM（含 `BEGIN PUBLIC KEY`）、裸 32 字节 Ed25519 公钥 base64、标准 DER SPKI 公钥 base64（带换行/空白也可），仅接受 Ed25519 算法。面板修改公钥/验签开关后热生效，无需重启进程。
  - **降级与硬拒边界**：官方索引对应的 `.sig` 签名文件暂时取不到时，降级放行并记录 `signatureState()`（原因 `missing`）；但一旦拿到签名却验签不通过或公钥格式非法，则硬拒绝返回 `VERIFY_FAILED`，**不再自动切换后备镜像源重试**（防止换源绕过坏签名）。
  - 安装与更新采用「先禁用（写入 `ext:<id>` 禁用标记）→ 校验清单指纹 `manifestStateOf` 与可读性 → 通过后才写入 `enabled: true`」的状态机；任一步失败保持禁用并返回 `verify_failed`，更新过程异常时在 `finally` 中恢复原有启用状态。
  - 卸载非手写目录的扩展时，先将目录改名归档到 `<extensions>/.trash/<id>-<时间戳>/` 而非立即物理删除（最多保留最近 `20` 份、超出删最旧；`rename` 失败时退回直接删除）。卸载扩展同时清理它的孤儿版本固定记录（见下文 pin）。

- **扩展间依赖声明 `requires`**：`plugin.json` 新增可选字段 `requires`（支持对象映射 `{ "other": "^1.0.0" }` 或数组 `["other"]`，数组等价于版本范围 `"*"`；版本范围支持 `^`、`~`、`1.x`、空格 AND 与 `||` OR）。预热前检查依赖是否缺失、未启用、版本不符或形成循环依赖（DFS 检测）：不满足时记录 `phase: 'requires'` 的失败原因并跳过本次预热，不再停留在 `warming` 状态。卸载一个正被其他已装扩展依赖的扩展时，路由返回 **HTTP 409 `reason: 'required_by'`** 并附带依赖方列表 `dependents`，`force` 参数也不能绕过此保护。扩展文档与清单类型同步补齐了 `form`、`overrides`、`ui`（含完整 `ExtensionUiSpec`）字段说明，消除「照文档写清单装不上」的假契约问题。

- **版本选择安装、版本固定（pin）与批量更新确认**：
  - 索引 `versions[]` 支持版本列表选择安装：在扩展市场与已安装列表可打开版本选择弹窗指定版本安装（默认仍装最新版）。索引项可声明 `minHost`（对比 `dsh-roost` 自身版本号，不满足返回 `host_too_old`，默认装最新也会检查）、版本级或整条 `revoked` 撤回（命中撤回返回 `revoked`；撤回优先于版本固定）。安装低于当前已装版本时标记 `downgrade: true` 并在弹窗中要求确认；指定版本不存在返回 `version_not_found` 并附可用版本列表。安装后在 `.source.json` 记录实际安装的 `version`。
  - 版本固定 pin：新增 `<dataDir>/ext-pins.json` 记录固定的版本与包哈希。安装时可 `pin: true` 或通过面板固定按钮（quick-action `extensions.market.pin`）固定当前版本。固定后「全部更新」跳过该项并在 `results` 中显式返回 `skipped: 'pin'`（区分 `pinned-hold` 与本地版本漂移 `pinned-drift`），不再静默消失；但**索引撤回（revoked）不受 pin 阻挡**。固定记录写盘失败不影响本次安装本身（返回已装成功并说明未固定原因），卸载扩展成功时自动清理对应 pin 记录。
  - 批量更新 `updateAll`：支持 `confirmScopes` / `confirmTier` 严格确认参数（仅严格 `=== true` 才算确认），L2 敏感权限变更项返回 `needs_scope_confirm` 与详细权限/风险清单供面板聚合弹窗一次确认；L3（需输入名称确认的核心接管类扩展）**不并入批量授权**，即使传了 `confirmTier` 也单条返回 `skipped: 'tier-confirm'` 供逐条走 `type-name` 确认。更新检测新增 `unknownScopesOf` 等不兼容权限预检，面板提前标注不兼容更新并引导逐条确认。严格模式 `enableGate` 同时覆盖前置批量闸与单条安装内层闸。面板「已更新 N 个扩展」提示改为只统计真正更新成功的条目（不再把 pin 跳过等 `ok: true` 的跳过行算进成功数）。

- **开发者模式、源码直装、热重载与工具调试**：
  - `extensions.devMode` 默认 `false`。开启后可使用「从 GitHub 源码直装」（quick-action `extensions.dev.installSource`，对应 `extMarket.installFromSource`）：仅允许拉取公开 GitHub 仓库 tarball（域名白名单限 `codeload.github.com` 与 `github.com`），下载解包到暂存后过严格模式闸再落位；与已有扩展目录冲突时返回 **409 `source_conflict`**，显式传 `takeOverSource: true` 才覆盖。来源记录在 `.source.json`（`kind: 'git'` 与自算目录 sha256，`verified: ''`）：不走市场索引、不做签名校验、**不参与市场更新检测 `detectUpdates`**，更新需重新手动直装。`devMode !== true` 时调用返回 403 `dev_disabled`。
  - 显式热重载：quick-action `extensions.dev.reload`（需 `devMode: true`）支持按入口内容 sha256 指纹变化重载 worker 形态脚本（重载先建新实例/新资源代再停旧实例）；`inprocess` 进程内扩展与脚本本地子模块修改后不会自动热重载，需重启 DSH 生效。
  - 工具调试 ToolDebug：需同时 `devMode: true` 且 `toolDebug: true`（默认均 `false`）。支持被动观测工具调用轨迹（`extensions.toolDebug.trace` / `extensions.toolDebug.clear`）与只读白名单试跑（`extensions.toolDebug.run`）：试跑除开关外还要求 `toolDebugAllowRun: true` 且请求带 `confirm: true`，白名单限 4 个只读工具（`roost_tools`、`roost_tool`、`roost_status`、`roost_delivery`）。轨迹记录在进程内环形缓冲（最多 `200` 条），参数与结果预览做脱敏并截断至 2048 字。

- **扩展资源作用域 `extensions.resourceScope`（默认开启）**：为每个扩展/脚本实例维护独立资源代（`extId + 递增 gen`），在停用、卸载、重载或宿主 teardown 时统一释放已登记资源。默认参数 `enabled: true, killGraceMs: 2000, disposeTimeoutMs: 1500, httpDefaultTimeoutMs: 30000, keepTempOnUninstall: false`。
  - 脚本侧新增受控 `api.timer`（`timer`/`interval`）与带 `http` 权限的 `scope.fetch`（自动合并作用域 AbortSignal 与默认超时）：只有显式使用这些接口登记的资源才会被自动回收；重载先建新代再停旧代，旧代释放不影响新代。配置 `enabled: false` 可一键退回旧行为——不创建作用域，同时也不再挂载 `api.timer`。
  - 边界说明：这只是「受邀登记的资源回收 + 显式 API」，**不是安全沙箱**——`inprocess` 脚本仍能直接访问 `process`、`fs` 或全局 `setTimeout`；需要进程隔离请选 worker 形态。临时目录回收、子进程宽限强杀与资源诊断路由属于后续规划，本版未实现。

- **历史消息只读出口与脚本 `api.history`**：新增 `POST /v1/history` 与脚本 `api.history`（两者共用 `extensions.history` 配置段，默认 `enabled: true`）：
  - 权限：默认 `scopeRequired: true`，扩展令牌须单独授予敏感 scope `history:read`（安装时需单独确认；脚本须在清单 `permissions` 声明 `history:read` 且 `allowScript` 为 `true` 才挂载 `api.history`）。设为 `scopeRequired: false` 后，持有 `memory:read` 的令牌也可调用。`/v1/history` 在路由表上静态 scope 为 `null`（由内部判定），鉴权失败返回 `403` 且 `reason: 'scope_denied'`。
  - 范围与上限：`crossChat: false` 默认只能查当前（或最近说话的）会话；`crossChat: true` 时可跨会话查询与调用 `op: 'chats'` 列会话清单，但**私聊会话一律拒绝跨会话访问且不出现在会话清单中**（`cross_chat_denied`）。`maxLimit` 默认 `500`（夹 1–2000，超限在返回中附 `clampedTo`）。`retentionDays` 默认 `0`（不限额外天数，按账本自身保留期），设置后 `from` 早于保留期返回 `retention_expired`。
  - 面板在「扩展」页提供「历史消息出口」一组配置控件（与上述 `extensions.history` 键对应）。
  - **四种操作与返回边界**：`op` 支持 `recent`（默认）、`chats`、`search`、`around`。附件只返回类型与描述（文件名/卡片标题），不返回 `payload` base64 与本地媒体路径；`search` 默认不搜附件名（可由 `searchAttachments` 开启）。`around` 的 `before`/`after` 默认各 20、先各自夹 0–200，再按窗口总行数（中心 + 前 + 后）不超过 `maxLimit` 做保中心比例夹取，只有窗口真的被夹时才返回 `clampedTo: maxLimit`（不再因无关的 `limit` 参数误报 `clampedTo`）。

### 扩展开放接口（/v1）与订阅中心

- **扩展权限 scope 由 20 个增至 24 个**（删除 0 个）：新增 `history:read`（只读但安装需单独确认）、`subscriptions:read`、`subscriptions:write`（敏感，安装需确认）、`mood:write`（敏感 L2，用于写全局心情状态，与只写扩展自身目录的 `state:write` 分开）。请求体上限 `2MB` 在 1.4.13 已经如此，本版未改变（仅同步了旧代码注释与文档中残留的「1MB」字样）。

- **订阅中心（新增）**：
  - 存储与调度：每个机器人独立目录下新增 `subscriptions.json`（订阅台账）、`subscription-dispatch.json`（投递调度状态）、`subscription-reports.json`（投递报告）三个文件；坏 JSON 不删原文件，落盘失败向调用方返回错误而不吞。Hub 台账只记来源、目标与状态，不存通知正文（上限 30 天或 5000 条）；支持按来源 `features` 特性声明过滤（每来源最多 50 个 feature、每 feature 最多 200 个目标来源）。
  - 投递语义：同一目标多来源去重支持 `mode: 'one'` 确定性抽签（按摘要比对选最小者，TTL 1 天），避免群订阅场景同一事件多家插件重复播报；投递串行执行（并发不超过 1），失败最多重试 6 次，退避从 5 秒起指数增长、封顶 120 秒。
  - 目标别名与授权：目标别名支持私聊别名（`owner` / `me` / `@owner` / `private` → 主人私聊）与群别名（`recent` / `recent-group` / `group:recent` → 最近一个有 `group_push` 授权的群），以及 `group:<chatId>` 去前缀写法；解析失败时注册阶段跳过该目标（允许结果为空数组），发布阶段返回 400（`notice.source` 不合法）。由订阅中心代发群消息时会自动补齐/核验 `group_push` 群授权；来源会话身份可由宿主按上下文补齐（`origins` / `notice.source` 允许只写 `type` 与 `id`）。
  - **重启限制（重要）**：来源注册表只保存在内存中，**DSH 重启后来源需由扩展重新注册**（已落盘的订阅记录保留，但重启瞬间未重新注册的内存来源无法立即投递）；不支持回调模式（`callbacks`）的来源返回 `unsupported`。
  - 扩展 HTTP 接口：`POST /v1/subscriptions/register`、`POST /v1/subscriptions/publish`、`POST /v1/subscriptions/unregister`（均需 `subscriptions:write` scope）与 `GET /v1/subscriptions/list`（需 `subscriptions:read` scope）。令牌归属按扩展 `extId` 隔离，查询或操作他人扩展名下的同名订阅返回 403。
  - 框架原生插件接入：框架原生插件可通过 `ctx.ext.call('dsh' | 'roost' | 'host', action, payload)` 调用白名单内的 4 个宿主动作（订阅相关注册/发布/注销/查询），插件归属标记为 `fw:<pluginId>`（插件 id 需匹配字母数字开头、含字母数字/下划线/连字符、1–64 字符）。
  - 面板只读接口：订阅页数据来自 `GET /subscriptions/board` 与 `GET /subscriptions/targets` 两个只读路由（外部前缀 `/roost/api`）。
  - 对话内查看与取消工具：新增 3 个工具 `subscription_records`（查投递记录）、`subscription_cancel`（取消订阅）、`subscription_deduplicate`（梳理重复来源）。**默认从每轮工具表收走**，仅当引用内容命中当前房间播报或用户文本提及订阅并带有查看/取消/梳理意图时才在本轮放行；群聊中仅主人或管理员可用、私聊仅主人可用，执行层再次核对当前房间与文本守卫，防止群友一句话越权退订。

- **`/v1` 其它新增与增强接口**：
  - **`/v1/send` 支持主动发送语音条**：请求体新增 `voice` 字段（单个文件路径字符串，不收数组），路径必须位于该扩展自己的**数据目录**内（非安装目录，且令牌必须绑定扩展 `extId`，否则返回 403），`text` / `files` / `card` / `voice` 至少给一个。向群发送语音前同样要求该群已具备 `group_push` 授权。扩展代发文本成功时也会记入「已发短窗上下文」（供后续打断/补充背景使用）。
  - **`POST /v1/llm.text`（纯文本单轮生成）**：复用现有 `agent:write` scope（不新增敏感授权确认）。不挂任何工具、不走附件服务、单轮 `llm.stream` 直调：入参 `prompt` 去空白非空、最长 `2000` 字，`system` 最长 `1000` 字（缺省使用简短单句输出提示），`maxTokens` 夹在 `16`–`400`（缺省 `120`），`temperature` 夹在 `0`–`1`（缺省 `0.7`）。`sessionId` 由宿主按令牌 `extId` 生成（扩展不可自报，防止串会话），用量按 `ext-llm` 来源仅实跑时记录一次；宿主未暴露 `llm` 服务时明确报错。
  - **`POST /v1/mood/nudge`（微调心情）**：需新 scope `mood:write`。只修改心情的 `valence`（愉悦度）分量：`delta` 必须是非零有限数字，单次夹在 `±0.5`，累加当前值后再夹在 `-1`–`1`，作为绝对值交给宿主 `mood.set` 落盘并记心情历史；`energy`、`sociability` 或自定义情绪键一律不透传。`delta` 为 0 或非数字直接返回 400 且不调用 `mood.set`（不留下无变化的历史记录），宿主未注入心情写入时返回 501 `not_configured`。可选 `reason` 截断至 60 字。
  - **`GET /v1/state` 增加可选目标列表 `targets`**：只返回脱敏标签与宿主已识别的别名（当前仅在已配置主人时返回 `[{ label: '主人私聊', target: 'owner' }]`，未配置主人时返回空数组），**绝不返回 QQ 号、openid 或 uin**；同时附带 `lastBucket` 字段并注明这是宿主最近一次真实说话的档位而非当前请求档位。

- **扩展界面垫片（ext-ui）跟随主题与子路径修复**：
  - 主题跟随解析 + 15 个主题令牌快照与重发：扩展自定义页面在主题变化时收到更新后的 15 项设计令牌（含 `--dsw-alias-*` 垫片映射），无需手动刷新即可对齐宿主深浅色主题。
  - **子路径部署 404 修复**：1.4.13 的扩展页接口基址写死根路径，部署在反向代理子路径下时扩展请求会 404。现改为跟随 `document.baseURI` 推导 API 基址，并兼容扩展页垫片前缀。

- **市场包缓存与权限确认体验**：市场安装改用内容寻址包缓存，安装过程中弹窗确认权限后不再重新下载整个安装包；包缓存清理 `sweepPkg` 挪到安装 `finally` 中执行并保护本次正在使用或刚创建的包（避免刚下载的缓存被并发清理误删）。同时修复 Windows 下原子写热路径的多余 `chmodSync` 调用，减少单次同步写开销。

### 安全、敏感操作授权与备份恢复

- **通用敏感操作授权中继（`security.approval` 默认开启）**：针对扩展群管与面板群管的高风险操作，引入「主人私聊一次性授权票据」机制（`ts-src/approval` 相关模块与宿主路由）。
  - **票据规则**：票据号形如 `apr_…`，只保存在内存（重启即失效），默认有效期 `ttlMs: 300000`（5 分钟，夹 30 秒–1 小时），只能单次兑换，只发送给**主人私聊（c2c）**、绝不发群。主人可通过票据按钮（按钮数据只带 nonce 与票据号前 8 位）或回复文本「确认」「取消」结算，只认主人私聊来源；票据绑定参数摘要（`argsDigest` 前 16 位十六进制），参数被改动后兑换无效。默认每会话最多挂起 `1` 条待批准请求（超出报 `E_BUSY`）、全局最多 `8` 条（超出报 `E_TOO_MANY`）。
  - **扩展 `/v1/group/mute` 与 `/v1/group/kick` 的兼容变化**：默认 `enabled: true` + `legacyConfirmFlags: true` 下，扩展带 `confirm: true` 调用不再直接执行，而是返回 **HTTP 202** `{ ok: false, pending: true, error: 'need_confirm', reason: 'need_confirm', approvalId, ... }`；主人私聊批准后，扩展携带同一 `approvalId` 重试（不带票据重试返回 400）才兑换执行，拒绝/过期/参数不符/重放返回 400 `approval_invalid`。`legacyConfirmFlags: false` 时不再接受裸 `confirm: true`（返回 400 且带 `approvalRequired: true`）；设 `security.approval.enabled: false` 则整体退回 1.4.13 旧行为。
  - **面板群管高危路由**：在默认 `legacyConfirmFlags: true` 下，面板原有的 `confirm: true` 仍保留直接放行（涉及禁言、踢人、撤回、全员禁言 `always` 模式、非 `list` 的入群审批处理等），不带 `confirm: true` 时返回 HTTP 200 的 `need_confirm` 提示；当 `legacyConfirmFlags: false` 时，面板带 `confirm: true` 也会改建授权票据。
  - **面板接口**：`GET /approvals`（返回脱敏只读摘要）与 `POST /approvals/resolve`（并发结算先到先赢）默认开启，设 `viaPanel: false` 后这两个接口返回 403。当前版本面板尚无独立的「待批准列表卡片」界面，批准入口主要在主人私聊消息；审计日志只记票据与操作摘要，不记参数原文。

- **危险命令深检与主人确认复核**：
  - **危险命令静态深检增强**：在 1.4.13 扁平正则规则之上新增分词深检层（先折叠引号拆词、跟踪 `cd` 目录上下文、跳过 `sudo`/`env` 等命令前缀及其参数）并扩充规则。新增覆盖：管道下载执行（`download-exec`）与解码执行（`decode-exec`）、`cd / && rm -rf *`、`find -exec`、`xargs`（含 `-I` 占位替换，以及 `xargs-delete` 无法静态确认删除目标时的保守拦截）、`ssh` 远端命令执行、命令替换递归、**同路径下载-执行配对**（如先 `curl -o p.js` 再 `node ./p.js` 才命中，而 `curl -o data.json && node build.js` 不误报）、变量整体根目录删除（`rm-var-root`：`$DIR` / `${DIR}` / `$DIR/*` 命中，`$DIR/cache` 这类子目录不误伤）、Python `-c` 内联 `shutil.rmtree`（`py-rmtree`，先剥离字符串字面量防误报）与 `os.system` / `subprocess(shell=True)` 递归深检（`py-exec`）。同时修复了 `grep` 字面搜索串被误判为命令执行的问题。
  - **确认闸门仅限主人私聊且失败关闭**：危险命令确认与改人物资料确认（`profileConfirm`）只在**主人私聊（c2c）**建立待确认单，群聊中不再生成待确认票据。放行或结算前实时重读磁盘上的 `config.json` 并核对主人身份、机器人实例、功能开关与参数指纹——配置读不出来时返回 `E_CONFIG_UNREADABLE` 失败关闭（宁可不放行），主人或实例不符同样拒绝。相关配置为按机器人隔离的 `security.*` 与 `selfExpression.*.confirm`。
  - **权限或配置变更后在跑任务撤权中止**：配置保存、功能开关变更（与 `/config` 同一口径）、主人别名变更或机器人实例变化后，宿主会复核在跑的后台委派子任务与本地后台任务队列：委派任务创建时固化权限/主人/实例快照，不再符合资格（关闭委派、收回工具范围、群聊委派开关关闭、主人或实例变更等）的任务立即中止为 `interrupted`（不自动重跑，结果标记未知）；本地后台任务在 `background.enabled` 关闭或对应类型移出 `kinds` 时，排队的取消为 `cancelled`、在跑的请求中止（带取消宽限）。同时按 `job.owner === childId` 定向清理该子会话派生的 DSH 后台作业（只停本任务的作业，不影响别的会话）。

- **备份内容边界、快照回滚与恢复安全**：
  - **备份 zip 排除项增加**：除 1.4.13 已排除的 `backups`、日志、`secrets`、ONNX 模型与运行时等之外，本版备份 zip 新增排除：`extensions/`、`deps/`、`roost/`（框架/插件/可重装扩展资产）、`bots/`（其它机器人实例的独立目录）、`tts-models`、`tts-runtime`、`tts-edge`（语音模型与运行时）、`media-cache/`（入站媒体缓存）、`background/`（后台任务运行台账与镜像）以及恢复/回滚暂存与通知标记文件。**注意**：`image-refs/index.json` 主索引会打进备份包（其中的图片 `fileid` 为明文，随备份边界走），运行态 `image-refs/wal.jsonl` 与 `*.tmp` 不进包。
  - **按机器人隔离（per-bot）支持**：新增环境变量 `DSH_ROOST_BOT`：设置后该机器人实例的数据目录切到 `<数据根>/bots/<id>/`（各自独立的配置、记忆、令牌与状态），共享资产（`extensions/`、`deps/`、`roost/`、`tts-*`、`onnx-*` 等）仍留在根目录。面板「系统 → 账号/迁移」提供迁移向导与卡片（对应 `GET /per-bot/status`、`POST /per-bot/migrate`、`POST /per-bot/rollback`）：接口只登记迁移/回滚请求，**重启 DSH 后才真正执行**；迁移前自动生成 `backups/pre-per-bot-*.zip` 备份。数据目录函数支持 `dataDir(botId)` 与共享目录 `sharedDir()` 分离。
  - **跨机器人恢复保护**：备份包清单写入 `botId`（含无 `botId` 老备份的兼容识别）。恢复到与包内不一致的机器人实例时会按四态检查拒绝跨实例混写（命令行工具提供显式 `--force-bot` 例外参数）；在 per-bot 模式下恢复老的无 `botId` 备份包会给出明确的 `legacy` 兼容警告。
  - **快照与恢复前自动快照**：新增本地状态快照机制（`backup.snapshots` 默认 `{ keep: 10, maxBytes: 0 }`，`keep` 保留最近 10 份）。面板备份页新增历史回滚卡（第 06 节）：`POST /backup/snapshot` 立即创建快照、`GET /backup/snapshots` 列出快照、`POST /backup/rollback` 预约回滚（快照不存在或已有冲突挂起任务时拒绝；接口幂等防重复），回滚在重启 DSH 时执行。更重要的是，**通过 zip 暂存恢复（`stageRestore`）之前现在会先自动创建一份 `before-restore` 快照**——快照创建失败会直接中止恢复（返回 500 `BEFORE_RESTORE_SNAPSHOT_FAILED`），不会产生挂起标记或改动现有数据。快照列表接口还附带 `legacyZips`（旧版整包 zip 数量与清单），面板第 06 节会提示用户去「导入备份（zip）」或对应整包的「用它恢复」入口恢复老 zip。
  - **恢复/回滚后的授权面清理与可见告警**：恢复或回滚完成后会重置敏感授权状态并生成 `authReset` 通知标记，面板备份页显示重新确认授权提示条，确认后调用 `POST /backup/ack-auth-reset` 清除标记。若授权清理环节抛错（1.4.13 及开发中期曾被空 `catch` 静默吞掉），现在会把脱敏后的警告写入返回结果 `warnings` 数组并打日志（单条不超过 200 字，脱敏覆盖 UNC 路径、Windows 盘符路径、POSIX 引号路径、`~` 家目录路径、键值形式的密钥、URL 内嵌凭据、Bearer 令牌与 JSON 敏感键），回滚本身仍视为完成；清理失败不会撤销已完成的回滚。恢复过程改用应用日志与原子标记（`restore-journal` 等），失败回滚路径与路径安全校验同步收口（拒绝反斜杠逃逸、盘符、ADS 备用数据流等不安全相对路径）。

- **清数据范围扩大（`DSH_CLEAR_NAMES` 由 37 项增至 79 项，净增 42 项/族，删除 0 项）**：清数据仍然采用**改名移动到 `backups/<时间戳>/` 而非物理删除**的安全机制（`DSH_KEEP_NAMES` 12 项保留名单不变：`config.json`、`secrets`、`personas`、`extensions`、`deps`、`onnx-models`、`onnx-runtime`、`backups`、`_backup`、`config`、`plugins`、`logs`）。新增的 42 项/族覆盖了 1.4.13 之后新增或此前遗漏的状态文件与目录，包括好感度（`affinity.json`）、按天用量目录（`usage/`）与旧账本（`usage.json`）、群印象（`chat-profiles.json`）、自驱观察/决策/状态/账本/等待名单/排期/日志等、人物档案与身份表（`profiles.json`、`persons.json`）、短期印象与梗概、笔记/提案/提醒/唤醒/接管/待处理状态、委派目录（`delegation/`）与后台任务目录（`background/`）、图片引用索引（`image-refs/`）与媒体缓存（`media-cache/`）、记忆整理状态与遗忘归档、审核日志（`review-log.json`）、投递/事件/菜单槽位/做梦/日记兜底文件、诊断日志（`activate-error.log`）与端口状态等。使用清数据后这些内容都可以在对应 `backups/<时间戳>/` 目录找回；像扩展 pin 记录（`ext-pins.json`）、脚本目录等仍未纳入清数据名单（上述 42 项净增数中已包含收尾阶段补入的 `autotelic-env.json`、`ports.json` 等缓存/诊断/端口状态文件）。

- **SQLite 数据库结构只读自检**：恢复/回滚/迁移之后、各存储打开之前会执行一次只读检查（只发 `PRAGMA table_info`、`PRAGMA quick_check(1)` 与只读 `sqlite_master` 查询，绝不 `CREATE`/`ALTER`/写库，库文件不存在直接跳过且不创建，也不触碰框架 `events.db`）。检查结果 `schemaHealth` 缓存在内存并随 `GET /backup/status` 下发：日记库缺可由打开流程自动补加的列时标 `autoFixable: true`，其余缺表/缺列/类型异常或损坏标 `needsManual: true`（不自动重建空库掩盖数据丢失）；自检异常标 `ok: false` 时面板备份页显示告警提示，不阻断宿主启动。

- **只读数据库浏览页（新增「系统 → 数据」页签）**：面板新增只读 SQLite 数据浏览入口（`GET /db/tables`、`GET /db/query`、`GET /db/export` 三条路由，外部前缀 `/roost/api`）。支持切换两个数据库：日记库（`journal.sqlite`，表 `journal`）与图谱库（`graph.sqlite`，表 `entity`、`episode`、`edge`、`suppress`）。采用只读连接（每次请求新开并在结束后关闭，不拖住 WAL checkpoint），只接受结构化筛选参数（表白名单 + 列白名单 + 参数绑定，**不提供任意 SQL 输入框**，`__proto__` / `constructor` 等原型键查表经自有属性判断，命中原型键时返回 400 拒绝而非 500 内部错误），库名与表名不匹配时明确报错。向量 `vec` BLOB 列与内部计数列不出现在列清单中，列表正文截断至 200 字（点开看全文），默认每页 50 行、单页上限 200 行，支持按日期范围与关键词筛选并导出 CSV（单次导出上限 `5000` 行）。

### 模型可用性、用量统计与工具加载

- **无可用模型时暂停调用与凭据冷却**：1.4.13 在模型缺凭据或服务不可用时仍会先创建/获取会话并发出请求，反复报错。本版新增 `model-availability` 探测层：
  - 模型目录缓存 30 秒，`listModels` 探测超时 8 秒；遇到凭据缺失/无效类错误（`MISSING_CREDENTIAL`、`INVALID_CREDENTIAL` 或无 provider 路由 API key）进入 **5 分钟**冷却；宿主不支持 `listProviders`/`listModels` 能力时只保留凭据冷却，不强做目录探测。
  - `agentFor` 在调用 `sessions.get` / `sessions.create` **之前**先执行 `requireModel` 预检：无可用模型时直接抛出 `ModelUnavailable`（错误码 `MODEL_UNAVAILABLE`），**不创建新会话、不发出模型请求**。四类标准提示文案为「暂无可用模型」「当前模型缺少有效凭据」「当前模型服务暂不可用」「暂时无法读取模型列表」。
  - 入站轮模型调用若抛出凭据类错误也会归因为 `ModelUnavailable` 并用 `warnOnce` 去重记日志（避免每轮重复输出日志），回给用户的错误消息使用该中文原因而非内部 JSON。`GET /status` 新增 `modelIssue` 字段供面板查看当前模型阻断原因，带 `?refresh=1` 请求状态接口可重置模型探测冷却。混合式整理执行前也会预检模型可用性，预检不通过时不扣减每日整理预算。

- **用量账本按天增量落盘与按来源/模型统计**：
  - **存储结构变化**：1.4.13 只有一本 `usage.json`，每记一轮同步重写整本文件。本版拆分为 `<dataDir>/usage/days/<YYYY-MM-DD>.json`（一天一份日桶）与 `<dataDir>/usage/last.json`（记录每个会话上次读数，防止重启后把累计值重复计账），每轮只写当天文件与 `last.json`（先写 `last.json` 保证中断幂等）。启动时自动一次性迁移旧 `usage.json`（先写暂存目录再原子改名目录，迁移完成后把旧文件改名为 `usage.json.migrated-<时间戳>` 保留备份，改名失败不阻断记账且下次启动只补改名不重复拆数据）。
  - **按来源归集**：`USAGE_SOURCES` 固定为 7 类——`chat`（主对话）、`review`（发送前审核）、`system`（系统轮）、`proactive`（主动发言/定时）、`background`（后台整理等）、`ext-llm`（扩展直调模型）与 `other`（含子智能体用量等），历史数据未归类的残差归入 `unknown` 桶。`summary` 新增 `bySource`（各来源 token、命中率与费用估算）与 `byModel`（按模型拆分 token 四桶）统计，旁路会话轮与直调流（如扩展 LLM 调用）在回报用量时经 `recordOnce` 归集、避免同一条消息重复计费。
  - **概览页图表**：「概览」页新增 **7 / 30 / 90 天用量趋势**（一次拉取 90 天、前端本地切换范围）、来源构成与模型构成图、缓存命中率条与耗时拆分，图表配有可读屏/可直接复制的 `<details>` 数据表回退；若旧账本只包含已定价模型的金额，会明确提示「旧账本只含已定价模型」。用量统计口径仍只统计 dsh-roost 自己创建的会话。

- **DSH 后台作业桥接（`background.dshJobs` 默认 `false`）**：`cordis.patch.yml` 为私聊与群聊预设挂上了 `@deepseek-ai/dsh-tool-jobs`（`completionDelivery: 'quiet'`），因此**重启 DSH 后模型工具面会出现 `job_output`、`job_list`、`job_kill` 三个工具与对应提示段，终端工具参数中也会出现 `run_in_background`**；`quiet` 只关闭空闲时的自动开轮通知，仍会把作业完成消息注入会话收件箱。`background.dshJobs` 控制的是本插件的镜像桥接而非工具本身：默认 `false` 时不订阅/不镜像 DSH 作业终态、不发回执；显式开启后把 `ctx.jobs` 的终态（`settled`）脱敏摘要（只存有限长度元数据）镜像到 `<dataDir>/background/dsh-jobs.json`（不进备份包），在面板「后台任务」卡底部只读展示（不提供取消按钮），并向主人私聊发送一次完成回执。要去掉 `job_*` 工具面本身需从 `cordis.patch.yml` 移除两段 `tool-jobs` 并重启 DSH。

- **本地后台任务台账与运行器（`background.enabled` 默认 `false`）**：区别于上面的子智能体委派，这是本地后台任务队列（状态五态 `queued` / `running` / `done` / `failed` / `cancelled`，落盘 `<dataDir>/background/tasks.json` 并带 `.bak` 备份与损坏归档）。默认关闭时行为与 1.4.13 一致（定时巩固与定时备份同步执行）。开启后：
  - 默认入队类型 `kinds` 为 `['profile-rebuild', 'gist-impression', 'mind-refresh']`（按记忆重写档案、群印象生成、心智刷新三类）；`consolidate`（定时巩固）与 `backup`（定时备份）虽在支持的全集内，但**不在默认 `kinds` 中**，需显式加入 `background.kinds` 才会走定时入队。入队失败（如队列已满，默认并发 `maxConcurrent: 1`、队列上限 `queueMax: 8`）会自动回退同步执行，不丢失当天定时任务；内部巩固任务不支持硬中断，取消或超时在模型请求返回后生效。
  - 默认超时 `timeoutSec: 600` 秒，取消宽限 `cancelGraceSec: 15` 秒；终态记录保留 `keepTerminalDays: 7` 天、最多 `keepTerminalMax: 200` 条。重启恢复时正在 `running` 的标为 `failed`（原因 `interrupted-restart`）、`queued` 的标为 `cancelled`，在途通知标为 `unknown`（**永不自动重发**），不自动重跑任务；完成回执复用投递防重机制避免重启重发。
  - 回执通知规则：`notifyOnDone: true` 下，`notifyTimer` 默认 `'failures'`（**仅 `timer` 定时来源默认只在失败时发通知**，成功不打扰；`'all'` 表示全部通知、`'none'` 全部静默），单条通知截断 `notifyMaxChars: 180` 字，每小时最多 `notifyMaxPerHour: 6` 条。
  - 工具与接口：`bg_list`（按状态过滤、条数 1–50）与 `bg_cancel`（按任务 id 取消）两个工具只在 `background.enabled === true` 且当前为主人时可用（不提供任意创建/执行后台命令的工具）。面板提供后台任务卡与只读 `GET /background/tasks`（默认返回 50 条、上限 200，同时附带 `dshJobs` 镜像只读列表）和取消接口 `POST /background/tasks/cancel`。

- **工具定义折叠（`chat.toolLoader.enabled` 默认 `false`）**：开启后减少每轮注入提示词的工具 schema 体积。常驻工具为 `TOOL_LOADER_ALWAYS` 的 8 个（`qq_send`、`qq_close`、`qq_send_file`、`qq_retract`、`chat_look`、`memory_search`、`memory_note`、`roost_task`）加上按需加载工具 `load_tools`；其中 `roost_task` 仅在后台任务委派开启（默认开）时由宿主挂载到会话上，委派关闭时常驻实际为 7 个核心工具 + `load_tools`。其余 **40 个**宿主工具归入 **8 个分组**按需延迟加载（折叠清单合计 48 个工具定义；DSH 预设自带的 `read`/`read_image`/`write`/`edit`/`apply_patch`/`pwsh` 与 MCP `mcp__*` 工具不在折叠表内）。模型调用 `load_tools({ groups })` 后由宿主重新按当前档位、人格与能力策略复核权限再注册，参数限制为最多同时展开 `maxGroups: 3` 组、有效 `ttlTurns: 3` 轮或 `ttlMinutes: 5` 分钟。能力页新增「工具定义折叠」卡片（可开关并查看 `savedTokens` 估算观测，卡片说明中 `roost_task` 的挂载描述以委派开关为准）。注意：需要模型接口支持工具增量更新（`toolUpdate`）；不支持该特性的模型通道下 DSH 会回退为发送全量工具表，省不到 token。

- **群管 8 工具聚合（`chat.groupTools.aggregate` 默认 `false`）**：默认仍注册原有 8 个独立群管工具（`qq_group_info`、`qq_mute`、`qq_join_request`、`qq_group_brief`、`qq_group_members`、`qq_mute_status`、`qq_retract_other`、`qq_ban_all`），行为与 1.4.13 一致。设为 `aggregate: true` 后只注册两个聚合工具，内部复用同一批处理函数、返回结构不变：
  - `qq_group`（只读，4 个 `action`：`info`、`members`、`mute_status`、`brief`）：非主人调 `qq_group` 时只允许 `action: 'info'`（`members` 与 `mute_status` 仅主人可查），`brief` 仍要求主人 + 私聊双条件。
  - `qq_group_admin`（主人写，4 个 `action`：`mute`、`retract_other`、`ban_all`、`join_request`）：写动作先判主人身份（要求 `bucket === 'owner'` 且有真实发送者 id，防止主动轮伪身份）；`join_request` 的 `joinAction: 'list'` 保持非主人可看。
  - 能力页默认档位与危险名单会自动把旧 8 名映射到新名；设 `legacyAlias: true`（默认 `false`）可额外挂载旧 8 名薄壳别名。配置读写两侧都做严格布尔归一（字符串 `'true'`/`'false'` 可识别，脏值回落默认关闭）。

- **`chat_look` 新增关键词检索与上下文摊开**：`chat_look` 的 `what` 在原有 `recent` / `chats` 之外新增 `search` 与 `around`（工具描述明确分工：`memory_search` 查长期日记摘要，`chat_look` 查消息账本原话）：
  - `what: 'search'`：按关键词查原话，关键词去空白后 1–60 字（LIKE 特殊字符做字面转义防通配符注入），可传 `today: true` 只看本地当天 00:00 之后的记录，支持游标 `next` 翻页（单次 `limit` 上限 50）。
  - `what: 'around'`：传中心消息 `messageId`（可用 `search` 返回的 `anchor` 或消息 id），`before` / `after` 各默认取 5 条、夹在 0–20 条摊开上下文。
  - 边界：只覆盖账本保留期（默认 7 天）内的记录；`source: 'journal'` 日记源不支持 `search`/`around`（传入明确拒绝）；已撤回消息按既有的三口径屏蔽；权限与额度口径同 `recent`（`chat_look` 的 `chatLookForMembers` 默认 `false` 仍不变）。同时修复群管摘要工具中本号自己发言显示为「（未知）」的问题：现在本号消息显示为「你」，且不再计入按人聚合的发言人列表。

- **火山引擎复刻音色支持**：豆包/火山 TTS（`tts.volcano`）新增 `customVoiceType`（默认空串 `''`，去空白截断至 120 字）与 `customResourceId`（默认 `'seed-icl-2.0'`，只认白名单 `seed-icl-2.0`、`seed-icl-1.0`、`seed-icl-1.0-concurr`，非法值回落默认）。`customVoiceType` 非空时优先走复刻音色分支（speaker 使用该值、资源 ID 取 `customResourceId`），留空则完全走原有预置音色路径；语音面板表单可填写复刻音色 ID，并对音色未授权/资源不匹配类错误码给出更明确提示（`/v1/tts` 同样生效）。

- **入站图片统一预处理**：新增 `prepareInboundImage` 作为入站图片统一处理入口（主链路与媒体组装均已接入）：GIF 按魔数识别后优先抽帧（默认最多 `4` 帧，范围 1–9），长图自动分段（默认最多 `4` 段、单段目标高度 `2048` 像素、最多切 16 段保护，触发条件为高大于 2048 且（高 > 4096 或宽高比 ≥ 3）），普通静态图超过 `5MB` 才调用压缩（未超限不找 ffmpeg、零额外开销）；单次 ffmpeg 超时 `30` 秒，所有异常都收敛为 `{ ok: false, reason }` 不影响本轮聊天。`collectImages` 支持多段结果展开并对单张失败做隔离（一张坏图不影响同批其它图）。把 `roostHost.compressImages` 设为 `false` 时整条预处理链关闭：不压缩、不抽 GIF 帧、不长图分段，未超限图片按原字节直通（含 GIF 原样 `image/gif` 送出），超限直接报 `too-large` 由上层给占位提示。

- **入站媒体缓存（`roostHost.mediaCache` 默认开启）**：`<dataDir>/media-cache/` 缓存入站媒体二进制，索引只存哈希键，**不落明文 URL 或 `fileid`**。默认上限 `maxMB: 200`（路由夹 1–4096MB）、有效期 `ttlHours: 24` 小时（按首次写入时间算，命中不续命，可配 1–720 小时）、单文件最大 `10MB`、最多 `2000` 项，超出按最近访问时间 LRU 淘汰；无后台定时器，惰性清理过期项，文件损坏时按未命中回源。设为 `enabled: false` 后完全不读不写、不建目录、不清理，立即退回原行为。缓存目录**不进备份 zip**。面板「表达 → 图库」底部新增缓存开关与状态展示，对应 `GET /media-cache/status`（只返回计数、容量、命中/未命中/淘汰数，不返回路径或文件名）与 `POST /media-cache/clear`（需请求体 `confirm: true`，关闭状态下为安全空操作并记审计）。以上面板路由仅主人可访问。

- **聊天图片引用索引与本地回填（`roostHost.imageRefs` 默认开启）**：为入站图片建立本地引用索引 `<dataDir>/image-refs/index.json`（默认 `ttlDays: 30` 天、`maxEntries: 2000` 条，分别夹 1–365 天与 100–10000 条），旁路采集不改动发给模型的消息 payload。索引只记 `appid` / `fileid` / `sha1` 前 16 位等元信息，`chatId` 与 `msgId` 只存加盐哈希（不存明文），文件权限 `0600`，索引过程零网络请求，保留窗口长于普通图片目录默认 7 天清理。运行态先写 `wal.jsonl` 再合并（`wal.jsonl` 与临时文件不进备份；主 `index.json` 进备份）。新增 `POST /image-refs/rehydrate`（主人面板接口，限频每分钟 10 次、突发 2 次）：根据索引把本地账本媒体目录中已存在的图片按 `sha1` 前 16 位与魔数校验后回填到图片缓存目录（零网络请求，依赖框架 `ledger.saveImages` 已开启留档，默认关；**当前不是从远端按 `fileid` 重新下载**，远端按 `fileid` 取回需框架后续提供接口）。

- **视频附件只补充元信息说明（不解析视频内容）**：收到视频附件时，若事件带有可用的大小或时长字段，提示文本从固定「（发了一段视频）」变为「（发了一段视频，约 X MB/KB，约 N 秒）」（大小夹到 4GB 内、时长大于 0 且夹到 86400 秒以内取整）；两字段都缺失或非法时保持原文案逐字不变。仅描述元信息，**不下载视频、不抽帧、不调用视觉模型识别视频**。

- **思考强度 7 档归一**：思考强度档位统一为 7 档 `off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`，支持中文别名（关、最低、低、中、高、很高、最高）与大小写归一，选档前先探测当前模型是否支持该档，不支持则不向模型传参。主人指令 `/effort`（别名 `/思考`）在 1.4.13 已存在，但旧版用法提示只有「低 | 中 | 高」三档；现更新为完整 7 档提示，并支持填「默认」恢复模型默认档位（模型与人格白名单同步放开 7 档）。

- **工具 schema 与 DSH 内核版本兼容修复**：
  - 移除了 `persona_view_reference_images` 的 `limit`（1–5）与 `bg_list` 的 `limit`（1–50）参数 schema 中的 `minimum`/`maximum` 字段：DSH 的 value-schema DSL 不支持数值约束关键字，带上时会导致这两只工具**注册即被宿主拒绝**（报 `minimum is not supported by the value schema DSL`）。移除后范围写进参数描述，实际数值仍由工具内部 `execute` 钳制。
  - 新增工具服务接口兼容层（`permissions.ts` 的 `bindToolScope` / `listToolNames` / `readToolSchemas`）：1.4.13 只调用 `tools.schemas()` 读取工具清单，新版 DSH 内核部分接口改为 `getAll(scope)`。兼容层自动适配旧 `schemas()` 与新 `getAll(scope)`（并把 agent 作用域绑入），统一服务于能力页工具池读取、按轮权限收工具（`restrictTurnTools`）、强制委派主会话工具清单与二次核验。读取清单失败或为空时按**失败关闭**处理（尤其强制委派返回 `fatal: true` 放弃本轮，审核轮/收权轮不静默放行全量工具）。

### 面板导航与个性化

- **新增四个页签入口**：七个一级分组名称与顺序与 1.4.13 保持一致（概览、人设、表达、群与频道、能力、扩展、系统），组内新增以下二级页签：「扩展」组新增「指令管理」（`commands`）与「插件过滤」（`plugin-filters`）；「系统」组新增「审核」（`review`，位于权限/安全相关页之后）、「订阅」（`subscriptions`，只读订阅台账/投递视图）与「数据」（`db`）。「权限」页延续 1.4.13 按 `FEATURE_HOME` 分发开关到各功能页的做法：本版功能开关注册表由 **36 项增至 43 项**（新增发送前审核、混合式整理、新消息打断、出站近似去重阈值/窗口/最短长度、后台任务委派共 7 项；原「出站近似去重」开关改绑新键 `chat.outboundDedup.enabled`），权限页只保留汇总与跳转链接。

- **页签右键菜单、改名、固定与链接动作**（纯面板层，只写入当前浏览器 `localStorage`，不写服务端配置）：
  - 二级页签右键菜单提供 9 项：刷新此页、上移、下移、复制链接、在新标签页打开、重命名…（自定义显示名最长 12 字、同组内不可重名，存于 `roost.ui.labels.v1`，弹窗可清除恢复默认名）、固定到组顶 / 取消固定（存于 `roost.ui.pins.v1`）、隐藏页签（可在恢复菜单中找回）、去个性化管理。
  - 一级分组同样支持右键菜单（去个性化管理本组、重置本组顺序、隐藏本组页签等 3 项）。原有外观与顺序存储键 `roost.ui.v1` 的 6 字段结构不变，兼容已发布扩展在 `plugin.json` 里写的旧组 id（如 `group` 经别名映射到 `channel`）。

- **外观实时预览**：「概览 → 个性化」中的强调色、卡片背景（颜色/透明度）与动效改为**草稿态实时预览**：调整即应用到当前界面并显示未应用提示条与样例预览卡，可点「应用」写盘或「取消」恢复原外观；切页时未应用的草稿自动丢弃。扩展页主题跟随开关在应用后生效。

- **插件过滤生成助手（新增「扩展 → 插件过滤」页签）**：1.4.13 没有图形化的插件过滤规则生成入口（过滤内核在框架侧）。本版新增 5 条主人面板路由（`GET /panel/plugin-filters/plugins`、`POST /panel/plugin-filters/generate`、`POST /panel/plugin-filters/check`、`PUT /panel/plugin-filters/save`、`DELETE /panel/plugin-filters`）：
  - 要求框架版本 **≥ 1.2.6-beta.2**（通过框架接口 `/api/plugins` 是否具备 `filter` 字段做能力探测）；框架过旧时接口返回 HTTP **426** `framework_too_old`，面板提示升级框架或到框架面板手动配置并禁用生成操作；连不上框架返回 502。
  - 用法：描述想要的过滤规则（不超过 2000 字），由模型生成候选过滤表达式（模型调用超时 15 秒，含上下文预算整体流程界面提示约 30 秒，样例条数不超过 50 条）；生成结果**绝不自动保存生效**。需先经 `check` 做表达式诊断与样例 dry-run 预览，确认无误后由用户主动点「确认启用」才通过 `PUT .../save` 写入框架，或调 `DELETE` 清空过滤表达式。

- **指令管理与自定义覆写（新增「扩展 → 指令管理」页签）**：1.4.13 只能简单禁用指令或做基础配置。本版新增 `commands` 配置段（默认 `enabled: true, disabled: [], overrides: {}`）与 `POST /commands/save`（保存时清理 `__revision` 并同步配置，写盘后经 `recheck` 复核在跑任务）：
  - 触发名与别名：可为指令配置别名（含指令声明自带别名合并后**最多 `4` 个**）或禁用特定触发名；覆写总数上限 `maxOverrides: 256`、指令名长度不超过 16 字符。只禁用主名且仍有其它别名可用时标记 `hidden: true` 保留隐藏入口，全部触发名被禁用则不上报给框架；兼容旧 `commands.disabled` 名单。内置 17 个框架保留命令名不能被占用为别名。
  - 权限与冷却：权限刻度 `authorities` 只接受 `1`–`5` 整数（5 主人、4 管理员、3 群主/群管、2 助手、1 普通成员），且**只能比指令声明的权限更严格、不能放宽**；权限查询失败时按无权限拒绝。支持按「指令 + 会话 + 用户」维度的内存冷却时间（上限 `maxCooldownSec: 86400` 秒，默认 0 不限制；**重启进程即清零**，被权限或禁用拒绝的请求不占冷却额度，只有执行成功后才写入冷却时间）。`overrides` 键结构在 `DEFAULTS` 中预置空对象以防配置裁剪丢键。
  - 框架插件命令只读展示：当框架能力表声明支持 `commands.list` 时，指令管理页展示「框架插件命令（只读）」区，经 `commands.list` RPC 拉取（超时 3 秒）并做白名单字段映射、最多展示 500 条（超出标 `truncated` 并保留总数 `total`），展示来源、名称、说明、用法与权限标记；该区**只读不可编辑、不可禁用**（`POST /commands/save` 对 `framework:` 开头的键返回 404）。框架不支持该能力或读取失败时静默降级为只显示说明文字，不影响其它区。能否使用取决于框架是否提供 `commands.list` 能力，不硬绑具体版本号。

- **品牌图标换为鸟巢、数据库（只读）页布局修复**：插件包根新增彩色鸟巢 `icon.svg`，并在 `package.json` 声明顶层 `icon`、`exports["./icon"]` 与 `files` 白名单，使 DSH 插件管理器的 `dsh-roost` 卡片与面板侧栏 `Roost` 图标（单色鸟巢，随主题适配深浅色）统一换新，**重启或重载插件后生效**。数据库页修复：
  - 主按钮（库切换选中态与「筛选」等 `roost-btn roost-primary` 组合）恢复主色底与前景白字，悬停保持主色底仅轻微提亮，不再因选择器优先级被刷成浅灰底或黑底黑字；
  - 库切换的表下拉外层与按钮统一为 220px 同宽，外层与内层不再出现错位小框；
  - 表格改为固定列宽布局（`table-layout: fixed` 与 `colgroup` 列宽），`id`、`chat_id` 等超长短列单行省略并支持悬停 `title` 查看完整内容，正文等长文本列最多显示 3 行（点开一行仍可查看完整摘要），表头底色改用主题变量以适配深浅色主题，窄面板下在表格容器内横向滚动；
  - 筛选栏按控件类型分配宽度（日期框定宽、关键词与 `chat_id` 弹性伸展），窄面板自动换行且右端不再裁切；顶部说明文案同步为「列表里正文最多显示 3 行，点开一行看全文。」。

### 其它工具、媒体与运行修复

- **主动任务投递回执与重启防重（`purpose` 目标跟进、`speakup` 主动搭话、`awake` 追问、`wakeup` 互动召回）**：1.4.13 的主动任务链重启后难以区分「平台已受理但本地状态尚未落盘」与「确实没发出去」，存在重启后把同一条主动消息再发一遍的窗口。本版新增统一的 `delivery-receipt.ts` 投递回执口径：
  - 发送返回值统一分为五类：`sent`（平台已受理且非审核中）、`review`（已提交平台审核/待审，不算送达也不算失败）、`dry`（试运行拦下）、`definite`（明确未发：去重跳过或白名单错误码 `disabled`/`quota`/`rate`/`no-authz`/`bad-request`）与 `unknown`（其余网络异常、无错误码或超时一律保守归为 `unknown`）。只有 `definite` 被明确判为未发，其余拿不准的一律按「可能已发」处理。
  - 每次投递生成幂等键 `attemptId` 并作为 `requestId` 传给发送通道（多段消息首段用 `attemptId`、后续段用 `${attemptId}:${i}`）；`speakup`/`awake` 在发送前先落盘 `inflight` 标记、`wakeup` 先落盘 `pending` 标记，发送完成后再清除或结算。
  - 启动时若读到上次崩溃残留的在途标记，按「可能已发」结案且**本轮不重发**：主动搭话把下次触发时间至少顺延到 `inflight.at + minIntervalMinutes`；群追问计入当天已用次数并进入退避间隔；互动召回把该窗口等价补记为已用周期。`purpose` 目标跟进在生成前即占用当日次数，发送结局映射为 `sent` / `silent`（含空回复、试运行、去重跳过）/ `unknown`（含平台审核中与结果不明，**不自动重试**）/ `delivery-failed`（明确未发），只有真正发出（`sent`）才回写跟进的 `tries` 尝试次数，避免未发出的事实到期反复生成、反复消耗额度。整体遵循 at-most-once 原则（宁可极少崩溃窗口下漏一条，也不重复发一条）。

- **自驱引擎观察按会话隔离、证据守卫与旧式工单收口（仅影响开启自驱的用户；`autotelic.enabled` 默认 `false`）**：1.4.13 的自驱观察全局混用，跨群观察可能混入同一决策窗口，执行中窗口内容变化也缺少统一的签名复核。本版对开启自驱的部署做如下收口：
  - **观察按房间归属与切窗**：自驱观察行新增 `chatId` 字段（本地来源如情绪/活动/手动备注留空）；`source === 'chat'` 的行必须带 `chatId` 才进入对应房间窗口，没有 `chatId` 的旧聊天观察行既不进入任何房间窗口、也不混入本地窗口；非聊天来源单独合成一个本地窗口。只同步允许的房间（主人私聊；群聊按响应模式非关闭才采集；房间口径未知时保守跳过并只告警一次）。每窗取最近最多 40 条，窗口不足 2 条或不足 2 个不同时间戳时本轮不成窗；候选窗口计算内容签名（`windowSignature`）并维护最近 64 个已见签名去重，被拦或延后的窗口签名写入落盘等待名单 `waiting-observations.json`（上限 `256` 条，同签名不重复加入）。
  - **意图证据与房间绑定**：房间绑定的意图生成不再注入全局技能索引与人格摘要前缀。候选行动的证据引用（`evidence`）必须为 **2–8 条**且全部来自当前窗口内的观察 id，并覆盖**至少 2 个不同时间戳**（证明「不同时刻多次注意到」而非同一条消息反复出现），不满足直接作废该候选。带快照/房间/证据的行动单在执行前以及每个异步步骤返回后都会复核窗口签名、房间是否仍允许与等待名单状态；不满足时不再继续执行后续步骤，而是以 `blocked` 终态记入自驱账本（`autotelic-exec` 将 `blocked` 与主动放弃/拒绝的 `abandoned` 区分开），避免跨窗误执行。带证据快照字段但签名或房间伪造/不匹配的行动单同样直接拒绝执行。
  - **手动旧式行动单须显式 `legacy: true`**：调用 `POST /autotelic/execute` 提交只含 `steps`、不含 `evidenceSnapshot`/`chatId`/`windowSignature`/`windowKind`/非空 `evidence` 的旧式草稿时，1.4.13 默认按旧路径放行；现在**默认拒绝**（返回 HTTP 409 且 `status: 'rejected'`），只有显式写 `"legacy": true`（严格布尔 `true`）才允许走旧式兼容路径。该兼容路径不受上述房间/窗口签名/等待名单守卫保护（仅受自驱总开关、面板路由权限与执行器三级分级/硬禁区/确认队列保护）；若工单本身带有证据快照等触发字段，即使写了 `legacy: true` 也不能绕过快照/窗口/房间校验。

- **发图前核对线上素材副本，失效自动重传，不再静默丢图**：1.4.13 仅凭本地缓存的 `qqbot-media://` 引用与估算有效期复用官方素材池里的副本，遇到素材被面板、官方控制台、其它实例清空或到期回收时仍会拿着失效引用去发，平台拒收后正文又降级为剥掉图片的纯文本，群里只剩文字。本版在复用任何线上副本前先向官方素材池核对 `imageId` 是否仍在（`listImages` 分页拉全、宿主端 8 秒共享快照并合并并发请求，一轮多张图只查一次；探活失败或无法确认按不可用处理保守重传，未注入该能力的旧调用方保留原行为）：仍在才复用，明确已不在就清掉对应图库/路径缓存映射后重新上传，并记录「已不在（可能被清空/过期），重新上传」。配额对账与发送前探活共用同一快照与清理口径，不再因清单分页而跳过。带图消息被平台拒绝（4xx，如 `40034008`）时不再把图片剥掉降级纯文本：用到的若是复用副本，会先作废旧映射、重新上传、以新引用重试一次（内联图与带尺寸独立图均覆盖），仍失败才按纯文本降级并记录含 `imageId` 与重传次数的日志；纯文字消息的降级行为不变。此外面板删除官方素材返回「素材列表里没有 / 已不存在」时也会清掉本地映射（非本进程/权限/网络错误保留），面板「清数据」挪走 `gallery/` 后同步重置内存图库索引。
- **HTTP 请求体读取修复中文跨包乱码**：`readBody` 原先按字符串分块拼接请求体，一个 UTF-8 中文字符被拆在两个 TCP chunk 边界时会产生替换字符乱码。现改为先用 `Buffer` 收集全部字节块最后一次性解码，解决含中文的配置保存/接口提交偶发乱码。
- **入站端口监听关闭竞态修复**：`createInboundServer` 在首选端口被占用、排定的重试定时器尚未触发时若调用了 `close()`，旧代码会继续在下一个候选端口启动监听且再无句柄可关（留下孤儿监听进程句柄）。现增加 `closed` 标记并在 `close()` 中清除 `retryTimer`，重试回调开头检查 `closed`，`close()` 幂等可重复调用。
- **Windows 文件写入原子性与占用重试**：统一 `atomic.ts` 原子写路径，临时文件名改为唯一名并独占创建（`wx`），避免并发进程/同进程多个写入者共用一个 `.tmp` 互相覆盖或误删别人的临时文件。针对 Windows 上杀毒软件、索引或同步盘瞬时占用导致的 `rename`/`unlink` 抛 `EBUSY` / `EPERM` / `EACCES`（5 次以内短重试升级为最长 80ms 退避窗口的 `retryFileBusy` / `retryFileBusyAsync`），对配置、人格、记忆、头像缓存、`ext-patch` 等原先直接写盘的文件统一收口为原子写（头像缓存旧格式同名残留也在成功写入后清理）。同时把单文件 `mtimeMs` 落在未来时导致的负年龄值钳为 `0`（`avatar-cache`），避免未来时间戳头像缓存被误判为刚过期而反复重下。
- **日志与数据库辅助修复**：只读库浏览对 `__proto__`、`constructor` 等原型键改为自有属性判定并返回 400 `DB_REFUSED`（不再因 TypeError 返回 500）；`db-readonly` 与历史 `around` 窗口边界见上文扩展接口与数据库小节。

### 工程与安全

- **本地联调沙盒脚本（不进 npm 发布包）**：新增 `npm run sandbox`（`scripts/sandbox.mjs` + 独立沙盒页面与假身份/SSE 回显，支持模拟三轮消息、假用户、引用与图片资产、事件流 `since` 重放与详情面板，带三轮安全控制，不接真实 QQ、不调用真实模型）与 `npm run sandbox:dsh`（`scripts/sandbox-dsh.mjs` 及最小 mock-DSH / 假框架 harness，用于在脱离真实宿主的条件下验证装载与路由）。两者均只在源码仓库内可用，`package.json` 的 `files` 白名单不包含它们，npm 安装包不会多出这些文件。沙盒文档明确标注为 P0/P1 级本地工具（非完整真机沙箱）。
- **静态门禁与生命周期安全**：延续 1.4.13 的 TS 源码/产物同步检查（`check:ts-sync`）、三域类型检查与生命周期检查（`check-lifecycle.mjs`），本版所有新增定时器（脚本监督心跳、重排退避、模型可用性缓存等）均纳入生命周期登记约束；扩展资源作用域不新增裸 `setInterval`（句柄统一登记进作用域）。
- **文案与文档口径校正**：面板说明、使用手册与 API 生成文档中对审核失败语义与连续失败阈值、备份与清数据覆盖范围、严格模式拦截规则、历史消息 `2MB` 请求体上限及 `pending` 状态展示的措辞已按实际代码行为统一校正（源码中的注释同步修正，无接口行为改动）。
- **包体与零运行依赖保持**：`package.json` 保持零运行依赖（`dependencies` 为空，`devDependencies` 仅 `@types/node`、`esbuild`、`typescript`），`engines` 保持 Node `>=22`、DSH `>=0.2.0`（委派等特定能力所需的更高 DSH 版本在运行时单独探测并降级提示，未强制抬升整包安装门槛）。

---

### 升级注意

1. **升级后请重启 DSH（加载 preset 与补丁变更）**：`cordis.patch.yml` 中私聊预设 `roost-private` 与群聊预设 `roost-social` 各新增了 `tool-web`（`web_search` 联网搜索与 `web_fetch` 网页抓取，`fetch: true`、搜索超时 60 秒；`web_search` 另需 DSH 侧已具备 DeepSeek 登录态或 `DEEPSEEK_API_KEY` 等搜索凭据条件，`web_fetch` 走匿名 HTTP；群友能否使用联网工具仍由能力页权限档位决定）和 `tool-jobs`（新增 `job_output` / `job_list` / `job_kill` 工具与终端 `run_in_background` 参数，见上文说明）；同时新增了 `roost-subagent` 与 `roost-subagent-workspace` 两个子智能体预设。这些只在 DSH 启动加载 bundle patch 时读取，**改完必须重启 DSH 才生效**。本地修改 `inprocess` 扩展代码、脚本子模块文件后同样需重启 DSH（只有 `devMode` 下显式触发热重载的 worker 脚本支持运行中重载）。
2. **发送前审核默认开启会带来额外模型调用与拦发风险**：老配置 `config.json` 顶层没有 `review` 键时同样按 `enabled: true, mode: 'tone'` 生效——每条达到送审条件的外发文本会多一次模型请求（计入用量 `source: 'review'`），且默认 `onRepeatedFailure: 'block'` 在审核模型第 1 次超时/报错/返回格式错误时就把消息拦下不发。升级后审核页顶部会出现升级告知横幅（`/review/log` 返回 `reviewLegacy: true`），点「知道了」只在本次页面会话内隐藏（`localStorage` 不记、刷新仍在），**保存一次审核配置**后落盘有了 `review` 键才会永久消失。若希望默认放行失败稿，可把 `review.onRepeatedFailure` 改为 `'passthrough'`（注意前 2 次仍拦、第 3 次起才直发），或直接用 `review.enabled: false` 关闭。
3. **后台任务委派默认开启，主会话本机工具面会变化**：缺省配置下 `chat.subagent.enabled` 与 `forceDelegate` 均为 `true`，默认只对主人私聊生效；在支持 `ctx.subagents` 的 DSH（建议 0.3.0-rc.3+）上，主会话不再直接持有本机文件/命令类工具，改由子会话执行。若需维持 1.4.13 主会话直接调用本机工具的模式，在聊天设置或 `config.json` 中显式把 `chat.subagent.enabled` 或 `chat.subagent.forceDelegate` 设为 `false`（显式 `false` 会保留，不会被升级重置）。委派产生的子会话模型用量归入 `other` 来源。另注：中间开发构建使用过的 `chat.subagent.timeoutSec` 会自动按 `reviewTimeoutSec` 读取（新键优先），`maxPerTurn` 已废弃忽略；1.4.13 正式版本身没有 `chat.subagent` 段，直接从 1.4.13 升级不涉及这两个旧键。
4. **混合式记忆整理开启后夜间不再写 facts/档案/群印象**：`memory.review` 缺键默认开启，记忆提炼主要发生在对话中工具调用、手动整理与每 15 分钟补漏（共享每日 12 批预算）。凌晨巩固只做摘要/打分/压缩/自述/链接/向量/保留。改回 `memory.review.enabled: false` 可恢复旧版凌晨巩固写入 facts/人物档案/群印象，但关闭期间错过的补漏窗口不会自动补写。
5. **新消息打断默认开启、合并窗口上限变为 10 秒**：`chat.interrupt.enabled` 默认开启（含硬打断 `hard: true`），若不希望新消息中止正在生成的回复可设为 `false`。`roostHost.merge.maxSec` 默认值从 6 秒变为 10 秒；非主人档会话提示词中不再教授 `remember-here` 等写入类标记（`chat.marker.legacyContract: true` 可恢复 1.4.13 固定契约）。
6. **好感度、群印象自动生成、人格教学、稳定度观测默认开启但各有边界**：
   - 好感度 `affinity.enabled: true`：只有模型实际写出 `<<affinity: …>>` 标记才记分，不会自动给所有联系人打初始分；默认只向当前说话人注入一行好感提示。关闭后标签仍会被剥离但不记分。
   - 群印象 `memory.chatImpression: true` 会自动为群生成三栏印象，但 `memory.chatImpressionInject: false` 默认**不注入**提示词，不改变说话口吻；手改/清空后的版本号保护会丢弃迟到的自动覆盖结果。
   - 人格现场教学 `persona.teach.enabled: true` 新增工具 `persona_supplement`（只改侧车补全文件、不动人格正文），默认要求 `replace`/`clear` 在 120 秒内回复「确认」。
   - 人格稳定度 `stability.enabled: true`、`guard.mode: 'warn'` 只记录事件与告警，不会自动裁剪或改写你的人格文本。
   - 自定义心情项 `mood.emotions` 只落盘与在面板展示，暂不注入提示词。
7. **出站近似去重默认仍关，旧 `chat.dupSimilarity` 自动迁移**：新配置段 `chat.outboundDedup` 默认 `enabled: false`、`threshold: 0.45`、`windowSec: 600`、`minLen: 8`、`maxCompare: 3`、`maxChars: 2000`、`segmentDedupe: false`。相比 1.4.13 旧去重只跟最近上一条比较（bigram 集合相似度、只去空白不去标点、10 分钟窗、8 字下限、默认建议阈值 0.9），新引擎按去标点/符号/空白并转小写后的 bigram Jaccard 计算、对同一目标保留最近 3 条基准（A-B-A 也能拦到 A，基准窗口仍为 10 分钟），开启后默认阈值 0.45（夹在 0.2–0.9），比较长度超 2000 字时头尾各半截断。若旧配置显式设过 `chat.dupSimilarity > 0` 且没有显式写 `chat.outboundDedup.enabled`，升级读盘时会自动迁移为 `outboundDedup.enabled: true` 并把阈值夹在 0.2–0.9 区间（旧键在归一保存后移除，不再落盘）；未显式配置过的默认 0 不触发迁移，保持关闭。新引擎豁免 URL、代码块、模型标记、引用块、媒体/图文卡片、显式传 `dedupeExempt: true` 的消息以及短于 8 字文本；否定词数量或数字序列发生变化的「改口」也不拦截，被拦截或豁免的消息不覆盖去重基准。
8. **敏感操作授权票据影响扩展群管调用方**：若你有外部扩展调用 `/v1/group/mute` 或 `/v1/group/kick`，升级后带 `confirm: true` 会收到 HTTP **202** 与 `approvalId` 而非立即执行。扩展作者需改为「发起请求拿到 202 → 等待主人在 QQ 私聊确认 → 带 `approvalId` 重发同一参数的请求」。不想启用该机制可设 `security.approval.enabled: false` 临时退回旧行为（后续版本计划移除 `legacyConfirmFlags` 兼容标志，请尽量按票据流程适配）。
9. **新功能默认开启产生的新文件与备份包边界变化**：
   - `roostHost.imageRefs`（图片引用索引，默认开）会新建 `image-refs/index.json`（含图片 `fileid` 明文，**会随备份 zip 打包**，上传云盘或分享备份包前请知悉；索引键本身只含哈希、不含明文会话 id）。不需要可在 `roostHost.imageRefs.enabled` 关闭。
   - `roostHost.mediaCache`（入站媒体缓存，默认开）会新建 `media-cache/` 目录（默认上限 200MB、保留 24 小时），**不进备份包**。不需要可关闭，关闭后不读不写已有目录。
   - 用量账本会在首次启动时把 `usage.json` 自动拆分为 `usage/days/*.json` 与 `usage/last.json`，原文件改名为 `usage.json.migrated-<时间戳>` 保留在数据目录；若你在脚本中直接读取旧的 `usage.json` 获取每日用量，请改为读取面板 `/usage` 接口或新的按天文件。
   - 本地后台任务运行台账 `background/` 与媒体缓存 `media-cache/` 不进备份；**扩展目录 `extensions/`、依赖 `deps/`、框架/桥接目录 `roost/`、其它机器人目录 `bots/`、语音模型 `tts-*` 也不再打进备份 zip**。跨机恢复备份后请重新安装扩展与语音模型依赖；不要把 A 机器人的备份直接回滚覆盖到 B 机器人（默认有实例校验拦截）。
10. **清数据覆盖范围扩大到 79 项**：面板「清数据」现在还会把好感度、用量、群印象、人物档案与身份备注、短期印象、委派任务与落盘文件、后台任务台账、自驱观察/账本、审核日志、图片引用索引与媒体缓存等 42 项/族新增内容一并清走——但都只是**改名移到 `backups/<时间戳>/` 文件夹**，需要找回时到该目录手动恢复；`config.json`、密钥 `secrets/`、`personas/`、`extensions/` 等核心配置与安装物仍保留。
11. **严格模式、信任链与订阅运行时的注意点**：`extensions.strictRequired` 默认关，只有你手动开启后缺必填的扩展才会在启用/安装/全部更新时被拦截；开启后若批量更新提示 `skipped: 'strict-required'`，补齐该扩展必填配置即可。市场索引验签默认开启但官方 `.sig` 未发布/拉不到时会降级放行，若自定义配置了 `marketPubkey` 请确认是有效的 Ed25519 公钥（格式非法或签名不匹配会硬拒安装）。订阅中心的**来源注册表在内存中**，DSH 重启后需要对应扩展重新注册来源才能继续正常收发订阅；历史订阅与投递报告文件仍保留在磁盘上。
12. **主动链重启不重发与自驱手动草稿兼容要求**：主动搭话、群追问与互动召回在重启时若发现未结算的发送标记，会按「已用/顺延」处理而不再补发（极端崩溃窗口下可能漏一条，但不再重复打扰）；`purpose` 跟进遇到平台审核中或发送结果不明时不会自动重试。开启了自驱引擎（默认关）的用户若通过 `POST /autotelic/execute` 提交不带证据快照字段的手工 `steps` 草稿，需显式在请求体中加入 `"legacy": true` 才会执行，否则返回 409 拒绝。

## v1.4.13：修好一批「从未生效」的功能，扩展配置缺项现在看得见

> **需要知悉的三处行为变化**：①面板「今天」的计数、每日复盘、某天复盘改用**本地日期**；②备份恢复失败时改为**回滚到恢复前状态**；③工具返回值多了一道净化，只处理宿主不接受的值，**正常输出不受影响**。另有 **4 个新配置项**（连聊开关、连聊上限、是否必回、唤醒词）与 4 个新覆写项，默认值与旧行为等价。

一句话：这一版把一批**看起来在、其实从没生效**的功能修好，并让几处长期说不清的地方说得清（扩展配置缺了什么、备份恢复失败过没有）；**升级不用动手**——不改配置、不迁移数据、不用重装依赖。

---

### 你会感觉到的变化

**群里禁言不再报错**：主人在群里使用禁言/解禁时，此前每次都会因为返回值里多一个空字段被宿主拒收，整次调用失败。现在正常执行。

**每日一页真的开始生成**（开了自驱引擎的）：`autotelic-journal/daily/` 此前永远是空目录，写盘是异步调用且从不看结果。现在每天（和手动点「复盘」时）都会落一页，写入失败也会如实报出来。**升级之前的日子不会补**——那些页从来没生成过，不是丢了。

**面板「今天」改用本地日期**：此前按 UTC 切分日期，UTC+8 的凌晨 0–8 点会被算到前一天，于是「某天复盘」里会出现「日记是今天、账本是昨天」。现在统一按本地日期——**记忆召回预览里每条命中显示的日期**也一并改了。**凌晨看面板时数字会与升级前不同**，这是修正。

**群聊「接不接下一句」拆成了三层**：以前是一个四选一的「接话方式」（含「聊开了就接下去」这一档），现在分成三个**互相独立**的开关——**必回**（被 @、被引用、唤醒词、追问）、**连聊**（进冷却前最多连接几轮）、**插话**（常规概率）。面板相应重排成几个直白的选项，老配置不会被清掉：「聊开了就接下去」退成兼容值，覆写里会多一项「旧档」让你重选。**默认配置下行为与上一版一致**。
**按频道覆写的设置现在真的生效**：以前在「按频道」页签里改的覆写**只存不用**——判定时根本不读，等于白设。现在频道会话会优先读频道覆写，没设的才回落到群覆写。
**扩展市场打不开的情况少了**：索引此前只从一个地址取，GitHub 慢或被重置时整个市场转不出来。现在先试主源、失败自动走 Gitee 镜像；全部失败时也会说清是哪个源、什么原因。

**扩展配置缺了什么，现在看得见**：已安装列表会给「缺必填项」的扩展标红点（写明缺哪几项），点一下直接展开它的设置区；刚装完若还差必填，会提示并定位过去。**只提示、不拦截**——已经在跑的扩展不会因为缺配置被停掉。

**小闹钟不再重复打扰**：投递结果此前只记「发过 / 没发过」，重启时分不清「确实没发」和「发出去但没记上」，会把已经发过的那条再发一次。现在落盘成三态，已发的不补发、结果不明的不自动重试。

---

### 以前坏了、但你可能没发现

这些功能的代码路径看着都在，实际因为异步、被 `try/catch` 吞掉或条件写错，**从来没生效过**：

- **追问轮「只准说话」**：限制工具的那段逻辑此前根本没被调用，追问时模型照样能调任意工具；现在真的只剩「分段发送 / 结束本轮 / 发送文件」三件。
- **梗概里混进半截 JSON**：清洗印象梗概时，一段不完整的 JSON 会被当成正文入库，于是梗概里出现 `{"summary":"…` 这类残片；现在这类内容会被过滤掉。
- **来源统计里的扩展名显示成 id**：面板来源统计此前把扩展名误当成扩展 id，显示的是 id 而非名字；现在显示正确。
- **按任务 id 打开流水账**：拿 id 去查总是 404（账本行里任务 id 在 `payload` 里，查询只比了顶层字段）；现在能打开，并显示这条任务的决策阶段。
- **「某天复盘」里的日记**：一直是空的（异步校验没 await，结果永远是「没坏」）；现在能看。
- **Python 执行的真实耗时**：一直在报「没跑成」（同一个原因）；现在显示实际结果。
- **决策链是否被篡改**：校验同样是异步没 await，恒判「通过」；现在真的会查。
- **体检后的版块下拉**：点了「重新体检」，论坛子频道列表不刷新（调用了一个从未定义过的函数）；现在会刷新，且按 id 合并、保留已有的类型与顺序。
- **频道覆写里的控件**：百分比字段存成 0–100 又按 100 倍算（填 30 显示 30、实际按 3000 算）、开关字段存成数字判不出真假、数字字段的上下限恒为 0–100（不认字段自己的范围与单位）；现在按字段类型分别处理。
- **试运行日志**：改配置后点「试运行」会报错；现在能看。

---

### 工程与安全

- **源码迁到 TypeScript**：服务端 254 个文件、前端 16 个模块、构建脚本 16 个，产物仍是浏览器与 Node 直接可用的 `.js` / `.mjs`——路径、`exports`、发布包内容都与上一版一致（包里不含源码）。
- **两道静态门禁进 CI**：①生命周期——拦截「不随模块卸载回收」的定时器与事件注册；②三域类型检查——服务端、前端、脚本各自 `tsc` 通过才放行。
- **工具返回值统一净化**：DSH 宿主会对工具返回值逐属性校验（不走 `toJSON`，`JSON.stringify` 看着正常也可能被拒），遇到 `undefined` 键值、`Buffer`、`Date`、`Map`/`Set` 等会整次调用失败、报 `value is not lossless JSON`。现在这些值会被转换成可读形式，**合法的值一个字节都不改**。
- **备份恢复失败会回滚**：此前换到一半失败会留下半新半旧的数据目录，且下次启动可能拿被部分消耗的暂存再跑一遍。现在会按相反顺序还原；回滚干净就清掉暂存，有残留则保留并**拦住自动重跑**。失败会在启动日志与备份页里明确提示，重新导入成功后提示自动消失。

---

### 升级注意

- **凌晨的数字会变**：本地日期口径生效后，UTC+8 凌晨 0–8 点看到的「今天」计数与升级前不同，属修正。
- **历史页不会补**：每日一页从本版才真正生成，升级前的日子没有页面文件。
- **备份要重做一次更稳**：本版之前生成的备份包可以照常恢复（格式没变）；但恢复**失败**后的回滚是新行为，建议升级后手动导一份新备份。

## v1.4.12：上下文压缩交由引擎摘要续聊、群管能力补齐、聊天图片可再发、扩展一键更新

> 从 **1.4.11** 升到 **1.4.12**，末位 +0.0.1。配置兼容性：新增 `compact.autoSwap`（默认 `false`）与 `channelPost.dayStart`（默认 `00:00`），两者缺省值均与旧行为一致，既有配置可直接沿用；`compact.enabled` 自本版起不再读取，其语义并入 `compact.autoSwap`——原先把它关掉的部署行为不变（`autoSwap` 缺省即为关），无需人工迁移。本次为正式发版，版本号不含预发布后缀。
>
> **依赖**：群管新增的禁言状态、成员列表、群黑名单、自动审批策略与全员禁言，需要框架提供对应协议出口（`qq-bot-roost` **1.2.6** 起）；聊天图片的「旧图再发」同样自 `qq-bot-roost` **1.2.6** 起（账本**搜索结果**与**邻文**都带绝对路径）；框架较旧时仍可显示目录与开关，但拿不到可直接发送的路径。框架较旧时这些工具会明确回报「缺协议出口，升级框架后可用」，其余功能不受影响。

一句话：本次更新把日常的上下文压缩交给 DSH 的摘要续聊承担、本模块的自动换会话退为手动与误归档兜底，补齐群管的只读与应急能力（成员名单、禁言状态、撤回他人消息、全员禁言、黑名单、入群自动审批策略），发帖新增可配置的日记换日点并统一排期、额度与下次时间的日界口径，扩展密钥输入支持在本次输入范围内回看明文；聊天图片留档可由面板开关，并支持把旧图按绝对路径再发一次；扩展市场支持一次更新全部可更新项；日常用词新增全局梗库与回复体检。

### 变更

**上下文压缩**

- `cordis.patch.yml` 中两个预设的 `compaction-basic` 由默认阈值改为 `thresholdRatio: 0.3`、`retainRatio: 0.16`：会话占用约三成时把最旧一段替换为摘要、**同一会话继续**，prompt 缓存只从替换点起失效。此前的默认值 0.8 触发过晚，长会话在压缩前每轮都要重发大量历史。
- 本模块的自动换会话默认关闭（`compact.autoSwap: false`），保留面板「现在就压一次」与「会话被归档后自动恢复」两条路径；二者均直接调用压缩流程，不受该开关限制。换会话会使 prompt 缓存整段失效，其成本高于摘要续聊，因此不再作为日常手段。
- 自动换会话的开关收敛为 `compact.autoSwap` 单一键：能力页的「上下文压缩」开关与设置页的高级配置指向同一字段。此前的 `compact.enabled` 与新增开关同时生效会出现「打开其一、另一仍关」的静默失效，故合并且不再读取旧键。
- 关闭自动换会话时仍每轮读取并回报占用、缓存命中与 token 用量，面板统计与计费不受开关影响。

**频道发帖**

- 新增「日记换日」配置项 `channelPost.dayStart`，取值范围 `00:00`–`06:00`，默认 `00:00`（自然日）。设为 `04:00` 时，凌晨四点前的发帖与取材仍计入前一个日记日。
- 排期、每日额度、下次发帖时间与面板排期展示统一改用逻辑日与逻辑分钟：跨零点时间窗（如 22:00–02:00）在换日点前后连续计算，不再于零点被切分为两段。
- 排期计划升级为 `version: 2` 并记录所用换日点。旧计划或换日点变更时重建计划，并将当日已过的档位标记为已完成，避免升级或改配置的瞬间连续补发；当日已发篇数另由额度统计兜底。
- 面板「总开关与排期」新增「日记换日」时间控件，排期时刻按钟表时间展示。

**扩展设置**

- 扩展的密钥类配置项新增「显示 / 隐藏」按钮，仅切换本次输入的输入框类型，便于核对 cookie、令牌等长串是否录入有误。密钥明文仍不下发至面板，保存后输入内容清空，不存在回读明文的接口。

**扩展运行上下文**

- inprocess 扩展新增 `__context({ chatId, userText })`：每轮组装提示词时同步调用一次，返回的文本参与注入（单段 ≤2000 字，排在人格与安全边界之前）。`userText` 为该会话最近一条用户文本，纯图片 / 表情消息不覆盖上一条。
- 新增 `/v1/embed`：把一批文本（≤32 条）换成向量，走宿主已配的本地或 OpenAI 兼容端点；未配置时返回 501，扩展应回落关键词检索。
- 新增扩展专属数据目录 `/v1/ext.data.path`、`/v1/ext.data.read`、`/v1/ext.data.write`（写入需新增的 `state:write` scope）：相对路径、数据类后缀、单文件 ≤512KB、原子替换；市场更新不清理该目录，备份会带上。

**群管**

- 新增目标解析（`src/member-resolve.js`）：禁言等动作的目标可填昵称、@ 或 openid。解析顺序为 openid 精确匹配、昵称完全一致、唯一包含匹配；命中多人时返回候选并要求澄清，不按「最像」代选。
- 新增模型工具 `qq_group_members`（成员名单）、`qq_mute_status`（禁言状态）、`qq_retract_other`（撤回他人消息）、`qq_ban_all`（全员禁言）。前两者为只读，任何身份可问；后两者仅主人可用，全员禁言另需 `confirm: true`。
- 成员名单优先取官方接口；未开通「群管内邀」白名单时回退账本中近期发言者，并在结果中标注来源与「不是全部成员」。
- 群聊回复中不回显 openid（跨群稳定的用户标识，公开等于泄露身份），仅主人私聊返回；模型对目标的操作一律由服务端按昵称解析。
- `qq_mute` 新增 `who` 参数以接受昵称与 @ 提及，原 `memberOpenids` 保留可用。
- 撤回他人消息以账本记录的官方消息 ID 定位，仅撤回普通成员两分钟内的消息；账本缺该列时明确回报「撤回不了」，不提供无反应的按钮。
- 群黑名单与入群自动审批策略接入动作层：黑名单可查询、加入、移出；策略支持查询与增删改执行，白名单维护由动作层提供（面板暂未提供入口）。`execute` 标注为异步（约十分钟），白名单填 QQ 号而非 openid。
- 全员禁言按探针方式处理：服务端先读取基线、写入、回读复核，三种结果（已生效 / 官方未开放写入 / 写入失败）分别回报，并以 `before → after` 记入审计。
- 每日额度新增全员禁言 10 次、撤回 100 次；群管审计操作名统一为 `group.` 前缀。
- 权限判定修正：主人判定在 `bucket === 'owner'` 之外增加「本轮存在真实发送者」的条件。主动搭话轮此前被置入 `owner` 档，按单一条件存在放行风险。
- 能力页危险档纳入 `qq_retract_other` 与 `qq_ban_all`：二者作用于他人或全群，且由模型在群内自行决定调用。

**群管面板**

- 群管页重排为七块：群状态、成员、禁言 / 解禁、最近消息、踢人、入群申请、操作记录。此前禁言与踢人只能手填 openid，而 openid 仅能从消息事件中获得，功能可用但操作路径不通。
- 「成员」为新增块：从官方成员列表点选目标，也可按昵称筛选；官方列表不可用时回退账本中近期发言者，并在块内标注「不是全部成员」。每行提供禁言十分钟、踢出、加入黑名单三个动作。
- 「最近消息」为新增块：列出账本记录的群内近期消息，按官方消息 ID 逐条撤回。消息 ID 缺失时如实提示「撤回不了」，不提供点击后无反应的按钮；超过两分钟的消息在本地先拦下，不浪费一次接口调用。
- 「禁言」新增当前在禁名单（含昵称与到期时间）与一键解禁；时长档位补 3 天、7 天、30 天与自定义分钟。名单来自状态接口，不再本地保存一份。
- 「禁言」新增全员禁言开关，展示当前模式（未开启 / 全员禁言中 / 按定时规则），定时与周期规则只读列出。三种写入结果分别提示：已生效、官方未开放写入（附原模式）、写入失败原因。
- 「入群申请」新增自动审批策略子块：列出关联本群的策略，支持创建、启用停用、执行与删除；执行标注为异步（约十分钟）。机器人不是管理员时该块不显示。
- 「操作记录」为新增块：按 `group.` 前缀读取审计日志，列出本群的时间、动作与说明。
- 「群状态」新增三个状态徽标（全员禁言中 / 定时禁言生效中 / 内邀未开），今日用量补全员禁言与撤回次数。
- 面板新增 `/group/mute_status`、`/group/members`、`/group/recent`、`/group/retract`、`/group/ban_all`、`/group/blacklist`、`/group/strategies`、`/group/strategy`、`/group/audit` 九个接口；写入接口一律要求 `confirm: true`，由服务端判定而非仅靠前端弹窗。
- 审计查询新增 `opPrefix` 参数，按前缀收集一组动作，避免每新增一个群管动作都要在面板枚举一次。

### 修复

**频道发帖**

- 修正跨零点时间窗下深夜档位失败后不再重试的问题：此前以钟表分钟比较，跨过零点后 22:00 档的分钟数永远大于当前分钟，重试条件不再成立。
- 修正跨零点时间窗在零点重置每日额度、并使当日排期取材范围缩短为凌晨时段的问题。


**聊天图片**

- 面板「表达 → 图库」新增「聊天图片」卡片：显示两处目录并可直接打开——框架的留档目录（用于把旧图再发一次）与本插件喂给模型看图的缓存目录；同时提供留档开关与单张上限。
- 留档开关经 `config.set` 写入框架（`ledger.saveImages` / `ledger.imageMaxKb`，单张 64–51200 KB），改完即时生效，无需重启机器人。开关关闭时目录位置仍然可见，便于用户确认图片会落在哪里。
- `qq_search` 的工具描述补充「带图消息会带绝对路径」：对方要求重发某张图时，模型直接用 `<<image:>>` 发出，不必重新描述或重画；未被要求时不主动转发他人的图。`around` 取到的邻文同样带图，「看完上下文顺手把那张图再发一次」不必回头再搜。
- 框架较旧（还没有图片目录接口）时，面板不再说成「框架没在运行」——接口不存在与进程没起来是两件事，前者要升级框架，后者才要查端口；被 `config.set` 白名单拒绝时同样指向升级，而不是让人反复重新配对。
- 按路径发送的图片新增进程内素材复用：同一路径重复发送只上传一次，避免每次重传占用官方素材配额（机器人级 100 张，满额后图片会静默发不出）。
- 配对默认权限由「只读 + 收发自消息」提升为「只读 + 收发 + 管理」：留档开关属于改机器人配置，需要 `manage`。此前的配对需重新配对一次才能使用该开关，面板会把权限不足翻译成「去重新配对」，不显示原始错误码。

**扩展市场**

- 新增「全部更新（N）」：按顺序更新所有可更新项，单条失败不中断其余条目，结束后列出每条结果与失败原因；需二次确认。
- 更新前过滤掉外部来源、已被撤销、以及没有新版本的条目，不会把「刷新列表」误当成「批量安装」。

**表达与用词**

- 新增全局梗库（面板「表达 → 用词」）：词条含标题、别名与解释，支持单条增删、批量导入与清空；命中时才注入，最多两条，并与人格自带的世界书共用同一注入点。词条按 NFKC 归一化去重，拉丁词按词边界匹配，避免「tank」命中「thanks」。
- 新增「回复体检」：贴一段文字，标出模板句式、套话收尾与语病位置，并给出理由；只做检测，不自动改写——本模块的语气来源是人格正文，通用规则改写出站文本会覆盖人格。

**空正文补发**

- 整轮只有思考、没有正文，且本轮未用 `qq_send` 发言时，追加一条系统提醒再等一轮；只补一次，模型可用 `<<skip>>` 明确表示本轮不说话；补发时重置超时预算并 flush 会话，避免「消息挂上但不开新轮」而等满超时。
- 该机制只对普通消息轮开启，主动搭话与系统轮不触发。

## v1.4.11：配置开关口径统一、密钥身份键与主动开口表述修正

> 从 **1.4.10** 升到 **1.4.11**，末位 +0.0.1。配置兼容性：本次未新增、未移除任何配置项，既有配置文件可直接沿用；唯一的行为变化是手写为字符串 `"false"` 的开关自此一律按关闭处理（此前部分读取点会判为开启），与面板显示一致，无需人工迁移。本次为正式发版，版本号不含预发布后缀。

一句话：本次更新统一配置开关的判定口径，把服务地址的身份键收敛到主机与端口、避免旧凭据被回填至新端点，补全出站清洗的注入标题与代码豁免，新增语音服务状态可见性，并修正主动开口被当作回复旧消息的表述。

### 修复

**配置与开关**

- 新增 `src/toggle.js` 作为开关判定唯一出处，提供 `isOff`（同时认布尔 `false` 与字符串 `"false"`）、`isOn`（缺省视为关闭）与 `isExplicitOn`（仅认布尔 `true` 与字符串 `"true"`，用于鉴权类判断）三种口径。此前同一份配置在面板、调度器与追问闸三处分别按 `!== false`、`!cfg.enabled` 与 `=== true` 判断，开关被手写为字符串 `"false"` 时出现「面板显示已关闭、实际仍在发言」的分裂。
- 上述口径覆盖主动搭话、自驱日程、群白名单、频道发帖、命令总开关、扩展令牌鉴权、扩展主动、长程任务与接口层等全部读取点。面向用户的默认值维持原样，不以宽泛真值放宽任何默认关闭的功能。

**密钥与服务地址**

- 新增密钥身份键表与地址归一化：语音、向量等服务地址只比较主机与端口，同一主机更换路径、`http` 升级为 `https`、补写尾斜杠均不再触发清空；WebDAV 与代码托管按完整地址比较。此前保存面板时只要地址文本有变化，旧密钥即被掩码回填并发往新端点，既存在鉴权失败的风险，也存在把上一家服务商凭据交给第三方的隐患。
- 密钥失效判定移至配置落盘之前计算，保存接口回传被清空的密钥清单，面板按中文名称提示重新填写；掩码回显命中失效项时直接清空，不再写入原值。

**出站清洗**

- 新增注入标题登记表，将宿主注入块的三十余条标题分为两档：强档在任意位置截断，普通档仅在行首独占一行时截断，装饰性小标题不参与清理。清理改为预编译匹配并补充末尾残片判定，避免标题被截断后残留半句。
- 代码围栏与行内代码内的同名标题不再被截断；行首的说话人标签（主人、对方、你、群友加冒号）一并剥离，避免她复述对话格式时把标签发给用户。

**主动节奏与话题救援**

- 星期位移增加上限，默认最多挪动一天；参考样本不足时不做位移。沉默轮不再叠加天级位移，避免沉默越久越被推至数日之后。
- 话题救援补入中文定稿头（正文、直接回、回答、答复、就说等）；整轮仅输出提纲时不投递，宁可不发言，也不把草稿发出。

**主动开口**

- 主动开口提示词补入定位说明：开口时没有人在叫她，也不在回复任何人，本次发言不是接续对话；「上次聊到这儿」与「心里还惦记着」两段分别注明所述内容属于过去，不得当作对方刚刚重新提问，也不得以回答问题的口吻陈述。此前提示词仅写明「可以接着聊」，模型依据上下文末尾的旧消息作答，表现为主动开口时回复一条早已答复过的内容。该约束属于提示层面的引导，不改变任何发送链路与工具权限。

### 新增

**服务状态可见性**

- 新增服务调用状态记录：语音合成每次调用后记录结果、错误码、原因与时间，状态接口回传最近一次调用，面板在失败时显示原因与时间。此前仅能显示「已配置」，无法区分配置正确与调用失败。

### 验证

- 全量测试 5087 项，5086 项通过，0 项失败，1 项跳过。
- 类型检查、扩展文档一致性与空白检查均通过；新增用例覆盖开关口径、密钥身份键、注入标题登记（含漂移护栏：新增注入标题未登记即失败）、服务状态与主动开口提示词。
- 修正一处长期误报的静态守门：框架方法检查原先将缩进写死为两个空格，而该方法位于编译产物中为四个空格，导致用例持续报告框架缺少该方法。

## v1.4.10：会话历史污染处置、消息链路加固与长程任务活动窗口

> 从 **1.4.9** 升到 **1.4.10**，末位 +0.0.1。配置兼容性：已移除的 `images.mode` 不再读取，配置文件中残留的 `images` 字段在保存时自动丢弃，无需人工迁移；新增的 `roostHost.merge.checkCompleteness`、`roostHost.merge.incompleteWaitSec` 与 `chat.longTask` 均带默认值，其中长程任务活动窗口默认关闭，不改变现有行为。本次为正式发版，版本号不含预发布后缀。

一句话：本次更新处置入站图片污染会话历史的问题，补齐系统提示文本过滤、引用图优先下载、连发去抖、插话降权、投递失败回执与记忆整理排序等消息链路环节，并新增默认关闭的长程任务活动窗口。

### 修复

**会话历史与入站消息**

- 移除向宿主投递内联图片块的路径：删除 `images.mode` 配置项及 `block`、`both` 两种模式，入站图片一律先落盘至数据目录，仅在消息文本中给出文件路径。此前未经附件服务登记的内联图片会使会话记录缺失附件标识，导致该会话后续每一轮请求均告失败；该记录一旦写入历史，整段会话即不可继续使用。配置文件中的残留字段在保存时丢弃，行为统一为落盘加路径。
- 群成员粘贴的系统提示类整段文本，改为仅从模型输入中剥离，日记、检索与记忆抽取仍保留原始发言；整条消息均为该类文本时写入占位内容，避免宿主判定为空而中断本轮。同一条消息中仅该类段落被移除，其余发言不受影响。
- 引用消息中的图片优先于本条消息的附件参与下载，并按实际下载结果生成描述：下载成功时说明图片已附上、可直接查看，下载失败时明确说明无法查看图片内容。两条渲染路径共用同一段描述，避免同时出现文件路径与「看不到」的矛盾表述。
- 分段发送发生失败时，将失败段类型汇总写入最后一段成功发送的回执说明，仅作提示，不重复投递；成功与失败的类型分别计数，投递终态与「用户确认后记账」的既有规则保持不变。
- 群聊中主人所在轮次被其他成员插话时，按插话者身份收紧本机工具权限，轮次结束时按后进先出顺序逐层恢复；插话者身份无法确认时按最严格档处理。私聊不受该规则影响。
- 记忆整理队列改为稳定排序，主人私聊先于大群处理，判定异常的条目按中性顺序处理。

### 新增

**连发去抖**

- 新增「明显未说完」判定：以疑问与承接类话头、过短碎片、连续碎片三类信号识别，命中时在立即回复之前额外等待一段可配置时间；以斜杠或反斜杠开头的命令不参与判定，完整语句仍即时回复。
- 新增 `roostHost.merge.checkCompleteness`（默认开启）与 `roostHost.merge.incompleteWaitSec`（默认 0.8 秒）；面板「接话方式 → 连发合并」提供开关与等待时长两项，等待时长可在 0.2 至 5 秒之间调整，原有等待上限不变。

**长程任务活动窗口**

- 新增 `chat.longTask` 配置，默认关闭，包含 `enabled`、`idleSec`（默认 300 秒）、`remindSec`（默认 240 秒）、`hardCapSec`（默认 1800 秒）。配置读取与写盘各做一次归一化，保证提醒时刻早于空闲窗口、空闲窗口不晚于整轮硬上限。
- 开启后本轮不再按固定时限截断，改为空闲窗口内成功发送过一次即顺延。提醒时刻到达时向当前轮注入一次进度请求，要求以已完成的真实内容汇报；该提醒不重新计时，避免自我续期。空闲窗口内没有成功发送则截断本轮，整轮硬上限到点同样收口。
- 计时器在正常结束、异常抛出与插件卸载三处统一清除，结束后不再产生提醒或截断。
- 面板「一轮与队列」新增开关与三个时长控件；开启后排队层与看门狗的等待上限同步按硬上限放宽，避免在空闲窗口结束之后被提前终止。
- 输出提示词在开关打开时补充长程任务说明，时长取自当前配置而非固定数值，不引入新的发言约束。

### 验证

- 全量测试 5062 项，5060 项通过，1 项跳过，1 项失败；失败项为本地框架副本的方法缩进与测试正则不一致所致，与本次改动无关，持续集成环境单独检出时该用例跳过。
- 类型检查、扩展文档一致性与补丁空白检查均通过；本次改动经两轮独立复核确认闭环。

## v1.4.9：移动端适配、记忆深水区、主动搭话分段与稳定性修复

> 从 **1.4.8** 升到 **1.4.9**，末位 +0.0.1。配置兼容性：新增的 `setup.webuiPublicUrl`、`config.mood.emotions` 与记忆继承、复习相关字段均带默认值或缺失时兜底，现有配置无需修改；`webuiPublicUrl` 留空时面板链接仍指向本机地址。本次为正式发版，版本号不含预发布后缀。

一句话：本次更新完成移动端触屏适配与对外访问地址配置，补齐人格记忆继承、可配置情绪与显式复习，新增主动搭话分段发送与 TypeScript 类型地基，并修复状态接口容错、扩展数据通道、用量记账与继承时间等稳定性问题。

### 新增

**移动端适配**

- 触屏设备（`pointer: coarse` / `hover: none`）的下拉选择改为底部抽屉：选项高度不小于 44px，超过六项时提供筛选，支持选中态高亮、点击遮罩关闭、安全区适配与面板滚动锁；桌面端的自定义弹层与交互保持不变。
- 人格页名字行及其说明独立成卡片，与相邻分节的边距和底色一致；触屏下仅悬停显示的操作按钮改为常显，输入框字号统一为 16px，按钮与页签命中区不小于 44px，并新增 480px 容器断点处理账号迁移表与权限滑块。
- 新增 `setup.webuiPublicUrl`，用于配置反向代理后的面板站点根地址。该配置只保存站点根，访问密钥由服务端在生成链接时追加且不写入配置文件；非法地址回退至本机回环地址，接口调用路径不受影响。接入页提供对应输入框，并明确提示宿主可信主机、传输加密与代理层认证需另行配置。
- 图谱拖拽由鼠标事件改为指针事件，覆盖鼠标与触屏；二维图保留纵向滚动，三维图支持双轴旋转。

**记忆 · 人格继承、情绪配置与显式复习**

- 新增人格记忆继承的预览与提交两步接口：开启人格隔离后，可将来源人格的事实显式复制到目标人格。复制不搬移来源数据，目标已有正文自动跳过，重复提交保持幂等，权重、分档、状态、标签、归属与事发时间原样保留；仅作用于会话作用域，按物理键读写以避免被当前会话人格覆盖。
- 自定义情绪项可在面板增删并拖动数值，最多七项，向各自缺省值衰减；该项仅记录与展示，不参与语气注入。解析键表按长度倒序匹配，避免短键抢占长键；配置登记进默认值集合，空列表时状态文件不增加字段。
- 「还记得」复习操作接入保留度计算：复习后更新时间、累计次数与重要度，指数逼近并设上限；已归档或已被取代的条目拒绝复习，低置信度条目不上调重要度。面板区分模型实际引用天数与人工复习次数，批量复习改为一次读盘一次写盘。

**主动搭话 · 分段发送**

- 主动搭话正文支持 `<<next: 3s>>` 段间标记，最多五段、单段间隔不超过 60 秒，按间隔依次发出。每段仍走既有出站通道，卡片、图片与语音标记继续由下游解析成独立消息。
- 一次搭话无论分成几段，仅计入一次每日额度与一次状态记账；中段发送失败只记录日志，不中断后续段；段间总开关被关闭时停止发送剩余段；代码块中的标记作为写法示例保留，不作为分隔符处理。

**工程 · TypeScript 类型地基**

- 新增 TypeScript 配置与类型声明文件，登记宿主上下文、配置、事实与功能开关等结构。类型声明对照实际源码编写，`checkJs` 关闭且不产出编译文件，运行时代码零改动，发布清单不受影响。

### 修复

**稳定性与容错**

- 用量统计在读盘时校验天桶结构，畸形数据不再导致面板状态接口整体失败；单块取值失败时降级为兜底值并将原因写入 `statusErrors`，其余字段照常返回。丢弃畸形天桶前保留原始文件副本，便于事后排查。
- 面板状态与扩展数据通道修复三处缺陷：进程内扩展按内容指纹判定入口变化，避免同一毫秒内改写后仍加载旧模块；面板元数据透传支持数组与嵌套对象，避免被字符串化导致历史列表与额度显示异常；向导状态取值失败时不再伪造未完成状态，避免向用户错误提示重新接入。
- 用量统计重建天桶时保留按人格划分的累计字段，避免重启后首次写盘将人格用量重置为单次增量；记忆继承的旧事发时间不再将目标库中更新的近似事实标记为历史并移出注入队列。

**移动端与配置校验**

- 弹层重定位改用视觉视口坐标判定可见性，缩放平移后不再误关闭；图谱在浏览器接管纵向滚页时不再误选中星体；触屏下拉触发按钮补齐键盘入口。
- 对外地址在界面与服务端双重校验，拒绝凭据、查询串与片段，避免将访问密钥写入配置；保存后同步输入框状态，消除保存按钮持续可用的问题。
- 身份卡片跟随卡片透明度设置；图谱拖拽在卸载时释放指针捕获与监听，避免残留回调异常。

**面板与交互**

- 情绪项增删后刷新滑块快照，保留键在前端即时拦截并与服务端规则一致；对外地址输入框在归一化后同步草稿状态。

### 验证

- 全量测试 4996 项，4994 项通过，1 项跳过，1 项失败；失败项为本地框架副本的方法缩进与测试正则不一致所致，与本次改动无关，持续集成环境单独检出时该用例跳过。
- 类型检查与补丁空白检查均通过；本次改动经两轮独立复核确认闭环。

## v1.4.8：记忆留痕与按人遗忘、聊天命令注册、设置查找与面板配置补全

> 从 **1.4.7** 升到 **1.4.8**，末位 +0.0.1。配置兼容性：新增的 `memory.links.enabled`、`memory.semantic.enabled`、`chat.dupSimilarity` 均默认关闭；`speakUp.reminderEnabled` 默认值由 `false` 调整为 `true`，配置中显式写为 `false` 的继续生效。其余新增字段均带默认值或在读取时兜底，现有配置无需修改。聊天命令需框架 1.2.0 及以上版本方可上报。

一句话：本次更新完善记忆留痕、按人遗忘与称呼映射体系，新增宿主基础聊天命令、设置查找与小闹钟周期重复能力，补齐面板配置项，并修复攒批引用错挂、消息重复投递与归档后上下文断层等问题。

### 新增

**记忆 · 事实留痕与变更记录**

- 每条事实新增 `updatedAt`（最后一次结构性修改时间）与 `changes[]`（环形保存 6 条，记录 `edit` / `archive` / `unarchive` / `expire` / `restore`）。修改正文时保留旧说法与旧元数据的变更记录；`supersede` 不重复记录事件，因 `until` 与 `supersededBy` 已构成完整证据链。
- 四处白名单同步：`retention.entries()`、`insertRaw()`、`dry-run.normalizeEntry()`、`backup.restoreRetentionRows()`。老数据无新字段时读出按空处理且不写盘，文件逐字节保持不变。

**记忆 · 质量与整理完整性**

- 注入段在事实、档案、印象、自述四段共用的头部规则中加入「不逐条复述记忆内容」的统一约束；新增 `isNoiseFact()`，拦截以第一人称或第三人称指代开头的自我能力元评论与模糊性格评价。
- 衰减起点移除 `lastHit`，避免自动注入自我加权；`core` 可降档；语义改口判据默认关闭。
- `load()` 比对版本戳，`save()` 写入前执行三方合并，避免并发丢更新；容量淘汰通过 `dropped` 回传，不改变 `add()` 的布尔返回契约。
- `chronoWindow()` 按时间切窗并支持断点续跑，全部处理完成后才写摘要行；面板显示「平时注 6+3 / 库存」。
- 新增 `GET /memory/backlog` 与记忆页按钮，按「天 × 会话」列出尚未生成摘要的日记；判据与定时器同源。

**记忆 · 按人遗忘与人物档案**

- 按人遗忘完整版提供断链、归档、彻底删除三档，覆盖事实、日记、档案与图谱；新增人物身份基座与待确认别名队列。
- 遗忘操作立即生效，作废按天冻结的档案渲染缓存，并将相关人物从注入中移除；复核轮补齐八项遗漏情形，包括档案未拦截、主动问起时仍被提及、自述与自驱仍引用该人等。

**称呼映射**

- 新增 `addresses`（我该如何称呼对方）与 `nicknames`（他人如何称呼），按作用域存储（`addresses[chatId] ?? addresses['*']`），原 `alias` 作为全局兜底。
- 独立「怎么称呼他们」注入段，不并入按天冻结的档案段；`payload.mentions[].username` 登记进 `nicknames`，仅登记已有档案的人物。
- 面板编辑表单拆为「通用 / 本群」两栏，详情分三档显示称呼、本群称呼与他人叫法；新增快捷操作 `persona.address`。

**自述审批**

- 面板列出机器人写下的自述，主人勾选「算数」后进入「你答应过自己的」会话边界硬提示。未勾选不注入，正文变更即作废勾选，遗忘时一并清除。

**出站近似去重**

- 新增 `chat.dupSimilarity`（默认关闭），位于 `channel.send()`，覆盖主动消息、主回复、`qq_send` 与扩展 `/v1` 四条出站路径。
- 三条保守约束：短于八字不判重、仅与上一条比较、十分钟窗口。命中时返回 `ok: true` 并附 `skipped: 'duplicate'`。
- 面板在「聊天 → 说话方式 → 同一段别发两遍」提供开关，可见开关数由 33 增至 34。

**聊天命令**

- 将宿主基础指令注册到 roost 侧，由框架在入站阶段拦截并推送 `ext.command.request`，宿主执行后回执，不再作为聊天内容送入模型。
- 共 14 条命令，涵盖模型与思考强度、响应模式、事实记忆、会话重置、总开关、日记、主动搭话、状态与心情；权限由框架按群角色判定，宿主仅声明，不重复判定。
- 扩展可通过 `ui.commands` 挂接命令，仅限 `runtime: inprocess`、已声明的 `ui.actions`，最多 6 条。
- 新增只读 `GET /panel/chat-commands`，返回命令表、启用状态、框架支持情况与最近一次改名／拒绝回执；设置页「聊天命令」段提供总开关与逐条勾选。
- 宿主自报名由 `DSH` 调整为 `dsh`，避免生成超过命令名长度上限的前缀；框架重名改名结果记入日志并在面板展示。

**面板 · 查找与配置可视化**

- 一级导航新增「查找」入口（Alt+K），索引页面、功能项与配置段三类结果；布尔开关支持快速切换，配置段复用跳转定位并高亮。
- `Sec` / `GRow` 增加行级锚点并登记索引，切页后扫描 DOM 兜底。
- 自驱引擎页由单张长区块拆为六张语义卡：总控与状态、节奏与预算、她的手、预览与决策、方向与规矩、账本与复盘；状态文字改为带色调的标记，预览与决策调整为状态在上、明细分行。
- 补齐 25 项已接线但缺少前端控件的配置键，覆盖自驱、人格、主动搭话、记忆与召回、模型与聊天等域。
- 设置页新增默认折叠的「高级配置」段，收纳 `compact`、`offpeak` 与 `extensions` 的低频配置项。

**面板 · 人格页与许可说明**

- 人格页支持会话／群选择，结论行显示当前对象；按人指定的 openid 增加从私聊挑选的下拉入口。
- 结论旁补出四层优先级链（全局默认 → 会话／群 → 按人指定 → 模型覆盖），覆写块上移并标出实际生效内容。
- 关于页许可说明更新：框架 `qq-bot-roost` 与本仓 `dsh-roost` 均采用 AGPL-3.0-only，允许商业使用与收费。

**小闹钟周期重复**

- 提醒数据新增 `repeat` / `weekdays` / `intervalMin` / `until` 字段与 `nextReminderOccurrence()` 纯函数；触发后按周期续期，一次性提醒保持原有行为。
- 投递层区分成功与失败／让位：成功执行续期，失败或让位执行顺延，不删除整条提醒。
- `qq_set_reminder` 增加四个可选参数；面板代设区增加重复下拉、星期／间隔／截止输入，列表显示周期标记。
- `speakUp.reminderEnabled` 默认值由 `false` 调整为 `true`，显式关闭的既有配置继续生效。

**支持与诊断**

- 反馈弹窗新增「恢复默认设置」：`POST /support/reset-settings`，两段确认并校验 `RESET`；重建配置时保留接入引导与连接凭证。
- 新增「清除所有数据」：`POST /support/clear-data`，确认词 `CLEAR`；仅将记忆、日志、图库等迁入备份目录，配置、密钥、人格、扩展等予以保留。
- 诊断包增加功能开关摘要与两侧配置的逐字段脱敏视图；脱敏覆盖按字段名、已知密钥与令牌形状，OpenID 与白名单仅保留条数。

### 修复

- **攒批引用错挂**：多条攒批时回复的引用会指向末条消息而非实际回复对象。攒批结果新增编号文本及序号到官方引用索引的映射；多条攒批不再自动掷骰挂引用，出站层识别 `<<quote: #N>>`，无效序号不予引用。同时修正提示词写法与出站层索引契约不一致导致显式引用被静默丢弃的问题。
- **同一消息重复投递**：WS 降级时旧连接未关闭，同一进程维持两条事件连接，框架广播因而被投递两次。降级时先关闭旧 socket；`dispatch()` 增加有界最近序号集合按 `seq` 去重，不吞断线补拉的旧帧；`pump(gen)` 增加代次令牌，避免退避期间重连产生额外连接。
- **归档后上下文断层**：会话被归档后仅解绑 `sessionId`，新会话缺少开场摘要，且轮次计数残留导致首轮自述与承诺不被注入。解绑后按日记重建开场并清除轮次计数，提示文案改为中性表述。
- **按人遗忘未立即生效**：作废按天冻结的档案渲染缓存，不再记住某人时即时从注入中移除。
- **主人手填人物字段被覆盖**：巩固结果不再冲掉人工填写的字段。
- **自驱观察去重窗口过窄**：窗口由 60 提升至 60000，避免两轮重扫重写整窗。
- **启动判定被旧进程退出误伤**：判定逻辑不再受旧进程 `exit` 影响，失败时带出退出码与输出。
- **功能开关裸配置显示错位**：相关链接与语义改口开关补 `default: false`。
- **周期提醒边界**：失败或让位不再整条删除；非法截止值明确报错；间隔提醒维持原始相位；显式 `expiresAt = 0` 不被复活。
- **查找快切竞态**：修复快速切换后迟到的 `features.get` 响应将功能状态弹回的问题。

## v1.4.7：面板内置反馈入口、设置总览与聊天页、扩展作者引导、接入页四项修复

> 从 **1.4.6** 升到 **1.4.7**，末位 +0.0.1。配置不用改：新增的 `setup.frameworkAutoUpdate`、`setup.verifyIdentity` 都默认关（后者显式 true 才严格校验），老配置照常读。升级要点：手机端（dsh-go / PRoot）接入第 2 步卡死的死结从根上修好；面板兼容 DSH 0.2.3 新鉴权契约，不再全接口 403。

一句话：自己写扩展、找人反馈问题、看设置总览都有入口了；接入向导不再卡死，小闹钟真能发到 QQ，探活身份校验默认关、开关就在接入页。

### 新增

**面板 · 问题反馈入口**

- 页头「问题反馈」弹窗四段：先自查（FAQ 问答对）、看日志（内存日志 400 条 + 最近 3 条 error + 宿主/框架日志）、找我们（Issue 只留 GitHub，反馈群指向关于页扫码）、带走诊断信息（一键复制 + 导出诊断包 txt，整份过 `redactText` 脱敏）。
- 后端新增五条 `/support/*` 路由：`info` / `faq` / `log-tail` / `open` / `bundle`。「打开框架日志网页」由后端起系统浏览器，访问密钥不出宿主。
- 补 `.github/ISSUE_TEMPLATE`（bug.yml 四项必填 + 自查勾选；config.yml 保留空白 issue、只挂 FAQ）。

**面板 · 设置总览与聊天页**

- 33 个功能开关从「能力 → 权限」按域搬回各功能页，`FEATURE_HOME` 是唯一真源（新增测试断言每项恰好一个家，漏写即红）。权限页只留「谁能用」与一张指路牌。
- 新增二级页「聊天」（人设、说话方式、排队与插话）与「设置总览」（运行总闸 + 五域现状，点「去调」直达）。记忆页 16 张、主动搭话页 11 张各分四段页内页签；三级导航改成分段控件，一级药丸 / 二级下划线 / 三级分段各有选中态。
- `goTab(id, sub)` + `subHint` 打通到具体页签，指路牌与「去调」不再「跳过去再自己找」；设置页「配置全文」收进弹窗，有未保存改动时不让直接关。

**扩展 · 作者引导**

- 新增随包文档 `docs/写一个扩展.md`（断网可看）：从清单到能跑的最小 stdio server 示例、改完怎么生效（DSH 侧重连，宿主无重载通道）、怎么投稿到市场。已装页与市场页各挂一张折叠卡。
- 新增 `/extensions/guide | prompt | open | fork` 四条路由；「复制给 DSH 的话」由宿主生成（带真实目录、API.md 绝对路径、「只改这个目录」的边界），骨架生成成功即自动进剪贴板。
- 已装行补「打开文件夹 / 复制给 DSH 的话 / 复制一份来改」，空状态改成「装一个，或者自己写一个」；手写扩展的 config 不再只读（配置在宿主 cfg，不碰用户文件）。

**接入页 · 框架自带更新**

- 检查读框架启动自检快照（`GET /api/services` 的 `extra.autoUpdate.last`），不自己打 GitHub；`setup.frameworkAutoUpdate` 默认关，开着且检测到新版才自动装。
- 手动「立即更新」不受开关限制；装完都不重启，`needsRestart` 常驻提示。「装过一次」记版本号而非布尔——框架重启后能自动清除，否则面板永远挂「需重启」且后续新版永不自动装。

### 修复

- **接入第 2 步卡死（手机端 dsh-go / PRoot）**：`/healthz` 的 `dirHash` 严格比对在软链 / junction / 绑定挂载 / 大小写下两边算出不同值，Roost 明明在跑却被判「别家的」，20 秒后报超时。新增 `setup.verifyIdentity` 默认 `false`（关闭只看「端口上有合法 Roost」，哈希差异仍按哈希去重记日志供排查）；`healthDirHash()` 加 `realpath` 归一；新增 `pidOwnedHere()` 严格兜底（pid 在本目录实例表且心跳新鲜才认）；探活失败带出逐端口原因，替代统一那句「去目录里手动跑 node src/main.js」。
- **面板全接口 403（DSH 0.2.3）**：新版 `webServer.register` 在调 handler 前完成鉴权、把准入 Peer 作为第三参传入。注册时声明 `auth: skipFence ? 'anonymous' : 'required'`（旧宿主不读该字段照常跑），handler 加第三参 `peer`：有 Peer 直接用、无 Peer（旧宿主）走原 `fence(req)`，不再二次鉴权。两代宿主共用一份代码，`Origin: null` 拦截仍在鉴权之前。
- **接入页探活身份校验开关**：#91 只给了配置项，撞上问题的用户得手改 JSON。接入页「组件版本」后加 `ProbeIdentityCard`（不带编号，避免被读成接入第 7 步），点即写、不用按保存；存失败弹回真实值并原样转述后端报错；`detect()` 回生效值（显式 true 才算开），避免没写过键的用户看到空档开关。
- **面板内绑定框架主人**：接入页支持直接绑主人，旧框架降级跳转。
- **小闹钟到点真的发到 QQ**：`fireReminder` 补 `sendOut` 投递，成功判据改成通道返回（以前「模型吐字即成功」，面板记已触发而 QQ 一条没收到）；记录带 `chatId` 发给设闹钟的私聊，老记录回落主人；gate 放宽到任意私聊（均在白名单内），非主人目标只给聊天档权限；支持「一分钟后 / 半小时后 / 2小时」相对时间。
- **扩展教程链接 404**：面板「写扩展教程」原指向框架仓 `master`，但 `docs/写一个扩展.md` 只在 dsh-roost，点过去必 404（且上轮测试把错值写进了断言）。新增 `SELF_REPO` / `GITEE_SELF_REPO` 唯一出口，GitHub（`main`）+ Gitee（个人号 `tdcq9594`）两条链接并排；测试禁止链接里出现框架仓 slug、禁止 Gitee 出现 `roost-qq`。
- **教程清单示例 scope 写错**：3.2 节 `"scopes": ["message:read"]` 不在允许列表（只有 `message:write`），照抄装扩展会被整份拒收。改成 `state:read` 并补提示；测试真跑 `validateManifest` 校验示例、断言教程中每个 scope 字面量都在 `EXT_ALLOWED_SCOPES` 里。
- **文档过时**：README 自驱引擎改「v1.4.5 起成链」、特性数 20→22、向导七步→六步；USER-MANUAL 去掉已移除的 `/inbound` 与 ai-chat 时代插件配置；API.md 最小授权 scope 改 `memory:write`（与 `EXT_DEFAULT_SCOPES` 一致）；开发过程文档 `QQ-Agent人格迁移.md` 外迁并加 `.gitignore` 护栏。

## v1.4.6：引用回复与只撤自己、出站污染闸、扩展长期规则、群聊策略四页签

> 从 **1.4.5** 升到 **1.4.6**，末位 +0.0.1。配置不用改：引用回复默认开（概率 40%）、`qq_retract` 默认注册；扩展写规则要单独授权 `rule:write`，不装带该权限的扩展就不出现；群聊策略的四页签只是原设置的重排，老配置照常读。

一句话：她说话更像真人了——能按概率挂引用、只撤自己发的消息，出口多一道污染闸；扩展可以给对话加长期规则，面板上能按群「临时安静」，群聊策略拆成四页签更好找。

### 新增

**怎么说话 · 引用与撤回**

- `qqTools.quote`：每轮掷一次骰子（默认开、40%），命中只给这一轮的**第一条文字**消息挂引用；独立图 / 语音 / 文件不挂，也不消耗这次机会（失败会还回去）。设置项在「群与频道 → 群聊策略 → 所有群默认」第 09 张卡，能力页「怎么说话」组同改。
- `qqTools.retract`：给她一个 `qq_retract`，参数只有 `index`（1..5 = 倒数第几条），目标由宿主从自己记的环形里挑——模型没有语法能指向别人的消息，哪怕机器人在群里是管理员。关掉时工具整个不注册、提示词也不再教。
- 顺带修掉老 bug：`REFIDX` 被 `.slice(0, 128)` 截断，长消息 id 挂不上引用。

**出站污染闸**

- 新增 `outbound-guard.js`，接在 `channel.send` —— 主动消息 / 主回复 / `qq_send` / 扩展 `/v1/send` 四条路的唯一汇合点；拦下的当空文本走既有失败分支，不自造返回形状。
- `cleanOutbound` 加 `level:'light'`（通道层用，不截「最终回答：」，避免误删扩展正文），并剥 `ACP <acp …>` 外壳留正文。
- 提示词里补当前日期与时段（只到「上午 / 下午」，不带分钟，免得每请求重发的 system 前缀缓存每分钟失效）；纯 dsh-roost 部署时注入宿主内置标记契约，让模型知道有哪些标记可用。

**扩展 · 长期规则**

- 新增 `POST /v1/prompt.rule`（scope `rule:write`）：扩展可以一次提交整套对话规则，按 `kind`（`all` / `private` / `group`，频道算 group）决定哪几句在哪出现，等价于 aurabot 模块里的 `api.rule`。装扩展时主人会单独看到「给你的对话加长期规则」的授权提示。
- 整份替换、校验不过整份拒（`rules: []` 清空；单条 300 字 / 最多 20 条 / 合计 3000 字），不做半份生效；注入段 `roost-ext-rules` 排在权限之后、发言方式与宿主硬约束之前——扩展放宽不了权限，也压不过安全边界。

**面板 · 临时安静与群聊策略**

- 面板加「临时安静」：按群手动静默 0..43200 分钟，一个入口既能设也能解除。静默写在框架的运行时状态里，不写配置——不会「点一次安静、重启后还安静」；读不到状态时明确报错，不拿空表冒充「没静默」。
- 群聊策略页拆成四页签：单个群 / 所有群默认 / 不回应的人 / 最近判定；默认页签按常用程度重排，顶部放最常调的四项。单群覆写扩到 20 项，含逐群话题词与忽略词，三态对外静默，保存失败保留草稿。
- 群响应模式 `chat / observe / off`：`observe` 只写日记、不建会话、不调模型；不回应名单按 openid 匹配，主人与 `ownerAliases` 永久豁免。话题相关度门槛与群冷清两道插话闸，观察窗口没走满时放行，不把「不知道」当「冷清」。

### 修复

- 入站去重：旧框架、多连接各收一份、补拉与实时叠加都会让同一份消息两次进攒批，模型一次看到同一句两遍。现在按账本 `eventId`（重推不变）优先去重，退回 `chatId + msgId`，两者皆空时放过不去重——宁可重复不吞真消息；闸插在判定之前，旁听不会把同一句记两遍。
- 出站闸不再把正常英文回答当思考；长思考引导改为「先把已想到的部分用 `qq_send` 说出来」，去掉拖延话术。
- 忙时（上一条还在想 / 没赶上 / busy）提示一律静默只记日志；队列软上限超出不拒绝、继续排队，只受 deadline 淘汰；群聊忙时 steer 插话加每轮 8 次 / 60 秒护栏，插话文本带发言人名。
- 扩展规则的场景判断改走 `sceneOfKind`，规则正文里的换行压平；停用的扩展不再往 system prompt 里塞东西。
- 修掉 1.4.5 新增的 `autotelic_propose_say.reason` 误写 `required:false`：DSH 的注册器遇到就返回，导致其后 12 个工具全没挂上（issue #81）；护栏改成全量 fixture 断言 18 个工具都在。
- 修正提示词里教错的权限与场景，补上漏掉的工具与标记；静默剩余分钟现在真的会往下走。

## v1.4.5：自驱引擎成链、被 @ 补齐上下文、接入页一键卸载重装

> 从 **1.4.4** 升到 **1.4.5**，末位 +0.0.1。配置不用改：目的引擎改为默认开（显式写 false 才关），新增的自驱字段默认关、默认空；老账本照常读。单张读图上限从 2MB 提到 **5MB**，面板可改。

一句话：把目的 / 自驱引擎从「只有状态条」接成观察—决策—执行—反馈的完整链路，被 @ 时能补齐她没见过的群消息，接入页可以保留数据卸载重装。

### 新增

**自驱 · 目的引擎**

- 只读状态与控制面：`/autotelic/env`、`/purpose/status`、`/v1/proactive/status` 与面板「能力状态」条，直接说明现在为什么不能立项 / 推进。
- 三段决策：意图 → 把关 → 行动单，决定与推进写进 `decisions.jsonl` 哈希链（含轮次、证据、终态），面板可看可纠偏；零副作用的 `/purpose/preview` 可先试算再决定要不跑；素材不够时宁可不开口，不硬编由头。
- 执行编排：三级分级、五类硬禁区、touch-owner 类进确认队列、写前快照、终态回调；确认 / 取消 / 纠偏都在面板上。
- 反馈与技能层：被忽略 / 被纠正会进熔断与抑制（同 tag 24 小时频控），面板可解除 park、清待审；技能索引带快照，支持回滚 / 归档 / 修订。
- 到期跟进：按真实记忆里的到期事实生成独立主动候选，有自己的开关，与 prompt 注入互不联动；问过会按 1/3/7 天再约，问满三次自动收尾。
- 她的双手（都可单独关）：跑自己写的 Python（默认关，子进程超时强杀、不继承 API key / cookie / token、脚本与产物只落数据目录、框架源码不可达）；写用户模块与自己的笔记（模块只写不加载，代码里禁止 import / require，框架源码不可达）。
- 日对账：把她的自述（每日一页）和机械账本（审计 / 任务）交叉核对，账被动过、漏报、虚报标红，意图没结果、有调用没挂任务标黄；面板可一键对账、看任务详情与某天复盘。
- 接管（刻意收窄）：只允许她改「自己想琢磨的方向（seeds）」，白名单 + 冷却 + 变更历史，不碰权限 / 配置 / 工具 / 人格；面板可看接管状态与提案列表。
- 小闹钟与追问：她在私聊里给自己设一次性提醒，到点只叫醒会话、**不替她发消息**，面板可代设、看「待触发」；她问了你一句、15–40 分钟没回时会轻追一句（每句最多一次），与「主动搭话的追问上限」是两件事。
- 自驱刊物：每日一页与梦分别落在 `daily/`、`dreams/` 独立目录（`/autotelic/journal`），不混进聊天日记；「今天没敢说的」保持留白。心情明显偏离中性时写一条情绪观察，一小时节流，未接线时保持惰性。
- 面板补齐：数字越界提示与 clamp、三档节奏预设、每日上限双联、安静时段、驱力可视化、操作结果回显、「当种子」采纳；目的引擎开关移到主动搭话页顶部并改成显眼状态条，朋友白名单独立成节（填 openid，最多 10 人，需引擎开启）。

**出站策略**

- 扩展主动消息接入 `admit → reserve → commit/release`：账本、重试、统计与三档 `pass / gate / broker`；有档位但无可用源时明确拒绝，不静默放行；试运行会释放预占，空 target 补成 `private:<主人QQ>` 再进治理。
- 判定方下拉按实际注册的策略源动态生成，不再写死单一来源。

**上下文 · 记忆**

- 被 @ 时按账本缺口补齐她没见过的消息：来源白名单（真人消息与自有协议，命令回复按 `reply_to` 剔除），按账本主键 `eventId` 对账，自己的回复不再被当缺口重补；查库失败 / 账本未开时退回额度。
- 翻记录的条数、次数与预算全部可配，`/mind?q=` 预览与实际注入一致；【刚才说到】记水位线，只有真注入才推进，预览不消耗缺口；缺口与日记补足到 `recentLimit` 并按本轮正文去重。
- 一轮多段正文：纯对话轮按原文拼接（不再只发最后一段），工具轮仍剔除工具前后的过程话。

**图片**

- 单张读图上限默认 **5MB**，模型页可改（1–50MB，热读生效）。
- 超过上限的图先用功能包里的 ffmpeg 自动压到上限以下再喂模型（优先用本插件装的，没装则用系统 PATH 里的）；动图不压，避免丢动画。模型页可关掉压缩。
- 压不下来时如实说明「多少 KB / 上限多少」，不再只给一句「没取到」。

**接入页**

- 第 1 步新增「一键卸载」与「卸载重装」：config / 数据 / 人格 / 扩展四项可逐项保留；先停 Roost 再动，停不掉一个文件都不改；先装到空目录再搬回勾选数据，失败整目录回滚；拦住盘根 / 家目录 / DSH 数据目录等危险路径，旧目录没删干净会说明位置。

**其它**

- 向量失败落盘最近记录并透传到状态警告。
- 新增 `THIRD-PARTY-NOTICES.md`，登记移植代码的来源与署名。

### 修复

- 危险命令安全门把**任何**含 `format` 的命令都当成格式化磁盘，`git format-patch`、`npm run format` 会被直接拒掉；而且它对所有会话生效，你自己在 DSH 里写代码也会被这个插件的安全门拦下。现在规则收紧到「真的在格式化目标」（含带引号写法和 `Format-Volume`），并且只拦 Roost 的会话。
- 超过 2MB 的图以前直接跳过、只在日志里写一句，模型收到的是「发来一张图，但没取到」，看不出是尺寸问题；现在会先压缩，压不下来也会明说超限（同时顺手修掉「把看图关掉 / 图片没有地址时也报没取到」和说明错位）。

## v1.4.4：Roost 探活修正与自驱引擎对齐起步

> `latest` 从 **1.4.3** 升到 **1.4.4**。配置不用改；新增的自驱字段都是默认关、默认空，不填就不启用。版本号按约定末位 +0.0.1，不按改动量跳 minor。

一句话：修掉「Roost 明明上线、面板却一直显示没启动」的探活误判，自驱引擎开始对齐 aurabot 的证据链、会话隔离与能力状态。

### 连接 · Roost 探活

- 真框架的 `/healthz` 只回机器人状态、不带 `pid` / `dirHash`。过去探活在「实例表有记录但响应没 pid」时会把已上线的 Roost 判成「没在跑」：面板绿灯不亮、按钮变不成「关闭 Roost」，还会诱导重复启动。现在这类「无从校验身份」的情况按放过处理；明确带了 pid 却对不上实例表、或 dirHash 不匹配，仍照旧拒绝，不会把别家的 Roost 认成自己的。

### 自驱引擎 · 阶段 0/1

- 面板加「能力状态」条：直接说明为什么现在不能立项 / 推进，以及「允许动手」只是 prompt 措辞、危险命令仍由宿主全局守卫拦截，不再让人点了按钮才知道没反应。
- 账本扩充五类记录（梦种子 / 行动单 / 证据 / 技能 / 四态判定）与会话、证据字段；新旧账本混排仍能验链，篡改新字段会断链。老账本不因升级而失效。
- 每个琢磨的项目用独立会话，不再共用一个会话互相污染；主人约束规则进账本与面板，为后续「候选阶段硬否决」备好数据。
- 修掉「追问上限」面板读得到却存不进配置的假值；新增目的引擎状态数据层（带写前快照与坏文件降级），只做存储、不做算法。
- 刻意边界不变：不自动写代码 / 跑 Python、不往主人私聊推；审核终态、错误码分治、素材审批、互动召回四窗口、大样本群授权前置等反超项都没动。

## v1.4.3：扩展页签即时出现、卸载残留收尾与已安装页常驻

> `latest` 从 **1.4.2** 升到 **1.4.3**。配置不用改；已装扩展的令牌与权限不变。版本号按约定末位 +0.0.1，不按改动量跳 minor。

一句话：装完扩展立刻出现自带页签，Windows 卸载占目录时不再留下高权令牌，一个扩展都没装时「已安装」页也常驻。

### 扩展 · 安装与卸载

- 市场装完、敏感权限确认后安装、停用之后都会重拉 `/extensions/ui`，扩展自带页签与索引卡即时出现，不必整页刷新；服务端现读清单，无需重启 DSH。
- Windows 上扩展进程占住自身目录导致 `rmSync` 删除内容留空壳并抛 EPERM 时，`remove()` 捕获异常并按清单是否还在区分两种情况：文件已删 → 照常吊销令牌、清密钥 / api.clients / 权限组 / 清单指纹并回 `partial`；文件没删动 → 报 `remove_failed` 且**不吊销**（避免废掉仍在运行的扩展）。
- 空壳残留提示「重启 DSH 后自动清」，非空残留如实提示手动删除；partial 说明与手写目录备份路径原样透到面板，不再被一句「已卸载」盖掉。

### 面板 · 已安装页

- 一个扩展都没装时，「扩展 → 已安装」页不再自动隐藏；空态给出「去扩展市场装一个」的路标。仍可在个性化页手动隐藏。

## v1.4.2：语音对齐 aurabot、探活身份校验与面板细节升级

> `latest` 从 **1.4.1** 升到 **1.4.2**。配置不用改；新增的声音来源按需填密钥，不填就不启用；GPT 自启动默认关，在语音页打开才拉起。版本号按约定末位 +0.0.1，不按改动量跳 minor。

一句话：语音补齐七种声音来源与 GPT 三项增强，修掉跨目录 Roost 探活误判，卡片背景、接入步骤、扩展管理做了一轮面板升级。

### 语音 · 与 aurabot 对齐

- 声音来源改卡片网格，补齐 auto / CosyVoice / 火山 / Fish Audio / Breeze / MiniMax / Windows 七种来源；密钥只进密钥库，不下发给模型。
- GPT-SoVITS 三项增强：换角色连参考音频一起切、权重每次合成都重新确认、语义复用按服务实际能力自动探测（不支持就禁用，不再假设）。
- 新增音色方案库（保存 / 应用 / 删除）与异步试听；载入方案不再清空未覆盖的路径字段。
- 可选「随 DSH 启动拉起 GPT 进程」，默认关。
- 修正采样率表述：QQ 只要 SILK 容器、不限采样率，32k 也能直编，不再白跑 ffmpeg；去掉前端 `process.platform`，修复 Windows 下声音卡片报错。

### 探活 · 消除跨目录误判

- `/healthz` 应答新增目录身份指纹 `dirHash`，配合实例心跳判活：只有本目录的 Roost 才算在线，别处启动的不再显示「在跑」。

### 面板

- 卡片背景可单独设颜色与透明度（0% 不透明 → 100% 全透明，默认 50%）；只给真正的分节容器，嵌套卡片不重复套底。
- 接入步骤去掉圆圈 + 竖线轨道，改成普通分节 + 状态徽章。
- 扩展页纳入「个性化 → 菜单顺序与显示」，可显隐与排序；扩展自带页面可选跟随本体主题（默认关，垫片白名单校验）。
- 扩展「已安装」页补停用 / 卸载入口；市场页危险按钮文字不再发淡，看着像不可用的问题修掉。

### 文档

- 统一声音来源数量与语速口径：内置五家共用 `tts.speed`，火山 / MiniMax 用各自的字段。

## v1.4.1：记忆系统扩建、面板升级与回归修复

> `latest` 从 **1.4.0** 升到 **1.4.1**。配置不用改；本地向量 / ONNX 运行时按需在「功能包」页安装；老库会自动迁移到 v2，无需手工处理。版本号按约定末位 +0.0.1，不按改动量跳 minor。

一句话：新增证据账本、双时态、心智模型、待跟进、做梦、本地向量与多项面板视图；修复下拉、语音、危险确认、扩展残留与工具注册问题。

### 新增 · 记忆核心

- **证据账本与信念演化**：事实/信念记录证据出处，随证据增减改变强度与趋势；过时、弱化事实在注入时标注，不再把过期判断当现况。
- **存储版本化与双时态**：记忆库升级到 v2，带迁移校验与一致性快照；条目区分 `world / experience / observation`，支持 `validFrom / validUntil`；撤回级联修正，失效日记不再经图谱联想回到召回。
- **心智模型与按证据升档**：按实体组织「她现在相信什么」；记忆条目随使用自动升档，重复出现的事实不再永远停在低置信度。
- **检索编排与时间定位**：召回加入时间臂、融合保底与 trace；中文时间表达直接参与召回；融合结果可回看是哪一路命中。
- **显式指令与雷区**：E1 `Directive` 硬规则置顶注入；E4 `dislikes` 单独记录她讨厌什么，可撤销；实体热度、向量维度校验、按人关记忆补齐。
- **待跟进与做梦**：`followUp` 在约定到点时提示一句，巩固时自动提炼；夜间做梦趁巩固之后把当天过一遍；衰减时间常数随 access 拉长，越常被想起越耐遗忘。
- **两档 gist 与 facts 因果链**：低风险摘要分两档；facts 之间改为真指针并补四处白名单。
- **注入热度五层防护**：换 tau20 衰减、老库 v2 适配，防止少数高频事实挤占全部注入预算。
- **补充修复**：巩固前置分流（纯语气词不再送模型复核）、坏批退避（脏数据不再每天阻塞）、换模型后旧向量重算、空 question 僵尸不再挤占护栏。

### 新增 · 本地向量与离线能力

- 本地 embedding（e5-small，中文可用）与本地 cross-encoder rerank，复用 onnxruntime；提供模型下载器与功能包页按需安装。
- 扩展清单只在真连通后上报，内容不变不再重复 RPC；哈希算法双写兼容，修复旧版 1.4.0 扩展装不上。

### 面板

- 全局视觉升级：数据页卡片化、统一圆角交互，自选强调色贯穿竖线与卡片底。
- 记忆页新增审计日志查询、记忆统计快照、来源统计、时间轴独立投影（digest + 印象 / facets / 分页）、召回预览二跳联想标注、星图批量复习与改档入口。
- 人物墙管理深度、人物档案补 `style / persona` 维度、群印象档案、向量运维（test / rebuild + 索引进度）。
- 证据趋势与出处在记忆页可见；记忆页筛选改用圆角自定义下拉；ONNX 从语音页剥离，功能包页独立安装。

### QQ 与工具

- 取消 `qq_send` 单轮段数硬限制，按官方新口径交给框架处理。
- 语音标记提示词与图片卡片并列；`qq_send` 报错只教一套 `<voice>…</voice>` 写法，按 TTS 开关门控。
- 工具定义删除 `required:false`，修复工具整组注册失败。

### 修复

- **安全**：危险命令确认移到 quota 早退之前，默认配置下真正生效；新增命令工具白名单，避免普通工具参数里的 `format` / `shutdown` 等裸词误判。
- **TTS**：关闭、合成失败、发送失败或没有语音通道时统一降级发文字，不再静默吞掉内容；语音条额度只在成功发送后计入，失败一律回退。
- **面板下拉**：布局与外观样式拆开，窄屏/右下角自动收敛并翻转；滚动和 resize 重新定位；禁用项的键盘 Enter 不再失灵；补浅色兜底。
- **扩展**：卸载残留空目录自动清理；非空无清单目录按是否市场安装分别处理；`isForeign` 补 ID 校验；主动消息队列读档不再刷屏。
- **试运行**：开启确认改用面板同款弹窗，不再依赖 webview 里受限的原生 confirm。
- **发版前自检**：修掉 2 个 P0 + 7 个 P1「看着在、其实没生效」的问题。

## v1.4.0：图库、会话隔离与发图能力的集中更新

> `latest` 从 **1.3.16** 升到 **1.4.0**。原计划的 v1.3.17 未发布，其更新内容全部并入本版；本次按次版本发布。QQ 被动回复限制按 2026-11-17 官方变更整体放开，涉及回复次数、单轮分段与私聊回复路径。配置无需修改；已有图库索引在首次同步时自动补齐尺寸字段，标注不会丢失。

一句话：**图库改为按序号使用并支持看图、存图与素材池复用；修复多会话并发导致的场景与记忆串味；发图可指定显示尺寸；QQ 表情入站可读、出站标记移除；忙时消息攒批，不再逐条提示「还在想」；单轮分段上限按官方新口径放开；依赖安装增加不经过 npm 的备用来源。**

### 新增

- **图库看图与存图**：新增 `gallery_show` 直接读取图片内容，不再依赖文件名推断；`gallery_save` 支持已收图片、本地文件与 http(s) 链接（含 SSRF 防护）。图库清单输出原始宽×高，模型据此决定显示尺寸。
- **发图显示尺寸**：新增 `<<image: 值|宽x高>>` 与 `<<image-alone: 值|宽x高>>`；只写一侧按原始比例补齐，两侧都写可缩放或变形。图文同行时的高度参考值为 14px（纯色方块实机对比，手机与桌面一致）。
- **官方素材池作为图库线上层**：同一张图仅上传一次；配额不足时自动淘汰，常用图可固定。读取已有表情标注结果，避免重复调用模型。
- **不经过 npm 的依赖备用来源**：npm 不可用或安装失败时改用模块市场内置包，框架与功能包两条链路均已接入，能力页显示实际来源。
- **群消息合并参数**：面板新增「群里停顿多久算一段」「群里最多等多久」，默认 5 秒与 15 秒。
- **交流群二维码**：关于页展示。

### 优化

- **会话隔离**：场景快照改为按会话保存（`src/turn-scene.js`），注入函数显式接收会话对象；取不到时返回空值，不再回退到进程级 `lastScene`。面板 `/mind` 与 `/compact` 支持指定 `chatId`。
- **图库序号化**：模型只使用 `#序号`，文件路径与素材 URL 均不进入上下文。
- **忙时攒批**：机器人正在回复期间到达的消息先攒着，本轮结束后合成一批处理，不再逐条回「上一条还在想」；私聊忙时改用 steer 插话。队列满时的串行缓冲降级为极端并发兜底。
- **单轮分段上限**：按官方 2026-11-17 口径放开，群 / guild 默认值与上限均为 50 段，私聊仍为官方的 4 段；超过允许次数时由框架改发主动消息。
- **QQ 表情入站解码**：`<faceType=…>` 统一在正文提取点 `textOf()` 译为【表情: 名称】，journal、记忆与摘要一并生效；按 `faceType=` 圈定标签，不假设属性顺序，`ext.text` 优先。码表换成框架同源的 290 条真表（旧表把面板顺序号当协议 id，老段 102 条全错；173 条可比条目仅 71 条正确），以账本 17 条真实样本反证，删除 2 条来源不可考的条目。
- **接入指引**：首启向导的「接收所有消息」改为说明由群主在最新版手机 QQ 开启，不再指向开放平台或不存在的 intents 位。
- **面板显示**：素材「到期」改为剩余天数；关于页版本读取修正，许可证标为 AGPL-3.0。

### 修复

- **QQ 表情出站标记移除**：`0x14 + faceId` 仅手机 QQ 可显示，PC QQ 显示异常，markdown 通道会吞控制字符；出站链路整体撤掉，只保留入站解码与 `stripFaceMarks()` 兜底。面板表情卡片与提示词段同步下线，手册说明替代方案。
- **发图配额占用**：补上此前声明未实现的 `deleteImage`，「用完即删」模式生效，不再长期占用官方配额。
- **图库面板**：修复空库、修改分类被撤销、停用不可见或不可恢复、停用图片仍可发送等 11 处问题。
- **头像**：TTL 比较取整，修复同一毫秒内生成的图片被判为未过期。
- **自检**：整理进度、IPv6 黑名单、失效配置项、表情码表补齐 4 条。

## v1.3.16：一轮审查修掉 2 条 P0，扩展页面进了沙箱

> `latest` 从 **1.3.15** 升到 **1.3.16**。配置不用改；老库文件、老页签链接都不受影响。

一句话：**四路审查加三轮复核共修掉 2 条 P0 和 13 条 P1——不同会话不再被挤进同一条队列、扩展的默认权限读不到备份凭据、彻底删除真的删干净、发消息失败不再假装成功；扩展面板页进了沙箱，能力收窄到「清单里声明过的 scope」。**

### 一、两条 P0

**不同会话被挤成一条队列。** `chatOf` 返回的是对象，却被当字符串拼进 key，于是 `String({…})` 恒等于 `[object Object]`——全进程只有一条队列。第三个会话的消息会被「上一条还在想」拒掉，而且**不重试**；`isBusy(chatId)` 也恒为 false，面板上永远显示空闲。实跑：修前 4 个私聊只有 1 条 lane、第 4 条被拒；修后 4 条 lane、全部 accepted。

**默认权限的扩展能读到备份凭据明文。** `GET /v1/config` 只要 `state:read`（默认 scope、安装时不用确认），而脱敏名单漏了 `backup.remote.gitee.token` / `webdav.pass` / `passphrase`——三份凭据原样交给任何装上的扩展。

### 二、发送记账：说出口的话不能凭空消失

主回复、`qq_send`、`qq_send_file` 三处都不看出站层返回的 `{ok:false}`。最刺眼的是 `qq_send`：发送失败仍然 `parts += 1` 并回 `ok:true`，宿主以为「已经用工具发过」，主回复分支就不再发正文——**这句话彻底消失，日志里看不出来**。

`qq_send_file` 的判据原本是死代码：正文空串时出站层返回的 `r` 恒为 `{ok:true,sent:false}`，判 `ok` 永远判不出失败。改成带出 `filesOk`。

### 三、记忆与隐私：彻底删除要真删干净

「彻底删除」漏了三处：

- `aliasesOf` —— 换过机器人的会话只删一半；
- `closing.json` —— 收尾摘要加私聊里那句没回的话，**每轮无条件注入**；
- `delivery.json` —— 发出去的正文。

压缩开场缓存在内存里，日记删了它还在。另外清空记忆时抹掉的正文没有落盘（`n === 0` 就不 `save()`），重启又回来了。

### 四、数据落盘：不再整库覆盖

- `memory.json` 读失败后整库被覆盖；
- `prefs` 读失败丢 `deleted` 墓碑——用户删掉的内置人格会复活；
- `sessions` 损坏不隔离，还丢了 `chats` 之外的字段；
- 日记 JSONL 的 `rewrite()` 直接盖活文件，`personas` 三处写人格文件同理。

原子写统一到 `src/atomic.js`，一处口径。

### 五、扩展面板页：声明即授权 + 沙箱

扩展的面板页以前是**同源 iframe**：页面里的 JS 直接 `fetch('/roost/api/quick')`，而那个接口只判「是不是主人」——等于把面板交出去。一个页面渲染了群消息里的内容（B 站标题、群昵称），一条 XSS 就能改人格、读全部记忆。

这次把它收成三件：

- **声明即授权**：60 个面板 op 全部映射到 scope（`groups:read` / `model:write` / `host:maintenance` / `memory:purge` / `ext:manage` 五个是新增的），清单里声明了才能用，没声明一点都拿不到；
- **沙箱**：页面进 `sandbox`（不给 `allow-same-origin`），能力收窄到「声明过的 scope」。宿主注入一段 `fetch` 垫片，**5 个存量扩展的页面代码一行没改**；
- **清单指纹**：安装时记下 `plugin.json` 的哈希，装完再改清单就拒绝开页面（锚点存在扩展目录**之外**，否则扩展能连指纹一起改）。

面板自己的按钮带 `@panel` 标记、扩展页面带自己的 id；漏传标记直接 400，不再「没带就是全权」。

**升级后第一次打开扩展页面，如果提示「这个操作需要 xxx scope」，去市场把那个扩展更新到最新版即可。**

### 六、面板

- 客户端令牌列表分页 + 关键词过滤（令牌多了以后一屏塞不下）；
- 长期定时器集中登记，teardown 只清一处；
- 「翻一翻」切会话不再把新群的行接在旧群后面（行内「归档/作废」也就不会打到错的会话）；
- 页头的总开关不再被迟到的响应弹回；
- `safeSvg` 堵住自嵌套与 `<svg/onload>` 绕过；
- 压缩开场持久化 + 日记可信度列 + 检索去重。

### 验证

**3404 条测试**（新增 200 余条），关键路径都是行为测试而不是源码 grep：假通道断言 `filesOk`、`/v1/memory` 回 503、JSONL + `final:false` 能 rekey、`cleared` 过重启、graph close 两态、垫片真灌进假 `window` 跑。

把 21 处修复分别改回旧写法（含语义变异，不是改字面），对应测试全部变红。

### 还没做

- `aliasesOf()` 只在内存，重启后「彻底删除」跨键失效（既有缺口）；
- `backup` >2GB / `personas` 原子写 / `graph` 事务：只有代码，没有行为测试（无法注入故障）；
- 主回复进审核（`pending`）时仍立刻写日记（既有口径）。

## v1.3.15：面板能改外观了，深夜只有你叫得醒她

> `latest` 从 **1.3.14** 升到 **1.3.15**。配置不用改；老库文件、老页签链接都不受影响。

一句话：**侧栏多了「个性化」页——菜单顺序、页签显隐、6 个强调色、一键关动效，偏好只存在你这台电脑；群里能设「对外静默」，那段内别人的 @ 都不起轮次、只有你叫得醒她；roost 没开时发帖页不再报「没见过的错误」。**

### 一、概览 → 个性化：菜单自己排

新的一页，四块：

- **菜单顺序**：只动组内。每组上下移，没排过的按原顺序接在后面——所以以后升级加了新页，它永远可见，不会因为老偏好里没它而消失。组间那 7 个一级分组不动（那是信息架构，改了文档和截图全对不上）。
- **页签显隐**：把常年不用的页从导航里拿掉。**隐藏只是拿掉入口**——功能照常跑，被藏的页用 `Alt+K` 仍然能搜到，结果后面标「（已隐藏）」，点进去正文照常渲染、导航标「当前页」。要真关某个功能，还是去「权限」页改开关。
- **强调色**：6 个预设 + 跟随宿主。只换面板自己的强调色（选中下划线、药丸底、焦点环），不动宿主的背景与文字；深浅两套各给一个值，浅色主题下不会出现荧光色下划线。这几个值都算过对比度（最低 5.01）。
- **动效**：一条开关全关（分节入场、切页淡入、指示呼吸圈、按钮回弹）。

**七个页签不许隐藏**：概览、设置、权限、市场、接口、语音，以及个性化自己——前六个是「出问题时唯一的恢复入口」，语音那页还装着「听语音」的唯一入口；个性化自己藏了就再也进不来。

偏好存本地（`roost.ui.v1`），只存在这台浏览器；页内能导出/导入一段 JSON，换电脑手动搬。

### 二、群聊策略 → 对外静默：这段内只有你叫得醒她

和原来那行「她别插话」**是两件事**：

| | 她别插话（原有） | 对外静默（新增） |
|---|---|---|
| 这段内她主动接话 | 不接 | 不接 |
| 别人 @ 她 / 引用 / 唤醒词 / 追问 | **照常回** | **不起轮次** |
| 你说话 | 照常回 | **照常回**（你豁免） |
| 私聊 | 不受影响 | 不受影响 |

填 `HH:mm`、支持跨夜（`22:00`–`07:00`），两个都填才生效，留空 = 不启用。也能在「按群覆写」里给单个群单独设或关掉。

主人判定用的是框架算出来的权限档，不是拿会话 id 猜——所以群里任何人回一句都不会被当成本人。顺带把「醒着时段」的 24 点边界用测试锁死了：`8–24` 就是 8 点之后，不是全天。

### 三、roost 没开时，错误提示说人话

以前 roost 没运行，发帖页体检里「有论坛权限」那盏灯会红，标题却是「没见过的错误」+「把下面这段原样发给开发者」——把「你框架没开」说成了未知 bug。

现在标题是「**连不上 roost 框架**」，下面三步：确认 roost 还在跑 → 确认外接协议开着、端口对得上 → 回来点「重新体检」。文案里还特意写了一句「这不是权限问题，不用去开放平台」，因为出红叉的正好是权限那盏灯，最容易让人跑去瞎改。

同一句话也不再在一屏里出现两次（之前把原文既塞进清单、又在下面红字里重复了一遍）。

### 四、顺手修的

- 面板红字只显示**数字**业务码，`NETWORK` 这类内部标识不再拼在消息前面。
- 醒着时段的时间兼容字符串写法（手改 `config.json` 写成 `"8"` 也认）。

### 验证

新增 `test/personalize.test.js`（14 条）与 `test/guest-quiet.test.js`（13 条）；关键行为都做了变异验证（把过滤/豁免改回去，对应用例转红）。**3230 条测试全绿**。

## v1.3.14：记忆会分辨「这句话是谁说的」，页头多了总开关

> `latest` 从 **1.3.13** 升到 **1.3.14**。配置不用改，老库文件逐字节不变。

一句话：**别人转述的话不再被当成你亲口说的讲回给你；页头多了「全停」和试运行两个开关；断线不再被记成「她说了没人理」。**

### 一、「张三说他下周三出差」和「我下周三出差」不再一样

群里转述和主人亲口说的，以前在库里长得一模一样，都进 system 常驻，转述被当成铁律讲回给主人。这一版给每条记忆加了一个 `status`：

- `fact`：本人说的、面板手记、`<<remember>>`，**默认值不落盘**，老库字节不变
- `hearsay`：听说的，注入时带「（听说的）」
- `guess`：猜的，不注入但留在库里，面板可见可删

跨级顶替有护栏：**听说的关不掉本人说的，猜的谁都关不掉**，同级照旧取代。注入前还会把正文压平成一行——正文里一个换行就能伪造出一条假条目或一个段落标题。

### 二、页头两个开关：全停 / 试运行

- **全停**：入站第一条就拒（私聊也一样，不留暗门），主动出口早退，六个定时器（主动搭话 / 互动召回 / 扩展主动 / 群主动 / 短记 / 巩固）与两个启动补跑一起停，七个手动入口返回 409 且不跑模型。只读 GET 照常——那是「关了为什么还没动」的解释界面。
- **试运行**：拦在通道层 `send`，不只是主动消息，被动回复、`qq_send`、扩展 `/v1/message` 三条路同样不发。记忆与日记照写（以为说过），语音 / 文件不扣额度，`<<say>>` 不合成，不占官方召回窗口与今日主动条数。

两个开关默认都是关的，老配置行为逐字节一致。

### 三、断线不记账

QQ 侧网络失败后 2 分钟冷却，定时器入口一并让开；失败也不污染状态——主动搭话失败退避 30 分钟并回滚 `settled` / `lastWakeKind`，否则断线一夜会被算成「说了没人理」，恢复后她明显不爱开口。扩展素材网络失败走新结局 `offline`，不占重试档位。

### 四、问起一个人，能顺着他身边的人多找一层（默认关）

实体 → 边 → 实体 → 边 → 日记，零 schema 改动；直接关联权重 0.5、邻接联想 0.3，两轮各自排名不混在一起抢名次。实测当前图谱质量下召回偏吵（巩固建边时绑的常是「在吗」「hello」那条消息），所以**默认关**，等边的关系词收敛后再评估。开关挂在「记不记得」组，上限 3 条。

### 五、顺手修掉的

- 人格隔离开启后，`adjacentJournalIds` / `journal.recentChat` / `graph.removeEntity` 拿不到物理键：二跳恒为空、提炼读到 0 条、删实体删不到。三处漏登记的映射补齐，并补了反向守护测试。
- 保留策略「清理 → 后悔 → 还原」会丢 `status` / `tier` / `pin`：`hearsay` 还原成 `fact`、`tier` 掉回 long、`pin` 清零。四处白名单式重建一起补齐。
- 一条老事实被一字不差的转述重提时会被静默降级成 `hearsay` 并落盘，与「重提一次不降级」正好相反。
- 试运行的副作用补齐：不扣 voice / file 额度，不占官方召回窗口与今日主动条数，不消费扩展素材。

### 验证

新增 `test/graph-adjacent.test.js` 等 60+ 条断言；三处关键修复都做了变异验证（把修复改回去，对应断言各自转红）。3200 条测试全绿。

## v1.3.13：语音试听不再「鉴权失败」，字符串配置也能多行

> `latest` 从 **1.3.12** 升到 **1.3.13**。配置不用改。

一句话：**试听拿打码后的 `******` 去撞上游，这一版改成先用磁盘里的真 Key；顺手给「一行一条」的字符串配置补了多行输入。**

### 一、Key 明明填了，试听却报「语音服务鉴权失败」

面板读配置走 `publicConfig()`，所有密钥都被打成 `******`——这是为了不让明文下发到浏览器。试听会把一份「整份草稿」POST 给 `/tts/preview`，而**这条路径是唯一没做掩码还原的**：后端直接把草稿交给合成，上游收到 `Authorization: Bearer ******`，回 401。

后果很容易误导人：磁盘上的 Key 完好（`saveConfig` 一直有还原），用户却只会得出「保存把 Key 弄丢了」的结论，然后反复重填。

现在 `/tts/preview` 先把草稿过一遍 `restoreMaskedSecrets` 再合成：

- 只有 `******` 会被换成已保存的值；手填的新 Key、故意清空的空串，都按原样用
- OpenAI 兼容（`tts.apiKey`）、GPT-SoVITS（`tts.gptSovits.apiKey`）、MiMo（`tts.mimo.apiKey`）三条路径一起修——它们共用同一份密钥清单

### 二、字符串配置支持多行（`multiline` 软标志）

有些字符串天然是「一行一条」的清单，单行 `<input>` 里回车没有意义，作者只能把 hint 写成「一行一个」，而控件根本输不进第二行。

新增 `multiline: true`，只对 `type: 'string'` 生效，面板改渲染 textarea。**没有做成新的 `type: 'textarea'`**：那会让没升级的宿主把整份清单判成非法（`type 必须是 … 之一`），扩展直接从已装列表消失——一次静默的卸载，比不能换行严重得多。软标志相反：老宿主不认识这个键就静默丢弃，照旧渲染单行。

值仍然是字符串，没有换成 `array`：换类型会让已经存着的字符串变成非法值，用户下一次保存就把内容清空了。

测试 3133 → **3135**。

## v1.3.12：更新按钮真的能升了，备份也能导回来了

> `latest` 从 **1.3.11** 升到 **1.3.12**。配置不用改。两件正事：一件是 1.3.10 那版**只修了一半**的更新按钮，一件是备份导入。

一句话：**那颗「点一次失败一次」的按钮这回真通了，备份也从「只能导出」变成「导得出去、也导得回来」。**

### 一、更新按钮：真正的坑在「查不到版本」那条路上

上一版说「按钮终于能用了」，只对了一半。它换成了 `updateBundle`，但**只在已经知道确切版本号时**才走那条路；而面板出现更新按钮的前提，恰恰是刚查过 registry。查不到的时候（超时、代理、镜像抽风），代码会把 `dsh-roost@latest` 交给 `installBundle` 兜底——那是「装一个新包」的接口，DSH 拿到 spec 先看包名，已存在就 `refused('already-installed')`，**下载都不会发生**。你看到的 `application:"failed"` / `changed:false` / `errorCode:"already-installed"` 就是这条路径；「普通更新」和「立即安装（不等 24 小时）」走的是同一段，所以一起失败。

现在：

- 版本号先落实：`check()` 拿不到，就问 DSH 自己的 `listVersions()`（它和 `updateBundle` 共用同一套源计划，往往还拉得到）
- 仍然拿不到就**直说查不到版本 + 给一行命令**，不再去撞那堵墙
- 目标版本不比已装的新时直接报「已是最新」，不白发一次请求——否则 DSH 会回 `invalid-spec`，面板翻成「版本号不合法，可能是 registry 返回了脏数据」，等于拿自己的脏输入骂 registry
- `installBundle` 这条退路**整条删掉**，有测试盯着源码，不许再回来

### 二、备份页能导入、也能恢复了

以前面板只有「导出」，导入写在手册的命令行里，理由是「整包恢复只暂存、重启才生效，放按钮会让人以为点完就好了」。代价是换电脑迁移时最需要人的那一步反而要开终端：导出点一下，导入打命令。

现在补两条入口，语义钉死「只暂存 / 重启后生效 / 现有数据不动」：

- **01 节「导入备份（zip）」**：从本机选一个 zip 上传（上限 1GB，更大的仍旧用命令行）
- **03 节每份整包右侧「用它恢复」**：文件已经在 `backups/` 里，零上传
- **02 节**照旧显示「等着下次启动生效的恢复」，导入后随时能取消

校验一律复用原来的 `stageRestore()`：manifest、格式版本、`data/` 前缀、路径穿越、解包总量 512MB，失败自动清掉不留半份。恢复别的版本打出来的包会给一句提醒（不拦——`schema` 才是硬门槛，版本不同只说明新字段会用默认值）。

### 三、导出前会挡一下

目录里没有 `config.json` 时**直接报错**，不再产出备份。以前能导出一个**永远装不回去**的包（恢复侧一直把 `config.json` 当硬校验），等换电脑那天才发现。这条对用户是行为变化：从没启动过的目录、或拷了一半的目录，现在导出会明确告诉你先启动一次。

### 四、「按人指定的人格」再收紧一格

1.3.11 修的是「群里换人说话，人格仍停在第一个说话的人」，那一版只做了**值**的刷新。这一版连**形状**也对齐：上一轮有、这一轮没有的字段会被删掉。不这么做的话，主人私聊里「主动搭话」那一轮没有 `senderId`，会继承上一位说话人（就是主人）的，于是她自己主动开口时套上了主人专属的口吻。

测试 3117 → **3133**。

## v1.3.11：按人指定的人格，终于只认那一个人

> `latest` 从 **1.3.10** 升到 **1.3.11**。配置不用改。这版收下了仓库的第一个外部 PR（[@haibiandefengshu](https://github.com/haibiandefengshu)），修的是群聊里一个存在很久、但很难自己发现的静默故障。

一句话：**群里换个人说话，「按人绑定的人格」不会再套用第一个说话那个人的设定了。**

### 它坏在哪

`mount(agent, chat)` 对一个 agent 只跑一次（工具注册、usage section、权限上下文这些副作用重复跑会翻倍），闭包里捕获的是**第一轮**那个 `chat`。而群里换人说话时 `chatOf()` 造的是新对象（`senderId` 不同），会话键却一致——`sessionKey` 是 `guild:<guildId>`，落到同一个 DSH 会话、同一个 agent。`mount()` 第二句就 `return` 了，闭包仍指向旧对象：

- `personas.resolve(chat.chatId, personaCfgFor(chat))` —— `bySender` 那层永远查的是第一个人
- `memory.getPersonaOverride` / `aliasesOf` / `maxPartsOf` —— 同理
- `shouldRegisterQqTools({ kind: chat.kind })` —— kind 停在首轮消息的类型上

表现只有一句：**「我给他配了专属人格，怎么没生效」**。当轮的 `personas.resolve` 拿的是新 chat，所以面板显示是对的，只有真正进提示词的那份人格是错的——这种「界面对、行为错」的 bug 最难自己撞见。

### 怎么修的

给每个 agent 记一份首挂时捕获的 `chat` 对象，之后每轮把新 chat **原地**灌进去，闭包一行都不用改，读到的就是当轮的值。这是 PR 的思路，我们合并时又检修了一轮：

- **登记挪回 `mount()` 末尾**。PR 原本把它提到了开头，等于把「挂载全部成功才登记」变成「一进来就登记」：首挂半路抛错（`registerProfileTools`、`registerRoostTools`、`cfg.roostHost` 那几段没有整体 try）的 agent 会永久停在半挂状态，工具、人格、权限上下文都缺一块，而且**日志里看不出来**。原语义是「没挂全 → 下轮重试」，这个不能丢。
- **只留一份状态**。原来的 `mounted` WeakSet 和新的 `mountedChat` 登记时机完全相同，两份状态一旦分叉就是「以为挂过了、其实没挂」，合并成一张表。
- **抽成纯函数并补测试**。刷新逻辑挪到 `src/live-chat.js` 的 `refreshLiveChat()`：只覆盖新 chat 有的键（不把 `uin` / `aliases` 抹成 `undefined`）、目标被 `Object.freeze` 时返回 `false` 而不是抛。配套 `test/live-chat.test.js` 6 条——`mount()` 埋在 `apply()` 闭包里，假 ctx 到不了那一层，抽出来才钉得住。
- 冻结退化不再静默：打一行 `chat-frozen` 警告，线上真退化时日志里能看见。

### 顺带

`build-ext-docs` 生成的 `docs/API.md` 版本行跟着走到 1.3.11；测试总数 3111 → 3117。

## v1.3.10：面板的「更新」按钮终于能用了

> `latest` 从 **1.3.9** 升到 **1.3.10**。配置不用改。这版只修一件事，但是件大事：**那颗按钮以前点一百次也升不上去**。

一句话：**「更新到 vX」不再报「这一版已经装过了」，它现在走的是 DSH 真正的升级接口。**

### 为什么以前点不动

DSH 的 `installBundle` 是「**装一个新包**」：拿到 spec 先看**包名**，`known.has(name)` 为真就直接拒绝，回 `already-installed`（`<name> is already installed`）——**按名字拒，跟版本号无关**。

而面板出现更新横幅的前提，恰恰是「已经装着旧版」。两个条件一叠加，这颗按钮就是**点一次失败一次**；同一时刻在终端跑 `dsh plugin add dsh-roost@x.y.z` 两秒就升上去了。用户看到的那句「要换别的版本得先卸载」更是误导——升级本来就是原地替换。

### 现在怎么升

换成 DSH 自己的升级入口 `updateBundle(name, version, { registry, requestId })`（DSH 插件页走的就是它）：

- 目标版本先在 registry 上核对，**版本不存在 / 不是组合包 / engines 不满足时停在 `step:'check'`，profile 一个字都不动**
- 镜像滞后（你这版只在官方源上）时，安装源跟着版本走，不会去镜像上撞 `not-found`
- 冷却期（发布不满 24 小时）点横幅**自动带上豁免**，不用再手动改 `pnpm-workspace.yaml`
- 失败时面板会告诉你停在 `check` 还是 `install`、从哪版到哪版

### 两处行为变化

- **老 DSH（没有 `updateBundle`）不再显示更新按钮**，直接给一行可跑的命令。以前那颗按钮在那些版本上注定失败，留着只会让人以为更新坏了。
- 失败文案不再说「先卸载」。装不上时给的是能直接粘到 PowerShell 里的那一行，版本号和源都写死。

## v1.3.9：更新检查改双源、短记窗口不再被别的轮次串进来

> `latest` 从 **1.3.8** 升到 **1.3.9**。配置不用改。这版两处修的都是**「明明有问题，界面上看不出来」**的静默故障。

一句话：**镜像再滞后，面板也不会一口咬定「已是最新」；她的短记窗口里也不会冒出别人的提示词。**

### 更新检查：问两个源，取较新者

只问用户配的那个源（国内常是 npmmirror）时，镜像同步新版本有分钟级、偶尔更久的延迟。这段窗口里 `hasUpdate` 恒为 false，面板一直说「已经是最新」——用户点一百次都没用，而 npm 上明明有新版。

现在同时问**你配的源**和**官方源**，按版本号取较新者：

- **装包仍优先走你的源**；镜像上没这一版时才自动改走官方（`installBundle` 的 `registry` 选项，配置里的 fallback 仍排在后面兜底）
- 官方源只给 3 秒，且**不退回简版元数据**：它慢不能拖慢主源，失败也不算错误、不刷日志
- **beta 通道单独判**：镜像可能已经同步了 `latest` 却没同步 `beta`，拿稳定版的结论去装 beta 一样会 404
- 面板多一行「查询源」；镜像滞后时直接说「你配的源还停在 vX，这版只在官方源上，点更新会从官方装」

### 装完核对版本，不再静默降级

以前 pnpm 被 24 小时冷却挡住时会悄悄保留旧版、还报成功，我们只能事后读磁盘才发现。现在给 `installBundle` 带上 `expected: { name, version }`：装到的不是这一版，DSH 会**回滚**并报 `unexpected-package`，本地不留脏状态，文案直接指向「立即安装（不等 24 小时）」。

手动更新那一行也一并修正：这版不在你的源上时，命令会自带确切版本号和 `--registry`。

### 系统窗口共用一个坑（会话键）

几处手写的 chat 字面量（`systemTurn` 系统窗口、主动搭话、巩固、自测）没带 `sessionKey`，而 `sessions.get(undefined)` 每次命中的都是同一个坑——落盘成了**键名就是字符串 `"undefined"`** 的映射。结果是「刷B站」「她的短记」「主动搭话」全挤进同一个 DSH 会话：短记窗口里冒出主动搭话的整段提示词，就是这条路。

- `chatSessionKey()` 统一兜底（`sessionKey`，没有就用 `chatId`），`sessions.set()` 拒收空键并留日志
- 五处字面量补上键；`agentFor()` 再兜一层，以后谁少写都不会串
- 启动时清掉那条脏映射，各功能各建各的窗口

> 升级后侧栏里那个旧的「QQ · 她的短记」不会自动消失（DSH 的会话还在，只是不再被关联），想干净可以手动删掉它。

## v1.3.8：出站清洗、认出「@ 的是谁」、配置不再被一次读失败清空

> `latest` 从 **1.3.7** 升到 **1.3.8**。配置不用改。这版有一半是**对照 aurabot beta 的修复**补的。

一句话：**她说过的话出门前多过一道筛**，你也不会因为重启一次就把配置弄丢。

### 出站清洗（新增 `src/outbound-clean.js`）

模型看得到一大堆宿主注入的东西，写正文时偶尔会顺着往下续写。现在发出去之前会剥掉：

- **思考残片**：`【思考】…【/思考】`、`（思考：…）`、「最终回答：」前面那一段推理
- **注入块**：`【系统提醒…】`、`# 场景` / `# 输出协议` —— 从标记处截到结尾
- **消息头回显**：`[小明 (AbCdEf0123…)]` 这种带 openid 的行

原则是**宁可漏删不可误删**：只删有明确标记的，「分析：这个方案有两个问题」这种正常话不动。

### 认出「@ 的是谁」

框架一直在事件里带 `mentions`，但这边从没接——模型只能看到发送人和正文，分不清「@小明 你帮我看看」是在叫小明还是叫它，于是抢答别人的请求。现在消息进模型时会带上 `（这条 @ 了：小明）`。

### 配置不再被一次读失败清空

`loadConfig()` 以前是「读失败 → 当空对象 → merge 成全默认」。Windows 上杀毒 / 备份 / 同步盘会短暂占用文件抛 `EBUSY`/`EPERM`，断电还会留 0 字节文件——这些几十毫秒就自愈，但后果是配置被回落成默认值再写盘固化：**用户只是重启了一次，配置却永久变默认**。

现在重试 3 次（间隔 30ms）；三次都读不出来时**先把坏文件挪成 `config.json.bad-<时间戳>` 再回落**，留着那份"坏了但还能手工救"的内容。

### 面板

- **更新说明不再露出 markdown**：`/update/notes` 统一剥成纯文本（以前会看到 `**只改测试**` 和裸的代码围栏）
- **新增「更新历史」**：更新页多一张卡，能往回翻所有版本，不用再去 GitHub Releases
- 自驱引擎卡片上的 `**默认全关**` 星号去掉

## v1.3.7：修一条「只在 11 月 17 日通过」的测试（1.3.6 的补发）

> `latest` 从 **1.3.6** 升到 **1.3.7**。**只改测试**，运行时代码与 1.3.6 完全一致，
> 已经在用 1.3.6 的不必升级。

一句话：**只改测试，没动一行运行时逻辑**——用着 1.3.6 的可以不管这版。

1.3.6 的 CI 在 Node 22 / 24 上都红了，红在 `pickTitle` 那条测试：

```js
const fallback = pickTitle('', at(11, 17))   // at(h, m) 的参数是「时、分」
assert.match(fallback, /^11月17日/)          // 却断言是「11 月 17 日」
```

`at(11, 17)` 造出来的是**今天 11:17**，不是 11 月 17 日。于是这条测试
**只在 11 月 17 日通过**——我本地正好是 11-17（绿），CI 跑在 UTC 11-16（红）。

改成固定日期 `new Date(2026, 10, 17, 11, 17)`，并在 `TZ=UTC` 下跑过一遍确认。

顺带说明：这类「时间炸弹」测试比功能 bug 更贵——它让 CI 的可信度归零，
而红的那天往往正好是发版日。

## v1.3.6：她能在频道版块里发帖了——这是替代 QQ 空间的那条路

> `latest` 从 **1.3.5** 升到 **1.3.6**。**依赖框架 1.1.3**（多了 `qr.svg` 方法、rpc 错误
> 里带官方业务码）。框架没升也能用，只是二维码画不出来、错误码只能按文字猜。

一句话：**QQ 空间没有官方接口**（对比过 Aurabot，要做只能 hook 掉整个传输层），
所以退一步用频道论坛版块——她有了一块一直留着的、属于她自己的地方。

### 新功能：频道发帖

- 每天几篇，时间窗内随机、两两隔开；发出去**要过平台审核**，所以面板分
  「已提交 / 已上线 / 没看到」三态——**「已提交」不等于「能看见」**。
- 发到什么位置只能是**论坛类型的子频道**，且**只能你在面板里定**，模型改不了目标。
- 写什么：当天聊天的片段只是背景，**不要求她总结群里聊了什么**——这是她自己的表达，
  替代的是 QQ 空间说说，不是频道运营日报。素材措辞与 aurabot 的空间日记对齐。
- `askFirst` 开着时她写好只落到面板待发，你点「发」才真发。

### 频道相关

- **「把机器人加进频道」**：频道总览 01 卡给出机器人的资料卡链接
  （`https://qun.qq.com/qunpro/robot/share?robot_appid=<appid>`）。浏览器打开它，
  **腾讯自己会显示二维码**——本地画码少一层生成，也少一种「码不对」的故障。
  appid 依次从外接协议、框架面板 `/api/bots`（取当前那个机器人）、手填配置里读。
- **主人别名**：频道侧的人 id（`author.id`）和群/私聊的 openid 不是同一套，
  框架的主人名单只认一种，所以主人在频道里会被算成普通成员。现在可以点「这是我」
  把频道侧 id 登记进 `ownerAliases`，之后按主人算。
- **频道下拉改用 `getMyGuilds`**：以前从「收到过消息的会话」里推，机器人刚进频道、
  没人说话时是空的——发帖页和频道策略页都改掉了，选频道不再要求先有人说过话。
- 发帖页的体检区变成操作台：没选频道/版块时**就地给下拉**，底部一排
  「先看草稿 / 现在发一篇 / 重新体检 / 把机器人加进频道」。

### 修掉的问题

- **模型输出格式**：原来只认 JSON，模型在前后加一句「好的，我写一篇」就整段作废。
  现在主格式换成 `标题 / --- / 正文`，JSON 仍兼容，纯文本兜底；解析失败**自动再要一次**，
  两次都不行才报错——且报错文案换成人话，服务端原文留在日志里。
- **错误码**：框架 1.1.3 起在 rpc 错误里带 `qqCode`，这边接住并按码给中文指引
  （11253 没权限 / 503004 发太频 / 304018 没连上网关）。
- 建论坛版块被拒时不再用弹窗盖住原文，改成页面上直接显示服务端原话。

## v1.3.5：让模型认人、翻历史，头像也从「一串链接」变成真图

> `latest` 从 **1.3.4** 升到 **1.3.5**。不用重走接入向导，配置会自动补默认值。
> 这版新增两个只读工具，**都依赖框架 1.1.2**（宿主协议多了 `ledger.search` /
> `ledger.around` / `people.list`），框架没升的话工具会自动不注册，不影响原有功能。

一句话：**模型终于知道「说话的人是谁」和「以前说过什么」**，代价是多两个只读工具。

### `qq_who`：认人

给 openid 查一个人的昵称、群名片、QQ 号、头像。不传就查当前说话的人。

- 头像是**本地文件路径**，不是 URL——模型读不了链接，qlogo 的 key 还会过期；
  落成本地文件后可以直接 `<<image: 路径>>` 发出去。
- 头像有本地缓存（`data/avatars/`），24 小时内不重复下载；主动查询时强制刷新。
- 官方 `getUserInfo` **要求好友关系**（实测：同群成员里没私聊过的回 `40184001`），
  所以主来源是框架的 `people.list`（这个人说过话时事件里带的昵称 / 群名片 / 头像）。
- **只在小窗注册**：群里挂着大概率查空，还会把「群里问这是谁」变成公开检索。

顺便：场景块现在给**完整 openid**（以前只有前 8 位，拿去 @ 人/调工具都是半截）、
说话人档位和头像绝对路径。

### `qq_search`：翻历史

按关键词、发言人、时间、会话搜框架账本（重启后仍在），还能用 `around` 看某条
消息的前后文。

**权限（重要）**：**所有人**都能跨会话搜，但**普通群成员只能搜到自己的消息**；
主人和管理员才能按别人查。看上下文时，普通成员只能围绕**自己发的**那条——
前后文里必然夹着别人的话，不能靠「我只搜自己那条」混过去。

### 群信息工具补上新字段

`qq_group_info` / `get_group_info` 现在给人数、简介、分类、标签。
**人数此前恒为 0**：代码读的是 `member_count`，官方字段是 `group_member_num`。

### 能力默认值

`qq_who` / `qq_group_info` / `sticker_pick` / `read_image` / `qq_search` 放开到
所有档位（群里本来就公开的内容）；`read` / `write` / `edit` 仍只给主人。
注意「允许调用」不等于「能看别人的消息」——`qq_search` 的边界在工具内部。

测试 2999 项全过。

---

## v1.3.4：单人专属人设 + 市场换源，另修掉一批「静默失效」

> `latest` 从 **1.3.3** 升到 **1.3.4**。不用重走接入向导；新增的配置项
> （`extensions.marketSource` / `indexUrl` / `backupKeepDays`、`persona.bySender`）
> 会自动补默认值，老配置一个字节不动。

一句话：**两个面板一眼能看见的新东西**（按人指定人设、换市场数据源）+ 一堆
「你以为设置生效了、其实没有」的修复。

### 单人专属人设：一个人一套，走到哪都是他那一套

以前的「按会话指定人格」指的是**这个群 / 这个私聊**，群里每个人用的还是同一套。
现在多一层**按人**：给某个发送者指定人格，他在群里、私聊里都用这一套。

- 优先级四层：当轮 `<<persona:>>` > **按人** > 按会话 > 全局
- 面板「人设 → 按人指定」：填发送者 openid + 选人格，随时移除；删人格时
  `bySender` 里的失效引用会一起清掉
- 扩展侧：`POST /v1/session.configure` 带 `senderId`（`model` 只能按会话配，
  两个一起给会 400）；`GET /v1/personas?senderId=` 看这个人实际用哪套，
  响应里也回 `bySender`——只回 `byChat` 的话，扩展算出来的 `effective` 与真实生效的
  对不上，会以为自己没设上

> 装过插件「rp人设」（persona-scope）的话，别对同一个人再开内置的：它改的是
> **用户消息正文**，这里改的是**系统提示**，两段会一起进上下文，容易打架。

### 市场数据源可以换（GitHub / Gitee / 自建）

国内直连 `raw.githubusercontent.com` 与 `codeload.github.com` 经常被重置，面板上就
一句「连接被重置」，看不出下一步。扩展页现在有「数据源」：官方 GitHub、Gitee 镜像
（同一份仓库）、自建 / 内网地址。换完立刻生效，不用重启。

- 实测两边 `index.json` **字节完全一致**；三个扩展从两边归档解出的目录哈希也逐一
  相同——换源不会触发「哈希不一致」，装的还是原来那个包
- 换源时若有扩展正在装 / 卸，会拒绝并让你等这一轮跑完：安装流程要分好几次读当前源，
  中途换掉就成了「索引来自 A 源、包从 B 源下」

### 手写扩展：能替换、能卸载了，而且删之前先备份

以前判据只看有没有 `.source.json`，而**整目录拷进来的官方扩展同样没有那个文件**，
用户于是卡在「既换不成官方版、也卸载不掉」，面板只写一句「用户手写 · 不覆盖」。

现在这两个动作都能做，前提是二次确认 + **先整目录备份到 `data/backups/`**
（连 `gallery.json` 这类运行时数据一起带走），备份失败就中止，不留没有退路的覆盖。

备份默认**保留 7 天**（`extensions.backupKeepDays`，填 0 或负数 = 永久保留）。只清
`ext-<id>-<时间戳>` 这种自己写的目录，你往 `backups/` 里放的东西不碰。

### 鉴权失败能说清是谁了，红灯也不会永远亮着

面板那句「检查令牌是否被吊销或凭据缺失」指错了方向：令牌往往是好的，真实原因是
「你在面板上把扩展停用了，DSH 里的进程还在跑」。现在分三种如实说：

- 「X 已被停用，但它的进程可能还在跑，重新启用后要重启 DSH 才会生效；不打算用了
  就卸载它，这行字会跟着消失」
- 「令牌对不上」（备份还原后 secrets 丢了 / 手动改过 / 换了数据目录）
- 「扩展在调 /v1 但没带令牌」

红灯的判据也改成**那个扩展还在不在**：卸载之后历史审计不会继续点灯（以前怎么点都
消不掉）；但**重新启用后、还没真正调通之前仍然是亮的**——那会儿 401 还在发生，
提前熄灯就回到「灯灭了、扩展照样 401」那个旧毛病。

### 其它修复（都是「看着正常、其实没生效」的那一类）

- **主人判定看发送者**（重要）：群里 `chatId` 是群 openid。一旦把「主动搭话」填成
  群，群里**任何人**说一句话都会被判成主人；反过来主人在群里说话永远认不出来。
  顺带修好「主人发 1 批准改资料」——那条以前拿对象比字符串，恒为 false，从来没
  生效过，那句「1」还会被当普通聊天喂给模型
- `<<say>>` 语音额度按人扣的时候，现在会把档位一起传下去（主人那一档更松）
- 市场的 `indexUrl` 从「创建时快照」改成现读：换完源再读它，不该还是旧地址
- `personaCfgFor` 不再往 `byChat['']` 写空键——空键谁都命中不了，这次选择等于白算
- 安装时残留的 `.<id>.old` 恢复回来会重做 foreign 检查，但那条路没认 `takeOver`，
  一次历史 IO 故障就能让「用官方版替换」永久卡在「拒绝覆盖」
- 审计 note 上限 80 → 120：`disabled ext:<id>` 差点被截断，截了就对不上停用名单

## v1.3.3：她能改自己的资料了 + 扩展接口补齐到 40 条

> `latest` 从 **1.3.2** 升到 **1.3.3**。从 1.3.2 升不用重走接入向导；新增的
> `selfExpression` 配置段会自动补默认值，老配置一个字节不动。

一句话：**面板有的，扩展现在也有了**（扩展可调端点 21 → 40 条，不再有恒回 501
的占位）；同时她把「自己长什么样、菜单上写什么」拿到了手上——但每一步都要主人点头，
且每一步都能退回去。

### 她自己能改资料 / 菜单（新增）

四个工具，逐个开关，默认只挂主人档：

- `qq_menu`：改私聊菜单里她自己那一格。`PUT /v2/menu` 是**覆盖式**的，所以写前必读、
  按白名单重建后原样带回；认不出自己那一格就**拒**，绝不追加漂移（否则几次之后
  菜单满 10 项，表达通道被自己堵死）。
- `qq_sign` / `qq_name` / `qq_avatar`：简介 / 昵称 / 头像。头像收 `url` / `dataUrl` /
  `path` 三种，按 2 MB 与格式白名单先拦一道。
- **改之前可以要主人确认**（逐项开关）：私聊发一张确认卡片，主人点「确认改」才执行。
  同一时刻只挂一条请求，新请求顶掉旧的，旧卡片点了会回「已失效」而不是改错东西。
- **可回滚**：`profile-history.json` 记 before / after，面板「变更记录」每行一个
  「退回」，按条目精确重放（昵称平台先写再同步本地；头像按旧 URL 重传；菜单只覆盖
  那一格）。回滚**不判开关**——功能关掉之后恰恰更需要它。

面板新增「人设 → 资料」页：资料现状（含跳转开放平台后台）/ 修改权限 / 状态感知 /
主动轮次 / 变更记录。

**限额口径**：默认**不限额**，频次由用户在面板上按需配（`cooldownMin`，0 = 不限）。
没有替用户拍一个「每天几次」——之前那版是按平台「每月 5 次」设计的，而那条限制
出自 2023 年的过期文档，现行文档与真机都没有。

### 扩展 `/v1` 接口：21 → 40 条，全部可用

起因是一句用户反馈「没有修改人格接口」。一查是一类问题：**面板有、扩展没有**，
而且 `session.configure` 这类端点早就声明在路由表里、却不在「已接线」名单里，
调用**恒回 501**。

- **人格六条**：列 / 读 / 改 / 建 / 删 / 切。`save` 只改已存在的（不存在 404 并指向
  `create`），`create` 只建不存在的（已存在 409）——合成一条时「拼错一个字母」会静默
  多出一份空人格，而调用方收到 `ok: true`。
- **配置两条**：`GET /v1/config` 读（密钥一律打码）、`POST /v1/config` **只做局部合并**。
  结构性拒绝改这几项：面板密钥与端口、外接协议凭证、工具权限策略、安全开关、
  扩展总闸、升级源、人格与模型（后两项走 `session.configure`，否则不补切换提示）。
  响应带 `changed`（前后 diff）——键名拼错时 `saveConfig` 会静默裁掉，没有 diff
  根本查不出「成功但没生效」。
- **记忆**：`GET /v1/memory/facts` 带 id（老的 `/v1/memory` 只给纯字符串，改不了）、
  `POST /v1/memory/facts/edit` 改 / 归档。**没有硬删**（归档可恢复），且**只能改会话
  那一层**——全局记忆只读，因为 `memory:write` 是装上就有的默认 scope。
- **观察**：`/v1/journal`（日记）、`/v1/usage`（用量）、`/v1/self`（自我表达现状）、
  `/v1/stickers` + `/v1/stickers/file`（表情库列表与取字节，不给绝对路径）。
- **动作**：`/v1/self/propose`（只提议，主人点按钮才改）、`/v1/group/info`、
  `/v1/group/mute` / `group.kick`（要 `confirm: true`）、`/v1/tts`（只合成不发）。
- **新 scope 两个**，都按敏感（L2）处理：`config:write`、`group:write`。
  已装扩展默认拿不到，要在接入页显式勾。

**故意不给**（不是漏）：`/self/qq`（任意 QQ API 直通，会把 `/v1/roost.call` 的白名单
架空）、`/group/join`（替主人决定谁能进群；踢人能重来，放人进来代价大得多），
以及 `/setup` `/update` `/backup` `/authz` `/account` `/logs` `/extensions` 整片管理面
——扩展能碰就等于能自己给自己开门。

### 面板

- **群聊并入「群与频道」**（一级导航 8 → 7）：两页回答同一个问题「在这个渠道里怎么
  说话」，配置层本来就是共用的。老扩展页写 `ui.nav.group: 'group'` 的自动归一，
  已发布的不用改。
- 搜索：候选源改成按导航分组展开，**组名也参与匹配**（搜「群与频道」能列出组内 6 页），
  扩展页现在也搜得到。
- 「自身设置」页给常用只读接口加了按钮入口，写操作一律走折叠的高级台（那里有二次
  确认，也才有地方逐字核对参数）。

### 修

- **确认卡片的按钮 `style` 只能 0 / 1**：写成 2 想区分红色，平台不认 → 整条 markdown
  被 4xx 拒 → 按钮根本发不出去，表现是「点了改资料，主人什么都没收到」。
- **markdown 降级会丢按钮**：平台 4xx 时框架降级成纯文本重发，那条路不带 keyboard。
  文案里补了「按钮显示不出来时，直接回『确认』或『不用』」，否则主人看到的是让他点
  不存在的东西。
- **市场拉不到索引时说人话**：`fetch failed` 现在翻成具体原因并带主机名。国内用户
  九成是**Node 的 `fetch` 不读系统代理**，以前只报一句 `fetch failed`，根本没法自查。
  另加网络错误重试一次、同一扩展并发安装互斥（不加锁时两条流程抢同一个暂存目录，
  表现是随机「哈希不符」或「装完起不来」）。
- 头像「允许任意路径」开关（默认开，想收紧自己关）；清空资料变更历史要服务端确认。

测试 2778 → **2931**。

## v1.3.2：QQ 频道接入 + 面板收口 + 安全补洞

> `latest` 从 **1.3.1** 升到 **1.3.2**。从 1.3.1 升级不用重走接入向导，数据目录一个字节不动。

一句话：频道这套东西从「有接口」做到「能开、能配、能排障」；1.3.1 上线后被真机打回来的三处问题（代理用户插件市场整个打不开、会话映射被后写者抹掉、网关把所有图片标成 png）一并修掉。

### QQ 频道（P0–P4 全流程）

- **入口与粒度**：新增配置段 `guild`（`enabled` 默认 false）。键名用 `guild` 不用 `channel`——`channel` 已被「通道」占用（`DEFAULTS.channel.current`），会互相覆盖。`sessionMode` 支持「一个频道一个会话」/「一个子频道一个」。
- **入站四态**：`normalizeKind / isPrivateKind / sceneOfKind / presetOfKind` 集中成契约，`chatOf()` 返回 `scene / guildId / channelId`；guild 归多人、dm 归一对一，typing 仍只认 c2c。
- **按频道聚合**：`sessionKey` 让群聊 / 单聊保持原 `chatId`（老会话不丢），频道按 `guild:<id>` 聚合、频道私信 `dm:<id>` 独立；同一频道下不同子频道共用一个会话时，靠 `speakerTag` 的 `[子频道 <id>]` 前缀让 AI 分辨来源。出站 target 仍用 `chatId`。
- **补透传**：`roost-payload` 造内部 payload 时把框架给的 `chat.guildId / channelId` 丢了，导致聚合实际没生效、`[子频道 ?]`、事件过滤双保险恒不命中——已从 `evt.chat` 透传。
- **入口过滤闸**：`onInbound` 最前面拦频道事件（早于 lastActiveAt / ASR / 扩展审批），`onNotice` 只丢频道事件；关着时不动框架 intents、不重连、不退订。
- **面板 7 页**：总览（接入体检的 intents 位清单 / 今日额度 `guild:`、`dm:` 分别计 / 审核与投递）、策略（会话粒度 / 按频道覆写 / 接话节奏 / 连发分段 / 富媒体）、四个接口页（频道 / 消息 / 内容 / 成员）、排障（方法表 / 投递终态 / 失联会话 / 错误码速查）。`/channel/qq` 三道闸：只放行 group 以「频道」开头的方法、非只读必须 `confirm:true`、manage scope 由框架 `effectiveScopes` 把关。
- **失联会话与兜底**：`/channel/orphans` 直读 `sessions.json` 的原始键（绕过 persona 包装层的 `::p:` 物理后缀），按当前 sessionMode 反选不再命中的频道会话；旧框架的 `qq.methods` 没有 `group` 字段时用 49 条 `CHANNEL_QQ_FALLBACK` 名单筛，并回 `fallback:true` 让面板说明白。

### 交互：回调型按钮有了落点

- **通知通道放行 `INTERACTION_CREATE`**：`deliverNoticeFromRoost` 以前只对 `/AUDIT/i` 打日志、其余全丢——按钮回调根本到不了扩展，写多少 `type:1` 按钮都收不到点击。新增 `roost-interaction.js` 按完整链路剥层（`button_data` 在 `notice.data.data.resolved`，少剥一层就收不到），模块级单例路由；处理器抛错被吞掉，不会顺着 SSE 事件流往上冒。
- **`<<pick: 标签|值>>`**：`type:1` 回调 + 同组 `group_id` + `click_limit:1`，靠 QQ 原生互斥实现「点一个其余变灰」，不自维护状态；`data` 用 `{t,n,v}`（`t` 供路由判别、`n` 防旧卡片、`v` 是回传值）。`pick` 单独分组，绝不会混进 `buttons`——`buildKeyboard` 硬编码 `type:2`，混进去整条通道白做。

### 安全（1.3.1 打回来的三件事）

- **fake-ip 代理误杀**：Clash / mihomo 的 fake-ip 把域名解析到 `198.18.0.0/16`，而 RFC 2544 保留段被硬拒 → 索引与分发包全中招，插件市场整个打不开。`allowPrivate` 改成只放开局域网段（10/8、172.16/12、192.168/16、100.64/10、fc00::/7），回环、169.254 元数据、198.18 等保留段照旧拦。
- **`config.security.ssrf` 是死配置**：写进磁盘后无人读，面板上「显式放行的域名：N 个」读的是没人用的字段。`host.js` 建市场时把 getter 传下去，面板改完即时生效。
- **两道绕过口**：`allowHosts` 不再豁免字面内网 IP（1.3.1 里 `allowHosts:['127.0.0.1']` 能整道绕过）；新增 `trustedHosts`，让代码里写死的供应链主机跳过 DNS 逐 IP（协议 / 端口 / 字面 IP 仍判）。
- **安全防护页**：从只读改真开关（关危险命令走二次确认、白名单可编辑）；进页面先拉配置，不再出现「输入框点不动、状态字却说已开启」。

### 数据可靠性

- **会话映射原子写**：原来 `writeFileSync` 整份覆盖，与「一键改写 / 回退」（`rewrite.js` 直写整份）撞上时后写者抹掉前者；`load` 的 catch 还把「文件损坏」当成「没有」，下一次写盘把能抢救的文件覆盖成空，用户只看到上下文突然断了、日志一个字都没有。现在写前重读合并（磁盘打底 / 内存覆盖 / 墓碑排除）、随机 tmp + rename 原子替换、损坏先备份 `.corrupted.<ts>` 再降级（只留 3 份）。
- **投递账本**：固定 `.tmp` 改成 `.<pid>.<rand4>.tmp`，两个写者不再互相覆盖。

### 上下文与媒体

- **引用正文 500 → 2000**，带尾部省略号；不做全文注入（那等于把上下文预算交给对方那张嘴）。两条渲染路径共用 `clipQuote`，输出逐字一致。
- **引用媒体摘要**：官方 quote 带 attachments 时给模型一句「引用里有图」，只描述有什么、不谎称能看到，图仍不下载。
- **图片类型文件头优先**：QQ 网关把发上来的图一律标 `image/png`，老实现先信声明、嗅探只当兜底 → GIF / JPEG 都按 `.png` 落盘，读图那步直接失败。
- **BMP 分层**：`sniffImageType` 认 5 种（含 bmp）只用于落盘扩展名，`guessMime` 仍只认模型收得下的 4 种；bmp 按 `.bmp` 落盘、给模型一句「这个格式看不了，请转 PNG/JPG 重发」。

### 依赖与网络

- **npm 镜像源**：共享依赖（ffmpeg / qrcode）与语音引擎下载都吃 `update.registry`（override > `npm_config_registry` > `.npmrc` > 官方源）；官方源时不额外传 `--registry`，命令与以前一致。
- **复用系统已有依赖**：PATH 里有 ffmpeg 时如实报出来，但默认仍装共享目录（扩展只认 `ROOST_DEPS_DIR`，跳过会变成「面板说装好了、扩展说没装」），显式 `preferSystem` 才跳 62MB 下载；DSH 自带的 ws 可以白捡 WS 通道。
- **qrcode 安装预检**：以前每次点都白跑一遍 npm。
- **子进程环境**：装依赖时摘掉 `QQ_*` / `ROOST_SECRET*` / `ROOST_TOKEN*` / `ROOST_PANEL*`。

### 扩展市场

- **更新先摘受管块再落位**：Windows 上扩展子进程把 `extensions/<id>` 当 cwd，原子 rename 会 EBUSY；先临时摘掉 `mcp-<id>` 条目让 DSH 自己 dispose 放开目录，按真实错误码（EBUSY / EPERM / EACCES）重试，超时回 `ext_busy` 且保留原扩展，`finally` 幂等写回，不留离线状态。
- **幂等**：索引 sha 与 `.source.json` 一致时直接回「已是最新版」，`force` 是唯一绕过口（面板「重装」二次确认后透传）。
- **换令牌 401**：更新改用 `secrets.sync` 复用旧令牌并同步 scopes，旧进程不再被打成 401；`secret / api-clients / hash` 任一不一致时退回 issue 自愈。
- **下载进度**：按 256KB 回报字节进度，新增 pause / resume 阶段与文案。

### 面板

- 第二轮对照批次 A1–A11 全落地：权限页「按功能分组 → 细调页」导航、群聊 07 与权限 05 双向互跳、正文区按 tab 的错误边界（面板级那个保留）、新增「接入」「安全防护」正式页签、扩展页页面总索引卡、会话页与接口页补卡、新增《听语音（官方转写）》卡与试听锚点、Alt+K 别名补齐。
- 新增「自身设置」页：按方法名白名单放行 `getMe` + 菜单 2 项 + 面板 6 项（不用分组字符串），走 `qq.call` 的 args 数组契约，非只读需二次确认。**AI 仍不能自主改设置。**
- `/asr/recent`：内存环形 20 条、正文截 120 字、chatId 只留后 10 位、不落盘不进记忆；纯净模式会话不记。
- 频道总开关换成项目已有的 Switch 组件（走 `--accent`，不另设配色）。

### 兼容与升级

- 老页签 key、setup 隐藏页、老深链、权限页全部开关一律保留（只增不减）；老路由一个没删，新增频道 / 自身设置 / asr 三类。
- **升级后必须重启 Roost 进程**：本版新增 `asr-recent.js` / `roost-interaction.js` / `npm-registry.js` 三个子模块，只重载入口不重启 = 新入口 + 旧子模块，静默不生效。
- 全量测试 **2682 项**通过，`ext-docs:check` 一致。

## v1.3.1：扩展体系收口 + 安全加固（稳定版）

> `1.3.0` 的测试版内容一并转正：`latest` 从 **1.2.0** 升到 **1.3.1**。
> 从 1.2.0 升级不用重走接入向导，数据目录一个字节不动。

一句话：扩展从「能装」变成「能安全地接管」，顺手把对抗测试打穿的洞全补上。

### 扩展体系

- **权限分级 L0–L3**：由清单里的 `scopes / overrides / form` **实时推导**，索引里不存等级，作者虚标不了。市场卡片显示等级徽章与逐条人话风险；安装弹窗展示 `installNotice()` 全文，英文 scope 降为附录；L3（核心接管）必须手打扩展 id 才发请求。
- **四种形态**：`builtin / inprocess / mcp / core` 统一注册表；进程内扩展（`ui.runtime=inprocess`）按钮直调扩展函数，动作通道长轮询、支持参数与运行状态 meta。
- **扩展自带页面**：扩展可以写自己的 HTML/CSS/JS，面板用同源 iframe 装载，按扩展目录 MIME 发文件（路径与符号链接双重越界校验）。
- **直连协议 `roost-host/1`**：扩展可直发文本 / 文件 / 官方图文卡片，不再绕模型；框架侧反向联动（`ext.list` / `ext.call` / `ext.register`），框架插件能调 DSH 扩展能力。
- **`systemTurn` 系统会话**：值班类任务（刷 B 站）用常驻窗口跑一轮，不再每次新建独立会话；修掉「独立会话没有 provider/model」导致的宿主崩溃。
- **共享依赖目录**：ffmpeg / qrcode 装在宿主侧，所有扩展复用（`ROOST_DEPS_DIR` 注入受管块）。

### 出站与卡片

- `<<card: 标题|描述|链接|封面>>` 官方图文卡片；扩展走 `/v1/roost.call` 发**结构化卡片**，链接在 `card.url`，不再把没链接的一句话丢给主动搭话模型。
- 主动消息正文超 1500 字截断，避免整条超出平台上限被拒。
- **图片下载 3 次重试**：网络抖动不再变成「发来一张图，但没取到——可以让对方重发」。只重试网络异常与 408/425/429/5xx，404/403、超大图、非图片格式直接跳过。

### 安全加固（对抗测试清单 §1–§5 全部修复）

- **SSRF**：IPv4-mapped IPv6 的点分与十六进制组都会还原成 IPv4 再判；`::ffff:7f00:1`、`::ffff:a9fe:a9fe`（云元数据 169.254.169.254）、`::ffff:a00:1`（10.0.0.1）三种绕过全部堵死；字面 IP 在异步校验里再判一次。
- **危险命令闸门**：`rm` / `download-exec` 覆盖 `--recursive --force /`、`/tmp/../`、`"/"`、分号 / `&&` / `$()` / 下载到文件再执行；新增系统目录规则（`/etc`、`/var/www` 等）；确认词只认「确认」；批准与**命令指纹**绑定；没有可回确认的 QQ 窗口时直接拒绝；扩展 `/v1/message` 不能自确认。
- **扩展边界**：`/ext-pages` 与 `readUiData` 补 `realpathSync` 二次越界判定；`llm.vision` 的会话 id 改用令牌 `extId`，扩展自报的顶掉。
- **群管**：禁言 / 踢人 / 审批三条路由加服务端强确认（前端同步传 `confirm:true`）；主人与机器人自己在本地就被挡。
- **出站**：内联图与独立媒体合计不超过 3 个；值含尖括号的坏 `<<card:>>` 摘掉并记 `cardInvalid`。
- **记忆**：`<<mood:>>` 只有主人能改（全局态）；被拒的 `remember` / `mood` 标记返回 `rejected` 信号，宿主日志能查到。

### 修复

点按钮报 `log is not a function`；受管块 `ROOST_API_URL` 少一对括号导致扩展连不上宿主；「未分类」子目录的图删不掉、缩略图打不开；UTC CI 上 `ext-proactive` 的 8 个时区假红。

### 配套与验证

- 配套 **qq-bot-roost 1.0.16+**：`msg.typing`、`media.convert`、直连协议放行官方图文卡片。框架旧版时单聊「正在输入」静默失效、试听的 SILK 校验显示「未校验」，都不影响聊天主流程。
- 测试 **2522 条全绿**（本机 GMT+8 与 `TZ=UTC` 各跑一遍）；`ext-docs:check`、`persona-index:check`、索引 `--check` / 验签全过。

---

## v1.3.0-beta.1：测试版通道首批功能（beta，非稳定版）

> 这是 npm **`beta` 通道**的测试版，`latest` 仍是 1.2.0；只有在更新页切到「测试版 beta」才会装到。
> 测试版不建 tag / Release，`releases/latest` 继续指向稳定版。

一句话：把 4.5 人格隔离之后这一整批功能一次性放出来试。

### 记忆与人格

- 记忆数据模型扩展（`pin` / `tier` / 复习 / 归档 / 稳定 id）、逐条编辑、非事实节点可作废 / 删除 / 忘掉、翻一翻、Reranker、容量分配。
- 星图改成弹窗（关闭即卸载，不空转），补层级筛选、关系线三档强度、加一颗、流动星尘；长分节默认折叠。
- 4.5 人格隔离：**默认关**，归属 A 共享 / B 归某人格 / C 逐会话由使用者在面板选；零迁移，关掉即回退。
- 5.5 分节编辑：任意段数，自动识别 `## / 一、/ 第X部分 · / 【】/ ** / 1. / 冒号` 等标题的段名与内容，可改名、加段、删段，改动自动存本地草稿。
- 账号迁移补齐 config 五处按 chatId 的键、`profiles` / `closing`、流水层人格维度与 `?tab=` 深链。

### 体验（批次 5）

Alt+K 全局查找、日志筛选与自动刷新、语音试听（草稿可试、不落盘、不占配额）、按聊天存思考强度、市场搜索 / 分类 / 能力标签 / 安装进度、危险命令确认 + 出站 SSRF 逐 IP 校验、测试版通道切换、单聊「正在输入」。

- **5.7 模拟测试**（新页「系统 → 模拟测试」）：假主人 / 假群友发一句，按 inbound → 要不要接 → 用哪个模型 → 能动手的工具 → 怎么发出去 → 账本记什么 六层逐步显示。**一条都不真发**：不消耗冷却和配额、不写投递账本、出站内容不编（那得跑模型，花钱且不可复现）。
- **5.9 新建扩展向导**（「已安装 → 写一个」）：填 id / 名字 / 说明 / 形态 / 工具声明，生成一份**能直接跑**的零依赖骨架（stdio 由宿主拉起、streamable-http 自己起端口）。同名目录已存在直接拒，绝不覆盖手写件。
- **5.10 说话方式提炼**（「人格 → 说话方式」）：只统计**你本人的私聊**，算出句长、短句比例、口头禅、标点习惯、常用表情，写成一句能校准语气的描述存进记忆。群聊语料一律不进来，免得把群友的口头禅学成她的口音。
- **5.12 表情库管理**（「表达 → 表情包 → 表情库」）：网格分页、分类筛选、搜索、单张改标签、规则补标签（后台跑 + 进度条 + 可停）、多选批删（二次确认，图与 `.tags` 一起删）、上传（重名加序号不覆盖）。

### 工作区

首次创建时默认叫「Roost·QQ」；用户自己改过的名字不会被覆盖，目录与文件根白名单未动。

### 配套框架与升级须知

- 需要 **qq-bot-roost 1.0.16-beta.1+** 才能用到 `msg.typing` 与 `media.convert`。框架旧版时，单聊「正在输入」静默失效、试听的 SILK 校验显示「未校验」，都不影响聊天主流程。
- 从 1.2.0 升级不用重走接入向导，数据目录一个字节不动。
- `model.effortByKind` 默认开：没单独配思考强度的会话，私聊拿 `high`、群聊拿 `low`；要逐字保持旧行为把它设成 `false`。
- 测试 **2201 条全绿**；`ext-docs:check` / `persona-index:check` / `dry-run`（111 条路由）均通过。

---

## v1.2.0：拆掉 ai-chat，直接住进框架

一句话：中间那层 `ai-chat` 整个拿掉了，dsh-roost 直接说框架的外接协议 `roost-host/1`；**老配置升级后必须重走一次「首次接入向导」**，否则她不说话。

> 版本号从 1.1.x 跳到 **1.2.0**：这一版换了接入方式、删掉中间层，老配置不重接就是哑的，按兼容性属于 minor 而不是补丁。

### 升级须知（必读）

- 这一版删掉了 ai-chat 中间层。老配置里的 `channel.current = "qq"` 已经指向一个不存在的实现：配置层会自动归一成 `roost`，但如果 `roostHost.url/token` 没配，仍然一句都收不到。
- 打开面板会**强制弹「首次接入向导」**：接入说明 → 确认 Roost 装好并启动 → 一键直连 → 直连自测。四步走完才算接好；「暂时跳过」只让你先进面板（去升级框架），概览页会一直催。
- 记忆、人格、表情包、配额这些数据都在 `~/.dsh/dsh-roost/`，一个字节没动；变的是「怎么连框架」。
- 需要框架 **1.0.15+**（外接协议这一版才有）。框架太老时向导会明确说「先升级 Roost」，不是静默失败。

### 直连（替代 ai-chat）

- 事件流两条等价通道：`GET /events`（SSE，零依赖）和 `GET /ws`（装了 `ws` 才用）。RPC 恒走 HTTP。
- 连上先发 `hello`（带已收到的最大 `seq`），断线重连自动补拉；`gap` 帧表示缓冲过期，不会假装没丢。
- 探活先问协议自己的 `/health`（6807），失败才退回面板探活——面板慢/挂了不再让客户端永远卡在 waiting。
- 面板新增「直连状态」：`state`、`seq`、`frames`、实际在用 WS 还是 SSE，一眼看出事件有没有进来。

### 面板

- 改成**两层导航**，按主题拆到 12 页（概览 / 直连 / 模型 / 人格 / 记忆 / 表情 / 配额 / 权限 / 会话 / 语音 / 外接 / 设置）。
- 概览页顶部会显示链路错误环（最近 20 条，带阶段与堆栈前两帧）——「全绿但不回话」这种事不再只能翻日志。

### 能力协商与工具

- 连上后拉一次 `system.capabilities`，框架插件投影出来的 `tool.*` 自动变成可调用的 AI 工具；新增 `roost_tools` / `roost_tool` / `roost_status` / `roost_delivery`。
- 只读白名单 + 特权分级：写配置、装插件、任意 `qq.call` 不给 AI；`manage` 开关关着时连工具都看不到。
- 能力表**只在链路通了之后拉**，开机不再对着空端口打一枪再报「连不上」。

### 模型页

- 从 DSH 的模型清单里选（`llm.listProviders / listModels`），分「全局默认 / 按聊天」两张卡。
- 补上思考强度（按模型支持档位下发，不支持就不传）、视觉能力三态（`true` / `false` / `auto`）、图片上限热读、Markdown 开关。
- 10 分钟缓存 + 手动刷新 + `model.ping`，面板打开不再卡在「读取中」。

### 出站

- 新增统一动作层：`<<image>>` / `<<image-alone>>` / `<<voice>>` / `<<say>>` / `<<button>>` / `<<silence>>` / `<<retract>>` / `<skip>` 全在发送前解析，Markdown 出口、素材上传后换引用、@ 标签、按钮键盘统一走这里。
- 修掉按钮消失：官方 `keyboard` 必须是 `{ content: { rows } }`，少包一层腾讯不报错、直接把整块键盘丢掉。

### 修（都是「面板全绿但不回话」那一类）

- **WS 不发 hello**：框架要收到 `hello` 才把客户端注册成订阅者，之前只置 `online` 一条帧都不发 → 连接在、事件一条不来、`connections` 恒 0。
- **`onInbound` 被包进 `startServer()`**：外接消息每条都 `ReferenceError`，又被 `.catch()` 吞成一行 warn。已搬到 apply 作用域，并加静态守卫。
- **`outActions.run` 不是函数**：工厂返回的是函数本身，直连回话每一句都炸在发送第一行。
- **`roost_tools` 缺 `output`**：DSH 直接拒注册，框架能力整组没挂上。
- 能力池时序：配置里的工具名一个都没命中时，不再把这一轮工具全砍掉。
- 配额按人算：语音条额度取原始事件的 `sender.openid`（以前取 `sender.id` 恒空，静默退化成按会话扣）。
- 链路错误可视化：入队 / 处理消息 / 回话 / 丢弃四个阶段统一进错误环，`/status` 暴露 `pathErrors`。
- 「测试连接」不再假绿：ping 之后补一次 `/health`，`connections=0` 直接判「事件流没订阅上」。
- 工具名漂移清掉（`roost_skill` / `memory_clear`）；`postReply` 的 `done` 参数标注为已废弃。

### 依赖

- 外接依赖改成两条出口共用（OneBot 兼容层与本插件同一份 `ws`）：框架侧目录 `data/deps/ext`，本插件先看新目录、再退回旧的 `data/deps/onebot`，安装接口 404 才回退旧路径。
- 首次发语音时框架自动补装 `silk-wasm`，本插件不用再提示「去点一键安装」。

**测试 2001 项全绿。**

## v1.1.5：卸载残留的空目录不再把扩展卡死

一句话：修一个会让扩展「更新、卸载、停用三个按钮一起失效」的坑 —— Windows 上卸载删不干净留下空目录，这具空壳被当成「用户手写的扩展」，于是更新被拒、卸载被拒、已装列表里连它都不显示。

### 修

- **空目录被误判成用户手写扩展**。卸载时 `rmSync(recursive)` 会把内容删光，但**目录本身删不掉**——扩展进程的 cwd 就在那个目录里，Windows 会锁住它。旧判据只看「目录存在 + 没有 `.source.json`」，于是这具空壳成了「用户手写扩展」：更新报「拒绝覆盖」、卸载走同一条判断也拒、`list()` 因为读不到 `plugin.json` 直接跳过它（面板上这个扩展凭空消失）。现在 `isForeign` 追加一条 —— **目录里真有 `plugin.json` 才算用户手写**；空目录或残缺目录让安装直接接管。
- **`rmrf` 加 `maxRetries`**，覆盖「扩展进程刚好在退出」的窗口。
- **卸载删不掉目录时不再静默当成功**：返回 `partial` 加一句能行动的话（重启 DSH 后会清掉），而不是让用户对着一具空壳反复点。

### 说明

- 已经卡住的话：手动删掉 `<dataDir>/extensions/<id>/`（那是空目录，删了不丢任何东西）再点安装即可；装 1.1.5 之后同一个动作会自动完成。
- 这是纯修复，接口、配置格式、行为默认值都没动。扩展可调设置仍是 1.1.4 引入的那套。
- 测试 1846 条（新增 2 条：空目录可安装可卸载、有清单的手写目录仍然只读）。

## v1.1.4：扩展可以有自己的设置了

一句话：扩展能在 `plugin.json` 里声明可调字段，面板按声明画表单、宿主代存、启动时经环境变量下发；密钥单独存且永不回显。`bili` 与 `demo-ext` 已经用上。另外从这一版起声明 `engines.dsh`，**DSH 0.1.x 会被明确拒绝安装**（不再装上之后才崩）。

### 新：扩展可调设置

扩展是 MCP server，协议里没有 UI，所以设置只能是「宿主代画、代存、代下发」。三层约定：

- **声明**：`plugin.json` 加 `config`，字段名 → 声明对象。类型支持 `string` / `number` / `boolean` / `select` / `array` / `object`（嵌套最多两层），最多 32 个字段（含子字段），键名 `[a-zA-Z][a-zA-Z0-9_]{0,31}`。
- **存储**：非敏感值写 `<dataDir>/extensions/<id>/config.json`（0600）；`secret: true` 的值**不进这个文件**，单独写 `<dataDir>/secrets/<id>.config.json` —— 与令牌文件分开，令牌轮换不会覆盖它。
- **下发**：`ext-launcher.mjs` 起扩展时注入 `ROOST_EXT_CONFIG`（非敏感项的 JSON，已补默认值）与 `ROOST_EXT_SECRET_<KEY>`（敏感项，键名由宿主从字段名生成）。缺值是**空串**而不是缺键。
- **面板**：「扩展 → 已装扩展」里，声明了 `config` 的才会有「设置」按钮，点开就地展开表单。密钥项只显示「已设置 / 未设置」，明文面板永远读不回。

安全边界三条：不支持 `path` / `file` 类型（配置里出现路径等于让面板能指定读写目标）；`secret` 只能用在顶层 `string`，且不许写 `default`（声明会原样回给面板）；扩展不能声明 `env`，变量名一律宿主生成。

### 修

- **覆盖更新扩展会删掉用户填的设置**：安装流程是「旧目录 rename 成 `.old` → 新目录上位 → 删 `.old`」，`config.json` 在扩展目录里，更新一次就没了。现在 rename 前先把它拷进新目录。
- **`object` 的子字段不占字段上限**：顶层限了 32，一个 `object` 里塞一千个照样能把面板撑爆。
- **`secret` 可以写 `default`**：默认值会随声明原样返回给面板，等于把密钥明文下发给浏览器。
- **`configOf` 对不存在的扩展说「没有设置项」**：把「没装」和「装了但没声明」混成一句话，排查时误导。
- **`select` 没值又没默认值时**，浏览器默认显示第一项，看着像已经选了。补一个「（未设置）」占位。

### 说明

- `engines.dsh: ">=0.2.0"`。DSH 的兼容检查是 `semver.satisfies(rt, range, { includePrerelease: true })`，所以 `0.2.1-rc.x` / `0.2.2-rc.x` 都在范围内；被拒的是 `0.1.x` 和最早的 `0.2.0-rc.1/rc.2`。
- 改配置要重建这个扩展的 MCP 连接才生效。面板保存后会试一次 `mcpManager.restart()`，**当前大概率失败**（受管块是 `cordis.patch.yml` 里的静态行，`mcpManager` 只治理经 `register()` 挂的实例），失败时如实提示「重启 DSH 后生效」。
- 文档同步：`docs/API.md` 新增 §3.1、`docs/extension.d.ts` 新增 `ConfigField` 与 `Manifest.config`、`docs/USER-MANUAL.md` 新增「扩展设置」。
- 测试 1844 条：新增 `test/ext-config.test.js`（16）与 `test/ext-config-ui.test.js`（3，真跑 effect + mock fetch，覆盖「点设置 → 出表单 → 改密钥 → 提交」）。

## v1.1.3：扩展页不再「一字一行」，链接装法也判对了

一句话：修两个 bug —— 扩展页两处排版被横排 flex 挤扁、Windows junction 装法被误判成 `unknown`。没有新接口、没有配置变化，升级即生效。

### 修

- **扩展的 usage 编辑卡被挤成一个汉字一行**：卡片套了横排 flex 的 `.roost-item`，`span.t{flex:1;min-width:0}` 被旁边 `flex:0 0 auto` 的「保存 usage」按钮和 `width:100%` 的输入框压到最小内容宽度，中文没有词边界，于是逐字换行。新增竖排块 `.ext-row`：标题 + 元信息一行 → 输入框一行 → 按钮一行。
- **市场条目同样错位**：标题挤在最左、描述被 `flex:0 0 auto` 顶到最右一行。同一处换成 `.ext-row`，描述独占一行、按钮落到下一行。
- **链接装法被误判成 `unknown`**（`src/update.js` 的 `installKind`）：原来是先 `existsSync()` 再 `lstat()`，而 Windows 的 junction 在部分环境里 `existsSync` 返回 false —— 它走 `stat`、会跟随链接，目标被策略挡住就抛 UNKNOWN；`lstat` 却明明看得见这个链接。后果是「明明是链接装法，却判不出 `linked`」，自更新那道防线等于没设。改成直接 `lstat`，拿不到才当未知。

### 说明

- `.ext-row` 是第四次给「横排 flex 里装竖排内容」这个坑收口（前三次：关系确认块、档位卡、扩展能力页）。CSS 里留了注释点名「不能套 .roost-item」，这次把带输入框 / 按钮的卡片统一走 `.ext-row`。
- `installKind` 的修法来自本机实测：junction 上 `existsSync` 为 false、`lstat().isSymbolicLink()` 为 true。判定口径不变（`linked` 仍禁止自更新），只是终于判得出来了。
- 全量测试 **1824 / 1824** 通过。修之前是 1822 / 1824，失败的两条正是 `test/update.test.js` 里「符号链接装法」那组。

## v1.1.2：接入向导不再失踪，概览页能一键关掉 Roost

一句话：修 v1.1.1 的两个入口问题，顺手把「启动」做成开关。没有新接口、没有配置变化，升级即生效。

### 修

- **「接入向导」入口会消失**：概览页 01 把「去接入」包在「五项还没齐」的条件里，一旦装好、机器人有凭证、Roost 在跑、插件装了并已指向我们——五项全绿，按钮就消失，组件版本 / 重新检查 / 二维码那一整页再没有入口。改成常驻，全绿时文案变「接入向导 / 组件版本」。
- **三处页面路径还是旧的**：扩展为空时的「设置 → 扩展」、扩展记忆清空提示、`docs/API.md` 的安装路径，统一改成现在的「扩展 → 已装扩展 / 市场」。

### 改

- **「一键启动 Roost」在跑起来之后变成「关闭 Roost」**：同一颗按钮按 `setup.running` 切换，走 `/setup/stop`；忙碌时显示「启动中… / 关闭中…」并禁用。只停进程，插件、配置、已发令牌都保留。

### 文档

- 与 Aurabot 的对比里权限「四档」改成「五档」（主人 / 管理员 / 群管 / 助手 / 群成员）；手册的日志条数按 `/logs` 默认 200 条改；扩展机制方案顶部补一行落地状态（原文写着「代码零行」，与 v1.1.0 已发布矛盾）。

## v1.1.1：概览页重做——一眼看清谁在用、用了多少、卡在哪

一句话：**概览页从六格数字变成一页能读的仪表盘**；面板里的权限开关、浅色配色、按钮与文案一起收了。没有新接口、没有数据迁移，升级即生效。

### 概览页：接入进度提到最上面

- 最上面是接入进度和三个按钮：**一键启动 Roost**、**打开 Roost 面板**、去接入；缺哪一步能直接跳过去。
- 六格状态改成「小标题 / 大数字 / 副标题」三行：托管会话、今日 Token、排队并发、缓存命中、最近一轮、工具挂载。**只统计 dsh-roost 给 QQ 会话创建并持有的那些会话**，不含你在 DSH 里手动开的。
- 新增近 7 天用量柱状图、近 8 周活跃度热力图、Token 构成与耗时拆分两个环形图，以及会话卡片（搜索 / 时间范围 / 三档排序 / 分页）。
- 卡片里的数全出自我们自己的账本：轮次、四类 Token、缓存命中、DSH 会话号。命中率直接用后端 `usage.summary` 的口径，前端不再另算一份，面板和上下文页不会出现两个数。

### 权限：一条滑块定档

- 工具权限弹窗从「五个独立开关」变成**一条连续轨道 + 一个滑块**：拨到第 k 档 = 这一档及更高档可用、更低档不可用；点任意档位或按左右方向键都行。
- 档位预设按危险度上色：只聊天灰、能查能看绿、能干活黄、全权红。
- 一次拨动只提交一次 patch；钉住项（发言出口、收尾）仍不可拨；展开 `*` 用的是当前真实挂载的工具清单，不会把预览里临时收紧的结果固化成配置。

### 浅色模式与可读性

- 修浅色下弹窗「深底深字」：底色改用主题令牌，不再回落到写死的深色；原生 `<select>` 下拉一起翻转。
- 修「明明能按却看着像禁用」：页签不再靠透明度区分，行内次要按钮提到 0.85，真禁用仍是 0.4。

### 三处显示问题

- 活跃度热力格在宽卡里涨到 40px，七行塞不进固定高度被裁 → 格子封顶 20px、卡片改最小高度，悬停气泡不再被切掉。
- Token 构成里「缓存写入」上游不回报、「模型输出」只占 0.04%，都被整数百分比打成 `0%` → 零值显示「—」、极小值显示「<0.1%」，悬停给绝对量。
- 工具清单与一键改写列表误用横排容器，长工具名把标题挤成一字一行 → 改成上下两行。

### 文案与文档

- 面板里不再出现内部术语：「四桶」→「Token 总量 / 这四项」、`chatId` →「QQ 会话号」、`trace` →「本轮编号」；「能力页」统一成「权限页」、「日志」统一成「排障」。
- README 首图换成新版概览页截图；文档里「十一页」「四个数字」「一键自测」等过时描述同步改掉。
- `docs/API.md` 的「能力页 / 扩展」路径改成现在的页签名。

### 兼容

- 没有新配置项，旧 `capabilities.json` 原样可用；老版本记住的页签落在隐藏页（会话 / 上下文 / 接入 / 账号）也仍能直接打开。

## v1.1.0：扩展机制落地——给 DSH 装扩展，QQ 这边也认得权限

一句话：**扩展就是一个标准 MCP server**。加载、发现、重连、代际切换全交给 DSH 官方；dsh-roost 只补四件事——QQ 权限桥、`/v1` 控制面、扩展记忆、面板与市场。没装扩展时，一切行为跟 1.0.9 完全一样。

### 装一个扩展，为什么就多出一组能调的工具

- 扩展本体落在 `~/.dsh/dsh-roost/extensions/<id>/`，清单 `extension.json` 由宿主校验（`serverName === id`、路径不出界、sha256 对得上才落位）。
- 装的时候往 `cordis.patch.yml` 写**一个受管块**（MCP 条目），`command` 指向宿主自带的 `src/ext-launcher.mjs`；卸载时按标记精确删块，不碰你手写的部分。
- **受管块里零明文、零 `!!js`、零 `${credential:}`**：令牌只在 `secrets/<id>.json`（0600），`api.clients` 只存 sha256。launcher 启动时读清单与私有 secrets，`spawn` 真 server 并只注入 `ROOST_API_TOKEN` / `ROOST_API_URL` / `ROOST_EXT_ID` 三个变量，`stdio` 原样透传。
- 一扩展一令牌，可轮换、可吊销；吊销后 `/v1` 立刻 401，不用去翻配置文件。

### 权限：六档矩阵 + `forceDeny` 通配

- 扩展工具按 `mcp__<id>__` 前缀**自动归组**，装进来就在能力页看见，不用手填。
- `forceDeny` 支持通配（`mcp__bili__*`），跨档硬否决并持久化到 `capabilities.json`。
- 收口只有一处：`deny` 在 `expandAllow()` **之后**按最终工具名统一过滤，所以装扩展不会绕过既有档位，也不会因为谁先谁后产生漏洞。
- 面板给 dry-run：先算「群友明天会少这几个能力」，确认了才真写。

### 拒绝要能解释，不能只说「没权限」

- 五层来源各自可分辨：接入栅栏 / 令牌鉴权、能力页 `deny` / `forceDeny`、次数限制、扩展记忆命名空间 ACL、执行期工具 guard。
- 最近 N 次拒绝带**工具名 / 档位 / 命中的规则**；某一层没接事件总线时如实标「规则层，实际拦截事件由 guard 记」，不假装有数据。

### 扩展记忆：分文件，不是往 `memory.json` 里塞桶

- 每个扩展一个目录、一条记忆一个文件，读写走命名空间 ACL；两个写入口（`/v1` 与工具）共用同一套校验。
- 记忆带来源标签，注入时按预算与权重淡出；清空有归属契约（谁的记忆谁能清），不会一键抹掉别人的。

### 市场与安装

- 复用插件仓：索引条目带 `kind: "dsh-extension"`，解析时**显式**给 `runtime: "mcp"`，不回落 `python`；扩展没有 `version` 契约，更新比内容指纹 `sha256`。
- 安装 → 写受管块 → 发令牌 → 重启生效；撤回与之一一对应（删块、吊销令牌、清 secrets、删目录）。
- 框架侧同步收紧（在 qq-bot-roost v1.0.14 里）：扩展条目在下载之前就被拒，更新列表也跳过它。

### `/v1` 控制面

- 独立 Bearer 令牌体系，401（没令牌/令牌错）与 403（没这个权限）分得清；15 条业务端点覆盖发消息、取群信息、记忆、表情等。
- 身份字段**写死最低档**：请求体里带什么 `sender` / `bucket` / `level` 一律丢弃，扩展不能自称主人。

### 面板

- 新增三段：**能力页**（扩展分组 + 六档矩阵 + 试算 + 五层诊断）、**设置页**（扩展清单 + 用途说明 + 凭据状态）、**接入页**（一键接入步骤与自检）。
- 修掉一处排版问题：五层诊断与「最近拒绝」原来套 `.roost-item`，横排 flex 里长 JSON 把标题挤成**一个字一行**，还把整行撑出屏幕（右侧被切 + 底部横向滚动条）。改成标题一行、规则一行，长 JSON 原地折行。

### 文档与示例

- `docs/API.md`、`docs/extension.d.ts` 由 `scripts/build-ext-docs.mjs` 从代码自举，`--check` 进 CI，改了接口忘改文档会红。
- `examples/hello-stdio`、`examples/hello-http` 两个能直接跑的最小扩展，照着改就能写自己的。

### 测试

- 1817 项全绿；`scripts/mutate.mjs` 16 项变异守门（把关键判据改坏必须变红，改不红说明测试是假的）。

## v1.0.9：工具不再莫名消失、概览页看得懂、README 重排

### 修好「qq_send 突然不可用」

- 根因是工具注册层的异步竞态加全局状态串味：QQ 工具按会话异步挂载（`registerQqTools()` 里有动态 import），轮次启动时不等待；而工具状态是全局单例，一个会话挂成功，另一个没挂上的会话照样被注入「你有 `qq_send`」的提示词，模型去调这个会话根本没有的工具，撞 `unknown tool` 后退回正文——分段、表情、@ 这一轮全失效。重启后第一轮最明显。
- 新增 `src/qq-tool-state.js`：按会话记录挂载结果、轮次开始前等挂载完成（2 秒封顶，超时记日志）、轮末先撤销掩码再清状态，并把结果落到 `~/.dsh/dsh-roost/tool-state.json`（顶层兼容旧排查脚本，新增最近 50 个会话明细）。
- 提示词模板抽成可单测的纯函数，判据改读本轮真实收走清单（调用期掩码），不再读 `schemas()` 注册清单；单独关掉「发文件」时，提示词里提到 `qq_send_file` 的两处也一起摘掉，不会再教模型调一个本轮不存在的工具。
- `permissions.js` 新增 `protectOutputTools()`：被动回话轮绝不收走 `qq_send` / `qq_close` 这两个输出通道，只有主动轮明确点名或你在功能页关掉「分段说话」才允许收。
- 面板 `/status` 的 `qqTools` 改成多会话明细（含 `sessionCount` / `failedCount`），`ok` 定义为全部会话都挂成功，不再显示最后一次挂载的汇总。

### 概览页：5 处显示修正 + 3 项新数据

- 去掉「能用本地工具的档位」的硬编码兜底；能力策略接管时改显示「能力页已接管」，不再拿旧 `cfg.permissions` 冒充当前档位。
- 「5/5 全绿却还差两件」改成「链路这五项都齐了，剩下两件在 QQ 开放平台手动做」；「QQ 会话」→「已建立的会话」（累计映射数）；「正在等回复」→「正在等 DSH 回复」；「还没跑过」→「本次启动暂无记录」；「工具还没挂载记录」→「等第一条消息挂载」。
- 新增排队长度（附正在跑条数）、今日轮次与 token 量级、工具挂载状态三格，取自 `turnQueue.stats()` / `usage.summary()` / `qqToolRegistry.summary()`。token 过百万显示 `1.16M`，不再写 `1162.5k`。
- 权限说明移出数字格，六格整齐一排；前端对新字段全部可选链兜底，后端尚未重启时概览不会白屏。

### README 与文档

- README 从 594 行压到 277 行：第一屏价值卡片、快速开始、安全与隐私、文档索引、折叠 FAQ、参与贡献与致谢；旧章节锚点保留在折叠导航里，外部旧链接不失效。
- 细节搬进 `docs/USER-MANUAL.md`（483 行），原 20 条特性**逐字保留**；新增 `CONTRIBUTING.md` 与首屏真实面板截图（已裁掉 DSH 会话列表、桌面挂件和底部半截章节）。
- 定位改掉「中间宿主」的说法，tagline 与 `package.json` 描述改成价值句；Aurabot 链接改为新地址 `aureth-labs/dsh-aurabot-qq`；测试数改成不会每次加测试就过期的「1600+」。

### 验证

- 新增 `test/output-tools.test.js`（12 例）与 `test/qq-tool-state.test.js`（18 例）；全套 **1632/1632** 通过，`scripts/dry-run.mjs` 注册 84 条路由，`npm pack --dry-run` 含新文档与截图。
- 运行时 `tool-state.json` 实测 `ok: true`、`names: ["qq_send","qq_close","qq_send_file"]`。
- 提示词正文与 `HEAD` 原模板逐句比对无缺失，结构计数（路由、注入点、挂载点）全部保持。

1632 条测试全绿。
