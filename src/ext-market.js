/**
 * 扩展市场：索引 → 下载校验 → 原子落位 → 权限初始化 → 受管块同步
 * =================================================================
 *
 * 复用插件仓的 `index.json`（方案 §8「不新建仓库」），但**不复用框架仓的
 * `market.js` 进程**：那个模块跑在 qq-bot-roost 里、装的是框架插件；扩展要装到
 * dsh-roost 自己的 `<dataDir>/extensions/`，跨进程。这里只抄它的形态
 * （安全 URL 校验 / 索引结构 / 更新按哈希判），落位全部走阶段 1 的
 * `ext-registry.install()` —— 那份已经有原子 rename、foreign 保护、`.source.json`。
 *
 * 五条硬约束：
 *   1. 索引地址只允许 https（本机回环可 http），`file://` / 内网一律拒；
 *   2. 下载后先算目录哈希，与索引的 `sha256` 比对，不一致不落位；
 *   3. 先写暂存目录，校验通过才 `registry.install()` 原子上位；
 *   4. `revoked` 条目拒装；已装实例由 `revoke()` 加 `forceDeny`（跨档硬否决）；
 *   5. 受管块由 `ext-patch.js` 生成，只含引用名与固定 `command`，
 *      **不接受扩展仓下发的任何 `env` / `!!js` / YAML tag**（§8.2 第 3 条）。
 */
import fs from 'node:fs';
import { isIP } from 'node:net';
import { assertSafeUrl } from './ssrf.js';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { dataDir } from './config.js';
import { EXT_ID_RE, MANIFEST_FILE, sensitiveScopesOf, unknownScopesOf, validateManifest } from './ext-registry.js';
import { verifyIndexWithSig, settleInstallClient } from './ext-trust.js';
import { hashDir, extractTarGz, pickSubtree, writeFiles, rmrfSync } from './ext-bundle.js';
import { normalizeTags, categoryOf, filterMarketRows, facetsOf, phaseView, progressExpired } from './market-browse.js';
import { deriveTier, riskLines, installNotice } from './ext-tier.js';
import { SCRIPT_ENTRY, SCRIPT_ID_RE, SCRIPT_MAX_BYTES, SCRIPT_SOURCE_FILE, describePerms, normalizePerms, permNotice, resolveScriptRuntime, scriptRootOf, scriptsEnabled, sha256Of, } from './ext-script-perms.js';
import { EXT_REPO, giteeRepoOf } from './repo.js';
import { forgetInProcess } from './ext-inprocess.js';
import { isOff } from './toggle.js';
import { versionChoices, resolveVersionEntry } from './ext-versions.js';
import { normalizePins, deletePin, decideUpdate, pinnedRow, validPinVersion } from './ext-pins.js';
import { parseGithubSource, tarballUrlOf, assertSourceTarballUrl, resolveCommitMeta, sourceRecordOf, } from './ext-source.js';
/** 读一份 JSON：读不到返回 null（清单损坏时按「没有 scope 声明」处理，不崩）。 */
function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    catch {
        return null;
    }
}
/** 048（P2-10）：校验失败保持停用/未启用时，释放已在生效的进程内模块与钩子。 */
function forgetIfDisabled(clientStore, id) {
    try {
        const cur = typeof clientStore?.get === 'function' ? clientStore.get(`ext:${id}`) : null;
        if (!cur || isOff(cur.enabled))
            forgetInProcess(id, 'disable');
    }
    catch { /* 清缓存失败不影响停用判定 */ }
}
/** 025：检查更新完成文案（放模块级，避免 detectUpdates 复杂度随文案分支上涨） */
function updatesFoundMessage(count) {
    return count ? `发现 ${count} 个可更新扩展` : '都是最新版';
}
/** 025：批量更新收尾终态（有失败行 → failed，否则 done） */
function batchEndPhase(failedCount) {
    return failedCount ? 'failed' : 'done';
}
/** 025：批量更新逐行进度文案（放模块级，避免 updateAll 复杂度随文案拼接上涨） */
function batchRowLabel(row, index, total) {
    return `正在更新 ${row.name || row.id}（${index}/${total}）`;
}
/**
 * 025：list 取索引失败时返回「上次缓存（stale）」或结构化失败（ok:false）。
 * 索引失败不再直接 throw：宿主会回 500，前端会把失败响应当成列表覆盖。
 */
async function resolveListIndex(load, cacheOf, scriptsEnabled) {
    try {
        return { idx: await load() };
    }
    catch (e) {
        const message = `索引拉取失败：${e?.message ?? e}`;
        const cached = cacheOf();
        if (cached?.value) {
            return {
                idx: cached.value,
                staleMeta: { stale: true, cachedAt: cached.at, message: `${message}（显示的是上次缓存）` },
            };
        }
        return {
            failure: {
                ok: false, reason: 'index_failed', message,
                ...(e?.code ? { code: e.code } : {}),
                rows: [], total: 0, facets: { categories: [], tags: [] },
                repo: '', branch: 'main', scriptsEnabled, scripts: [],
            },
        };
    }
}
/** 025：列表里对被索引标 revoked 的已装实例联动 revoke（幂等，失败旁路） */
function autoRevokeRevoked(idx, local, revokeFn) {
    for (const e of pickExtensions(idx)) {
        if (local.get(e.id) && isRevoked(idx, e)) {
            try {
                revokeFn(e.id, { reason: '索引标记 revoked' });
            }
            catch { /* 旁路 */ }
        }
    }
}
export const EXT_KIND = 'dsh-extension';
/** 官方插件仓。GitHub 与 Gitee 的 owner 不同，换算见 ./repo.js */
export const DEFAULT_EXT_REPO = EXT_REPO;
export const DEFAULT_EXT_INDEX_URL = `https://raw.githubusercontent.com/${DEFAULT_EXT_REPO}/main/index.json`;
function isLoopbackHost(host) {
    const h = String(host ?? '').replace(/^\[|\]$/g, '');
    return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}
/**
 * 索引地址白名单。`file://` 会让本地文件变成「远程索引」，内网 http 可被
 * 中间人替换成任意 `command` —— 默认两者都拒。本机回环留给测试与自建镜像。
 *
 * **内网 http 镜像要显式放行**（`allowPrivate`，来自 `security.ssrf.allowPrivate`）：
 * 自建镜像多半是 `http://192.168.x.x/index.json`，一路 https 强求等于把这个
 * 用法堵死。放行之后**运行期仍由 `ssrf.js` 逐 IP 校验**（`marketGuardOpts`
 * 已经把 allowPrivate 传下去了），所以这里只是「静态白名单」这一层松口，
 * 不是把 SSRF 防护整个关掉。
 *
 * @param {string} raw
 * @param {{allowPrivate?:boolean}} [o]
 */
export function assertSafeIndexUrl(raw, { allowPrivate = false } = {}) {
    let u;
    try {
        u = new URL(String(raw));
    }
    catch {
        throw new Error('索引地址不是合法 URL');
    }
    if (u.protocol === 'https:')
        return u.href;
    if (u.protocol !== 'http:')
        throw new Error('索引地址必须是 http(s)');
    if (isLoopbackHost(u.hostname))
        return u.href;
    if (allowPrivate)
        return u.href;
    throw new Error('索引地址必须是 https（或本机回环 http）；要用内网 http 镜像，先在「安全 → 网络访问」里打开「允许访问内网」');
}
/**
 * 一条索引记录是不是 DSH 扩展。
 *
 * 优先认 `kind`。过渡期兼容：索引还没按 kind 升级时，扩展条目没有 `version`
 * 且带 `transport` —— 用这个特征认，避免「索引没重签就一个扩展都看不到」。
 */
export function isExtensionEntry(entry) {
    if (!entry || typeof entry !== 'object')
        return false;
    if (entry.kind === EXT_KIND)
        return true;
    return !entry.kind && typeof entry.transport === 'string' && !entry.version;
}
export function pickExtensions(index) {
    const list = Array.isArray(index?.plugins) ? index.plugins : [];
    return list.filter(isExtensionEntry);
}
/**
 * 单文件脚本条目（任务 032）。
 *
 * 索引里与 `plugins` **并存**的一段：`index.scripts`。宿主只读不写
 * （生成索引是 `build-index` 的事），所以这里只做「认形状」，不做规范化落盘。
 *
 * 字段：
 *   `{ id, version, url, sha256, sha256_v2?, size, permissions: string[],
 *      entry?: 'index.mjs', name?, description? }`
 *
 * `entry` 收进来但**不采信**：落位后的入口固定是 `index.mjs`。允许索引改写
 * 入口名，等于允许它往 `../` 或绝对路径上指（`safeJoin` 会拒，但没必要
 * 留一个必然失败的旋钮）。写了别的值只当「声明不一致」拒装。
 */
export function pickScripts(index) {
    const list = Array.isArray(index?.scripts) ? index.scripts : [];
    return list.filter((e) => e && typeof e === 'object' && !Array.isArray(e));
}
/**
 * 脚本条目的**装前校验**（缺一不可）。
 *
 * 四条硬门槛（任务 032 §3.3）：
 *   1. `size` 是 ≤ 256 KB 的非负整数 —— 这是「先看大小再下载」的那道闸；
 *   2. `sha256`（或 `sha256_v2`）是 64 位 hex —— 没有它就无法校验内容，
 *      等于「索引说什么就装什么」；
 *   3. `permissions` 全部落在 `SCRIPT_PERMS` 内 —— 未知权限一律拒，
 *      不做「先放过、以后再说」；
 *   4. `id` 符合 `SCRIPT_ID_RE`，`entry` 写了就必须是 `index.mjs`。
 *
 * 返回 `errors` 而不是抛：面板要把原因逐条显示给用户。
 */
export function validateScriptEntry(entry) {
    const errors = [];
    const id = String(entry?.id ?? '');
    if (!SCRIPT_ID_RE.test(id))
        errors.push(`id 不合法（需匹配 ${SCRIPT_ID_RE}）：${id || '(空)'}`);
    const entryName = entry?.entry === undefined ? SCRIPT_ENTRY : String(entry.entry ?? '');
    if (entryName !== SCRIPT_ENTRY)
        errors.push(`entry 只能是 ${SCRIPT_ENTRY}（实际 ${entryName || '(空)'}）`);
    const size = Number(entry?.size);
    if (!Number.isFinite(size) || size < 0 || Math.floor(size) !== size) {
        errors.push('缺 size（字节数，必须是整数）');
    }
    else if (size > SCRIPT_MAX_BYTES) {
        errors.push(`超过 ${SCRIPT_MAX_BYTES / 1024}KB（声明 ${Math.round(size / 1024)}KB），拒绝安装`);
    }
    const { legacy, current } = entryScriptHashes(entry);
    if (!legacy && !current)
        errors.push('缺 sha256（64 位 hex），无法校验内容，拒绝安装');
    const perm = normalizePerms(entry?.permissions);
    errors.push(...perm.errors);
    return {
        ok: errors.length === 0,
        errors,
        id,
        /** 权威哈希：新字段在就用新的（与扩展同口径） */
        sha256: current || legacy,
        sha256Legacy: legacy,
        sha256Current: current,
        size: Number.isFinite(size) ? size : 0,
        permissions: perm.perms,
        unknown: perm.unknown,
    };
}
/** 脚本条目声明的哈希：`sha256`（老）/ `sha256_v2`（新），与扩展同一套字段名。 */
function entryScriptHashes(entry) {
    const out = { legacy: '', current: '' };
    const v1 = String(entry?.sha256 ?? '').toLowerCase();
    const v2 = String(entry?.sha256_v2 ?? '').toLowerCase();
    if (/^[0-9a-f]{64}$/.test(v1))
        out.legacy = v1;
    if (/^[0-9a-f]{64}$/.test(v2))
        out.current = v2;
    return out;
}
/**
 * 索引条目声明的「各族哈希」。
 *
 * 2026-11-22 的坑：索引按 algo2（排除文档）重算，运行中的 1.4.0 还按 algo1
 * 校验，带 README 的包一律 sha256 不匹配。插件仓现在双写：
 *   · `sha256`    —— algo1，老版本 1.4.0 认这个，保证旧用户装得上；
 *   · `sha256_v2` —— algo2，新版本优先用这个，文档/运行时状态不进指纹。
 * 旧索引只有 `sha256` 且值是 algo2，新安装器两个算法都算一遍、认任一匹配，
 * 过渡期不会把用户卡在「索引刚换、客户端还没升」的窗口里。
 */
export function entryHashes(entry) {
    const out = { legacy: '', current: '' };
    const v1 = String(entry?.sha256 ?? '').toLowerCase();
    const v2 = String(entry?.sha256_v2 ?? '').toLowerCase();
    if (/^[0-9a-f]{64}$/.test(v1))
        out.legacy = v1;
    if (/^[0-9a-f]{64}$/.test(v2))
        out.current = v2;
    return out;
}
/** 用于展示 / 更新判定的权威哈希：新字段在就用新的，否则退回老字段。 */
function entryHash(entry) {
    const { legacy, current } = entryHashes(entry);
    return current || legacy;
}
/**
 * 已装实例记录的 sha256 是否等于索引声明的**任一算法**结果。
 *
 * 老版本 1.4.0 装扩展时 `.source.sha256` 记的是 algo1 值；索引双写后权威值
 * 变成 algo2。两个哈希是针对同一份磁盘内容算的，不该因为算法换代就误判成
 * 「有新版 / 需要重装」——用户装的代码一个字都没变。
 */
