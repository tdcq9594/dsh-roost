/**
 * 扩展文档自举：`API.md` / `extension.d.ts`
 * ========================================
 *
 * 为什么不让文档手写：`/v1` 端点、scope、清单字段、错误码都在代码里，
 * 手写文档**必然**跟实现漂移（阶段 2–6 每轮都在改这些）。所以这里从
 * `V1_ROUTES` / `V1_SCOPES` / `REJECTION_LAYERS` / `EXT_ID_RE` 这些**真实常量**
 * 生成文档，CI 里用 `--check` 比对，改代码忘了重跑就红。
 *
 * 唯一的「手写内容」是 `ROUTE_NOTES`（每个端点一句人话）与各段说明文字 ——
 * 它们是产品语气，不是事实来源；事实（路径、scope、枚举）全部来自代码。
 */
import fs from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { V1_ROUTES, V1_SCOPES, V1_IMPLEMENTED_HOOKS, RATE_LIMIT, WINDOW_MS, IDEMPOTENT_TTL_MS, IDEMPOTENT_MAX, MAX_BODY_BYTES, isRouteImplemented, isRouteDesignedOff, } from './api-v1.js';
import { REJECTION_LAYERS, SENSITIVE_SCOPES, LOCALLY_MODIFIED_LABEL } from './ext-panel.js';
import { EXT_ID_RE, MANIFEST_FILE, SOURCE_FILE } from './ext-registry.js';
import { ALLOWED_ENV_KEYS } from './ext-patch.js';
import { USAGE_CHAR_LIMIT, USAGE_TOTAL_BYTE_LIMIT } from './ext-usage.js';
import { DEFAULT_EXT_ACL } from './ext-memory.js';
import { MAX_DEPTH as MAX_CONFIG_DEPTH, MAX_FIELDS as MAX_CONFIG_FIELDS } from './ext-config.js';
import { EXT_EVENT_HOOKS, EXT_HOOK_TIMEOUT_MS } from './ext-api-hooks.js';
/**
 * `ui` 段的枚举与上限**从真实校验代码取**，不在这里重抄一遍：
 * 抄一遍就是第二份事实来源，`UI_KINDS` 加一个值而文档没跟上，
 * `--check` 也发现不了（它只比对生成结果与磁盘）。
 */
import { UI_KINDS, MAX_FIELDS as MAX_UI_FIELDS, MAX_UI_ACTIONS, MAX_CHAT_COMMANDS, } from './ext-ui.js';
export const API_DOC = 'API.md';
export const DTS_DOC = 'extension.d.ts';
/**
 * 每个端点一句人话。**双向校验**：缺文案、或写了已经不存在的端点，
 * `routeRows()` 直接抛错 —— 上一版只报「缺」不报「死键」，`memory.ext.add`
 * 写成点号后一直静静地不生效。
 */
