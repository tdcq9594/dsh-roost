/**
 * 扩展市场多版本解析（U50 批 1）。
 *
 * 零 IO、零副作用：只把索引条目的 `versions[]` 规范化成可比较 / 可选择的列表，
 * 并在安装前把「用户要装哪个版本」解析成一份**生效视图**（`view`）。
 * 后续的撤回、哈希、缓存键、下载、落位、`.source.json` 记录全部拿 `view`
 * 与解析结果走，不再直接读顶层条目 —— 旧索引（没有 `versions`）在这里被
 * 合成单版本，路径与今天完全一致。
 *
 * 版本排序复用 `version.ts` 的 `compareVersion`，不新造比较函数。
 */
import { compareVersion } from './version.js';
const SHA_RE = /^[0-9a-f]{64}$/i;
function isObj(x) {
    return Boolean(x) && typeof x === 'object' && !Array.isArray(x);
}
function normSha(v) {
    if (typeof v !== 'string')
        return '';
    const s = v.trim();
    return SHA_RE.test(s) ? s.toLowerCase() : '';
}
function normStr(v) {
    return typeof v === 'string' ? v.trim() : '';
}
/** 版本号：非字符串 / 空白 / 含路径符 / 控制字符一律非法。 */
function validVersionString(v) {
    if (typeof v !== 'string')
        return '';
    const s = v.trim();
    if (!s)
        return '';
    if (/[\\/]/.test(s) || s.includes('..') || /^[a-zA-Z]:/.test(s) || /[\x00-\x1f]/.test(s))
        return '';
    return s;
}
/** 条目内相对路径：拒绝对路径 / 盘符 / 反斜杠 / `..` 段。 */
function normPath(v) {
    const p = normStr(v);
    if (!p)
        return '';
    if (/^[a-zA-Z]:/.test(p) || p.startsWith('/') || p.startsWith('\\') || p.includes('\\') || p.includes('\0'))
        return '';
    if (p.split('/').some((seg) => seg === '..'))
        return '';
    return p;
}
/**
 * 把一条版本记录规范成内部项。
 *
 * `legacy: true` 时用于「没有 versions 的旧索引 / 顶层合成项」：允许顶层
 * `version` 缺失（过渡期 kind-less 条目），其它字段校验同一套。
 */
function itemOf(src, { legacy = false } = {}) {
    if (!isObj(src))
        return { error: '版本项不是对象，已忽略' };
    const version = legacy ? normStr(src.version) : validVersionString(src.version);
    if (!legacy && !version)
        return { error: '版本项缺合法 version，已忽略' };
    const path = normPath(src.path);
    if (!path)
        return { error: `版本 ${version || '(空)'} 缺合法 path，已忽略` };
    const sha256 = normSha(src.sha256);
    if (!sha256)
        return { error: `版本 ${version || '(空)'} 缺合法 sha256，已忽略` };
    const item = { version, path, sha256 };
    const v2 = normSha(src.sha256_v2);
    if (v2)
        item.sha256_v2 = v2;
    const minHost = normStr(src.minHost);
    if (minHost)
        item.minHost = minHost;
    if (src.revoked === true)
        item.revoked = true;
    const releasedAt = normStr(src.releasedAt);
    if (releasedAt)
        item.releasedAt = releasedAt;
    return { item };
}
/**
 * 规范化索引条目的版本列表。
 *
 * 语义：
 *   · 无 `versions` / 空数组 / 非数组 → 按单版本处理（顶层 version/path/sha256）；
 *   · `versions` 项按 `compareVersion` 降序；
 *   · 重复版本去重（保留先出现项；若后出现项与顶层一致则改留顶层项）；
 *   · 缺合法 `sha256` / `path` / `version` 的项被忽略，原因写进 `errors`；
 *   · 非对象条目 / 全部项都非法 → `ok:false, versions:[]`，不抛。
 */
