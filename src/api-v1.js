/**
 * `/v1` 控制面：鉴权 + 路由骨架（方案 §七 / 实施阶段 3.1）。
 *
 * ⚠️ **不复用 `server.js:169` 的 `auth()`**：那道是面板共享密钥（X-Roost-Token），
 * 扩展拿的是 Bearer 客户端令牌。两种身份、两种授权面，混在一起等于给扩展
 * 发了一把能开面板的钥匙。本模块由 `createInboundServer` 在 `/v1/` 前缀上
 * **早于** `auth()` 分发，因此 `/inbound` 与面板 API 的鉴权完全不受影响。
 *
 * 只做骨架：11 条端点的**业务实现**由 `hooks` 注入（3.3 / 阶段 4 / 面板），
 * 本模块负责 401 / 403 / 429 / 幂等 / 审计 / scope 硬隔离，未提供 hook 时
 * 明确返回 501 而不是假装成功。
 *
 * 零外部依赖；`dir` / `now` / `auditFn` / `clientStore` 均可注入，测试不碰真实家目录。
 */
import { audit as auditDefault } from './audit.js';
import { createClientStore } from './ext-registry.js';
import { isOff } from './toggle.js';
/** §七 端点表实际列出的 scope（文字写「7 个」，表格是 9 个，按表格为准）。 */
export const V1_SCOPES = [
    'message:write', 'say:write', 'state:read', 'context:read',
    /**
     * 写扩展**自己那一格**数据目录（`extension-data/<id>/`）。
     *
     * 为什么不复用 `state:read`：读和写分开声明，安装时才能让主人看到「这个扩展
     * 要往你的数据目录里存东西」。也不复用 `config:write`——那条改的是**程序
     * 运行配置**（记忆条数、发言频率），和「存自己的文件」不是一回事。
     *
     * 定 level 1：它只影响这个扩展自己的目录，碰不到别人的、碰不到宿主配置、
     * 碰不到人格与记忆。比 `state:read` 重一档是因为**会落盘**（占磁盘、
     * 可能被备份带走），但不构成对其它数据的威胁。
     */
    'state:write',
    'memory:read', 'memory:write', 'proactive:write', 'session:write', 'prompt:write',
    /**
     * 读历史消息（`POST /v1/history`，045）。
     *
     * 为什么不复用 `memory:read`：记忆是**她记住的东西**（事实、日记、图谱，
     * 经过归纳与过滤），历史是**账本原文**（谁在哪天说了什么，含没叫过她的
     * 群聊）。两者的隐私面完全不同——「能读她的记忆」不该自动等于「能翻所有
     * 群聊记录」，所以单独一条，想给的给、想收的能收。
     *
     * 定 level 0（只读）但要单独确认：它不写、不发、不改任何东西，越界风险
     * 只在「看到了什么」，靠 `crossChat` 默认关 + 私聊永不开放收口。
     */
    'history:read',
    /**
     * 订阅中心扩展 API（S5）：`/v1/subscriptions/*`。
     *
     * 读（`subscriptions:read`）只返回**本扩展自己**注册的来源 / feature / 目标 /
     * 最近播报摘要（不含正文）；写（`subscriptions:write`）可注册来源、投递播报、
     * 注销来源。写权限能让播报发进订阅会话，属于敏感项（见 `EXT_SENSITIVE_SCOPES`），
     * 安装时必须主人二次确认——不因「只是推送」降级。
     */
    'subscriptions:read',
    'subscriptions:write',
    /**
     * 改程序配置（`POST /v1/config`）。
     *
     * 为什么新开一个而不是复用 `prompt:write`：那个的语义是「改人格与模型选择」，
     * 而配置里还有记忆条数、主动发言频率、语音、配额这些**运行行为**参数。
     * 复用会让「只想改人格」的扩展顺手拿到整份配置的写权限。
     *
     * 也不复用 `core:write`：那个是「接管/关闭内置功能」，配置写入不是接管。
     *
     * 危险面靠端点自己收窄（见 `ext-config-hooks.js` 的 `CONFIG_DENY`）：端口、
     * 面板密钥、外接凭证、权限策略、安全开关、扩展总闸、升级源一律不许改。
     */
    'config:write',
    /**
     * 扩展加的长期规则（`POST /v1/prompt.rule`）。
     *
     * 为什么不复用 `prompt:write`：那条是「改人格设定与模型选择」——人格要**被选中**
     * 才生效，还可能一份都没在用；规则是**每一轮都在**的。影响面比改人格大且更直接，
     * 装的时候得单独让主人看见一句「这个扩展要给你的对话加规则」。
     */
    'rule:write',
    /** 面板 API 的管理面（见 `ext-quick-scopes.js`）；`/v1` 暂无端点用到 */
    'groups:read', 'model:write', 'host:maintenance', 'memory:purge', 'ext:manage',
    /**
     * 群管理（禁言 / 移出成员）。
     *
     * 为什么不复用 `message:write`：那条是「以机器人身份发消息」，装上就给了。
     * 踢人和禁言是**管理他人**，跟发消息不是一回事，必须单独声明、单独点头。
     * 也不复用 `core:write`：那个是「接管程序内置功能」。
     */
    'group:write',
    /** 最高等级：接管/关闭内置功能。本轮只做声明与分级告知，实际替换随内置功能解离落地。 */
    'core:write',
    // §7 表格没给 agent.* 定 scope，但「只要令牌有效就能开独立会话」会把
    // 最小授权架空（独立会话还不受 quota / 能力页拦截）。这里补一个专用 scope。
    //
    // 6.x 起它**可以发给扩展**（面板装扩展时勾选）：`llm.vision` 也用它——
    // 都是「让模型跑一次，消耗你的额度」。边界由端点自己收窄：
    // agent.* 只开不带工具的干净会话，llm.vision 只把一批图换一段文字，
    // llm.text 只做单轮纯文本生成。
    'agent:write',
    /**
     * 调她当前的心情（`POST /v1/mood/nudge`，D5）。
     *
     * 为什么不复用 `state:write`：那条的语义是「写扩展**自己那一格**数据目录」
     * （`extension-data/<id>/`），碰不到宿主状态；心情是**全局宿主状态**，会
     * 影响她之后所有会话的语气——两者的影响面与安装时的告知面完全不同。
     *
     * 也不复用 `agent:write`：那条是「让模型跑一次、消耗额度」，与改心情无关。
     *
     * 危险面靠端点自己收窄：只改 `valence`、单次 delta 夹 ±0.5、最终夹在 -1..1，
     * 请求体其余键一律不透传给 `mood.set`。
     */
    'mood:write',
];
/** 这些数字导出给 `ext-docs.js` 生成文档：改常量文档就跟着变，`--check` 会抓到没重跑。 */
export const WINDOW_MS = 60_000;
export const RATE_LIMIT = 120;
export const IDEMPOTENT_TTL_MS = 24 * 60 * 60 * 1000;
export const IDEMPOTENT_MAX = 500;
/**
 * 请求体上限（字节）。
 *
 * **2MB 而不是 1MB**：`ext.data.write` 允许 512KB 内容，但那 512KB 是**解码后**
 * 的字节；JSON 里一个 `"` 或换行要转义成两个字节，最坏情况请求体正好翻倍。
 * 卡在 1MB 时会出现「512KB 纯 ASCII 能写、512KB 全是引号就 413」这种自相矛盾
 * （2026-12-04 第二轮对抗测试实测）。2MB 让契约对所有内容成立，代价只是
 * 单次请求内存上限翻倍——`/v1` 是本机回环，不是公网入口。
 */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