const ROUTE_NOTES = {
    'POST /v1/message': '把一条消息送进 QQ（复用现有入站链路，不另写一条）',
    'POST /v1/turn-request': '请求一次无工具群回合（pluginCall），另需 `agent:write`、`message:write` 与主人指定扩展/群配对。请求体仅收 `{requestId,chatId,reason,context}`；请求号取 `requestId`，缺省取头 `x-request-id`，两者都给且不一致回 `400`，24 小时内同号不重发。详见 [接话判定](接话判定第二波.md)。',
    'POST /v1/send': '扩展直接把文本 / 文件 / 语音 / 官方图文卡片发进会话，不跑模型；`target` 可填 `owner` 由宿主解析主人，或 `recent` 挑最近说过话且有授权的群；`voice` 传扩展数据目录内的 .silk 绝对路径可主动发语音条（须绑 extId），响应体 `voice` 给出发送结果，无语音时为 null',
    'POST /v1/say': '让机器人主动说一句；`pending` 表示进审核，不是已发出',
    'GET /v1/roost.capabilities': '列框架直连协议（roost-host/1）里可扩展调用的能力：只读方法、框架插件注册的 `tool.*`、发消息；`?filter=` 可按名字筛',
    'POST /v1/roost.call': '由宿主代转一次直连协议调用（只读能力 / 插件工具 / `msg.send`）；框架地址与令牌不出宿主，写与管理面不开放',
    'POST /v1/roost.read': '只读版转发：只能调 `runtime.status` 这类只读能力，scope 是 `state:read`，不必申请发消息权限；发消息 / 插件工具仍走 `/v1/roost.call`',
    'GET /v1/state': '读机器人与当前会话的状态（在线、绑定、档位）',
    'GET /v1/mood': '读当前心情：`{ valence, energy, sociability, reason, reasonAt, updatedAt, emotions }`。`emotions` 是**自定义情绪项的值对象**（`{ 键名: 0..1 }`），没配置时为空对象；键名清单在 `config.mood.emotions`（面板「心情」页可加）',
    'POST /v1/mood/nudge': '调一下她的心情：`{ delta, reason? }`。只改 `valence`（取当前值 + `delta` 再夹 -1..1），`delta` 必须是非零有限数字，单次幅度夹在 ±0.5 以内；`reason` 可选（≤60 字）。scope 用专用的 `mood:write`——心情是全局宿主状态，会影响她之后所有对话的语气，和写扩展自己数据目录的 `state:write` 不是一回事。响应 `{ ok, applied, valence, energy, sociability, reason, reasonAt, updatedAt }`；宿主未注入写入能力时回 501 `not_configured`',
    'GET /v1/context': '读当前会话的上下文摘要（条数、窗口占用）',
    'GET /v1/memory': '读当前会话的记忆（列表形态）；scope:global 会带上全局那层',
    'POST /v1/memory': '往**当前会话**的记忆里写一条；**不能写 global**（会影响所有会话），要记自己的东西用 /v1/memory/ext.add',
    'POST /v1/memory/ext.add': '往**扩展自己的命名空间**写一条（extId 由令牌决定，body 自报无效）',
    'GET /v1/memory/facts': '带 id 的事实列表（老的 `/v1/memory` 只给纯字符串，改不了）；`?chatId=&scope=global / chat / both&q=&limit=&offset=&includeArchived=1`',
    'POST /v1/memory/facts/edit': '改一条事实：`{ id, chatId, text?, pin?, tier?, archived? }`；**只能改会话那一层**（全局记忆只读，`memory:write` 是默认 scope，放开就等于谁都能污染所有会话）；**没有硬删**，`archived: true` 是归档（可恢复），理由见模块注释',
    'GET /v1/journal': '她的日记：`?chatId=&q=&limit=&digests=1`；有 `q` 走全文检索，否则给最近的。正文按 500 字截断',
    'POST /v1/history': '只读历史消息（账本原文）：`{ op: recent / chats / search / around, chatId?, limit?, cursor?, from?, to?, q?, uid?, messageId?, include?, before?, after? }`。要 `history:read`（`config.extensions.history.scopeRequired=false` 时 `memory:read` 也行）；跨会话默认关、别人的私聊永不开放；附件只给类型与描述（不含 base64、不含本地路径）。`limit` 默认 100，上限 `maxLimit`（配置项 `extensions.history.maxLimit`，默认 500，夹在 1–2000）；响应仅在实际触发上限时带 `clampedTo`（值=`maxLimit`）：`recent` / `search` / `chats` 是 `limit > maxLimit` 时带，`around` 是总窗口（中心+前+后）超 `maxLimit` 时带，不再因无关的 `limit` 误报；`around` 的 `before` / `after` 默认 20、单侧夹 0–200，总行数超 `maxLimit` 时保中心按比例重分配前后（余量先补后、再补前），单侧超过 200 被静默夹掉时不带 `clampedTo`（例 `before=999, after=0, maxLimit=500` → 实际 `before=200`、无 `clampedTo`）。失败一律非 200 并带 `reason`：`history_disabled` / `scope_denied` / `cross_chat_denied` / `no_chat` / `not_found` / `retention_expired` / `query_failed`',
    'GET /v1/usage': '模型用量与花费，`?days=`（1–90，默认 7）',
    'GET /v1/self': '她现在的对外形象（名字 / 签名 / 头像设定）+ 最近 10 条变更历史；不含平台实时状态',
    'GET /v1/stickers': '表情库列表（`rel` = `分类/文件名`，**不给绝对路径**）；`?q=&category=&limit=`',
    'GET /v1/stickers/file': '取一张表情的字节（base64）：`?path=分类/文件名`；拿到的内容落一份到自己目录再用 `/v1/send` 发',
    'POST /v1/self/propose': '**提议**改名字 / 签名 / 头像：`{ kind: name / sign / avatar, value }`。响应 `pending:true` = 已发到主人私聊，他点确认按钮才真的改',
    'GET /v1/group/info': '群基本信息（人数、管理员、机器人权限）：`?groupId=`',
    'POST /v1/group/mute': '禁言：`{ groupId, targets:[openid], seconds, confirm?, approvalId? }`；`seconds:0` 是解除。U61 起 `confirm:true` 不再直接执行：宿主发主人私聊票据并回 202 `{ ok:false, pending:true, approvalId, op }`，主人批准后带 `approvalId` 重试兑换一次（`security.approval.legacyConfirmFlags=false` 时只认 `approvalId`；`enabled=false` 退回旧 `confirm:true` 行为）',
    'POST /v1/group/kick': '移出群成员：`{ groupId, targets:[openid], addToBlacklist?, confirm?, approvalId? }`；主人自己在本地就被挡住。U61 票据流程同 `/v1/group/mute`（202 pending + `approvalId`，批准后重试兑换一次；拒绝/过期/参数不符失败关闭）',
    'POST /v1/tts': '把一句话合成语音，**只返回字节不发出去**：`{ text }`（≤500 字）→ `{ audio(base64), contentType, bytes, provider, silk }`',
    'POST /v1/proactive': '排一条主动消息（受清醒时段与频次约束）',
    'GET /v1/proactive/status': '只读查询现在能不能主动开口与今日额度，不发送消息：`{ canFire, why, todayCount, maxPerDay, nextAt }`',
    'POST /v1/proactive/submit': '扩展投递一条素材；宿主过门闸后让模型自己组织语言主动发出',
    'GET /v1/ext-ui/actions': '取走面板上点过的按钮动作（读即消费，只返回本扩展的）',
    'POST /v1/embed': '把一批文本换成向量（`{ texts: [...] }`，≤32 条）。走宿主已配的向量能力：本地 e5-small 或用户填的 OpenAI 兼容端点。宿主没配就回 501，扩展应回落纯关键词',
    'GET /v1/ext.data.path': '拿到**你自己**的数据目录绝对路径（`<dataDir>/extension-data/<id>/`，首次调用会建出来）和共享依赖目录 `depsDir`。市场更新扩展不会动这个目录，备份会带上它',
    'POST /v1/ext.data.read': '读自己数据目录里的一个文件（`{ path }`，相对路径）；超过 512KB 截断并标 `truncated`',
    'POST /v1/ext.data.write': `写自己数据目录里的一个文件（\`{ path, text }\` 或 \`{ path, base64 }\`）；后缀限数据类（json/md/txt/sqlite 等）、单文件 ≤512KB（\`DATA_MAX_BYTES\` 自身限制；同时受 \`/v1\` 的 ${MAX_BODY_BYTES / 1024 / 1024} MB 请求体上限约束，大文件请用 \`ext.data.path\` 拿到的路径自己写）、原子替换`,
    'POST /v1/session.ensure': '确保会话存在',
    'POST /v1/session.configure': '切人格 / 设模型 / 清覆盖：`{ chatId?, senderId?, persona?, model?, clear? }`。`chatId` 改**这个会话**，`senderId`（**发送者 openid**）改**这个人**（走到哪都用他那一套，优先级高于会话），都不传才是全局。`model` 只能按会话配，和 `senderId` 一起用会 400',
    'POST /v1/prompt.context': '往她的 system prompt 尾部加一段**参考资料**（只追加、改不了人格与规则）：`{ name?, text, chatId?, action? }`。`text` 传空串或 `action:"clear"` 删掉这一段；单段 ≤2000 字、一个扩展最多 8 段、合计 ≤6000 字。不产生消息、不进记忆，宿主重启后要重新注册',
    'POST /v1/prompt.rule': '提交这个扩展的**整套长期规则**（整份替换，`rules: []` 清空）：`{ rules: ["所有场合都生效的一句", { text: "只在私聊", kind: "private" }] }`。`kind` 可选 `all`（默认）/ `private` / `group`（频道也算）；单条 ≤300 字、最多 20 条、合计 ≤3000 字。这是**要去执行**的约束（排在权限之后、安全边界之前），和 `prompt.context` 的「只当参考」不是一回事；宿主重启后要重新提交',
    'GET /v1/personas': '列出人格库里有哪些人格、当前用哪个；`?chatId=` 看该会话实际生效的那个，`?senderId=`（**发送者 openid**）看**这个人**实际生效的那个。响应带 `byChat` 与 `bySender` 两层覆盖（不返回正文）',
    'GET /v1/personas/read': '读一份人格的正文（`?id=`），写回时原样传 `raw`',
    'POST /v1/personas/save': '改写一份**已存在**的人格正文（整份替换，不做分节合并）；不存在回 404',
    'POST /v1/personas/create': '新建一份人格（`id` + 可选 `raw` / `label` / `selfName` / `tags`）；已存在回 409，要覆盖传 `overwrite: true`',
    'POST /v1/personas/remove': '删除一份人格（必须传 `confirm: true`；默认人格不能删；删前自动备份，删后级联清 `byChat` 里的引用）',
    'GET /v1/config': '读程序配置（密钥一律打码成 `******`）；`?keys=memory.injectCount,chat.typing` 只取这几项',
    'POST /v1/config': '局部修改程序配置，`{ "patch": { … } }`；**只能合并不能整份替换**，端口 / 面板密钥 / 外接凭证 / 权限策略 / 安全开关 / 扩展总闸 / 升级源 / 人格与模型不开放。响应 `changed` 是真实生效的路径，空数组说明键名没对上',
    'POST /v1/agent.new': '开一个独立 Agent 会话（游戏裁判这类无 QQ 身份的场景）',
    'POST /v1/agent.prompt': '给独立会话发一轮；默认 SSE 流式',
    'POST /v1/agent.close': '关独立会话并撤销它的注册',
    'GET /v1/agent.list': '列出当前开着的独立会话',
    'POST /v1/llm.vision': '把 1–4 张 base64 图 + 一段提示词交给当前模型，换回一段文字（图要先经附件服务登记，所以只能在宿主做）',
    'POST /v1/llm.text': '纯文本单轮生成：`{ prompt, system?, maxTokens?, temperature?, sel? }` → `{ text, model, ms }`。不挂工具、不走附件服务、单轮；`prompt` ≤2000 字、`system` ≤1000 字、`maxTokens` 夹 16..400（默认 120）、`temperature` 夹 0..1（默认 0.7）；scope 复用 `agent:write`（同样是让模型跑一次、消耗额度）',
    'GET /v1/whoami': '回显令牌身份（不含 hash / 明文）',
    'POST /v1/subscriptions/register': '注册 / 更新**这个扩展自己**的订阅来源：`{ id, name, emptyHint?, features:[{ id, name, description?, identity?, origins? }] }`；来源 id 按令牌 `extId` 归属（同名被占回 403）。origins 可写完整会话五元组，也可只写 `{ type, id }`（`platform` / `botId` / `selfId` 由宿主按当前 bot 身份补齐），并支持别名 `{ type:"private", id:"owner" }`（主人的私聊，也可写 `me` / `@owner` / `private`）与 `{ type:"group", id:"recent" }`（最近有 `group_push` 授权的群，也可写 `recent-group` / `group:recent`；`group:<chatId>` 去前缀按真群号用）。别名解析不到（没配主人 / 没有授权群）时该条 origin 被跳过、其余照常，全部跳过则 `origins: []`；其它非法会话仍 400。响应回显解析并补齐后的会话五元组。`callbacks`（cancel / deduplicate）暂不支持，传了回 `unsupported`。来源只存内存，重启后需重新注册',
    'POST /v1/subscriptions/publish': '投递一条播报：`{ source, notice:{ feature, key, content, source, expiresAt?, distribution? } }`；`source` 必须是这个扩展自己注册的来源；`notice.source` 必须是合法会话（完整五元组，或只写 `{ type, id }` 由宿主补齐 `platform` / `botId` / `selfId`，同样支持别名 `{ type:"private", id:"owner" }` 与 `{ type:"group", id:"recent" }`；别名解析不到或补不齐仍 400），仅作来源标注（归属哪个会话），不是投递目标。返回 `{ ok, receipts:[{ target, ids }] }`（SubDelivery），不返回其他扩展的来源，也不落正文',
    'POST /v1/subscriptions/unregister': '注销**这个扩展自己**的来源：`{ id }`（兼容 `source` 别名）；幂等，别人的来源一律 403',
    'GET /v1/subscriptions/list': '只读返回**这个扩展自己**的来源 / feature / 目标 / 最近播报摘要（不含正文，每来源最多 20 条）；`?room=` 可按会话 roomKey 过滤目标与播报',
};
const errCodeRows = [
    ['401 `unauthorized`', '令牌无效、已吊销，或扩展的 `secrets/<id>.json` 缺失（宿主已记 `ext.auth_failed`）'],
    ['403 `forbidden`', 'scope 不足（每条端点要的 scope 见端点表）。2026-11-14 起已取消「扩展令牌一律不许调某些端点」的硬隔离，改由清单声明 + 安装时分级告知'],
    ['404 `not_found`', '没有这个 `/v1` 端点'],
    ['413 `request_too_large`', `请求体超过 ${MAX_BODY_BYTES / 1024 / 1024} MB`],
    ['429 `rate_limited`', '每客户端每分钟 120 次（响应带 `retry-after`）'],
    ['501 `not_implemented`', notImplementedNote()],
];
/** 「还有几条没接线」会变，写死就成了会过期的假话 */
function pendingHooks() {
    return Object.keys(V1_ROUTES).filter((k) => {
        const h = V1_ROUTES[k].hook;
        return h && !V1_IMPLEMENTED_HOOKS.includes(h);
    });
}
function notImplementedNote() {
    const pending = pendingHooks();
    if (!pending.length)
        return '该端点业务尚未接线（见第 6 节「状态」列；**当前 0 条**，收到这个码说明是新加的占位还没实现）';
    return `该端点业务尚未接线（见第 6 节「状态」列，当前还有 ${pending.length} 条：${pending.join('、')}）`;
}
function routeRows() {
    const missing = Object.keys(V1_ROUTES).filter((k) => !ROUTE_NOTES[k]);
    if (missing.length)
        throw new Error(`ext-docs：这些端点缺 ROUTE_NOTES 文案：${missing.join('、')}`);
    const dead = Object.keys(ROUTE_NOTES).filter((k) => !(k in V1_ROUTES));
    if (dead.length)
        throw new Error(`ext-docs：ROUTE_NOTES 有已经不存在的端点（死键）：${dead.join('、')}`);
    const rows = [];
    for (const [key, route] of Object.entries(V1_ROUTES)) {
        const [method, path] = key.split(' ');
        rows.push({
            key, method, path,
            /**
             * `scopeLabel` 给「scope 由配置决定」的端点用（`/v1/history`：
             * `scopeRequired` 关掉时 `memory:read` 也放行）。不写这个字段的话，
             * 路由的 `scope` 是 null，文档会显示成「任意有效令牌」——那会让
             * 第三方以为不用申请任何 scope，装上才发现 403。
             */
            scope: route.scopeLabel ?? route.scope ?? '（任意有效令牌）',
            note: ROUTE_NOTES[key],
            /** 按 `isRouteImplemented()` 判，不靠人工维护第二份名单。 */
            ready: isRouteImplemented(key),
            off: isRouteDesignedOff(key),
        });
    }
    return rows.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}
