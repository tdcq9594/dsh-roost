/**
 * 116 · U12 批 2：历史回滚 + 路由（真 host 夹具，参考 backup-visible / backup-auth-reset）。
 *
 * 覆盖：路由契约（创建/列表/预约/取消/状态/405/坏 body/权限）、重启自动应用
 * 并归档 before-rollback、原快照不可变、取消预约、重复/冲突预约拒绝、journal
 * 中断自愈、committed 清理、换入失败还原（可重试）、staging/校验失败零改动、
 * 双 pending 冲突、snapshotJob 单飞。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyPendingRollback, cancelRollback, createSnapshot, listSnapshots, pendingRollback,
  readSnapshot, recoverInterruptedRollback, resolveSnapshotDir, scheduleRollback,
} from '../src/snapshot.js';

const noop = () => () => {};
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const read = (p) => readFileSync(p, 'utf8');
const readJson = (p) => JSON.parse(read(p));

function temp(t, prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return d;
}

function makeData(t, files = {}) {
  const data = temp(t, 'roost-rbh-data-');
  const base = { 'config.json': JSON.stringify({ server: { port: 17321 }, dryRun: false }) };
  for (const [rel, content] of Object.entries({ ...base, ...files })) {
    const p = join(data, ...rel.split('/'));
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, content);
  }
  return data;
}

/** 起一个真 host（同一 data 可反复起新实例模拟重启）；不删 data 目录。 */
async function bootAt(t, data) {
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const cleanups = [];
  const logs = [];
  const routes = new Map();
  const log = (level) => (...a) => logs.push({ level, text: a.map(String).join(' ') });
  const ctx = {
    agents: { get: () => null, list: () => [], create: async () => ({ id: 'a', ctx: {} }) },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: () => noop },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
    config: {},
    logger: { info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') },
    effect: (cb) => {
      const off = typeof cb === 'function' ? cb() : null;
      if (typeof off === 'function') cleanups.push(off);
      return noop;
    },
    on: () => noop,
    dataDir: data,
    dir: data,
  };
  const host = await import(`../src/host.js?rbh=${Date.now()}-${Math.random()}`);
  host.apply(ctx);
  const stop = () => {
    for (const c of cleanups) { try { c(); } catch {} }
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
  };
  t.after(stop);
  const call = async (path, method = 'GET', body = null, opts = {}) => {
    const res = {
      statusCode: 0, headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      end(s) { this.raw = s; try { this.body = JSON.parse(s); } catch { this.body = s; } },
    };
    const req = {
      method, url: path,
      headers: { host: '127.0.0.1:8931', ...(opts.headers || {}) },
      async *[Symbol.asyncIterator]() {
        if (body !== null && body !== undefined) {
          yield typeof body === 'string' ? body : JSON.stringify(body);
        }
      },
    };
    const h = routes.get(path);
    assert.ok(h, `路由没注册：${path}`);
    await h(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    return res;
  };
  return { call, logs, routes, stop };
}

/* ---------------- R1 创建/列表/状态 ---------------- */

test('R1 POST /backup/snapshot 创建成功、GET /backup/snapshots 倒序、status 默认 null', async (t) => {
  const data = makeData(t, { 'a.txt': 'A' });
  const b = await bootAt(t, data);
  const st0 = await b.call('/roost/api/backup/status');
  assert.equal(st0.statusCode, 200);
  assert.equal(st0.body.ok, true);
  assert.equal(st0.body.rollbackPending, null, '缺省 rollbackPending 为 null');
  assert.equal(st0.body.snapshotJob, null, '缺省 snapshotJob 为 null');
  assert.deepEqual(st0.body.lastFailure, null);

  const r1 = await b.call('/roost/api/backup/snapshot', 'POST', {});
  assert.equal(r1.statusCode, 200);
  assert.equal(r1.body.ok, true);
  assert.match(r1.body.id, /^manual-\d{8}-\d{6}-[0-9a-f]{8}$/);
  assert.ok(r1.body.files >= 2);
  assert.ok(r1.body.bytes > 0);
  assert.ok(existsSync(join(data, 'backups', 'snapshots', r1.body.id, 'snapshot.json')));

  const r2 = await b.call('/roost/api/backup/snapshot', 'POST', {});
  assert.equal(r2.body.ok, true);
  assert.notEqual(r2.body.id, r1.body.id);

  const list = await b.call('/roost/api/backup/snapshots');
  assert.equal(list.statusCode, 200);
  assert.equal(list.body.ok, true);
  assert.equal(list.body.snapshots.length, 2);
  assert.ok(list.body.snapshots[0].createdAt >= list.body.snapshots[1].createdAt, '倒序');
  for (const s of list.body.snapshots) {
    assert.ok(s.id && s.kind === 'manual' && s.label && s.files > 0 && s.bytes > 0);
  }
});

/* ---------------- R2 权限 / 405 / 坏 body ---------------- */

test('R2 路由方法/坏 body/权限：405、缺 snapshotId 400、未知 id 400、Origin:null 403', async (t) => {
  const data = makeData(t);
  const b = await bootAt(t, data);
  assert.equal((await b.call('/roost/api/backup/snapshot', 'GET')).statusCode, 405);
  assert.equal((await b.call('/roost/api/backup/snapshots', 'POST', {})).statusCode, 405);
  assert.equal((await b.call('/roost/api/backup/rollback', 'GET')).statusCode, 405);

  const badJson = await b.call('/roost/api/backup/rollback', 'POST', '{not-json');
  assert.equal(badJson.statusCode, 400);
  assert.equal(badJson.body.ok, false);

  const missing = await b.call('/roost/api/backup/rollback', 'POST', {});
  assert.equal(missing.statusCode, 400);
  assert.match(missing.body.message, /snapshotId/);

  const unknown = await b.call('/roost/api/backup/rollback', 'POST', {
    snapshotId: 'manual-20261217-030000-deadbeef',
  });
  assert.equal(unknown.statusCode, 400);
  assert.equal(unknown.body.ok, false);

  const forbidden = await b.call('/roost/api/backup/snapshots', 'GET', null, { headers: { origin: 'null' } });
  assert.equal(forbidden.statusCode, 403, 'opaque origin 必须被栅栏拒绝');
  const forbidden2 = await b.call('/roost/api/backup/snapshot', 'POST', {}, { headers: { origin: 'null' } });
  assert.equal(forbidden2.statusCode, 403);
});

/* ---------------- R3 预约 → 重启自动应用 + before-rollback ---------------- */

test('R3 预约回滚 → 重启自动应用：数据回到快照时点，当前数据归档为 before-rollback，原快照不可变', async (t) => {
  const data = makeData(t, { 'a.txt': 'v1-A', 'sub/s.txt': 'v1-S' });
  const snap = await createSnapshot({
    root: data, now: new Date('2026-12-17T03:00:00.000Z'), version: '1.4.13', prune: false,
  });
  const snapDir = resolveSnapshotDir(data, snap.id);
  const snapHashBefore = sha256(read(join(snapDir, 'a.txt')));
  const snapConfigHashBefore = sha256(read(join(snapDir, 'config.json')));

  /** 改成 v2：改 a.txt、删 sub、加 b.txt、改 config */
  writeFileSync(join(data, 'a.txt'), 'v2-A');
  rmSync(join(data, 'sub'), { recursive: true, force: true });
  writeFileSync(join(data, 'b.txt'), 'v2-B');
  writeFileSync(join(data, 'config.json'), JSON.stringify({ server: { port: 17321 }, dryRun: true }));

  const b1 = await bootAt(t, data);
  const res = await b1.call('/roost/api/backup/rollback', 'POST', { snapshotId: snap.id });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.pending.snapshotId, snap.id);
  assert.equal(res.body.pending.v, 1);
  assert.ok(res.body.pending.archiveId, 'pending 带 archiveId');
  assert.ok(existsSync(join(data, '.rollback-pending.json')));
  /** 预约阶段不动数据 */
  assert.equal(read(join(data, 'a.txt')), 'v2-A');
  const st = await b1.call('/roost/api/backup/status');
  assert.equal(st.body.rollbackPending.snapshotId, snap.id);
  b1.stop();

  /** 重启：新 host 实例同 dataDir 自动应用 */
  const b2 = await bootAt(t, data);
  assert.equal(read(join(data, 'a.txt')), 'v1-A', 'a.txt 回到快照时点');
  assert.equal(read(join(data, 'sub', 's.txt')), 'v1-S', '快照里有的目录/文件要回来');
  assert.equal(existsSync(join(data, 'b.txt')), false, '快照里没有的 v2 新增文件要被归档走');
  assert.equal(readJson(join(data, 'config.json')).dryRun, false, 'config 回到快照内容（dryRun 保留）');
  assert.equal(existsSync(join(data, '.rollback-pending.json')), false, 'pending 清掉');
  assert.equal(existsSync(join(data, '.rollback-journal.json')), false, 'journal 清掉');
  assert.equal(existsSync(join(data, '.rollback-stage')), false, 'stage 清掉');
  assert.equal(existsSync(join(data, '.restore-failed.json')), false, '成功不写失败标记');

  /** 原快照不可变 */
  assert.equal(sha256(read(join(snapDir, 'a.txt'))), snapHashBefore);
  assert.equal(sha256(read(join(snapDir, 'config.json'))), snapConfigHashBefore);

  /** 当前（v2）数据被归档成 before-rollback 快照 */
  const snaps = listSnapshots(data);
  const archived = snaps.find((s) => s.kind === 'before-rollback');
  assert.ok(archived, '必须生成 before-rollback 快照');
  const archDir = resolveSnapshotDir(data, archived.id);
  assert.equal(read(join(archDir, 'a.txt')), 'v2-A', '归档里是回滚前内容');
  assert.equal(read(join(archDir, 'b.txt')), 'v2-B');
  assert.equal(readJson(join(archDir, 'config.json')).dryRun, true);

  const st2 = await b2.call('/roost/api/backup/status');
  assert.equal(st2.body.rollbackPending, null, '回滚后 rollbackPending 回到 null');
});