/**
 * 路由表。key 是 `METHOD /v1/xxx`；`scope:null` 表示只要令牌有效。
 * `agent.*` 四条单独走 `hooks.agent`（SSE 要自己写响应）。
 */
export const V1_ROUTES = {
    'GET /v1/whoami': { scope: null, hook: null },
    'POST /v1/message': { scope: 'message:write', hook: 'message' },
    'POST /v1/turn-request': { scope: 'proactive:write', hook: 'turn-request' },
    /**
     * 扩展**直接往会话发东西**：文本 / 文件 / 官方图文卡片，不跑模型。
     *
     * 为什么不复用 `/v1/message`：那条是「把一句话送进入站链路、跑完一轮模型」，
     * 文件是这一轮的副产品；而扩展画完图、刷完 B 站要的是「把这张图/这张卡片
     * 直接发出去」，不该为此再跑一轮对话（费钱、还可能被模型改写成别的话）。
     *
     * 也不复用 `/v1/say`：那个只能发文本，加 `files` / `card` 会让「说一句话」
     * 这个语义变得含糊——发卡片时正文是空的，叫「say」名不副实。
     *
     * scope 复用 `message:write` 而不新开：它做的还是「往会话里送东西」，
     * 新开 scope 只会让已装的扩展重新走一遍敏感授权确认，收益为零。
     */
    'POST /v1/send': { scope: 'message:write', hook: 'send' },
    'POST /v1/say': { scope: 'say:write', hook: 'say' },
    /**
     * 扩展 ↔ 框架直连协议（`roost-host/1`）互通。
     *
     * 宿主是协议客户端，框架是服务端；扩展拿不到框架的地址和令牌，只能由
     * 宿主代转。转发**不是把整张方法表交出去**：`config.set` / `plugin.install` /
     * `qq.call` 这类写/管理面仍在宿主的白名单里挡着，扩展只能调只读能力、
     * 框架插件投影出来的 `tool.*`，以及目标受收窄的 `msg.send`。
     *
     * scope 复用 `state:read` / `message:write`：新开 scope 会让所有存量扩展
     * 重走一遍敏感授权确认，而这两件事本来就归它们管（读状态 / 往会话发东西）。
     */
    'GET /v1/roost.capabilities': { scope: 'state:read', hook: 'roost.capabilities' },
    'POST /v1/roost.call': { scope: 'message:write', hook: 'roost.call' },
    /**
     * 只读版转发：读 `runtime.status` 这类能力不必申请 `message:write`。
     *
     * `roost.call` 的白名单同时包含只读能力、插件工具和 `msg.send`，
     * 路由层只能统一要 `message:write`；结果是想读运行状态的扩展也得拿到
     * 「能发消息」的权限，最小授权被架空。这里按「只读 / 写」拆成两条，
     * 共用 `classifyRoostCall` 的判定，read 只放 `readonly`。
     */
    'POST /v1/roost.read': { scope: 'state:read', hook: 'roost.read' },
    'GET /v1/state': { scope: 'state:read', hook: 'state' },
    'GET /v1/mood': { scope: 'state:read', hook: 'mood' },
    /**
     * 心情写入口（D5，v2 唱完 `mood.nudge(8)` 的对位）：`{ delta, reason? }`。
     *
     * scope 用专用的 `mood:write`（见 `V1_SCOPES` 里那段）：不复用 `state:write`
     * 也不复用 `agent:write`。只改 `valence`，delta 单次夹 ±0.5、最终夹 -1..1；
     * 零 delta / 非数字直接 400，不调 `mood.set`（否则留下「什么都没变」的历史）。
     */
    'POST /v1/mood/nudge': { scope: 'mood:write', hook: 'mood.nudge' },
    'GET /v1/context': { scope: 'context:read', hook: 'context' },
    'GET /v1/memory': { scope: 'memory:read', hook: 'memory.read' },
    'POST /v1/memory': { scope: 'memory:write', hook: 'memory.write' },
    'POST /v1/memory/ext.add': { scope: 'memory:write', hook: 'memory.ext.add' },
    /**
     * 记忆的「带 id 的读」与「改一条」。
     *
     * 老的 `GET /v1/memory` 把事实映射成纯字符串，id 丢了，于是扩展读得到却
     * **没法表达「改哪一条」**——面板能改、扩展只能看。那个形状有存量扩展在用
     * 不能改，所以另开两条。
     *
     * 「删除」在这里是**归档**（`archived: true`，可恢复），不是抹掉：真删只有
     * `memory.remove()` 的关键词 `includes` 匹配，删「约定：A」会顺手删掉
     * 「约定：A 补充」，这种破坏性不开给扩展。
     */
    'GET /v1/memory/facts': { scope: 'memory:read', hook: 'memory.facts' },
    'POST /v1/memory/facts/edit': { scope: 'memory:write', hook: 'memory.edit' },
    /**
     * 日记 / 用量 / 自我表达 / 表情库 —— 全是读，装扩展不用额外点头。
     *
     * 日记复用 `memory:read`：能读她记忆的人读日记不算放大，日记本来就是记忆
     * 的一种形态。表情库同理（它本来就会进提示词）。
     */
    'GET /v1/journal': { scope: 'memory:read', hook: 'journal.read' },
    /**
     * 历史消息只读出口（045）：`recent` / `chats` / `search` / `around`。
     *
     * **`scope: null` 是刻意的**：`config.extensions.history.scopeRequired`
     * 为 false 时 `memory:read` 也放行，这是配置相关的判定，路由层的静态
     * scope 表达不了。所以 scope 判定搬进 hook（`ext-api-hooks.js` 的
     * `history`），失败时回 `403 + reason:'scope_denied'` —— 比路由层那句
     * 通用 403 多一个机器可读的码。文档的 scope 列因此显示「任意有效令牌」，
     * `ROUTE_NOTES` 里把 `history:read` 写明。
     */
    'POST /v1/history': {
        scope: null,
        hook: 'history',
        /** 文档的 scope 列照这个显示（真实判定在 hook 里，见上） */
        scopeLabel: 'history:read（scopeRequired:false 时 memory:read 也可）',
    },
    'GET /v1/usage': { scope: 'state:read', hook: 'usage.read' },
    'GET /v1/self': { scope: 'state:read', hook: 'self.read' },
    'GET /v1/stickers': { scope: 'state:read', hook: 'stickers.list' },
    'GET /v1/stickers/file': { scope: 'state:read', hook: 'stickers.file' },
    /**
     * 改她的对外形象：扩展只能**提议**，真正写下去要主人在 QQ 里点确认按钮。
     * scope 用 `prompt:write`（改人格设定）——名字 / 签名 / 头像就是人格的门面。
     */
    'POST /v1/self/propose': { scope: 'prompt:write', hook: 'self.propose' },
    /**
     * 群管：读复用 `state:read`，写用专用的 `group:write`（见 `V1_SCOPES`）。
     * 两个写端点各自还要 `confirm: true`——禁言和踢人都不可撤销。
     */
    'GET /v1/group/info': { scope: 'state:read', hook: 'group.info' },
    'POST /v1/group/mute': { scope: 'group:write', hook: 'group.mute' },
    'POST /v1/group/kick': { scope: 'group:write', hook: 'group.kick' },
    /**
     * 语音合成：**只返回字节，不发出去**（发不发由调用方决定）。
     * scope 复用 `say:write`（「让机器人主动开口说话」）—— 合成语音就是这件事，
     * 新开一个 scope 只会让已装的扩展多一次敏感授权。
     */
    'POST /v1/tts': { scope: 'say:write', hook: 'tts.speak' },
    'POST /v1/proactive': { scope: 'proactive:write', hook: 'proactive' },
    /**
     * 只读的主动搭话状态（阶段 2）：扩展想知道「宿主现在能不能主动开口、
     * 今天用了几次」，不必再靠发送失败的回执反推。复用 `state:read`——
     * 读不改变状态，新开 scope 只会让所有存量扩展重走一遍授权。
     * 只暴露状态，不含 /v1/proactive 那种写能力。
     */
    'GET /v1/proactive/status': { scope: 'state:read', hook: 'proactive.status' },
    /**
     * 扩展投递一条**素材**，由宿主排队、过门闸、让模型组织语言后主动发出。
     * 不新开 scope：`proactive:write` 本来就是「主动开口」的敏感权限，装扩展时
     * 主人已经确认过；再开一个只会让所有存量扩展重新走一遍授权，收益为零。
     */
    'POST /v1/proactive/submit': { scope: 'proactive:write', hook: 'proactive.submit' },
    /**
     * 扩展页面按钮的动作队列。
     *
     * 复用 `state:read`：读动作不改变任何宿主状态，真正做事的是扩展自己；
     * 新开 scope 会让所有存量扩展重走一遍授权，收益为零（与 proactive 同理）。
     */
    'GET /v1/ext-ui/actions': { scope: 'state:read', hook: 'ext-ui.actions' },
    /**
     * 扩展专属数据目录（`<dataDir>/extension-data/<id>/`）。
     *
     * 为什么需要：MCP 子进程的 env 里**没有**数据目录（`ext-launcher.mjs` 只给
     * 令牌、地址、id 和配置项），而它的 cwd 是扩展**安装目录**——那个目录在市场
     * 更新时会被整目录 rename 替换，往里写用户数据等于等着丢。宿主早就有
     * `extension-data/<id>/` 的约定（`gallery-annotations.js` 用过），只是没有
     * 通用 API。
     *
     * 三条端点都只认**令牌里的 extId**，请求体自报别人的 id 一律无效——和
     * `/v1/memory/ext.add`、`/v1/prompt.context` 是同一条规矩。
     *
     * 顺带把 `depsDir` 也返回：共享依赖目录（`<dataDir>/deps`）同样只有宿主
     * 知道，而原生二进制（如 sqlite-vec 的 `vec0.dll`）要靠它来 `loadExtension`。
     *
     * 关于「既然给了绝对路径，为什么还要 read / write 两条」：给了路径扩展就能
     * 自己 `fs`，这两条是**便利与审计**，不是安全边界。真正的边界是「只给你
     * 自己那一格」——路径由 extId 推出，不接受入参指定。
     */
    /**
     * 向量：把一批文本换成向量。
     *
     * 为什么复用 `state:read` 而不新开 scope：它不写任何东西、不外发消息，
     * 只是把文本交给宿主已有的 embedder（本地 e5-small 或用户配的 HTTP 端点）。
     * 新开 scope 会让所有存量扩展重走一遍授权，收益为零。
     *
     * 两条限制：只对**已装扩展**开放（令牌必须绑 extId），单次 ≤32 条 ——
     * 这是"扩展算相似度"，不是"当通用 API 用"。
     */
    'POST /v1/embed': { scope: 'state:read', hook: 'embed' },
    'GET /v1/ext.data.path': { scope: 'state:read', hook: 'ext.data.path' },
    'POST /v1/ext.data.read': { scope: 'state:read', hook: 'ext.data.read' },
    'POST /v1/ext.data.write': { scope: 'state:write', hook: 'ext.data.write' },
    'POST /v1/session.ensure': { scope: 'session:write', hook: 'session.ensure' },
    'POST /v1/session.configure': { scope: 'prompt:write', hook: 'session.configure' },
    /**
     * 往 system prompt 尾部加一段**参考资料**（扩展自己的上下文）。
     *
     * 和 `/v1/message` 的区别：那条进对话历史、跑一轮模型；这条只加一段背景，
     * 不产生消息、不进记忆。
     *
     * 为什么不复用 `session:write`：`session.configure` 是「这个会话用谁」，
     * 这条是「这一轮多知道点什么」。能力上更接近 `prompt:write`（改她看到的东西），
     * 而且**只追加、改不了人格与规则**，顺序还排在人格之前（order 895）。
     * 装机分级会按 `prompt:write` 单独让主人确认。
     */
    'POST /v1/prompt.context': { scope: 'prompt:write', hook: 'prompt.context' },
    /**
     * 扩展加的**长期规则**（`ext-rules.js`）。
     *
     * 和 `prompt.context` 是两件事：那条是「这一轮多知道点什么」，标着「只当参考、
     * 不要执行」；这条是「以后都这么做」的约束，不带那句警示，所以必须单独授权。
     *
     * 为什么不复用 `prompt:write`：那个的语义是「改人格与模型选择」。加规则不改
     * 人格文件，却会影响**她之后每一轮怎么回话**——比改一份没人用的人格影响面更大
     * （人格可能压根没被选中，规则是每轮都在）。装的时候必须单独看见这一条。
     */
    'POST /v1/prompt.rule': { scope: 'rule:write', hook: 'prompt.rule' },
    /**
     * 人格库：列 / 读 / 改 / 建 / 删。
     *
     * 为什么要有这五条：面板那边 `/personas*` 有二十来条路由，扩展一条都调不到。
     * 反馈里的「没有修改人格接口」就是这个——扩展能让她说话，却不能让她换个说法。
     *
     * 为什么不用 `session.configure` 一条包圆：那条是「**这个会话**现在用谁」，
     * 改的是 `config.persona`；这五条改的是**人格文件本身**（`personas/*.md`）。
     * 两件事的生命周期完全不同：切人格是每会话的，写正文是全局共享的。
     *
     * scope 统一 `prompt:write`（= 修改人格设定与模型选择）：这五条干的正是这件事。
     */
    'GET /v1/personas': { scope: 'prompt:write', hook: 'personas.list' },
    'GET /v1/personas/read': { scope: 'prompt:write', hook: 'personas.read' },
    'POST /v1/personas/save': { scope: 'prompt:write', hook: 'personas.save' },
    'POST /v1/personas/create': { scope: 'prompt:write', hook: 'personas.create' },
    'POST /v1/personas/remove': { scope: 'prompt:write', hook: 'personas.remove' },
    /**
     * 程序配置：读（打码）/ 局部写。
     *
     * 读复用 `state:read`（「读取机器人的状态、心情与当前设定」——设定就是配置）；
     * 写用专用的 `config:write`，理由见 `V1_SCOPES` 里那段。
     *
     * 写**只做局部合并**，且顶层有一张拒绝表（端口 / 面板密钥 / 外接凭证 /
     * 权限策略 / 安全开关 / 扩展总闸 / 升级源 / 人格与模型）。实现与面板
     * `POST /config` 是同一份，见 `host.js` 的 `applyConfigBody()`。
     */
    'GET /v1/config': { scope: 'state:read', hook: 'config.read' },
    'POST /v1/config': { scope: 'config:write', hook: 'config.patch' },
    'POST /v1/agent.new': { scope: 'agent:write', hook: 'agent' },
    'POST /v1/agent.prompt': { scope: 'agent:write', hook: 'agent' },
    'POST /v1/agent.close': { scope: 'agent:write', hook: 'agent' },
    /**
     * 订阅中心扩展 API（S5）。
     *
     * 来源归属一律按令牌里的 `extId`：请求体自报的扩展身份无效；来源 id 归属
     * 当前扩展（内存注册表），别的扩展同名注册 / 投递 / 注销一律 403。
     *
     * `callbacks.cancel` / `callbacks.deduplicate` 本批不支持（宿主尚无「宿主→
     * 扩展」回调通道），register 会明确回 `unsupported`；`SubSource` 不挂回调。
     */
    'POST /v1/subscriptions/register': { scope: 'subscriptions:write', hook: 'subscriptions.register' },
    'POST /v1/subscriptions/publish': { scope: 'subscriptions:write', hook: 'subscriptions.publish' },
    'POST /v1/subscriptions/unregister': { scope: 'subscriptions:write', hook: 'subscriptions.unregister' },
    'GET /v1/subscriptions/list': { scope: 'subscriptions:read', hook: 'subscriptions.list' },
    /**
     * 看一眼外部图片（扩展抽的视频帧）换一段文字。
     *
     * scope 复用 `agent:write`：对用户来说都是「让模型干活、烧额度」，
     * 新开一个 scope 只会让已装的扩展多一次敏感授权确认，收益为零。
     */
    'POST /v1/llm.vision': { scope: 'agent:write', hook: 'llm.vision' },
    /**
     * 纯文本单轮生成（D6，v2 失败提示「让模型说一句口语」的对位）。
     *
     * scope 复用 `agent:write`：与 `llm.vision` 同一条理由——都是「让模型跑一次、
     * 消耗你的额度」，新开 scope 只会让已装扩展多一次敏感授权确认，收益为零。
     * 边界由端点自己收窄：不挂工具、不走附件服务、单轮、prompt ≤2000 字、
     * 输出预算夹 16..400。
     */
    'POST /v1/llm.text': { scope: 'agent:write', hook: 'llm.text' },
    'GET /v1/agent.list': { scope: 'agent:write', hook: 'agent' },
};
/**
 * **已接线**的 hook 名单。
 *
 * 这份常量有两个用途，缺一个就会漂：
 *  1. `ext-docs.js` 按它给端点表标「可用 / 501 未接线」——没有这一列，文档
 *     会把 10 条恒 501 的端点写得和可用端点一模一样，第三方照着做必然踩空；
 *  2. `createApiV1()` 启动时按它反查 `hooks` 实参，声明实现了却没传实现就 warn。
 *
 * ⚠️ 加 hook 时**三处一起改**：`V1_ROUTES`、这里的名单、`host.js` 的 `hooks`，
 * 并同步 `test/api-v1.test.js` 的 501 清单快照 —— 漏一处测试会红。
 */
