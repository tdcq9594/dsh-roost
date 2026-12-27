/**
 * 批 16 · 203 G1-27 后端残余合集测试（新 `test/minor-backend-b16.test.js`）。
 *
 * A. U12 `before-restore` 快照：恢复（restore-local/import）前生成、内容为恢复前数据、
 *    可用其回滚；快照失败中止恢复且原数据逐字节不变、不产生 `.restore`/pending；
 *    重复恢复各自生成快照；`pruneSnapshots` 优先淘汰 before-restore 而不误删 before-rollback。
 * B. U14 `media-cache`：`GET /media-cache/status` / `POST /media-cache/clear`（owner-only
 *    403、confirm 缺失 400、clear 后 entries=0、关闭开关 no-op、响应/日志脱敏）；
 *    面板源码契约（状态行/清空按钮/二次确认/防重/无敏感）。
 * C. 123 跨会话日记扫描 SQL 下推：与旧 `listChat('', 0)` 后 sender 过滤逐行等价
 *    （含边界/空结果/截断/缺表降级），过滤在 SQL WHERE，既有 listChat 契约不变。
 */
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Writable } from 'node:stream';

import { createBackup } from '../src/backup.js';
import {
  applyPendingRollback, cancelRollback, createSnapshot, listSnapshots, pruneSnapshots, scheduleRollback,
} from '../src/snapshot.js';
import { pendingRestore, cancelRestore } from '../src/backup.js';
import { createMediaCache } from '../src/media-cache.js';
import { createJournal } from '../src/journal.js';
import { listPersonMemories, normalizeAbout, journalSenderHit, identitySetOf } from '../src/person-memories.js';

const noop = () => () => {};
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function tmpDir(t, prefix = 'roost-b16-') {
  const d = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }); } catch { /* 系统回收 */ }
  });
  return d;
}

/** 最小宿主夹具（同 test/routes.test.js 思路：跳过会 bind 端口的 effect，只跑面板路由） */
async function bootHost(t, cfgPatch = {}) {
  const dir = tmpDir(t, 'roost-b16-host-');
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfgPatch), 'utf8');
  process.env.DSH_ROOST_DATA = dir;
  const routes = new Map();
  const logs = [];
  const fakeCtx = {
    agents: {
      get: () => null,
      create: async () => ({ id: 'a1', ctx: { systemPrompt: { context: noop }, tools: {} } }),
      list: () => [],
    },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's1' }) },
    systemPrompt: { context: () => noop },
    webServer: {
      register: (r) => { routes.set(r.path, r.handler); return noop; },
    },
    config: {},
    logger: { info: () => {}, warn: (m) => logs.push(m), error: (m) => logs.push(m), debug: () => {} },
    effect: (cb, label) => {
      if (String(label).includes('收消息服务')) return noop;
      const off = cb();
      return typeof off === 'function' ? off : noop;
    },
    on: () => noop,
  };
  const url = new URL('../src/host.js', import.meta.url);
  url.searchParams.set('t', String(Date.now()) + Math.random());
  const host = await import(url.href);
  const off = host.apply(fakeCtx);
  t.after(() => { try { off?.(); } catch {} });

  const call = async (path, { method = 'GET', body = null, headers = {} } = {}) => {
    const handler = routes.get('/roost/api' + path.split('?')[0]);
    if (!handler) throw new Error(`路由没注册：${path}`);
    const chunks = [];
    const resHeaders = {};
    const res = new Writable({
      write(chunk, enc, cb) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc)); cb(); },
    });
    const finished = new Promise((resolve) => { res.once('finish', resolve); res.once('close', resolve); });
    res.statusCode = 0;
    res.headers = resHeaders;
    res.setHeader = (k, v) => { resHeaders[String(k).toLowerCase()] = v; };
    res.writeHead = (code, h) => {
      res.statusCode = Number(code) || res.statusCode;
      for (const [k, v] of Object.entries(h || {})) resHeaders[String(k).toLowerCase()] = v;
      return res;
    };
    const req = {
      url: path,
      method,
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin', ...headers },
      [Symbol.asyncIterator]: async function* () {
        if (body !== null) yield Buffer.from(JSON.stringify(body));
      },
    };
    await handler(req, res);
    let timer = null;
    await Promise.race([finished, new Promise((r) => { timer = setTimeout(r, 2000); })]);
    if (timer) clearTimeout(timer);
    const raw = Buffer.concat(chunks);
    const isJson = String(resHeaders['content-type'] || '').includes('json') || (!resHeaders['content-type'] && raw.length > 0);
    return { status: res.statusCode, json: isJson && raw.length ? JSON.parse(raw.toString('utf8')) : null, raw };
  };
  return { dir, call, logs, off };
}

