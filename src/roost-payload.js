/**
 * roost 事件 → dsh-roost 的 inbound payload
 * ==========================================
 *
 * 直连模式下没有 ai-chat 帮忙整形了，这一层要把它那份活接过来：
 *
 *   · 附件 / 合并转发 / 卡片 → 一段人能读的说明（`rendered`）
 *   · 图片 → 下载、落盘、base64（模型才真的看得见图）
 *   · 权限档位 → 调 `roles.resolve` 算 bucket/level/role
 *
 * **整形规则逐条对齐 ai-chat**（`plugins/ai-chat/inbound.js` + `vision.js`），
 * 其中两条是线上真实踩过的坑，不能图省事：
 *
 *   1. 语音**转写成功时一个字都不写**。以前输出「（发了一条语音）」而转写就
 *      在上一行，模型把那句说明当成实质内容，回「我只看到『发了条语音』」。
 *   2. 以**文件**形式发出来的图要按图说。说成「发了个文件」，模型就只拿到
 *      一个文件名，然后回「我只看得到文件名」——图其实早就摆在它面前了。
 *
 * 与 ai-chat 的差异（都是更严格，不是更松）：`payload.id` 用 `eventId`
 * 而不是随机 UUID，这样它能真的拿去查账本。
 */
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { dataDir } from './config.js';
import { textOf } from './roost-merge.js';
import { clipQuote, describeQuoteAttachments } from './inbound.js';
import { prepareInboundImage as defaultPrepareInboundImage } from './image-compress.js';
import { canonicalMediaCacheKeys, cleanFileId, extractQqAppIdFromUrl, extractQqFileIdFromUrl } from './media-cache.js';
/** 最多看几张。一张图几百到几千 token，不设上限能把上下文撑爆 */
/** 没传配置时的兜底；真实上限由 `roostHost.maxImages` 热读 */
const DEFAULT_MAX_IMAGES = 4;
/**
 * 单张上限的兜底值。真实上限由 `roostHost.imageMaxMB` 热读（面板可改）。
 *
 * 定 5MB 的理由：主流模型（DeepSeek / Claude / GPT）单图上限基本在 5–20MB，
 * 5MB 能覆盖绝大多数手机直出与截图；再大的先压缩（见 `image-compress.js`）。
 */
const MAX_BYTES = 5 * 1024 * 1024;
/**
 * 下载重试：QQ 图片 CDN 偶发抖动 / 连接被重置时，一次失败不该让整轮
 * 消息变成「发来一张图，但没取到——可以让对方重发」。
 *
 * 只对**可恢复**的失败重试：网络异常、超时、408/425/429/5xx。
 * 404 / 403（链接过期、防盗链）、超大文件、非图片格式都是确定性失败，
 * 重试只会白等，直接跳过。每次尝试单独超时，最多 3 次 + 两段短退避。
 */
const IMAGE_TRIES = 3;
const IMAGE_RETRY_MS = [180, 450];
const IMAGE_ATTEMPT_TIMEOUT_MS = 8_000;
const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
/** 落盘的图留多久：它会出现在对话上下文里，删太早模型引用就断 */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** 清理节流：一小时最多扫一次目录 */
const SWEEP_EVERY_MS = 60 * 60 * 1000;
let lastSweep = 0;
/** 只认这几种，别把奇怪的东西当图喂给模型 */
const OK_MIME = /^image\/(png|jpe?g|gif|webp)$/i;
/** 以「文件」形式发出来的图：扩展名和 contentType 两条线索都认 */
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;
/** 权限档位缓存。同一个人连续说话不该每轮都查一次 */
const PERM_TTL_MS = 60_000;
function extOf(mime) {
    if (mime === 'image/png')
        return '.png';
    if (mime === 'image/gif')
        return '.gif';
    if (mime === 'image/webp')
        return '.webp';
    if (mime === 'image/bmp')
        return '.bmp';
    return '.jpg';
}
/**
 * 判图片真实类型：**先看文件头，再看声明**。
 *
 * 顺序反了等于没做。QQ 网关把发上来的图片**统一标成 `image/png`**，
 * `content_type` 不可信（dsh-qqbot 的 `transport/attachment.ts` 也专门点了这个坑）。
 * 老实现先信声明、嗅头部只当兜底，于是兜底永远走不到：一张 GIF 被标成 png，
 * 就按 `.png` 落盘、`mediaType` 也报错，模型读图那一步直接失败。
 *
 * 太短的 buffer（< 12 字节）没法嗅，这时才退回声明——极小的图几乎不存在，
 * 真遇到也至少别误杀。
 */
export function guessMime(buf, declared = '') {
    if (buf && buf.length >= 12) {
        if (buf[0] === 0xff && buf[1] === 0xd8)
            return 'image/jpeg';
        if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG')
            return 'image/png';
        if (buf.toString('latin1', 0, 3) === 'GIF')
            return 'image/gif';
        if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP')
            return 'image/webp';
    }
    const d = String(declared).split(';')[0].trim().toLowerCase();
    return OK_MIME.test(d) ? d : '';
}
/**
 * 嗅文件头，认「所有」图片格式（含模型不收的 bmp），只用于**落盘扩展名**。
 *
 * 两层要分开，别合成一个函数：
 *   · `guessMime`   → 只认模型收得下的 4 种，决定 `mediaType`
 *   · `sniffImageType` → 多认一个 bmp，决定文件名后缀
 *
 * dsh-qqbot 也是这个分工（`transport/attachment.ts` 认 5 种用于改扩展名，
 * `media/vision-tool.ts` 只认 4 种喂模型）。合成一个的后果是：bmp 被
 * `image/bmp` 一路带到模型那边，直接报「不支持的图片格式」。
 *
 * 以前 bmp 走的是更糟的一条路：文件头认不出 → 退回声明 → QQ 网关统一标
 * `image/png` → 按 `.png` 落盘、按 `image/png` 喂模型，字节和声明对不上。
 */