/* ---------------- R4 取消预约 ---------------- */

test('R4 {cancel:true} 取消预约：标记删除、数据不动、重启不触发回滚', async (t) => {
  const data = makeData(t, { 'a.txt': 'v1-A' });
  const snap = await createSnapshot({ root: data, now: new Date('2026-12-17T03:00:00.000Z'), prune: false });
  writeFileSync(join(data, 'a.txt'), 'v2-A');

  const b1 = await bootAt(t, data);
  assert.equal((await b1.call('/roost/api/backup/rollback', 'POST', { snapshotId: snap.id })).statusCode, 200);
  const c = await b1.call('/roost/api/backup/rollback', 'POST', { cancel: true });
  assert.equal(c.statusCode, 200);
  assert.equal(c.body.ok, true);
  assert.equal(c.body.pending, null);
  assert.equal(c.body.hadPending, true);
  assert.equal(existsSync(join(data, '.rollback-pending.json')), false);
  assert.equal((await b1.call('/roost/api/backup/status')).body.rollbackPending, null);
  b1.stop();

  /** 取消后再取消也 ok（幂等） */
  const b2 = await bootAt(t, data);
  assert.equal(read(join(data, 'a.txt')), 'v2-A', '取消后重启不应用回滚');
  assert.equal(listSnapshots(data).some((s) => s.kind === 'before-rollback'), false, '不产生归档快照');
  const c2 = await b2.call('/roost/api/backup/rollback', 'POST', { cancel: true });
  assert.equal(c2.statusCode, 200);
  assert.equal(c2.body.hadPending, false);
});

