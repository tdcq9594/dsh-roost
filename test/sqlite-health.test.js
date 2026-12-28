/**
 * 119 · U13 SQLite 结构自检（只读断言 + 只告警，绝不建表/ALTER/抛错）。
 *
 * 覆盖 103 §Q5 / §4.3 / §6 F：
 *   · 健康库（journal + graph）→ ok:true；
 *   · 无库目录 → ok:true, dbs:[] 且不创建任何文件；
 *   · journal 缺可自愈列 → missingColumns + autoFixable:true（且自检不 ALTER；
 *     随后 createJournal 打开走既有补列后复检 ok:true）；
 *   · 缺不可自愈列 / 缺表 / 缺 journal_fts / 类型异常 → needsManual:true；
 *   · graph 四表关键列、缺表、缺列、edge_alive 索引缺失仅 warn 不阻断；
 *   · 损坏文件 → ok:false needsManual:true 不抛，另一个库继续检查；
 *   · 只读证明：检查前后主库 sha256/大小不变、DELETE 模式库不新增 -wal/-shm；
 *   · 注入打开器（存在才打开、抛错被吞）；
 *   · host 集成：正常启动 schemaHealth:null；恢复路径触发后非 null 且 ok 正确；
 *     old-schema 恢复 → ok:false + 启动 warn；产物源码切片。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkStorageSchemas } from '../src/sqlite-health.js';
import { createJournal } from '../src/journal.js';
import { createGraph } from '../src/graph.js';
import { createBackup, stageRestore } from '../src/backup.js';

const sqlite = process.getBuiltinModule?.('node:sqlite');
const skip = sqlite?.DatabaseSync ? false : '当前 Node 没有 node:sqlite';

function temp(t, prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return d;
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const withRaw = (file, fn) => {
  const db = new sqlite.DatabaseSync(file);
  try { return fn(db); } finally { db.close(); }
};

/** 用真 store 建健康 journal.sqlite（含 WAL checkpoint 后的完整 schema） */
function seedJournal(dir) {
  const file = join(dir, 'journal.sqlite');
  const j = createJournal({ file });
  j.add({ id: 'r1', at: Date.now(), chatId: 'g1', sender: 'u1', kind: 'chat', text: 'hello' });
  j.close();
  return file;
}

/** 用真 store 建健康 graph.sqlite（四表 + edge_alive 索引） */
function seedGraph(dir) {
  const file = join(dir, 'graph.sqlite');
  const g = createGraph({ file });
  g.addEpisode({ at: Date.now(), chatId: 'g1', text: 'ep-one' });
  g.close();
  return file;
}

const JOURNAL_COL_DEFS = [
  ['id', 'TEXT PRIMARY KEY'],
  ['at', 'INTEGER NOT NULL'],
  ['day', 'TEXT NOT NULL'],
  ['chat_id', "TEXT NOT NULL DEFAULT ''"],
  ['sender', "TEXT NOT NULL DEFAULT ''"],
  ['role', "TEXT NOT NULL DEFAULT 'user'"],
  ['text', 'TEXT NOT NULL'],
  ['level', "TEXT NOT NULL DEFAULT 'normal'"],
  ['kind', "TEXT NOT NULL DEFAULT 'chat'"],
  ['digest', 'TEXT'],
  ['keep_until', 'INTEGER NOT NULL DEFAULT 0'],
  ['accessed', 'INTEGER NOT NULL DEFAULT 0'],
  ['last_access', 'INTEGER NOT NULL DEFAULT 0'],
  ['vec', 'BLOB'],
  ['vec_model', "TEXT NOT NULL DEFAULT ''"],
  ['event_ids', 'TEXT'],
  ['evidence', 'TEXT'],
  ['invalid_at', 'INTEGER NOT NULL DEFAULT 0'],
  ['superseded_by', "TEXT NOT NULL DEFAULT ''"],
  ['status', "TEXT NOT NULL DEFAULT ''"],
];

