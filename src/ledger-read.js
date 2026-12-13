/**
 * 账本只读视图
 * ============
 *
 * 给 `chat_look` 工具用：让模型按需翻「谁在哪个群说过什么」。
 *
 * ## 为什么直接开库，不走 HTTP
 *
 * ai-chat 暴露的五条路由里没有「按会话取最近 N 条」和「列活跃会话」
 * （`/r/context` 只吃 `aroundId`）。为两个只读查询新开路由，还得跟着
 * ai-chat 一起发版，不如直接开库。
 *
 * ## 为什么只读
 *
 * `ledger.append()` 是框架的私有路径（插件拿到的是 `readOnlyLedger`）。
 * 这里再开一个读写连接，等于把那条边界又破一次——所以 `readOnly: true`，
 * 而且只 SELECT。
 *
 * ## 两个库不在同一个目录
 *
 *   journal.sqlite  →  dataDir()（默认 `~/.dsh/dsh-roost/`）
 *   events.db       →  `<roost 安装目录>/data/bots/<botId>/events.db`
 *
 * 这个文件只管后者。找不到库就返回空，不抛错——工具是增强，
 * 不能因为账本没开就让整轮对话挂掉。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
/** 与 `config.js` 的 `dataDir()` 保持一致，但不建目录（只读工具不该写盘） */
function dataDir() {
    return process.env.DSH_ROOST_DATA || join(homedir(), '.dsh', 'dsh-roost');
}
/**
 * 找账本文件 + 它的 botId + 框架根目录。
 *
 * botId 不写在配置里——`setup.js:364` 列 `data/bots/` 时就是按目录名认的，
 * 而且把 `main` 排在最前。这里照同一个规则，免得两处判断不一致。
 *
 * **为什么要把 botId 一起返回**：`events_timeline` 索引的前缀是
 * `(bot_id, chat_id, ...)`（`events-schema.js:45`）。`chat_look` 是用户手动
 * 触发、一次扫全表无所谓；但「缺口补齐」每轮 @ 都要跑一次，不带 bot_id
 * 就是每轮全表扫描。目录名本来就是 botId，顺手带出去零成本。
 *
 * `base` 一起带出去是为了读同目录下的 `config/bots/<botId>.json`（命令前缀），
 * 别让调用方再把这份路径拼接逻辑抄一遍。
 *
 * @param {object} o
 * @param {string} o.roostDir 框架安装目录（`cfg.setup.roostDir`）
 * @returns {{file:string, botId:string, base:string}} 找不到时 file/botId 是空串
 */
export function resolveLedger({ roostDir = '' } = {}) {
    const base = String(roostDir || '').trim() || join(dataDir(), 'roost');
    const bots = join(base, 'data', 'bots');
    try {
        if (!existsSync(bots))
            return { file: '', botId: '', base };
        const ids = readdirSync(bots);
        if (!ids.length)
            return { file: '', botId: '', base };
        const id = ids.includes('main') ? 'main' : ids.slice().sort()[0];
        const file = join(bots, id, 'events.db');
        return existsSync(file) ? { file, botId: id, base } : { file: '', botId: '', base };
    }
    catch {
        return { file: '', botId: '', base };
    }
}
/**
 * 只要路径。保留这个导出是因为 `chat_look` 的错误文案和面板都用它，
 * 改成返回对象会牵连一串调用方。
 *
 * @param {object} o
 * @param {string} o.roostDir 框架安装目录（`cfg.setup.roostDir`）
 * @returns {string} 账本路径，找不到返回空串
 */
export function resolveLedgerFile({ roostDir = '' } = {}) {
    return resolveLedger({ roostDir }).file;
}
/**
 * 洗一遍正文。
 *
 * 实测账本 `content` 里有两类脏东西：
 *   · 表情是 `<faceType=1,faceId="124",ext="...">`（全库唯一带尖括号的形态）
 *   · 纯图/纯 @ 的 `content` 是空串（29/447），内容在 `payload` 里
 *
 * **不要按 `<@...>` 去洗**：@ 在入库前就被 `message.js` 的 `stripMention()`
 * 剥掉了，账本列里根本没有，写了是空转。
 */
function textOf(row) {
    const raw = String(row?.content ?? '');
    // 表情标记连内容一起去掉：ext 里是 base64，模型看了只会更困惑
    let t = raw.replace(/<faceType=[^>]*>/g, '').trim();
    if (!t && raw)
        t = '（表情）';
    if (t)
        return t;
    // 只有空正文时才解析 payload（6.5% 的行），别为常态付这个成本
    try {
        const p = JSON.parse(String(row?.payload ?? '{}'));
        if (Array.isArray(p?.attachments) && p.attachments.length)
            return '（图片/文件）';
        if (Array.isArray(p?.mentions) && p.mentions.length)
            return '（@某人）';
    }
    catch { }
    return '（空）';
}
function hhmm(at) {
    const d = new Date(Number(at) || 0);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}`;
}
/**
 * 历史出口（`/v1/history`、脚本 `api.history`）能裁剪的四段。
 *
 * `id` / `at` / `chatId` **不在这里**：它们是游标与定位用的骨架，任何一份
 * 返回都必须有，裁掉就没法翻页、也没法 `around`。所以「省 token」只能省
 * 正文 / 发送人 / 时间 / 附件这四样。
 */
export const HISTORY_INCLUDE = Object.freeze(['time', 'sender', 'text', 'attachments']);
/** 只有这两种协议才算「能给出地址」；`file://`、盘符、UNC 一律不出现（见 `attachmentsOfRow`）。 */
const HTTP_URL = /^https?:\/\//i;
/**
 * 附件 → **只含类型与描述**的清单。
 *
 * 这是本模块唯一一处「把账本原始载荷交出去」的地方，所以规则写死在这里：
 *
 *   · **不给二进制**。`payload.attachments[].data` / `base64` 这类字段一律不读，
 *     也不做「顺手转一下」——历史是「知道发生过什么」，不是「拿到原始文件」；
 *   · **不给本地绝对路径**。账本的 `media` 列存的是 `ledger-media/` 下的相对
 *     路径（那是给面板取图用的），拼出来就是用户机器上的真实目录；
 *     `payload` 里也可能带 `path` / `localPath`。两者都只用来生成一句描述；
 *   · `url` 只保留 http(s)。QQ 的下载地址带 rkey、会过期，但它是**远端**地址，
 *     给出去不泄漏本机文件系统；其余形式（含 `C:\…`、`\\server\…`、`file://`）
 *     一律丢掉，宁可少一个字段。
 *
 * @param {any} row 账本原始行（要 `payload` / `media` 两列，缺了当没有）
 * @returns {Array<{kind:string, desc:string, url?:string}>}
 */