/* ---------------- R5 已有 pending 冲突 / 同 id 幂等 ---------------- */

test('R5 已有 pending：不同 snapshotId 拒绝（409），同 id 幂等；取消后可换目标', async (t) => {
  const data = makeData(t);
  const s1 = await createSnapshot({ root: data, now: new Date('2026-12-17T03:00:00.000Z'), prune: false });
  const s2 = await createSnapshot({ root: data, now: new Date('2026-12-17T03:00:01.000Z'), prune: false });
  const b = await bootAt(t, data);
  const p1 = await b.call('/roost/api/backup/rollback', 'POST', { snapshotId: s1.id });
  assert.equal(p1.statusCode, 200);
  const again = await b.call('/roost/api/backup/rollback', 'POST', { snapshotId: s1.id });
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.body.pending, p1.body.pending, '同 id 幂等返回同一份 pending');

  const conflict = await b.call('/roost/api/backup/rollback', 'POST', { snapshotId: s2.id });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.body.ok, false);
  assert.match(conflict.body.message, /已有待生效的回滚/);
  assert.equal(pendingRollback(data).snapshotId, s1.id, '冲突不得覆盖原 pending');

  await b.call('/roost/api/backup/rollback', 'POST', { cancel: true });
  const p2 = await b.call('/roost/api/backup/rollback', 'POST', { snapshotId: s2.id });
  assert.equal(p2.statusCode, 200);
  assert.equal(p2.body.pending.snapshotId, s2.id);
});