/** 直接 SQL 造 journal 库（可删列 / 改列类型），用于缺列、老库、类型异常夹具 */
function makeRawJournal(file, { omit = [], typeOverride = {}, fts = true } = {}) {
  withRaw(file, (db) => {
    const defs = JOURNAL_COL_DEFS
      .filter(([name]) => !omit.includes(name))
      .map(([name, def]) => {
        let d = def;
        if (typeOverride[name]) d = d.replace(/^(TEXT|INTEGER|BLOB)/, typeOverride[name]);
        return `${name} ${d}`;
      })
      .join(',\n');
    db.exec(`CREATE TABLE journal (${defs})`);
    if (fts) db.exec("CREATE VIRTUAL TABLE journal_fts USING fts5(jid UNINDEXED, tok, tokenize='unicode61')");
  });
}

/* ---------------- 模块层 ---------------- */

test('H1 健康库：journal+graph 按现 schema 建 → ok:true，无缺表缺列', { skip }, (t) => {
  const dir = temp(t, 'roost-sh-h1-');
  seedJournal(dir);
  seedGraph(dir);
  const r = checkStorageSchemas(dir, { now: '2026-12-17T00:00:00.000Z' });
  assert.equal(r.ok, true);
  assert.equal(r.checkedAt, '2026-12-17T00:00:00.000Z');
  assert.equal(r.dbs.length, 2);
  const byFile = Object.fromEntries(r.dbs.map((d) => [d.file, d]));
  for (const name of ['journal.sqlite', 'graph.sqlite']) {
    assert.ok(byFile[name], `应检查 ${name}`);
    assert.equal(byFile[name].ok, true);
    assert.deepEqual(byFile[name].missingTables, []);
    assert.deepEqual(byFile[name].missingColumns, []);
    assert.equal(byFile[name].autoFixable, false);
    assert.equal(byFile[name].needsManual, false);
    assert.equal(byFile[name].message, '结构正常');
  }
});

test('H2 无库目录：跳过两个库不报错，ok:true dbs:[]，且不创建任何文件', { skip }, (t) => {
  const dir = temp(t, 'roost-sh-h2-');
  const r = checkStorageSchemas(dir);
  assert.equal(r.ok, true);
  assert.deepEqual(r.dbs, []);
  assert.deepEqual(readdirSync(dir), [], '不得打开/创建任何库或 -wal/-shm');
  assert.equal(existsSync(join(dir, 'journal.sqlite')), false);
  assert.equal(existsSync(join(dir, 'graph.sqlite')), false);
});

test('H3 journal 缺可自愈列：missingColumns 列出 + autoFixable:true，自检不 ALTER；createJournal 补列后复检 ok:true', { skip }, (t) => {
  const dir = temp(t, 'roost-sh-h3-');
  const file = join(dir, 'journal.sqlite');
  const FIXABLE = ['vec_model', 'event_ids', 'evidence', 'invalid_at', 'superseded_by', 'status'];
  makeRawJournal(file, { omit: FIXABLE });

  const before = sha256(file);
  const r = checkStorageSchemas(dir);
  assert.equal(r.ok, false);
  const d = r.dbs.find((x) => x.file === 'journal.sqlite');
  assert.ok(d);
  assert.equal(d.ok, false);
  assert.deepEqual(d.missingTables, []);
  assert.deepEqual(d.missingColumns, FIXABLE.map((c) => `journal.${c}`));
  assert.equal(d.autoFixable, true);
  assert.equal(d.needsManual, false);
  assert.match(d.message, /缺列/);
  assert.match(d.message, /自动补列/);
  assert.equal(sha256(file), before, '自检不得 ALTER/写库');
  withRaw(file, (db) => {
    const cols = db.prepare('PRAGMA table_info(journal)').all().map((c) => String(c.name));
    assert.equal(cols.includes('status'), false, '自检后列仍未补（留给 open() 的增量补列）');
  });

  /** 随后按正常路径打开：journal.ts 的 open() 会 ALTER 补列 */
  const j = createJournal({ file });
  j.add({ id: 'r2', at: Date.now(), chatId: 'g1', sender: 'u1', kind: 'chat', text: 'after-fix' });
  j.close();
  const r2 = checkStorageSchemas(dir);
  assert.equal(r2.ok, true, `既有 open() 补列后应通过：${JSON.stringify(r2)}`);
  assert.equal(r2.dbs[0].missingColumns.length, 0);
});