export function attachmentsOfRow(row) {
    const out = [];
    const push = (kind, desc, url) => {
        const one = { kind, desc };
        const u = String(url ?? '').trim();
        if (HTTP_URL.test(u))
            one.url = u;
        out.push(one);
    };
    /**
     * 先看 `payload.attachments`：它是**入站时**的原始结构，带 `asrText` /
     * `filename` / `size`，描述最准。`media` 只是图片留档（`ledger.saveImages`
     * 默认还关着），两者同时存在时以 payload 为准，免得同一张图出现两条。
     */
    let payload = null;
    try {
        payload = JSON.parse(String(row?.payload ?? '{}'));
    }
    catch {
        payload = null;
    }
    const list = Array.isArray(payload?.attachments) ? payload.attachments : [];
    for (const a of list) {
        if (!a || typeof a !== 'object')
            continue;
        const type = String(a.type ?? '').trim() || 'unknown';
        if (type === 'image') {
            const w = Number(a.width) || 0;
            const h = Number(a.height) || 0;
            const size = Number(a.size) || 0;
            push('image', `图片${w && h ? ` ${w}×${h}` : ''}${size ? ` ${Math.round(size / 1024)}KB` : ''}`, a.url);
            continue;
        }
        if (type === 'voice') {
            /** 转写成功时正文就是它说的话，描述里只补一句「语音」 */
            const asr = String(a.asrText ?? '').trim();
            push('voice', asr ? `语音（转写：${asr.slice(0, 80)}）` : '语音（未转写）', a.url);
            continue;
        }
        if (type === 'video') {
            push('video', '视频', a.url);
            continue;
        }
        if (type === 'file') {
            const name = String(a.filename ?? '').trim() || '未命名';
            const size = Number(a.size) || 0;
            push('file', `文件：${name.slice(0, 60)}${size ? `（${Math.round(size / 1024)}KB）` : ''}`, a.url);
            continue;
        }
        /** 认不出的类型照实说类型名，不臆测成图片 */
        push(type, `附件：${type}`, a.url);
    }
    /** 合并转发 / 卡片在 `elements` 里，和 `attachments` 是两处 */
    for (const el of Array.isArray(payload?.elements) ? payload.elements : []) {
        if (!el || typeof el !== 'object')
            continue;
        if (el.type === 'chatRecord') {
            push('record', '合并转发');
        }
        else if (el.type === 'ark') {
            const title = String(el?.ark?.title ?? '').trim();
            push('card', `卡片：${title.slice(0, 60) || '无标题'}`);
        }
    }
    /**
     * 没有 payload 附件时才看 `media`：它只有图片留档，且**只有相对路径**——
     * 描述里一个字都不带路径，只报尺寸。
     */
    if (!out.length && String(row?.media ?? '').trim()) {
        try {
            const media = JSON.parse(String(row.media));
            for (const m of Array.isArray(media) ? media : []) {
                const w = Number(m?.w) || 0;
                const h = Number(m?.h) || 0;
                const size = Number(m?.size) || 0;
                push('image', `图片${w && h ? ` ${w}×${h}` : ''}${size ? ` ${Math.round(size / 1024)}KB` : ''}`);
            }
        }
        catch { /* 坏 JSON 当没有留档 */ }
    }
    return out;
}
/**
 * 一条账本行 → 历史出口的行。
 *
 * 三个字段（`id` / `at` / `chatId`）**恒定出现**，其余按 `include` 裁：
 * 扩展想省 token 时可以只要「谁、什么时候」，把正文与附件都关掉。
 *
 * `sender.isOwner` 的判据是「**主人这一侧**」，不是「人类主人」：
 * 账本里她自己发的行 `user_id` 是空串、`plugin='host'`，不给一个标记的话
 * 调用方会把它当成「某个没有昵称的群友」。所以两条都算 `isOwner`：
 *   · `plugin='host'`（她自己的话，与 `chat_look` 的 `self` 同判据）；
 *   · `user_id` 等于宿主解析出的主人 openid。
 * 群友一律 `false`。真值来源由调用方传进来（`ownerId`），本模块不读配置。
 */
export function historyRowOf(row, { include = null, ownerId = '' } = {}) {
    const inc = Array.isArray(include) && include.length ? include : ['text', 'sender', 'time'];
    const has = (k) => inc.includes(k);
    const owner = String(ownerId ?? '').trim();
    const uid = String(row?.user_id ?? '').trim();
    const self = String(row?.plugin ?? '') === 'host';
    const out = {
        id: String(row?.id ?? ''),
        at: Number(row?.at) || 0,
        chatId: String(row?.chat_id ?? ''),
    };
    if (has('time'))
        out.time = hhmm(row?.at);
    if (has('sender')) {
        out.sender = {
            id: uid,
            name: String(row?.user_name ?? '').trim(),
            isOwner: self || Boolean(owner && uid === owner),
        };
    }
    if (has('text'))
        out.text = textOf(row);
    if (has('attachments'))
        out.attachments = attachmentsOfRow(row);
    return out;
}
/**
 * 把关键词里的 `LIKE` 通配符转义掉。
 *
 * `%` / `_` 是 LIKE 的通配符，用户搜「100%」不转义就是「100 + 任意后缀」，
 * 结果多出一堆不相关的行，而且看起来像「检索坏了」。`\` 自己也要先转，
 * 否则 `\%` 会被拼成 `\\%`。
 */
function likeEscape(q) {
    return String(q ?? '').replace(/[\\%_]/g, (c) => `\\${c}`);
}
/**
 * 一条命令发出去、插件多久之内回话算「被它触发的」。
 *
 * 取 20 秒：菜单、骰子这类都是秒回；`ai-chat` 那种慢的走 host 协议，
 * 本来就不在下表的剔除范围里。窗口再放大只会把「插件主动推送恰好撞上
 * 某人发言」误判成触发。
 */
