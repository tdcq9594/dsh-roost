/**
 * 原子写：**随机 tmp 名 + rename**。
 *
 * ## 为什么要统一
 *
 * 全仓原来有二十多份手写的「`.tmp` + `rename`」，写法各不相同，其中大半用的是
 * **固定 tmp 名**（`${file}.tmp`）。固定名只防「断电留半个文件」，**不防两个
 * 写者互盖**——两个写者同时 `writeFileSync` 同一个 tmp，后一个把前一个的内容
 * 顶掉，先完成的那次 `rename` 就把别人的半成品扶正了。`sessions.js` /
 * `delivery.js` / `pending-opening.js` 的注释里已经点过这件事，但只在三处修了。
 *
 * 这里统一成一份：随机 tmp 名 + 失败清 tmp + 可选 mode。
 *
 * ## 不是「写数据库」
 *
 * `rename` 在同一个文件系统上是原子的，所以**读到的永远是完整的旧版或完整的
 * 新版**。但没有 fsync，断电时「rename 已生效、内容还在页缓存」仍可能丢——
 * 那是另一层问题（代价是每次写都要等磁盘）。
 *
 * **这条取舍不适用于用户数据**（2026-11-28 修正）：`memory.json` / `profiles.json` /
 * 日记库这些是**用户亲手攒出来的、丢了不能重建**的内容。对它们，"原子 rename
 * 就够了"这句话只解决了"写半截"，没有解决"两个写者互相覆盖"——后者见
 * `memory.js` 的 `cacheInSync()` / `mergeWithDisk()`（写前比版本、必要则三方合并）。
 */
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
/** 临时文件名带进程号 + 随机段：同进程并发、多进程共用目录都不会撞 */
function tmpNameOf(file) {
    return join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
}
/**
 * 原子写一个文件。
 *
 * @param {string} file 目标路径
 * @param {string|Buffer} data 已经序列化好的内容
 * @param {object} [opts]
 * @param {number} [opts.mode] 文件权限（如 `0o600`）；Windows 忽略
 * @param {boolean} [opts.mkdir] 是否自动建父目录，默认 true
 * @returns {string} 目标路径
 */
export function writeFileAtomic(file, data, { mode, mkdir = true } = {}) {
    if (mkdir)
        fs.mkdirSync(dirname(file), { recursive: true });
    const tmp = tmpNameOf(file);
    /**
     * 没显式给 `mode` 时**继承目标文件现有的权限**（2026-11 复核）。
     *
     * 原子写的 tmp 是新建的，走 `0666 & ~umask`；直接 rename 过去会把原本
     * `0600` 的文件悄悄降成 `0644`。密钥类文件（`secrets/`、`api-clients.json`）
     * 正好都在这条路径上——下次谁加一个写入点忘了传 mode 就是权限泄漏。
     * Windows 上 `mode` 无意义，`statSync().mode` 拿到的值 chmod 也不会生效，
     * 所以失败一律忽略。
     */
    let useMode = mode;
    if (!useMode) {
        try {
            useMode = fs.statSync(file).mode & 0o777;
        }
        catch {
            /* 目标不存在（首次创建）：按 umask 默认即可 */
        }
    }
    try {
        fs.writeFileSync(tmp, data, useMode ? { encoding: 'utf8', mode: useMode } : 'utf8');
        /**
         * Windows 会忽略 `mode`，POSIX 上 `writeFileSync` 又受 umask 影响，
         * 所以显式再 chmod 一次；失败不算错误（FAT / 网络盘不支持）。
         *
         * **Windows 上直接跳过**（2026-12 实测）：那边 `chmod` 只能切只读位，
         * 对 `0600` 这类权限位是纯粹的空操作，却仍要走一次系统调用——本机实测
         * 0.66 ms/次，比整次小文件写（0.86 ms）还贵。原子写是热路径
         * （`usage.record()` 每轮一次、记忆落盘也在上面），白付这笔钱没有意义。
         * 需要保权限的调用点全在 POSIX（`secrets/`、`api-clients.json` 的 0600）。
         */
        if (useMode && process.platform !== 'win32') {
            try {
                fs.chmodSync(tmp, useMode);
            }
            catch { }
        }
        fs.renameSync(tmp, file);
        return file;
    }
    catch (e) {
        /** 写一半失败：tmp 留在目录里会被备份 / 扫描器当成真文件，清掉 */
        try {
            fs.rmSync(tmp, { force: true });
        }
        catch { }
        throw e;
    }
}
/**
 * 原子写 JSON。
 *
 * `indent` / `newline` 显式给：仓里两种格式都有（`JSON.stringify(x)` 紧凑、
 * `+ '\n'` 结尾），迁就现状比统一格式更重要——统一格式会让所有落盘文件在
 * 用户机器上无谓地重写一遍。
 *
 * @param {string} file
 * @param {any} value
 * @param {object} [opts] 除 `indent` / `newline` 外同 `writeFileAtomic`
 */
export function writeJsonAtomic(file, value, { indent = 2, newline = false, ...opts } = {}) {
    const text = JSON.stringify(value, null, indent);
    /**
     * `JSON.stringify(undefined)`（以及函数 / Symbol）返回 `undefined`，
     * 拼上 `'\n'` 会变成字符串 `"undefined"`——**静默写出一个坏文件**。
     * 旧写法 `writeFileSync(tmp, undefined)` 是抛 TypeError、目标文件保持原样，
     * 这里必须保持「宁可不写也不能写坏」。
     */
    if (typeof text !== 'string') {
        throw new TypeError('writeJsonAtomic 收到不可序列化的值（undefined / 函数 / Symbol）');
    }
    return writeFileAtomic(file, text + (newline ? '\n' : ''), opts);
}