test('H4 journal 缺不可自愈列：missingColumns 列出 + needsManual:true，autoFixable:false', { skip }, (t) => {
  const dir = temp(t, 'roost-sh-h4-');
  makeRawJournal(join(dir, 'journal.sqlite'), { omit: ['text'] });
  const r = checkStorageSchemas(dir);
  assert.equal(r.ok, false);
  const d = r.dbs[0];
  assert.equal(d.file, 'journal.sqlite');
  assert.deepEqual(d.missingColumns, ['journal.text']);
  assert.equal(d.autoFixable, false);
  assert.equal(d.needsManual, true);
  assert.match(d.message, /需人工处理/);
});

test('H5 journal 表缺失：missingTables 列出 + needsManual:true，不自动建表', { skip }, (t) => {
  const dir = temp(t, 'roost-sh-h5-');
  const file = join(dir, 'journal.sqlite');
  withRaw(file, (db) => db.exec('CREATE TABLE other (x INTEGER)'));
  const r = checkStorageSchemas(dir);
  assert.equal(r.ok, false);
  const d = r.dbs[0];
  assert.equal(d.ok, false);
  assert.deepEqual(d.missingTables, ['journal', 'journal_fts']);
  assert.equal(d.autoFixable, false);
  assert.equal(d.needsManual, true);
  assert.match(d.message, /缺表/);
  withRaw(file, (db) => {
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((x) => String(x.name));
    assert.deepEqual(names, ['other'], '自检不得 CREATE TABLE 建空表');
  });
});

test('H6 journal_fts 虚表缺失：missingTables 含 journal_fts + needsManual:true', { skip }, (t) => {
  const dir = temp(t, 'roost-sh-h6-');
  makeRawJournal(join(dir, 'journal.sqlite'), { fts: false });
  const r = checkStorageSchemas(dir);
  assert.equal(r.ok, false);
  const d = r.dbs[0];
  assert.deepEqual(d.missingTables, ['journal_fts']);
  assert.equal(d.needsManual, true);
});

test('H7 graph 四表关键列齐全 → ok:true（含 entity 可选 hits/last_hit 不要求）', { skip }, (t) => {
  const dir = temp(t, 'roost-sh-h7-');
  seedGraph(dir);
  const r = checkStorageSchemas(dir);
  assert.equal(r.ok, true);
  const d = r.dbs.find((x) => x.file === 'graph.sqlite');
  assert.ok(d);
  assert.equal(d.ok, true);
  assert.deepEqual(d.missingTables, []);
  assert.deepEqual(d.missingColumns, []);
  assert.equal(d.needsManual, false);
});

test('H8 graph 缺表：missingTables 列出 + needsManual:true，不自动建表', { skip }, (t) => {
  const dir = temp(t, 'roost-sh-h8-');
  const file = seedGraph(dir);
  withRaw(file, (db) => db.exec('DROP TABLE episode'));
  const r = checkStorageSchemas(dir);
  assert.equal(r.ok, false);
  const d = r.dbs[0];
  assert.deepEqual(d.missingTables, ['episode']);
  assert.equal(d.needsManual, true);
  assert.equal(d.autoFixable, false);
  withRaw(file, (db) => {
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((x) => String(x.name));
    assert.equal(names.includes('episode'), false, '不得自动重建空表');
  });
});