export function normalizeVersions(entry) {
    const errors = [];
    if (!isObj(entry))
        return { ok: false, versions: [], errors: ['索引条目不是对象'] };
    const raw = entry.versions;
    if (raw === undefined || raw === null) {
        const r = itemOf(entry, { legacy: true });
        if (r.item)
            return { ok: true, versions: [r.item], errors: [] };
        return { ok: false, versions: [], errors: [r.error || '条目缺可用的版本字段'] };
    }
    if (!Array.isArray(raw) || raw.length === 0) {
        errors.push('versions 不是非空数组，按单版本处理');
        const r = itemOf(entry, { legacy: true });
        if (r.item)
            return { ok: true, versions: [r.item], errors };
        errors.push(r.error || '条目缺可用的版本字段');
        return { ok: false, versions: [], errors };
    }
    const out = [];
    const seen = new Map();
    const topVer = normStr(entry.version);
    const topPath = normPath(entry.path);
    const topSha = normSha(entry.sha256);
    const matchesTop = (it) => Boolean(topVer) && it.version === topVer && it.path === topPath && it.sha256 === topSha;
    for (let i = 0; i < raw.length; i += 1) {
        const r = itemOf(raw[i]);
        if (!r.item) {
            errors.push(`versions[${i}]：${r.error}`);
            continue;
        }
        const it = r.item;
        const at = seen.get(it.version);
        if (at !== undefined) {
            if (matchesTop(it) && !matchesTop(out[at]))
                out[at] = it;
            errors.push(`版本 ${it.version} 重复，已忽略后出现项`);
            continue;
        }
        seen.set(it.version, out.length);
        out.push(it);
    }
    out.sort((a, b) => compareVersion(b.version, a.version));
    return { ok: out.length > 0, versions: out, errors };
}
/**
 * 给面板 / `list()` 用的版本选择列表（按 `compareVersion` 降序）。
 *
 * 每项：`{ version, latest, current, compatible, downgrade?, revoked?, releasedAt?, minHost? }`。
 *   · `latest`：排序首项；
 *   · `current`：与 `opts.installedVersion` 精确相等；
 *   · `compatible`：`minHost` 存在且给了 `hostVersion` 时按版本比较，否则视为兼容；
 *   · `downgrade`：低于已装版本时为 true（仅当传了 `installedVersion`）；
 *   · 已装版本不在 `versions` 列表里时，在末尾补一条 `current:true` 的展示项。
 */
export function versionChoices(entry, opts = {}) {
    const installedVersion = normStr(opts?.installedVersion);
    const hostVersion = normStr(opts?.hostVersion);
    const norm = normalizeVersions(entry);
    let items = norm.versions;
    if (!items.length && isObj(entry)) {
        /** 旧索引缺哈希等坏条目也把顶层版本展示出来，别让面板「一条版本都没有」 */
        const version = normStr(entry.version);
        if (version || entry.version !== undefined) {
            const display = { version, path: normPath(entry.path), sha256: normSha(entry.sha256) };
            const minHost = normStr(entry.minHost);
            if (minHost)
                display.minHost = minHost;
            if (entry.revoked === true)
                display.revoked = true;
            const releasedAt = normStr(entry.releasedAt);
            if (releasedAt)
                display.releasedAt = releasedAt;
            items = [display];
        }
    }
    const entryRevoked = isObj(entry) && entry.revoked === true;
    const revokedList = isObj(entry) && Array.isArray(entry.revoked) ? entry.revoked : [];
    const out = items.map((it, i) => {
        const choice = {
            version: it.version,
            latest: i === 0,
            current: Boolean(installedVersion) && it.version === installedVersion,
            compatible: true,
        };
        if (it.minHost && hostVersion && compareVersion(hostVersion, it.minHost) < 0)
            choice.compatible = false;
        if (installedVersion && it.version && compareVersion(it.version, installedVersion) < 0)
            choice.downgrade = true;
        if (it.revoked === true || entryRevoked || revokedList.includes(it.version))
            choice.revoked = true;
        if (it.releasedAt)
            choice.releasedAt = it.releasedAt;
        if (it.minHost)
            choice.minHost = it.minHost;
        return choice;
    });
    if (installedVersion && !out.some((c) => c.version === installedVersion)) {
        out.push({ version: installedVersion, latest: false, current: true, compatible: true });
    }
    return out;
}
/**
 * 解析「要装哪个版本」。
 *
 * 返回：
 *   · `{ ok:true, view, version, downgrade? }`：`view` 是后续下载/校验/落位/
 *     `.source.json` 的生效条目；`version` 为空/undefined 时 `view === entry`
 *     （旧路径零变化），显式版本时 `view` 的 `version/path/sha256(/sha256_v2)`
 *     切到对应版本项（`path` 指向 `archive/<id>/<version>` 这类归档目录）；
 *   · `{ ok:false, reason, message, available?, need?, have? }`：
 *     `version_not_found` / `version_invalid` / `host_too_old` / `revoked`。
 *
 * `opts.installedVersion` 用于降级判定（缺省回退顶层版本比较，见报告）；
 * `opts.hostVersion` 缺省/空串时跳过 `minHost` 检查。
 */