export function sniffImageType(buf) {
    if (!buf || buf.length < 2)
        return '';
    if (buf[0] === 0x42 && buf[1] === 0x4d)
        return 'image/bmp';
    return guessMime(buf, '');
}
/** 这个附件能不能当图看 */
export function isImageAttachment(a) {
    if (!a?.url)
        return false;
    if (a.type === 'image')
        return true;
    if (a.type !== 'file')
        return false;
    return IMAGE_EXT.test(String(a.filename || '')) || /^image\//i.test(String(a.contentType || ''));
}
/** 清掉 7 天前的图，一小时最多扫一次 */
function sweep(dir) {
    const now = Date.now();
    if (now - lastSweep < SWEEP_EVERY_MS)
        return;
    lastSweep = now;
    try {
        for (const name of readdirSync(dir)) {
            const p = join(dir, name);
            try {
                if (now - statSync(p).mtimeMs > KEEP_MS)
                    unlinkSync(p);
            }
            catch {
                /* 单个文件删不掉就跳过 */
            }
        }
    }
    catch {
        /* 目录刚建 / 没权限都不影响这一轮 */
    }
}
/**
 * 图片说明。
 *
 * 四种情况分开说，别让模型猜：
 *   · `'off'`    —— 这一轮关了看图
 *   · `null`     —— 不知道（结构化通道）
 *   · 有项       —— 取到了（有 path 就告诉它路径）
 *   · 空数组     —— 试过但全失败
 */
function imageNote(got, images) {
    if (images === 'off')
        return '（发来一张图；这一轮没开看图，看不到内容）';
    if (images === null)
        return '（发来一张图）';
    /** 认得出格式但模型收不下（目前只有 BMP）：别骗它「已存到本地」，它读不了 */
    if (got?.unsupported) {
        return got.path
            ? `（发来一张 ${String(got.mediaType || '').replace('image/', '').toUpperCase()} 图，这个格式我看不了，已存到本地 ${got.path}；可以说没看清，请对方转成 PNG / JPG 重发）`
            : '（发来一张 BMP 图，这个格式我看不了；可以说没看清，请对方转成 PNG / JPG 重发）';
    }
    if (got?.failed) {
        /** 确定性失败要说清原因：只说「没取到」，模型会以为对方没发图或链接坏了 */
        if (got.reason === 'too-large') {
            const capKB = Number(got.limitKB) > 0 ? Number(got.limitKB) : Math.round(MAX_BYTES / 1024);
            return `（发来一张图，${got.sizeKB}KB，超过 ${capKB}KB 上限没能读取；可以让对方压缩或裁小重发）`;
        }
        return '（发来一张图，但没取到——可以让对方重发）';
    }
    if (got?.path)
        return `（发来一张图，已存到本地：${got.path}）`;
    if (got)
        return '（发来一张图，能看到内容，但没存到本地）';
    return '（发来一张图，但没取到——可以让对方重发）';
}
/**
 * 视频附件说明：有可用大小/时长元信息时补「约 XMB/KB」「约 N 秒」，
 * 两字段都无/非法 → 原文案「（发了一段视频）」逐字不变。
 * 只描述元信息，不下载/不抽帧/不联网。
 */
export function videoNote(a) {
    const rawSize = a?.size;
    let sizeText = '';
    if (typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize > 0) {
        const size = Math.min(rawSize, 4 * 1024 * 1024 * 1024);
        if (size >= 1024 * 1024) {
            const mb = (size / (1024 * 1024)).toFixed(1).replace(/\.0$/, '');
            sizeText = `${mb}MB`;
        }
        else {
            sizeText = `${Math.round(size / 1024)}KB`;
        }
    }
    let secs = 0;
    for (const v of [a?.duration, a?.durationSec]) {
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            secs = Math.max(1, Math.round(Math.min(v, 86400)));
            break;
        }
    }
    if (!sizeText && !secs)
        return '（发了一段视频）';
    const parts = [];
    if (sizeText)
        parts.push(`约 ${sizeText}`);
    if (secs)
        parts.push(`约 ${secs} 秒`);
    return `（发了一段视频，${parts.join('，')}）`;
}
/** 附件 → 若干行说明 */
export function describeAttachments(evt, images = null) {
    const out = [];
    const list = Array.isArray(images) ? images : [];
    let imgIdx = 0;
    for (const a of evt?.attachments ?? []) {
        switch (a?.type) {
            case 'voice':
                /** 转写成功时一个字都不写：转写本身就是正文，再补说明会把它稀释掉 */
                if (!a.asrText)
                    out.push('（发来一条语音，但没转出文字——可以说没听清，请对方再说一遍）');
                break;
            case 'image': {
                /**
                 * 序号只给**真的会去下载**的附件加：`collectImages` 用 `isImageAttachment`
                 * 过滤掉了没有 url 的项，这里要是照附件位置自增，后面所有图都会错位
                 * （模型看到的是上一张的说明）。`images === 'off'` 时序号没意义，照样加。
                 */
                const usable = Boolean(String(a?.url || '').trim());
                const got = usable ? list.find((x) => x.index === imgIdx) : undefined;
                if (usable)
                    imgIdx += 1;
                out.push(imageNote(got, images));
                break;
            }
            case 'video':
                out.push(videoNote(a));
                break;
            case 'file':
                if (isImageAttachment(a)) {
                    /** 同 `case 'image'`：没有 url 的不占序号，否则后面的图全错位 */
                    const usable = Boolean(String(a?.url || '').trim());
                    const got = usable ? list.find((x) => x.index === imgIdx) : undefined;
                    if (usable)
                        imgIdx += 1;
                    out.push(imageNote(got, images));
                }
                else {
                    out.push(`（发了个文件：${a.filename || '未命名'}${a.size ? `，${Math.round(a.size / 1024)}KB` : ''}）`);
                }
                break;
            default:
                if (a?.type)
                    out.push(`（发了一个 ${a.type}）`);
        }
    }
    return out;
}
/** 消息元素 → 若干行说明（合并转发、卡片） */
export function describeElements(evt) {
    const out = [];
    for (const el of evt?.elements ?? []) {
        if (el?.type === 'chatRecord') {
            const body = String(el.content ?? '').trim();
            if (body)
                out.push(`（合并转发的内容：\n${body.slice(0, 1200)}）`);
        }
        else if (el?.type === 'ark' && el.ark) {
            out.push(`（卡片消息：${[el.ark.title, el.ark.desc].filter(Boolean).join(' — ') || '无标题'}）`);
        }
    }
    return out;
}
/** 顶层卡片（单独一条卡片消息） */
function describeArk(evt) {
    const a = evt?.ark;
    if (!a)
        return [];
    const head = [a.title, a.desc].filter(Boolean).join(' — ');
    return [`（卡片消息：${head || a.name || '无标题'}${a.url ? ` ${a.url}` : ''}）`];
}
/**
 * 这条消息 @ 了谁。
 *
 * 2026-11-17 核验：框架 `serialize.js` 一直有 `mentions`，但我们**从没接**——
 * 模型只能看到发送人和正文，分不清「@小明 你帮我看看」是在叫小明还是叫它，
 * 于是抢答别人的请求。aurabot 的 `fix(#475)` 修的是同一件事。
 *
 * 群聊 `mentions` 形如 `[{ id, member_openid, username, avatar }]`，
 * 频道是 `[{ id, username }]`，这里只取名字；名字缺失就退回 id。
 */