test('H9 graph 缺关键列：missingColumns 列出 + needsManual:true', { skip }, (t) => {
  const dir = temp(t, 'roost-sh-h9-');
  const file = seedGraph(dir);
  withRaw(file, (db) => db.exec('ALTER TABLE edge DROP COLUMN episode_id'));
  const r = checkStorageSchemas(dir);
  assert.equal(r.ok, false);
  const d = r.dbs[0];
  assert.deepEqual(d.missingColumns, ['edge.episode_id']);
  assert.equal(d.needsManual, true);
});

test('H10 graph 缺 edge_alive 索引：只作 warn 不阻断（ok 仍 true）', { skip }, (t) => {
  const dir = temp(t, 'roost-sh-h10-');
  const file = seedGraph(dir);
  withRaw(file, (db) => db.exec('DROP INDEX edge_alive'));
  const r = checkStorageSchemas(dir);
  assert.equal(r.ok, true);
  const d = r.dbs[0];
  assert.equal(d.ok, true);
  assert.equal(d.needsManual, false);
  assert.match(d.message, /edge_alive/);
});

test('H11 损坏文件：ok:false needsManual:true 不抛，另一个库继续检查，垃圾字节不被改写', { skip }, (t) => {
  const dir = temp(t, 'roost-sh-h11-');
  const bad = join(dir, 'journal.sqlite');
  const garbage = Buffer.from('this is definitely not a sqlite database file\n'.repeat(8), 'utf8');
  writeFileSync(bad, garbage);
  seedGraph(dir);
  let r;
  assert.doesNotThrow(() => { r = checkStorageSchemas(dir); });
  assert.equal(r.ok, false);
  const j = r.dbs.find((x) => x.file === 'journal.sqlite');
  const g = r.dbs.find((x) => x.file === 'graph.sqlite');
  assert.equal(j.ok, false);
  assert.equal(j.needsManual, true);
  assert.match(j.message, /损坏|无法读取/);
  assert.equal(g.ok, true, '一个库损坏不得影响另一个库继续检查');
  assert.deepEqual(readFileSync(bad), garbage, '损坏文件内容不得被改写');
});

test('H12 零字节 journal.sqlite：当空库处理（缺表 needsManual），不抛', { skip }, (t) => {
  const dir = temp(t, 'roost-sh-h12-');
  const file = join(dir, 'journal.sqlite');
  writeFileSync(file, '');
  let r;
  assert.doesNotThrow(() => { r = checkStorageSchemas(dir); });
  assert.equal(r.ok, false);
  const d = r.dbs[0];
  assert.equal(d.ok, false);
  assert.equal(d.needsManual, true);
  assert.deepEqual(d.missingTables, ['journal', 'journal_fts']);
});

test('H13 列类型异常：journal.at 声明为 TEXT → ok:false needsManual:true 且 message 指明类型', { skip }, (t) => {
  const dir = temp(t, 'roost-sh-h13-');
  makeRawJournal(join(dir, 'journal.sqlite'), { typeOverride: { at: 'TEXT' } });
  const r = checkStorageSchemas(dir);
  assert.equal(r.ok, false);
  const d = r.dbs[0];
  assert.equal(d.ok, false);
  assert.equal(d.needsManual, true);
  assert.match(d.message, /列类型异常/);
  assert.match(d.message, /journal\.at/);
});