/** 事件钩子章节（§12）：白名单与超时都引用源码常量，避免第二份事实来源。 */
function extHooksSection() {
    const names = EXT_EVENT_HOOKS.map((h) => `\`${h}\``).join(' / ');
    return `\n\n## 12. 扩展事件钩子（inprocess，非 HTTP）

\`runtime: "inprocess"\` 的扩展可以在 \`createActions({ config, secrets, env, log, id, hooks })\`
的参数里拿到 \`hooks\`，注册**同步**事件钩子参与宿主判定。它不是 HTTP 端点、不经过 \`/v1\`；
**MCP/stdio、worker、脚本形态不注入** \`hooks\`（拿不到同步回调）。旧宿主不会传 \`hooks\`，
扩展写法必须守卫：\`hooks?.on?.('group/decide', …)\`。

- **白名单**（当前仅）：${names}。未知名字返回
  \`{ ok:false, reason }\`，非函数被拒；错误不抛异常。
- **注册**：\`hooks.on(name, fn)\` 返回 \`{ ok, id, token, off }\`。同一扩展（同 id）重复注册
  同名钩子 = **替换**，不叠加执行；\`off()\` 只撤本次那一次注册（按 token），不会误删同 id 的
  较新注册。停用 / 卸载 / 重载 / 动作表重建时，宿主自动反注册该扩展名下全部钩子
  （另有 \`unregisterOwner\` 兜底），扩展不用手动清理，但可以主动 \`off()\`。
- **回调**：\`fn(decision, info)\` **同步**执行（**不要写 \`async\`**）：\`decision = { reply, mode, reason, ... }\`，
  \`info = { chatId, kind, tier, chance, policy, scene, evt?, now? }\`。返回对象会合并进判定：
  \`{ reply: false }\` 否决本轮回复；\`reply\` 不为 \`false\` 归一为 \`true\`；返回 \`undefined\` 不改判定。
  多个钩子按注册顺序依次执行，后一个能看到前一个的改写。
- **fail-open**：钩子抛错只回滚本次并记日志；返回 Promise 不等待、保持原判定并记日志；
  单个钩子执行超过 **${EXT_HOOK_TIMEOUT_MS}ms** 则丢弃本次改写并记日志。不要在钩子里做 I/O
  或发消息（只做纯判断 / 改写）。
- 扩展钩子是判定链的最后一道改写 / 否决，**不负责真正发消息**；详细教程见
  \`写一个扩展.md\` §3.7（随包投放时同目录可读）。`;
}
export function renderApiMd({ version = '' } = {}) {
    const rows = routeRows();
    const aclRows = Object.entries(DEFAULT_EXT_ACL.byBucket ?? {}).map(([bucket, rule]) => {
        const fmt = (v) => (Array.isArray(v) && v.length ? v.join(' / ') : '（无）');
        return `| \`${bucket}\` | ${fmt(rule.read)} | ${fmt(rule.write)} |`;
    });
    return `# dsh-roost 扩展 API

> 本文件由 \`scripts/build-ext-docs.mjs\` **从源码生成**，不要手改。
> 改端点 / scope / 清单字段后跑 \`node scripts/build-ext-docs.mjs\`，CI 用 \`--check\` 校验。
${version ? `>\n> 对应版本：\`${version}\`\n` : ''}
## 1. 扩展是什么