/* ---------------- R6 与 restore-pending 冲突 ---------------- */

test('R6 存在 .restore-pending.json 时拒绝预约回滚', async (t) => {
  const data = makeData(t);
  const s1 = await createSnapshot({ root: data, now: new Date('2026-12-17T03:00:00.000Z'), prune: false });
  const b = await bootAt(t, data);
  writeFileSync(join(data, '.restore-pending.json'), JSON.stringify({ at: Date.now(), files: 1 }), 'utf8');
  const r = await b.call('/roost/api/backup/rollback', 'POST', { snapshotId: s1.id });
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.ok, false);
  assert.match(r.body.message, /备份恢复/);
  assert.equal(existsSync(join(data, '.rollback-pending.json')), false);
  assert.equal(existsSync(join(data, '.restore-pending.json')), true, 'restore-pending 不被改动');
});

/* ---------------- R7 journal 中断自愈 ---------------- */

test('R7 人工写 journal（applying 部分完成）→ 启动反向还原并写 interrupted 标记，不重新 apply', async (t) => {
  const data = makeData(t, { 'old.txt': 'OLD', 'config.json': JSON.stringify({ server: { port: 17321 }, dryRun: false }) });
  const archiveId = 'before-rollback-20261217-030000-deadbeef';
  const archiveRel = `backups/snapshots/${archiveId}`;
  const archiveAbs = join(data, 'backups', 'snapshots', archiveId);
  mkdirSync(archiveAbs, { recursive: true });
  /** 归档里是旧内容（回滚前） */
  writeFileSync(join(archiveAbs, 'old.txt'), 'OLD');
  writeFileSync(join(archiveAbs, 'config.json'), JSON.stringify({ server: { port: 17321 }, dryRun: false }));
  /** root 被换成新内容（placed 部分完成） */
  writeFileSync(join(data, 'new.txt'), 'NEW');
  writeFileSync(join(data, 'config.json'), JSON.stringify({ server: { port: 17321 }, dryRun: true }));
  rmSync(join(data, 'old.txt'), { force: true });
  const journal = {
    v: 1, phase: 'applying', at: Date.now(),
    snapshotId: 'manual-20261217-030000-11111111',
    archiveId: 'uuid-1', archive: archiveRel,
    archivePartial: `backups/snapshots/.partial-${archiveId}`, archiveFinalized: true,
    stage: '.rollback-stage',
    archived: [{ rel: 'old.txt', done: true }, { rel: 'config.json', done: true }],
    placed: [{ rel: 'new.txt', done: true }, { rel: 'config.json', done: true }],
  };
  writeFileSync(join(data, '.rollback-journal.json'), JSON.stringify(journal, null, 2), 'utf8');
  writeFileSync(join(data, '.rollback-pending.json'), JSON.stringify({
    v: 1, snapshotId: journal.snapshotId, at: Date.now(), archiveId: 'uuid-1',
  }), 'utf8');

  const b = await bootAt(t, data);
  assert.equal(read(join(data, 'old.txt')), 'OLD', '归档里的旧文件回到 root');
  assert.equal(readJson(join(data, 'config.json')).dryRun, false);
  assert.equal(existsSync(join(data, 'new.txt')), false, '已换入的新文件退回 stage（不在 root）');
  assert.equal(existsSync(join(data, '.rollback-journal.json')), false, 'journal 清掉');
  assert.equal(existsSync(join(data, '.rollback-pending.json')), false, '无残留时 pending 清掉');
  assert.equal(existsSync(archiveAbs), false, '归档目录清掉');
  const marker = readJson(join(data, '.restore-failed.json'));
  assert.equal(marker.kind, 'rollback');
  assert.match(marker.error, /中断/);
  assert.deepEqual(marker.residual, []);
  assert.ok(b.logs.some((x) => x.level === 'warn' && x.text.includes('历史回滚被中断')));
  assert.equal(recoverInterruptedRollback({ root: data }).recovered, false, '再次自愈无事可做');
});

