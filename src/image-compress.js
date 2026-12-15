/**
 * 超大入站图片的按需压缩。
 *
 * 零常驻依赖：只在真遇到「超过模型图片上限」时才去拿「功能包 → 媒体」里
 * 已经装好的 ffmpeg（宿主自己的可选依赖），用 spawn 传参数组，不走 shell。
 * 没装 ffmpeg / 压缩失败就返回 null，让调用方如实告诉模型「图太大」，
 * 不能因为优化失败把这一轮聊天弄挂。
 *
 * 取 exe 必须用 `resolveFfmpeg()` 而不是 `ffmpegBinary()`：后者只看本插件
 * 装到依赖目录里的那份，用户选「用系统那份 ffmpeg」（apt / brew / PATH）
 * 时它是空的，压缩会静默失效。
 *
 * 不动 gif：压成 jpeg 会丢动画，那种图宁可请对方重发。
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveFfmpeg } from './shared-deps.js';
import { dimsOf } from './image-size.js';
/** 从小到大试几档：先尽量保清晰度，实在放不下再降分辨率 / 提压缩比 */
const STEPS = [
    { width: 1600, q: 5 },
    { width: 1200, q: 7 },
    { width: 900, q: 9 },
];
const TIMEOUT_MS = 15_000;
function run(exe, args, timeoutMs = TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
        const p = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        let err = '';
        p.stderr?.on('data', (b) => { err += String(b).slice(0, 2000); });
        const timer = setTimeout(() => p.kill(), timeoutMs);
        p.on('error', (e) => { clearTimeout(timer); reject(e); });
        p.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0)
                resolve();
            else
                reject(new Error(err.trim().slice(-200) || `ffmpeg 退出码 ${code}`));
        });
    });
}
/**
 * @param {object} o
 * @param {Buffer} o.buf 原始图片字节
 * @param {string} [o.mime] 声明的类型（gif 不压）
 * @param {number} [o.maxBytes] 目标上限
 * @param {() => string} [o.ffmpeg] 注入口（测试用；默认 managed → 系统 PATH）
 * @returns {Promise<{buf:Buffer, mediaType:string, shrunk:true, fromBytes:number}|null>}
 */
export async function shrinkImage({ buf, mime = '', maxBytes = 5 * 1024 * 1024, ffmpeg = () => resolveFfmpeg().path, } = {}) {
    if (!Buffer.isBuffer(buf) || buf.length <= maxBytes)
        return null;
    if (/gif/i.test(String(mime)))
        return null;
    const exe = typeof ffmpeg === 'function' ? ffmpeg() : ffmpeg;
    if (!exe)
        return null;
    const dir = mkdtempSync(join(tmpdir(), 'roost-img-'));
    const input = join(dir, 'in.img');
    try {
        writeFileSync(input, buf);
        for (const { width, q } of STEPS) {
            const output = join(dir, `out-${width}.jpg`);
            try {
                await run(exe, [
                    '-hide_banner', '-loglevel', 'error', '-y',
                    '-i', input,
                    '-vf', `scale='min(${width},iw)':-2`,
                    '-q:v', String(q), '-frames:v', '1', output,
                ]);
                const out = readFileSync(output);
                if (out.length && out.length <= maxBytes) {
                    return {
                        buf: out,
                        mediaType: 'image/jpeg',
                        shrunk: true,
                        fromBytes: buf.length,
                    };
                }
            }
            catch {
                /* 这一档失败就试下一档；全失败交给调用方报「图太大」 */
            }
        }
        return null;
    }
    finally {
        try {
            rmSync(dir, { recursive: true, force: true });
        }
        catch { /* 临时目录删不掉不影响这一轮 */ }
    }
}
/** GIF 文件头（QQ 网关会把图统一标 image/png，不能只看 mime） */
function gifByBytes(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 6)
        return false;
    const h = buf.toString('latin1', 0, 6);
    return h === 'GIF87a' || h === 'GIF89a';
}
/** 走 GIF 块结构数帧数；解析失败返回 0（调用方按未知处理） */
function countGifFrames(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 13)
        return 0;
    let p = 13;
    const packed = buf[10];
    if (packed & 0x80)
        p += 3 * (1 << ((packed & 0x07) + 1));
    let frames = 0;
    let guard = 0;
    const len = buf.length;
    const skipSubBlocks = () => {
        while (p < len) {
            const size = buf[p++];
            if (size === 0)
                return true;
            p += size;
        }
        return false;
    };
    while (p < len && guard++ < 200000) {
        const b = buf[p++];
        if (b === 0x3b)
            break;
        if (b === 0x21) {
            if (p >= len)
                break;
            p += 1;
            if (!skipSubBlocks())
                break;
        }
        else if (b === 0x2c) {
            if (p + 9 > len)
                break;
            const ipacked = buf[p + 8];
            p += 9;
            if (ipacked & 0x80)
                p += 3 * (1 << ((ipacked & 0x07) + 1));
            if (p >= len)
                break;
            p += 1;
            if (!skipSubBlocks())
                break;
            frames += 1;
        }
        else {
            break;
        }
    }
    return frames;
}
/** 在总帧数里均匀取最多 k 个下标 */
function pickFrameIndices(total, k) {
    if (total <= 0)
        return Array.from({ length: k }, (_, i) => i);
    if (total <= k)
        return Array.from({ length: total }, (_, i) => i);
    if (k === 1)
        return [0];
    const set = new Set();
    for (let i = 0; i < k; i++)
        set.add(Math.round(i * (total - 1) / (k - 1)));
    return [...set];
}
function safeExe(ffmpeg) {
    try {
        const exe = typeof ffmpeg === 'function' ? ffmpeg() : ffmpeg;
        return typeof exe === 'string' ? exe : '';
    }
    catch {
        return '';
    }
}
/**
 * 入站图片统一预处理入口（GIF 优先抽帧 / 长图分段 / 普通图超限压缩）。
 *
 * 任何 ffmpeg / spawn / 文件异常都收敛成 `{ ok:false }`，绝不把这一轮聊天弄挂。
 * 普通图不超限时直接返回原图，**不去找 ffmpeg**（与 `shrinkImage` 同样的零开销）。
 *
 * @param {object} o
 * @param {Buffer} o.buf
 * @param {string} [o.mime] 嗅探后的类型（不要用网关声明的 content-type 判 gif）
 * @param {number} [o.maxBytes]
 * @param {() => string} [o.ffmpeg]
 * @param {number} [o.maxGifFrames] 1–9，默认 4
 * @param {number} [o.maxLongParts] 长图最多切几段
 * @param {number} [o.longSide] 长图单段目标高度上限（像素）
 * @param {number} [o.timeoutMs] 单次 ffmpeg 超时（默认 30s，不影响 shrinkImage 的 15s）
 * @param {(exe:string,args:string[])=>Promise<void>} [o.run] 测试可注入的 runner
 * @param {(buf:Buffer)=>{w:number,h:number}} [o.probe] 测试可注入的尺寸探测
 * @param {Function} [o.shrink] 旧压缩器委托（宿主经 shrinkImage 注入，保留 compressImages 开关）
 * @returns {Promise<{ok:true,parts:Array<{buf:Buffer,mediaType:string,kind:string}>,shrunk:boolean,fromBytes:number}|{ok:false,reason:string}>}
 */