/** 造一份合法备份 zip 并复制进目标数据目录的 backups/（返回文件名） */
function putBackupZip(t, targetDir, { config = { server: { port: 19999 } }, files = {} } = {}) {
  const src = tmpDir(t, 'roost-b16-src-');
  writeFileSync(join(src, 'config.json'), JSON.stringify(config), 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const p = join(src, ...rel.split('/'));
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, content, 'utf8');
  }
  const exp = createBackup({ root: src, version: '1.4.13' });
  const name = basename(exp.file);
  mkdirSync(join(targetDir, 'backups'), { recursive: true });
  copyFileSync(exp.file, join(targetDir, 'backups', name));
  return name;
}

/* ================================================================== *
 * A. U12 before-restore 快照
 * ================================================================== */

test('A1 恢复前生成 before-restore 快照：内容为恢复前数据，恢复后可用其回滚', async (t) => {
  const h = await bootHost(t);
  writeFileSync(join(h.dir, 'PRE.txt'), 'BEFORE-RESTORE-DATA', 'utf8');
  const name = putBackupZip(t, h.dir, { files: { 'BACKUP-ONLY.txt': 'FROM-BACKUP' } });
  /** 恢复前一刻的 config（bootHost 落盘可能还有异步收尾，取调用前快照） */
  const preConfig = readFileSync(join(h.dir, 'config.json'), 'utf8');

  const r = await h.call('/backup/restore-local', { method: 'POST', body: { name } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.ok, true);
  assert.ok(r.json.snapshot?.id, '返回体要带 before-restore 快照 id');
  assert.match(r.json.snapshot.id, /^before-restore-\d{8}-\d{6}-[0-9a-f]{8}$/);
  assert.equal(r.json.snapshot.id, r.json.snapshot.id);
  assert.match(String(r.json.message), /重启 DSH 后生效/);
  assert.match(String(r.json.message), /before-restore|恢复前快照/);

  const snaps = listSnapshots(h.dir).filter((s) => s.kind === 'before-restore');
  assert.equal(snaps.length, 1, '应生成且只生成一份 before-restore 快照');
  assert.equal(snaps[0].id, r.json.snapshot.id);
  const snapDir = join(h.dir, 'backups', 'snapshots', snaps[0].id);
  assert.equal(readFileSync(join(snapDir, 'config.json'), 'utf8'), preConfig, '快照 config 应为恢复前内容');
  assert.equal(readFileSync(join(snapDir, 'PRE.txt'), 'utf8'), 'BEFORE-RESTORE-DATA', '快照应包含恢复前数据');
  assert.equal(existsSync(join(snapDir, 'BACKUP-ONLY.txt')), false, '快照里不能混进备份包内容');

  /** 恢复暂存已写入（下次启动生效）；取消暂存后用该快照回滚，数据仍是恢复前那份 */
  assert.ok(pendingRestore(h.dir), '暂存恢复应已写入 pending');
  cancelRestore(h.dir);
  scheduleRollback(h.dir, r.json.snapshot.id);
  const rb = applyPendingRollback({ root: h.dir });
  assert.equal(rb.applied, true, JSON.stringify(rb));
  assert.equal(readFileSync(join(h.dir, 'PRE.txt'), 'utf8'), 'BEFORE-RESTORE-DATA');
  /** 回滚会用快照内容换回数据目录（config 可能经授权清理，业务数据 PRE.txt 必须原样回来） */
  assert.equal(existsSync(join(h.dir, 'BACKUP-ONLY.txt')), false, '回滚后不应留下备份包内容');
  cancelRollback(h.dir);
});

test('A2 快照失败中止恢复：不写 .restore/pending，原数据逐字节不变，返回明确错误', async (t) => {
  const h = await bootHost(t);
  writeFileSync(join(h.dir, 'PRE.txt'), 'KEEP-ME', 'utf8');
  const preConfig = readFileSync(join(h.dir, 'config.json'));
  const name = putBackupZip(t, h.dir, { files: { 'BACKUP-ONLY.txt': 'FROM-BACKUP' } });
  /** 把 backups/snapshots 占成普通文件 → createSnapshot 的 checkPath 必失败 */
  writeFileSync(join(h.dir, 'backups', 'snapshots'), 'BLOCKER', 'utf8');

  const r = await h.call('/backup/restore-local', { method: 'POST', body: { name } });
  assert.equal(r.status, 500, JSON.stringify(r.json));
  assert.equal(r.json.ok, false);
  assert.match(String(r.json.message), /恢复前自动备份|before-restore/);
  assert.match(String(r.json.message), /中止恢复/);
  assert.equal(existsSync(join(h.dir, '.restore')), false, '快照失败不能留下 .restore 暂存');
  assert.equal(pendingRestore(h.dir), null, '快照失败不能产生挂起标记');
  assert.deepEqual(readFileSync(join(h.dir, 'config.json')), preConfig, '原 config 逐字节不变');
  assert.equal(readFileSync(join(h.dir, 'PRE.txt'), 'utf8'), 'KEEP-ME', '原数据逐字节不变');
});

test('A3 重复恢复各自生成快照（无同名冲突）；pruneSnapshots 不误删 before-rollback', async (t) => {
  const h = await bootHost(t);
  const name = putBackupZip(t, h.dir, { files: { 'BACKUP-ONLY.txt': 'FROM-BACKUP' } });
  const r1 = await h.call('/backup/restore-local', { method: 'POST', body: { name } });
  const r2 = await h.call('/backup/restore-local', { method: 'POST', body: { name } });
  assert.equal(r1.status, 200, JSON.stringify(r1.json));
  assert.equal(r2.status, 200, JSON.stringify(r2.json));
  assert.notEqual(r1.json.snapshot.id, r2.json.snapshot.id, '两次恢复应各自生成不同快照');
  const ids = listSnapshots(h.dir).filter((s) => s.kind === 'before-restore').map((s) => s.id);
  assert.equal(ids.length, 2);
  assert.equal(new Set(ids).size, 2, '快照 id 不得冲突');
  cancelRestore(h.dir);

  /** prune：before-rollback 最旧、两条 manual 较新、before-restore 最新；keep=2 只淘汰 manual */
  const root = tmpDir(t, 'roost-b16-prune-');
  writeFileSync(join(root, 'config.json'), '{"server":{"port":17321}}', 'utf8');
  const mk = (kind, iso) => createSnapshot({ root, kind, now: new Date(iso), prune: false });
  const sRollback = await mk('before-rollback', '2026-12-17T03:00:01.000Z');
  const sManual1 = await mk('manual', '2026-12-17T03:00:02.000Z');
  const sManual2 = await mk('manual', '2026-12-17T03:00:03.000Z');
  const sRestore = await mk('before-restore', '2026-12-17T03:00:04.000Z');
  const pr = pruneSnapshots(root, { keep: 2 });
  assert.deepEqual(pr.removed.sort(), [sManual1.id, sManual2.id].sort(), '优先淘汰 0 档的 manual');
  assert.ok(pr.kept.includes(sRollback.id), 'before-rollback 不能被误删');
  assert.ok(pr.kept.includes(sRestore.id), '最新一份快照受保护');
});

/* ================================================================== *
 * B. U14 media-cache status/clear 路由与面板
 * ================================================================== */

const seedMediaCache = (dir, bytes = PNG) => {
  const cache = createMediaCache({ dir: join(dir, 'media-cache') });
  assert.equal(cache.put(['fid:SECRETFID123'], bytes), true);
  assert.equal(cache.stats().count, 1);
  return cache;
};

test('B1 /media-cache/status：计数/容量/命中率且脱敏，无会话 403', async (t) => {
  const h = await bootHost(t);
  seedMediaCache(h.dir);
  const r = await h.call('/media-cache/status');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.ok, true);
  assert.equal(r.json.enabled, true);
  assert.equal(r.json.entries, 1);
  assert.equal(r.json.count, 1);
  assert.equal(r.json.totalBytes, PNG.length);
  assert.equal(r.json.maxBytes, 200 * 1024 * 1024);
  assert.equal(typeof r.json.hits, 'number');
  assert.equal(typeof r.json.misses, 'number');
  assert.equal(typeof r.json.evictions, 'number');
  assert.equal('dir' in r.json, false, '绝不能下发缓存目录路径');
  const raw = JSON.stringify(r.json);
  assert.equal(raw.includes('SECRETFID'), false, '不能泄露 fileid');
  assert.equal(raw.includes(h.dir.replace(/\\/g, '\\\\')), false);
  assert.equal(raw.includes('fileid'), false);
  assert.equal(raw.includes('blobs'), false);

  /** 无会话/跨站：走 route() 既有栅栏 403 */
  const badHost = await h.call('/media-cache/status', { headers: { host: 'evil.example' } });
  assert.equal(badHost.status, 403);
  const cross = await h.call('/media-cache/status', { headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(cross.status, 403);
  const wrongMethod = await h.call('/media-cache/status', { method: 'POST', body: {} });
  assert.equal(wrongMethod.status, 405);
});

test('B2 /media-cache/clear：confirm 缺失 400、确认后清空 entries=0 且目录安全、审计脱敏', async (t) => {
  const h = await bootHost(t);
  seedMediaCache(h.dir);
  const cacheDir = join(h.dir, 'media-cache');
  const blobsBefore = readdirSync(join(cacheDir, 'blobs'));
  assert.equal(blobsBefore.length, 1);

  const noConfirm = await h.call('/media-cache/clear', { method: 'POST', body: {} });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.json.ok, false);
  assert.ok(noConfirm.json.message);
  const falseConfirm = await h.call('/media-cache/clear', { method: 'POST', body: { confirm: false } });
  assert.equal(falseConfirm.status, 400);
  const wrongMethod = await h.call('/media-cache/clear');
  assert.equal(wrongMethod.status, 405);
  const cross = await h.call('/media-cache/clear', { method: 'POST', body: { confirm: true }, headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(cross.status, 403);
  assert.equal(readdirSync(join(cacheDir, 'blobs')).length, 1, '未确认/被拒时缓存不能被清');

  const ok = await h.call('/media-cache/clear', { method: 'POST', body: { confirm: true } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.deepEqual(ok.json, { ok: true, removed: 1 });
  const raw = JSON.stringify(ok.json);
  assert.equal(raw.includes('SECRETFID'), false);
  assert.equal(raw.includes(h.dir.replace(/\\/g, '\\\\')), false);

  const st = await h.call('/media-cache/status');
  assert.equal(st.json.entries, 0);
  assert.equal(st.json.totalBytes, 0);
  assert.equal(readdirSync(join(cacheDir, 'blobs')).length, 0, 'blob 应清空');
  assert.equal(existsSync(cacheDir), true, '缓存目录本身保留（不手删目录/不越界）');
  const auditLog = readFileSync(join(h.dir, 'audit.log'), 'utf8');
  assert.match(auditLog, /media-cache\.clear/);
  assert.equal(auditLog.includes('SECRETFID'), false, '审计日志不得含 fileid');
  assert.equal(auditLog.includes(h.dir), false, '审计日志不得含缓存路径');
});

test('B3 关闭开关：status 零值形状、clear 安全 no-op 不碰已有缓存；面板源码契约', async (t) => {
  const h = await bootHost(t, { roostHost: { mediaCache: { enabled: false } } });
  seedMediaCache(h.dir);
  const cacheDir = join(h.dir, 'media-cache');
  const st = await h.call('/media-cache/status');
  assert.equal(st.status, 200);
  assert.equal(st.json.ok, true);
  assert.equal(st.json.enabled, false);
  assert.equal(st.json.entries, 0);
  assert.equal(st.json.count, 0);
  assert.equal(st.json.totalBytes, 0);
  const cl = await h.call('/media-cache/clear', { method: 'POST', body: { confirm: true } });
  assert.equal(cl.status, 200);
  assert.equal(cl.json.ok, true);
  assert.equal(cl.json.removed, 0);
  assert.equal(cl.json.enabled, false);
  assert.equal(readdirSync(join(cacheDir, 'blobs')).length, 1, '关闭态 clear 不得动已有缓存');
  assert.equal(existsSync(join(cacheDir, 'index.json')), true);

  /** 面板源码契约（client-src/client.ts 与产物 client/client.js 都要有） */
  for (const p of ['../client-src/client.ts', '../client/client.js']) {
    const src = p === '../client-src/client.ts' ? readClientSource('client-src/client.ts') : readFileSync(new URL(p, import.meta.url), 'utf8');
    assert.ok(src.includes("'/media-cache/status'"), `${p} 缺状态接口调用`);
    assert.ok(src.includes("'/media-cache/clear'"), `${p} 缺清空接口调用`);
    assert.ok(src.includes('清空媒体缓存'), `${p} 缺清空按钮`);
    assert.ok(src.includes('确认清空媒体缓存'), `${p} 缺二次确认文案`);
    assert.ok(src.includes('媒体缓存：'), `${p} 缺状态行`);
    assert.ok(src.includes('已关闭'), `${p} 缺关闭态文案`);
    assert.ok(src.includes('清空中…'), `${p} 缺 loading 防重文案`);
    assert.ok(src.includes('confirm: true'), `${p} 清空必须带 confirm:true`);
    assert.ok(src.includes('ConfirmLink'), `${p} 二次确认应复用既有 ConfirmLink`);
  }
});

/* ================================================================== *
 * C. 123 跨会话日记扫描 SQL 下推
 * ================================================================== */

test('C1 新旧路径逐行相等：sender 归一/作废行/边界截断/空结果/缺库降级', async (t) => {
  const dir = tmpDir(t, 'roost-b16-journal-');
  const file = join(dir, 'journal.sqlite');
  const j = createJournal({ file });
  const rows = [
    { id: 'r1', at: 100, chatId: 'g1', sender: 'Alice', text: 'a1', kind: 'chat' },
    { id: 'r2', at: 200, chatId: 'g2', sender: ' @alice ', text: 'a2', kind: 'chat' },
    { id: 'r3', at: 300, chatId: 'g3', sender: 'ALICE', text: 'a3', kind: 'chat' },
    { id: 'r4', at: 400, chatId: 'g4', sender: 'bob', text: 'b1', kind: 'chat' },
    { id: 'r5', at: 500, chatId: 'g5', sender: '小明', text: 'm1', kind: 'chat' },
    { id: 'r6', at: 600, chatId: 'g6', sender: '', text: 'empty sender', kind: 'chat' },
    { id: 'r7', at: 700, chatId: 'g7', sender: 'alice', text: 'will invalidate', kind: 'chat' },
    { id: 'r8', at: 700, chatId: 'g8', sender: 'alice', text: 'same-at tie', kind: 'chat' },
  ];
  for (const r of rows) j.add(r);
  j.invalidate(['r7'], { supersededBy: 'r8' });
  t.after(() => { try { j.close(); } catch {} });

  const oldScan = (senders, scanCap) => {
    const ids = identitySetOf(senders);
    const all = j.listChat('', 0);
    const truncated = all.length > scanCap;
    const scanned = truncated ? all.slice(0, scanCap) : all;
    return { rows: scanned.filter((r) => journalSenderHit(r, ids)), total: all.length, truncated };
  };

  for (const scanCap of [0, 3, 5, 100]) {
    for (const senders of [['alice'], [' @ALICE ', '小明'], ['nobody'], []]) {
      const ids = identitySetOf(senders);
      const old = oldScan(senders, scanCap || 1e9);
      const got = j.scanRecentBySenders(senders, { scanCap });
      if (!scanCap) {
        /** scanCap=0 表示不限：旧对照用极大 cap */
        assert.deepEqual(got.rows, old.rows, `rows 不等 cap=0 senders=${JSON.stringify(senders)}`);
        assert.equal(got.truncated, false);
      } else {
        assert.deepEqual(got, old, `rows/total/truncated 不等 cap=${scanCap} senders=${JSON.stringify(senders)}`);
      }
      /** 与人物记忆纯函数旧口径对照（结果逐行相等） */
      if (scanCap === 100) {
        const facts = { global: [], chat: [] };
        const oldMem = listPersonMemories({ key: senders[0] || '', identities: senders, facts, journalRows: old.rows, limit: 50 });
        const newMem = listPersonMemories({ key: senders[0] || '', identities: senders, facts, journalRows: got.rows, limit: 50 });
        assert.deepEqual(newMem, oldMem);
      }
      assert.equal(ids.size, identitySetOf(senders).size);
    }
  }

  /** 空结果：不存在的身份返回空数组，不抛 */
  const none = j.scanRecentBySenders(['ghost'], { scanCap: 100 });
  assert.deepEqual(none.rows, []);
  assert.equal(none.truncated, false);

  /** 旧路径契约不变：listChat('', 0) 仍返回全部有效行（含不匹配 sender 的行） */
  assert.equal(j.listChat('', 0).length, 7, '作废行 r7 不出现，其余 7 条都在');
  assert.equal(j.listChat('', 0).some((r) => r.id === 'r7'), false);

  /** 缺库/无 SQLite 降级：损坏的 .sqlite 回退 JSONL，scanRecentBySenders 仍可用且不抛 */
  const badDir = tmpDir(t, 'roost-b16-bad-');
  const badFile = join(badDir, 'journal.sqlite');
  writeFileSync(badFile, 'NOT A SQLITE DATABASE'.repeat(200), 'utf8');
  const jb = createJournal({ file: badFile });
  const res = jb.scanRecentBySenders(['alice'], { scanCap: 100 });
  assert.deepEqual(res.rows, []);
  assert.equal(typeof res.total, 'number');
  assert.equal(res.truncated, false);
  jb.close();
});

test('C2 下推在 SQL：源码断言 + 大夹具过滤行为 + 调用方接线', async (t) => {
  const journalSrc = readFileSync(new URL('../ts-src/journal.ts', import.meta.url), 'utf8');
  assert.match(journalSrc, /roost_norm_sender\(sender\) IN/, 'sender 过滤必须下推到 SQL WHERE');
  assert.match(journalSrc, /WHERE roost_norm_sender\(sender\) IN/, '外层 WHERE 使用归一函数');
  assert.match(journalSrc, /\.function\('roost_norm_sender'/, '归一函数注册进 SQLite（与 normalizeAbout 同实现）');
  assert.equal(journalSrc.includes('CREATE INDEX'), true, '既有索引语句保留');
  assert.doesNotMatch(journalSrc, /CREATE INDEX[^`]*sender/, '不得为下推新增 sender 索引');

  const hostSrc = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.equal(hostSrc.includes("journalRows = journal.listChat('', 0)"), false, '/person 与 rebuild 不再全量 listChat');
  assert.equal(hostSrc.includes("journal.listChat('', 0) || []; } catch { journalRows"), false, '/person 不再全量 listChat');
  assert.ok((hostSrc.match(/scanRecentBySenders\(/g) || []).length >= 2, '两处跨会话日记扫描都应改走 scanRecentBySenders');
  assert.match(hostSrc, /journalScanTruncated/);

  /** 大夹具：60 条里 3 条命中，scanCap=50 时截断判定与过滤结果与旧口径一致 */
  const dir = tmpDir(t, 'roost-b16-big-');
  const j = createJournal({ file: join(dir, 'journal.sqlite') });
  for (let i = 0; i < 60; i += 1) {
    j.add({
      id: `b${i}`, at: 1000 + i, chatId: `c${i % 5}`,
      sender: i % 20 === 0 ? 'Target' : `other${i}`, text: `row-${i}`, kind: 'chat',
    });
  }
  t.after(() => { try { j.close(); } catch {} });
  const ids = identitySetOf(['target']);
  const all = j.listChat('', 0);
  const oldRows = all.slice(0, 50).filter((r) => journalSenderHit(r, ids));
  const got = j.scanRecentBySenders(['target'], { scanCap: 50 });
  assert.deepEqual(got.rows, oldRows, '大夹具逐行相等');
  assert.equal(got.total, 60);
  assert.equal(got.truncated, true);
  assert.equal(got.rows.length, 2, '最新 50 行窗口里只有 i=20/40 两条命中（i=0 在窗口外，与旧口径一致）');
  assert.ok(got.rows.every((r) => normalizeAbout(r.sender) === 'target'));
});