/* ---------------- R8 committed journal 只清理 ---------------- */

test('R8 journal committed：只清 journal/stage/pending/半成品归档，root 不动', async (t) => {
  const data = makeData(t, { 'keep.txt': 'KEEP' });
  mkdirSync(join(data, '.rollback-stage'), { recursive: true });
  writeFileSync(join(data, '.rollback-stage', 'x.txt'), 'STAGE');
  const archiveRel = 'backups/snapshots/before-rollback-20261217-030000-aaaaaaaa';
  mkdirSync(join(data, archiveRel), { recursive: true });
  writeFileSync(join(data, archiveRel, 'old.txt'), 'OLD');
  writeFileSync(join(data, '.rollback-journal.json'), JSON.stringify({
    v: 1, phase: 'committed', snapshotId: 'manual-20261217-030000-bbbbbbbb',
    archive: archiveRel, archivePartial: `backups/snapshots/.partial-before-rollback-20261217-030000-aaaaaaaa`,
    stage: '.rollback-stage', archived: [], placed: [],
  }), 'utf8');
  writeFileSync(join(data, '.rollback-pending.json'), JSON.stringify({ v: 1, snapshotId: 'x', at: 1 }), 'utf8');
  const r = recoverInterruptedRollback({ root: data });
  assert.equal(r.recovered, true);
  assert.equal(r.phase, 'committed');
  assert.equal(read(join(data, 'keep.txt')), 'KEEP');
  assert.equal(existsSync(join(data, '.rollback-journal.json')), false);
  assert.equal(existsSync(join(data, '.rollback-pending.json')), false);
  assert.equal(existsSync(join(data, '.rollback-stage')), false);
  assert.equal(existsSync(join(data, archiveRel)), false);
  assert.equal(existsSync(join(data, '.restore-failed.json')), false, 'committed 不写失败标记');
});

/* ---------------- R9 换入阶段失败：还原当前数据、可重试 ---------------- */

test('R9 回滚换入失败（第 2 个文件抛错）：按 journal 反序还原当前数据、标记 kind rollback、可重试', async (t) => {
  const data = makeData(t, {
    'config.json': JSON.stringify({ server: { port: 17321 }, mark: 'SNAP' }),
    'a.txt': 'SNAP-A',
    'c.txt': 'SNAP-C',
  });
  const snap = await createSnapshot({ root: data, now: new Date('2026-12-17T03:00:00.000Z'), prune: false });
  const snapDir = resolveSnapshotDir(data, snap.id);
  const snapHash = sha256(read(join(snapDir, 'a.txt')));

  /** 改成当前数据：改 a.txt、删 c.txt、加 d.txt、改 config */
  writeFileSync(join(data, 'config.json'), JSON.stringify({ server: { port: 17321 }, mark: 'CUR' }));
  writeFileSync(join(data, 'a.txt'), 'CUR-A');
  rmSync(join(data, 'c.txt'));
  writeFileSync(join(data, 'd.txt'), 'CUR-D');
  scheduleRollback(data, snap.id);

  let calls = 0;
  const r = applyPendingRollback({
    root: data,
    now: 1700000090000,
    moveImpl: (from, to) => {
      calls += 1;
      if (calls === 2) throw new Error('模拟第 2 个文件替换失败');
      renameSync(from, to);
    },
  });
  assert.equal(r.applied, false);
  assert.match(r.error, /替换失败/);
  assert.equal(read(join(data, 'a.txt')), 'CUR-A', '当前数据 a.txt 还原');
  assert.equal(read(join(data, 'd.txt')), 'CUR-D', '当前数据 d.txt 还原');
  assert.equal(existsSync(join(data, 'c.txt')), false, '快照新增的 c.txt 不留');
  assert.equal(readJson(join(data, 'config.json')).mark, 'CUR', 'config 还原为当前');
  assert.equal(sha256(read(join(snapDir, 'a.txt'))), snapHash, '源快照未改');
  const marker = readJson(join(data, '.restore-failed.json'));
  assert.equal(marker.kind, 'rollback');
  assert.deepEqual(marker.residual, []);
  assert.equal(pendingRollback(data), null, '无残留时 pending 清掉可重试');
  assert.equal(existsSync(join(data, '.rollback-journal.json')), false);
  assert.equal(existsSync(join(data, '.rollback-stage')), false);
  assert.equal(listSnapshots(data).some((s) => s.kind === 'before-rollback'), false, '失败不留下半成品归档');

  /** 重试：再次预约并成功 */
  scheduleRollback(data, snap.id);
  const ok = applyPendingRollback({ root: data, now: 1700000091000 });
  assert.equal(ok.applied, true);
  assert.equal(read(join(data, 'a.txt')), 'SNAP-A');
  assert.equal(read(join(data, 'c.txt')), 'SNAP-C');
  assert.equal(existsSync(join(data, 'd.txt')), false);
  assert.equal(readJson(join(data, 'config.json')).mark, 'SNAP');
});