一个扩展 = 一份 \`${MANIFEST_FILE}\` + 一个 **MCP server**（任意语言）。宿主不关心它内部怎么写，
只按标准 MCP 协议拉起、发现工具，并把工具变成 \`mcp__<id>__<tool>\` 交给模型。

- 加载 / 发现 / 重连交给 DSH 官方；
- 宿主只补四块：QQ 权限桥、\`/v1\` 控制面、扩展记忆、面板与市场。

## 2. 三步装起来

1. 在 \`${MANIFEST_FILE}\` 里写 \`"kind": "dsh-extension"\`，\`id\` 必须等于目录名（正则 \`${EXT_ID_RE}\`）；
2. 把目录放进 \`<dataDir>/extensions/<id>/\`，或用面板「扩展 → 市场」安装；
3. 在权限页把该扩展的六档权限调好（装完会自动建 \`ext_<id>\` 影子组）。

## 3. 清单字段

必填：\`id\` / \`serverName\`（必须等于 \`id\`）/ \`name\` / \`description\` / \`transport\`；
\`stdio\` 还要 \`command\`，\`streamable-http\` 还要 \`url\`（**只认回环地址**）。

| 字段 | 说明 |
|---|---|
| \`kind\` | 固定 \`dsh-extension\`；框架插件不应带这个值 |
| \`transport\` | \`stdio\` 或 \`streamable-http\` |
| \`scopes\` | 扩展要用的权限，可选。**不写 = 只有 \`memory:write\` + \`state:read\`**；\`say:write\` / \`proactive:write\` / \`message:write\` 等属于敏感项，安装时必须由主人二次确认。未知项会被拒。 |
| \`mounts\` | **保留字段**：当前版本只做类型校验，尚未接到 \`restrictTurnTools\` |
| \`memory\` | **保留字段**：\`onClear\` / \`maxRows\` 由 store 读取但安装时不会写入；\`visibility\` 未映射到 ACL |
| \`usage\` | 可选，覆盖自动生成的能力说明（单条上限 **${USAGE_CHAR_LIMIT} 字**、全部合计 **${USAGE_TOTAL_BYTE_LIMIT} 字节**） |
| \`config\` | 可选，**可调设置**的声明（见 §3.1）。面板据此画表单，宿主负责存储与下发 |
| \`form\` | 扩展形态（**必须是字符串**，写数字直接拒装）。决定它落在哪一档、能不能被继承；认不出的值按 L3 最保守处理，不拒装 |
| \`overrides\` | 覆写声明（字符串数组）：要接管的内置能力名。去重去空后逐项判，认不出的能力同样按最保守处理 |
| \`ui\` | 自带页面 / 运行方式：\`nav\` 必填，\`page\`（自己的 html）或 \`view\`（声明式）**二选一**。安装时按 \`normalizeUiSpec\` 校验，坏声明直接拒装；完整字段见 \`docs/extension.d.ts\` 的 \`ExtensionUiSpec\` |
| \`sha256\` / \`size\` / \`publishedAt\` | 市场条目用于本地完整性校验；**编辑 usage 后 \`sha256\` 会被宿主置空并标注「${LOCALLY_MODIFIED_LABEL}」** |

**清单不许自带 \`env\` 键**（方案 L：env 由 launcher 注入）。受管块里只允许下面这几个变量名
（个数会随宿主能力增加，以这行为准）：
${ALLOWED_ENV_KEYS.map((k) => `\`${k}\``).join(' / ')}。