export function describeMentions(evt) {
    const list = Array.isArray(evt?.mentions) ? evt.mentions : [];
    const names = list
        .map((m) => String(m?.username ?? m?.name ?? m?.id ?? m?.member_openid ?? '').trim())
        .filter(Boolean);
    if (!names.length)
        return [];
    /** 去重：同一个人被 @ 两次不写两遍 */
    const uniq = [...new Set(names)];
    return [`（这条 @ 了：${uniq.slice(0, 6).join('、')}${uniq.length > 6 ? ' 等' : ''}）`];
}
/**
 * 给模型看的完整用户内容。
 *
 * 顺序有讲究：先说用户打的字，再补上下文（引用、附件、卡片）。
 * 反过来的话模型容易把「（发来一张图）」当成用户说的话。
 */
export function buildRendered(evt, text, { images = null, quotedImageUrls = [] } = {}) {
    const parts = [];
    const said = String(text ?? '').trim();
    if (said)
        parts.push(said);
    /** @ 了谁必须紧跟正文：模型要能判断"这句是给谁的" */
    parts.push(...describeMentions(evt));
    if (evt?.quoted)
        parts.push(`（引用了这句：${clipQuote(evt.quoted)}）`);
    /** 与 renderInbound 共用同一段输出，两条路径必须逐字一致（quote-clip Q6） */
    parts.push(...describeQuoteAttachments(evt, quotedImageUrls));
    parts.push(...describeAttachments(evt, images));
    parts.push(...describeElements(evt));
    parts.push(...describeArk(evt));
    return parts.filter(Boolean).join('\n') || '（发来一条空消息）';
}
/**
 * `roostHost.compressImages === false` 时的入站图片预处理：**全链不预处理**。
 *
 * 不压缩、不抽 GIF 帧、不分段（也不找 ffmpeg）：
 *   · 超过上限 → `too-large`（调用方给带原因的占位，不硬塞给模型）；
 *   · 未超限 → 原样直通单张（GIF 也按原字节 `image/gif` 送出）。
 * 返回结构与 `prepareInboundImage` 成功分支一致，供 payload builder 直接消费。
 */
export function skipInboundImagePrepare({ buf, mime = '', maxBytes = MAX_BYTES } = {}) {
    if (!Buffer.isBuffer(buf) || buf.length === 0)
        return { ok: false, reason: 'unreadable' };
    const cap = Number(maxBytes) > 0 ? Number(maxBytes) : MAX_BYTES;
    if (buf.length > cap)
        return { ok: false, reason: 'too-large' };
    return {
        ok: true,
        parts: [{ buf, mediaType: String(mime || '') || 'image/png', kind: 'whole' }],
        shrunk: false,
        fromBytes: buf.length,
    };
}
/**
 * 图片下载最终失败的原因：重试过记 `download`（日志里计入「已重试」），
 * 首轮确定性失败（404/403 等）记 `error`（不混进重试统计）。
 */
function downloadFailReason(retried) {
    return retried ? 'download' : 'error';
}
/** 某候选图一个条目都没产出时补一条失败占位；已有条目（成功/失败/不支持/多段部分成功）不重复补 */
function ensureImagePlaceholder(out, before, cand, url) {
    if (out.length === before) {
        out.push({ index: cand.index, from: cand.from, url, failed: true, reason: 'error' });
    }
}
/**
 * 造 payload 工厂。
 *
 * @param {object} o
 * @param {(m:string,p?:object,opt?:object)=>Promise<any>} o.rpc
 * @param {(m:string)=>void} [o.log]
 * @param {typeof fetch} [o.fetchImpl]
 * @param {boolean|'auto'|(()=>boolean|'auto')} [o.vision] 这一轮要不要看图
 * @param {(o:{chatId:string,kind:string})=>Promise<boolean|null>} [o.canSee]
 *        `vision === 'auto'` 时问一句「这个模型能不能看图」；
 *        返回 `null` = 宿主没声明，按「照发」处理
 * @param {(attempt:number)=>number} [o.retryDelayMs] 重试退避毫秒；测试传 `() => 0`
 */