export async function prepareInboundImage({ buf, mime = '', maxBytes = 5 * 1024 * 1024, ffmpeg = () => resolveFfmpeg().path, maxGifFrames = 4, maxLongParts = 4, longSide = 2048, timeoutMs = 30_000, run: runImpl = null, probe = dimsOf, shrink = null, } = {}) {
    try {
        if (!Buffer.isBuffer(buf) || buf.length === 0)
            return { ok: false, reason: 'unreadable' };
        const fromBytes = buf.length;
        const mimeStr = String(mime || '');
        const isGif = gifByBytes(buf) || /gif/i.test(mimeStr);
        const cap = Number(maxBytes) > 0 ? Number(maxBytes) : 5 * 1024 * 1024;
        const side = Math.max(64, Math.floor(Number(longSide) || 2048));
        const maxLong = Math.max(1, Math.min(16, Math.floor(Number(maxLongParts) || 4)));
        const gifN = Math.max(1, Math.min(9, Math.floor(Number(maxGifFrames) || 4)));
        let dir = '';
        const ensureDir = () => {
            if (!dir)
                dir = mkdtempSync(join(tmpdir(), 'roost-img-'));
            return dir;
        };
        const cleanup = () => {
            if (!dir)
                return;
            const d = dir;
            dir = '';
            try {
                rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
            }
            catch { /* 临时目录删不掉不影响结果 */ }
        };
        const exec = async (exe, args) => {
            if (typeof runImpl === 'function')
                return await runImpl(exe, args);
            return await run(exe, args, timeoutMs);
        };
        const readOutput = (p) => {
            try {
                const out = readFileSync(p);
                return out.length && out.length <= cap ? out : null;
            }
            catch {
                return null;
            }
        };
        let dims = { w: 0, h: 0 };
        try {
            const d = typeof probe === 'function' ? probe(buf) : null;
            const w = Math.floor(Number(d?.w) || 0);
            const h = Math.floor(Number(d?.h) || 0);
            dims = { w: w > 0 ? w : 0, h: h > 0 ? h : 0 };
        }
        catch {
            dims = { w: 0, h: 0 };
        }
        const isTall = dims.w > 0 && dims.h > side && (dims.h > side * 2 || dims.h / dims.w >= 3);
        const whole = (b, mediaType, shrunk) => ({
            ok: true,
            parts: [{ buf: b, mediaType, kind: 'whole' }],
            shrunk: Boolean(shrunk),
            fromBytes,
        });
        const shrinkPath = async () => {
            if (buf.length <= cap)
                return whole(buf, mimeStr || 'image/png', false);
            if (typeof shrink === 'function') {
                try {
                    const r = await shrink({ buf, mime: mimeStr, maxBytes: cap });
                    if (r?.buf?.length) {
                        return {
                            ok: true,
                            parts: [{ buf: r.buf, mediaType: r.mediaType || 'image/jpeg', kind: 'whole' }],
                            shrunk: true,
                            fromBytes,
                        };
                    }
                }
                catch {
                    /* 委托失败按超限收敛 */
                }
                return { ok: false, reason: 'too-large' };
            }
            const exe = safeExe(ffmpeg);
            if (!exe)
                return { ok: false, reason: 'too-large' };
            const d = ensureDir();
            const input = join(d, 'in.img');
            try {
                writeFileSync(input, buf);
            }
            catch {
                return { ok: false, reason: 'too-large' };
            }
            for (const { width, q } of STEPS) {
                const output = join(d, `out-${width}.jpg`);
                try {
                    await exec(exe, [
                        '-hide_banner', '-loglevel', 'error', '-y',
                        '-i', input,
                        '-vf', `scale='min(${width},iw)':-2`,
                        '-q:v', String(q), '-frames:v', '1', output,
                    ]);
                    const out = readOutput(output);
                    if (out)
                        return whole(out, 'image/jpeg', true);
                }
                catch {
                    /* 这一档失败试下一档 */
                }
            }
            return { ok: false, reason: 'too-large' };
        };
        try {
            if (isGif) {
                const exe = safeExe(ffmpeg);
                if (exe) {
                    const d = ensureDir();
                    const input = join(d, 'in.gif');
                    try {
                        writeFileSync(input, buf);
                        const total = countGifFrames(buf);
                        const attempts = [gifN];
                        if (gifN > 2)
                            attempts.push(2);
                        if (gifN !== 1)
                            attempts.push(1);
                        for (const k of attempts) {
                            const idxs = pickFrameIndices(total, k);
                            const n = idxs.length;
                            const cols = n === 1 ? 1 : n === 2 ? 2 : n === 3 ? 3 : 2;
                            const rows = Math.max(1, Math.ceil(n / cols));
                            const cell = Math.max(64, Math.floor(1024 / cols));
                            const expr = idxs.map((v) => `eq(n\\,${v})`).join('+');
                            const output = join(d, `gif-${k}.jpg`);
                            const vf = `select='${expr}',scale='min(${cell},iw)':-2,tile=${cols}x${rows}`;
                            try {
                                await exec(exe, [
                                    '-hide_banner', '-loglevel', 'error', '-y',
                                    '-i', input, '-vf', vf,
                                    '-frames:v', '1', '-q:v', '5', output,
                                ]);
                                const out = readOutput(output);
                                if (out) {
                                    return {
                                        ok: true,
                                        parts: [{ buf: out, mediaType: 'image/jpeg', kind: 'gif-frames' }],
                                        shrunk: true,
                                        fromBytes,
                                    };
                                }
                            }
                            catch {
                                /* 降帧数再试 */
                            }
                        }
                    }
                    catch {
                        /* 写临时文件失败等 → 走保底 */
                    }
                }
                if (buf.length <= cap)
                    return whole(buf, 'image/gif', false);
                return { ok: false, reason: 'too-large' };
            }
            if (isTall) {
                const exe = safeExe(ffmpeg);
                if (exe) {
                    const d = ensureDir();
                    const input = join(d, 'in.img');
                    try {
                        writeFileSync(input, buf);
                        const k = Math.min(maxLong, Math.max(1, Math.ceil(dims.h / side)));
                        if (k >= 2) {
                            const parts = [];
                            let failedPart = false;
                            for (let p = 0; p < k; p++) {
                                const y = p * side;
                                const segH = p === k - 1 ? dims.h - y : Math.min(side, dims.h - y);
                                if (segH <= 0)
                                    break;
                                let got = null;
                                for (const { width, q } of STEPS) {
                                    const output = join(d, `part-${p}-${width}.jpg`);
                                    const vf = `crop=iw:${segH}:0:${y},scale='min(${width},iw)':-2`;
                                    try {
                                        await exec(exe, [
                                            '-hide_banner', '-loglevel', 'error', '-y',
                                            '-i', input, '-vf', vf,
                                            '-q:v', String(q), '-frames:v', '1', output,
                                        ]);
                                        const out = readOutput(output);
                                        if (out) {
                                            got = out;
                                            break;
                                        }
                                    }
                                    catch {
                                        /* 下一档 */
                                    }
                                }
                                if (!got) {
                                    failedPart = true;
                                    break;
                                }
                                parts.push({ buf: got, mediaType: 'image/jpeg', kind: 'long-part' });
                            }
                            if (!failedPart && parts.length >= 2) {
                                return { ok: true, parts, shrunk: true, fromBytes };
                            }
                        }
                    }
                    catch {
                        /* 分段失败回退旧路径 */
                    }
                }
                return await shrinkPath();
            }
            if (buf.length <= cap)
                return whole(buf, mimeStr || 'image/png', false);
            return await shrinkPath();
        }
        finally {
            cleanup();
        }
    }
    catch {
        return { ok: false, reason: 'too-large' };
    }
}