function installedMatchesDeclared(installed, entry) {
    const sha = String(installed ?? '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha))
        return false;
    const { legacy, current } = entryHashes(entry);
    return sha === current || sha === legacy;
}
/** 撤回：顶层 `revoked:[id]`，或条目上 `revoked:true` / `revoked:[version]`。 */
export function isRevoked(index, entry) {
    const top = Array.isArray(index?.revoked) ? index.revoked : [];
    if (top.includes(entry?.id))
        return true;
    const r = entry?.revoked;
    if (r === true)
        return true;
    if (Array.isArray(r) && r.includes(entry?.version))
        return true;
    return false;
}
/**
 * 索引与分发包的**来源**。
 *
 * 为什么要有这个：`raw.githubusercontent.com` 与 `codeload.github.com` 在国内
 * 经常被重置（面板报「连接被重置」），而市场读的就是这两个域名。我们自己一直在
 * 同步 Gitee 镜像，同一个 `index.json` 两边字节数完全一致（实测 14981），
 * 归档结构也一样是「单层顶层目录」——所以换源只是换两个 URL，不用改下载逻辑。
 *
 *   · `github` 默认，官方源
 *   · `gitee`  镜像源（同一份仓库，`raw` 会 302 到 `raw.giteeusercontent.com`）
 *   · `custom` 自建镜像 / 内网源，地址由用户填（仍要过 `assertSafeIndexUrl`）
 */
export const MARKET_SOURCES = ['github', 'gitee', 'custom'];
/**
 * 覆盖 / 删除手写目录的整目录备份，默认保留天数。
 * 与 `config.extensions.backupKeepDays` 的默认值一致；配置读不到时退回它。
 */
export const BACKUP_KEEP_DEFAULT_DAYS = 7;
/**
 * 包缓存（`<tmpRoot>/.pkg/`）的保留上限。
 *
 * 为什么要上限：缓存命中是「确认权限后不再重下整包」的前提，但没人确认就关
 * 面板的那些包会一直留在盘上；`install()` 开头顺手清一次最省事——**不起定时器**
 * （`test/timers.test.js` 钉着 host.js 的定时器创建点数量，后台清理也不该凭空
 * 多一个常驻任务）。
 *
 * 天数走 `config.extensions.pkgCacheDays`，读不到 / 不合法就按 7 天。
 */
export const PKG_CACHE_DAYS_DEFAULT = 7;
/** 缓存条数上限：超过就按 `at` 从旧到新删到限额内。 */
export const PKG_CACHE_MAX_ENTRIES = 20;
/** 缓存总体积上限（512 MB）：整仓归档动辄几十 MB，20 份也能吃掉不少盘。 */
export const PKG_CACHE_MAX_BYTES = 512 * 1024 * 1024;
/** 仓库 slug（`owner/repo`）与分支 → 索引地址 */
export function indexUrlFor({ source = 'github', indexUrl = '', repo = '', branch = 'main' } = {}) {
    const src = MARKET_SOURCES.includes(source) ? source : 'github';
    if (src === 'custom')
        return String(indexUrl ?? '').trim();
    if (!repo)
        return DEFAULT_EXT_INDEX_URL;
    const ref = encodeURIComponent(branch || 'main');
    return src === 'gitee'
        ? `https://gitee.com/${giteeRepoOf(repo)}/raw/${ref}/index.json`
        : `https://raw.githubusercontent.com/${repo}/${ref}/index.json`;
}
/**
 * 索引的**多源候选**：主源在前、镜像在后，去重后返回。
 *
 * 目的只有一个——主源慢或被墙时能自动走镜像，而不是让「市场」整个不可用。
 * `raw.githubusercontent.com` 与 `gitee.com` 在国内的可用性经常一边好一边坏，
 * 同一份 `index.json` 两边字节一致，换源不需要改任何解析逻辑。
 *
 * 顺序：
 *   · 主源（用户配的那个）永远第一，正常路径**不会**多打一次镜像；
 *   · `github` / `gitee` 互为镜像，主源是其中之一时把另一个排后面；
 *   · 配了 `custom` 时 custom 第一，github / gitee 仍作为后备（自建源可能没网，
 *     也可能就是唯一可用的，两种都要能兜住）；
 *   · 主源不是 `custom` 且有自建地址时，custom 排最后。
 *
 * 去重是必须的：`repo` 为空时 github / gitee 都落到 `DEFAULT_EXT_INDEX_URL`，
 * 不去重就等于把主源再打一遍。
 *
 * 注意：候选**逐个**过 SSRF 校验（`custom` 可能是私网地址），不能只校验主源。
 */
export function indexUrlCandidates({ source = 'github', indexUrl = '', repo = '', branch = 'main' } = {}) {
    const primary = MARKET_SOURCES.includes(String(source)) ? String(source) : 'github';
    const out = [];
    const push = (src) => {
        try {
            const u = String(indexUrlFor({ source: src, indexUrl, repo, branch }) || '').trim();
            if (u && !out.includes(u))
                out.push(u);
        }
        catch { /* 单个候选算不出来不影响其它 */ }
    };
    push(primary);
    if (primary === 'custom') {
        push('github');
        push('gitee');
    }
    else if (primary === 'github')
        push('gitee');
    else if (primary === 'gitee')
        push('github');
    if (primary !== 'custom' && String(indexUrl ?? '').trim())
        push('custom');
    /** `custom` 却没填地址时 indexUrlFor 返回空串：退回默认源，与改前 indexUrlNow() 一致 */
    if (!out.length)
        out.push(DEFAULT_EXT_INDEX_URL);
    return out;
}
/** 仓库 slug 与分支 → 整仓归档地址（两边都是「单层顶层目录」的 tar.gz） */
function tarballUrl(repo, branch = 'main', source = 'github') {
    const ref = encodeURIComponent(branch || 'main');
    return source === 'gitee'
        ? `https://gitee.com/${giteeRepoOf(repo)}/repository/archive/${ref}.tar.gz`
        : `https://codeload.github.com/${repo}/tar.gz/refs/heads/${ref}`;
}
/** 允许的分发包主机：与索引一样属于供应链入口，不能放开到任意 https。 */
const TARBALL_HOSTS = new Set(['codeload.github.com', 'github.com', 'objects.githubusercontent.com', 'gitee.com']);
/**
 * 代码里写死、不归攻击者控制的供应链主机。它们的 DNS 结果**不参与**
 * 逐 IP 网段校验（别的检查照旧）：
 *
 *   · 这几个域名不存在 rebinding 的余地——谁也没法把
 *     `raw.githubusercontent.com` 指到自己内网；
 *   · 但 Clash / mihomo 的 fake-ip 模式默认把 `198.18.0.0/16` 当假地址池，
 *     这些域名会被解析成 `198.18.x.x`，逐 IP 校验把它当保留段拒掉，
 *     结果「挂了代理的正常用户」插件市场永远打不开（1.3.1 实测报错：
 *     `域名解析到内网地址 198.18.0.32，拒绝访问`）。
 *
 * 官方实现（openclaw 的 `ssrf-guard.ts`）也是同样的取舍：QQ 官方域名白名单免解析。
 */
const TRUSTED_HOSTS = ['raw.githubusercontent.com', 'github.com', 'codeload.github.com',
    'objects.githubusercontent.com',
    /** Gitee 镜像：`raw` 会 302 到 `raw.giteeusercontent.com`，两个都要认 */
    'gitee.com', 'raw.giteeusercontent.com'];
/**
 * 把 `config.security.ssrf` 翻成 `assertSafeUrl` 的选项。
 *
 * 1.3.1 的两个字段是**死配置**：`allowPrivate` / `allowHosts` 写进 config 后
 * 没有任何一处读它，面板上「显式放行的域名：N 个」读的是个没人用的字段。
 * 这里补上接线，同时做三道收窄：
 *   · 字面 IP 不进白名单（白名单是「哪个域名可以访问」，不是「哪个 IP」）；
 *   · 索引主机只在它是域名时才当可信（本机镜像走 `allowLoopback`）；
 *   · `allowPrivate` 只放开局域网私有段，回环 / 云元数据 / 保留段仍由
 *     `ssrf.js` 的 `blockedIp` 拦。
 */
export function marketGuardOpts(ssrfCfg, indexUrl = DEFAULT_EXT_INDEX_URL) {
    const cfg = ssrfCfg && typeof ssrfCfg === 'object' ? ssrfCfg : {};
    const allowHosts = (Array.isArray(cfg.allowHosts) ? cfg.allowHosts : [])
        .map((h) => String(h ?? '').trim().toLowerCase())
        .filter((h) => h && !isIP(h));
    const trustedHosts = [...TRUSTED_HOSTS];
    try {
        const h = new URL(String(indexUrl)).hostname.toLowerCase().replace(/^\[|\]$/g, '');
        if (h && !isIP(h) && !trustedHosts.includes(h))
            trustedHosts.push(h);
    }
    catch {
        /** indexUrl 不合法时由 assertSafeIndexUrl 报错，这里不抢跑 */
    }
    return { allowPrivate: cfg.allowPrivate === true, allowHosts, trustedHosts };
}
export function assertSafeTarballUrl(raw) {
    let u;
    try {
        u = new URL(String(raw));
    }
    catch {
        throw new Error('分发包地址不是合法 URL');
    }
    if (u.protocol !== 'https:')
        throw new Error('分发包地址必须是 https');
    if (!TARBALL_HOSTS.has(u.hostname))
        throw new Error(`分发包主机不在白名单：${u.hostname}`);
    return u.href;
}
/**
 * 单文件脚本允许的下载主机。
 *
 * 与分发包白名单同一口径，另外补上两个 `raw` 域名：脚本是**单文件**，
 * 天然放在仓库里直接 `raw` 取，没有「整仓归档」这一层。
 * 不是白名单里的主机一律拒 —— 脚本会被 `import()` 进宿主进程，
 * 供应链入口不能放开到任意 https。
 */
const SCRIPT_HOSTS = new Set([...TARBALL_HOSTS, 'raw.githubusercontent.com', 'raw.giteeusercontent.com']);
export function assertSafeScriptUrl(raw) {
    let u;
    try {
        u = new URL(String(raw));
    }
    catch {
        throw new Error('脚本地址不是合法 URL');
    }
    if (u.protocol !== 'https:')
        throw new Error('脚本地址必须是 https');
    if (!SCRIPT_HOSTS.has(u.hostname))
        throw new Error(`脚本主机不在白名单：${u.hostname}`);
    return u.href;
}
/**
 * 把 undici 的 `TypeError: fetch failed` 翻成人能看的错误。
 *
 * 面板以前原样显示 `fetch failed` —— 那是 undici 的兜底文案，真正的原因在
 * `e.cause.code` 里（ENOTFOUND / ECONNREFUSED / ETIMEDOUT / 证书类…）。
 * 四个英文单词既没说是 DNS 还是代理，也没说下一步做什么，用户只能猜。
 *
 * 顺带说清一件事：Node 的 `fetch` **不读** `HTTP_PROXY` / `HTTPS_PROXY`。
 * 只开了系统代理的机器上，浏览器能打开 `raw.githubusercontent.com`，
 * 这里照样 `ECONNREFUSED` —— 不是配置错了，是根本没走代理。
 */
export function describeFetchError(e, { url = '', timeoutMs = 0 } = {}) {
    const cause = e?.cause ?? null;
    const code = String(cause?.code ?? cause?.errno ?? '').trim();
    let host = '';
    try {
        host = new URL(String(url)).host;
    }
    catch { /* 地址本身不合法时就不提主机 */ }
    const at = host ? `（${host}）` : '';
    if (e?.name === 'AbortError' || e?.name === 'TimeoutError') {
        return `请求超时${at}：${Math.round(timeoutMs / 1000)} 秒内没有响应`;
    }
    switch (code) {
        case 'ENOTFOUND':
            return `域名解析不出来${at}：DNS 失败，检查网络或 hosts`;
        case 'EAI_AGAIN':
            return `DNS 查询超时${at}：网络抖动，重试一次通常就好`;
        case 'ECONNREFUSED':
            return `连接被拒绝${at}：本机代理没开，或者端口不对（Node 的 fetch 不读系统代理设置）`;
        case 'ECONNRESET':
            return `连接被重置${at}：代理或防火墙中断了这次请求`;
        case 'ETIMEDOUT':
        case 'UND_ERR_CONNECT_TIMEOUT':
            return `连接超时${at}：网络不通，或者需要代理（Node 的 fetch 不读系统代理设置）`;
        case 'UND_ERR_HEADERS_TIMEOUT':
            return `等响应头超时${at}：对方太慢，或者链路被卡住`;
        case 'UND_ERR_SOCKET':
            return `连接被对端关闭${at}：长连接失效，重试一次通常就好`;
        case 'CERT_HAS_EXPIRED':
            return `TLS 证书过期${at}：可能有中间人代理`;
        case 'DEPTH_ZERO_SELF_SIGNED_CERT':
        case 'SELF_SIGNED_CERT_IN_CHAIN':
        case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
            return `TLS 证书不可信${at}：可能有中间人代理`;
        default:
            break;
    }
    const detail = code || String(e?.message ?? e ?? '').trim() || '未知原因';
    return `网络请求失败${at}：${detail}`;
}
/**
 * 出站拉取：网络错误重试一次，HTTP 层错误不重试。
 *
 * 为什么重试只给网络错误：`ECONNRESET` / `UND_ERR_SOCKET` 多半是复用的长连接
 * 已经死了，换一条新的就好；而 4xx 是地址或权限问题、5xx 重试一次也一样，
 * 重试只会让用户多等一轮还看到同一个错。
 *
 * @param {string} url
 * @param {object} [guard] `marketGuardOpts()` 的结果
 * @param {{retry?:number, timeoutMs?:number, fetchImpl?:Function, waitFn?:Function}} [o]
 */
export async function defaultFetchText(url, guard = {}, { retry = 1, timeoutMs = 30_000, fetchImpl = fetch, waitFn = (ms) => new Promise((r) => setTimeout(r, ms)), } = {}) {
    /**
     * 5.11：主机白名单只挡了「字面地址」，挡不住域名解析到 127.0.0.1 /
     * 169.254.169.254（DNS rebinding）。出站前逐 IP 再校一次。
     * 索引允许本机回环 http（自建镜像），与 assertSafeIndexUrl 口径一致。
     */
    await assertSafeUrl(url, { allowLoopback: true, ...guard });
    let last = null;
    for (let attempt = 0; attempt <= retry; attempt += 1) {
        try {
            const res = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
            if (!res.ok)
                throw new Error(`拉索引失败：HTTP ${res.status}`);
            return await res.text();
        }
        catch (e) {
            last = e;
            /** HTTP 状态码是明确的答复，重试没有意义；只有「没连上」才值得再来一次 */
            if (/^拉索引失败：HTTP /.test(String(e?.message ?? '')))
                break;
            if (attempt < retry)
                await waitFn(400);
        }
    }
    throw new Error(describeFetchError(last, { url, timeoutMs }));
}
/** 给进度文案用：字节数说人话，别把 12345678 直接糊到面板上。 */
export function formatBytes(n) {
    const b = Math.max(0, Number(n) || 0);
    if (b >= 1024 * 1024)
        return `${(b / 1024 / 1024).toFixed(1)} MB`;
    if (b >= 1024)
        return `${Math.round(b / 1024)} KB`;
    return `${b} B`;
}
/** 默认下载：GitHub codeload 的 tar.gz → 剥顶层 → 取 `entry.path` 子树 → 安全落盘。 */
async function defaultDownload(entry, dest, { repo, branch, source = 'github', guard = {}, onProgress = null } = {}) {
    const raw = entry.tarball || (repo ? tarballUrl(repo, branch, source) : '');
    if (!raw)
        throw new Error('索引条目缺 tarball，且索引里没有 repo 可拼下载地址');
    const url = assertSafeTarballUrl(raw);
    /**
     * 分发包同样要过统一校验。`assertSafeTarballUrl` 已经把主机锁在
     * `TARBALL_HOSTS` 内，这里补的是 DNS 那一层（同样受 fake-ip 影响）。
     */
    await assertSafeUrl(url, guard);
    /** 下载失败同样要把 `fetch failed` 翻成人话——60 秒的等待换四个英文单词太亏 */
    let res;
    try {
        res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(60_000) });
    }
    catch (e) {
        throw new Error(describeFetchError(e, { url, timeoutMs: 60_000 }));
    }
    if (!res.ok)
        throw new Error(`下载分发包失败：HTTP ${res.status}`);
    /**
     * `redirect:'follow'` 只校验首跳；白名单主机自己 302 到别处就绕过了。
     * 拿最终 URL 再校一次（codeload → objects.githubusercontent.com 在白名单内）。
     */
    const finalUrl = res.url || url;
    assertSafeTarballUrl(finalUrl);
    /**
     * 整仓 tar.gz 动辄几十秒，一口气 `arrayBuffer()` 会让进度条一直停在
     * 「正在下载扩展包」像死机。改成按块读、每 256 KB 报一次字节数；
     * 没有可读流（部分测试 / 自定义运行时）时退回一次性读，行为不变。
     */
    const total = Number(res.headers?.get?.('content-length')) || 0;
    const chunks = [];
    let got = 0;
    let lastReport = 0;
    if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            const buf = Buffer.from(value);
            chunks.push(buf);
            got += buf.length;
            if (got - lastReport >= 256 * 1024) {
                lastReport = got;
                onProgress?.(got, total);
            }
        }
    }
    else {
        const buf = Buffer.from(await res.arrayBuffer());
        chunks.push(buf);
        got = buf.length;
    }
    onProgress?.(got, total);
    const files = pickSubtree(extractTarGz(Buffer.concat(chunks), { strip: 1 }), entry.path || '');
    if (!files.size)
        throw new Error(`分发包里找不到 ${entry.path || '(根目录)'}`);
    // rejectSkips：跳过目录不参与哈希，就绝不能落盘，否则 sha256 白算。
    await writeFiles(dest, files, { rejectSkips: true });
    return files.size;
}
/**
 * 脚本默认下载：一个 URL → 一段字节。
 *
 * 为什么不能直接复用 `defaultDownload`：那个函数拿到的是整仓 tar.gz，
 * 必然走 `extractTarGz` + `pickSubtree` 取子树。脚本是**单个文件**，
 * 没有归档、没有子树，硬套只会在「分发包里找不到 xxx」处失败。
 * 复用的是它的**三道口径**（主机白名单 → SSRF 逐 IP → 人话错误），
 * 以及「先算字节、再校验、最后落位」的顺序。
 *
 * 两条边界：
 *   · `content-length` 先看一眼，超上限就不读 body（省内存也省时间）；
 *   · 没有 `content-length` 时按块读并在超限处**立刻中止**，不先吃满内存
 *     再判 —— 一个 500 MB 的「脚本」不该把宿主拖死。
 */
async function defaultDownloadScript(entry, { guard = {}, onProgress = null } = {}) {
    const url = assertSafeScriptUrl(entry?.url);
    await assertSafeUrl(url, guard);
    let res;
    try {
        res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
    }
    catch (e) {
        throw new Error(describeFetchError(e, { url, timeoutMs: 30_000 }));
    }
    if (!res.ok)
        throw new Error(`下载脚本失败：HTTP ${res.status}`);
    /** `redirect:'follow'` 只校验首跳，最终地址再校一次（raw → CDN 是常见跳法） */
    assertSafeScriptUrl(res.url || url);
    const total = Number(res.headers?.get?.('content-length')) || 0;
    if (total > SCRIPT_MAX_BYTES) {
        throw new Error(`脚本超过 ${SCRIPT_MAX_BYTES / 1024}KB（服务器报 ${Math.round(total / 1024)}KB），拒绝下载`);
    }
    const chunks = [];
    let got = 0;
    if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            const buf = Buffer.from(value);
            got += buf.length;
            if (got > SCRIPT_MAX_BYTES) {
                /** 主动断开：继续读只会白占带宽与内存 */
                try {
                    await reader.cancel();
                }
                catch { /* 取消失败也不影响判定 */ }
                throw new Error(`脚本超过 ${SCRIPT_MAX_BYTES / 1024}KB，拒绝下载`);
            }
            chunks.push(buf);
            onProgress?.(got, total);
        }
    }
    else {
        const buf = Buffer.from(await res.arrayBuffer());
        got = buf.length;
        if (got > SCRIPT_MAX_BYTES) {
            throw new Error(`脚本超过 ${SCRIPT_MAX_BYTES / 1024}KB，拒绝下载`);
        }
        chunks.push(buf);
    }
    onProgress?.(got, total);
    return Buffer.concat(chunks);
}
/**
 * @param {object} o
 * @param {string} [o.dir]           数据目录（暂存目录在它下面的 `.market-tmp/`）
 * @param {string} [o.indexUrl]
 * @param {object} o.registry        createExtRegistry() 实例
 * @param {object} [o.extGroups]     createExtGroups() 实例（安装即初始化权限）
 * @param {object} [o.extPatch]      createExtPatch() 实例（受管块）
 * @param {object} [o.capStore]      createCapabilityStore() 实例（撤回联动）
 */
