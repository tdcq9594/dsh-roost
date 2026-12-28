/**
 * 111 · U12 批 1：恢复后清理授权回退面（H-P0-2 / D1 五项 / D2 api-clients 降 scope）。
 *
 * 全部临时目录；对应 §6 B 的 6 类场景：五项映射落盘、敏感 scope 不再生效且原记录
 * 留底可查、缺 capabilities 仍全清、损坏/空 config 不崩、status/ack 路由与启动
 * warn、secrets 不进包也不被清。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as backup from '../src/backup.js';
import { DEFAULTS } from '../src/config.js';
import { EXT_DEFAULT_SCOPES } from '../src/ext-registry.js';

const {
  applyPendingRestore, createBackup, sanitizeRestoredAuth, shouldSkip, stageRestore,
} = backup;
const fixedNow = new Date('2026-12-17T03:00:00.000Z');

function temp(t, prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return d;
}

const read = (p) => readFileSync(p, 'utf8');
const readJson = (p) => JSON.parse(read(p));
const noop = () => () => {};

async function bootWithMarker(t, marker) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-ak-boot-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const cleanups = [];
  const logs = [];
  writeFileSync(join(data, 'config.json'), JSON.stringify({ server: { port: 17321 } }), 'utf8');
  if (marker) writeFileSync(join(data, '.restore-auth-reset.json'), JSON.stringify(marker, null, 2), 'utf8');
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
    dir,
  };
  const host = await import(`../src/host.js?ak=${Date.now()}-${Math.random()}`);
  host.apply(ctx);
  t.after(() => {
    for (const c of cleanups) { try { c(); } catch {} }
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const call = async (path, method = 'GET') => {
    const res = {
      statusCode: 0, headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      end(s) { this.body = JSON.parse(s); },
    };
    const req = {
      method, url: path, headers: { host: '127.0.0.1:8931' },
      async *[Symbol.asyncIterator]() {},
    };
    const h = routes.get(path);
    assert.ok(h, `路由没注册：${path}`);
    await h(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    return res;
  };
  return { data, logs, call };
}

const AUTH_ITEMS = [
  { file: 'config.json', field: 'ownerAliases', action: 'cleared' },
  { file: 'config.json', field: 'permissions', action: 'reset-default' },
  { file: 'capabilities.json', action: 'quarantined' },
  { file: 'api-clients.json', action: 'scopes-reset-to-default' },
  { file: 'persona-ownership.json', action: 'quarantined' },
];

function makeBackup(t, srcFiles, now = fixedNow) {
  const src = temp(t, 'roost-ak-src-');
  const out = temp(t, 'roost-ak-out-');
  for (const [rel, content] of Object.entries(srcFiles)) {
    const p = join(src, ...rel.split('/'));
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, content);
  }
  const exp = createBackup({ root: src, out, now, version: '1.4.13' });
  return { src, out, zip: exp.file };
}

test('A1 恢复成功：五项授权清理全部落盘，api-clients 降 scope 保留记录', (t) => {
  const root = temp(t, 'roost-ak-root-');
  writeFileSync(join(root, 'config.json'), JSON.stringify({ server: { port: 17321 }, mark: 'OLD' }));
  const srcConfig = {
    server: { port: 17321 },
    mark: 'NEW',
    ownerAliases: ['owner-x'],
    permissions: { owner: 'all', admin: 'all', member: 'all', unknown: 'all' },
    persona: { current: 'default', scope: { enabled: true } },
  };
  const srcClients = {
    clients: [
      { id: 'ext:a', hash: 'h1', extId: 'a', enabled: true, scopes: ['say:write', 'config:write'] },
      { id: 'ext:b', hash: 'h2', extId: 'b', enabled: false, scopes: ['group:write', 'memory:write'] },
    ],
  };
  const { zip } = makeBackup(t, {
    'config.json': JSON.stringify(srcConfig),
    'capabilities.json': JSON.stringify({ mode: 'strict', forceDeny: ['shell'] }),
    'api-clients.json': JSON.stringify(srcClients),
    'persona-ownership.json': JSON.stringify({ mode: 'shared' }),
    'f1.txt': 'NEW-1',
  });
  stageRestore({ zip, root });
  const now = 1700000020000;
  const r = applyPendingRestore({ root, now });
  assert.ok(r.applied >= 4);

  const cfg = readJson(join(root, 'config.json'));
  assert.deepEqual(cfg.ownerAliases, [], 'ownerAliases 要清空');
  assert.deepEqual(cfg.permissions, DEFAULTS.permissions, 'permissions 回 DEFAULTS');
  assert.equal(cfg.persona.scope.enabled, false, 'persona.scope.enabled 要关');
  assert.equal(cfg.mark, 'NEW', '其余恢复内容保持');

  assert.equal(existsSync(join(root, 'capabilities.json')), false, 'active capabilities 要消失');
  assert.equal(existsSync(join(root, 'persona-ownership.json')), false, 'active persona-ownership 要消失');

  const marker = readJson(join(root, '.restore-auth-reset.json'));
  assert.equal(marker.at, now);
  assert.deepEqual(marker.items, AUTH_ITEMS, '固定列出 5 项');
  assert.equal(marker.quarantinedDir, `backups/pre-restore-auth-${now}`);
  const qdir = join(root, 'backups', `pre-restore-auth-${now}`);
  assert.ok(existsSync(join(qdir, 'capabilities.json')));
  assert.equal(readJson(join(qdir, 'capabilities.json')).mode, 'strict');
  assert.equal(readJson(join(qdir, 'persona-ownership.json')).mode, 'shared');

  const clients = readJson(join(root, 'api-clients.json')).clients;
  assert.equal(clients.length, 2, '记录不能删');
  for (const c of clients) {
    assert.deepEqual(c.scopes, [...EXT_DEFAULT_SCOPES], 'scopes 降回默认');
    assert.ok(typeof c.authResetAt === 'string' && c.authResetAt.length > 0, '要标 authResetAt');
  }
  assert.equal(clients[0].id, 'ext:a');
  assert.equal(clients[0].hash, 'h1');
  assert.equal(clients[0].extId, 'a');
  assert.equal(clients[0].enabled, true);
  assert.equal(clients[1].enabled, false, 'enabled 保持');
  assert.ok(!read(join(root, 'api-clients.json')).includes('say:write'), '敏感 scope 不进 active');
  assert.ok(read(join(qdir, 'api-clients.json')).includes('say:write'), '原记录留底可查');
});

test('A2 备份里没有 capabilities.json 但当前有 → 仍全清并隔离', (t) => {
  const root = temp(t, 'roost-ak-root-');
  writeFileSync(join(root, 'config.json'), JSON.stringify({ mark: 'OLD' }));
  writeFileSync(join(root, 'capabilities.json'), JSON.stringify({ oldPolicy: true }));
  writeFileSync(join(root, 'persona-ownership.json'), JSON.stringify({ mode: 'per-chat' }));
  const { zip } = makeBackup(t, {
    'config.json': JSON.stringify({ server: { port: 17321 }, mark: 'NEW' }),
    'f1.txt': 'NEW-1',
  });
  stageRestore({ zip, root });
  const now = 1700000021000;
  applyPendingRestore({ root, now });
  assert.equal(existsSync(join(root, 'capabilities.json')), false);
  assert.equal(existsSync(join(root, 'persona-ownership.json')), false);
  const marker = readJson(join(root, '.restore-auth-reset.json'));
  assert.equal(marker.items.length, 5);
  assert.deepEqual(marker.items, AUTH_ITEMS);
  const qdir = join(root, marker.quarantinedDir);
  assert.equal(readJson(join(qdir, 'capabilities.json')).oldPolicy, true);
  assert.equal(readJson(join(qdir, 'persona-ownership.json')).mode, 'per-chat');
});

test('A3 损坏/空 config 不崩：补默认字段，标记仍 5 项', (t) => {
  const bad = temp(t, 'roost-ak-bad-');
  writeFileSync(join(bad, 'config.json'), '{not json at all');
  assert.doesNotThrow(() => sanitizeRestoredAuth(bad, { now: 1700000022000 }));
  const c1 = readJson(join(bad, 'config.json'));
  assert.deepEqual(c1.ownerAliases, []);
  assert.deepEqual(c1.permissions, DEFAULTS.permissions);
  assert.equal(c1.persona.scope.enabled, false);
  const m1 = readJson(join(bad, '.restore-auth-reset.json'));
  assert.equal(m1.at, 1700000022000);
  assert.deepEqual(m1.items, AUTH_ITEMS);
  assert.equal(m1.quarantinedDir, null, '没有可隔离文件时不建空目录');

  const empty = temp(t, 'roost-ak-empty-');
  writeFileSync(join(empty, 'config.json'), '{}');
  assert.doesNotThrow(() => sanitizeRestoredAuth(empty, { keep: join(empty, 'backups', 'pre-restore-1700000022001') }));
  const c2 = readJson(join(empty, 'config.json'));
  assert.deepEqual(c2.ownerAliases, []);
  assert.deepEqual(c2.permissions, DEFAULTS.permissions);
  assert.equal(c2.persona.scope.enabled, false);
  const m2 = readJson(join(empty, '.restore-auth-reset.json'));
  assert.equal(m2.at, 1700000022001, '未传 now 时沿用 keep 的时间戳');
});

test('A4 /backup/status 返回 authReset，POST /backup/ack-auth-reset 清掉；启动 warn 一条', async (t) => {
  const marker = { at: 1700000023000, items: AUTH_ITEMS, quarantinedDir: 'backups/pre-restore-auth-1700000023000' };
  const b = await bootWithMarker(t, marker);
  const r1 = await b.call('/roost/api/backup/status');
  assert.equal(r1.statusCode, 200);
  assert.equal(r1.body.ok, true);
  assert.deepEqual(r1.body.authReset, marker, 'authReset 原样返回');
  const warned = b.logs.filter((x) => x.level === 'warn' && x.text.includes('已重置授权'));
  assert.equal(warned.length, 1, `启动要恰好 warn 一条授权提醒，实际：${JSON.stringify(b.logs)}`);
  assert.match(warned[0].text, /5 项/);

  const ackGet = await b.call('/roost/api/backup/ack-auth-reset', 'GET');
  assert.equal(ackGet.statusCode, 405);
  const ack = await b.call('/roost/api/backup/ack-auth-reset', 'POST');
  assert.equal(ack.statusCode, 200);
  assert.deepEqual(ack.body, { ok: true });
  assert.equal(existsSync(join(b.data, '.restore-auth-reset.json')), false);
  const r2 = await b.call('/roost/api/backup/status');
  assert.equal(r2.body.authReset, null, 'ack 后 authReset 变 null');
  assert.deepEqual(r2.body.lastFailure, null);
});

test('A5 secrets 不进包也不被清理；新增标记文件全部 shouldSkip', (t) => {
  const root = temp(t, 'roost-ak-sec-');
  writeFileSync(join(root, 'config.json'), '{}');
  mkdirSync(join(root, 'secrets'));
  writeFileSync(join(root, 'secrets', 'ext.json'), JSON.stringify({ token: 'TOPSECRET' }));
  const out = temp(t, 'roost-ak-out-');
  const exp = createBackup({ root, out, now: fixedNow });
  assert.equal(exp.files, 1, 'secrets 不进包');
  for (const rel of [
    'secrets/ext.json', '.restore-journal.json', '.restore-auth-reset.json',
    '.rollback-pending.json', '.rollback-journal.json', '.rollback-stage/x',
    '.restore-failed.json', '.restore-pending.json',
  ]) {
    assert.equal(shouldSkip(rel), true, `shouldSkip 应跳过 ${rel}`);
  }
  sanitizeRestoredAuth(root, { now: 1700000024000 });
  assert.equal(read(join(root, 'secrets', 'ext.json')).includes('TOPSECRET'), true, 'secrets 不被清');
  assert.equal(readJson(join(root, '.restore-auth-reset.json')).items.length, 5);
});

test('A6 api-clients 损坏 JSON 不崩且保留原样，items 仍列 5 项', (t) => {
  const root = temp(t, 'roost-ak-corrupt-');
  writeFileSync(join(root, 'config.json'), '{}');
  writeFileSync(join(root, 'api-clients.json'), '{broken json');
  assert.doesNotThrow(() => sanitizeRestoredAuth(root, { now: 1700000025000 }));
  assert.equal(read(join(root, 'api-clients.json')), '{broken json', '坏文件不强行改写');
  const marker = readJson(join(root, '.restore-auth-reset.json'));
  assert.deepEqual(marker.items, AUTH_ITEMS);
});