export function createPayloadBuilder({ rpc, log = () => { }, fetchImpl = fetch, vision = true, maxImages = DEFAULT_MAX_IMAGES, markdown = true, canSee = null, retryDelayMs = null, 
/**
 * 图**落盘成功之后**的回调（偷表情用）。
 *
 * 挂在这里而不是让宿主事后再扫 `images/` 目录：这里刚好知道「这张图是
 * 哪条消息、哪个会话来的」，而扫目录只能拿到文件名。而且调用时机天然是
 * 「消息刚进来」，不需要另起定时器。
 *
 * 宿主那边负责所有判断（开关、场景、每小时上限、尺寸），这里只管把
 * 路径和上下文递过去。**回调抛错不能影响这一轮对话**——偷不到一张图
 * 不算故障，把用户的正常聊天搞挂才是。
 */
onImageSaved = null, 
/**
 * 超大图片的按需压缩（注入，默认不启用）。
 * 宿主用功能包里的 ffmpeg 实现；这里只负责「超过上限时试一次，成功了按 jpeg 喂，
 * 失败就如实告诉模型图太大」。压缩不能影响正常回话。
 */
shrinkImage = null, 
/**
 * 入站图片统一预处理入口（GIF 抽帧 / 长图分段 / 超限压缩）。
 *
 * 默认用 `image-compress.js` 的 `prepareInboundImage`；旧注入点 `shrinkImage`
 * 仍当作内部「超限压缩器」委托传下去（宿主靠它守 `compressImages` 开关，
 * 既有测试也直接注入它）。测试可整体注入本函数替换预处理行为。
 */
prepareInboundImage = null, 
/**
 * 单张图片的大小上限（**MB**，配置热读）。默认 5MB，面板可改。
 * 超过就先用预处理压一轮，压不下来才如实告诉模型「图太大」。
 */
maxImageMB = MAX_BYTES / 1024 / 1024, 
/**
 * U14 入站媒体缓存（可选注入）：缓存实例或 `() => 实例`。
 * 命中直接读本地 blob 字节跳过重复下载；未注入 = 不启用（旧行为逐字不变）。
 */
mediaCache = null, 
/** 显式开关（布尔或 getter）；不传时看实例自身 `enabled !== false` */
mediaCacheEnabled = null, 
/**
 * U67a 聊天图片引用索引（可选注入：实例或 `() => 实例`）。
 * 仅在图片落盘成功后旁路记录 appid/fileid/sha16，不改 payload 任何字段；
 * 未注入 / 关闭 / 记录失败一律不影响本轮回复。
 */
imageRefs = null, 
/**
 * 数据目录（宿主注入 `() => dataDir()` 以跟随 per-bot，见 D5）；
 * 默认用本地 `dataDir()`（只看 DSH_ROOST_DATA，保持旧行为）。
 */
dataDir: dataDirOpt = null, } = {}) {
    /** 通道到底走不走 Markdown：@ 标签、图文同条、按钮都跟着它变 */
    const wantMarkdown = () => {
        const raw = typeof markdown === 'function' ? markdown() : markdown;
        return raw !== false;
    };
    /** 配置热读：0 = 不看图，上限 8，和旧 ai-chat 的滑杆范围一致 */
    const wantMaxImages = () => {
        const raw = typeof maxImages === 'function' ? maxImages() : maxImages;
        return Math.max(0, Math.min(8, Number(raw) || 0));
    };
    /** key → { at, value } */
    const perms = new Map();
    /**
     * 单张上限热读：面板改成 10MB 下一轮就生效。
     * 夹到 1MB–50MB——0 会把所有图都判超限，太大等于没上限（请求会被模型侧拒掉）。
     */
    const wantMaxBytes = () => {
        const raw = typeof maxImageMB === 'function' ? maxImageMB() : maxImageMB;
        const mb = Number(raw) > 0 ? Number(raw) : MAX_BYTES / 1024 / 1024;
        return Math.round(Math.max(1, Math.min(50, mb)) * 1024 * 1024);
    };
    /**
     * 落盘根：宿主注入时跟随 per-bot 的 `config.dataDir()`；
     * 未注入时退回本地 `dataDir()`（只看 `DSH_ROOST_DATA`，逐字保持旧行为）。
     */
    const wantDataDir = () => (typeof dataDirOpt === 'function'
        ? String(dataDirOpt())
        : (typeof dataDirOpt === 'string' && dataDirOpt ? dataDirOpt : dataDir()));
    /** U67a：引用索引实例热取（注入函数可能返回 null / 关闭实例） */
    const imageRefsOf = () => {
        try {
            const r = typeof imageRefs === 'function' ? imageRefs() : imageRefs;
            return r && typeof r.record === 'function' ? r : null;
        }
        catch {
            return null;
        }
    };
    /**
     * U67a 旁路采集：只读 `images`/`evt`，挑成功落盘的图算 sha1_16 并提取 appid/fileid，
     * 两参数都齐全才交给 `imageRefs.record`。异常/截断一律吞掉，绝不改 payload。
     */
    const recordImageRefs = (refs, evt, images) => {
        try {
            const selfCands = (evt?.attachments ?? [])
                .filter(isImageAttachment)
                .map((a, i) => ({ attachment: a, url: String(a?.url ?? ''), from: 'self', index: i }));
            const quoteCands = [];
            for (const el of evt?.elements ?? []) {
                if (el?.type !== 'quote')
                    continue;
                for (const a of (Array.isArray(el.attachments) ? el.attachments : [])) {
                    if (isImageAttachment(a)) {
                        quoteCands.push({
                            attachment: a, url: String(a?.url ?? ''), from: 'quote',
                            index: selfCands.length + quoteCands.length,
                        });
                    }
                }
            }
            const bySlot = new Map();
            for (const c of [...selfCands, ...quoteCands])
                bySlot.set(`${c.from}:${c.index}`, c);
            const out = [];
            for (const img of images) {
                if (!img || typeof img !== 'object' || img.failed)
                    continue;
                const slot = Number(img.index);
                if (!Number.isFinite(slot))
                    continue;
                const src = img.from === 'quote' ? 'quote' : 'self';
                const cand = bySlot.get(`${src}:${slot}`);
                const att = cand?.attachment;
                const url = String(cand?.url ?? img.url ?? '');
                let appid = '';
                const attApp = String(att?.appId ?? att?.appid ?? att?.app_id ?? '').trim();
                if (/^\d{1,20}$/.test(attApp))
                    appid = attApp;
                if (!appid)
                    appid = extractQqAppIdFromUrl(url);
                const fileid = cleanFileId(att?.fileId)
                    || cleanFileId(att?.file_id)
                    || extractQqFileIdFromUrl(url);
                if (!appid || !fileid)
                    continue;
                let buf = null;
                if (typeof img.data === 'string' && img.data) {
                    try {
                        const b = Buffer.from(img.data.replace(/^data:[^;]+;base64,/, ''), 'base64');
                        if (b.length > 0)
                            buf = b;
                    }
                    catch { }
                }
                if (!buf && typeof img.path === 'string' && img.path) {
                    try {
                        const b = readFileSync(img.path);
                        if (b.length > 0)
                            buf = b;
                    }
                    catch { }
                }
                if (!buf || !buf.length)
                    continue;
                const sha16 = createHash('sha1').update(buf).digest('hex').slice(0, 16);
                const name = String(img.name || '').trim() || basename(String(img.path || ''));
                out.push({
                    appid,
                    fileid,
                    sha16,
                    size: buf.length,
                    src,
                    slot: slot + 1,
                    path: name ? `images/${name}` : '',
                });
            }
            if (!out.length)
                return;
            const at = Number(evt?.at);
            refs.record({
                chatId: String(evt?.chat?.chatId ?? ''),
                msgId: String(evt?.msgId || evt?.eventId || ''),
                ...(Number.isFinite(at) && at > 0 ? { at } : {}),
                images: out,
            });
        }
        catch (e) {
            log(`图片引用记录失败（不影响本轮）：${String(e?.code || 'error')}`);
        }
    };
    /**
     * 取当前生效的缓存实例：未注入 / 被显式关闭 / 实例自身 `enabled === false`
     * 一律返回 null（调用方据此完全不读不写不建目录）。
     */
    const cacheOf = () => {
        let mc = null;
        try {
            mc = typeof mediaCache === 'function' ? mediaCache() : mediaCache;
        }
        catch {
            mc = null;
        }
        if (!mc || typeof mc.get !== 'function' || typeof mc.put !== 'function')
            return null;
        try {
            const raw = typeof mediaCacheEnabled === 'function' ? mediaCacheEnabled() : mediaCacheEnabled;
            const on = raw === null || raw === undefined ? mc.enabled !== false : raw !== false;
            return on ? mc : null;
        }
        catch {
            return null;
        }
    };
    /** 配置热读：面板上关掉看图，下一轮就该生效，不用重启 */
    const wantVision = () => (typeof vision === 'function' ? vision() : vision);
    /**
     * 这一轮到底发不发图。
     *
     * `'auto'` 要问宿主「这个模型能不能看图」，所以是异步的；只有**明确说看不了**
     * 才降级成文字提示。探测失败 / 宿主没声明 / 抛错，一律按「发」处理——
     * 宁可多带一张图，也别因为问不到就把用户发的图丢掉。
     */
    async function visionOn(evt) {
        const raw = wantVision();
        if (raw !== 'auto')
            return raw !== false;
        if (typeof canSee !== 'function')
            return true;
        try {
            const v = await canSee({
                chatId: String(evt?.chat?.chatId ?? ''),
                /** 四态投影：dm 与 c2c 同属一对一 */
                kind: (evt?.chat?.kind === 'c2c' || evt?.chat?.kind === 'dm') ? 'c2c' : 'group',
            });
            return v !== false;
        }
        catch (e) {
            log(`问「这个模型能不能看图」失败（按能看处理）：${e?.message ?? e}`);
            return true;
        }
    }
    async function permissionOf(evt) {
        const userId = String(evt?.sender?.openid ?? '').trim();
        if (!userId)
            return null;
        /** 保留四态：宿主协议 roles.resolve 认 guild/dm，频道权限走 `channel:${groupId}` scope */
        const k = evt?.chat?.kind;
        const kind = ['group', 'c2c', 'guild', 'dm'].includes(k) ? k : 'group';
        /**
         * 缓存键必须带上频道维度。
         *
         * 同一个人在同一个频道私信里的档位是稳定的，但同一串 chatId 换频道就不成立了；
         * 只用 `kind:chatId:userId` 的话，换频道后会吃到上一个频道的档位。
         */
        const guildId = String(evt?.chat?.guildId ?? '');
        const key = `${kind}:${guildId || evt?.chat?.chatId || ''}:${userId}`;
        const hit = perms.get(key);
        if (hit && Date.now() - hit.at < PERM_TTL_MS)
            return hit.value;
        try {
            const v = await rpc('roles.resolve', {
                userId, kind, chatId: String(evt?.chat?.chatId ?? ''),
                groupId: String(evt?.chat?.groupId ?? evt?.chat?.chatId ?? ''),
                /**
                 * **这两个必须传。** 宿主侧 `roles.resolve` 会拿它们拼 scope：
                 * `scopeOf({kind, guildId, groupId})` 对 guild/dm 走 `channel:${groupId}`，
                 * 缺了 guildId 就只能用频道私信的会话 id 去查频道角色 —— 查不到，
                 * 于是主人在频道里被算成「普通成员」（2026-11-17 实机：频道私信里她问
                 * 「资料卡上就写着天道酬勤」，完全不认得主人）。
                 */
                guildId,
                channelId: String(evt?.chat?.channelId ?? ''),
            });
            const value = v?.bucket ? { bucket: v.bucket, level: v.level, role: v.role } : null;
            perms.set(key, { at: Date.now(), value });
            return value;
        }
        catch (e) {
            /** 算不准就别带这几个字段：上层会按「身份不明」处理，比错报成普通成员安全 */
            log(`权限档位查询失败（按身份不明处理）：${e?.message ?? e}`);
            return null;
        }
    }
    /** 下载图片：不走 roost 的 media.fetch，直接抓 QQ 的 URL，和 ai-chat 行为一致 */
    async function collectImages(evt) {
        /** 每次收集时解析落盘目录：宿主注入 `() => dataDir()` 时跟随 per-bot */
        const imgDir = join(wantDataDir(), 'images');
        if (!(await visionOn(evt)))
            return 'off';
        /**
         * `maxImages: 0` 是「一次都不看」，语义上等于关掉看图：要返回 `'off'`，
         * 否则 `urls` 为空数组，模型会收到「发来一张图，但没取到」——把用户
         * 主动关掉的行为说成抓取失败。
         */
        if (!wantMaxImages())
            return 'off';
        /**
         * 候选图 = 本条顶层附件 + 当前消息引用里的图。
         *
         * 引用图排在前面（用户「引用这张图问这是啥」时最想要的就是它）；
         * self 图保留原 index（0,1,2…按 attachments 顺序），`describeAttachments`
         * 靠这个 index 配对文案，不能让引用图把它挤错位。引用图用「self 数量之后」
         * 的独立 index，既不撞 self，也不会被 describeAttachments 误认成 self 图。
         */
        const selfCands = (evt?.attachments ?? [])
            .filter(isImageAttachment)
            .map((a, i) => ({
            url: String(a.url), from: 'self', index: i,
            fileId: a.fileId, file_id: a.file_id, attachment: a,
        }));
        const quoteCands = [];
        for (const el of evt?.elements ?? []) {
            if (el?.type !== 'quote')
                continue;
            for (const a of (Array.isArray(el.attachments) ? el.attachments : [])) {
                if (isImageAttachment(a)) {
                    quoteCands.push({
                        url: String(a.url), from: 'quote', index: selfCands.length + quoteCands.length,
                        fileId: a.fileId, file_id: a.file_id, attachment: a,
                    });
                }
            }
        }
        const cands = [...quoteCands, ...selfCands].slice(0, wantMaxImages());
        if (!cands.length)
            return [];
        try {
            mkdirSync(imgDir, { recursive: true });
            sweep(imgDir);
        }
        catch (e) {
            log(`图片目录不可用（${e?.message ?? e}），这一轮只走内存`);
        }
        const out = [];
        /** 这一轮的上限（MB 配置热读，默认 5MB）。压缩目标也用同一个值。 */
        const cap = wantMaxBytes();
        const capKB = Math.round(cap / 1024);
        let failed = 0;
        const runPrepare = async (args) => {
            if (typeof prepareInboundImage === 'function')
                return await prepareInboundImage(args);
            /**
             * 默认走统一入口；宿主经 `shrinkImage` 注入的旧压缩器继续当内部压缩委托
             * （`compressImages` 开关写在宿主那个包装里，不能绕过）。
             */
            return await defaultPrepareInboundImage({
                ...args,
                ...(typeof shrinkImage === 'function' ? { shrink: shrinkImage } : {}),
            });
        };
        for (let i = 0; i < cands.length; i++) {
            const cand = cands[i];
            const url = cand.url;
            /** 该候选是否已有条目（成功/失败/不支持）：多段部分成功时不再重复补占位 */
            const before = out.length;
            let saved = false;
            let retried = false;
            let buf = null;
            let declared = '';
            let downloaded = false;
            let fromCache = false;
            /** 缓存开关热读：关闭态完全不碰缓存（不读不写不建目录） */
            const mc = cacheOf();
            let cacheKeys = [];
            if (mc) {
                try {
                    cacheKeys = canonicalMediaCacheKeys(cand.attachment ?? cand);
                    if (cacheKeys.length) {
                        const hit = mc.get(cacheKeys);
                        if (Buffer.isBuffer(hit) && hit.length > 0) {
                            buf = hit;
                            downloaded = true;
                            fromCache = true;
                        }
                    }
                }
                catch (e) {
                    log(`图片缓存读取失败（按未命中继续）：${e?.message ?? e}`);
                    cacheKeys = [];
                }
            }
            for (let attempt = 1; attempt <= IMAGE_TRIES && !downloaded; attempt += 1) {
                const again = () => attempt < IMAGE_TRIES;
                const wait = () => {
                    const ms = typeof retryDelayMs === 'function'
                        ? retryDelayMs(attempt)
                        : (IMAGE_RETRY_MS[attempt - 1] ?? 0);
                    return Number(ms) > 0 ? new Promise((r) => setTimeout(r, Number(ms))) : Promise.resolve();
                };
                try {
                    const res = await fetchImpl(url, {
                        signal: AbortSignal.timeout(IMAGE_ATTEMPT_TIMEOUT_MS),
                    });
                    if (!res.ok) {
                        const status = Number(res.status);
                        const retry = again() && RETRY_STATUS.has(status);
                        log(`图片下载失败（HTTP ${status}，第 ${attempt}/${IMAGE_TRIES} 次）${retry ? '，稍后重试' : ''}`);
                        if (!retry)
                            break;
                        retried = true;
                        await wait();
                        continue;
                    }
                    buf = Buffer.from(await res.arrayBuffer());
                    declared = res.headers.get('content-type') || '';
                    downloaded = true;
                }
                catch (e) {
                    /** fetch 抛错 / arrayBuffer 中途断流，都算可恢复的网络问题 */
                    log(`图片下载出错（第 ${attempt}/${IMAGE_TRIES} 次）：${e?.message ?? e}${again() ? '，稍后重试' : ''}`);
                    if (!again())
                        break;
                    retried = true;
                    await wait();
                }
            }
            /**
             * 下载成功才回填缓存：只认魔数可识别的图片字节（BMP 不缓存），
             * 失败 / 非图片 / 超单文件上限都不写（上限由缓存层 maxFileBytes 兜底）。
             */
            if (!fromCache && downloaded && buf && mc && cacheKeys.length) {
                try {
                    const magic = sniffImageType(buf);
                    if (magic && magic !== 'image/bmp')
                        mc.put(cacheKeys, buf);
                }
                catch (e) {
                    log(`图片缓存写入失败（不影响这一轮）：${e?.message ?? e}`);
                }
            }
            if (!downloaded || !buf) {
                /** 失败也留占位：后续图的原始序号不因前面失败而前移 */
                out.push({ index: cand.index, from: cand.from, url, failed: true, reason: downloadFailReason(retried) });
                failed += 1;
                continue;
            }
            /**
             * 单张图的预处理（统一入口 / 嗅探 / 落盘 / 回调）单独包一层：
             * 任一步抛异常只把这一张记成失败，继续下一张，不中断整轮取图。
             * 下载失败仍在上面的重试环里（网络可恢复），别混在一起重试。
             */
            try {
                /**
                 * 文件名只用「消息 id + 序号」。不拿 URL 里的东西拼——那串是外部输入，
                 * 带 `../` 或盘符就能写到目录外面去。
                 */
                const safeId = String(evt?.msgId || evt?.eventId || 'img').replace(/[^A-Za-z0-9-]/g, '').slice(0, 40) || 'img';
                const sniffed = sniffImageType(buf);
                const isGif = sniffed === 'image/gif';
                let pieces = null;
                let prepShrunk = false;
                if (buf.length > cap || isGif) {
                    const r = await runPrepare({
                        buf,
                        /** 用嗅探出来的类型判断 gif，别信网关统一标的 image/png */
                        mime: sniffed || declared || '',
                        maxBytes: cap,
                    });
                    if (!r || r.ok === false) {
                        const sizeKB = Math.round(buf.length / 1024);
                        log(`图片太大（${sizeKB}KB，上限 ${capKB}KB），跳过（预处理没成功）`);
                        /** 确定性失败：不重试，留带原因的占位给面板说明 */
                        out.push({ index: cand.index, from: cand.from, url, failed: true, reason: 'too-large', sizeKB, limitKB: capKB });
                    }
                    else if (!Array.isArray(r.parts) || !r.parts.length) {
                        log('图片预处理没有产出可用分段，跳过这一张');
                        out.push({ index: cand.index, from: cand.from, url, failed: true, reason: 'error' });
                    }
                    else {
                        pieces = r.parts;
                        prepShrunk = Boolean(r.shrunk);
                    }
                }
                else {
                    /** 普通图未超限且不是 GIF：零开销直通，不碰 ffmpeg */
                    pieces = [{ buf, mediaType: '', kind: 'whole' }];
                }
                if (pieces) {
                    const multi = pieces.length > 1;
                    const totalOut = pieces.reduce((n, p) => n + (p?.buf?.length || 0), 0);
                    if (!multi && prepShrunk) {
                        log(`图片太大（${Math.round(buf.length / 1024)}KB），已压到 ${Math.round(totalOut / 1024)}KB`);
                    }
                    else if (multi && pieces[0]?.kind === 'long-part') {
                        log(`长图已分段为 ${pieces.length} 段（原 ${Math.round(buf.length / 1024)}KB）`);
                    }
                    else if (multi && pieces[0]?.kind === 'gif-frames') {
                        log(`GIF 已抽帧（${pieces.length} 张，原 ${Math.round(buf.length / 1024)}KB）`);
                    }
                    let allOk = true;
                    for (let p = 0; p < pieces.length; p++) {
                        const piece = pieces[p];
                        const pbuf = piece?.buf;
                        if (!Buffer.isBuffer(pbuf) || !pbuf.length) {
                            allOk = false;
                            break;
                        }
                        /**
                         * BMP 单独走：认得出、按 `.bmp` 落盘，但**不喂给模型**（见文件头长注释）。
                         * 预处理产出的分段不会是 BMP；只有原样直通的单张原图可能走到这。
                         */
                        if (!multi && sniffImageType(pbuf) === 'image/bmp') {
                            const name = `qq-${safeId}-${i + 1}.bmp`;
                            let path = '';
                            try {
                                path = join(imgDir, name);
                                writeFileSync(path, pbuf);
                            }
                            catch (e) {
                                log(`BMP 落盘失败（${e?.message ?? e}），这一轮只给文字说明`);
                                path = '';
                            }
                            out.push({ data: '', mediaType: 'image/bmp', name, path, index: cand.index, from: cand.from, url, unsupported: true });
                            log('发来一张 BMP：模型看不了这个格式，已落盘并请对方转 PNG/JPG 重发');
                            saved = true;
                            continue;
                        }
                        const mime = String(piece?.mediaType || '') || guessMime(pbuf, declared);
                        if (!mime) {
                            log('不是认识的图片格式，跳过');
                            allOk = false;
                            break;
                        }
                        const suffix = multi ? `-p${p + 1}` : '';
                        const name = `qq-${safeId}-${i + 1}${suffix}${extOf(mime)}`;
                        let path = '';
                        try {
                            path = join(imgDir, name);
                            writeFileSync(path, pbuf);
                        }
                        catch (e) {
                            log(`图片落盘失败（${e?.message ?? e}），这一轮只走内存`);
                            path = '';
                        }
                        out.push({ data: pbuf.toString('base64'), mediaType: mime, name, path, index: cand.index, from: cand.from, url });
                        /**
                         * 落盘成功 → 告诉宿主「有这么一张图」（多段时每段各回调一次）。
                         * 放在 `out.push` 之后：先保证这一轮模型能正常看到图，再看要不要偷。
                         */
                        if (path && typeof onImageSaved === 'function') {
                            try {
                                const maybe = onImageSaved({ path, name, mime, evt, kind: String(evt?.chat?.kind || '') });
                                if (maybe && typeof maybe.then === 'function') {
                                    maybe.catch((e) => log(`收图回调失败（不影响这一轮）：${e?.message ?? e}`));
                                }
                            }
                            catch (e) {
                                log(`收图回调抛错（不影响这一轮）：${e?.message ?? e}`);
                            }
                        }
                    }
                    if (allOk)
                        saved = true;
                }
            }
            catch (e) {
                log(`图片预处理出错（${e?.message ?? e}），跳过这一张`);
                out.push({ index: cand.index, from: cand.from, url, failed: true, reason: 'error' });
            }
            /** 非图片/无可用分段等没产出任何条目的路径统一补失败占位 */
            ensureImagePlaceholder(out, before, cand, url);
            if (!saved)
                failed += 1;
        }
        if (failed) {
            const tooLarge = out.filter((x) => x.failed && x.reason === 'too-large');
            /** 预处理异常（单图隔离）同样不是「下载重试 3 次」，别混算 */
            const errored = out.filter((x) => x.failed && x.reason === 'error');
            /** 超限是确定性失败、一次都没重试；别在日志里把它算进「已重试 3 次」 */
            const retried = failed - tooLarge.length - errored.length;
            const reasons = tooLarge.map((x) => `第 ${x.index + 1} 张 ${x.sizeKB}KB 超限（上限 ${x.limitKB}KB）`);
            log(`这一轮 ${failed}/${cands.length} 张图没取到`
                + (retried > 0 ? `（其中 ${retried} 张已重试 ${IMAGE_TRIES} 次）` : '')
                + '，模型只看到文字提示'
                + (reasons.length ? `：${reasons.join('、')}（超限是确定性失败，不重试）` : ''));
        }
        return out;
    }
    /**
     * 造一条 payload。**异步**：要查权限、要下图。
     *
     * @param {object} evt       roost 的 message 事件 data
     * @param {object} o
     * @param {(text:string, extra?:object)=>Promise<any>} o.send 回复通道
     */
    return async function build(evt, { send } = {}) {
        const k = evt?.chat?.kind;
        const kind = ['group', 'c2c', 'guild', 'dm'].includes(k) ? k : 'group';
        /**
         * 用 `textOf` 而不是 `evt.content`：纯语音 / 纯图片消息的 content 是空串，
         * 内容在 attachments 里（语音看官方给的 `asrText`）。直接读 content 的话，
         * 用户发一段语音，模型收到的是空字符串。
         */
        const text = textOf(evt);
        const perm = await permissionOf(evt);
        const images = await collectImages(evt);
        try {
            const refs = imageRefsOf();
            if (refs && Array.isArray(images) && images.length)
                recordImageRefs(refs, evt, images);
        }
        catch (e) {
            log(`图片引用记录失败（不影响本轮）：${String(e?.code || 'error')}`);
        }
        const id = String(evt?.eventId || evt?.msgId || '');
        /** 已成功下载的引用图 url：文案据此说「已附上」；BMP/超限/失败仍说看不到 */
        const quotedUrls = [...new Set((Array.isArray(images) ? images : [])
                .filter((x) => x?.from === 'quote' && x?.data && !x?.failed && !x?.unsupported)
                .map((x) => x.url))];
        return {
            /**
             * 用 `eventId` 而不是随机 UUID：dsh-roost 会把它当 `source.msgId` 存进
             * 日记，而这个 id 要能反过来查账本（`msg.get` / `ledger.context`）。
             * ai-chat 在这给的是 `evt_xxx`，查不到的。
             */
            id,
            trace: String(evt?.traceId || ''),
            adapter: 'roost-host',
            eventIds: [evt?.eventId].filter(Boolean),
            chat: {
                kind,
                chatId: String(evt?.chat?.chatId ?? ''),
                /**
                 * 群名和昵称**不能互相兜底**：群名拿不到时退成发消息人的昵称，
                 * 群会话标题就会变成「我的昵称」，和私聊一模一样。
                 */
                name: kind === 'c2c' ? String(evt?.sender?.name ?? '') : String(evt?.chat?.name ?? ''),
                groupId: String(evt?.chat?.groupId ?? ''),
                /**
                 * 频道维度**必须透传**：框架 `bot/src/host/serialize.js` 已经给了
                 * `chat.guildId` / `chat.channelId`，这里以前丢了，导致下游全拿不到：
                 *   · `chatOf().sessionKey` 的 `guildId` 恒空 → 退化成按子频道分会话；
                 *   · `speakerTag` 的 `[子频道 <id>]` 只剩 `?`；
                 *   · 频道事件过滤的双保险（guildId/channelId 非空）恒不命中。
                 * 2026-11-15 核查抓到，属已上线 bug。
                 */
                guildId: String(evt?.chat?.guildId ?? ''),
                channelId: String(evt?.chat?.channelId ?? ''),
                /**
                 * 跨应用群标识（2026-11-16），**只透传**。它换不出群 openid、不能拿去
                 * 发消息；跨机器人关联仍走 identity 的「群号 ↔ openid」绑定。
                 */
                unionGroupId: String(evt?.chat?.unionGroupId ?? ''),
                uin: String(evt?.sender?.uin ?? ''),
                groupUin: String(evt?.chat?.groupUin ?? ''),
                /** 人和群分开两组：混用会让群会话读到私聊记忆 */
                aliases: kind === 'c2c'
                    ? (Array.isArray(evt?.sender?.aliases) ? evt.sender.aliases : [])
                    : (Array.isArray(evt?.chat?.groupAliases) ? evt.chat.groupAliases : []),
            },
            sender: {
                id: String(evt?.sender?.openid ?? ''),
                name: String(evt?.sender?.name ?? ''),
                uin: String(evt?.sender?.uin ?? ''),
                /**
                 * 2026-11-16 起框架会把昵称/头像一起带出来（群聊是群内昵称）：
                 * `name` 是显示名，`nickname`/`card` 是原始的两个名字，`avatar` 是原图。
                 * 只透传，不在这里挑——下游要哪个由它自己决定。
                 */
                nickname: String(evt?.sender?.nickname ?? ''),
                card: String(evt?.sender?.card ?? ''),
                avatar: String(evt?.sender?.avatar ?? ''),
                unionOpenid: String(evt?.sender?.unionOpenid ?? ''),
                ...(perm ? { bucket: perm.bucket, level: perm.level, role: perm.role } : {}),
            },
            /** 人格归 dsh-roost 自己管，这里不塞 */
            system: '',
            channel: { markdown: wantMarkdown(), files: true },
            text,
            /** 只透传：账本用它判断「（@某人）」，出站不还原 */
            mentions: Array.isArray(evt?.mentions) ? evt.mentions : [],
            quotedImageUrls: quotedUrls,
            rendered: buildRendered(evt, text, { images, quotedImageUrls: quotedUrls }),
            quoted: String(evt?.quoted ?? ''),
            images: Array.isArray(images) ? images : [],
            attachments: Array.isArray(evt?.attachments) ? evt.attachments : [],
            elements: Array.isArray(evt?.elements) ? evt.elements : [],
            history: [],
            /**
             * **没有 url / token**：回复不走 HTTP 回调，走下面的 `__channel.send`。
             * `expiresAt` 还是要给——它是排队预算（`inbound-shell` 用它算 deadline），
             * 和真正发送时的被动窗口不是一回事。
             */
            reply: { expiresAt: Date.now() + 180_000 },
            __channel: { send },
            t: { recv: Number(evt?.at) || 0, start: Date.now() },
        };
    };
}