test('H14 只读证明：检查前后主库 sha256/大小不变；DELETE 模式库不新增 -wal/-shm', { skip }, (t) => {
  const dir = temp(t, 'roost-sh-h14-');
  const jf = seedJournal(dir);
  const gf = seedGraph(dir);
  /** 切成 DELETE 模式并关连接，确保这次只读打开本身不产生 WAL 侧车，能硬断言零新增文件 */
  withRaw(jf, (db) => db.exec('PRAGMA journal_mode=DELETE'));
  withRaw(gf, (db) => db.exec('PRAGMA journal_mode=DELETE'));
  const beforeList = readdirSync(dir).sort();
  const before = {
    journal: { sha: sha256(jf), size: statSync(jf).size },
    graph: { sha: sha256(gf), size: statSync(gf).size },
  };
  const r = checkStorageSchemas(dir);
  assert.equal(r.ok, true);
  assert.deepEqual(readdirSync(dir).sort(), beforeList, '只读检查不得产生新文件（含 -wal/-shm）');
  assert.equal(sha256(jf), before.journal.sha, 'journal.sqlite 内容不得变化');
  assert.equal(statSync(jf).size, before.journal.size);
  assert.equal(sha256(gf), before.graph.sha, 'graph.sqlite 内容不得变化');
  assert.equal(statSync(gf).size, before.graph.size);
});

test('H15 注入打开器：只对存在的库调用且带只读选项；打开器抛错被吞成 needsManual', { skip }, (t) => {
  const dir = temp(t, 'roost-sh-h15-');
  seedJournal(dir);
  const calls = [];
  const r = checkStorageSchemas(dir, {
    openDb: (file, opts) => {
      calls.push({ file, opts });
      return new sqlite.DatabaseSync(file, { readOnly: true });
    },
  });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1, '只打开存在的 journal.sqlite，不打开不存在的 graph.sqlite');
  assert.match(calls[0].file, /journal\.sqlite$/);
  assert.equal(calls[0].opts.readonly, true);

  const calls2 = [];
  const empty = temp(t, 'roost-sh-h15b-');
  const r2 = checkStorageSchemas(empty, { openDb: (f, o) => { calls2.push(f); return new sqlite.DatabaseSync(f, { readOnly: true }); } });
  assert.equal(r2.ok, true);
  assert.equal(calls2.length, 0, '不存在的库不调用打开器');

  const r3 = checkStorageSchemas(dir, { openDb: () => { throw new Error('boom-open'); } });
  assert.equal(r3.ok, false);
  assert.equal(r3.dbs[0].ok, false);
  assert.equal(r3.dbs[0].needsManual, true);
  assert.match(r3.dbs[0].message, /boom-open/);
});

/* ---------------- host 集成 ---------------- */

const noop = () => () => {};

/** 与 backup-visible.test.js 同源的假宿主；prepare(data, dir) 在 apply 之前布置数据目录 */
async function bootHost(t, prepare) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-sh-boot-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  writeFileSync(join(data, 'config.json'), JSON.stringify({ server: { port: 17321 } }), 'utf8');
  if (prepare) await prepare(data, dir);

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
    dir,
  };
  const host = await import(`../src/host.js?sh=${Date.now()}-${Math.random()}`);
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
  return { data, logs, call, status: () => call('/roost/api/backup/status') };
}

test('H16 host 正常启动：/backup/status.schemaHealth 为 null，不触发自检 warn', async (t) => {
  const b = await bootHost(t);
  const r = await b.status();
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.schemaHealth, null, '未触发恢复时必须是 null');
  assert.equal(r.body.lastFailure, null);
  assert.equal(r.body.authReset, null);
  assert.ok(
    !b.logs.some((x) => x.text.includes('数据库结构自检')),
    `正常启动不应触发自检/warn：${JSON.stringify(b.logs)}`,
  );
});