const TRIGGER_WINDOW_MS = 20000;
/**
 * 一行账本能当上下文吗：`'in'` 真人说的 / `'self'` 她自己说的 / `'other'` 其余。
 *
 * **两处共用**：缺口补齐（`gap`）和 `chat_look` 翻记录（`recent`）。
 * 以前只有前者过滤，结果是两条路给模型看到的世界不一样——同一段聊天，
 * 补齐块里干净，翻记录里混着菜单和别的插件的回复，模型对「刚才谁说了什么」
 * 会得出两种结论。判据只维护这一份。
 *
 * 账本里同一个群混着四类行，只有前两类能当上下文：
 *
 *   ① **真人从 QQ 说的**：`source='gateway'` / `'webhook'`。
 *      别的入口写进来的不算——`mock` / `dev` 是面板和命令行注入，
 *      `import` 是补录，都不是「刚才群里有人这么说」。
 *   ② **自有协议说的**：`plugin='host'`（`source` 也是 `'host'`）。
 *      看着像「她自己的话」，所以才要能看见——但只认这一条路径。
 *
 * 其余一律 `'other'`：
 *   · `source='plugin'` —— 框架其他插件（echo、ai-chat、菜单…）发的。
 *     群里有人触发了别的插件，那句回复**不是她说的**，进来会被模型
 *     当成「你」或者「群友」，两种都错；
 *   · `source='onebot'` —— OneBot 客户端代发，同样不是自有协议；
 *   · `source='api'` —— 框架内部直连兜底，不属于任何一条对外路径；
 *   · `source=''` 且没有 `user_name` —— 老路径 / 框架菜单 / 更早的插件消息。
 *     v4 注释写明「空串表示不知道，不代表入站」，不知道就不当上下文。
 *
 * 多插件合并的出站（`plugin='host,echo'`）也是 `'other'`：正文是几段拼起来的，
 * 留下就等于把别人的话算到她头上。宁可少一句自己的话——但它含 `host`，
 * 说明这条消息她也回了，所以**不构成「只触发了别的插件」**（见 `isPluginReply`）。
 *
 * 老库降级（列是后来才加的）：
 *   · 只有 `plugin`（v3）：认 `plugin='host'` 和「`plugin` 空且有 `user_name`」；
 *   · 连 `plugin` 都没有（v1/v2）：只剩 `user_name` 能判，**出站全部 `'other'`**。
 *     宁可这一版看不见「自己说过什么」，也不把别的插件的回复冒充成她的话。
 *     这种库只可能是升级前的尾巴，账本滚动删除后会自然消失。
 *
 * @param {any} r 账本原始行
 * @param {{plugin:boolean, source:boolean}} out 老库缺哪些列
 * @returns {'in'|'self'|'other'}
 */
function classifyRow(r, out) {
    const plugin = String(r?.plugin ?? '');
    const source = String(r?.source ?? '');
    const name = String(r?.user_name ?? '').trim();
    if (!out.plugin)
        return name ? 'in' : 'other';
    if (plugin === 'host')
        return 'self';
    if (plugin)
        return 'other';
    if (!out.source)
        return name ? 'in' : 'other';
    if (source === 'gateway' || source === 'webhook')
        return 'in';
    /** `source` 空 + 有名字 = 早于 v4 的入站（老库里入站的 source 是空串） */
    return source === '' && name ? 'in' : 'other';
}
/**
 * 这行是「别的插件在回话」吗——命令剔除要用的参照。
 *
 * 要求 `plugin` 非空且**不含 `host`**：`host,echo` 合并出站说明她也回了，
 * 那条命令不该被当成「只给别的插件的指令」。
 */
function isPluginReply(r) {
    const plugin = String(r?.plugin ?? '');
    if (!plugin)
        return false;
    return !plugin.split(',').some((p) => p.trim() === 'host');
}
/**
 * 命令前缀。
 *
 * 只从框架配置读（`config/bots/<botId>.json` 的 `commandPrefix`），
 * 默认 `/`。读不到就降级成 `/`——这个值是**唯一的兜底**，不能空：
 * 空串会让 `startsWith('')` 恒真，把所有真人消息都判成命令。
 *
 * 不跟着热更新：一个进程生命周期内读一次。前缀改动本来就要重启框架才生效，
 * 这里跟着重启走不会不一致。
 *
 * @param {string} base 框架安装目录
 * @param {string} id botId（`data/bots/` 的目录名，也是配置文件名）
 */
function commandPrefixOf(base, id) {
    try {
        const c = JSON.parse(readFileSync(join(base, 'config', 'bots', `${id}.json`), 'utf8'));
        const p = String(c?.commandPrefix ?? '').trim();
        return p || '/';
    }
    catch {
        return '/';
    }
}
/**
 * 白名单 + 命令剔除，**按正序**（老的在前）处理。
 *
 * 命令剔除的判据：这条入站以命令前缀开头，且它**确实被别的插件回过**——
 * 两种证据，优先用前者：
 *
 *   ① **精确**（账本 v5 起）：别家插件的出站行 `reply_to` 等于这条命令的
 *      `msg_id`。这是「谁答了谁」的硬链接，不依赖时间先后；
 *   ② **相邻**（老行没有 `reply_to` 时的退路）：紧邻的下一条是别的插件的
 *      回复，且时间差在 `TRIGGER_WINDOW_MS` 内。
 *
 * 只在**没有精确证据**时才靠相邻猜，而且下一条若自己带着 `reply_to`，
 * 说明它回的是别的消息（AI 慢回复中间插进别人发言，正是当初猜错的场景），
 * 这时相邻证据不成立。
 *
 * 为什么只剔命令：`/help`、`/roll` 这种在群里不是对话内容，剔掉零损失；
 * 而普通聊天哪怕顺带被别的插件回了一句，那句话仍然是群友说的，剔掉反而
 * 破坏上下文。真实账本里就有这种例子——`ai-chat` 慢回复紧跟在一条无关
 * 发言后面，只按「紧邻」判会把那条说话带走。
 *
 * 判不清一律**留**：命令后面跟的是真人发言 / 系统事件 / 超出窗口，都不剔。
 *
 * @param {any[]} rows 正序原始行（同一会话）
 * @param {{plugin:boolean, source:boolean}} out 老库缺哪些列
 * @param {string} prefix 命令前缀（保证非空）
 * @param {boolean} [withLink] 行里带不带 `msg_id` / `reply_to`
 */