其中 \`ROOST_DEPS_DIR\` 是**宿主级共享依赖目录**（数据目录下的 \`deps/\`）。
\`ffmpeg\` 这类体积大、多个扩展都要用的东西装在这里，一份装了全部复用。
**扩展只读它，不要往里写**：安装与校验由宿主的面板接口 \`sharedDeps.install\` 负责，
这样升级/卸载扩展都不会把依赖带走，也不会因为两个扩展各装一份而白占几百 MB。
判定可用性时以**可执行文件在不在**为准（主包可能只是几十 KB 的胶水代码）。

### 3.1 可调设置（\`config\`）

扩展是 MCP server，协议里没有 UI，所以设置只能**宿主代画、代存、代下发**。
在清单里声明字段，面板会渲染表单，值保存在宿主侧，启动时通过环境变量给回扩展：

\`\`\`jsonc
{
  "config": {
    "threshold": { "type": "number", "label": "阈值", "default": 3, "min": 1, "max": 100, "integer": true },
    "region":    { "type": "select", "label": "分区", "options": ["热门", { "value": "anime", "label": "动画" }], "default": "热门" },
    "enabled":   { "type": "boolean", "label": "启用", "default": true },
    "keyword":   { "type": "string", "label": "关键词", "maxLength": 64, "hint": "留空表示不过滤" },
    "apiKey":    { "type": "string", "label": "API Key", "secret": true, "required": true },
    "tags":      { "type": "array", "label": "标签", "items": { "type": "string" }, "maxItems": 8 },
    "advanced":  { "type": "object", "label": "高级", "properties": { "retries": { "type": "number", "default": 2 } } }
  }
}
\`\`\`

| 字段键 | 说明 |
|---|---|
| \`type\` | \`string\` / \`number\` / \`boolean\` / \`select\` / \`array\` / \`object\`。**没有 \`path\` / \`file\`** —— 配置里出现路径等于让面板能指定读写目标 |
| \`label\` / \`hint\` | 面板显示的文字；\`label\` 缺省用字段名 |
| \`default\` | 缺省值，会按类型校验；保存时自动补齐缺的键 |
| \`required\` | 必填。敏感项只在「从未设置过」时算不满足 |
| \`secret\` | **只能用在顶层 \`string\`**：值不进 \`config.json\`，单独存 \`secrets/<id>.config.json\`（0600），面板永远拿不到明文。**不能写 \`default\`** —— 声明会原样回给面板，默认值等于明文下发 |
| \`min\` / \`max\` / \`integer\` | \`number\` 的边界 |
| \`maxLength\` / \`placeholder\` | \`string\` 的长度与占位符（上限 4096） |
| \`options\` | \`select\` 的候选，\`["a"]\` 或 \`[{value,label}]\` 两种写法 |
| \`items\` / \`maxItems\` | \`array\` 的元素类型（仅标量）与条数上限 |
| \`properties\` | \`object\` 的子字段，**嵌套最多 ${MAX_CONFIG_DEPTH} 层**，且子字段不能再标 \`secret\` |

约束：最多 **${MAX_CONFIG_FIELDS}** 个字段（\`object\` 的子字段也计入这个上限）；字段名 \`[a-zA-Z][a-zA-Z0-9_]{0,31}\`；
声明非法时**安装就会被拒**（不会等到面板渲染才发现）。更新扩展时 \`config.json\` 会原样保留，设置不会因为升级而丢。

**扩展怎么读**：

| 变量 | 内容 |
|---|---|
| \`ROOST_EXT_CONFIG\` | 非敏感项的 JSON 字符串（已补齐默认值；没有声明时是 \`{}\`） |
| \`ROOST_EXT_SECRET_<KEY>\` | 敏感项，键名由宿主从字段名生成（\`apiKey\` → \`ROOST_EXT_SECRET_APIKEY\`）。未设置时是**空串**，不是缺键 |

**生效方式**：配置在进程启动时读一次。面板保存后会尝试重建连接；当前受管块是静态挂载的实例，
\`mcpManager\` 治理不到它，所以通常要**重启 DSH**。扩展机制迁到 \`mcpManager.register()\` 之后会自动变成热生效。

## 4. 认证

- 每个扩展一个 Bearer 令牌，明文只在 \`<dataDir>/secrets/<id>.json\`（0600，不进备份包）；
- \`api.clients\` 只存 sha256，面板只显示一次；
- \`extId\` **一律从令牌记录读**，请求体里传了会被忽略并记 warn（来源不可自报）；
- 令牌缺失 / 被吊销 → \`401\` + 宿主审计 \`ext.auth_failed\` → 面板显示「扩展鉴权失败」。

## 5. scope

${V1_SCOPES.map((s) => `- \`${s}\`${SENSITIVE_SCOPES.includes(s) ? '（**敏感**：面板发放要二次确认）' : ''}`).join('\n')}

