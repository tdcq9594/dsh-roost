/**
 * U12 批 2：快照式完整备份 + 历史回滚（H-P0-1 后半 / U12 / U16 后端）。
 *
 * 快照 = 当前 `dataDir()` 的一份完整目录复制（不是 zip），落在
 * `<dataDir()>/backups/snapshots/<id>/`，目录内带 `snapshot.json` 清单。
 *   · 拷贝走异步 `fs/promises`，每 N 个文件 `await setImmediate` 让出事件循环；
 *   · `.sqlite` 用 `backup.ts:sqliteSnapshot`（`VACUUM INTO`）生成一致副本，
 *     不直接复制运行中的库；
 *   · `SKIP` / `shouldSkip` 口径与 zip 备份一致（`backups/` 整段排除，
 *     天然不把旧快照拷进新快照；symlink 跳过并记 `skipped`）；
 *   · 先写 `.partial-<id>/`，写完 `snapshot.json` 再 rename 落位，失败清干净。
 *
 * 历史回滚 = 预约 + 重启生效（与 zip 恢复同口径）：
 *   1. `scheduleRollback()` 只写 `.rollback-pending.json`；
 *   2. 启动阶段 `applyPendingRollback()`：
 *      校验快照 → 复制到 `.rollback-stage/` → 写 `.rollback-journal.json`
 *      → 把当前数据顶层项 rename 进 `before-rollback` 快照（归档失败不替换）
 *      → 逐文件受检换入（`backup-boundary.ts` 的 `checkPath` / `moveChecked`）
 *      → 清 pending/journal/stage，并清理授权回退面；
 *   3. 中途失败按 journal 反序还原并写 `.restore-failed.json`（`kind:'rollback'`）；
 *      进程被杀/断电由 `recoverInterruptedRollback()` 在下次启动时自愈。
 *
 * 所有路径都在 `dataDir()` 边界内；快照目录不越到 `sharedDir()` / 别的 bot。
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, } from 'node:fs';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { DEFAULTS } from './config.js';
import { checkPath, clearRollbackJournal, clearRollbackPending, dataBoundary, fileId, moveChecked, readRollbackJournal, readRollbackPending, safeRel, unsafePath, writeRollbackJournal, writeRollbackPending, } from './backup-boundary.js';
import { sanitizeRestoredAuth, shouldSkip, sqliteSnapshot } from './backup.js';
export const SNAPSHOT_SCHEMA = 1;
export const SNAPSHOT_KINDS = ['manual', 'before-rollback', 'before-restore', 'before-reset'];
export const SNAPSHOT_KIND_LABELS = {
    manual: '手动完整备份',
    'before-rollback': '回滚前自动备份',
    'before-restore': '恢复前自动备份',
    'before-reset': '重置前自动备份',
};
const SNAPSHOT_ID_RE = /^(manual|before-rollback|before-restore|before-reset)-\d{8}-\d{6}-[0-9a-f]{8}$/;
const ROLLBACK_STAGE = '.rollback-stage';
const FAILED_FILE = '.restore-failed.json';
const RESTORE_PENDING_FILE = '.restore-pending.json';
const YIELD_EVERY = 8;
/** 进程内快照单飞状态（`/backup/status.snapshotJob` 也读它；缺省 null）。 */
let activeJob = null;
/** 当前是否有快照任务在跑；没有返回 null。 */
export function getSnapshotJob() {
    if (!activeJob)
        return null;
    return {
        running: true,
        done: activeJob.done,
        total: activeJob.total,
        kind: activeJob.kind,
        startedAt: activeJob.startedAt,
    };
}
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const snapshotsRoot = (root) => join(root, 'backups', 'snapshots');
const fmtStamp = (d) => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const failedFileOf = (root) => join(root, FAILED_FILE);
function toNowMs(now) {
    if (now instanceof Date)
        return now.getTime();
    if (now !== undefined && Number.isFinite(Number(now)))
        return Number(now);
    return Date.now();
}
function toDate(now) {
    if (now instanceof Date)
        return now;
    if (now !== undefined && Number.isFinite(Number(now)))
        return new Date(Number(now));
    return new Date();
}
function lstatOrNull(p) {
    try {
        return lstatSync(p, { bigint: true, throwIfNoEntry: false }) || null;
    }
    catch {
        return null;
    }
}
function writeFailedMarker(root, info) {
    try {
        writeFileAtomic(failedFileOf(root), `${JSON.stringify(info, null, 2)}\n`);
    }
    catch { /* 失败标记写不下不该再抛 */ }
}
function readFailedMarker(root) {
    try {
        return JSON.parse(readFileSync(failedFileOf(root), 'utf8'));
    }
    catch {
        return null;
    }
}
function parseManifestFile(dir, expectId) {
    const file = join(dir, 'snapshot.json');
    let raw;
    try {
        raw = readFileSync(file, 'utf8');
    }
    catch {
        throw new Error('快照缺少 snapshot.json');
    }
    let m;
    try {
        m = JSON.parse(raw);
    }
    catch {
        throw new Error('快照 snapshot.json 损坏');
    }
    if (!m || typeof m !== 'object' || Array.isArray(m))
        throw new Error('快照 snapshot.json 形状不对');
    if (m.schema !== SNAPSHOT_SCHEMA)
        throw new Error(`快照 schema 不认识：${m.schema}`);
    const id = String(m.id ?? '');
    if (!SNAPSHOT_ID_RE.test(id))
        throw new Error(`快照清单里的 id 不合法：${id || '（空）'}`);
    if (expectId && id !== expectId)
        throw new Error(`快照清单 id 与目录不一致：${id} ≠ ${expectId}`);
    if (!SNAPSHOT_KINDS.includes(m.kind))
        throw new Error(`快照类型不合法：${m.kind}`);
    if (m.complete !== true)
        throw new Error('快照未标记完整（complete!==true）');
    if (!Array.isArray(m.entries))
        throw new Error('快照清单缺少逐文件 entries');
    return m;
}
/**
 * 解析并校验快照目录：id 合法、目录存在且非 symlink、realpath 在 snapshots 下、
 * `snapshot.json` 可解析且与 id 一致、目录内必须有 `config.json`。
 * @returns {string} 快照目录绝对路径
 */
