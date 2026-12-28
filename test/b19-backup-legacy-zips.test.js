/**
 * 批19 · P2-7（221）：老版 backups/*.zip 整包在快照页的可见性与提示。
 *
 * 基线缺陷（7aecb6a）：`/backup/snapshots` 只回 `snapshots`（只扫
 * backups/snapshots/<id>/snapshot.json），老 zip 在回滚列表不可见也无提示；
 * 拿 zip 名预约回滚只得到「快照 id 不合法」。加固后：响应 additive 带
 * `legacyZips:{count, items:[{name,bytes,at}]}`；rollback 拒绝并提示用面板第 01 节的
 * 「导入备份（zip）」或第 03 节该份整包的「用它恢复」；
 * 面板备份页显示提示（源码契约）。
 *
 * 跑法：node --test test/b19-backup-legacy-zips.test.js
 */

import { readClientSource } from './client-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { pendingRollback } from '../src/snapshot.js';

const noop = () => {};

function makeData(t, files = {}) {
  const data = mkdtempSync(join(tmpdir(), 'roost-legacy-zip-'));
  t.after(() => rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const base = { 'config.json': JSON.stringify({ server: { port: 17321 } }) };
  for (const [rel, content] of Object.entries({ ...base, ...files })) {
    const p = join(data, ...rel.split('/'));
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, content);
  }
  return data;
}

async function bootAt(t, data) {
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const cleanups = [];
  const routes = new Map();
  const log = () => noop;
  const ctx = {
    agents: { get: () => null, list: () => [], create: async () => ({ id: 'a', ctx: {} }) },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: () => noop },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
    config: {},
    logger: { info: log, warn: log, error: log, debug: log },
    effect: (cb) => {
      const off = typeof cb === 'function' ? cb() : null;
      if (typeof off === 'function') cleanups.push(off);
      return noop;
    },
    on: () => noop,
    dataDir: data,
    dir: data,
  };
  const host = await import(`../src/host.js?lz=${Date.now()}-${Math.random()}`);
  host.apply(ctx);
  t.after(() => {
    for (const c of cleanups) { try { c(); } catch { /* 忽略 */ } }
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
  });
  const call = async (path, method = 'GET', body = null) => {
    const res = {
      statusCode: 0, headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      end(s) { this.raw = s; try { this.body = JSON.parse(s); } catch { this.body = s; } },
    };
    const req = {
      method, url: path,
      headers: { host: '127.0.0.1:8931' },
      async *[Symbol.asyncIterator]() {
        if (body !== null && body !== undefined) yield JSON.stringify(body);
      },
    };
    const h = routes.get(path);
    assert.ok(h, `路由没注册：${path}`);
    await h(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    return res;
  };
  return { call, data };
}

const ZIP = 'dsh-roost-backup-20261217-030000.zip';

test('有老 zip + 合法快照：/backup/snapshots 返回 snapshots 与 legacyZips(count/name/bytes/at)', async (t) => {
  const data = makeData(t, { 'a.txt': 'A' });
  mkdirSync(join(data, 'backups'), { recursive: true });
  writeFileSync(join(data, 'backups', ZIP), 'PK-fake-zip-bytes-1234567890');
  const b = await bootAt(t, data);
  const snap = await b.call('/roost/api/backup/snapshot', 'POST', {});
  assert.equal(snap.statusCode, 200);
  assert.equal(snap.body.ok, true);

  const r = await b.call('/roost/api/backup/snapshots');
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.ok, true);
  assert.ok(Array.isArray(r.body.snapshots));
  assert.ok(r.body.snapshots.some((s) => s.id === snap.body.id), '快照清单仍正常');
  assert.equal(r.body.snapshots.some((s) => String(s.id).endsWith('.zip')), false, 'zip 不得混进快照列表');
  assert.equal(r.body.legacyZips.count, 1);
  assert.equal(r.body.legacyZips.items.length, 1);
  const it = r.body.legacyZips.items[0];
  assert.equal(it.name, ZIP);
  assert.ok(it.bytes > 0);
  assert.ok(it.at > 0);
  assert.deepEqual(Object.keys(it).sort(), ['at', 'bytes', 'name'], '只暴露 name/bytes/at');
});

test('没有老 zip：legacyZips.count=0 / items 空数组', async (t) => {
  const data = makeData(t, { 'a.txt': 'A' });
  const b = await bootAt(t, data);
  const r = await b.call('/roost/api/backup/snapshots');
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body.legacyZips, { count: 0, items: [] });
});

test('/backup/rollback 传 zip 名/不存在 id：仍拒绝 400、不建 pending，zip 名带明确提示', async (t) => {
  const data = makeData(t, { 'a.txt': 'A' });
  mkdirSync(join(data, 'backups'), { recursive: true });
  writeFileSync(join(data, 'backups', ZIP), 'PK-fake');
  const b = await bootAt(t, data);
  const byZip = await b.call('/roost/api/backup/rollback', 'POST', { snapshotId: ZIP });
  assert.equal(byZip.statusCode, 400);
  assert.equal(byZip.body.ok, false);
  assert.match(byZip.body.message, /旧版整包备份.*不在快照回滚列表.*导入备份（zip）.*用它恢复/);
  assert.equal(pendingRollback(data), null, '不得建 pending');

  const unknown = await b.call('/roost/api/backup/rollback', 'POST', { snapshotId: 'manual-20261217-030000-deadbeef' });
  assert.equal(unknown.statusCode, 400);
  assert.equal(unknown.body.ok, false);
  assert.equal(pendingRollback(data), null);
});

test('源码/文档契约：面板代码有旧 zip 提示、手册说明老 zip 与快照回滚区别', () => {
  const client = readClientSource('client-src/client.ts');
  assert.match(client, /legacyZips/);
  assert.match(client, /旧版整包备份（backups\/\*\.zip）.*不在快照回滚列表.*导入备份（zip）.*用它恢复/);
  /** 守卫：提示里提到的按钮名在 BackupTab 源码里确实存在（不能指向不存在的控件） */
  assert.ok(client.includes("'导入备份（zip）'"), 'BackupTab 缺「导入备份（zip）」按钮');
  assert.ok(client.includes("'用它恢复'"), 'BackupTab 缺「用它恢复」按钮');
  const manual = fs.readFileSync(new URL('../docs/USER-MANUAL.md', import.meta.url), 'utf8');
  assert.match(manual, /backups\/\*\.zip/);
  assert.match(manual, /不在.*历史快照回滚列表/);
  const host = fs.readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.match(host, /legacyZips:\s*\{\s*count:\s*legacyItems\.length/);
});