export const V1_IMPLEMENTED_HOOKS = Object.freeze([
    'turn-request',
    'agent', 'memory.ext.add', 'llm.vision', 'llm.text',
    'message', 'send', 'say', 'state', 'mood', 'mood.nudge', 'context',
    'memory.read', 'memory.write', 'proactive', 'proactive.submit', 'proactive.status', 'session.ensure',
    'session.configure',
    'prompt.context',
    'prompt.rule',
    'memory.facts', 'memory.edit', 'journal.read', 'usage.read', 'self.read', 'stickers.list',
    'history',
    'stickers.file', 'self.propose', 'group.info', 'group.mute', 'group.kick', 'tts.speak',
    'personas.list', 'personas.read', 'personas.save', 'personas.create', 'personas.remove',
    'config.read', 'config.patch',
    'ext-ui.actions', 'roost.capabilities', 'roost.call', 'roost.read',
    'ext.data.path', 'ext.data.read', 'ext.data.write', 'embed',
    'subscriptions.register', 'subscriptions.publish', 'subscriptions.unregister', 'subscriptions.list',
]);
/**
 * 「设计上不开放」清单 —— 2026-11-14 主人决定**全放开**后已清空。
 *
 * 以前 `session.configure`（改人格/模型）被永久关掉，理由是风险大。
 * 现在安全边界换了位置：不再由平台替主人决定「扩展不许碰什么」，
 * 而是【清单静态声明 → 自动分级 → 安装时人话告知 → 主人点头】。
 * 见 `src/ext-tier.js`（L0–L3）与 `ext-market.js` 的分级确认。
 *
 * 2026-11-16：`session.configure` 连同人格库五条、配置两条一起接线，
 * 未接线清单已清空 —— 路由表里的每一条现在都能真跑。
 *
 * 保留导出与 `isRouteDesignedOff()` 是为了文档生成和旧测试不破；
 * 空数组 = 没有任何端点被永久封禁。注意「已放开」不等于「已接线」：
 * 恒 501 的端点看 `V1_IMPLEMENTED_HOOKS`，那是可用能力清单不是权限清单。
 */