test('H17 host 恢复路径触发：换上含健康 journal+graph 的备份后 schemaHealth 非 null 且 ok:true', async (t) => {
  const b = await bootHost(t, (data, dir) => {
    const src = join(dir, 'src');
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'config.json'), JSON.stringify({ server: { port: 17321 } }), 'utf8');
    seedJournal(src);
    seedGraph(src);
    const out = join(dir, 'out');
    const zip = createBackup({ root: src, out, now: new Date('2026-12-17T03:00:00.000Z') }).file;
    const st = stageRestore({ zip, root: data });
    assert.equal(st.ok, true, `暂存要成功：${JSON.stringify(st)}`);
  });
  const r = await b.status();
  assert.equal(r.statusCode, 200);
  assert.ok(r.body.schemaHealth, '恢复后应触发自检并返回结果');
  assert.equal(typeof r.body.schemaHealth.checkedAt, 'string');
  assert.equal(r.body.schemaHealth.ok, true, `健康备份恢复后应 ok:true：${JSON.stringify(r.body.schemaHealth)}`);
  const files = r.body.schemaHealth.dbs.map((d) => d.file).sort();
  assert.deepEqual(files, ['graph.sqlite', 'journal.sqlite']);
  assert.ok(r.body.schemaHealth.dbs.every((d) => d.ok === true));
  assert.ok(!b.logs.some((x) => x.level === 'warn' && x.text.includes('恢复后数据库结构自检异常')));
});

test('H18 host 恢复老 schema 库：schemaHealth.ok:false（autoFixable）且启动 warn 含库名/缺什么/是否需人工', async (t) => {
  const b = await bootHost(t, (data, dir) => {
    const src = join(dir, 'src');
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'config.json'), JSON.stringify({ server: { port: 17321 } }), 'utf8');
    makeRawJournal(join(src, 'journal.sqlite'), {
      omit: ['vec_model', 'event_ids', 'evidence', 'invalid_at', 'superseded_by', 'status'],
    });
    const out = join(dir, 'out');
    const zip = createBackup({ root: src, out, now: new Date('2026-12-17T03:00:00.000Z') }).file;
    const st = stageRestore({ zip, root: data });
    assert.equal(st.ok, true, `暂存要成功：${JSON.stringify(st)}`);
  });
  const r = await b.status();
  assert.equal(r.statusCode, 200);
  assert.ok(r.body.schemaHealth);
  assert.equal(r.body.schemaHealth.ok, false);
  const d = r.body.schemaHealth.dbs.find((x) => x.file === 'journal.sqlite');
  assert.ok(d);
  assert.equal(d.autoFixable, true);
  assert.equal(d.needsManual, false);
  assert.equal(d.missingColumns.length, 6);
  const warned = b.logs.filter((x) => x.level === 'warn' && x.text.includes('恢复后数据库结构自检异常'));
  assert.equal(warned.length, 1, `应恰好 warn 一条（不刷屏）：${JSON.stringify(b.logs)}`);
  assert.match(warned[0].text, /journal\.sqlite/);
  assert.match(warned[0].text, /缺列/);
  assert.match(warned[0].text, /自动补列/);
});

test('H19 产物接线：src/host.js 导入 checkStorageSchemas、在 loadConfig() 前触发、status 返回 schemaHealth', () => {
  const host = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');
  assert.match(
    host,
    /import\s*\{[^}]*\bcheckStorageSchemas\b[^}]*\}\s*from\s*'\.\/sqlite-health\.js'/,
    'src/host.js 要从 ./sqlite-health.js 导入 checkStorageSchemas',
  );
  assert.ok(host.includes('checkStorageSchemas(dataDir())'), '恢复路径要调用 checkStorageSchemas(dataDir())');
  assert.ok(host.includes('schemaHealth'), '/backup/status 要返回 schemaHealth');
  assert.ok(host.includes('lastFailure: failedRestore(dataDir())'), '既有 lastFailure 字段必须保留');
  assert.ok(host.includes('恢复后数据库结构自检异常'), '启动 warn 文案要存在');

  const atCheck = host.indexOf('checkStorageSchemas(dataDir())');
  const atLoad = host.indexOf('let cfg = loadConfig()');
  assert.ok(atLoad > 0, '前置：应能找到 let cfg = loadConfig()');
  assert.ok(atCheck > 0 && atCheck < atLoad, '结构自检必须在 loadConfig() 之前（恢复后、store 打开前）');
  assert.ok(host.includes('restoreRecovered || Number(restoreApplied?.applied) > 0'), '仅在恢复/回滚路径触发，正常启动不触发');
});