export function createExtMarket({ dir = dataDir(), indexUrl = DEFAULT_EXT_INDEX_URL,
/**
 * 数据源：`{ source: 'github' | 'gitee' | 'custom', indexUrl: '自建地址' }`。
 * 传 getter 而不是值——面板上换源不该要求重启进程。
 * 显式传了 `indexUrl` 参数（测试 / 内嵌）时以那个为准。
 */
marketCfg = () => ({}),
/**
 * `config.scripts`：脚本总开关。传 getter 而不是值 —— 面板上一键停用之后，
 * 市场段与已装脚本的加载都要立刻跟着变，不能要求重启。
 *
 * 不传 = 按「默认开」处理（与 `DEFAULTS.scripts.enabled` 一致）。
 */
scriptCfg = () => ({}),
/** `null` = 用默认实现（带 SSRF 校验）；注入自定义实现时校验由调用方负责 */
fetchText = null, download = null,
/** 脚本下载（单文件）。注入自定义实现时校验由调用方负责 */
downloadScript = null,
/**
 * `config.security.ssrf`：可以是对象，也可以是 getter（配置热更新后即时生效）。
 * 不传 = 按 1.3.1 的老口径（只放行本机回环）。
 */
ssrf = {},
/**
 * 索引验签钩子（`({url, text}) => {ok, why}`）。
 *
 * 注入时按旧契约调用（测试 / 自定义验签器），行为不变。
 * **不注入时（默认）走 `ext-trust.ts` 的 `verifyIndexWithSig`**：
 * 默认开启验签；官方索引当前没有 `.sig` → 缺失降级放行并记状态；
 * 签名存在但验签失败 → `VERIFY_FAILED` 拒绝且不换源。
 */
verifyIndex = null,
/**
 * 索引信任配置 getter：`() => ({ verify: true, pubkey: '' })`。
 *
 * 风格同 `marketCfg` / `ssrf`：每次取索引现读，面板改完不用重启。
 * 不传 = 视为「未显式配置」：默认 `{ verify:true, pubkey:'' }`，但为了不破坏
 * 既有「注入 `fetchText` 的测试 / 内嵌调用方」的请求契约（它们只应答索引
 * 地址、会拒绝任何额外请求），这种情况下不自动去拉 `.sig`；宿主与显式
 * 传入 `trustCfg` 的调用方一律默认开启。
 */
trustCfg = null,
/**
 * 宿主版本 getter：`() => '1.4.13'`。U50 `versions[].minHost` 门槛用。
 * 风格同 `marketCfg` / `ssrf`；不传 / 返回空串 = 跳过 `minHost` 检查
 * （测试与内嵌调用零影响）。
 */
hostVersion = () => '',
/**
 * 固定版本（B1）：`<dataDir>/ext-pins.json` 的**读取器** `() => raw`。
 * 不传 = 无 pin（全部跟随最新）。文件 IO / JSON 损坏容错由调用方（host）负责，
 * 市场这边只做 `normalizePins` 再消费。
 */
pins = null,
/**
 * 固定版本落盘器：`(normalizedPins) => void`。不传 = 不允许改 pin
 * （`setPin` 返 `pin_unavailable`），既有测试 / 内嵌调用零影响。
 */
savePins = null,
/**
 * 客户端记录存储（`ext-registry.js` 的 `createClientStore`）：安装状态机
 * 「先禁用 → 校验清单 → 通过才启用」要改 `ext:<id>` 的 `enabled`。
 * 不传 = 不做状态机（旧行为，既有测试零影响）。
 */
clientStore = null, registry, extGroups = null, extPatch = null, capStore = null,
/**
 * 更新已装扩展时，等 DSH 释放扩展目录的最长时间（ms）。
 * Windows 上扩展子进程的 cwd 就在 `<dataDir>/extensions/<id>/`，
 * `registry.install()` 的原子 rename 会拿到 EBUSY；摘掉受管块后 DSH
 * 需要一点时间 dispose 连接。超时不硬杀进程（官方 dsh-mcp-client 默认
 * 500ms 自动重连，杀掉只会撞进落位窗口），而是保留原扩展、如实报错。
 */
pauseTimeoutMs = 5_000,
/** 可注入的等待函数：测试不必真等 5 秒 */
wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = () => { }, now = () => Date.now(), ttlMs = 5 * 60_000,
/** 025：进度终态（done/failed/confirm）超过该时长视作 idle，避免面板读到上次动作残留 */
progressTtlMs = 30_000, } = {}) {
    if (!registry || typeof registry.install !== 'function') {
        throw new Error('createExtMarket 需要 registry');
    }
    /**
     * 是否注入了自定义 `download`（测试 / 内嵌）。源码直装时，注入了 download
     * 说明调用方在控制下载链路——commit 元数据的远端解析随之跳过（降级为未解析），
     * 绝不在测试里偷打 GitHub API。
     */
    const hasInjectedDownload = typeof download === 'function';
    const readSsrf = typeof ssrf === 'function' ? ssrf : () => ssrf;
    /**
     * 现读配置，**读不到就当没配**。
     *
     * 这是运行期高频路径（面板 status、每次出站都走），而 `marketCfg` 由宿主注入、
     * 里面读的是还没完全初始化的 `cfg` 闭包。它抛一次，面板整个扩展页就报错，
     * 而这里的信息（用哪个源）本来就有安全的默认值——吞掉比炸掉合理。
     */
    const marketCfgNow = () => {
        try {
            return marketCfg() || {};
        }
        catch {
            return {};
        }
    };
    /**
     * 脚本总开关（现读）。读配置抛错时按**默认开**处理 —— 与 `DEFAULTS` 一致，
     * 也是「用户没配过」时的正确语义；抛错就当成关会让一次读失败静默停掉功能。
     */
    const scriptsOn = () => {
        try {
            return scriptsEnabled({ scripts: scriptCfg() || {} });
        }
        catch {
            return true;
        }
    };
    /**
     * 当前数据源。每次调用现读配置：面板上换源立刻生效，不用重启。
     * 显式传了 `indexUrl` 参数（测试 / 内嵌）时那个说了算，不受 source 影响。
     */
    const sourceNow = () => {
        const s = String(marketCfgNow().source ?? '').trim();
        return MARKET_SOURCES.includes(s) ? s : 'github';
    };
    const indexUrlNow = () => {
        if (indexUrl && indexUrl !== DEFAULT_EXT_INDEX_URL)
            return indexUrl;
        return indexUrlFor({
            source: sourceNow(),
            indexUrl: marketCfgNow().indexUrl,
            repo: DEFAULT_EXT_REPO,
            branch: 'main',
        }) || DEFAULT_EXT_INDEX_URL;
    };
    /**
     * 本次取回要试的候选地址（主源在前、镜像在后，已去重）。
     *
     * 显式传了 `indexUrl` 参数（测试 / 内嵌）时只认那一个——调用方既然指定了
     * 地址，就没有「它的镜像」可言，凭空拼一个 gitee 地址等于换了数据源。
     */
    const indexUrlCandidatesNow = () => {
        if (indexUrl && indexUrl !== DEFAULT_EXT_INDEX_URL)
            return [indexUrl];
        return indexUrlCandidates({
            source: sourceNow(),
            indexUrl: marketCfgNow().indexUrl,
            repo: DEFAULT_EXT_REPO,
            branch: 'main',
        });
    };
    /** 面板用：当前生效的是哪一源、解析出的地址是什么 */
    const sourceInfo = () => ({
        ok: true,
        source: sourceNow(),
        sources: MARKET_SOURCES,
        indexUrl: indexUrlNow(),
        /** 自建源才有意义；预设源这里是空串，面板据此决定要不要显示输入框 */
        customUrl: String(marketCfgNow().indexUrl ?? ''),
    });
    /** 每次出站都重算：面板改了 SSRF 白名单 / 换了源都不该要求重启进程 */
    const guardNow = () => marketGuardOpts(readSsrf(), indexUrlNow());
    const fetchIndex = fetchText ?? ((url) => defaultFetchText(url, guardNow()));
    /**
     * 信任配置现读：`{ verify, pubkey }`。读失败 / 未配置按默认「验签开、
     * 用内置公钥」处理（与「没配 = 默认开」一致，且不让一次读配置失败静默关掉验签）。
     */
    const trustCfgGiven = trustCfg !== null && trustCfg !== undefined;
    const trustNow = () => {
        let raw = null;
        try {
            raw = typeof trustCfg === 'function' ? trustCfg() : trustCfg;
        }
        catch {
            raw = null;
        }
        const o = raw && typeof raw === 'object' ? raw : {};
        return { verify: o.verify !== false, pubkey: String(o.pubkey ?? '') };
    };
    /**
     * 最近一次索引签名状态（面板 / 测试 / 后续版本选择 UI 可读）：
     * `verified` 只在签名验过时为 true；降级（missing / disabled）与失败
     * （bad_signature / verify_failed）都如实记录，初始为 unknown。
     */
    let lastSig = { verified: false, reason: 'unknown', at: 0 };
    const recordSig = (verified, reason) => {
        lastSig = { verified: Boolean(verified), reason: String(reason || ''), at: now() };
    };
    /** 宿主版本现读（U50 minHost 门槛）：读不到 / 抛错按空串处理 = 跳过检查 */
    const hostVersionNow = () => {
        try {
            const v = typeof hostVersion === 'function' ? hostVersion() : hostVersion;
            return typeof v === 'string' ? v.trim() : '';
        }
        catch {
            return '';
        }
    };
    /**
     * 运行时兼容性预检（151）：索引条目声明的 scope 当前宿主认不认得、目标版本
     * 的 `minHost` 满不满足。返回空串 = 兼容；否则是给面板看的人话原因（只点出
     * 缺失的 scope / 版本号，不拼清单正文）。
     *
     * 判据复用 `ext-registry.ts` 的 `unknownScopesOf` 与 `ext-versions.ts` 的
     * `versionChoices`，不另抄一份白名单。
     */
    const incompatibleReasonOf = (entry, { installedVersion = '', hostVersion: hostVer = '', choices = null } = {}) => {
        const parts = [];
        const unknown = unknownScopesOf(entry);
        if (unknown.length)
            parts.push(`此版本需要宿主支持 ${unknown.join('、')}，请升级 dsh-roost`);
        const list = Array.isArray(choices)
            ? choices
            : versionChoices(entry, { installedVersion, hostVersion: hostVer });
        const latest = list.find((c) => c && c.latest === true) || list[0];
        if (latest && latest.compatible === false) {
            const need = latest.minHost ? ` ≥ ${latest.minHost}` : '';
            parts.push(`此版本需要宿主版本${need}${hostVer ? `（当前 ${hostVer}）` : ''}，请升级 dsh-roost`);
        }
        return parts.join('；');
    };
    /** 已装版本：优先 `.source.json.version`，缺失/非法回退已装 `manifest.version`，再缺为空串 */
    const installedVersionOf = (mine) => {
        const sv = mine?.source?.version;
        if (typeof sv === 'string' && sv.trim())
            return sv.trim();
        const mv = mine?.manifest?.version;
        if (typeof mv === 'string' && mv.trim())
            return mv.trim();
        return '';
    };
    /**
     * 现行固定版本表（B1）：每次现读 + `normalizePins`（坏项静默丢弃）。
     * 读取器抛错按「没有 pin」处理并记 warn —— pin 文件坏不该把市场整页打崩。
     */
    const readPins = () => {
        if (!pins)
            return {};
        try {
            const raw = typeof pins === 'function' ? pins() : pins;
            return normalizePins(raw);
        }
        catch (e) {
            log.warn?.(`[ext-market] 固定版本读取失败，按未固定处理：${e?.message ?? e}`);
            return {};
        }
    };
    /**
     * 清掉某个扩展的 pin 记录（G1-08）：卸载成功 / 重装未带 pin:true 时调用。
     * 只删该 id，其它扩展记录原样保留；无记录不写盘；坏表按未固定处理；
     * 写盘失败返回 `pin_write_failed`（调用方决定是否影响主流程，卸载本身不回滚）。
     */
    const clearPinRecord = (id) => {
        const key = String(id ?? '').trim();
        if (!EXT_ID_RE.test(key) || typeof savePins !== 'function')
            return { ok: true, removed: false };
        const current = readPins();
        if (!Object.prototype.hasOwnProperty.call(current, key))
            return { ok: true, removed: false };
        const next = deletePin(current, key);
        try {
            savePins(next);
            return { ok: true, removed: true };
        }
        catch (e) {
            return {
                ok: false, removed: false, reason: 'pin_write_failed',
                message: `固定版本记录清理失败：${e?.message ?? e}`,
            };
        }
    };
    /** 来源类型（§4.5）：手写目录 / 市场装 / git 源码装（B3 才产生 git） */
    const sourceKindOf = (mine) => {
        if (!mine || mine.foreign)
            return 'manual';
        const src = mine.source && typeof mine.source === 'object' ? mine.source : null;
        if (!src)
            return 'manual';
        return src.kind === 'git' ? 'git' : 'market';
    };
    const downloadPkg = download
        ?? ((entry, dest, opts) => defaultDownload(entry, dest, { ...opts, guard: guardNow() }));
    const downloadScriptPkg = downloadScript
        ?? ((entry, opts) => defaultDownloadScript(entry, { ...opts, guard: guardNow() }));
    /**
     * 源码直装的 commit 解析（best-effort）：GitHub API 未认证 60 次/时。
     * 失败 / 限流 / 网络错**一律不阻断安装**，返回未解析降级字段；
     * `api.github.com` 加进本次出站的 trustedHosts（供应链固定主机，不参与 DNS 逐 IP）。
     */
    async function defaultCommitLookup(repo, ref) {
        const url = `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(ref)}`;
        const g = guardNow();
        const guard = {
            ...g,
            trustedHosts: [...(Array.isArray(g?.trustedHosts) ? g.trustedHosts : []), 'api.github.com'],
        };
        try {
            const text = await defaultFetchText(url, guard, { retry: 0, timeoutMs: 8_000 });
            const j = JSON.parse(text);
            return resolveCommitMeta({ api: j });
        }
        catch (e) {
            const msg = String(e?.message ?? e);
            if (/HTTP 403|HTTP 429|rate/i.test(msg)) {
                log.warn?.(`[ext-market] GitHub API 限流，commit 未解析（${repo}@${ref}）：稍后再试或直接填 commit`);
            }
            return { commit: '', commitResolved: false };
        }
    }
    const tmpRoot = join(dir, '.market-tmp');
    /** 内容寻址的包缓存根：`<tmpRoot>/.pkg/<id>@<sha 前 12 位>/` */
    const pkgRoot = join(tmpRoot, '.pkg');
    /**
     * 一条缓存条目的目录（**不含** `<id>/` 那一层）。
     *
     * 条目结构：`<root>/<id>/`（已校验的包树）+ `<root>/pkg.json`（元信息）。
     *
     * `pkg.json` 为什么不写进包树里：`hashDir` 的 algo2 只跳过纯文档与运行时
     * 状态，`.json` 一律计入指纹——元信息进了树，命中时重算的哈希永远对不上，
     * 缓存等于永久不命中；而且 `registry.install()` 会把整棵树 `cpSync` 到用户
     * 扩展目录，等于往人家目录里塞一个我们自己的文件。
     *
     * `<id>/` 这一层的目录名**必须是 id**：`registry.install()` 拿
     * `basename(from)` 当 `expectedId` 校验清单，`<id>@<sha12>` 会被判
     * 「id 与目录名不一致」。所以落位源是 `join(root, id)`，不是 `root`。
     */
    const pkgRootOf = (id, sha) => join(pkgRoot, `${id}@${String(sha ?? '').slice(0, 12)}`);
    const readPkgMeta = (root) => readJson(join(root, 'pkg.json'));
    /**
     * 缓存命中的**三个条件**（缺一不可）：
     *
     *   1. `root/<id>` 目录存在（调用方另外判，见 `installInner`）；
     *   2. `pkg.json.sha256` 与索引这次声明的哈希逐字节相等；
     *   3. `pkg.json.repo` / `branch` 与当前源一致。
     *
     * 第 3 条防的是「换源或换分支之后同名同哈希」：跨源同内容概率极低，但一旦
     * 串了，装上去的代码与索引说的就不是一回事，而哈希校验会一路放行（因为内容
     * 确实是那棵树）。宁可多下一次。
     */
    function pkgMetaOk(root, { want, repo, branch } = {}) {
        const meta = readPkgMeta(root);
        if (!meta || typeof meta !== 'object')
            return false;
        if (String(meta.sha256 ?? '') !== String(want ?? ''))
            return false;
        if (String(meta.repo ?? '') !== String(repo ?? ''))
            return false;
        if (String(meta.branch ?? '') !== String(branch ?? ''))
            return false;
        return true;
    }
    function writePkgMeta(root, meta) {
        fs.mkdirSync(root, { recursive: true });
        writeFileAtomic(join(root, 'pkg.json'), `${JSON.stringify(meta, null, 2)}\n`);
    }
    /**
     * 校验一棵包树是否与索引声明相符。algo2 优先、索引只给 algo1 字段时再按
     * algo1 算一遍 —— 与下载路径同口径（双写过渡期见 `entryHashes` 的注释）。
     *
     * 返回 `{ ok, hash, gotNew }`：`hash` 是真正命中的那个值（写进 `.source.json`），
     * `gotNew` 只用于不一致时的错误文案。
     */
    async function verifyTree(p, { want, legacy } = {}) {
        const gotNew = await hashDir(p);
        if (gotNew === want || (legacy && gotNew === legacy))
            return { ok: true, hash: gotNew, gotNew };
        if (legacy) {
            const gotOld = await hashDir(p, { algo: 1 });
            if (gotOld === legacy)
                return { ok: true, hash: gotOld, gotNew };
        }
        return { ok: false, hash: '', gotNew };
    }
    function cacheInUse(code) {
        if (code === 'EBUSY')
            return true;
        return process.platform === 'win32' && ['EPERM', 'EACCES'].includes(code);
    }
    /** Windows 上读者打开包内文件就可能使父目录改名失败。缓存可省，校验和安装闸不可省。 */
    async function publishPackage({ partRoot, cacheRoot, key, verifiedHash, legacy, warnings }) {
        try {
            fs.renameSync(partRoot, cacheRoot);
            return { pkgDir: join(cacheRoot, key), partRoot: '' };
        }
        catch (error) {
            if (!cacheInUse(error.code))
                throw error;
            // 同名目标冲突时不能复用、覆盖或删除其他写入者的目录。
            if (fs.existsSync(cacheRoot))
                throw error;
        }
        const pkgDir = join(partRoot, key);
        const checked = await verifyTree(pkgDir, { want: verifiedHash, legacy });
        if (checked.hash !== verifiedHash)
            throw new Error('缓存发布时暂存包哈希变化，拒绝安装');
        warnings.push('扩展包缓存被占用，本次使用复核过的暂存包，未写入缓存');
        return { pkgDir, partRoot }; // registry 按原流程复制，finally 只清理本次暂存目录。
    }
    /** 目录体积（du 式递归，只用内置模块）。读不到按 0 算：清理不该因为一个坏目录失败。 */
    function dirBytes(p) {
        let items = [];
        try {
            items = fs.readdirSync(p, { withFileTypes: true });
        }
        catch {
            return 0;
        }
        let total = 0;
        for (const it of items) {
            const q = join(p, it.name);
            if (it.isDirectory())
                total += dirBytes(q);
            else if (it.isFile()) {
                try {
                    total += fs.statSync(q).size;
                }
                catch { /* 竞态：刚被删 */ }
            }
        }
        return total;
    }
    const pkgCacheDays = () => {
        const raw = Number(marketCfgNow().pkgCacheDays);
        return Number.isFinite(raw) && raw >= 0 ? raw : PKG_CACHE_DAYS_DEFAULT;
    };
    /**
     * 清包缓存：先按天数删过期，再按条数 / 体积从旧到新删到限额内。
     *
     * 为什么是「安装时顺手清」而不是定时器：见 `PKG_CACHE_DAYS_DEFAULT` 的注释。
     * 用户不确认就关面板属于**取消**，面板没有可靠的取消事件，所以缓存会留着，
     * 由下一次安装回收——这是唯一能兜住「关面板就再没人来清」的做法。
     *
     * 只碰 `.pkg/` 下我们自己写的东西：`pkg.json` 读不到 / `at` 不合法一律当过期
     * 删掉（宁可重下一次，也不留一个来路不明的目录被当成命中）。
     * `.part` 残留下载只在超过保留期时回收（正常结束 `finally` 就清了）。
     */
    function sweepPkg(protect = []) {
        let names = [];
        try {
            names = fs.readdirSync(pkgRoot);
        }
        catch {
            return { ok: true, removed: 0, kept: 0 };
        }
        const cutoff = now() - pkgCacheDays() * 24 * 3600 * 1000;
        const keep = [];
        let removed = 0;
        for (const name of names) {
            const root = join(pkgRoot, name);
            /** 本次正在用 / 刚建的那一份：绝不删，并按「最新」计入配额，免得被尾部规则带走 */
            if (protect.includes(name)) {
                keep.push({ root, at: now() });
                continue;
            }
            if (name.endsWith('.part')) {
                let st = null;
                try {
                    st = fs.statSync(root);
                }
                catch {
                    continue;
                }
                if (st.mtimeMs < cutoff) {
                    rmrfSync(root);
                    removed += 1;
                }
                continue;
            }
            if (name.startsWith('.'))
                continue;
            const at = Number(readPkgMeta(root)?.at);
            if (!Number.isFinite(at) || at < cutoff) {
                rmrfSync(root);
                removed += 1;
                continue;
            }
            keep.push({ root, at });
        }
        keep.sort((a, b) => b.at - a.at); // 新 → 旧，超限从尾部删
        let kept = 0;
        let bytes = 0;
        for (const e of keep) {
            const size = dirBytes(e.root);
            if (kept >= PKG_CACHE_MAX_ENTRIES || bytes + size > PKG_CACHE_MAX_BYTES) {
                rmrfSync(e.root);
                removed += 1;
                continue;
            }
            kept += 1;
            bytes += size;
        }
        if (removed) {
            log.info?.(`[ext-market] 已清理 ${removed} 份包缓存（保留 ${pkgCacheDays()} 天 / ${PKG_CACHE_MAX_ENTRIES} 份 / ${Math.round(PKG_CACHE_MAX_BYTES / 1024 / 1024)} MB）`);
        }
        return { ok: true, removed, kept };
    }
    /** `<dataDir>/scripts/<id>/`：脚本落位目录（与扩展目录完全分开） */
    const scriptDirOf = (id) => scriptRootOf(dir, id);
    /** 已装脚本的来源记录；读不到返回 null（= 没装过） */
    const readScriptSource = (id) => readJson(join(scriptDirOf(id), SCRIPT_SOURCE_FILE));
    const scriptInstalled = (id) => {
        const s = readScriptSource(id);
        return Boolean(s && typeof s === 'object');
    };
    /**
     * 正在装 / 卸的扩展 id。
     *
     * 没有这道闸时，面板连点两下「安装」会同时进 `installInner`：两条流程
     * 抢同一个 `tmpRoot/<id>` 暂存目录（后一个的 `rmrfSync` 会把前一个正在写的
     * 文件删掉），落位后还会各写一遍受管块。表现是随机的「哈希不符」或者
     * 「装完扩展起不来」——比直接说「正在装，等它跑完」糟得多。
     *
     * 锁是**进程内**的：跨进程（多开 DSH）仍需靠 `registry.install` 的原子 rename 兜底。
     */
    const running = new Set();
    let cache = null;
    /**
     * 5.6 安装进度：下载 + 校验是几秒到几十秒的黑盒，面板要能说清「到哪一步了」。
     * 进度存在进程内存里，面板轮询 `progress()`；不落盘、不进日志、不影响安装结果。
     */
    let progressState = phaseView(null);
    const setPhase = (phase, message = '', id = '') => {
        progressState = phaseView({ phase, message, id, at: now() });
    };
    const progress = () => {
        /** 025：终态有过期语义；安装收尾后仍立即可读（既有测试/面板契约），超过 TTL 回 idle */
        if (progressExpired(progressState, now(), progressTtlMs))
            progressState = phaseView(null);
        return { ok: true, ...progressState };
    };
    /**
     * 取索引：**主源优先，失败才并发后备**。
     *
     * 为什么不一开始就三源并发：主源正常时（绝大多数情况）并发只会多打一份流量，
     * 还会引入「镜像内容比主源旧」的歧义。先主源、失败才并发后备——既解决
     * 「被墙 / 主源很慢」，又不改变正常路径的请求数（T1 钉住这条）。
     *
     * 「内容坏了」与「请求失败」同等对待：主源返回坏 JSON / 缺 `plugins` 也算失败，
     * 否则一个坏索引就能把市场锁死在「索引不是合法 JSON」上，而镜像明明是好的。
     */
    async function index({ refresh = false } = {}) {
        const t = now();
        if (!refresh && cache && t - cache.at < ttlMs)
            return cache.value;
        const allowPrivate = readSsrf()?.allowPrivate === true;
        const candidates = indexUrlCandidatesNow();
        /**
         * 拉一个候选并校验：SSRF → fetch → 验签 → JSON → plugins 数组。
         *
         * 验签失败与其它失败**分开**：它意味着「这份内容不可信」（可能被篡改），
         * 属于供应链告警，不能被「换个源拿到能验过的内容」静默掩盖掉——那会让
         * 主源被篡改这件事对用户完全不可见。所以验签失败**不换源**，直接抛出；
         * 请求失败 / 坏 JSON / 缺 `plugins` 才是「这个源坏了」，继续试后备。
         */
        const tryOne = async (url) => {
            const safe = assertSafeIndexUrl(url, { allowPrivate });
            const text = await fetchIndex(safe);
            let v;
            if (typeof verifyIndex === 'function') {
                /** 显式注入的验签器：保持旧契约（返回 {ok, why}） */
                v = await verifyIndex({ url: safe, text });
                if (!v?.ok)
                    recordSig(false, String(v?.reason || 'verify_failed'));
                else
                    recordSig(v.verified === true, String(v?.reason || (v.verified === true ? 'ok' : 'custom')));
            }
            else if (fetchText && !trustCfgGiven) {
                /**
                 * 兼容口：注入 `fetchText` 但没传 `trustCfg` 的老调用方（既有测试 /
                 * 内嵌）只应答索引地址、对 `.sig` 会抛「不该请求这个地址」——按旧契约
                 * 不自动拉签名（否则多一次请求会打破它们对请求序列的断言）。显式
                 * `trustCfg`（宿主）与默认 fetch 路径都默认开启验签。
                 */
                v = { ok: true, verified: false, reason: 'legacy' };
                recordSig(false, 'legacy');
            }
            else {
                const tcfg = trustNow();
                v = await verifyIndexWithSig({
                    url: safe, text, pubkey: tcfg.pubkey, verify: tcfg.verify,
                    fetchText: (u) => fetchIndex(u),
                });
                if (!v?.ok)
                    recordSig(false, String(v?.reason || 'verify_failed'));
                else
                    recordSig(v.verified === true, String(v.reason || (v.verified === true ? 'ok' : 'missing')));
            }
            if (!v?.ok) {
                const err = new Error(`索引验签未通过：${v?.why ?? v?.reason ?? '签名缺失或不匹配'}`);
                err.code = 'VERIFY_FAILED';
                throw err;
            }
            /**
             * 降级（签名缺失 / 验签被关）：放行但留可见状态，warn 一次（每次取索引
             * 只记一次）。`legacy` / `disabled` 是调用方主动选择的契约，不刷 warn。
             */
            if (v.verified === false && v.reason !== 'legacy' && v.reason !== 'disabled') {
                log.warn?.(`[ext-market] 索引未验签（${v.reason || 'missing'}），已降级放行：${safe}`);
            }
            let data;
            try {
                data = JSON.parse(text);
            }
            catch {
                throw new Error('索引不是合法 JSON');
            }
            if (!data || !Array.isArray(data.plugins))
                throw new Error('索引缺 plugins 数组');
            return data;
        };
        /** 每个候选的失败原因都要带上地址：只报「都失败了」，用户不知道该找谁 */
        const errors = [];
        try {
            const data = await tryOne(candidates[0]);
            cache = { at: t, value: data };
            return data;
        }
        catch (e) {
            errors.push(`${candidates[0]}：${e?.message || e}`);
            if (e?.code === 'VERIFY_FAILED')
                throw e;
        }
        /** 主源失败才打后备；`Promise.any` 要「第一个成功」，不是「等全部结束」 */
        let verifyErr = null;
        const rest = candidates.slice(1);
        if (rest.length) {
            try {
                const data = await Promise.any(rest.map((u) => tryOne(u).catch((e) => {
                    errors.push(`${u}：${e?.message || e}`);
                    if (e?.code === 'VERIFY_FAILED')
                        verifyErr = e;
                    throw e;
                })));
                cache = { at: t, value: data };
                return data;
            }
            catch { /* 全部失败，走下面聚合报错 */ }
        }
        /** 后备里有验签失败的，按「内容不可信」原样上报，别降级成笼统的「取不回来」 */
        if (verifyErr)
            throw verifyErr;
        throw new Error(`市场索引取不回来（已试 ${candidates.length} 个源）：${errors.join('；')}`);
    }
    const localById = () => new Map(registry.list().map((e) => [e.id, e]));
    /** 市场列表：把索引与本地状态并成一行一扩展，面板直接用。
     * 5.6：搜索 / 分类 / 标签都在这一层筛，面板不再自己写一份筛选规则。 */
    async function list({ refresh = false, q = '', category = '', tag = '' } = {}) {
        const got = await resolveListIndex(() => index({ refresh }), () => cache, scriptsOn());
        if (got.failure)
            return got.failure;
        const idx = got.idx;
        const staleMeta = got.staleMeta;
        const local = localById();
        /** B1：固定版本表（无 pin 文件 = 空对象 = 全部 follow） */
        const pinsMap = readPins();
        /**
         * 已装实例被索引标成 `revoked` 时**自动**加 forceDeny（幂等）。
         * 只在 list 里打标记不动手，等于「面板说撤回了、工具还能调」——
         * §8.3 明确要防的就是这个。能力页未启用时 revoke 自己会返回 no-op。
         */
        autoRevokeRevoked(idx, local, revoke);
        const rows = pickExtensions(idx).map((e) => {
            const mine = local.get(e.id);
            const installedHash = mine?.source?.sha256 ?? '';
            const declaredHash = entryHash(e);
            /**
             * 等级由索引里的原始声明现算：作者不能在清单里自填等级。
             * verified 也只认索引（build-index 从维护者的 verified.json 灌入），
             * 审核过的扩展在这里就要按 L2 封顶，和安装确认算出同一个等级。
             */
            const tier = deriveTier(e, { verified: e.verified });
            const installedVersion = installedVersionOf(mine);
            const hostVer = hostVersionNow();
            const choices = versionChoices(e, { installedVersion, hostVersion: hostVer });
            const versions = choices.map((c) => ({
                version: c.version,
                ...(c.minHost ? { minHost: c.minHost } : {}),
                ...(c.releasedAt ? { releasedAt: c.releasedAt } : {}),
                ...(c.revoked ? { revoked: true } : {}),
                compatible: c.compatible !== false,
            }));
            /** 151 运行时预检：未知 scope / minHost 不满足 → 不摆出「有更新」并给出原因 */
            const incompatible = incompatibleReasonOf(e, { installedVersion, hostVersion: hostVer, choices });
            const updateAvailable = Boolean(mine && mine.source?.kind !== 'git'
                && declaredHash && installedHash && !installedMatchesDeclared(installedHash, e)) && !incompatible;
            return {
                id: e.id,
                name: e.name ?? e.id,
                description: e.shortDesc ?? e.description ?? '',
                version: e.version ? String(e.version) : '',
                installedVersion,
                versions,
                sha256: declaredHash,
                path: e.path ? String(e.path) : '',
                transport: e.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
                author: e.author ? String(e.author) : '',
                /** 5.6：分类取首个标签（索引将来有 category 就听它的），标签全量带回去 */
                tags: normalizeTags(e),
                category: categoryOf(e),
                commands: Array.isArray(e.commands) ? e.commands.map(String).slice(0, 12) : [],
                runtime: e.runtime ? String(e.runtime) : '',
                verified: e.verified ? String(e.verified) : '',
                installed: Boolean(mine),
                foreign: Boolean(mine?.foreign),
                updateAvailable,
                incompatible,
                revoked: isRevoked(idx, e),
                label: isRevoked(idx, e) ? '已撤回，拒绝安装' : '',
                /**
                 * B1 固定版本 + 来源字段（§4.5，只增不改旧字段）：
                 * `pinned / pinnedVersion / pinDrift / canUpdate / sourceKind`。
                 * 无 pin 时 `pinned=false`、`canUpdate === updateAvailable`，旧行为不变。
                 */
                ...pinnedRow({
                    id: e.id,
                    pin: pinsMap[e.id] || null,
                    installedVersion,
                    updateAvailable,
                    sourceKind: sourceKindOf(mine),
                    foreign: Boolean(mine?.foreign),
                }),
                /** 市场卡片徽章 + 风险明细（主人 2026-11-14 要求「按权限等级明确告知风险」） */
                tier: tier.id, tierLabel: tier.label, tierColor: tier.color,
                tierSummary: tier.summary, risks: riskLines(tier),
                scopes: tier.scopes, overrides: tier.overrides,
                form: tier.form, formLabel: tier.formLabel,
            };
        });
        return {
            ok: true,
            ...(staleMeta || {}),
            rows: filterMarketRows(rows, { q, category, tag }),
            /** 筛选前的总数与可选值，面板才有得写「显示 N / M 条」和下拉 */
            total: rows.length,
            facets: facetsOf(rows),
            repo: idx.repo ?? '', branch: idx.branch ?? 'main',
            /**
             * 脚本段（任务 032）。总闸关掉时返回空数组而不是「标记为不可用」：
             * 面板据此直接不画这一段，已装脚本也不加载 —— 用户关它就是为了让它消失。
             *
             * 每条都带 `errors`（`validateScriptEntry` 的结果），面板能当场说明
             * 「这条为什么装不了」，而不是等点了安装才报错。
             */
            scriptsEnabled: scriptsOn(),
            scripts: scriptsOn() ? listScripts(idx) : [],
        };
    }
    /** 市场里的脚本行：索引声明 + 本地状态并成一行。 */
    function listScripts(idx) {
        return pickScripts(idx).map((e) => {
            const v = validateScriptEntry(e);
            const mine = readScriptSource(e.id);
            const installedSha = String(mine?.sha256 ?? '').toLowerCase();
            const declared = v.sha256;
            const revoked = isRevoked(idx, e);
            return {
                id: String(e.id ?? ''),
                name: String(e.name ?? e.id ?? ''),
                description: String(e.description ?? e.shortDesc ?? ''),
                version: e.version === undefined ? '' : String(e.version),
                sha256: declared,
                size: v.size,
                /** 人话权限行：面板逐项展示，不用自己拼文案 */
                permissions: v.permissions,
                permLines: describePerms(v.permissions),
                installed: Boolean(mine),
                installedVersion: mine?.version === undefined ? '' : String(mine.version),
                /** 当前生效形态：perScript 优先，其次 .source.json，最后存量默认 inprocess */
                runtime: resolveScriptRuntime(scriptCfg()?.perScript?.[String(e.id ?? '')], mine?.runtime),
                /** 054：停用状态与原因（配置里 perScript[id]） */
                disabled: scriptCfg()?.perScript?.[String(e.id ?? '')]?.disabled === true,
                disabledReason: String(scriptCfg()?.perScript?.[String(e.id ?? '')]?.disabledReason ?? ''),
                /**
                 * 更新判定：与扩展同一口径（比哈希），不引版本号语义 ——
                 * 作者可以不改 version 就改内容，也可以只改 version 不改内容。
                 */
                updateAvailable: Boolean(mine && declared && installedSha && installedSha !== declared),
                revoked,
                errors: v.errors,
                /** 装不了的条目仍然列出来，只是按钮禁用 + 原因可见 */
                installable: v.ok && !revoked,
                label: revoked ? '已撤回，拒绝安装' : (v.ok ? '' : v.errors[0] || '条目不合规'),
            };
        });
    }
    /**
     * 安装一条。顺序固定：撤回 → foreign → 下载 → 哈希 → 落位 → 权限 → 受管块。
     * 后两步失败不回滚扩展本体（已经装好了，删掉反而更糟），以 `warnings` 返回。
     */
    /**
     * 落位重试：只重试「目录被占用」，其余错误原样返回。
     *
     * 判据用 `registry.install()` 的真实结果，不猜「DSH 是否已经释放目录」——
     * HMR 在真机 desktop 上没有实测保证，假设它生效会在目录还被占着时继续
     * 往下走。`registry.install()` 失败自带回滚（原目录不动），所以重试安全。
     */
    async function installWithBusyRetry(staging, source, key, { intervalMs = 200, takeOver = false } = {}) {
        const deadline = now() + pauseTimeoutMs;
        for (;;) {
            const r = registry.install(staging, { source, takeOver });
            if (r.ok)
                return r;
            const busy = r.code === 'EBUSY' || r.code === 'EPERM' || r.code === 'EACCES';
            if (!busy)
                return r;
            if (now() >= deadline) {
                return {
                    ok: false, reason: 'ext_busy',
                    message: `扩展仍在运行，DSH 未及时释放目录（${pauseTimeoutMs / 1000}s 内一直被占用）；原扩展已保留，请重启 DSH 后重试`,
                };
            }
            setPhase('pause', '正在等待扩展释放目录', key);
            await wait(intervalMs);
        }
    }
    /**
     * 5.6：包一层统一收尾。installInner 里失败分支很多（索引失败 / 已撤回 /
     * foreign / 哈希不符 / 要确认权限…），在外面统一设终态，进度条不会卡在
     * 「下载中」不动。
     */
    async function install(id, opts = {}) {
        const key = String(id ?? '');
        /** 同 id 已经在装：直接拒，别让两条流程抢同一个暂存目录 */
        if (running.has(key)) {
            return {
                ok: false, reason: 'busy',
                message: `「${key}」正在安装，等这一轮跑完再点（面板上的进度条就是它）`,
            };
        }
        running.add(key);
        try {
            setPhase('index', '正在准备安装', key);
            /**
             * 先取一次索引，用它判断这个 id 是**扩展**还是**脚本**。
             *
             * 为什么不在 `installInner` 里顺手判：那条路径一进去就 `EXT_ID_RE` +
             * `registry.install()`，脚本根本不进 registry（它落在 `<dataDir>/scripts/`）。
             * 在这里分流一次，两条路各自保持自己的校验顺序，互不干扰。
             *
             * 索引只取一次：判完把结果传给下游，正常路径的请求数不变。
             */
            let idx = null;
            let idxErr = null;
            try {
                idx = await index({ refresh: true });
            }
            catch (e) {
                idxErr = e;
            }
            if (!idx) {
                /** 索引都拉不到，两条路都没法走；错误文案与 `installInner` 保持一致 */
                const r = { ok: false, reason: 'index_failed', message: `索引拉取失败：${idxErr?.message ?? idxErr}` };
                setPhase('failed', r.message, key);
                return r;
            }
            const isScript = pickScripts(idx).some((s) => String(s?.id ?? '') === key);
            const r = isScript
                ? await installScriptInner(key, opts, idx)
                : await installInner(key, opts, idx);
            /**
             * G1-08：`install(id, { pin: true })` 安装成功后用既有 `setPin` 固定到
             * 刚装版本与 sha256；固定失败（无落盘器 / 写盘失败 / 脚本无 pin）不推翻安装，
             * 结果与文案如实标注「已装但未固定」原因。
             * 未带 pin:true 的成功安装/重装不继承旧 pin（默认跟随最新）。
             */
            if (r?.ok) {
                if (opts?.pin === true) {
                    const pinRes = setPin({ id: key, mode: 'pin' });
                    if (pinRes.ok) {
                        r.pinned = true;
                        r.pin = pinRes.pin;
                        r.message = `${r.message || '已安装'}（已固定版本 ${pinRes.pin?.version ?? ''}）`;
                    }
                    else {
                        r.pinned = false;
                        r.pin = null;
                        r.pinError = { reason: pinRes.reason || 'pin_failed', message: pinRes.message || '' };
                        r.pinUnavailable = pinRes.reason === 'pin_unavailable';
                        r.message = `${r.message || '已安装'}；已装但未固定：${pinRes.message || pinRes.reason || '原因未知'}`;
                    }
                }
                else {
                    const cleared = clearPinRecord(key);
                    if (!cleared.ok)
                        log.warn?.(`[ext-market] 重装 ${key} 后清理旧固定版本失败：${cleared.message}`);
                }
            }
            if (r?.ok)
                setPhase('done', r.message || '已安装', key);
            else if (r?.reason === 'needs_scope_confirm' || r?.reason === 'needs_tier_confirm')
                setPhase('confirm', r.message || '等待确认权限', key);
            else
                setPhase('failed', r?.message || '安装失败', key);
            return r;
        }
        finally {
            running.delete(key);
        }
    }
    /**
     * 覆盖 / 删除「用户手写」目录之前**整目录备份**。
     *
     * 为什么必须备份：那类目录里的东西不是我们装的，可能是人家手写的代码，
     * 也可能是运行时数据（`imagegen` 的 `gallery.json` 就是画作库索引）。
     * 删了/覆盖了就真没了。
     *
     * 放在 `data/backups/ext-<id>-<时间>/`：和 `data/` 其它东西同级，
     * 用户找得到、也不受扩展目录清理影响。备份失败**一律中止**，宁可这次
     * 操作不做，也不要在没有退路的情况下覆盖。
     */
    /**
     * 备份保留天数。配置读不到 / 不合法就按默认 7 天——**这里不能报错也不能清成
     * 「永久保留」**：漏清一次不会坏事，但一个坏配置把退路全删光就不可逆了。
     * `<= 0` 是唯一表示「永久保留」的值（用户显式要的）。
     */
    function backupKeepDaysNow() {
        const raw = Number(marketCfgNow().backupKeepDays);
        if (!Number.isFinite(raw))
            return BACKUP_KEEP_DEFAULT_DAYS;
        return raw;
    }
    /**
     * 清掉过期的自动备份。
     *
     * 只认 `ext-<id>-YYYYMMDD-HHMMSS` 这个格式（我们自己写的），**其它目录一律不碰**
     * ——`backups/` 就在 `data/` 下面，用户很可能也往里放东西。时间从**目录名**解析
     * 而不是 mtime：`cpSync` 出来又搬过一次的目录，mtime 会被改写。
     *
     * 删除失败只记 warn：清理是收尾动作，不能因为它让这次安装 / 卸载失败。
     */
    function pruneBackups() {
        const keep = backupKeepDaysNow();
        if (!(keep > 0))
            return { removed: 0 };
        const root = join(dir, 'backups');
        let names = [];
        try {
            names = fs.readdirSync(root);
        }
        catch {
            return { removed: 0 };
        }
        const cutoff = now() - keep * 24 * 3600 * 1000;
        let removed = 0;
        for (const name of names) {
            const m = /^ext-(.+)-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(name);
            if (!m)
                continue;
            const at = new Date(Number(m[2]), Number(m[3]) - 1, Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7])).getTime();
            if (!Number.isFinite(at) || at >= cutoff)
                continue;
            try {
                rmrfSync(join(root, name));
                removed += 1;
            }
            catch (e) {
                log.warn?.(`[ext-market] 旧备份清不掉（${name}）：${e?.message ?? e}`);
            }
        }
        if (removed)
            log.info?.(`[ext-market] 已清理 ${removed} 份过期备份（保留 ${keep} 天）`);
        return { removed };
    }
    function backupForeign(id) {
        const src = registry.pathOf(id);
        if (!fs.existsSync(src))
            return '';
        const root = join(dir, 'backups');
        const d = new Date(now());
        const p2 = (n) => String(n).padStart(2, '0');
        const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
        const dest = join(root, `ext-${id}-${stamp}`);
        fs.mkdirSync(root, { recursive: true });
        fs.cpSync(src, dest, { recursive: true });
        /**
         * 备份成功之后再清旧的：先删后拷的顺序，万一拷贝失败会连退路一起没了。
         */
        pruneBackups();
        return dest;
    }
    async function installInner(id, { confirmScopes = false, confirmTier, force = false, takeOver = false, version = undefined, replaceSource = false, enableGate = null } = {}, prefetched = null) {
        let usedPkgName = ''; // 本次用到 / 建成的缓存目录名（`<id>@<sha12>`），finally 保护它
        const key = String(id ?? '');
        if (!EXT_ID_RE.test(key))
            return { ok: false, reason: 'bad_id', message: '扩展 id 不合法' };
        let idx;
        if (prefetched) {
            /** `install()` 已经把索引取回来了，别为了同一份数据再打一次 */
            idx = prefetched;
        }
        else {
            try {
                idx = await index({ refresh: true });
            }
            catch (e) {
                return { ok: false, reason: 'index_failed', message: `索引拉取失败：${e?.message ?? e}` };
            }
        }
        const entry = pickExtensions(idx).find((e) => e.id === key);
        if (!entry)
            return { ok: false, reason: 'not_found', message: `索引里没有扩展 ${key}` };
        if (isRevoked(idx, entry))
            return { ok: false, reason: 'revoked', message: `${key} 已被撤回，拒绝安装` };
        /**
         * 批20 · 225（220 残余）：严格模式纵深闸（宿主注入 `enableGate`）。
         *
         * 单件路由前置闸只保护经宿主那条路；直接调 `install()` / `installInner()`
         * 的代码路径（含 `updateAll` 逐条）也要有同一道闸。放在 entry / 撤回校验之后、
         * `resolveVersionEntry` 与手写目录备份之前：被拒时**不下载、不备份、不落位、
         * 不改启用状态**，也不碰 `registry.install()` / `clientStore`。
         * 首次安装天然放行（未落位 → `configSpecOf` 为空 → `missing:[]` → `ok:true`）。
         * 闸抛错 / 返回被拒的 Promise 一律按保守拒绝处理（宁可不装，不越闸装）。
         */
        if (typeof enableGate === 'function') {
            let gate;
            try {
                gate = await enableGate(key);
            }
            catch (e) {
                return {
                    ok: false, reason: 'gate_failed', id: key, skipped: 'strict-required',
                    message: `启用闸检查失败，保守拒绝安装：${e?.message ?? e}`,
                };
            }
            /**
             * 批24 · 239（231 B-06）：拒闸结果补 `skipped:'strict-required'`，与 updateAll 前置闸结果
             * 形状一致；保留 gate 自带 reason/missing/message 等全部字段。用 Object.assign 追加，
             * 保持 `{ ...gate, ok: false }` 片段原样。
             */
            if (gate && gate.ok === false)
                return Object.assign({ ...gate, ok: false }, { skipped: 'strict-required' });
        }
        /**
         * U50：解析要装的版本（缺省 = 顶层最新，旧索引行为零变化）。
         * 解析失败（不存在 / 非法 / 宿主太旧 / 版本级撤回）在下载与落位之前直接返回。
         * 后续撤回、哈希、缓存键、下载、落位、`.source.json` 全部用生效视图 `view`。
         */
        const mineRow = typeof registry.list === 'function'
            ? registry.list().find((x) => x.id === key)
            : null;
        const resolved = resolveVersionEntry(entry, version, {
            hostVersion: hostVersionNow(),
            installedVersion: installedVersionOf(mineRow),
        });
        if (!resolved.ok) {
            return {
                ok: false, reason: resolved.reason, message: resolved.message,
                ...(resolved.available ? { available: resolved.available } : {}),
                ...(resolved.need ? { need: resolved.need } : {}),
                ...(resolved.have !== undefined ? { have: resolved.have } : {}),
            };
        }
        const view = resolved.view;
        const resolvedVersion = String(resolved.version ?? '');
        /**
         * 用户手写目录**一律拒**，不给 force 后门：阶段 1 复核时已经把
         * `registry.install()` 的 force 口子删了（市场一旦能给，就等于开了
         * 覆盖用户文件的后门）。要接管就由用户自己删目录，那是他看得见的动作。
         */
        if (registry.isForeign(key)) {
            /**
             * 用户手写目录默认拒。带 `takeOver` 才放行，而且**先整目录备份**。
             *
             * 为什么改口（原注释写的是「一律拒，不给 force 后门」）：判据只看有没有
             * `.source.json`，而整目录拷进来（或手工解压）的**官方扩展**同样没有那个
             * 文件——用户会看到「有卸载按钮却没有、也换不成官方版」。真正的风险是
             * 覆盖掉用户手写的东西，那个风险靠**备份 + 面板二次确认**兜，不靠让人
             * 自己去文件管理器删目录（那才是最容易误删的动作）。
             */
            if (!takeOver) {
                return { ok: false, reason: 'foreign', message: `${key} 是用户手写的扩展，拒绝覆盖；要替换成官方版请确认后用 takeOver（会先备份）` };
            }
            try {
                backupForeign(key);
            }
            catch (e) {
                return { ok: false, reason: 'backup_failed', message: `备份失败，没有覆盖：${e?.message ?? e}` };
            }
        }
        /**
         * 来源冲突闸（U53 B3）：同 id 已由源码直装（`.source.json.kind === 'git'`）时，
         * 市场安装一律拒（`source_conflict`），除非显式 `replaceSource` 且先整目录备份——
         * 身份与来源必须可追溯，不能被一次普通更新悄悄换掉。
         */
        if (mineRow && mineRow.source && typeof mineRow.source === 'object' && mineRow.source.kind === 'git') {
            if (!replaceSource) {
                return {
                    ok: false, reason: 'source_conflict',
                    message: `${key} 是源码安装的扩展（git 来源），市场安装不覆盖；确认替换请带 replaceSource（会先备份）`,
                };
            }
            try {
                backupForeign(key);
            }
            catch (e) {
                return { ok: false, reason: 'backup_failed', message: `备份失败，没有覆盖：${e?.message ?? e}` };
            }
        }
        /**
         * 已是最新版就直接收工。以前「重装」会把整仓 tar.gz 再下一遍、重新落位、
         * 还轮换一次令牌（旧令牌立刻 401），用户切个页签回来再点一下就白挨这些。
         *
         * 判据与 `list()` 的 `updateAvailable` 同源：`.source.json` 里的目录哈希
         * 对索引声明的 sha256。`force` 是**唯一**绕过口子，留给「目录疑似坏了，
         * 想照着索引重新铺一遍」的场景，前端必须二次确认才给。
         * 短路不跳过撤回 / foreign / 哈希校验 —— 它只是不重复下载与落位。
         */
        const wantSha = entryHash(view);
        const installedSha = String(mineRow?.source?.sha256 ?? '').toLowerCase();
        if (!force && /^[0-9a-f]{64}$/.test(wantSha) && installedMatchesDeclared(installedSha, view)) {
            return {
                ok: true, id: key, alreadyLatest: true, version: resolvedVersion,
                ...(resolved.downgrade ? { downgrade: true } : {}),
                message: `扩展「${key}」已是最新版（${wantSha.slice(0, 12)}…），无需重复安装`,
            };
        }
        const warnings = [];
        /** 安装状态机的回滚记录（见下方「先禁用 → 校验清单 → 通过才启用」） */
        let clientRollback = null;
        /** 只要摘过受管块，任何出口（含抛错）都必须写回，绝不能把扩展留在离线状态 */
        let needsResume = false;
        const resume = () => {
            if (!needsResume)
                return;
            needsResume = false;
            setPhase('resume', '正在恢复扩展连接', key);
            try {
                syncBlock();
            }
            catch (e) {
                warnings.push(`扩展连接未能自动恢复（${e?.message ?? e}）：请重载 DSH 或手动同步受管块`);
            }
        };
        /**
         * 下载中的残留目录（`<cacheRoot>.part`）。`finally` **只清它** ——
         * 已校验上位的缓存目录一个字节都不删，这正是本项的全部意义。
         * 上位成功后置空，避免把刚 rename 过去的目录再删一遍。
         */
        let partRoot = '';
        try {
            /**
             * **必须有一个合法 sha256。** 缺了就无法校验内容，等于「索引说什么就装什么」；
             * `build-index.mjs` 对扩展一定会算哈希，所以拒掉不会误伤合法条目。
             *
             * 这一步提到下载之前：缓存判据要用它算目录名，缺哈希的条目也不该先落盘。
             */
            const { legacy, current } = entryHashes(view);
            const want = current || legacy;
            if (!want)
                throw new Error('索引条目缺 sha256，拒绝安装（无法校验内容）');
            const repoNow = String(idx.repo ?? '');
            const branchNow = String(idx.branch ?? 'main');
            /**
             * 内容寻址的包缓存（任务 047）。
             *
             * 原来的问题：确认权限要跑两遍完整流程。第一遍下完整个包、校验通过，在
             * `scopes` 处返回 `needs_scope_confirm`，`finally` 把暂存目录删掉；用户点
             * 「确认」后面板带 `confirmScopes:true` 再发一次，**整包又下一次**。条目
             * 不单独给 `tarball` 时下的是整仓归档，慢网用户白等两遍。
             *
             * 现在的做法：校验通过的目录按 `<id>@<sha 前 12 位>` 留在 `.pkg/` 里，
             * 第二遍直接复用。名字带哈希是**内容寻址**——换版本自然落到另一个目录，
             * 同名替换不会出现「删一半再写」的中间态（`.part` 校验完 `rename` 过去，
             * 同一分区内是原子的）。
             *
             * 命中的三个条件见 `pkgMetaOk`：目录在、`sha256` 相符、`repo`/`branch`
             * 相符。**命中也要重算一次目录哈希**：`pkg.json` 只证明「上次校验过」，
             * 磁盘上的内容可能被杀毒 / 手改 / 半截拷贝弄坏，错一个字节就得重下。
             *
             * 复用的前提是 `registry.install()` 用 `cpSync` **拷出来**而不是搬走
             * （`ext-registry.ts` 的 `install()`）。那里改成 rename 就等于把缓存吃掉。
             */
            const cacheRoot = pkgRootOf(key, want);
            usedPkgName = `${key}@${String(want).slice(0, 12)}`;
            /** 落位源必须是「目录名 = id」的那一层（`registry.install` 的 `expectedId`） */
            let pkgDir = join(cacheRoot, key);
            partRoot = `${cacheRoot}.part`;
            let verifiedHash = '';
            if (fs.existsSync(pkgDir) && pkgMetaOk(cacheRoot, { want, repo: repoNow, branch: branchNow })) {
                setPhase('verify', '正在校验缓存的扩展包', key);
                let v;
                try {
                    v = await verifyTree(pkgDir, { want, legacy });
                }
                catch (e) {
                    /** 读不动（权限 / 文件消失）：当未命中处理，重下比报错好 */
                    v = { ok: false, hash: '', gotNew: '' };
                    log.warn?.(`[ext-market] 包缓存 ${key} 读取失败（${e?.message ?? e}），重新下载`);
                }
                if (v.ok) {
                    verifiedHash = v.hash;
                }
                else {
                    /**
                     * 缓存内容与 `pkg.json` 不符：**视为未命中**并删掉重下。
                     * 不直接信任 meta —— 它只说明「上次」校验过，不是现在。
                     */
                    log.warn?.(`[ext-market] 包缓存 ${key}@${want.slice(0, 12)} 校验不符，重新下载`);
                    rmrfSync(cacheRoot);
                }
            }
            if (!verifiedHash) {
                setPhase('download', '正在下载扩展包', key);
                rmrfSync(partRoot);
                await downloadPkg(view, join(partRoot, key), {
                    repo: idx.repo,
                    branch: idx.branch ?? 'main',
                    /** 换源：Gitee 镜像的归档地址与 codeload 不同，但结构一样（单层顶层目录） */
                    source: sourceNow(),
                    /** 按字节回报，进度条不再几十秒一动不动像卡死 */
                    onProgress: (got, total) => setPhase('download', `已下载 ${formatBytes(got)}${total ? ` / ${formatBytes(total)}` : ''}`, key),
                });
                setPhase('verify', '正在校验目录哈希', key);
                const v = await verifyTree(join(partRoot, key), { want, legacy });
                if (!v.ok) {
                    throw new Error(`目录哈希与索引不一致（索引 ${want.slice(0, 12)}…，实际 ${v.gotNew.slice(0, 12)}…）`);
                }
                verifiedHash = v.hash;
                /**
                 * **先写元信息、再 rename**：rename 过去的那一刻，条目就是「已校验 +
                 * 元信息完整」的——中途断电只会留下 `.part`，下次安装当残留清掉。
                 * 反过来（先 rename 后写 meta）会留下一个没有 meta 的目录，虽然也会
                 * 被判未命中，但白占一次重下。
                 */
                writePkgMeta(partRoot, { repo: repoNow, branch: branchNow, sha256: want, version: resolvedVersion, at: now() });
                /** 同名旧目录（哈希不符 / meta 坏了）先清掉，rename 才是干净的原子替换 */
                rmrfSync(cacheRoot);
                ({ pkgDir, partRoot } = await publishPackage({ partRoot, cacheRoot, key, verifiedHash, legacy, warnings }));
            }
            /**
             * 分级确认（2026-11-14 全放开配套）。
             *
             * 以前只把「敏感 scope 的英文名字」列出来，主人根本看不出
             * `agent:write` 意味着「会烧模型额度」。现在按 L0–L3 现算等级，
             * 逐条给人话后果（Chrome 权限警告那套），L3 额外说明「停用才能恢复」。
             *
             * 兼容：`confirmScopes:true` 仍是唯一必填确认，旧前端零改动可用；
             * 前端若传 `confirmTier`，L3 会再要求明确确认到该等级。
             */
            setPhase('scopes', '正在检查权限声明', key);
            const staged = readJson(join(pkgDir, MANIFEST_FILE));
            const sens = sensitiveScopesOf(staged);
            /** 审核状态只从索引条目取（清单自填不认），和市场卡片算同一个等级 */
            const derived = deriveTier(staged, { verified: view.verified });
            if ((derived.level >= 2 || sens.length) && confirmScopes !== true) {
                return {
                    ok: false,
                    reason: 'needs_scope_confirm',
                    scopes: sens,
                    tier: derived.id, tierLabel: derived.label, tierColor: derived.color,
                    confirm: derived.confirm, risks: riskLines(derived),
                    overrides: derived.overrides, form: derived.form,
                    message: installNotice(derived, { name: view.name ?? key }),
                };
            }
            if (confirmTier !== undefined && derived.level >= 3 && String(confirmTier) !== derived.id) {
                return {
                    ok: false, reason: 'needs_tier_confirm', tier: derived.id,
                    message: `扩展「${key}」是 ${derived.id}（${derived.label}）等级，需要明确确认后才能安装。${derived.summary}`,
                };
            }
            /**
             * 更新已装且正在运行的 stdio 扩展：落位前先摘掉它的受管块条目，
             * 让 DSH 自己 dispose 连接、放开目录。Windows 上扩展子进程的 cwd
             * 就是 `<dataDir>/extensions/<id>/`，不松开目录 rename 必然 EBUSY。
             * 新装 / 手写目录 / streamable-http 都不碰配置。
             */
            const local = typeof registry.list === 'function'
                ? registry.list().find((x) => x.id === key) : null;
            const needPause = Boolean(extPatch && local && !local.foreign
                && (local.manifest?.transport ?? 'stdio') === 'stdio');
            if (needPause) {
                setPhase('pause', '正在暂停扩展连接', key);
                needsResume = true; // 先置位：render 半途抛错也要兜底恢复
                syncBlock({ exclude: key }); // ext-patch 自带备份 + 写后校验 + 逐字节回滚
            }
            setPhase('install', '正在落位', key);
            const source = {
                repo: idx.repo ?? '',
                branch: idx.branch ?? 'main',
                path: view.path ?? '',
                sha256: verifiedHash,
                /** U50：本次生效版本（`list()` 的 `installedVersion` 优先读它） */
                version: resolvedVersion,
                /**
                 * 审核状态跟着落盘（只从索引取，不认清单自填）。已装页要复算同一个
                 * 等级，缺了它的话「市场 L2、已装页 L3」又会对不上。
                 */
                verified: view.verified ?? '',
                installedAt: now(),
            };
            /**
             * 落位源取缓存或经复核的暂存目录的 `<id>/` 那层：`registry.install()` 是 `cpSync`
             * 拷出来，缓存本身不动 —— 所以同一条目可以被「确认」这一步、乃至下一次
             * 重装反复复用，直到被 `sweepPkg()` 回收。
             */
            const priorClient = clientStore && typeof clientStore.get === 'function'
                ? clientStore.get('ext:' + key) : null;
            const r = await installWithBusyRetry(pkgDir, source, key, { takeOver });
            if (!r.ok) {
                if (r.reason === 'ext_busy')
                    return { ok: false, reason: r.reason, message: r.message, warnings };
                throw new Error(r.reason || '落位失败');
            }
            /**
             * 安装状态机（U57 / 审计 E-3）：**先禁用 → 校验清单 → 通过才启用**。
             *
             * `registry.install()` 成功后令牌与 `api.clients` 记录已就位（enabled:true），
             * 但「装上去的清单 == 安装那一刻的清单」还没被独立核对过。这里：
             *   1. 先把 `ext:<id>` 写成 `enabled:false`（令牌立刻验不过）；
             *   2. `manifestStateOf()` 校安装指纹 + `read()` 确认清单可读；
             *   3. 通过才恢复 `enabled:true`；**明确失败**保持禁用并返回 `verify_failed`。
             * 更新场景校验异常时，finally 按 `settleInstallClient({ errored:true })`
             * 恢复安装前的启用状态，绝不把原本启用的扩展误留禁用。
             */
            let verifyFailed = false;
            if (clientStore && typeof clientStore.get === 'function' && typeof clientStore.add === 'function') {
                const rec = clientStore.get('ext:' + key);
                if (rec) {
                    clientRollback = {
                        existed: Boolean(priorClient),
                        priorEnabled: priorClient ? priorClient.enabled !== false : false,
                        errored: false,
                        decided: false,
                    };
                    clientStore.add({ ...rec, enabled: false });
                    let st = { ok: true, known: false };
                    let verified = false;
                    let errored = false;
                    try {
                        st = typeof registry.manifestStateOf === 'function'
                            ? registry.manifestStateOf(key) : { ok: true, known: false };
                        verified = !st || st.ok !== false;
                        if (verified && typeof registry.read === 'function')
                            verified = Boolean(registry.read(key));
                        if (!verified)
                            log.warn?.(`[ext-market] 扩展 ${key} 清单校验未通过：${st?.why || '清单不可读'}，保持停用`);
                    }
                    catch (e) {
                        errored = true;
                        log.warn?.(`[ext-market] 扩展 ${key} 清单校验异常：${e?.message ?? e}`);
                    }
                    const dec = settleInstallClient({
                        verified,
                        existed: clientRollback.existed,
                        errored,
                        priorEnabled: clientRollback.priorEnabled,
                    });
                    if (errored) {
                        /** 异常路径：不在这一层定死，交 finally 按 settle 结果恢复 */
                        clientRollback.errored = true;
                        verifyFailed = true;
                    }
                    else if (dec.enabled) {
                        const cur = clientStore.get('ext:' + key) ?? rec;
                        clientStore.add({ ...cur, enabled: true });
                        clientRollback.decided = true;
                    }
                    else {
                        /** 校验明确失败：保持 enabled:false，不恢复 */
                        verifyFailed = true;
                        clientRollback.decided = true;
                    }
                }
            }
            if (verifyFailed) {
                forgetIfDisabled(clientStore, key);
                const tail = clientRollback?.errored
                    ? (clientRollback.existed && clientRollback.priorEnabled
                        ? '清单校验异常，已恢复安装前的启用状态；请重试安装'
                        : '清单校验异常，扩展保持停用；请重试安装')
                    : (clientRollback?.existed
                        ? `扩展「${key}」清单校验未通过，已停用（重新安装可恢复）`
                        : `扩展「${key}」清单校验未通过，未启用（重新安装可恢复）`);
                return { ok: false, reason: 'verify_failed', message: tail, warnings };
            }
            setPhase('finalize', '正在写权限组与受管块', key);
            if (extGroups) {
                try {
                    extGroups.add(key, { label: view.name ?? key, capStore });
                }
                catch (e) {
                    warnings.push(`权限组初始化失败：${e?.message ?? e}`);
                }
            }
            if (extPatch) {
                /** 写回完整受管块 = 恢复连接，DSH 重新拉起扩展时读到的是新代码 */
                if (needPause)
                    setPhase('resume', '正在恢复扩展连接', key);
                try {
                    syncBlock();
                    needsResume = false;
                }
                catch (e) {
                    warnings.push(`受管块未写入：${e?.message ?? e}`);
                }
            }
            else {
                needsResume = false;
            }
            log.info?.(`已安装扩展 ${key}${warnings.length ? `（${warnings.length} 项待处理）` : ''}`);
            return {
                ok: true, id: key, version: resolvedVersion,
                ...(resolved.downgrade ? { downgrade: true } : {}),
                warnings,
                message: warnings.length ? `已安装，但有 ${warnings.length} 项没接上：${warnings[0]}` : '已安装，下一条消息生效',
            };
        }
        catch (e) {
            /** 安装失败必须进日志环：面板只拿得到返回值，用户点一次就忘，报错却要能事后追。 */
            log.error?.(`安装扩展 ${key} 失败：${e?.message ?? e}`);
            return { ok: false, reason: 'install_failed', message: `安装失败：${e?.message ?? e}`, warnings };
        }
        finally {
            /**
             * 安装状态机的异常退出兜底：校验过程抛错等异常路径下，更新场景要把
             * 安装前本已启用的旧记录恢复为启用（校验明确失败时 `decided=true`，不恢复）。
             */
            if (clientRollback && !clientRollback.decided && clientRollback.errored) {
                try {
                    const dec = settleInstallClient({
                        verified: false,
                        existed: clientRollback.existed,
                        errored: true,
                        priorEnabled: clientRollback.priorEnabled,
                    });
                    if (dec.action === 'restore') {
                        const cur = clientStore?.get?.('ext:' + key);
                        if (cur)
                            clientStore.add({ ...cur, enabled: true });
                    }
                }
                catch (e) {
                    log.warn?.(`[ext-market] 扩展 ${key} 的客户端启用状态恢复失败：${e?.message ?? e}`);
                }
            }
            resume(); // 幂等：正常路径已写回就不再动
            /**
             * **只清 `.part`**。以前这里是 `rmrfSync(staging)`，把刚下好的整包删掉，
             * 于是「等待权限确认」那一次返回后什么都没留下，用户一确认就得再下一次。
             * 已校验上位的缓存目录刻意保留（上位后 `partRoot` 已置空，这里不会碰它）。
             */
            if (partRoot)
                rmrfSync(partRoot);
            /** 049：每次装完清一次缓存，但**绝不删本次刚用/刚建的那一份**（否则确认那一步永远命中不了） */
            try {
                sweepPkg(usedPkgName ? [usedPkgName] : []);
            }
            catch (e) {
                log.warn?.(`[ext-market] 包缓存清理失败（不影响本次安装）：${e?.message ?? e}`);
            }
        }
    }
    /**
     * 源码直装（U53 批 B3 · 104 子方案 §Q1 / §4.1 / §4.3）。
     *
     * 公开 GitHub 仓库 tarball → 解压 → 校验清单 / serverName → 来源冲突闸 →
     * tier/scope 二次确认 → 摘受管块 → `registry.install(kind:'git')` →
     * 先禁用→校验→启用状态机 → 权限组 + 受管块回写。
     *
     * 与市场安装的区别只有「来源」：不走索引、不验签、不消费索引 sha256；
     * 下载后自己算目录哈希写进 `.source.json`，`verified:''`（未审核 → 不封顶）。
     * 校验 / 确认 / 落位 / 状态机 / 备份全部复用既有机制，不另开旁路。
     *
     * `download` 可注入（测试 / 自定义）——签名与 `createExtMarket({download})`
     * 一致：`(entry, dest, opts) => Promise<number>`；`entry = { tarball, path }`。
     * `fetchCommit` 可注入（测试）——`({repo, ref}) => {sha}|string`；失败降级不阻断。
     * `enableGate` 可注入（宿主 strictRequired 闸）——`(id) => {ok:false,...}`（批21 · 227：兼容异步闸与异常兜底）。
     */
    async function installFromSource({ repo, ref, subdir = '', confirmScopes = false, confirmTier, takeOverSource = false, download: sourceDownload = null, fetchCommit = null, enableGate = null, } = {}) {
        const parsed = parseGithubSource({ repo, ref, subdir });
        if (!parsed.ok) {
            return { ok: false, reason: 'bad_source', message: parsed.message, errors: parsed.errors };
        }
        let tarball = '';
        try {
            tarball = assertSourceTarballUrl(tarballUrlOf(parsed));
        }
        catch (e) {
            return { ok: false, reason: 'bad_source', message: `源码包地址不合法：${e?.message ?? e}` };
        }
        const workRoot = join(tmpRoot, `source-${now()}-${Math.random().toString(36).slice(2, 8)}`);
        const rawDir = join(workRoot, 'raw');
        const warnings = [];
        let id = '';
        let locked = false;
        let clientRollback = null;
        let needsResume = false;
        const resume = () => {
            if (!needsResume)
                return;
            needsResume = false;
            setPhase('resume', '正在恢复扩展连接', id);
            try {
                syncBlock();
            }
            catch (e) {
                warnings.push(`扩展连接未能自动恢复（${e?.message ?? e}）：请重载 DSH 或手动同步受管块`);
            }
        };
        try {
            setPhase('download', '正在下载源码包', '');
            rmrfSync(workRoot);
            const dl = typeof sourceDownload === 'function' ? sourceDownload : downloadPkg;
            try {
                await dl({ tarball, path: parsed.subdir || '' }, rawDir, {
                    repo: parsed.repo,
                    branch: parsed.ref,
                    source: 'github',
                    guard: guardNow(),
                    onProgress: (got, total) => setPhase('download', `已下载 ${formatBytes(got)}${total ? ` / ${formatBytes(total)}` : ''}`, ''),
                });
            }
            catch (e) {
                log.error?.(`源码安装 ${parsed.repo}@${parsed.ref} 下载失败：${e?.message ?? e}`);
                return { ok: false, reason: 'install_failed', message: `下载源码包失败：${e?.message ?? e}` };
            }
            setPhase('verify', '正在校验源码清单', '');
            const rawManifest = readJson(join(rawDir, MANIFEST_FILE));
            const validated = validateManifest(rawManifest);
            if (!validated.ok) {
                return {
                    ok: false, reason: 'install_failed',
                    message: `源码包清单不合规，拒绝安装：${validated.errors.join('；')}`,
                    errors: validated.errors,
                };
            }
            const manifest = validated.manifest;
            id = manifest.id;
            /** 落位源目录名必须等于 id（registry.install 的 expectedId 校验） */
            const staging = join(workRoot, id);
            if (running.has(id)) {
                return { ok: false, reason: 'busy', message: `「${id}」正在安装，等这一轮跑完再点` };
            }
            running.add(id);
            locked = true;
            fs.renameSync(rawDir, staging);
            /**
             * 来源冲突闸：同 id 已有手写目录（foreign）或市场装（无 `kind:'git'`）一律拒，
             * 仅显式 `takeOverSource:true` 才放行（确认后先整目录备份）；git 覆盖 git
             * 是正常更新，直接放行。
             */
            const existing = typeof registry.list === 'function'
                ? registry.list().find((x) => x.id === id) || null
                : null;
            const existingSource = existing?.source && typeof existing.source === 'object' ? existing.source : null;
            const existingKind = !existing
                ? ''
                : (existing.foreign ? 'manual' : (existingSource ? (existingSource.kind === 'git' ? 'git' : 'market') : 'manual'));
            const foreignDir = typeof registry.isForeign === 'function' ? registry.isForeign(id) : existingKind === 'manual';
            let needBackup = false;
            let takeOver = false;
            if (foreignDir || existingKind === 'manual') {
                if (!takeOverSource) {
                    return {
                        ok: false, reason: 'source_conflict',
                        message: `「${id}」已有手写目录，源码安装不覆盖；确认替换请带 takeOverSource（会先备份）`,
                    };
                }
                needBackup = true;
                takeOver = true;
            }
            else if (existingKind === 'market') {
                if (!takeOverSource) {
                    return {
                        ok: false, reason: 'source_conflict',
                        message: `「${id}」已由市场安装，源码安装不覆盖；确认替换请带 takeOverSource（会先备份）`,
                    };
                }
                needBackup = true;
            }
            /**
             * 严格模式闸（宿主注入）：已落位扩展缺必填时禁止启用 / 更新；首次安装天然放行。
             * 批21 · 227：兼容同步/异步闸（`await`）与异常兜底（同步 throw / reject 均保守拒绝，
             * 返回形状与 `installInner` 的 `gate_failed` 对齐；被拒时不落位、不备份、不写令牌）。
             */
            if (typeof enableGate === 'function') {
                let gate;
                try {
                    gate = await enableGate(id);
                }
                catch (e) {
                    return {
                        ok: false, reason: 'gate_failed', id, skipped: 'strict-required',
                        message: `启用闸检查失败，保守拒绝安装：${e?.message ?? e}`,
                    };
                }
                /** 批24 · 239（231 B-06）：与 installInner 同形，拒闸补 `skipped:'strict-required'` 并保留 gate 字段 */
                if (gate && gate.ok === false)
                    return Object.assign({ ...gate, ok: false }, { skipped: 'strict-required' });
            }
            /**
             * commit 元数据（best-effort）：ref 本身是 40 位 commit 直接用；否则可注入
             * `fetchCommit`，默认走 GitHub API；注入了 download 的调用方不偷打网络，
             * 直接降级 `commitResolved:false`（复查时按内容哈希比对）。
             */
            let meta = resolveCommitMeta({ commit: parsed.ref });
            if (!meta.commitResolved) {
                if (typeof fetchCommit === 'function') {
                    try {
                        const got = await fetchCommit({ repo: parsed.repo, ref: parsed.ref });
                        meta = resolveCommitMeta({
                            api: got,
                            commit: typeof got === 'string' ? got : (got?.sha ?? got?.commit),
                        });
                    }
                    catch {
                        meta = { commit: '', commitResolved: false };
                    }
                }
                else if (typeof sourceDownload !== 'function' && !hasInjectedDownload) {
                    meta = await defaultCommitLookup(parsed.repo, parsed.ref);
                }
            }
            setPhase('verify', '正在计算源码目录哈希', id);
            const treeSha = await hashDir(staging);
            setPhase('scopes', '正在检查权限声明', id);
            const sens = sensitiveScopesOf(manifest);
            /** 无审核（verified:''）→ 不封顶，可能 L3；与市场同一套分级 */
            const derived = deriveTier(manifest, { verified: '' });
            if ((derived.level >= 2 || sens.length) && confirmScopes !== true) {
                return {
                    ok: false,
                    reason: 'needs_scope_confirm',
                    id,
                    scopes: sens,
                    tier: derived.id, tierLabel: derived.label, tierColor: derived.color,
                    confirm: derived.confirm, risks: riskLines(derived),
                    overrides: derived.overrides, form: derived.form,
                    message: installNotice(derived, { name: manifest.name ?? id }),
                };
            }
            if (derived.level >= 3 && String(confirmTier ?? '') !== derived.id) {
                return {
                    ok: false, reason: 'needs_tier_confirm', id, tier: derived.id,
                    message: `扩展「${id}」是 ${derived.id}（${derived.label}）等级，需要明确确认后才能安装。${derived.summary}`,
                };
            }
            if (needBackup) {
                try {
                    backupForeign(id);
                }
                catch (e) {
                    return { ok: false, reason: 'backup_failed', message: `备份失败，没有覆盖：${e?.message ?? e}` };
                }
            }
            /** 更新已装且正在运行的 stdio 扩展：落位前先摘受管块（同市场安装） */
            const needPause = Boolean(extPatch && existing && !existing.foreign
                && (existing.manifest?.transport ?? 'stdio') === 'stdio');
            if (needPause) {
                setPhase('pause', '正在暂停扩展连接', id);
                needsResume = true;
                syncBlock({ exclude: id });
            }
            setPhase('install', '正在落位', id);
            const source = sourceRecordOf({
                repo: parsed.repo,
                ref: parsed.ref,
                requestedRef: parsed.ref,
                subdir: parsed.subdir,
                commit: meta.commit,
                commitResolved: meta.commitResolved,
                sha256: treeSha,
                version: manifest.version ?? '',
                installedAt: now(),
            });
            const priorClient = clientStore && typeof clientStore.get === 'function'
                ? clientStore.get('ext:' + id) : null;
            const r = await installWithBusyRetry(staging, source, id, { takeOver });
            if (!r.ok) {
                if (r.reason === 'ext_busy')
                    return { ok: false, reason: r.reason, message: r.message, warnings };
                throw new Error(r.reason || '落位失败');
            }
            /** 状态机：先禁用 → 校验清单 → 通过才启用（与市场安装逐行同口径） */
            let verifyFailed = false;
            if (clientStore && typeof clientStore.get === 'function' && typeof clientStore.add === 'function') {
                const rec = clientStore.get('ext:' + id);
                if (rec) {
                    clientRollback = {
                        existed: Boolean(priorClient),
                        priorEnabled: priorClient ? priorClient.enabled !== false : false,
                        errored: false,
                        decided: false,
                    };
                    clientStore.add({ ...rec, enabled: false });
                    let st = { ok: true, known: false };
                    let verified = false;
                    let errored = false;
                    try {
                        st = typeof registry.manifestStateOf === 'function'
                            ? registry.manifestStateOf(id) : { ok: true, known: false };
                        verified = !st || st.ok !== false;
                        if (verified && typeof registry.read === 'function')
                            verified = Boolean(registry.read(id));
                        if (!verified)
                            log.warn?.(`[ext-market] 扩展 ${id} 清单校验未通过：${st?.why || '清单不可读'}，保持停用`);
                    }
                    catch (e) {
                        errored = true;
                        log.warn?.(`[ext-market] 扩展 ${id} 清单校验异常：${e?.message ?? e}`);
                    }
                    const dec = settleInstallClient({
                        verified,
                        existed: clientRollback.existed,
                        errored,
                        priorEnabled: clientRollback.priorEnabled,
                    });
                    if (errored) {
                        clientRollback.errored = true;
                        verifyFailed = true;
                    }
                    else if (dec.enabled) {
                        const cur = clientStore.get('ext:' + id) ?? rec;
                        clientStore.add({ ...cur, enabled: true });
                        clientRollback.decided = true;
                    }
                    else {
                        verifyFailed = true;
                        clientRollback.decided = true;
                    }
                }
            }
            if (verifyFailed) {
                forgetIfDisabled(clientStore, id);
                const tail = clientRollback?.errored
                    ? (clientRollback.existed && clientRollback.priorEnabled
                        ? '清单校验异常，已恢复安装前的启用状态；请重试安装'
                        : '清单校验异常，扩展保持停用；请重试安装')
                    : (clientRollback?.existed
                        ? `扩展「${id}」清单校验未通过，已停用（重新安装可恢复）`
                        : `扩展「${id}」清单校验未通过，未启用（重新安装可恢复）`);
                return { ok: false, reason: 'verify_failed', message: tail, warnings };
            }
            setPhase('finalize', '正在写权限组与受管块', id);
            if (extGroups) {
                try {
                    extGroups.add(id, { label: manifest.name ?? id, capStore });
                }
                catch (e) {
                    warnings.push(`权限组初始化失败：${e?.message ?? e}`);
                }
            }
            if (extPatch) {
                if (needPause)
                    setPhase('resume', '正在恢复扩展连接', id);
                try {
                    syncBlock();
                    needsResume = false;
                }
                catch (e) {
                    warnings.push(`受管块未写入：${e?.message ?? e}`);
                }
            }
            else {
                needsResume = false;
            }
            setPhase('done', '已安装', id);
            log.info?.(`已从源码安装扩展 ${id}（${parsed.repo}@${parsed.ref}）`);
            return {
                ok: true, id, version: String(manifest.version ?? ''), source: 'git',
                warnings,
                message: warnings.length ? `已安装，但有 ${warnings.length} 项没接上：${warnings[0]}` : '已安装，下一条消息生效',
            };
        }
        catch (e) {
            log.error?.(`源码安装 ${parsed.repo}@${parsed.ref} 失败：${e?.message ?? e}`);
            return { ok: false, reason: 'install_failed', message: `安装失败：${e?.message ?? e}`, warnings };
        }
        finally {
            if (clientRollback && !clientRollback.decided && clientRollback.errored) {
                try {
                    const dec = settleInstallClient({
                        verified: false,
                        existed: clientRollback.existed,
                        errored: true,
                        priorEnabled: clientRollback.priorEnabled,
                    });
                    if (dec.action === 'restore') {
                        const cur = clientStore?.get?.('ext:' + id);
                        if (cur)
                            clientStore.add({ ...cur, enabled: true });
                    }
                }
                catch (e) {
                    log.warn?.(`[ext-market] 扩展 ${id} 的客户端启用状态恢复失败：${e?.message ?? e}`);
                }
            }
            resume();
            if (locked)
                running.delete(id);
            try {
                rmrfSync(workRoot);
            }
            catch { /* 清理失败不影响结果 */ }
            try {
                sweepPkg();
            }
            catch (e) {
                log.warn?.(`[ext-market] 包缓存清理失败（不影响本次安装）：${e?.message ?? e}`);
            }
        }
    }
    /**
     * 装一个脚本（任务 032）。
     *
     * 顺序固定：总闸 → 撤回 → 条目校验 → 已是最新 → **权限确认** → 下载 →
     * 大小 → 哈希 → 落位。前四步任何一步不过都**一个字节都不落盘**。
     *
     * 与扩展的三处不同：
     *   · 脚本不进 `registry`（它是单文件，落在 `<dataDir>/scripts/<id>/`），
     *     所以没有 `.source.json` 之外的状态、也没有权限组 / 受管块；
     *   · **一律要求确认**，哪怕 `permissions` 是空数组 —— 安装确认页要把
     *     「它什么都没要」也摆给用户看，这本身就是一条信息；
     *   · 大小上限 256 KB 在**下载前**（索引声明的 size）与**下载后**（实际
     *     字节数）各判一次，两道缺一不可。
     */
    async function installScriptInner(id, { confirmScopes = false, force = false } = {}, idx) {
        const key = String(id ?? '');
        if (!SCRIPT_ID_RE.test(key))
            return { ok: false, reason: 'bad_id', message: '脚本 id 不合法' };
        if (!scriptsOn()) {
            return { ok: false, reason: 'scripts_disabled', message: '脚本功能已停用（config.scripts.enabled = false），先打开再来装' };
        }
        const entry = pickScripts(idx).find((e) => String(e?.id ?? '') === key);
        if (!entry)
            return { ok: false, reason: 'not_found', message: `索引里没有脚本 ${key}` };
        if (isRevoked(idx, entry))
            return { ok: false, reason: 'revoked', message: `${key} 已被撤回，拒绝安装` };
        const v = validateScriptEntry(entry);
        if (!v.ok) {
            log.warn?.(`拒绝安装脚本 ${key}：${v.errors.join('；')}`);
            return {
                ok: false, reason: 'bad_entry',
                message: `脚本「${key}」不合规，拒绝安装：${v.errors.join('；')}`,
                errors: v.errors,
            };
        }
        const mine = readScriptSource(key);
        const installedSha = String(mine?.sha256 ?? '').toLowerCase();
        if (!force && installedSha && installedSha === v.sha256) {
            return {
                ok: true, id: key, alreadyLatest: true,
                message: `脚本「${key}」已是最新版（${v.sha256.slice(0, 12)}…），无需重复安装`,
            };
        }
        /**
         * **权限确认**。复用扩展那条 `needs_scope_confirm` 通道：面板已经有
         * 「列出来 → 用户点过 → 带 confirmScopes 重发」的完整流程，脚本再走
         * 一条新通道只会多一份要维护的确认逻辑（也容易漏掉「点一下就装」）。
         *
         * `kind: 'script'` 只用来让面板换文案（「我知道了，安装」）。
         */
        if (confirmScopes !== true) {
            const lines = describePerms(v.permissions);
            return {
                ok: false, reason: 'needs_scope_confirm',
                kind: 'script',
                scopes: v.permissions,
                permLines: lines,
                tier: 'L2', tierLabel: '脚本 · 进程内执行',
                risks: lines.map((p) => ({ text: p.risk })),
                message: [
                    permNotice(key, v.permissions),
                    '',
                    '脚本跑在宿主进程里：上面的声明是**可审计约定 + 安装确认**，不是安全边界（真隔离见后续计划）。',
                ].join('\n'),
            };
        }
        setPhase('download', '正在下载脚本', key);
        const staging = join(tmpRoot, `script-${key}`);
        rmrfSync(staging);
        let bytes;
        try {
            bytes = await downloadScriptPkg(entry, {
                onProgress: (got, total) => setPhase('download', `已下载 ${formatBytes(got)}${total ? ` / ${formatBytes(total)}` : ''}`, key),
            });
        }
        catch (e) {
            log.error?.(`安装脚本 ${key} 失败：${e?.message ?? e}`);
            return { ok: false, reason: 'install_failed', message: `安装失败：${e?.message ?? e}` };
        }
        const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? '');
        setPhase('verify', '正在校验脚本', key);
        /** 第二道大小闸：索引声明的 size 可以被伪造，实际字节数不会 */
        if (buf.length > SCRIPT_MAX_BYTES) {
            log.warn?.(`拒绝安装脚本 ${key}：实际 ${Math.round(buf.length / 1024)}KB`);
            return {
                ok: false, reason: 'too_large',
                message: `脚本超过 ${SCRIPT_MAX_BYTES / 1024}KB（实际 ${Math.round(buf.length / 1024)}KB），拒绝安装`,
            };
        }
        if (v.size && buf.length !== v.size) {
            /** 只记 warn 不拒：sha256 才是权威判据，size 是提示性的 */
            log.warn?.(`脚本 ${key} 声明 ${v.size} 字节，实际 ${buf.length} 字节（以 sha256 为准）`);
        }
        /**
         * 哈希按**文件原始字节**算，不做 CRLF 归一 —— 与扩展的目录哈希（algo2）
         * 不同：那边是「目录内容指纹」，这边就是「这个文件是不是那一份」。
         */
        const got = sha256Of(buf);
        if (got !== v.sha256Legacy && got !== v.sha256Current) {
            log.error?.(`脚本 ${key} 哈希不符：索引 ${v.sha256.slice(0, 12)}… 实际 ${got.slice(0, 12)}…`);
            return {
                ok: false, reason: 'hash_mismatch',
                message: `sha256 与索引不一致（索引 ${v.sha256.slice(0, 12)}…，实际 ${got.slice(0, 12)}…），拒绝安装`,
            };
        }
        setPhase('install', '正在落位', key);
        const destDir = scriptDirOf(key);
        try {
            fs.mkdirSync(destDir, { recursive: true });
            /**
             * 单文件原子替换：先写 `.part` 再 rename。
             * 目录级 rename 在 Windows 上要求目标不存在，文件级可以覆盖 ——
             * 所以这里刻意**不**做「整目录换掉」，只换入口这一个文件。
             */
            const tmp = join(destDir, `${SCRIPT_ENTRY}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.part`);
            fs.writeFileSync(tmp, buf);
            fs.renameSync(tmp, join(destDir, SCRIPT_ENTRY));
            const source = {
                id: key,
                version: entry.version === undefined ? '' : String(entry.version),
                sha256: got,
                size: buf.length,
                permissions: v.permissions,
                /** 安装那一刻的默认形态（053b · S1）；重装按当时的 scripts.runtime 重写 */
                runtime: scriptCfg()?.runtime === 'inprocess' ? 'inprocess' : 'worker',
                /** 来源留档：审计时要能回答「这个脚本是从哪来的」 */
                url: String(entry.url ?? ''),
                installedAt: now(),
            };
            fs.writeFileSync(join(destDir, SCRIPT_SOURCE_FILE), `${JSON.stringify(source, null, 2)}\n`, 'utf8');
        }
        catch (e) {
            log.error?.(`脚本 ${key} 落位失败：${e?.message ?? e}`);
            return { ok: false, reason: 'install_failed', message: `落位失败：${e?.message ?? e}` };
        }
        log.info?.(`已安装脚本 ${key}（权限：${v.permissions.join('、') || '无'}）`);
        return {
            ok: true, id: key, kind: 'script',
            permissions: v.permissions,
            message: `已安装脚本「${key}」（权限：${v.permissions.length ? v.permissions.join('、') : '无'}），下一条消息生效`,
        };
    }
    /** 卸载脚本：只删 `<dataDir>/scripts/<id>/`，`scripts-data/<id>/` 保留。 */
    function removeScript(id) {
        const key = String(id ?? '');
        if (!SCRIPT_ID_RE.test(key))
            return { ok: false, reason: 'bad_id', message: '脚本 id 不合法' };
        if (!scriptInstalled(key))
            return { ok: false, reason: 'not_found', message: `没有已安装的脚本 ${key}` };
        rmrfSync(scriptDirOf(key));
        /**
         * U68：卸载回收该脚本的 inprocess 模块缓存与资源作用域（计时器/请求/订阅等）。
         * 只清运行态，不碰 `scripts-data/<id>/`（保留用户数据是既有承诺）。
         */
        try {
            forgetInProcess(key, 'uninstall');
        }
        catch { /* 清缓存失败不影响卸载 */ }
        /** G1-08：脚本虽不支持固定版本，残留的孤儿记录同样清掉 */
        const pinClear = clearPinRecord(key);
        if (!pinClear.ok)
            log.warn?.(`[ext-market] 卸载脚本 ${key} 后清理固定版本记录失败：${pinClear.message}`);
        return {
            ok: true, id: key, kind: 'script',
            message: `已卸载脚本「${key}」（它的数据目录 scripts-data/${key}/ 保留，要清就自己删）`,
        };
    }
    /**
     * 受管块按「当前已装 id」整块重算，不是增量追加 —— 卸载后不留悬空条目。
     *
     * `exclude` 只给更新流程用：落位前临时摘掉目标扩展的 `mcp-<id>` 条目，
     * 让 DSH 自己 dispose 连接、放开目录。不传时与旧行为完全一致。
     */
    function syncBlock({ exclude = '' } = {}) {
        if (!extPatch)
            return null;
        /**
         * 只给**市场装的**扩展写受管块。用户手写目录没有 secrets、也没经过
         * 索引校验，写进去只会让 DSH 拉起一个必然 401 的进程；§8.3 对手写的
         * 定位是「只读、面板不能卸」，不是代管。需要代管由用户自己加块。
         */
        const ids = registry.list()
            .filter((x) => !x.foreign)
            /**
             * **只给 stdio 形态写受管块。**
             *
             * `streamable-http` 没有可接管的子进程（方案 §5.4 第 6 条：不由宿主注入、
             * 只给配置片段）。写进受管块会生成 `command: node … ext-launcher.mjs`，
             * 而 launcher 读到 `transport: 'streamable-http'` 直接 `exit 1` ——
             * 面板显示「已装」，DSH 那边永远拉不起来，且 `failOnStartupError:false`
             * 让这个失败只落在日志里。
             */
            .filter((x) => (x.manifest?.transport ?? 'stdio') === 'stdio')
            .map((x) => x.id)
            .filter((x) => EXT_ID_RE.test(x) && x !== exclude);
        return extPatch.render(ids, { apply: true });
    }
    function remove(id, { force = false } = {}) {
        const key = String(id ?? '');
        if (!EXT_ID_RE.test(key))
            return { ok: false, reason: 'bad_id', message: '扩展 id 不合法' };
        /**
         * 正在装同一个 id 时不许卸：卸载会删目录，而安装流程可能刚把暂存目录
         * rename 上来，两边撞在一起的结果是「装了一半的扩展 + 一条写坏的受管块」。
         */
        if (running.has(key)) {
            return { ok: false, reason: 'busy', message: `「${key}」正在安装，等这一轮跑完再卸载` };
        }
        /**
         * 脚本走自己的卸载（任务 032）：它不在 `registry` 里，`registry.remove()`
         * 只会回 not_found。判据是「registry 不认识这个 id、但 scripts/ 里有它的
         * `.source.json`」—— 两边同 id 时以扩展为准，不猜。
         */
        const knownExt = typeof registry.list === 'function' && registry.list().some((x) => x.id === key);
        if (!knownExt && SCRIPT_ID_RE.test(key) && scriptInstalled(key))
            return removeScript(key);
        /**
         * 手写目录：**先备份再删**。不备份就直接删，等于让「点错一下」变成
         * 不可恢复的丢代码。
         */
        let backup = '';
        if (registry.isForeign(key)) {
            if (!force) {
                return {
                    ok: false, reason: 'foreign',
                    message: `${key} 是用户手写的扩展；确认要删就带 force（会先备份到 data/backups/）`,
                };
            }
            try {
                backup = backupForeign(key);
            }
            catch (e) {
                return { ok: false, reason: 'backup_failed', message: `备份失败，没有删除：${e?.message ?? e}` };
            }
        }
        running.add(key);
        try {
            const r = registry.remove(key, { force });
            if (!r.ok)
                return r;
            /**
             * U68：卸载回收 inprocess 模块缓存与资源作用域（漏项修复：原来只清受管块/订阅，
             * 进程内模块与计时器会留到重启）。不删 `scripts-data/<id>/`。
             */
            try {
                forgetInProcess(key, 'uninstall');
            }
            catch { /* 清缓存失败不影响卸载 */ }
            /** G1-08：卸载成功后清掉该 id 的 pin 孤儿记录（不动其它扩展；写盘失败只告警不推翻卸载） */
            const pinClear = clearPinRecord(key);
            const warnings = [];
            if (!pinClear.ok)
                warnings.push(pinClear.message || '固定版本记录清理失败');
            if (extGroups) {
                try {
                    extGroups.remove(key, { capStore });
                }
                catch (e) {
                    warnings.push(`权限组清理失败：${e?.message ?? e}`);
                }
            }
            try {
                syncBlock();
            }
            catch (e) {
                warnings.push(`受管块未同步：${e?.message ?? e}`);
            }
            /**
             * `registry.remove()` 在 Windows 上可能回 `partial`：文件已删、目录被扩展
             * 进程占着。那个提示必须原样透到面板，不能在这里被一句「已卸载」盖掉——
             * 用户得知道目录还在、以及令牌其实已经吊销了。
             */
            const backupNote = backup ? `（原目录备份在 ${backup}）` : '';
            /** 非 foreign 卸载时源码已由 registry.remove 归档到 `<extensions>/.trash/<id>-<ts>/` */
            const archivedName = r.archived ? String(r.archived).split(/[\\/]/).filter(Boolean).pop() : '';
            const archiveNote = archivedName ? `（源码已归档到 .trash/${archivedName}）` : '';
            const base = r.partial ? `${r.message}${backupNote}${archiveNote}`
                : ((backup || archiveNote) ? `已卸载${archiveNote}${backupNote}` : '已卸载');
            const message = warnings.length ? `${base}；另有 ${warnings.length} 项没清干净` : base;
            return {
                ok: true, id: key, warnings, backup, partial: Boolean(r.partial),
                archived: r.archived || '', message,
            };
        }
        finally {
            running.delete(key);
        }
    }
    /** 按目录哈希判更新（扩展没有 version 契约）。 */
    async function detectUpdates() {
        setPhase('index', '正在检查更新');
        let idx;
        try {
            idx = await index({ refresh: true });
        }
        catch (e) {
            const message = `索引拉取失败：${e?.message ?? e}`;
            setPhase('failed', message);
            return { ok: false, reason: 'index_failed', rows: [], pinned: [], message };
        }
        const local = localById();
        const pinsMap = readPins();
        const rows = [];
        /** B1：被 pin 钉住（或与 pin 漂移）且有更新的行，不进 `rows`，单独列出供面板提示 */
        const pinned = [];
        /** 本次发现被撤回的已装 id（revoked 压过 pin，updateAll 不能把它们当「跳过」） */
        const revoked = [];
        /** 151：当前宿主装不上的更新（未知 scope / minHost 不满足），不进 rows，另给明细供提示 */
        const incompatible = [];
        for (const e of pickExtensions(idx)) {
            const mine = local.get(e.id);
            if (!mine)
                continue;
            /**
             * U53 B3：源码直装（`kind:'git'`）不参与市场更新——它不从索引装，
             * 也不消费索引哈希；更新走再次源码直装 / 面板重装。
             */
            if (mine.source?.kind === 'git')
                continue;
            /**
             * 撤回优先于 pin：被索引标成 revoked 的实例照旧联动 `revoke()`（写 forceDeny）
             * 并跳过；**绝不因为固定了版本就留下被撤回的扩展在运行**。
             */
            if (isRevoked(idx, e)) {
                revoked.push(e.id);
                try {
                    revoke(e.id, { reason: '索引标记 revoked' });
                }
                catch { /* 旁路 */ }
                continue;
            }
            const cur = mine.source?.sha256 ?? '';
            const declared = entryHash(e);
            if (!(declared && cur && !installedMatchesDeclared(cur, e)))
                continue;
            const pin = pinsMap[e.id] || null;
            const state = decideUpdate({
                pin,
                installedVersion: installedVersionOf(mine),
                latestVersion: String(e.version ?? ''),
                indexRevoked: false,
                hostOk: true,
            });
            if (state === 'pinned-hold' || state === 'pinned-drift') {
                pinned.push({
                    id: e.id,
                    pinnedVersion: String(pin?.version ?? ''),
                    latestVersion: String(e.version ?? ''),
                    latestSha: declared,
                    ...(state === 'pinned-drift' ? { drift: true } : {}),
                });
                continue;
            }
            /**
             * 151 运行时预检：放在 pin 之后、进 rows 之前——pin/revoked 的既有优先级不变；
             * 装不上的更新不交给 updateAll 尝试（否则会下载完才在清单校验处失败）。
             */
            const reason = incompatibleReasonOf(e, {
                installedVersion: installedVersionOf(mine),
                hostVersion: hostVersionNow(),
            });
            if (reason) {
                incompatible.push({ id: e.id, name: e.name ?? e.id, reason });
                continue;
            }
            rows.push({ id: e.id, name: e.name ?? e.id, sha256: declared, installed: cur });
        }
        setPhase('done', updatesFoundMessage(rows.length));
        return { ok: true, rows, pinned, revoked, incompatible };
    }
    /**
     * 全部更新：把「已装且有更新」的扩展**顺序**更新一遍。
     *
     * 为什么要批量：一次移植季往往同时改好几个扩展，而装完要重启 DSH 才生效，
     * 逐个点等于重启好几次。这里只解决「点一次」，判据仍然走 `detectUpdates()`
     * 的目录哈希——不引版本号语义。
     *
     * **不许并发**：`installInner` 有进程内锁（`running`），`registry.install()`
     * 的原子 rename 在扩展还占着目录时会 EBUSY。并发只会让彼此排队或互相抢锁，
     * 徒增重试。所以这里就是一条 for 循环。
     *
     * 单条失败不中断：用户要的是「能更新的先更新掉」，最后逐条回报。
     *
     * @param {string[]} [ids] 只更新这几条（面板勾选时用）；不传 = 全部有更新的
     */
    async function updateAll(ids = [], { confirmScopes = false, confirmTier, enableGate = null } = {}) {
        const want = new Set((Array.isArray(ids) ? ids : []).map((x) => String(x ?? '').trim()).filter(Boolean));
        /** 025：批量流程一开始就重置进度，别让面板轮询到上一次安装的残留终态 */
        setPhase('batch', '正在检查更新');
        const scan = await detectUpdates();
        if (scan.ok !== true) {
            return { ok: false, reason: scan.reason, message: scan.message, results: [] };
        }
        /**
         * 151：只有严格 `=== true` 才算已确认；字符串 'yes' / 数字 1 等脏值一律按未确认。
         * 默认（不传 opts）与旧行为逐字节一致：L2 行回 needs_scope_confirm、其余照常更新。
         */
        const confirmedScopes = confirmScopes === true;
        const installOpts = {
            confirmScopes: confirmedScopes,
            ...(confirmTier !== undefined ? { confirmTier } : {}),
            /** 批20 · 225：与前置逐条闸双层——逐条 install 也带同一道闸（异步闸在此兜底） */
            ...(typeof enableGate === 'function' ? { enableGate } : {}),
        };
        /** 索引缓存（detectUpdates 刚 refresh 过）只用来判 L3：L3 不并入批量授权，绝不调 install */
        let idxForTiers = null;
        try {
            idxForTiers = await index();
        }
        catch {
            idxForTiers = null;
        }
        const entryById = new Map(pickExtensions(idxForTiers).map((e) => [String(e.id), e]));
        const pinsMap = readPins();
        const local = localById();
        /**
         * B1：被固定的扩展一律跳过，但要在 `results` 里说明（`skipped:'pin'`）——
         * 面板只把 `results` 原样显示给用户，静默消失会让人以为「点了没反应」。
         * 显式传了 `ids` 的 pin 行也要给一条 `pinned-hold` / `pinned-drift` 说明。
         */
        const skipped = [];
        const seenSkip = new Set();
        const addSkipped = (id, pin, drift) => {
            if (seenSkip.has(id))
                return;
            seenSkip.add(id);
            const pv = String(pin?.version ?? '');
            const mine = local.get(id);
            skipped.push({
                id,
                name: mine?.manifest?.name || id,
                ok: true,
                skipped: 'pin',
                reason: drift ? 'pinned-drift' : 'pinned-hold',
                message: drift
                    ? `已固定版本 ${pv}，与当前已装版本不一致，不自动更新`
                    : `已固定版本 ${pv}，跳过更新`,
            });
        };
        for (const p of scan.pinned || []) {
            if (!want.size || want.has(p.id))
                addSkipped(p.id, pinsMap[p.id] || { version: p.pinnedVersion }, p.drift === true);
        }
        if (want.size) {
            const revokedSet = new Set(scan.revoked || []);
            for (const id of want) {
                if (skipped.some((x) => x.id === id))
                    continue;
                if (scan.rows.some((r) => r.id === id))
                    continue;
                /** 被撤回的扩展不进「跳过固定版本」名单：revoked 压过 pin，它根本不该被更新 */
                if (revokedSet.has(id))
                    continue;
                const pin = pinsMap[id];
                if (!pin)
                    continue;
                const mine = local.get(id);
                const inst = mine ? installedVersionOf(mine) : '';
                const drift = Boolean(inst && inst !== pin.version);
                addSkipped(id, pin, drift);
            }
        }
        const targets = want.size
            ? scan.rows.filter((r) => want.has(r.id))
            : scan.rows;
        if (!targets.length && !skipped.length) {
            const message = want.size ? '选中的扩展没有可更新版本' : '没有需要更新的扩展';
            setPhase('done', message);
            return { ok: true, results: [], message };
        }
        /** 确认详情字段：原样带出 installInner 已返回的字段（只在结果里存在时带上） */
        const DETAIL_KEYS = ['scopes', 'tier', 'tierLabel', 'tierColor', 'confirm', 'risks', 'overrides', 'form'];
        const updated = [];
        const batchTotal = targets.length;
        let batchIndex = 0;
        for (const row of targets) {
            batchIndex += 1;
            setPhase('batch', batchRowLabel(row, batchIndex, batchTotal), row.id);
            /**
             * A4：L3（confirm:'type-name'）不并入批量授权——哪怕调用方带了 confirmTier，
             * 一次批量确认也不该等于同时授权多个核心接管扩展。保留确认详情并标
             * `skipped:'tier-confirm'`，前端按逐条 `type-name` 入口处理。
             */
            const entry = entryById.get(String(row.id));
            const derived = entry ? deriveTier(entry, { verified: entry.verified }) : null;
            if (derived && (derived.level >= 3 || derived.confirm === 'type-name')) {
                const details = {
                    scopes: sensitiveScopesOf(entry),
                    tier: derived.id, tierLabel: derived.label, tierColor: derived.color,
                    confirm: derived.confirm, risks: riskLines(derived),
                    overrides: derived.overrides, form: derived.form,
                };
                updated.push({
                    id: row.id,
                    name: row.name || row.id,
                    ok: false,
                    reason: confirmedScopes ? 'needs_tier_confirm' : 'needs_scope_confirm',
                    skipped: 'tier-confirm',
                    ...details,
                    message: confirmedScopes
                        ? `扩展「${row.id}」是 ${derived.id}（${derived.label}）等级，需要明确确认后才能安装。${derived.summary}`
                        : installNotice(derived, { name: entry?.name ?? row.id }),
                });
                continue;
            }
            /**
             * 批19 P2-1：严格模式闸（宿主注入 `enableGate`）。与单件安装 / 源码安装同一条闸：
             * 已装扩展缺必填时不许借「全部更新」重新启用；不下载、不落盘、不动启用状态。
             * 未传 `enableGate`（旧调用方）或闸返回 ok 时行为与原先逐字一致。
             * 批21 · 227：前置闸改为 `await enableGate` 兼容异步闸；闸抛错 / reject 不中断整批，
             * 按保守拒绝记一条 `gate_failed`（`skipped:'strict-required'`）并继续后续行。
             */
            if (typeof enableGate === 'function') {
                let gate;
                try {
                    gate = await enableGate(row.id);
                }
                catch (e) {
                    updated.push({
                        id: row.id,
                        name: row.name || row.id,
                        ok: false,
                        reason: 'gate_failed',
                        skipped: 'strict-required',
                        message: '严格模式闸检查失败，已跳过：' + (e?.message ?? e),
                    });
                    continue;
                }
                if (gate && gate.ok === false) {
                    updated.push({
                        id: row.id,
                        name: row.name || row.id,
                        ok: false,
                        reason: String(gate.reason || 'strict_required'),
                        skipped: 'strict-required',
                        missing: Array.isArray(gate.missing) ? [...gate.missing] : [],
                        message: String(gate.message || gate.reason || '严格模式下不能启用'),
                    });
                    continue;
                }
            }
            let one;
            try {
                one = await install(row.id, installOpts);
            }
            catch (e) {
                one = { ok: false, reason: 'install_failed', message: `安装失败：${e?.message ?? e}` };
            }
            const details = {};
            for (const k of DETAIL_KEYS) {
                if (one && one[k] !== undefined)
                    details[k] = one[k];
            }
            updated.push({
                id: row.id,
                name: row.name || row.id,
                ok: one?.ok === true,
                /**
                 * `needs_scope_confirm` 要单独说清：批量流程没法替用户点确认弹窗，
                 * 这条会被跳过，用户得单独去装（面板按 `reason` 提示）。
                 */
                reason: one?.ok === true ? '' : String(one?.reason || ''),
                message: one?.ok === true ? String(one?.message || '已更新') : String(one?.message || '更新失败'),
                ...details,
                /**
                 * 008（002 §2.3 ⑦-2）：单条 install 的收尾 `warnings`（权限组 / 受管块等
                 * 没接上）原样透传，可选字段；只增不改 `ok / reason / message / skipped`
                 * 等旧字段，成功计数与整体 `ok` 仍按 `ok` 判断（有警告照样算成功）。
                 */
                ...(Array.isArray(one?.warnings) && one.warnings.length ? { warnings: one.warnings } : {}),
                /** 清单实际是 L3 但索引没标出来时，同样标成逐条确认，不放进批量授权 */
                ...(one?.skipped !== undefined ? { skipped: one.skipped } : {}),
                ...(!one?.ok && one?.confirm === 'type-name' && one?.skipped === undefined ? { skipped: 'tier-confirm' } : {}),
            });
        }
        const results = [...skipped, ...updated];
        const failed = updated.filter((r) => !r.ok);
        const skipNote = skipped.length ? `；跳过 ${skipped.length} 个已固定版本` : '';
        const message = failed.length
            ? `更新 ${updated.length - failed.length} 个，${failed.length} 个没成功${skipNote}`
            : (updated.length
                ? `已更新 ${updated.length} 个扩展${skipNote}`
                : `跳过 ${skipped.length} 个已固定版本（不自动更新）`);
        setPhase(batchEndPhase(failed.length), message);
        return {
            ok: failed.length === 0,
            results,
            ...(skipped.length ? { skipped: skipped.length } : {}),
            message,
        };
    }
    /**
     * 撤回联动：把 `mcp__<id>__*` 写进 `forceDeny`（阶段 1 的 C′ 支持通配且持久化）。
     *
     * 能力页未启用时**不写** `capabilities.json`（§4.2 两条路径：不存在就不创建）。
     * 这时旧规则本来就不给非 owner 扩展工具，已经在跑的也被 `GUEST_KEEP_TOOLS`
     * 白名单挡着；用户启用能力页时`ext-groups` 的合并会再走一遍。
     */
    function revoke(id, { reason = '索引标记 revoked' } = {}) {
        const key = String(id ?? '');
        if (!EXT_ID_RE.test(key))
            return { ok: false, reason: 'bad_id', message: '扩展 id 不合法' };
        if (!capStore?.enabled?.()) {
            return {
                ok: false, reason: 'capabilities_disabled',
                message: '能力页未启用：旧规则下扩展工具本来就不给非 owner，启用后会自动拦',
            };
        }
        /**
         * 037：停用（撤回）同步回收进程内模块与它注册的扩展事件钩子，
         * 避免面板显示已停用、group/decide 仍被它否决；重新启用/重装会重新预热注册。
         */
        try {
            forgetInProcess(key, 'revoke');
        }
        catch { /* 清缓存失败不影响撤回 */ }
        const cur = capStore.get();
        const before = Array.isArray(cur?.forceDeny) ? cur.forceDeny : [];
        const rule = `mcp__${key}__*`;
        /** 已经拦着就什么都不做：`list()` 每次开面板都会调到这里，别每次都重写 capabilities.json。 */
        if (before.includes(rule))
            return { ok: true, id: key, forceDeny: before, unchanged: true, message: `${rule} 已在跨档硬否决里` };
        const forceDeny = [...before, rule];
        capStore.patch({ forceDeny });
        log.warn?.(`扩展 ${key} 已被撤回（${reason}），已加入 forceDeny`);
        return { ok: true, id: key, forceDeny, message: `已把 mcp__${key}__* 加入跨档硬否决` };
    }
    /** 索引缓存的旁路清理，测试与面板「强制刷新」用。 */
    function clearCache() { cache = null; }
    /**
     * B1 固定版本（pin / follow）。
     *
     * 入参两种写法都认（op 契约 + 内部调用）：
     *   · `{ id, mode: 'pin', version? }`：固定；`version` 缺省 = 当前已装版本；
     *   · `{ id, mode: 'follow' }` 或 `{ id, version: null }`：解除固定，回到跟随最新。
     *
     * 判据（子方案 §3 Q2）：
     *   · 只允许固定**当前已装且 `.source.json` 有 sha256** 的版本（手写目录 / 无 sha → 拒）；
     *   · 版本号非法或与已装版本不一致 → `version_mismatch`（不支持凭空把 pin 指到没装的版本）；
     *   · pin 写 `<dataDir>/ext-pins.json`（由注入的 `savePins` 落盘），不改 `.source.json`；
     *   · 解除固定不卸载扩展；后续 `detectUpdates()` 按最新版重新提示。
     *
     * 失败 reason：`bad_id` / `bad_mode` / `not_installed` / `version_mismatch` /
     * `pin_unavailable`（宿主未注入落盘器）/ `pin_write_failed`（写盘异常）。
     */
    function setPin({ id, version = undefined, mode = undefined } = {}) {
        const key = String(id ?? '').trim();
        if (!EXT_ID_RE.test(key))
            return { ok: false, reason: 'bad_id', message: '扩展 id 不合法' };
        const wantMode = mode === undefined || mode === null
            ? (version === null ? 'follow' : 'pin')
            : String(mode);
        if (wantMode !== 'pin' && wantMode !== 'follow') {
            return { ok: false, reason: 'bad_mode', message: "mode 只能是 'pin' 或 'follow'" };
        }
        const current = readPins();
        /** `version: null` 与 `mode:'follow'` 等价：解除固定 */
        if (wantMode === 'follow' || version === null) {
            if (!current[key])
                return { ok: true, id: key, pin: null, message: `「${key}」当前未固定，保持跟随最新` };
            if (typeof savePins !== 'function') {
                return { ok: false, reason: 'pin_unavailable', message: '宿主未提供固定版本存储，本次不能修改固定状态' };
            }
            const next = { ...current };
            delete next[key];
            try {
                savePins(next);
            }
            catch (e) {
                return { ok: false, reason: 'pin_write_failed', message: `固定版本写盘失败：${e?.message ?? e}` };
            }
            return { ok: true, id: key, pin: null, message: `「${key}」已改为跟随最新` };
        }
        const mine = typeof registry.list === 'function'
            ? registry.list().find((x) => x.id === key)
            : null;
        if (!mine)
            return { ok: false, reason: 'not_installed', message: `没有已安装的扩展「${key}」，不能固定版本` };
        if (mine.foreign) {
            return { ok: false, reason: 'not_installed', message: `「${key}」是用户手写的扩展，没有安装来源哈希，不能固定版本` };
        }
        const sha256 = String(mine.source?.sha256 ?? '').trim().toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(sha256)) {
            return { ok: false, reason: 'not_installed', message: `「${key}」缺少已装版本的 sha256（来源记录缺失），不能固定版本` };
        }
        const installedVersion = installedVersionOf(mine);
        const wanted = version === undefined || version === null ? installedVersion : validPinVersion(version);
        if (!wanted || !installedVersion || wanted !== installedVersion) {
            return {
                ok: false, reason: 'version_mismatch',
                message: !wanted
                    ? `版本号非法：${String(version)}`
                    : `只能固定当前已装版本：已装 ${installedVersion || '(未知)'}，请求 ${wanted}`,
            };
        }
        if (typeof savePins !== 'function') {
            return { ok: false, reason: 'pin_unavailable', message: '宿主未提供固定版本存储，本次不能修改固定状态' };
        }
        const pinnedAt = now();
        const entry = { version: installedVersion, sha256, pinnedAt };
        if (current[key]?.note)
            entry.note = current[key].note;
        const next = { ...current, [key]: entry };
        try {
            savePins(next);
        }
        catch (e) {
            return { ok: false, reason: 'pin_write_failed', message: `固定版本写盘失败：${e?.message ?? e}` };
        }
        return {
            ok: true, id: key,
            pin: { version: entry.version, sha256: entry.sha256, pinnedAt },
            message: `已固定「${key}」版本 ${entry.version}`,
        };
    }
    /**
     * 有安装 / 卸载正在跑？
     *
     * 换源、改 SSRF 白名单这类**全局**操作要拿它避让：安装流程会分好几次读
     * `sourceNow()`（拉索引一次、拼 tarball 地址一次、报进度又一次），中途换源
     * 就会出现「索引来自 A 源、包从 B 源下」的混搭。哈希校验能兜住坏包，但报错
     * 信息会指向莫名其妙的地方，不如直接说「等这一轮跑完」。
     */
    function busy() { return running.size > 0; }
    return {
        dir, tmpRoot,
        /** 见上：换源 / 改全局设置前先问一句 */
        busy,
        /**
         * 最近一次索引签名状态：`{ verified, reason, at }`。
         * `verified:true` 仅签名验证通过；`missing` = 索引没有 `.sig` 降级放行；
         * `disabled` = 配置关闭；`unknown` = 还没取过索引。
         */
        signatureState: () => ({ ...lastSig }),
        /**
         * **getter，不是快照**。面板上换源之后不该要求重启进程，而这个字段早期
         * 是创建时算一次就固定下来的——换完源再读它，拿到的还是旧地址。
         * 现在每次读都按当前配置重算，和 `sourceInfo()` 同源。
         */
        get indexUrl() { return indexUrlNow(); },
        index, list, install, progress,
        /** U53 B3：源码直装（公开 GitHub 仓库 tarball；只在 devMode 下由宿主放行） */
        installFromSource,
        sourceInfo,
        remove, detectUpdates, revoke, syncBlock, clearCache, updateAll,
        /**
         * B1 固定版本：`pins` 是 getter（现读盘 + 规范化，无 pin = `{}`）；
         * `setPin` 只改 `<dataDir>/ext-pins.json`，不碰安装目录与 `.source.json`。
         */
        get pins() { return readPins(); },
        setPin,
        /**
         * 脚本（任务 032）。`scriptDirOf` 给宿主加载时定位 `<dataDir>/scripts/<id>/`，
         * `scriptsEnabled` 给宿主判「要不要预热 / 加载已装脚本」—— 两处必须同源，
         * 各读一次配置迟早出现「市场说关了、加载还在跑」。
         */
        scriptsEnabled: scriptsOn,
        scriptDirOf,
        listScripts,
        /**
         * 包缓存（047）。`pkgRootOf(id, sha256)` 给测试与「查缓存占了多少盘」用，
         * `sweepPkg(protect)` 是 `installInner()` 的 finally 那一次清理的同一份实现
         * （049 起从 `install()` 开头挪过来，并带 `protect` 保住本次那一份）——
         * 单独暴露只为让它能被直接调用验证（面板暂不接）。
         */
        pkgRootOf,
        sweepPkg,
    };
}