export function resolveVersionEntry(entry, version, opts = {}) {
    const hostVersion = normStr(opts?.hostVersion);
    const installedVersion = normStr(opts?.installedVersion);
    if (!isObj(entry)) {
        return { ok: false, reason: 'version_invalid', message: '索引条目不是对象，无法解析版本' };
    }
    const topVersion = normStr(entry.version);
    const isDefault = version === undefined || version === null || version === '';
    if (isDefault) {
        if (entry.revoked === true) {
            return { ok: false, reason: 'revoked', message: '扩展已被撤回，拒绝安装' };
        }
        const norm = normalizeVersions(entry);
        const topItem = topVersion
            ? norm.versions.find((v) => v.version === topVersion)
            : norm.versions[0];
        if (topItem && topItem.revoked === true) {
            return { ok: false, reason: 'revoked', message: `版本 ${topItem.version} 已被撤回，拒绝安装` };
        }
        if (topItem && topItem.minHost && hostVersion && compareVersion(hostVersion, topItem.minHost) < 0) {
            return {
                ok: false, reason: 'host_too_old',
                message: `该扩展需要宿主版本 ≥ ${topItem.minHost}（当前 ${hostVersion}）`,
                need: topItem.minHost, have: hostVersion,
            };
        }
        return { ok: true, view: entry, version: topVersion || topItem?.version || '' };
    }
    if (typeof version !== 'string') {
        return { ok: false, reason: 'version_invalid', message: `版本号必须是字符串（收到 ${typeof version}）` };
    }
    const wanted = validVersionString(version);
    if (!wanted) {
        return { ok: false, reason: 'version_invalid', message: `版本号非法：${String(version)}` };
    }
    const norm = normalizeVersions(entry);
    const hit = norm.versions.find((v) => v.version === wanted);
    if (!hit) {
        const available = norm.versions.map((v) => v.version).filter((v) => Boolean(v));
        return {
            ok: false, reason: 'version_not_found',
            message: `索引里没有 ${entry.id ?? '该扩展'} 的版本 ${wanted}${available.length ? `（可用：${available.join('、')}）` : ''}`,
            available,
        };
    }
    if (hit.revoked === true || entry.revoked === true || (Array.isArray(entry.revoked) && entry.revoked.includes(wanted))) {
        return { ok: false, reason: 'revoked', message: `版本 ${wanted} 已被撤回，拒绝安装` };
    }
    if (hit.minHost && hostVersion && compareVersion(hostVersion, hit.minHost) < 0) {
        return {
            ok: false, reason: 'host_too_old',
            message: `版本 ${wanted} 需要宿主版本 ≥ ${hit.minHost}（当前 ${hostVersion}）`,
            need: hit.minHost, have: hostVersion,
        };
    }
    const view = { ...entry, version: hit.version, path: hit.path, sha256: hit.sha256 };
    if (hit.sha256_v2)
        view.sha256_v2 = hit.sha256_v2;
    else
        delete view.sha256_v2;
    const base = installedVersion || topVersion;
    const downgrade = Boolean(base) && compareVersion(hit.version, base) < 0;
    return { ok: true, view, version: hit.version, ...(downgrade ? { downgrade: true } : {}) };
}