/* ---------------- R10 staging/校验失败零改动 ---------------- */

test('R10 快照被篡改：校验失败 → 原数据零改动、无新归档、pending 清、failed kind rollback', async (t) => {
  const data = makeData(t, { 'a.txt': 'v1-A' });
  const snap = await createSnapshot({ root: data, now: new Date('2026-12-17T03:00:00.000Z'), prune: false });
  writeFileSync(join(data, 'a.txt'), 'v2-A');
  const snapDir = resolveSnapshotDir(data, snap.id);
  /** 篡改快照内容（尺寸变） */
  writeFileSync(join(snapDir, 'a.txt'), 'TAMPERED-CONTENT');
  scheduleRollback(data, snap.id);
  const r = applyPendingRollback({ root: data, now: 1700000092000 });
  assert.equal(r.applied, false);
  assert.match(r.error, /快照校验失败/);
  assert.equal(read(join(data, 'a.txt')), 'v2-A', 'root 完全未动');
  assert.equal(existsSync(join(data, 'b.txt')), false);
  assert.equal(listSnapshots(data).filter((s) => s.kind === 'before-rollback').length, 0, '不产生新归档');
  assert.equal(pendingRollback(data), null);
  assert.equal(existsSync(join(data, '.rollback-stage')), false);
  assert.equal(existsSync(join(data, '.rollback-journal.json')), false);
  const marker = readJson(join(data, '.restore-failed.json'));
  assert.equal(marker.kind, 'rollback');
  assert.match(marker.error, /快照校验失败/);
});

/* ---------------- R11 双 pending 冲突 ---------------- */

test('R11 .rollback-pending 与 .restore-pending 同时存在：拒绝执行、写失败标记、两边文件均未动', async (t) => {
  const data = makeData(t, { 'a.txt': 'CUR-A' });
  const snap = await createSnapshot({ root: data, now: new Date('2026-12-17T03:00:00.000Z'), prune: false });
  writeFileSync(join(data, 'a.txt'), 'NOW-A');
  const pending = scheduleRollback(data, snap.id);
  writeFileSync(join(data, '.restore-pending.json'), JSON.stringify({ at: Date.now(), files: 1 }), 'utf8');
  const r = applyPendingRollback({ root: data, now: 1700000093000 });
  assert.equal(r.applied, false);
  assert.equal(r.conflict, true);
  assert.match(r.error, /同时存在/);
  assert.equal(read(join(data, 'a.txt')), 'NOW-A', 'root 不动');
  assert.equal(existsSync(join(data, '.rollback-pending.json')), true, 'rollback pending 保留');
  assert.equal(existsSync(join(data, '.restore-pending.json')), true, 'restore pending 保留');
  assert.equal(pendingRollback(data).snapshotId, pending.snapshotId);
  const marker = readJson(join(data, '.restore-failed.json'));
  assert.equal(marker.kind, 'rollback');
});