最小授权默认 \`memory:write\` + \`state:read\`；敏感 scope 需要单独勾选确认。

## 6. 端点

**「状态」列是硬事实，不是进度暗示**：✅ 的才是能用的；⛔ 的当前恒回 \`501 not_implemented\`
（已预留路由与鉴权，只差业务${pendingHooks().length ? `，当前还有 ${pendingHooks().length} 条` : '，**当前一条都没有**'}）；🚫 是**设计上不开放**给扩展的，不会随版本变成可用。

| 方法 | 路径 | scope | 状态 | 说明 |
|---|---|---|---|---|
${rows.map((r) => `| ${r.method} | \`${r.path}\` | ${r.scope === '（任意有效令牌）' ? r.scope : `\`${r.scope}\``} | ${r.ready ? '✅ 可用' : r.off ? '🚫 设计不开放' : '⛔ 501 未接线'} | ${r.note} |`).join('\n')}

${(() => {
        const pending = pendingHooks().length;
        if (!pending)
            return '> 当前没有未接线的端点。第三方可以按此契约开发。';
        return `> 未接线的 ${pending} 条端点已预留路由与鉴权（scope 校验、限频、幂等都在生效），
> 只差业务实现。第三方可以先按此契约开发，但**不要**把它们当成已可用能力。`;
    })()}

### 幂等与限频

- 请求号取请求体 \`requestId\`，缺省取头 \`x-request-id\` → **${IDEMPOTENT_TTL_MS / 3_600_000} 小时**内重复投递不重复执行（内存 LRU ${IDEMPOTENT_MAX} 条），直接回首次结果；通用端点正文优先于请求头，\`POST /v1/turn-request\` 两者都给时必须一致（否则回 \`400\`），并按同一请求号写持久回执（见 [接话判定](接话判定第二波.md)）；
- 每客户端 **${RATE_LIMIT} 次/${WINDOW_MS / 1000} 秒**滑动窗口，超了回 \`429\` + \`retry-after\`；
- 请求体上限 **${MAX_BODY_BYTES / 1024 / 1024} MB**，超过回 \`413\`；
- 幂等短路在限频之前：重复投递不再消耗配额。

## 7. 扩展记忆

每个扩展一个 \`ext-memory/<id>.json\`，**不自动注入**；只有模型主动调 \`ext_memory_search\` 才会读。

命名空间 ACL（默认值，面板可改）：

| 档位 | 可读 | 可写 |
|---|---|---|
${aclRows.join('\n')}

\`private\` 行命中条件：\`kind === 'c2c'\` **且** 档位是 \`owner\` / \`admin\`。
\`all:true\` 只放宽**检索范围**，绝不放宽 ACL —— ACL 是硬上限。

## 8. 常见错误码

| 错误 | 含义 |
|---|---|
${errCodeRows.map(([c, m]) => `| ${c} | ${m} |`).join('\n')}

## 9. 为什么没生效

拒绝可能来自五层，面板「扩展 → 扩展能力分组 → 拒绝诊断」按层显示：

${Object.entries(REJECTION_LAYERS).map(([id, label], i) => `${i + 1}. \`${id}\` —— ${label}`).join('\n')}

## 10. 示例