export function resolveSnapshotDir(root, id) {
    if (!root)
        throw new Error('没给数据目录');
    const sid = String(id ?? '');
    if (!SNAPSHOT_ID_RE.test(sid))
        throw new Error(`快照 id 不合法：${sid || '（空）'}`);
    let rootReal;
    try {
        rootReal = realpathSync.native(root);
    }
    catch (e) {
        throw new Error(`数据目录不可访问：${e?.message ?? e}`);
    }
    const base = join(rootReal, 'backups', 'snapshots');
    let baseReal;
    try {
        baseReal = realpathSync.native(base);
    }
    catch {
        throw new Error(`快照不存在：${sid}`);
    }
    const dir = join(baseReal, sid);
    let st;
    try {
        st = lstatSync(dir);
    }
    catch {
        throw new Error(`快照不存在：${sid}`);
    }
    if (st.isSymbolicLink() || !st.isDirectory())
        throw new Error(`快照目录不是普通目录：${sid}`);
    const real = realpathSync.native(dir);
    const relToBase = relative(baseReal, real);
    if (!relToBase || relToBase === '..' || relToBase.startsWith(`..${sep}`)
        || relToBase.startsWith('../') || relToBase.includes(sep) || relToBase !== sid) {
        throw new Error(`快照目录越出快照根：${sid}`);
    }
    parseManifestFile(real, sid);
    const cfg = join(real, 'config.json');
    const cfgSt = lstatOrNull(cfg);
    if (!cfgSt)
        throw new Error(`快照缺少 config.json：${sid}`);
    if (cfgSt.isSymbolicLink() || !cfgSt.isFile() || cfgSt.nlink !== 1n) {
        throw new Error(`快照里的 config.json 不是普通单链接文件：${sid}`);
    }
    return real;
}
/** 读取单份快照清单；不存在/非法返回 null。 */
export function readSnapshot(root, id) {
    try {
        const dir = resolveSnapshotDir(root, id);
        return parseManifestFile(dir, String(id));
    }
    catch {
        return null;
    }
}
/** 列出全部完整快照（按 createdAt 倒序；忽略 `.partial-*` / 非法目录 / 损坏清单）。 */
export function listSnapshots(root) {
    if (!root)
        return [];
    let base;
    try {
        base = snapshotsRoot(realpathSync.native(root));
    }
    catch {
        return [];
    }
    if (!existsSync(base))
        return [];
    const out = [];
    let names;
    try {
        names = readdirSync(base);
    }
    catch {
        return [];
    }
    for (const name of names) {
        if (!SNAPSHOT_ID_RE.test(name))
            continue;
        const dir = join(base, name);
        const st = lstatOrNull(dir);
        if (!st || st.isSymbolicLink() || !st.isDirectory())
            continue;
        let m;
        try {
            m = parseManifestFile(dir, name);
        }
        catch {
            continue;
        }
        /** 缺 config.json / 非普通文件的快照不可恢复，列表也不展示 */
        const cfgSt = lstatOrNull(join(dir, 'config.json'));
        if (!cfgSt || cfgSt.isSymbolicLink() || !cfgSt.isFile() || cfgSt.nlink !== 1n)
            continue;
        const item = {
            id: m.id,
            kind: m.kind,
            label: typeof m.label === 'string' ? m.label : SNAPSHOT_KIND_LABELS[m.kind] || m.kind,
            createdAt: Number(m.createdAt) || 0,
            files: Number(m.files) || 0,
            bytes: Number(m.bytes) || 0,
            version: typeof m.version === 'string' ? m.version : '',
            botId: typeof m.botId === 'string' ? m.botId : '',
            complete: m.complete === true,
        };
        if (typeof m.note === 'string' && m.note)
            item.note = m.note;
        out.push(item);
    }
    out.sort((a, b) => (b.createdAt - a.createdAt) || b.id.localeCompare(a.id));
    return out;
}
async function walkAsync(root, rel, out, skipped) {
    let items;
    try {
        items = await readdir(join(root, ...(rel ? rel.split('/') : [])), { withFileTypes: true });
    }
    catch (e) {
        skipped.push(`${rel || '.'}：读取失败（${e?.message ?? e}）`);
        return;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
        const next = rel ? `${rel}/${item.name}` : item.name;
        if (shouldSkip(next))
            continue;
        if (item.isSymbolicLink()) {
            skipped.push(`${next}：符号链接`);
            continue;
        }
        if (item.isDirectory()) {
            await walkAsync(root, next, out, skipped);
        }
        else if (item.isFile()) {
            out.push(next);
        }
        else {
            skipped.push(`${next}：非普通文件`);
        }
    }
}
/** 生成一份新快照；单飞（已有任务在跑时抛 `SNAPSHOT_BUSY`）。 */
export async function createSnapshot(opts = {}) {
    const { root, kind = 'manual', label, now, version = '', botId = '', keep, maxBytes, prune = true, log = () => { }, } = opts || {};
    if (!root)
        throw new Error('没给数据目录');
    if (!SNAPSHOT_KINDS.includes(kind))
        throw new Error(`快照类型不合法：${kind}`);
    if (activeJob) {
        const e = new Error('上一个备份还在进行');
        e.code = 'SNAPSHOT_BUSY';
        throw e;
    }
    const date = toDate(now);
    const createdAt = date.getTime();
    if (!existsSync(join(root, 'config.json'))) {
        throw new Error('这个目录里没有 config.json，不像 dsh-roost 的数据目录（或还没启动过）：'
            + '先启动一次插件让它把配置落盘，再来创建快照。');
    }
    const readImpl = typeof opts.readImpl === 'function' ? opts.readImpl : (p) => readFile(p);
    const writeImpl = typeof opts.writeImpl === 'function' ? opts.writeImpl : (p, b) => writeFile(p, b);
    const mkdirImpl = typeof opts.mkdirImpl === 'function' ? opts.mkdirImpl : (p) => mkdir(p, { recursive: true });
    const renameImpl = typeof opts.renameImpl === 'function' ? opts.renameImpl : (a, b) => rename(a, b);
    const sqliteImpl = typeof opts.sqliteImpl === 'function' ? opts.sqliteImpl : sqliteSnapshot;
    const b = dataBoundary(root);
    const rootPath = b.root;
    checkPath(b, 'backups', { dir: true, create: true });
    checkPath(b, 'backups/snapshots', { dir: true, create: true });
    const baseAbs = join(rootPath, 'backups', 'snapshots');
    const stamp = fmtStamp(date);
    let id = '';
    for (let i = 0; i < 32; i++) {
        const rnd = typeof opts.rand === 'function' ? String(opts.rand() ?? '').slice(0, 8) : randomBytes(4).toString('hex');
        const cand = `${kind}-${stamp}-${rnd}`;
        if (!SNAPSHOT_ID_RE.test(cand))
            continue;
        if (!existsSync(join(baseAbs, cand))) {
            id = cand;
            break;
        }
    }
    if (!id)
        throw new Error('生成快照 id 失败（同秒冲突过多）');
    const stageAbs = join(baseAbs, `.partial-${id}`);
    const finalAbs = join(baseAbs, id);
    activeJob = { running: true, done: 0, total: 0, kind, startedAt: Date.now() };
    try {
        mkdirSync(stageAbs);
        const skipped = [];
        const rels = [];
        await walkAsync(rootPath, '', rels, skipped);
        activeJob.total = rels.length;
        const entries = [];
        let bytes = 0;
        let count = 0;
        let sinceYield = 0;
        for (const rel of rels) {
            if (!safeRel(rel)) {
                skipped.push(`${rel}：路径不安全`);
                continue;
            }
            const src = join(rootPath, ...rel.split('/'));
            let st;
            try {
                st = lstatSync(src);
            }
            catch (e) {
                skipped.push(`${rel}：读取失败（${e?.message ?? e}）`);
                continue;
            }
            if (st.isSymbolicLink()) {
                skipped.push(`${rel}：符号链接`);
                continue;
            }
            if (!st.isFile()) {
                skipped.push(`${rel}：非普通文件`);
                continue;
            }
            let buf;
            if (rel.endsWith('.sqlite'))
                buf = sqliteImpl(src);
            else
                buf = await readImpl(src);
            if (!Buffer.isBuffer(buf))
                buf = Buffer.from(buf);
            const digest = sha256(buf);
            const dst = join(stageAbs, ...rel.split('/'));
            await mkdirImpl(dirname(dst));
            await writeImpl(dst, buf);
            entries.push({ rel, size: buf.length, sha256: digest });
            bytes += buf.length;
            count += 1;
            activeJob.done = count;
            sinceYield += 1;
            if (sinceYield >= YIELD_EVERY) {
                sinceYield = 0;
                await new Promise((r) => setImmediate(r));
            }
        }
        entries.sort((a, b2) => a.rel.localeCompare(b2.rel));
        const manifest = {
            schema: SNAPSHOT_SCHEMA,
            id,
            kind,
            label: typeof label === 'string' && label ? label : SNAPSHOT_KIND_LABELS[kind],
            createdAt,
            files: count,
            bytes,
            version: String(version ?? ''),
            botId: String(botId ?? ''),
            complete: true,
            skipped,
            entries,
        };
        await writeImpl(join(stageAbs, 'snapshot.json'), `${JSON.stringify(manifest, null, 2)}\n`);
        await renameImpl(stageAbs, finalAbs);
        if (prune !== false) {
            try {
                pruneSnapshots(rootPath, { keep, maxBytes });
            }
            catch (e) {
                log(`快照清理失败：${e?.message ?? e}`);
            }
        }
        return manifest;
    }
    catch (e) {
        try {
            rmSync(stageAbs, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
        catch { }
        throw e;
    }
    finally {
        activeJob = null;
    }
}
/**
 * 保留策略：默认保留最近 `keep` 份（缺省 10），`maxBytes > 0` 时再按总字节裁剪。
 * 永不自动删除最新一份、当前 pending 回滚引用的快照（`opts.keepIds` 也可追加保护）；
 * 超量时优先删最旧的 `manual/before-restore/before-reset`，最后才动 `before-rollback`。
 */
export function pruneSnapshots(root, opts = {}) {
    if (!root)
        return { removed: [], kept: [] };
    const keepRaw = opts.keep !== undefined ? Number(opts.keep) : Number(DEFAULTS.backup?.snapshots?.keep ?? 10);
    const keep = Number.isFinite(keepRaw) && keepRaw >= 1 ? Math.floor(keepRaw) : 10;
    const maxRaw = opts.maxBytes !== undefined ? Number(opts.maxBytes) : Number(DEFAULTS.backup?.snapshots?.maxBytes ?? 0);
    const maxBytes = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : 0;
    const list = listSnapshots(root);
    if (!list.length)
        return { removed: [], kept: [] };
    const protectedIds = new Set();
    for (const id of Array.isArray(opts.keepIds) ? opts.keepIds : [])
        protectedIds.add(String(id));
    const pending = readRollbackPending(root);
    if (pending && typeof pending.snapshotId === 'string')
        protectedIds.add(pending.snapshotId);
    protectedIds.add(list[0].id);
    const prio = (s) => (s.kind === 'manual' || s.kind === 'before-restore' || s.kind === 'before-reset') ? 0 : 1;
    const removable = list
        .filter((s) => !protectedIds.has(s.id))
        .sort((a, b) => (prio(a) - prio(b)) || (a.createdAt - b.createdAt) || a.id.localeCompare(b.id));
    const alive = new Set(list.map((s) => s.id));
    let remainingCount = list.length;
    let remainingBytes = list.reduce((n, s) => n + (Number(s.bytes) || 0), 0);
    const removed = [];
    const baseAbs = snapshotsRoot(realpathSync.native(root));
    const drop = (s) => {
        const dir = join(baseAbs, s.id);
        try {
            rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
        catch {
            return;
        }
        alive.delete(s.id);
        remainingCount -= 1;
        remainingBytes -= Number(s.bytes) || 0;
        removed.push(s.id);
    };
    for (const s of removable) {
        if (remainingCount <= keep)
            break;
        if (!alive.has(s.id))
            continue;
        drop(s);
    }
    if (maxBytes > 0) {
        for (const s of removable) {
            if (remainingBytes <= maxBytes)
                break;
            if (!alive.has(s.id))
                continue;
            drop(s);
        }
    }
    return { removed, kept: [...alive] };
}
/** 读取待生效的回滚预约（无/坏文件返回 null）。 */
export function pendingRollback(root) {
    if (!root)
        return null;
    return readRollbackPending(root);
}
/**
 * 预约一次历史回滚（只写 `.rollback-pending.json`，重启后生效）。
 * 已有 `.restore-pending.json` / 未决回滚 journal 时拒绝；已有 pending 且同一
 * `snapshotId` 幂等返回，不同 id 拒绝（须先取消）。
 */
export function scheduleRollback(root, snapshotId, opts = {}) {
    if (!root)
        throw new Error('没给数据目录');
    const id = String(snapshotId ?? '').trim();
    resolveSnapshotDir(root, id);
    if (existsSync(join(root, RESTORE_PENDING_FILE))) {
        const e = new Error('有待生效的备份恢复，先取消恢复再预约回滚');
        e.code = 'ROLLBACK_CONFLICT';
        throw e;
    }
    if (readRollbackJournal(root)) {
        const e = new Error('上一次回滚尚未完成自愈，不能预约新的回滚');
        e.code = 'ROLLBACK_CONFLICT';
        throw e;
    }
    const cur = readRollbackPending(root);
    if (cur) {
        if (String(cur.snapshotId) === id)
            return cur;
        const e = new Error('已有待生效的回滚，请先取消再重新预约');
        e.code = 'ROLLBACK_CONFLICT';
        throw e;
    }
    const pending = {
        v: 1,
        snapshotId: id,
        at: opts.now !== undefined && Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now(),
        archiveId: randomUUID(),
    };
    writeRollbackPending(root, pending);
    return pending;
}
/** 取消待生效的回滚（只删标记，不动数据）。返回此前是否有 pending。 */
export function cancelRollback(root) {
    if (!root)
        return false;
    const had = existsSync(join(root, '.rollback-pending.json'));
    clearRollbackPending(root);
    return had;
}
/**
 * 顶层/嵌套项的受检 rename（目录或文件都允许；逐项校验 symlink / nlink / 边界 /
 * 目标不存在 / rename 后 inode 一致）。用于回滚归档与还原的整树搬动。
 */
function checkedRename(b, srcRel, dstRel, o = {}) {
    if (!safeRel(srcRel) || !safeRel(dstRel))
        throw unsafePath(srcRel, '非法相对路径');
    const allowDir = o.allowDir === true;
    const srcAbs = join(b.root, ...srcRel.split('/'));
    let st;
    try {
        st = lstatSync(srcAbs, { bigint: true });
    }
    catch (e) {
        throw unsafePath(srcRel, `源不存在：${e?.message ?? e}`);
    }
    if (st.isSymbolicLink())
        throw unsafePath(srcRel, '源是符号链接');
    const isDir = st.isDirectory();
    if (!isDir && !st.isFile())
        throw unsafePath(srcRel, '源不是普通文件或目录');
    if (isDir && !allowDir)
        throw unsafePath(srcRel, '源是目录');
    if (!isDir && st.nlink !== 1n)
        throw unsafePath(srcRel, '文件存在硬链接（nlink!==1）');
    const realSrc = realpathSync.native(srcAbs);
    const wantSrc = resolve(srcAbs);
    if (realSrc !== wantSrc)
        throw unsafePath(srcRel, 'realpath 与路径不一致（疑似经符号链接逃逸）');
    const relToRoot = relative(b.root, wantSrc);
    if (!relToRoot || isAbsolute(relToRoot) || relToRoot === '..'
        || relToRoot.startsWith(`..${sep}`) || relToRoot.startsWith('../')) {
        throw unsafePath(srcRel, '路径越出数据目录');
    }
    /** 目标父目录必须已存在且通过边界校验（拒 symlink / 越界） */
    const dstParts = dstRel.split('/');
    if (dstParts.length > 1) {
        const parentRel = dstParts.slice(0, -1).join('/');
        const p = checkPath(b, parentRel, { dir: true });
        if (p.kind !== 'present')
            throw unsafePath(dstRel, '目标父目录不可用');
    }
    const dstAbs = join(b.root, ...dstParts);
    if (lstatOrNull(dstAbs))
        throw unsafePath(dstRel, '目标位置已存在（拒绝覆盖）');
    renameSync(srcAbs, dstAbs);
    const placed = lstatOrNull(dstAbs);
    if (!placed)
        throw unsafePath(dstRel, '移动后目标缺失');
    if (placed.isSymbolicLink())
        throw unsafePath(dstRel, '移动后目标成了符号链接');
    if (isDir ? !placed.isDirectory() : (!placed.isFile() || placed.nlink !== 1n)) {
        throw unsafePath(dstRel, '移动后目标类型异常');
    }
    if (!isDir && (placed.dev !== st.dev || placed.ino !== st.ino)) {
        throw unsafePath(dstRel, 'rename 后目标 inode 与源不一致');
    }
    return { rel: dstRel, isDir, key: fileId(placed) };
}
/** 同步统计目录下全部普通文件（给 before-rollback 归档清单用）。 */
function collectEntriesSync(dir) {
    const entries = [];
    const skipped = [];
    let bytes = 0;
    const walk = (rel) => {
        const abs = join(dir, ...(rel ? rel.split('/') : []));
        let items;
        try {
            items = readdirSync(abs, { withFileTypes: true });
        }
        catch (e) {
            skipped.push(`${rel || '.'}：读取失败（${e?.message ?? e}）`);
            return;
        }
        items.sort((a, b) => a.name.localeCompare(b.name));
        for (const item of items) {
            const next = rel ? `${rel}/${item.name}` : item.name;
            if (item.isSymbolicLink()) {
                skipped.push(`${next}：符号链接`);
                continue;
            }
            if (item.isDirectory()) {
                walk(next);
                continue;
            }
            if (!item.isFile()) {
                skipped.push(`${next}：非普通文件`);
                continue;
            }
            const full = join(dir, ...next.split('/'));
            const st = lstatSync(full);
            if (!st.isFile()) {
                skipped.push(`${next}：非普通文件`);
                continue;
            }
            const buf = readFileSync(full);
            entries.push({ rel: next, size: buf.length, sha256: sha256(buf) });
            bytes += buf.length;
        }
    };
    walk('');
    entries.sort((a, b) => a.rel.localeCompare(b.rel));
    return { entries, bytes, skipped };
}
/**
 * 启动阶段（`loadConfig()` 之前）应用待生效的历史回滚。
 *
 * 三阶段：校验源快照 → 复制到 `.rollback-stage/` → 写 journal `applying`
 * → 归档当前数据为 `before-rollback` 快照（失败不进入替换）→ 逐文件受检换入
 * → 成功清 pending/journal/stage 并 `sanitizeRestoredAuth`。
 *
 * 中途失败：把已换入的新内容退回 stage、把已归档的旧内容搬回 root，写
 * `.restore-failed.json`（`kind:'rollback'`）；无残留则清 pending/journal/stage
 * 可重试，有残留则保留现场并在标记里记 `residual`（下次启动只自愈不重跑）。
 */
/** Node 的 rename 错误带源和目标路径。先精确匹配两个字段，目录名本身也可能含单引号。 */
function maskQuotedPaths(error, text) {
    for (const path of [error?.path, error?.dest]) {
        if (typeof path === 'string' && path)
            text = text.replaceAll("'" + path + "'", "'<路径>'");
    }
    // 只有 message 的错误也可能带引号路径，不能按第一个空格截断。
    return text
        .replace(/'(?:[A-Za-z]:[\\/]|\\\\|~?\/)[^'\r\n]*'/g, "'<路径>'")
        .replace(/"(?:[A-Za-z]:[\\/]|\\\\|~?\/)[^"\r\n]*"/g, '"<路径>"');
}
/**
 * 授权清理失败提示脱敏：去掉路径（盘符/UNC/POSIX）、URL 凭据与敏感查询参数、
 * Bearer/Authorization、常见令牌前缀、JSON/键值敏感字段，压空白并截断。
 * 错误消息可能带数据目录（含用户名）、远端凭据或超长堆栈，不能原样进返回值/日志。
 * 导出仅供单测核对规则表；生产路径仍只由 applyPendingRollback 调用。
 */
export function safeAuthWarnText(e) {
    let s = maskQuotedPaths(e, String(e?.message ?? e ?? '未知错误'));
    /** URL userinfo：保留 scheme 与 host，去掉 user:pass（也覆盖裸 user@host） */
    s = s.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@]+@/g, '$1<凭据>@');
    /** URL 查询里的敏感参数值 → ***（保留参数名，大小写不敏感） */
    s = s.replace(/([?&](?:access_token|token|key|secret|password|signature|sig|code)=)[^&#\s'"，。；）)"}]+/gi, '$1***');
    /** Authorization: Bearer / 裸 Bearer → Bearer *** */
    s = s.replace(/\bBearer\s+[^\s'"，。；）),;"]+/gi, 'Bearer ***');
    /** 常见令牌前缀 → *** */
    s = s.replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|github_pat_[A-Za-z0-9_]{16,}|ghp_[A-Za-z0-9]{16,}|xox[bap]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{12,})/g, '***');
    /**
     * 批23（237 · B-04）：JSON/键值敏感键名扩展（裸 tok/auth/passwd/pwd/credential/key 也遮）。
     * 前缀 `(?:^|[^A-Za-z0-9_-])` 保证词边界：keyboard / monkey=1 / score=100 不误伤；
     * 先遮引号内可含空格的值（`"token":"abc def ghi"` → `"token":"***"`），再遮无引号值。
     */
    const kvKeys = 'access[_-]?token|token|secret|password|passwd|pwd|api[_-]?key|credentials?|auth|tok|key';
    const kvPrefix = `((?:^|[^A-Za-z0-9_-])["']?(?:${kvKeys})["']?\\s*[:=]\\s*)`;
    s = s.replace(new RegExp(`${kvPrefix}"(?!Bearer\\b)([^"]*)"`, 'gi'), '$1"***"');
    s = s.replace(new RegExp(`${kvPrefix}'(?!Bearer\\b)([^']*)'`, 'gi'), "$1'***'");
    /** JSON/键值片段里的敏感键：值 → ***（保留键名与引号；Bearer 已处理，不重复遮） */
    s = s.replace(new RegExp(`${kvPrefix}(?!Bearer\\b)[^"'\\s,;}&]+`, 'gi'), '$1***');
    /** Authorization 头值（非 Bearer）整体 → *** */
    s = s.replace(/((?:^|[^A-Za-z0-9_-])["']?authorization["']?\s*[:=]\s*["']?)(?!Bearer\b)(?:[A-Za-z]+\s+)?[^"'\s,;}&]+/gi, '$1***');
    /** UNC 路径 \\server\share\... → <路径> */
    s = s.replace(/\\\\[^\\\s'"，。；）)]+\\[^\s'"，。；）)]*/g, '<路径>');
    /**
     * Windows 盘符路径 → <路径>（负向后行避免把 https:// 的 s:/ 当盘符）；
     * 批23（237 · B-04）：放宽为 `[A-Za-z]:[\\/]+`，覆盖 C://Users//alice//x.json 双斜杠盘符。
     */
    s = s.replace(/(?<![A-Za-z0-9])[A-Za-z]:[\\/]+[^\s'"，。；）)]*/g, '<路径>');
    /**
     * POSIX 绝对路径 → <路径>（批21 补：引号/等号/括号/逗号后的 `/tmp/...` 同样脱敏；
     * `https://` 的 `/` 前是 `:` 不在前缀集合内，不会误吞 URL）。
     * 批23（237 · B-04）：补 `~/` 家目录路径（`~` 后必须紧跟 `/`，a~b 与 URL 不受影响）。
     */
    s = s.replace(/(^|[\s(（'"“”‘’`=,，\[\]])(?:\/|~\/)[^\s'"，。；）)）”’\]]*/g, '$1<路径>');
    s = s.replace(/\s+/g, ' ').trim();
    return s.length > 160 ? `${s.slice(0, 157)}...` : s;
}
export function applyPendingRollback(opts = {}) {
    const root = typeof opts === 'string' ? opts : opts.root;
    if (!root)
        throw new Error('没给数据目录');
    const pending = readRollbackPending(root);
    if (!pending)
        return { applied: false };
    const now = toNowMs(opts.now);
    const baseInfo = {
        at: now,
        atText: new Date(now).toISOString(),
        kind: 'rollback',
        snapshotId: String(pending.snapshotId ?? ''),
        applied: [],
        restored: 0,
        residual: [],
        kept: null,
        stage: null,
    };
    const failNoTouch = (rootPath, msg) => {
        rmSync(join(rootPath, ROLLBACK_STAGE), { recursive: true, force: true });
        clearRollbackPending(rootPath);
        writeFailedMarker(rootPath, { ...baseInfo, error: msg });
        return { applied: false, error: msg };
    };
    if (existsSync(join(root, RESTORE_PENDING_FILE))) {
        const msg = '同时存在待应用的备份恢复与历史回滚，已拒绝执行回滚（请先取消其中一项）';
        writeFailedMarker(root, { ...baseInfo, error: msg });
        return { applied: false, error: msg, conflict: true };
    }
    const prev = readFailedMarker(root);
    if (prev && prev.kind === 'rollback' && Array.isArray(prev.residual) && prev.residual.length
        && prev.snapshotId === baseInfo.snapshotId && opts.force !== true) {
        return { applied: false, blocked: true, error: String(prev.error ?? '上次回滚有残留，已阻止自动重跑') };
    }
    let b;
    try {
        b = dataBoundary(root);
    }
    catch (e) {
        return failNoTouch(root, `数据目录不可用：${e?.message ?? e}`);
    }
    const rootPath = b.root;
    /** 1. 校验源快照（id/目录/清单/config.json + 逐文件尺寸与 sha256） */
    let srcDir;
    let manifest;
    try {
        srcDir = resolveSnapshotDir(rootPath, pending.snapshotId);
        manifest = parseManifestFile(srcDir, String(pending.snapshotId));
        const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
        if (!entries.some((e) => e && e.rel === 'config.json'))
            throw new Error('快照清单缺少 config.json');
        for (const ent of entries) {
            if (!ent || typeof ent.rel !== 'string' || !safeRel(ent.rel))
                throw new Error(`快照清单含非法路径：${ent?.rel}`);
            const p = join(srcDir, ...ent.rel.split('/'));
            const st = lstatOrNull(p);
            if (!st)
                throw new Error(`快照缺少文件：${ent.rel}`);
            if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n)
                throw new Error(`快照文件不是普通单链接文件：${ent.rel}`);
            const buf = readFileSync(p);
            if (Number(ent.size) !== buf.length)
                throw new Error(`快照文件尺寸与清单不一致：${ent.rel}`);
            if (typeof ent.sha256 === 'string' && ent.sha256 && sha256(buf) !== ent.sha256) {
                throw new Error(`快照文件哈希与清单不一致：${ent.rel}`);
            }
        }
        if (Number(manifest.files) !== entries.length)
            throw new Error('快照清单文件数与 entries 不一致');
    }
    catch (e) {
        return failNoTouch(rootPath, `快照校验失败：${e?.message ?? e}`);
    }
    const entries = manifest.entries;
    /** 2. staging：先复制到 `.rollback-stage/`，root 尚未动 */
    const stageAbs = join(rootPath, ROLLBACK_STAGE);
    try {
        rmSync(stageAbs, { recursive: true, force: true });
        checkPath(b, ROLLBACK_STAGE, { dir: true, create: true });
        for (const ent of entries) {
            const rel = ent.rel;
            const parentParts = rel.split('/').slice(0, -1);
            if (parentParts.length) {
                checkPath(b, `${ROLLBACK_STAGE}/${parentParts.join('/')}`, { dir: true, create: true });
            }
            const src = join(srcDir, ...rel.split('/'));
            const dst = join(stageAbs, ...rel.split('/'));
            copyFileSync(src, dst);
        }
    }
    catch (e) {
        return failNoTouch(rootPath, `回滚暂存失败：${e?.message ?? e}`);
    }
    /** 3. journal：每步先落盘再动盘 */
    const archiveId = (() => {
        const stamp = fmtStamp(new Date(now));
        for (let i = 0; i < 32; i++) {
            const cand = `before-rollback-${stamp}-${randomBytes(4).toString('hex')}`;
            if (!existsSync(join(rootPath, 'backups', 'snapshots', cand)))
                return cand;
        }
        return `before-rollback-${stamp}-${randomBytes(4).toString('hex')}`;
    })();
    const archiveRel = `backups/snapshots/${archiveId}`;
    const partialRel = `backups/snapshots/.partial-${archiveId}`;
    const journal = {
        v: 1,
        phase: 'applying',
        at: now,
        snapshotId: String(pending.snapshotId),
        archiveId: String(pending.archiveId || randomUUID()),
        archive: archiveRel,
        archivePartial: partialRel,
        archiveFinalized: false,
        stage: ROLLBACK_STAGE,
        archived: [],
        placed: [],
    };
    try {
        writeRollbackJournal(rootPath, journal);
    }
    catch (e) {
        return failNoTouch(rootPath, `回滚 journal 写入失败：${e?.message ?? e}`);
    }
    const cleanupArchive = () => {
        try {
            rmSync(join(rootPath, ...partialRel.split('/')), { recursive: true, force: true });
        }
        catch { }
        try {
            rmSync(join(rootPath, ...archiveRel.split('/')), { recursive: true, force: true });
        }
        catch { }
    };
    const undoArchived = (residual) => {
        const archRel = journal.archiveFinalized ? archiveRel : partialRel;
        for (let i = journal.archived.length - 1; i >= 0; i--) {
            const name = journal.archived[i]?.rel;
            if (!name || !safeRel(name))
                continue;
            try {
                const srcRel = `${archRel}/${name}`;
                if (!lstatOrNull(join(rootPath, ...srcRel.split('/'))))
                    continue;
                if (lstatOrNull(join(rootPath, ...name.split('/'))))
                    throw new Error('还原目标位置已存在内容');
                checkedRename(b, srcRel, name, { allowDir: true });
            }
            catch (e) {
                residual.push(`${name}：${e?.message ?? e}`);
            }
        }
    };
    const undoPlaced = (residual) => {
        for (let i = journal.placed.length - 1; i >= 0; i--) {
            const rel = journal.placed[i]?.rel;
            if (!rel || !safeRel(rel))
                continue;
            try {
                const rootChk = checkPath(b, rel);
                if (rootChk.kind !== 'present')
                    continue;
                const stageRel = `${ROLLBACK_STAGE}/${rel}`;
                const stageChk = checkPath(b, stageRel);
                if (stageChk.kind === 'absent') {
                    moveChecked({ srcBoundary: b, dstBoundary: b, srcRel: rel, dstRel: stageRel });
                }
                else {
                    rmSync(join(rootPath, ...rel.split('/')), { force: true });
                }
            }
            catch (e) {
                residual.push(`${rel}：${e?.message ?? e}`);
            }
        }
    };
    /** 4. 归档当前数据：顶层项 rename 进 before-rollback 快照的 `.partial-` */
    try {
        checkPath(b, 'backups/snapshots', { dir: true, create: true });
        checkPath(b, partialRel, { dir: true, create: true });
        const items = readdirSync(rootPath, { withFileTypes: true })
            .sort((x, y) => x.name.localeCompare(y.name));
        const skippedTop = [];
        for (const item of items) {
            const name = item.name;
            if (shouldSkip(name))
                continue;
            if (item.isSymbolicLink()) {
                skippedTop.push(`${name}：符号链接`);
                continue;
            }
            checkedRename(b, name, `${partialRel}/${name}`, { allowDir: true });
            journal.archived.push({ rel: name, done: true });
            writeRollbackJournal(rootPath, journal);
        }
        const partialAbs = join(rootPath, ...partialRel.split('/'));
        const built = collectEntriesSync(partialAbs);
        const archiveManifest = {
            schema: SNAPSHOT_SCHEMA,
            id: archiveId,
            kind: 'before-rollback',
            label: SNAPSHOT_KIND_LABELS['before-rollback'],
            createdAt: now,
            files: built.entries.length,
            bytes: built.bytes,
            version: String(opts.version ?? ''),
            botId: String(opts.botId ?? ''),
            complete: true,
            skipped: [...skippedTop, ...built.skipped],
            entries: built.entries,
        };
        writeFileSync(join(partialAbs, 'snapshot.json'), `${JSON.stringify(archiveManifest, null, 2)}\n`, 'utf8');
        renameSync(partialAbs, join(rootPath, ...archiveRel.split('/')));
        journal.archiveFinalized = true;
        writeRollbackJournal(rootPath, journal);
    }
    catch (e) {
        const residual = [];
        undoArchived(residual);
        const msg = `回滚归档当前数据失败：${e?.message ?? e}`;
        if (!residual.length) {
            cleanupArchive();
            rmSync(stageAbs, { recursive: true, force: true });
            clearRollbackJournal(rootPath);
            clearRollbackPending(rootPath);
            writeFailedMarker(rootPath, { ...baseInfo, error: msg, residual });
            return { applied: false, error: msg };
        }
        writeFailedMarker(rootPath, {
            ...baseInfo, error: msg, residual,
            kept: archiveRel, stage: ROLLBACK_STAGE,
        });
        return { applied: false, error: msg, residual };
    }
    /** 5. 逐文件受检换入（复用 backup-boundary.moveChecked） */
    const placedRels = [];
    const moveImpl = typeof opts.moveImpl === 'function' ? opts.moveImpl : undefined;
    try {
        for (const ent of entries) {
            const rel = ent.rel;
            const srcRel = `${ROLLBACK_STAGE}/${rel}`;
            const srcChk = checkPath(b, srcRel);
            if (srcChk.kind !== 'present')
                throw unsafePath(srcRel, '回滚暂存文件缺失');
            moveChecked({
                srcBoundary: b, dstBoundary: b, srcRel, dstRel: rel,
                ...(moveImpl ? { moveImpl } : {}),
            });
            placedRels.push(rel);
            journal.placed.push({ rel, done: true });
            writeRollbackJournal(rootPath, journal);
        }
    }
    catch (e) {
        const residual = [];
        undoPlaced(residual);
        undoArchived(residual);
        const msg = `回滚替换失败：${e?.message ?? e}`;
        if (!residual.length) {
            cleanupArchive();
            rmSync(stageAbs, { recursive: true, force: true });
            clearRollbackJournal(rootPath);
            clearRollbackPending(rootPath);
            writeFailedMarker(rootPath, {
                ...baseInfo, error: msg, applied: placedRels.slice(), restored: placedRels.length,
                residual,
            });
            return { applied: false, error: msg };
        }
        writeFailedMarker(rootPath, {
            ...baseInfo, error: `${msg}（反向还原有残留，已保留现场，不自动重跑）`,
            applied: placedRels.slice(), restored: 0, residual,
            kept: archiveRel, stage: ROLLBACK_STAGE,
        });
        return { applied: false, error: msg, residual };
    }
    /** 6. 成功：committed → 授权清理 → 清 journal/stage/pending/failed */
    journal.phase = 'committed';
    try {
        writeRollbackJournal(rootPath, journal);
    }
    catch { }
    /**
     * 批19 P2-3：授权清理失败不再空吞。旧授权（ownerAliases/permissions/scopes/
     * persona-ownership）可能残留，必须留日志 + 返回值 warnings（脱敏、≤200 字）；
     * 回滚本身仍算成功（文件已换好、journal/stage 清理照做）。
     * `opts.sanitizeAuth` 仅测试注入，默认 `sanitizeRestoredAuth`。
     */
    const warnings = [];
    const sanitizeImpl = typeof opts.sanitizeAuth === 'function' ? opts.sanitizeAuth : sanitizeRestoredAuth;
    try {
        sanitizeImpl(rootPath, { now });
    }
    catch (e) {
        /** 批21/229：告警数组与日志行均限长 200（短消息逐字不变、`[roost] ` 前缀保留） */
        const msg = `回滚后授权清理失败（${safeAuthWarnText(e)}），请检查 ownerAliases/permissions/scopes`;
        warnings.push(msg.slice(0, 200));
        try {
            const logger = opts.log && typeof opts.log.warn === 'function' ? opts.log : console;
            const line = `[roost] ${msg}`;
            logger.warn(line.length <= 200 ? line : `${line.slice(0, 197)}...`);
        }
        catch { /* 日志失败不得影响回滚收尾 */ }
    }
    try {
        clearRollbackJournal(rootPath);
    }
    catch { }
    try {
        rmSync(stageAbs, { recursive: true, force: true });
    }
    catch { }
    try {
        clearRollbackPending(rootPath);
    }
    catch { }
    try {
        rmSync(failedFileOf(rootPath), { force: true });
    }
    catch { }
    return {
        applied: true,
        snapshotId: String(pending.snapshotId),
        archiveId,
        archive: archiveRel,
        files: entries.length,
        archived: journal.archived.length,
        ...(warnings.length ? { warnings } : {}),
    };
}
/**
 * 启动阶段：读 `.rollback-journal.json` 做中断自愈。
 *   · `committed`：只清 journal/stage/pending/半成品归档目录；
 *   · `applying`/`staging`：把已换入的新内容退回 `.rollback-stage/`，把归档里的
 *     旧内容搬回 root，写 `.restore-failed.json`（`kind:'rollback'`）；清 journal
 *     使再次启动不自动重跑（有残留时保留 pending 与现场，但标记会拦住重跑）。
 */
export function recoverInterruptedRollback(rootOrOpts = {}) {
    const opts = typeof rootOrOpts === 'string' ? { root: rootOrOpts } : (rootOrOpts || {});
    const root = opts.root;
    if (!root)
        throw new Error('没给数据目录');
    const journal = readRollbackJournal(root);
    if (!journal)
        return { recovered: false };
    const now = toNowMs(opts.now);
    let b;
    try {
        b = dataBoundary(root);
    }
    catch (e) {
        return { recovered: false, error: String(e?.message ?? e) };
    }
    const rootPath = b.root;
    const stageAbs = join(rootPath, ROLLBACK_STAGE);
    if (journal.phase === 'committed') {
        try {
            rmSync(stageAbs, { recursive: true, force: true });
        }
        catch { }
        if (safeRel(journal.archive)) {
            try {
                rmSync(join(rootPath, ...String(journal.archive).split('/')), { recursive: true, force: true });
            }
            catch { }
        }
        if (safeRel(journal.archivePartial)) {
            try {
                rmSync(join(rootPath, ...String(journal.archivePartial).split('/')), { recursive: true, force: true });
            }
            catch { }
        }
        try {
            clearRollbackJournal(rootPath);
        }
        catch { }
        try {
            clearRollbackPending(rootPath);
        }
        catch { }
        return { recovered: true, phase: 'committed', residual: [], restored: 0, applied: [] };
    }
    const placed = Array.isArray(journal.placed) ? journal.placed.slice() : [];
    const archived = Array.isArray(journal.archived) ? journal.archived.slice() : [];
    const residual = [];
    let restoredNew = 0;
    let restoredOld = 0;
    for (let i = placed.length - 1; i >= 0; i--) {
        const rel = placed[i]?.rel;
        if (!rel || !safeRel(rel))
            continue;
        try {
            const rootChk = checkPath(b, rel);
            if (rootChk.kind !== 'present')
                continue;
            const stageRel = `${ROLLBACK_STAGE}/${rel}`;
            const stageChk = checkPath(b, stageRel);
            if (stageChk.kind === 'absent') {
                moveChecked({ srcBoundary: b, dstBoundary: b, srcRel: rel, dstRel: stageRel });
            }
            else {
                rmSync(join(rootPath, ...rel.split('/')), { force: true });
            }
            restoredNew += 1;
        }
        catch (e) {
            residual.push(`${rel}：${e?.message ?? e}`);
        }
    }
    const finalRel = safeRel(journal.archive) ? String(journal.archive) : '';
    const partialRel = safeRel(journal.archivePartial) ? String(journal.archivePartial) : '';
    const finalAbs = finalRel ? join(rootPath, ...finalRel.split('/')) : '';
    const partialAbs = partialRel ? join(rootPath, ...partialRel.split('/')) : '';
    const archRel = (finalAbs && existsSync(finalAbs)) ? finalRel : partialRel;
    for (let i = archived.length - 1; i >= 0; i--) {
        const name = archived[i]?.rel;
        if (!name || !safeRel(name))
            continue;
        try {
            if (!archRel)
                throw new Error('journal 缺归档目录');
            const srcRel = `${archRel}/${name}`;
            if (!lstatOrNull(join(rootPath, ...srcRel.split('/'))))
                continue;
            if (lstatOrNull(join(rootPath, ...name.split('/'))))
                throw new Error('还原目标位置已存在内容');
            checkedRename(b, srcRel, name, { allowDir: true });
            restoredOld += 1;
        }
        catch (e) {
            residual.push(`${name}：${e?.message ?? e}`);
        }
    }
    if (!residual.length) {
        try {
            rmSync(stageAbs, { recursive: true, force: true });
        }
        catch { }
        if (finalAbs) {
            try {
                rmSync(finalAbs, { recursive: true, force: true });
            }
            catch { }
        }
        if (partialAbs) {
            try {
                rmSync(partialAbs, { recursive: true, force: true });
            }
            catch { }
        }
        try {
            clearRollbackPending(rootPath);
        }
        catch { }
    }
    const marker = {
        at: now,
        atText: new Date(now).toISOString(),
        kind: 'rollback',
        snapshotId: String(journal.snapshotId ?? ''),
        error: residual.length
            ? `上次回滚在应用过程中被中断，反向还原有 ${residual.length} 项残留`
            : '上次回滚在应用过程中被中断，已按 journal 反向还原到回滚前',
        applied: placed.map((x) => x?.rel).filter(Boolean),
        restored: restoredNew + restoredOld,
        residual,
        kept: residual.length ? (archRel || null) : null,
        stage: residual.length ? ROLLBACK_STAGE : null,
    };
    try {
        writeFileAtomic(failedFileOf(rootPath), `${JSON.stringify(marker, null, 2)}\n`);
    }
    catch { }
    try {
        clearRollbackJournal(rootPath);
    }
    catch { }
    return {
        recovered: true,
        phase: String(journal.phase || 'applying'),
        restored: restoredOld,
        applied: placed.map((x) => x?.rel).filter(Boolean),
        residual,
    };
}