/* ---------------- R12 归档当前数据（M1 靶点） ---------------- */

test('R12 成功回滚前必须先归档当前数据为 before-rollback（原快照不变）', async (t) => {
  const data = makeData(t, {
    'config.json': JSON.stringify({ server: { port: 17321 }, mark: 'TARGET' }),
    'only-in-snapshot.txt': 'SNAP',
  });
  const snap = await createSnapshot({ root: data, now: new Date('2026-12-17T03:00:00.000Z'), prune: false });
  writeFileSync(join(data, 'config.json'), JSON.stringify({ server: { port: 17321 }, mark: 'CURRENT' }));
  writeFileSync(join(data, 'only-in-current.txt'), 'CUR');
  rmSync(join(data, 'only-in-snapshot.txt'));
  scheduleRollback(data, snap.id);
  const r = applyPendingRollback({ root: data, now: 1700000094000 });
  assert.equal(r.applied, true);
  assert.ok(r.archiveId && /^before-rollback-/.test(r.archiveId));
  const arch = readSnapshot(data, r.archiveId);
  assert.ok(arch, 'before-rollback 快照清单存在');
  assert.equal(arch.kind, 'before-rollback');
  const archDir = resolveSnapshotDir(data, r.archiveId);
  assert.equal(read(join(archDir, 'only-in-current.txt')), 'CUR', '归档必须包含回滚前数据');
  assert.equal(readJson(join(archDir, 'config.json')).mark, 'CURRENT');
  assert.equal(existsSync(join(archDir, 'only-in-snapshot.txt')), false);
  assert.equal(read(join(data, 'only-in-snapshot.txt')), 'SNAP', 'root 已换成目标快照');
  assert.equal(existsSync(join(data, 'only-in-current.txt')), false);
  const targetDir = resolveSnapshotDir(data, snap.id);
  assert.equal(read(join(targetDir, 'only-in-snapshot.txt')), 'SNAP', '目标快照不可变');
});

/* ---------------- R13 snapshotJob 单飞（路由层） ---------------- */

test('R13 POST /backup/snapshot 单飞：并发第二个返回 ok:false，status.snapshotJob 变化', async (t) => {
  const files = { 'config.json': JSON.stringify({ server: { port: 17321 } }) };
  for (let i = 0; i < 24; i++) files[`many/f${i}.txt`] = `payload-${i}`;
  const data = makeData(t, files);
  const b = await bootAt(t, data);
  const p1 = b.call('/roost/api/backup/snapshot', 'POST', {});
  const p2 = await b.call('/roost/api/backup/snapshot', 'POST', {});
  assert.equal(p2.statusCode, 200);
  assert.equal(p2.body.ok, false, '单飞：第二个并发请求必须被拒');
  assert.match(p2.body.message, /还在进行/);
  const stMid = await b.call('/roost/api/backup/status');
  assert.ok(stMid.body.snapshotJob && stMid.body.snapshotJob.running === true, '运行中 status.snapshotJob 非 null');
  const r1 = await p1;
  assert.equal(r1.statusCode, 200);
  assert.equal(r1.body.ok, true);
  assert.match(r1.body.id, /^manual-/);
  const stEnd = await b.call('/roost/api/backup/status');
  assert.equal(stEnd.body.snapshotJob, null, '完成后 snapshotJob 回 null');
  assert.equal(listSnapshots(data).length, 1, '只产生一份快照');
});

/* ---------------- R14 cancelRollback 直接调用 ---------------- */

test('R14 cancelRollback / pendingRollback 直接调用：只动标记', async (t) => {
  const data = makeData(t);
  const snap = await createSnapshot({ root: data, now: new Date('2026-12-17T03:00:00.000Z'), prune: false });
  assert.equal(pendingRollback(data), null);
  assert.equal(cancelRollback(data), false);
  const p = scheduleRollback(data, snap.id, { now: 123 });
  assert.equal(p.at, 123);
  assert.equal(pendingRollback(data).snapshotId, snap.id);
  assert.equal(cancelRollback(data), true);
  assert.equal(pendingRollback(data), null);
});