function pickContextRows(rows, out, prefix, withLink = false) {
    /** 别的插件精确回过的消息（官方 `msg_id`），一次扫完，别在循环里找 */
    const answered = new Set();
    if (withLink) {
        for (const r of rows) {
            if (!isPluginReply(r))
                continue;
            const to = String(r.reply_to ?? '').trim();
            if (to)
                answered.add(to);
        }
    }
    const keep = [];
    for (let i = 0; i < rows.length; i += 1) {
        const r = rows[i];
        const cls = classifyRow(r, out);
        if (cls === 'other')
            continue;
        if (cls === 'in' && String(r.content ?? '').startsWith(prefix) && triggeredByPlugin(rows, i, answered, withLink)) {
            continue;
        }
        keep.push(r);
    }
    return keep;
}
/**
 * 这条命令是不是「发出去就是给别的插件用的」。
 *
 * @param {any[]} rows 正序原始行
 * @param {number} i 命令所在下标
 * @param {Set<string>} answered 被别的插件精确回过的 `msg_id`
 * @param {boolean} withLink 行里带不带 `reply_to`
 */
function triggeredByPlugin(rows, i, answered, withLink) {
    /**
     * 老库没有 msg_id / reply_to，无从判断「下一条回的是不是这一条」；
     * 这时宁可把命令留在上下文里，也不能按相邻猜把并发的真人发言剔掉
     * （发版前审查发现：`reply_to` 守卫在无列时被跳过，误删并发命令）。
     */
    if (!withLink)
        return false;
    const r = rows[i];
    const id = String(r.msg_id ?? '').trim();
    if (id && answered.has(id))
        return true;
    const next = rows[i + 1];
    if (!next || !isPluginReply(next))
        return false;
    if (Number(next.at) - Number(r.at) > TRIGGER_WINDOW_MS)
        return false;
    /**
     * 下一行自己带着「回谁」，说明它答的是另一条——相邻只是巧合。
     * 没有 `reply_to` 列的老库只能跳过这条判断。
     */
    if (withLink && String(next.reply_to ?? '').trim())
        return false;
    return true;
}
/**
 * @param {object} o
 * @param {() => string} o.roostDirOf 取框架安装目录（活引用，改配置不重启）
 * @param {(msg:string)=>void} [o.log]
 */