- \`examples/hello-stdio/\` —— 最小 stdio MCP server（零依赖）
- \`examples/hello-http/\` —— 最小 streamable-http MCP server（零依赖）

两个示例都会被 \`test/ext-examples.test.js\` 真跑：发 \`initialize\` / \`tools/list\` / \`tools/call\`，
断言工具真的能调。

## 11. 面板只读接口：后台任务摘要

面板「群与频道 → 群聊策略 → 所有群默认 → 后台任务」卡读取一条只读接口：

- \`GET /roost/api/tasks\` —— 后台任务委派（\`roost_task\` 子会话）台账摘要。
  - 鉴权：与所有面板接口同口径（宿主 webServer 准入 + 面板栅栏，非主人 403）。
  - **只读**：仅 GET，其它方法 405；不提供任何写操作（派活 / 取消 / 验收都走聊天里的 \`roost_task\` 工具）。
  - 响应：\`{ ok, active, rows }\`。\`active\` 为在跑任务数；\`rows\` 为脱敏摘要数组，
    字段仅 \`id / state / created / endedAt / ms / notice\`（\`notice\` 只含 \`state / attempts\`），
    活跃优先、最多 20 条。
  - **绝不返回**目标（goal）、结果（result）、补充指令、子会话工作目录 / 路径、
    正文、完整 chatId 或用户 openid、群号。需要详情请在聊天里用 \`roost_task status\`（限本人本会话）。
  - 委派运行时未启用 / 不可用时返回 \`{ ok:true, active:0, rows:[] }\`，不报错、不建目录。${extHooksSection()}
`;
}
export function renderDts() {
    return `/**
 * dsh-roost 扩展类型定义
 *
 * 本文件由 \`scripts/build-ext-docs.mjs\` **从源码生成**，不要手改。
 * 源码常量：\`V1_SCOPES\` / \`REJECTION_LAYERS\` / \`EXT_ID_RE\` / \`ALLOWED_ENV_KEYS\`。
 */

/** 扩展 id：小写字母开头，2–32 位，只含 \`a-z0-9-\`。必须等于目录名。 */
export type ExtensionId = string;

/** \`/v1\` 客户端 scope。 */
export type V1Scope =
${V1_SCOPES.map((s) => `  | '${s}'`).join('\n')};

/** 需要单独确认的敏感 scope。 */
export type SensitiveScope =
${SENSITIVE_SCOPES.map((s) => `  | '${s}'`).join('\n')};

/** 拒绝诊断的五层来源。 */
export type RejectionLayer =
${Object.keys(REJECTION_LAYERS).map((s) => `  | '${s}'`).join('\n')};

/** 受管块里允许出现的环境变量名（值由 launcher 注入，清单不许自带 env）。 */
export type ManagedEnvKey =
${ALLOWED_ENV_KEYS.map((s) => `  | '${s}'`).join('\n')};

export interface ExtensionMemoryConfig {
  /** 写入目标命名空间，形如 \`ext:<id>\`。 */
  writeTarget?: string;
  /** 可见性：\`all\` 表示其他档位也能读。 */
  visibility?: 'all' | 'owner' | 'private';
  /** 宿主清空会话 / 全局记忆时的行为。 */
  onClear?: 'keep' | 'clear';
  /** 单命名空间最多保留多少行。 */
  maxRows?: number;
}

/**
 * 一个可调设置字段的声明。面板据此渲染控件，宿主负责存储与下发。
 *
 * 类型对齐 \`src/ext-config.js\` 的 \`CONFIG_TYPES\`：\`string\` / \`number\` /
 * \`boolean\` / \`select\` / \`array\` / \`object\`。没有 \`path\` / \`file\`。
 */
export type ConfigField =
  | {
    type: 'string';
    label?: string;
    hint?: string;
    default?: string;
    required?: boolean;
    /** 值不进 \`config.json\`，单独存 \`secrets/<id>.config.json\`；只能放在顶层。 */
    secret?: boolean;
    maxLength?: number;
    placeholder?: string;
  }
  | {
    type: 'number';
    label?: string;
    hint?: string;
    default?: number;
    required?: boolean;
    min?: number;
    max?: number;
    /** \`true\` 时拒收小数。 */
    integer?: boolean;
  }
  | { type: 'boolean'; label?: string; hint?: string; default?: boolean; required?: boolean }
  | {
    type: 'select';
    label?: string;
    hint?: string;
    default?: string;
    required?: boolean;
    options: (string | { value: string; label?: string })[];
  }
  | {
    type: 'array';
    label?: string;
    hint?: string;
    default?: unknown[];
    required?: boolean;
    items?: { type: 'string' | 'number' | 'boolean' };
    maxItems?: number;
  }
  | {
    type: 'object';
    label?: string;
    hint?: string;
    required?: boolean;
    /** 子字段；嵌套最多 ${MAX_CONFIG_DEPTH} 层，且不能标 \`secret\`。 */
    properties: Record<string, ConfigField>;
  };

/**
 * 扩展自带页面 / 运行方式的声明（清单里的 \`ui\` 段，安装时按 \`normalizeUiSpec\` 校验）。
 *
 * 两种运行方式：
 *   · \`mcp\`（默认）—— 扩展是独立子进程，面板动作进队列，扩展自己来取；
 *   · \`inprocess\` —— 扩展提供 \`.mjs\`，宿主 \`import()\` 后直接调函数。
 *
 * 页面只有两种来源：自己写的 \`.html\`（\`page\`，iframe 加载），或声明式
 * \`view\`（宿主读扩展目录里的 JSON，按 \`fields\` 白名单渲染）。
 * **扩展拿不到样式与脚本控制权**：面板里能改人格、能读全部记忆，不能让扩展往里塞代码。
 */
export interface ExtensionUiSpec {
  /** 必填：导航里的页名（≤ 12 字）与分组。分组不写默认 \`mods\`；也可写中文（人设 / 表达 / 群聊 / 能力 / 扩展 / 系统）。 */
  nav: { label: string; group?: string };
  /** 扩展目录内的 \`.html\` / \`.htm\` 相对路径（不许绝对路径或 \`..\`）。 */
  page?: string;
  /** 默认 \`mcp\`。 */
  runtime?: 'mcp' | 'inprocess';
  /** \`runtime: 'inprocess'\` 时必填：入口 \`.js\` / \`.mjs\`（扩展目录内相对路径）。 */
  entry?: string;
  /**
   * \`inprocess\` 的权限声明。**有没有这个字段本身就是契约**：不写 = 存量扩展，
   * 宿主按全量旧行为跑；写了就只按声明的放行。未知权限名直接拒装。
   */
  permissions?: string[];
  /** 声明式页面：与 \`page\` 二选一（都没有则安装被拒）。 */
  view?: {
    /** 排版形态。扩展能控制的只有「这一页长什么样」，不是执行能力。 */
    kind: ${UI_KINDS.map((k) => `'${k}'`).join(' | ')};
    /** 缺省用 \`nav.label\`。 */
    title?: string;
    /** 数据多久算「旧」（秒）；面板据此把更新时间标灰。0 = 不提示。 */
    staleSec?: number;
    /** 数据文件：扩展目录内的相对路径（不许绝对路径或 \`..\`）。 */
    source: { file: string };
    /** 最多 ${MAX_UI_FIELDS} 个；**没声明的字段一个都不会给前端**。 */
    fields?: Array<string | {
      /** 字母开头，只含字母数字 \`_ . -\`，最多 40 位；\`__proto__\` / \`constructor\` / \`prototype\` 是保留字。 */
      key: string;
      label?: string;
      type?: 'text' | 'number' | 'url' | 'time' | 'tag' | 'image' | 'progress';
    }>;
  };
  /**
   * 设置表单：\`true\` = 显示 \`config\` 里的全部设置项；数组 = 只显示这几项；
   * \`{ keys, title }\` = 带小标题。只是**声明**，读写仍走宿主已有的配置接口。
   */
  form?: boolean | string[] | { keys?: string[]; title?: string };
  /** 页面按钮，最多 ${MAX_UI_ACTIONS} 个。点了进队列，宿主不替扩展执行。 */
  actions?: Array<string | { id: string; label: string; confirm?: boolean }>;
  /** 聊天内命令，最多 ${MAX_CHAT_COMMANDS} 条；只能转调已声明的 \`actions\`。 */
  commands?: Array<{
    name: string;
    action: string;
    desc: string;
    aliases?: string[];
    admin?: boolean;
    ownerOnly?: boolean;
  }>;
}

export interface ExtensionManifest {
  /** 固定 \`1\`。 */
  api?: 1;
  /** 固定 \`dsh-extension\`（框架插件不带这个值）。 */
  kind?: 'dsh-extension';
  /** 必须等于目录名，正则 \`${EXT_ID_RE.source}\`。 */
  id: ExtensionId;
  /** 必须等于 \`id\`：工具名 / section 名 / 组名全由 id 推导。 */
  serverName: ExtensionId;
  name: string;
  description: string;
  /** 可选，覆盖自动生成的能力说明（上限 ${USAGE_CHAR_LIMIT} 字）。 */
  usage?: string;
  transport: 'stdio' | 'streamable-http';
  /** stdio 必填。 */
  command?: string;
  args?: string[];
  /** streamable-http 必填，且只认回环地址。 */
  url?: string;
  /** 只管 QQ 会话的工具可见性；独立会话工具全见。 */
  mounts?: string[];
  memory?: ExtensionMemoryConfig;
  /**
   * 可调设置声明：字段名 → 声明。最多 ${MAX_CONFIG_FIELDS} 个字段。
   * 面板会画表单，值存宿主侧，启动时通过 \`ROOST_EXT_CONFIG\` /
   * \`ROOST_EXT_SECRET_<KEY>\` 下发。
   */
  config?: Record<string, ConfigField>;
  /**
   * 扩展要用的权限（\`/v1\` 的 scope）。**不写 = 只有 \`memory:write\` + \`state:read\`**。
   * 敏感项（\`say:write\` / \`proactive:write\` / \`message:write\` 等）安装时需主人二次确认；
   * 未知项直接拒装。合法值见 \`V1Scope\`。
   */
  scopes?: V1Scope[];
  /**
   * 扩展形态。必须是字符串（写数字直接拒装）。决定它落在哪一档、能不能被继承；
   * 认不出的值**不拒装**，由 \`ext-tier\` 按 L3 最保守处理并在安装确认里说明。
   */
  form?: string;
  /**
   * 覆写声明：要接管的内置能力名（字符串数组）。元素会去重、去空、trim
   * （与 \`ext-tier\` 的 \`listOf\` 同一口径）；认不出的能力同样按最保守处理。
   */
  overrides?: string[];
  /** 自带页面 / 运行方式。安装时按 \`normalizeUiSpec\` 校验，坏声明直接拒装。 */
  ui?: ExtensionUiSpec;
  /** 市场元数据：本地完整性校验用。 */
  sha256?: string | null;
  size?: number;
  publishedAt?: string;
  /** \`true\` 表示被本地改过，不再参与更新校验。 */
  locallyModified?: boolean;
}

export interface V1ErrorBody {
  ok: false;
  error: string;
  message?: string;
}

export interface WhoAmI {
  ok: true;
  id: string;
  name: string;
  scopes: V1Scope[];
  /** 扩展令牌才有；面板发放的客户端为 \`null\`。 */
  extId: string | null;
}${extHooksDts()}
`;
}
/** 事件钩子类型（extension.d.ts 末尾）：白名单与超时引用源码常量，字段对齐 ext-api-hooks.ts。 */
function extHooksDts() {
    return `\n\n/**
 * 扩展事件钩子名（白名单，来自源码 \`EXT_EVENT_HOOKS\`）。
 *
 * 仅 \`runtime: 'inprocess'\` 且宿主传入注册表时，\`createActions()\` 的参数里才有
 * \`hooks?: ExtHooksApi\`；MCP/stdio、worker、脚本形态不注入，旧宿主也不传，
 * 扩展写法必须守卫：\`hooks?.on?.('group/decide', …)\`。
 */
export type ExtEventHookName =
${EXT_EVENT_HOOKS.map((h) => `  | '${h}'`).join('\n')};

export interface GroupDecideDecision {
  reply: boolean;
  mode: string;
  reason: string;
  [key: string]: any;
}

export interface GroupDecideInfo {
  chatId: string;
  kind: string;
  tier: string;
  chance: number;
  policy: any;
  scene: any;
  evt?: any;
  now?: number;
}

/**
 * \`group/decide\` 钩子回调：**必须同步**执行（写 \`async\` 返回 Promise 不会被等待，
 * fail-open 忽略并保持原判定）；返回对象会合并进判定，\`{ reply: false }\` 否决本轮回复，
 * 返回 \`undefined\` 不改判定。单钩子执行超过 ${EXT_HOOK_TIMEOUT_MS}ms 丢弃本次改写。
 */
export type GroupDecideHook = (
  decision: GroupDecideDecision,
  info: GroupDecideInfo,
) => Partial<GroupDecideDecision> | GroupDecideDecision | void;

export interface ExtHooksOnResult {
  ok: boolean;
  id?: string;
  token?: number;
  reason?: string;
  /** 只撤本次那一次注册（按 token），不会误删同 id 的较新注册。 */
  off?: () => void;
}

/**
 * \`createActions({ hooks })\` 的最小钩子 API（仅 inprocess 且宿主传注册表时注入）。
 * 同扩展 id 重复注册同名钩子 = 替换；\`off\` 只撤本次注册；随停用 / 卸载 / 重载
 * / 动作表重建由宿主自动反注册。
 */
export interface ExtHooksApi {
  on(name: ExtEventHookName, fn: GroupDecideHook): ExtHooksOnResult;
}`;
}
/**
 * 写两份文档。`--check` 用 `checkDocs()`，不写盘。
 */
export function buildDocs({ version = '' } = {}) {
    return [
        { name: API_DOC, text: renderApiMd({ version }) },
        { name: DTS_DOC, text: renderDts() },
    ];
}
export function writeDocs({ docsDir, version = '' } = {}) {
    const out = [];
    for (const d of buildDocs({ version })) {
        const file = join(docsDir, d.name);
        // 原子写：中断时不会留下一份半截 API.md（与 ext-patch / ext-memory-store 同一口径）。
        writeFileAtomic(file, d.text);
        out.push(file);
    }
    return out;
}
/** 返回与磁盘不一致的文件名列表；空 = 一致。 */
export function checkDocs({ docsDir, version = '' } = {}) {
    const bad = [];
    for (const d of buildDocs({ version })) {
        const file = join(docsDir, d.name);
        let cur = '';
        try {
            cur = fs.readFileSync(file, 'utf8');
        }
        catch { /* 缺失 */ }
        if (cur !== d.text)
            bad.push(d.name);
    }
    return bad;
}
export { MANIFEST_FILE, SOURCE_FILE };