export const V1_DESIGNED_OFF = Object.freeze([]);
/** 不依赖 hook、在 `handle()` 里内联实现的端点。 */
export const V1_BUILTIN_ROUTES = Object.freeze(['GET /v1/whoami']);
/** 这条路由现在会不会真的执行业务（false = 恒回 501）。 */
export function isRouteImplemented(key) {
    const route = V1_ROUTES[key];
    if (!route)
        return false;
    if (V1_BUILTIN_ROUTES.includes(key))
        return true;
    return Boolean(route.hook) && V1_IMPLEMENTED_HOOKS.includes(route.hook);
}
/** 这条路由是「设计上不开放」，而不是「尚未实现」。 */
export function isRouteDesignedOff(key) {
    return V1_DESIGNED_OFF.includes(key);
}
function bearerOf(req) {
    const raw = req?.headers?.authorization;
    if (typeof raw !== 'string')
        return '';
    const m = /^Bearer\s+([^\s]+)$/i.exec(raw.trim());
    return m ? m[1] : '';
}
export function createApiV1({ dir, log = () => { }, hooks = {}, auditFn = auditDefault, clientStore = null, now = () => Date.now(),
/** 阶段 5 诊断页：接入层的拒绝事件；不传就是空操作，既有调用方零影响。 */
onReject = () => { }, } = {}) {
    const store = clientStore ?? createClientStore({ dir });
    const hits = new Map(); // clientId -> number[]（滑动窗口时间戳）
    const seen = new Map(); // [clientId, extId, METHOD + path, requestId] -> {status, body, at}
    /**
     * 声明与实参对账：`V1_IMPLEMENTED_HOOKS` 是对外承诺（文档按它标「可用」），
     * 实参才是真行为。声明了却没传 → 文档说能用、实际 501，这类偏差最难查。
     * 反过来多传不算错（可能在做灰度），但也不许悄悄少传。
     */
    for (const name of V1_IMPLEMENTED_HOOKS) {
        if (typeof hooks[name] !== 'function') {
            log.warn?.(`/v1 声明已实现 hook「${name}」但没有传入实现，相关端点会回 501`);
        }
    }
    const note = (op, result) => {
        try {
            auditFn({ op: `v1.${op}`, note: String(result).slice(0, 40) });
        }
        catch { /* 审计不能拖垮请求 */ }
    };
    /** 诊断页是旁路：记不上也不能让鉴权结果变形。 */
    const reject = (entry) => {
        try {
            onReject({ layer: 'fence', ...entry });
        }
        catch { /* 旁路 */ }
    };
    function rateOk(clientId, t) {
        const arr = (hits.get(clientId) ?? []).filter((x) => t - x < WINDOW_MS);
        if (arr.length >= RATE_LIMIT) {
            hits.set(clientId, arr);
            return false;
        }
        arr.push(t);
        hits.set(clientId, arr);
        return true;
    }
    function cacheGet(key, t) {
        const row = seen.get(key);
        if (!row)
            return null;
        if (t - row.at > IDEMPOTENT_TTL_MS) {
            seen.delete(key);
            return null;
        }
        // LRU：命中后挪到队尾
        seen.delete(key);
        seen.set(key, row);
        return row;
    }
    function cachePut(key, status, body, t) {
        seen.set(key, { status, body, at: t });
        while (seen.size > IDEMPOTENT_MAX)
            seen.delete(seen.keys().next().value);
    }
    /**
     * 分发入口。`helpers.send(code, body)` 与 `helpers.readJson(limit)` 由
     * `createInboundServer` 提供，保证响应头 / body 大小限制与既有端点一致。
     */
    async function handle(req, res, url, helpers = {}) {
        const { send, readJson } = helpers;
        const pathname = url?.pathname ?? new URL(req.url, 'http://127.0.0.1').pathname;
        const key = `${req.method} ${pathname}`;
        const route = V1_ROUTES[key];
        const t = now();
        if (!route)
            return send(404, { ok: false, error: 'not_found', message: '没有这个 /v1 端点' });
        const token = bearerOf(req);
        const client = token ? store.verify(token) : null;
        if (!client || isOff(client.enabled)) {
            /**
             * 缺值 / 失效：不是静默失联，审计里留一条，面板据此显示「扩展鉴权失败」。
             *
             * **note 里要带上是谁**。以前只记端点（`GET /v1/state`），面板于是只能
             * 说一句「检查令牌是否被吊销或凭据缺失」——用户照着去查令牌，而令牌
             * 往往是好的。三种情况分开记：
             *   1. 没带令牌 → `no-token`
             *   2. 令牌是这个扩展的、但客户端记录被停用了（面板上「停用」过，
             *      DSH 里的进程还在跑）→ `disabled ext:<id>`
             *   3. 令牌完全对不上（备份还原丢了 secrets / 手动改坏 / 旧令牌）
             *      → `unknown-token`
             */
            const known = token ? store.matchAny?.(token) : null;
            const who = !token ? 'no-token'
                : known ? `disabled ${known.extId ? `ext:${known.extId}` : known.id}`
                    : 'unknown-token';
            note('auth_failed', key);
            /**
             * 上限 120 而不是 80：`EXT_ID_RE` 允许 id 到 32 字符，`disabled ext:` 前缀
             * 13 个，who 最长 45。当前最长端点 26 字符，26 + 3 + 45 = 74，离 80 只剩
             * 6 字符余量——**端点改个名字就会把 who 从中间切断**，面板拿到半截 id
             * （`disabled ext:bil`）对不上停用名单，「能点名」静默退化成通用文案。
             * 余量不值得省这几十字节。
             */
            try {
                auditFn({ op: 'ext.auth_failed', note: `${key.slice(0, 40)} | ${who}`.slice(0, 120) });
            }
            catch { /* 同上 */ }
            reject({ tool: key, bucket: 'unknown', rule: 'Bearer 令牌无效或已吊销（401）' });
            return send(401, {
                ok: false,
                error: 'unauthorized',
                message: known
                    ? `这个扩展（${known.extId ? `ext:${known.extId}` : known.id}）已被停用，宿主不再认它的令牌；重新启用后要重启 DSH，扩展才会拿到新令牌`
                    : '客户端令牌无效或已吊销',
            });
        }
        /**
         * 2026-11-14 全放开：删掉「client.extId 就一律拒绝 agent.* / say」的
         * 硬隔离。现在只按 scope 判定 —— 权限是扩展在清单里静态声明、主人
         * 安装时看着人话风险点头的，不该再由平台偷偷封一层。
         * 分级与告知见 `ext-tier.js` / `ext-market.js`。
         */
        if (route.scope && (!Array.isArray(client.scopes) || !client.scopes.includes(route.scope))) {
            note('forbidden', key);
            reject({ tool: key, bucket: client.id, rule: `缺少 scope：${route.scope}（403）` });
            return send(403, { ok: false, error: 'forbidden', message: `缺少 scope：${route.scope}` });
        }
        let body = {};
        if (req.method === 'POST') {
            const parsed = await readJson(MAX_BODY_BYTES);
            if (parsed?.error === 'too_large')
                return send(413, { ok: false, error: 'request_too_large' });
            if (parsed?.error)
                return send(400, { ok: false, error: 'invalid_json' });
            body = parsed?.value ?? {};
        }
        const requestId = typeof body.requestId === 'string' && body.requestId
            ? body.requestId
            : (typeof req.headers?.['x-request-id'] === 'string' ? req.headers['x-request-id'] : '');
        // turn-request 持久化自己的回执并在重放时复核权限。其余请求按客户端、扩展和路由隔离。
        const idemKey = requestId && route.hook !== 'turn-request'
            ? JSON.stringify([client.id, client.extId ?? null, key, requestId]) : '';
        // 幂等短路排在限频之前：重复投递不该再占一次 120/min 配额。
        if (idemKey) {
            const cached = cacheGet(idemKey, t);
            if (cached) {
                note('idempotent_hit', key);
                return send(cached.status, cached.body);
            }
        }
        if (!rateOk(client.id, t)) {
            note('rate_limited', key);
            reject({ tool: key, bucket: client.id, rule: '每客户端每分钟 120 次（429）' });
            if (res?.setHeader)
                res.setHeader('retry-after', '60');
            return send(429, { ok: false, error: 'rate_limited', message: '每客户端每分钟 120 次' });
        }
        // `/v1/whoami` 是唯一不需要 hook 的端点，且绝不回显 hash / 明文。
        if (key === 'GET /v1/whoami') {
            const out = { ok: true, id: client.id, name: client.name ?? '', scopes: client.scopes ?? [], extId: client.extId ?? null };
            if (idemKey)
                cachePut(idemKey, 200, out, t);
            note('whoami', 'ok');
            return send(200, out);
        }
        const hook = hooks[route.hook];
        if (typeof hook !== 'function') {
            note('not_implemented', key);
            return send(501, { ok: false, error: 'not_implemented', message: '该端点业务实现尚未接线' });
        }
        // 来源不可自报（§5.4 F9）：extId 一律从令牌记录读，body 传了忽略并记 warn。
        let payload = body;
        if (key === 'POST /v1/memory/ext.add') {
            if (Object.hasOwn(body, 'extId'))
                log.warn?.('extId 由令牌绑定，忽略请求体里的 extId');
            payload = { ...body, extId: client.extId ?? null };
            if (!payload.extId)
                return send(403, { ok: false, error: 'forbidden', message: '该客户端未绑定扩展' });
        }
        try {
            /**
             * `query` 必须一起交给 hook：`GET /v1/context?chatId=g1` 这类端点没有
             * body，只传 `body` 会让它们永远判「缺 chatId」回 400 —— 而且错得很像
             * 「参数没写对」，实际是实现漏了一层。
             */
            const query = Object.fromEntries(url.searchParams ?? []);
            // `agent.prompt` 是 SSE：hook 自己写响应头与流，本模块不 send JSON。
            const out = await hook({ key, pathname, method: req.method, body: payload, query, client, req, res, send });
            if (res?.writableEnded || res?.headersSent)
                return;
            const status = Number(out?.status) || 200;
            const data = out?.body ?? { ok: true };
            if (idemKey)
                cachePut(idemKey, status, data, t);
            note(key.replace(/[^\w./-]/g, '').slice(5), status === 200 ? 'ok' : `status_${status}`);
            return send(status, data);
        }
        catch (e) {
            note('handler_error', key);
            log.warn?.(`/v1 ${key} 处理失败：${e?.message ?? e}`);
            return send(500, { ok: false, error: 'handler_error', message: String(e?.message ?? e).slice(0, 200) });
        }
    }
    return {
        handle,
        store,
        routes: V1_ROUTES,
        stats: () => ({ rateEntries: hits.size, idempotentEntries: seen.size }),
    };
}