export function createLedgerReader({ roostDirOf = () => '', log = () => { } } = {}) {
    let db = null;
    let file = '';
    /** 目录名就是 botId，`events_timeline` 索引的前缀（见 `resolveLedger`） */
    let botId = '';
    let broken = false;
    /** 老库可能没有引用两列；判一次缓存住，别每轮都跑 PRAGMA */
    let refCols = null;
    /** 出站判据要用的 `plugin` / `source` 也是后来才加的列，同样判一次 */
    let outCols = null;
    /**
     * `msg_id` 从 v1 就有，但 `reply_to` 是账本 v5 才加的。两者都在才能做
     * 「哪条命令被别的插件回过」的精确对账，缺一列退回相邻猜。
     *
     * `null` = 还没判；判过就缓存（每轮都 PRAGMA 不值当）。
     */
    let linkCols = null;
    /**
     * `msg_id`（官方消息 ID）判一次缓存住。
     *
     * 撤回要用它，但**只有真的存在才能拼进 SELECT**：`recent()` 有些调用方跑在
     * 「极简假库」上（`revocation.test.js` 只建了读正文必需的列），多查一列就是
     * `no such column`，会被下面的 catch 吞成空数组——表现为 `chat_look` 突然
     * 什么都查不到。`null` = 还没判。
     */
    let msgIdCol = null;
    /** `media`（v6）判一次缓存住，见 `hasMediaCol()` */
    let mediaCol = null;
    /** 命令前缀，`open()` 时从框架配置读一次（默认 `/`） */
    let prefix = '/';
    /**
     * `quoted` / `ref_msg_idx` 是账本 v3 才有的列。
     *
     * 直接写进 SELECT 的话，老 `events.db` 会抛 `no such column`，被下面
     * `recent()` 的 catch 吞成 `return []` —— 表现为 `chat_look` 突然
     * 一条都查不到，而且没有任何报错。照 `journal.js:298` 的先例按列判。
     */
    function hasRefCols() {
        const d = open();
        if (!d)
            return false;
        if (refCols !== null)
            return refCols;
        try {
            const cols = new Set(d.prepare('PRAGMA table_info(events)').all().map((c) => c.name));
            refCols = cols.has('quoted') && cols.has('ref_msg_idx');
        }
        catch {
            refCols = false;
        }
        return refCols;
    }
    /**
     * `plugin`（v3）/ `source`（v4）是后加的列，老库没有。
     *
     * 它们决定「这条是不是机器人自己发的」：出站的 `plugin` 非空
     * （`host` / `ai-chat` …），`source` 是 `plugin`/`host`/`onebot`。
     * 老库退回「`user_name` 为空即出站」——`outbound.js` 写死
     * `userId:''`、`userName:''`，这条退路对老数据同样成立。
     */
    /**
     * `msg_id` 有没有这一列。撤回（`msg.retract`）要的是官方消息 ID，
     * 而 `recent()` 的调用方里有一部分跑在「极简假库」上，所以不能无条件拼。
     */
    function hasMsgIdCol() {
        const d = open();
        if (!d)
            return false;
        if (msgIdCol !== null)
            return msgIdCol;
        try {
            const cols = new Set(d.prepare('PRAGMA table_info(events)').all().map((c) => c.name));
            msgIdCol = cols.has('msg_id');
        }
        catch {
            msgIdCol = false;
        }
        return msgIdCol;
    }
    function hasOutCols() {
        const d = open();
        if (!d)
            return { plugin: false, source: false };
        if (outCols !== null)
            return outCols;
        try {
            const cols = new Set(d.prepare('PRAGMA table_info(events)').all().map((c) => c.name));
            outCols = { plugin: cols.has('plugin'), source: cols.has('source') };
        }
        catch {
            outCols = { plugin: false, source: false };
        }
        return outCols;
    }
    /**
     * `media`（账本 v6 的图片留档）在不在。
     *
     * 和历史出口的其它列一样**必须按列判**：老库没有这一列，直接拼进 SELECT
     * 会抛 `no such column`，被 catch 吞成空数组——表现成「历史永远是空的」，
     * 而调用方会把它当成「这段真的没消息」。
     */
    function hasMediaCol() {
        const d = open();
        if (!d)
            return false;
        if (mediaCol !== null)
            return mediaCol;
        try {
            const cols = new Set(d.prepare('PRAGMA table_info(events)').all().map((c) => c.name));
            mediaCol = cols.has('media');
        }
        catch {
            mediaCol = false;
        }
        return mediaCol;
    }
    /**
     * `msg_id` / `reply_to` 都在，才能把「别家插件的出站」精确对到它回复的那条。
     *
     * `reply_to` 是账本 v5 才加的（框架 `feat/ledger-reply-link`），此前只有
     * 相邻关系可猜。极简假库（`revocation.test.js`）连 `msg_id` 都没有，
     * 所以按列判、缺了就走相邻退路，别硬查。
     */
    function hasLinkCols() {
        const d = open();
        if (!d)
            return false;
        if (linkCols !== null)
            return linkCols;
        try {
            const cols = new Set(d.prepare('PRAGMA table_info(events)').all().map((c) => c.name));
            linkCols = cols.has('msg_id') && cols.has('reply_to');
        }
        catch {
            linkCols = false;
        }
        return linkCols;
    }
    function open() {
        if (db || broken)
            return db;
        const found = resolveLedger({ roostDir: roostDirOf() });
        file = found.file;
        botId = found.botId;
        /** 命令前缀跟着库一起定：`/help` 这类消息要不要剔，全看它 */
        prefix = commandPrefixOf(found.base, botId);
        if (!file) {
            broken = true;
            return null;
        }
        const sqlite = process.getBuiltinModule?.('node:sqlite');
        if (!sqlite?.DatabaseSync) {
            broken = true;
            return null;
        }
        try {
            /**
             * 只读打开 WAL 库：真机实测可行（框架进程正持有 WAL，这边照样能读）。
             * 打不开就永久标记 broken——每轮都重试只会每轮都打一条 warn。
             */
            db = new sqlite.DatabaseSync(file, { readOnly: true });
        }
        catch (e) {
            broken = true;
            log(`账本打不开（${file}）：${e.message}`);
            db = null;
        }
        return db;
    }
    /**
     * 取一段「能给模型看」的账本：按 seq 倒序多取，逐行判来源 / 剔命令，
     * 凑够 `limit` 条或翻到账本开头为止。`recent()` 和 `gap()` 共用。
     *
     * **为什么不能把过滤全塞进 SQL**：命令剔除要看「这条命令是不是被别的插件
     * 回过」——精确判据是别家出站行的 `reply_to`，那一行本身会被白名单剔掉；
     * 老库的退路还要看「紧邻的下一条」，同样依赖被剔掉的行。判据没了，功能
     * 就成了摆设。所以 SQL 只做跟关联无关的粗筛（`time_basis` /
     * `kind != 'notice'`），来源判定和命令剔除都在 `pickContextRows()` 里按正序做。
     *
     * `kind != 'notice'` 必须在 SQL 里：频道事件夹在命令和插件回复中间的话，
     * 相邻退路的「下一条」就不再是插件回复，那条命令会留在上下文里。
     * 精确判据（`reply_to`）不受它影响，但老库还得靠这条。
     *
     * @param {object} o
     * @param {string} o.chatId
     * @param {number} o.limit 要几条「能用的」行
     * @param {number} [o.beforeSeq] 游标：只看比它更老的
     * @param {boolean} [o.withBot] 带 `bot_id` 走 `events_timeline` 索引
     */
    function readContext({ chatId, limit, beforeSeq = 0, withBot = false }) {
        const d = open();
        const out = hasOutCols();
        const withRefs = hasRefCols();
        const withLink = hasLinkCols();
        const withMsgId = hasMsgIdCol();
        if (!d || !chatId || (withBot && !botId))
            return { rows: [], withRefs, out, withLink, withMsgId };
        const lim = Math.min(Math.max(Number(limit) || 20, 1), withBot ? 100 : 50);
        const cols = 'seq, kind, chat_id, user_name, content, payload, at, time_basis'
            + (withRefs ? ', quoted, ref_msg_idx' : '')
            + (out.plugin ? ', plugin' : '')
            + (out.source ? ', source' : '');
        /**
         * `msg_id` 两种场合要：精确命令剔除拿它跟别家出站的 `reply_to` 配对；
         * 撤回要拿它当官方消息 ID。**别无条件加**：`recent()` 的调用方有些跑在
         * 「极简假库」上（`revocation.test.js` 只建了读正文必需的列），多查一列就是
         * `no such column`，被 catch 吞成空数组。所以非 `withBot` / `withLink`
         * 的路径按 `hasMsgIdCol()` 探测后再拼。
         *
         * `id` 只有 `gap()` 要（`withBot`），而且必须带着——见下面的说明。
         */
        const extra = withBot ? 'seq, id, msg_id,' : 'seq, msg_id,';
        const selectCols = (withBot || withLink)
            ? cols.replace('seq,', extra).concat(withLink ? ', reply_to' : '')
            : (withMsgId ? cols.concat(', msg_id') : cols);
        const scope = withBot ? 'bot_id = ? AND chat_id = ?' : 'chat_id = ?';
        let before = Number(beforeSeq) || 0;
        /** 正序（老的在前）：命令剔除要看「紧邻的下一条」，必须按时间顺序排 */
        let all = [];
        try {
            for (let round = 0; round < 3; round += 1) {
                /**
                 * 多取三倍：白名单会剔掉出站和别的插件的话，命令剔除又会带走一批
                 * `/命令`。真实账本里这个比例不到一半，三倍足够一轮收工。
                 */
                const batch = Math.min(Math.max(lim * 3, 30), 200);
                const rows = d
                    .prepare(`SELECT ${selectCols}
               FROM events
              WHERE ${scope} AND time_basis != 'unknown' AND kind != 'notice'
                ${before > 0 ? 'AND seq < ?' : ''}
              ORDER BY seq DESC
              LIMIT ?`)
                    .all(...(withBot
                    ? (before > 0 ? [botId, chatId, before, batch] : [botId, chatId, batch])
                    : (before > 0 ? [chatId, before, batch] : [chatId, batch])));
                if (!rows.length)
                    break;
                rows.reverse();
                all = rows.concat(all);
                /** 本批最老那条的 seq，下一轮从这里往前翻 */
                before = Number(rows[0].seq);
                if (pickContextRows(all, out, prefix, withLink).length >= lim)
                    break;
                /** 没取满 = 账本没有更早的了 */
                if (rows.length < batch)
                    break;
            }
            return { rows: pickContextRows(all, out, prefix, withLink).slice(-lim), withRefs, out, withLink, withMsgId };
        }
        catch (e) {
            log(`账本查询失败：${e.message}`);
            return { rows: [], withRefs, out, withLink, withMsgId };
        }
    }
    /**
     * 历史出口的取数内核（`/v1/history` 与脚本 `api.history` 共用）。
     *
     * 与 `readContext()` **刻意不同**的三处：
     *   · 不做来源白名单 / 命令剔除 —— 那是「给模型当上下文」的口径；历史是
     *     「发生过什么」，把别的插件的回复剔掉等于篡改档案；
     *   · 不按 `bot_id` 过滤 —— 账本文件本身就是一个 bot 的（目录名即 botId）；
     *   · 允许 `time_basis='unknown'` 以外的全部行，但**游标一律是 `seq`**，
     *     与 `recent()` 同语义（空串 = 到底）。
     *
     * @param {object} o
     * @param {'page'|'older'|'newer'} [o.mode] page=倒序翻页；older/newer=around 的两侧
     * @param {number} [o.seq] around 的中心 seq（`older` 含它，`newer` 不含）
     * @returns {any[]|null} `null` = 查询失败（调用方据此给 reason，不冒充空）
     */
    function historyFetch({ mode = 'page', chatId, limit = 100, beforeSeq = 0, seq = 0, from = 0, to = 0, uid = '', q = '', searchAttachments = false, } = {}) {
        const d = open();
        if (!d || !chatId)
            return [];
        const lim = Math.min(Math.max(Number(limit) || 100, 1), 2000);
        const withMedia = hasMediaCol();
        const out = hasOutCols();
        const cols = 'seq, id, chat_id, msg_id, user_id, user_name, content, payload, at, kind'
            + (withMedia ? ', media' : '')
            + (out.plugin ? ', plugin' : '')
            + (out.source ? ', source' : '');
        const where = ['chat_id = ?', "time_basis != 'unknown'"];
        const args = [String(chatId)];
        if (Number(from) > 0) {
            where.push('at >= ?');
            args.push(Number(from));
        }
        if (Number(to) > 0) {
            where.push('at <= ?');
            args.push(Number(to));
        }
        const u = String(uid ?? '').trim();
        if (u) {
            where.push('user_id = ?');
            args.push(u);
        }
        const kw = String(q ?? '').trim();
        if (kw) {
            const like = `%${likeEscape(kw)}%`;
            /**
             * 默认**只搜正文**：附件描述（`payload` 里的文件名 / 卡片标题）不是
             * 「说过的话」，混进来会让关键词命中的是一张图的名字。要搜就显式开
             * `searchAttachments`（配置项），并且两种范围都如实标在文档里。
             */
            if (searchAttachments) {
                where.push("(content LIKE ? ESCAPE '\\' OR payload LIKE ? ESCAPE '\\')");
                args.push(like, like);
            }
            else {
                where.push("content LIKE ? ESCAPE '\\'");
                args.push(like);
            }
        }
        let order = 'seq DESC';
        if (mode === 'page') {
            if (Number(beforeSeq) > 0) {
                where.push('seq < ?');
                args.push(Number(beforeSeq));
            }
        }
        else if (mode === 'older') {
            where.push('seq <= ?');
            args.push(Number(seq));
        }
        else {
            where.push('seq > ?');
            args.push(Number(seq));
            order = 'seq ASC';
        }
        try {
            return d
                .prepare(`SELECT ${cols} FROM events WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`)
                .all(...args, lim);
        }
        catch (e) {
            log(`账本历史查询失败：${e.message}`);
            return null;
        }
    }
    return {
        available: () => Boolean(open()),
        file: () => file || resolveLedgerFile({ roostDir: roostDirOf() }),
        /**
         * 某会话最近 N 条，**正序**返回（老的在前）。
         *
         * `beforeSeq` 是游标：传上一页最小的 seq，取更老的一页。
         * 注意返回正序之后，「下一页」的游标是 `items[0].seq` 而不是最后一条。
         *
         * 和 `gap()` 共用同一套判据（`pickContextRows`）。以前这里什么都返回，
         * 模型翻出来的「最近 5 条」里混着框架菜单、别的插件的回复、频道事件，
         * `who` 一律「（未知）」——既占字数，又让它把自己的话或者别人插件的
         * 回复安到群友头上。
         */
        recent({ chatId, limit = 20, beforeSeq = 0 } = {}) {
            const { rows, withRefs, out, withMsgId } = readContext({ chatId, limit, beforeSeq });
            return rows.map((r) => ({
                seq: Number(r.seq),
                at: Number(r.at),
                time: hhmm(r.at),
                who: String(r.user_name ?? '') || '（未知）',
                text: textOf(r),
                kind: String(r.kind ?? ''),
                /**
                 * 自有协议发的（白名单里只剩 `plugin='host'`）。
                 * 调用方要把它渲染成「你」——`user_name` 是空的，不替它署名
                 * 就是一行「（未知）：…」，模型会把自己刚说的话当成群友说的。
                 */
                self: Boolean(out.plugin && String(r.plugin ?? '') === 'host'),
                /**
                 * 官方消息 ID：撤回要用它。老库没这一列时整组不出现，
                 * 调用方据此说明「这条撤回不了」，别给一个点了没反应的按钮。
                 */
                ...(withMsgId ? { msgId: String(r.msg_id ?? '') } : {}),
                /** L1 引用精确作废要用的两个字段；老库缺列时整组不出现，别塞 undefined */
                ...(withRefs ? {
                    quoted: String(r.quoted ?? ''),
                    refMsgIdx: String(r.ref_msg_idx ?? ''),
                } : {}),
            }));
        },
        /**
         * 取某会话最近 N 条**原始行**，给「缺口补齐」对账用。
         *
         * 和 `recent()` 的差别：
         *   · 带 `bot_id` 走 `events_timeline` 索引（每轮都会跑，不能全表扫）；
         *   · 带 `eventId` —— 调用方拿它跟 `journal` 的 `eventIds` 求差集，
         *     差出来的就是「模型没见过的」；
         *   · 带 `self` —— 自有协议发的那些也要算进上下文（渲染成「你：」），
         *     但它们同样是「缺口」的一部分，不能只补别人的话。
         *
         * **对账键是 `eventId`（`events.id`），不是 `msgId`**：`journal.event_ids`
         * 里存的是框架给的 `msg.eventId`，而那个值来自
         * `bot.js:1145` 的 `msg.eventId = rec.id`——即账本主键 `crypto.randomUUID()`
         * （`ledger.js:233`）。`msg_id` 是 QQ 官方的 `ROBOT1.0_…`，两个集合
         * 永不相交，拿 `msgId` 比会让每一条都算「没见过」，每轮把最近几条账本
         * 当缺口重塞一遍（包括正在回的那句，账本在 dispatch 时就落了）。
         *
         * 来源白名单和命令剔除与 `recent()` **完全一致**（`pickContextRows`）：
         * 两条路要是判得不一样，同一个群在补齐块里和在翻记录里就是两个世界。
         *
         * 正序返回（老的在前），和 `recent()` 一致。**不做去重**：合并批、重投
         * 的重复行由调用方按 `eventId` 排掉，这里只管把账本原样交出去。
         */
        gap({ chatId, limit = 30 } = {}) {
            const { rows, withRefs, out } = readContext({ chatId, limit, withBot: true });
            return rows.map((r) => {
                const sender = String(r.user_name ?? '').trim();
                /**
                 * 到这里的行只剩两类，`self` 只可能是「自有协议发的」：
                 * `plugin='host'` 是宿主固定署名（`host/dispatch.js` 的
                 * `HOST_PLUGIN`），不接受插件自报名覆盖。
                 */
                const self = Boolean(out.plugin && String(r.plugin ?? '') === 'host');
                return {
                    seq: Number(r.seq),
                    eventId: String(r.id ?? ''),
                    msgId: String(r.msg_id ?? ''),
                    at: Number(r.at),
                    time: hhmm(r.at),
                    who: sender || '（未知）',
                    text: textOf(r),
                    self,
                    kind: String(r.kind ?? ''),
                    ...(withRefs ? {
                        quoted: String(r.quoted ?? ''),
                        refMsgIdx: String(r.ref_msg_idx ?? ''),
                    } : {}),
                };
            });
        },
        /**
         * 某个群「说过话的人」：openid + 最近的昵称 + 最后发言时间。
         *
         * 用途：官方成员列表要「群管内邀」白名单（`11253`），没开的时候
         * 这是唯一能给出可操作名单的来源——`events.user_id` 存的就是成员
         * openid（与 `union_openid` 同值），所以「禁言 / 踢人」要的标识在这里。
         *
         * 口径与 `recent()` 一致：`time_basis != 'unknown'`、排除出站
         * （`user_id` 为空的是机器人自己发的）。**这不是全群名单**，
         * 调用方必须把「只有说过话的人」讲清楚，别让主人以为群里就这么几个人。
         */
        members({ chatId, limit = 200 } = {}) {
            const d = open();
            if (!d || !chatId)
                return [];
            const lim = Math.min(Math.max(Number(limit) || 200, 1), 500);
            try {
                return d
                    .prepare(`SELECT user_id, user_name, COUNT(*) n, MAX(at) last_at
               FROM events
              WHERE chat_id = ? AND time_basis != 'unknown'
                AND user_id IS NOT NULL AND user_id != ''
              GROUP BY user_id
              ORDER BY last_at DESC
              LIMIT ?`)
                    .all(String(chatId), lim)
                    .map((r) => ({
                    openid: String(r.user_id ?? ''),
                    name: String(r.user_name ?? '') || '（无昵称）',
                    count: Number(r.n) || 0,
                    lastAt: Number(r.last_at) || 0,
                }))
                    .filter((m) => m.openid);
            }
            catch (e) {
                /** 极简假库可能没有 user_id / user_name 列：当作没有名单，不抛 */
                log(`账本成员查询失败：${e.message}`);
                return [];
            }
        },
        /**
         * 最近活跃的会话列表。
         *
         * 群名不从这里出——`sessions.json` 里有（`QQ · roost交流群`），
         * 由调用方补，账本只负责「有哪些 chatId、各多少条、最后什么时候」。
         *
         * `cap` 是**调用方可调的上限**（历史出口按 `extensions.history.maxLimit`
         * 传，默认仍是 30）。`chat_look` 不传，行为与改动前逐字一致。
         *
         * 同一个 `chatId` 可能因为 `kind` 变过而出现两行（框架 v3 起
         * `group` / `guild` 分开记），这里按 `chatId` 合并取最近那条：
         * 历史出口要的是「有哪些会话」，不是「有哪些 kind」。
         */
        chats({ limit = 10, onlyChatId = '', cap = 30 } = {}) {
            const d = open();
            if (!d)
                return [];
            const top = Math.min(Math.max(Number(cap) || 30, 1), 2000);
            const lim = Math.min(Math.max(Number(limit) || 10, 1), top);
            /**
             * `onlyChatId`（3.3 两开关合并）：群里且 `crossChatInGroup=false` 时，
             * `chat_look` 只列当前会话。必须在 SQL 里过滤——调用方拿到的是
             * 「最近 12 个活跃会话」，当前会话不在前 12 条时再 filter 就会得到空清单。
             */
            const only = String(onlyChatId || '').trim();
            try {
                const rows = d
                    .prepare(`SELECT chat_id, kind, COUNT(*) n, MAX(at) last_at
               FROM events
              WHERE time_basis != 'unknown'${only ? ' AND chat_id = ?' : ''}
              GROUP BY chat_id, kind
              ORDER BY last_at DESC
              LIMIT ?`)
                    /**
                     * 多取一倍再合并：同一个 chatId 的两行若都在前 `lim` 条里，
                     * 合并后条数会少于 `lim`，调用方看到的是「少了几个会话」。
                     */
                    .all(...(only ? [only, lim * 2] : [lim * 2]))
                    .map((r) => ({
                    chatId: String(r.chat_id ?? ''),
                    kind: String(r.kind ?? ''),
                    count: Number(r.n ?? 0),
                    lastAt: Number(r.last_at ?? 0),
                }));
                const merged = new Map();
                for (const r of rows) {
                    const prev = merged.get(r.chatId);
                    if (!prev) {
                        merged.set(r.chatId, { ...r });
                        continue;
                    }
                    prev.count += r.count;
                    if (r.lastAt > prev.lastAt) {
                        prev.lastAt = r.lastAt;
                        prev.kind = r.kind;
                    }
                }
                return [...merged.values()]
                    .sort((a, b) => b.lastAt - a.lastAt)
                    .slice(0, lim);
            }
            catch (e) {
                log(`账本会话列表失败：${e.message}`);
                return [];
            }
        },
        /**
         * 历史出口：某会话最近 N 条（**正序**，老的在前）+ 游标。
         *
         * 返回 `{ rows, hasMore, next, error? }`：
         *   · `rows` 是**账本原始行**，整形交给 `historyRowOf()` —— 调用方要能按
         *     `include` 裁字段，不能在这里就定死形状；
         *   · `next` = 这一页最老那条的 `seq`（`hasMore=false` 时是空串）；
         *   · `error` 有值表示**查库失败**，不是「没有消息」。调用方必须把
         *     `{ ok:false, reason }` 交出去，不许拿空数组冒充（008 的教训）。
         */
        historyRecent({ chatId, limit = 100, beforeSeq = 0, from = 0, to = 0, uid = '' } = {}) {
            const lim = Math.max(1, Math.round(Number(limit) || 100));
            const rows = historyFetch({ mode: 'page', chatId, limit: lim + 1, beforeSeq, from, to, uid });
            if (rows === null)
                return { rows: [], hasMore: false, next: '', error: 'query_failed' };
            const hasMore = rows.length > lim;
            const page = (hasMore ? rows.slice(0, lim) : rows).reverse();
            return { rows: page, hasMore, next: hasMore && page.length ? String(page[0].seq) : '' };
        },
        /**
         * 历史出口：关键词检索（分页语义与 `historyRecent` 完全一致）。
         *
         * `searchAttachments` 决定要不要把附件描述（`payload`）也算进命中范围，
         * 默认关 —— 见 `historyFetch` 里的理由。
         */
        historySearch({ chatId, q = '', limit = 100, beforeSeq = 0, from = 0, to = 0, uid = '', searchAttachments = false } = {}) {
            const lim = Math.max(1, Math.round(Number(limit) || 100));
            const rows = historyFetch({
                mode: 'page', chatId, limit: lim + 1, beforeSeq, from, to, uid, q, searchAttachments,
            });
            if (rows === null)
                return { rows: [], hasMore: false, next: '', error: 'query_failed' };
            const hasMore = rows.length > lim;
            const page = (hasMore ? rows.slice(0, lim) : rows).reverse();
            return { rows: page, hasMore, next: hasMore && page.length ? String(page[0].seq) : '' };
        },
        /**
         * 历史出口：以某条为中心取前后文（时间正序）。
         *
         * `messageId` 三种都认，按「越具体越优先」：
         *   ① QQ 官方 `msg_id`（`ROBOT1.0_…`）—— 调用方手上最可能有的；
         *   ② 账本主键 `id`（`events.id`，DSR 里当 `eventId` 用）；
         *   ③ 纯数字 = `seq`（游标里拿到的就是它）。
         *
         * 找不到就 `found:false`，**不返回空数组冒充**「这段没有消息」。
         * `hasMore` 只表示**更老的那一侧**被截断了（更新的那侧由调用方按
         * 「再 around 一次最后一条」继续翻）。
         */
        historyAround({ chatId, messageId, before = 20, after = 20, from = 0, to = 0 } = {}) {
            const d = open();
            const key = String(messageId ?? '').trim();
            if (!d || !chatId || !key)
                return { rows: [], found: false, hasMore: false, next: '' };
            const nBefore = Math.min(Math.max(Number(before) || 0, 0), 500);
            const nAfter = Math.min(Math.max(Number(after) || 0, 0), 500);
            let center = null;
            try {
                const hit = d
                    .prepare('SELECT seq FROM events WHERE chat_id = ? AND msg_id = ? ORDER BY seq DESC LIMIT 1')
                    .get(String(chatId), key);
                center = hit?.seq ?? null;
                if (center == null) {
                    const byId = d.prepare('SELECT seq FROM events WHERE chat_id = ? AND id = ? LIMIT 1').get(String(chatId), key);
                    center = byId?.seq ?? null;
                }
                if (center == null && /^\d+$/.test(key)) {
                    const bySeq = d.prepare('SELECT seq FROM events WHERE chat_id = ? AND seq = ? LIMIT 1').get(String(chatId), Number(key));
                    center = bySeq?.seq ?? null;
                }
            }
            catch (e) {
                log(`账本定位消息失败：${e.message}`);
                return { rows: [], found: false, hasMore: false, next: '', error: 'query_failed' };
            }
            if (center == null)
                return { rows: [], found: false, hasMore: false, next: '' };
            /**
             * 老的这侧多取**两条**：一条是中心自己，另一条用来判「还有没有更早的」。
             * 只多取一条的话，`before=0` 时中心会被当成「多出来的那条」切掉。
             */
            const older = historyFetch({
                mode: 'older', chatId, limit: nBefore + 2, seq: center, from, to,
            });
            const newer = historyFetch({
                mode: 'newer', chatId, limit: nAfter, seq: center, from, to,
            });
            if (older === null || newer === null) {
                return { rows: [], found: false, hasMore: false, next: '', error: 'query_failed' };
            }
            const hasMore = older.length > nBefore + 1;
            const kept = hasMore ? older.slice(0, nBefore + 1) : older;
            /**
             * `kept` 是 `seq <= center` 的倒序（含中心），翻过来就是「更早的 + 中心」；
             * `newer` 是 `seq > center` 正序。拼起来正好是时间正序的一段。
             */
            const page = kept.reverse().concat(newer);
            return {
                rows: page,
                found: true,
                hasMore,
                next: hasMore && page.length ? String(page[0].seq) : '',
            };
        },
        close() {
            try {
                db?.close?.();
            }
            catch { }
            db = null;
        },
    };
}
