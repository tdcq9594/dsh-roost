// 031 · 数据库只读面板：模块层（db-readonly.ts）+ 路由层（/db/*）。
//
// 两层都测，理由和 `routes.test.js` 一样：纯函数绿了不代表接上了路由。
// 这里不打真端口——`ctx.effect` 里那条「收消息服务」会被跳过，只跑面板接口。
//
// 只读这件事必须**用真库验**：`readOnly: true` 到底挡不挡得住写，只有让 SQLite
// 自己拒绝才算数（看一眼代码里的 `readOnly` 字样不算验证）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  openReadOnly, sqliteAvailable, listTables, queryRows, countRows,
  readRow, exportRows, toCsv, normalizeQuery, JOURNAL_COLUMNS, ALLOWED_TABLES,
} from '../src/db-readonly.js';

const sqlite = process.getBuiltinModule?.('node:sqlite');
/** 老 Node（22.0~22.4）没有 node:sqlite：整组跳过，而不是假装通过 */
const skip = sqlite && sqliteAvailable() ? false : '当前 Node 没有 node:sqlite';

/** 不让任何一条路由真去连外网（宿主 import 时可能碰 fetch） */
process.env.ROOST_NO_OPEN = '1';
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

const at = (y, m, d, hh = 10) => new Date(y, m - 1, d, hh, 0, 0, 0).getTime();
const LONG = '长'.repeat(300);

/**
 * 一份固定夹具：四条正常行 + 一条超长正文（测 200 字截断）。
 *
 * `day` 由 `journal.add` 从 `at` 推出来（本地日期），所以这里只给 `at`。
 */
const ROWS = [
  { id: 'r1', at: at(2026, 12, 1), chatId: 'g1', sender: 'u1', kind: 'chat', text: 'alpha 第一天' },
  { id: 'r2', at: at(2026, 12, 2), chatId: 'g1', sender: 'u1', kind: 'chat', text: 'beta 第二天' },
  { id: 'r3', at: at(2026, 12, 2, 11), chatId: 'g2', sender: 'u2', kind: 'chat', text: 'gamma 也是第二天' },
  { id: 'r4', at: at(2026, 12, 3), chatId: 'g1', sender: 'u1', kind: 'digest', text: 'delta 摘要' },
  { id: 'r5', at: at(2026, 12, 3, 12), chatId: 'g1', sender: 'u1', kind: 'chat', text: LONG, evidence: [{ eventId: 'e1', excerpt: 'x,y' }] },
];

async function seed(dir, rows = ROWS) {
  const { createJournal } = await import('../src/journal.js');
  const j = createJournal({ file: join(dir, 'journal.sqlite') });
  for (const r of rows) {
    const { evidence, ...rest } = r;
    j.add({ ...rest, ...(evidence ? { evidence } : {}) });
  }
  j.close();
  return join(dir, 'journal.sqlite');
}

const fixDir = mkdtempSync(join(tmpdir(), 'roost-db-'));
const fixFile = skip ? '' : await seed(fixDir);

function withDb(fn) {
  const db = openReadOnly(fixFile);
  assert.ok(db, '只读连接应该能打开夹具库');
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/* ---------------- T1 只读连接 ---------------- */

test('T1 只读连接：INSERT 被 SQLite 自己拒掉', { skip }, () => {
  const db = openReadOnly(fixFile);
  assert.ok(db, 'openReadOnly 应返回连接');
  try {
    assert.throws(
      () => db.exec("INSERT INTO journal(id,at,day,text) VALUES ('nope',1,'2026-12-01','x')"),
      /readonly|read-only|attempt to write/i,
      '只读连接必须拒绝写入',
    );
    assert.throws(
      () => db.exec("DELETE FROM journal WHERE id='r1'"),
      /readonly|read-only|attempt to write/i,
      '只读连接必须拒绝删除',
    );
    /** 写完没写进去：行数还是 5 */
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal').get().n, ROWS.length);
  } finally {
    db.close();
  }
});

test('T1b openReadOnly 对不存在的文件返回 null（不抛）', { skip }, () => {
  const missing = join(mkdtempSync(join(tmpdir(), 'roost-db-none-')), 'nope.sqlite');
  assert.equal(openReadOnly(missing), null);
  assert.equal(openReadOnly(''), null);
});

/* ---------------- T2 表白名单 ---------------- */

test('T2 表白名单：journal_fts / sqlite_master 一律拒', { skip }, () => {
  withDb((db) => {
    for (const table of ['journal_fts', 'sqlite_master', 'journal2', "journal; DROP TABLE journal"]) {
      assert.throws(
        () => queryRows(db, { table }),
        (e) => e.code === 'DB_REFUSED' && /白名单/.test(e.message),
        `表 ${table} 应被拒`,
      );
      assert.throws(() => countRows(db, { table }), (e) => e.code === 'DB_REFUSED');
    }
    /** 清单里只有白名单那一张；journal_fts 存在但不出现 */
    const tables = listTables(db);
    assert.deepEqual(tables.map((t) => t.name), ['journal']);
    assert.equal(tables[0].rows, ROWS.length);
    assert.equal(ALLOWED_TABLES.journal.join(','), 'journal');
  });
});

/* ---------------- T3 limit 上限 ---------------- */

test('T3 limit 夹到 [1,200]：传 9999 只给 200 行', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-db-bulk-'));
  const many = [];
  for (let i = 0; i < 205; i++) {
    many.push({ id: 'b' + i, at: at(2026, 11, 1) + i * 1000, chatId: 'g1', kind: 'chat', text: 'bulk ' + i });
  }
  const file = await seed(dir, many);
  const db = openReadOnly(file);
  try {
    assert.equal(normalizeQuery({ limit: 9999 }).limit, 200);
    assert.equal(normalizeQuery({ limit: 0 }).limit, 50);
    assert.equal(normalizeQuery({ limit: -3 }).limit, 50);
    assert.equal(normalizeQuery({ offset: -9 }).offset, 0);
    assert.equal(queryRows(db, { limit: 9999 }).length, 200);
    assert.equal(queryRows(db, { limit: 9999, offset: 200 }).length, 5);
    assert.equal(countRows(db, {}), 205);
  } finally {
    db.close();
  }
});

/* ---------------- T4 参数注入 ---------------- */

test('T4 参数注入：kind / q 里的引号只当字面量', { skip }, () => {
  withDb((db) => {
    assert.equal(queryRows(db, { kind: "x' OR 1=1" }).length, 0);
    assert.equal(countRows(db, { kind: "x' OR 1=1" }), 0);
    assert.equal(queryRows(db, { q: "' OR 1=1 --" }).length, 0);
    assert.equal(queryRows(db, { chatId: "g1' OR '1'='1" }).length, 0);
    /** 没被注入打乱：原样筛选仍然是 5 条里的那几条 */
    assert.equal(countRows(db, {}), ROWS.length);
  });
});

/* ---------------- T5 CSV 转义 ---------------- */

test('T5 CSV：逗号 / 引号 / 换行 / 公式前缀', { skip }, () => {
  const csv = toCsv(
    [{ a: 'x,y', b: 'he said "hi"', c: 'l1\nl2', d: '=1+1', e: '@cmd', f: '-5', g: null }],
    ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
  );
  assert.equal(
    csv,
    'a,b,c,d,e,f,g\r\n'
    + '"x,y","he said ""hi""","l1\nl2",\'=1+1,\'@cmd,\'-5,\r\n',
    'CSV 转义不符合 RFC 4180 / 公式前缀规则',
  );
  /** 表头也要能自定义为空行不炸 */
  assert.equal(toCsv([], ['a']), 'a\r\n');
});

/* ---------------- T7 筛选组合 ---------------- */

test('T7 筛选组合：day + chatId + kind 取交集', { skip }, () => {
  withDb((db) => {
    const day = { dayFrom: '2026-12-02', dayTo: '2026-12-02' };
    assert.deepEqual(queryRows(db, day).map((r) => r.id), ['r3', 'r2']);
    assert.deepEqual(queryRows(db, { ...day, chatId: 'g1' }).map((r) => r.id), ['r2']);
    assert.deepEqual(queryRows(db, { ...day, chatId: 'g1', kind: 'chat' }).map((r) => r.id), ['r2']);
    assert.deepEqual(queryRows(db, { ...day, chatId: 'g1', kind: 'digest' }), []);
    assert.deepEqual(queryRows(db, { kind: 'digest' }).map((r) => r.id), ['r4']);
    assert.deepEqual(queryRows(db, { q: 'amma' }).map((r) => r.id), ['r3']);
    /** LIKE 通配符要转义：`%` 不是「任意串」 */
    assert.deepEqual(queryRows(db, { q: '%' }), []);
    /** 顺序恒定：at 倒序 */
    assert.deepEqual(queryRows(db, {}).map((r) => r.id), ['r5', 'r4', 'r3', 'r2', 'r1']);
  });
});

/* ---------------- 列与截断 ---------------- */

test('列清单：vec 不出库；列表截 200 字，展开取全文', { skip }, () => {
  const db = openReadOnly(fixFile);
  try {
    /** 真塞一个向量进去，证明它确实被列清单挡掉（不是「库里本来没有」） */
    const w = new sqlite.DatabaseSync(fixFile);
    w.prepare('UPDATE journal SET vec = ?, vec_model = ? WHERE id = ?')
      .run(Buffer.from([1, 2, 3, 4]), 'test-model', 'r5');
    w.close();

    const list = queryRows(db, { q: '长长' });
    assert.equal(list.length, 1);
    const row = list[0];
    assert.equal('vec' in row, false, 'vec 列不该出现在结果里');
    assert.equal(row.text.length, 200, '列表里正文要截到 200 字');
    assert.equal(row.vec_model, 'test-model');

    const full = readRow(db, 'r5');
    assert.equal(full.text.length, 300, '展开要拿全文');
    assert.equal('vec' in full, false);
    assert.match(full.evidence, /x,y/, 'evidence 要一起给');

    assert.deepEqual(Object.keys(full).sort(), [...JOURNAL_COLUMNS].sort());
    assert.equal(readRow(db, ''), null);
    assert.equal(readRow(db, 'not-exist'), null);
  } finally {
    db.close();
  }
});

test('导出：全文 + 上限可调', { skip }, () => {
  withDb((db) => {
    const rows = exportRows(db, { q: '长长' });
    assert.equal(rows[0].text.length, 300, '导出要全文，不截断');
    assert.equal(exportRows(db, {}, { max: 2 }).length, 2, '上限要生效');
    assert.equal(exportRows(db, {}, { max: 0 }).length, 5, '非法上限回落默认值');
    const csv = toCsv(exportRows(db, {}), JOURNAL_COLUMNS);
    assert.equal(csv.split('\r\n')[0].split(',')[0], 'id');
    assert.equal(csv.trimEnd().split('\r\n').length, ROWS.length + 1, '表头 + 每行一条');
  });
});

/* ---------------- 路由层 ---------------- */

const noop = () => {};

/**
 * 起一个假宿主，只注册面板接口（跳过会 bind 端口的那条 effect）。
 * 造法与 `test/routes.test.js` 同源，这里只留 `/db/*` 需要的部分。
 */
async function bootHost(dir) {
  writeFileSync(join(dir, 'config.json'), '{}', 'utf8');
  process.env.DSH_ROOST_DATA = dir;

  const routes = new Map();
  const fakeCtx = {
    agents: {
      get: () => null,
      create: async () => ({ id: 'a1', ctx: { systemPrompt: { context: noop }, tools: {} } }),
      list: () => [],
    },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's1' }) },
    systemPrompt: { context: () => noop },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
    config: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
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

  const call = async (path, { method = 'GET', body = null } = {}) => {
    const handler = routes.get('/roost/api' + path.split('?')[0]);
    if (!handler) throw new Error('路由没注册：' + path);
    const chunks = [];
    const headers = {};
    const res = {
      statusCode: 0,
      setHeader: (k, v) => { headers[String(k).toLowerCase()] = v; },
      writeHead: (code, h) => {
        res.statusCode = Number(code) || res.statusCode;
        for (const [k, v] of Object.entries(h || {})) headers[String(k).toLowerCase()] = v;
        return res;
      },
      end: (s) => { if (s !== undefined && s !== null) chunks.push(Buffer.from(String(s), 'utf8')); },
    };
    const req = {
      url: path,
      method,
      /** 真实面板请求就是这样：回环 Host + 同源标记（否则过不了 fence） */
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin' },
      [Symbol.asyncIterator]: async function* () {
        if (body) yield Buffer.from(JSON.stringify(body));
      },
    };
    await handler(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    const raw = Buffer.concat(chunks);
    const isJson = String(headers['content-type'] || '').includes('json');
    return {
      status: res.statusCode,
      headers,
      body: raw,
      text: raw.toString('utf8'),
      json: isJson && raw.length ? JSON.parse(raw.toString('utf8')) : null,
    };
  };

  return { routes, call, off };
}

test('T2b 路由：表名不在白名单 → 400，且不是 500', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-db-route-'));
  await seed(dir);
  const { call, off } = await bootHost(dir);
  try {
    for (const table of ['journal_fts', 'sqlite_master']) {
      const r = await call('/db/query?table=' + encodeURIComponent(table));
      assert.equal(r.status, 400, `${table} 应该被拒成 400`);
      assert.equal(r.json.ok, false);
      assert.match(r.json.message, /白名单/);
    }
    /** POST 也一样（POST 只是换参数来源，不是写入口） */
    const p = await call('/db/query', { method: 'POST', body: { table: 'journal_fts' } });
    assert.equal(p.status, 400);
  } finally {
    off?.();
  }
});

test('T2c 路由（批19 P2-4）：原型键 db/table → 400 中文白名单，不 500 不泄内部错', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-db-proto-route-'));
  await seed(dir);
  const { call, off } = await bootHost(dir);
  try {
    for (const bad of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
      const viaDb = await call('/db/query?db=' + encodeURIComponent(bad));
      assert.equal(viaDb.status, 400, `db=${bad} 应 400，实际 ${viaDb.status} ${viaDb.text.slice(0, 200)}`);
      assert.equal(viaDb.json.ok, false);
      assert.match(viaDb.json.message, /白名单/);
      assert.ok(!/slice is not a function|Cannot read properties|TypeError/.test(viaDb.text), '不许泄内部错误');

      const viaTable = await call('/db/query?db=journal&table=' + encodeURIComponent(bad));
      assert.equal(viaTable.status, 400, `table=${bad} 应 400，实际 ${viaTable.status}`);
      assert.equal(viaTable.json.ok, false);
      assert.match(viaTable.json.message, /白名单/);
      assert.ok(!/slice is not a function|Cannot read properties|TypeError/.test(viaTable.text));

      const post = await call('/db/query', { method: 'POST', body: { db: bad } });
      assert.equal(post.status, 400, `POST db=${bad} 应 400`);
    }
    /** 合法请求仍 200，没被加固误伤 */
    const ok = await call('/db/query?db=journal&table=journal&limit=2');
    assert.equal(ok.status, 200);
    assert.equal(ok.json.rows.length, 2);
  } finally {
    off?.();
  }
});

test('路由：正常翻页 / 筛选 / 单行全文 / 导出 CSV', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-db-route2-'));
  await seed(dir);
  const { call, off } = await bootHost(dir);
  try {
    const t = await call('/db/tables');
    assert.equal(t.status, 200);
    assert.deepEqual(t.json.tables.map((x) => x.name), ['journal']);
    assert.equal(t.json.total, ROWS.length);

    const q = await call('/db/query?limit=2&offset=0');
    assert.equal(q.json.rows.length, 2);
    assert.equal(q.json.total, ROWS.length);
    assert.equal(q.json.limit, 2);
    assert.deepEqual(q.json.columns, JOURNAL_COLUMNS);

    const f = await call('/db/query?dayFrom=2026-12-02&dayTo=2026-12-02&chatId=g1');
    assert.deepEqual(f.json.rows.map((r) => r.id), ['r2']);

    const one = await call('/db/query?id=r5');
    assert.equal(one.json.row.text.length, 300);
    assert.equal(one.json.row.id, 'r5');

    const csv = await call('/db/export');
    assert.equal(csv.status, 200);
    assert.match(String(csv.headers['content-type']), /text\/csv/);
    assert.match(String(csv.headers['content-disposition']), /attachment; filename="journal-\d{8}-\d{4}\.csv"/);
    /** BOM 在第一行前面，Excel 才不会把中文解成乱码 */
    assert.equal(csv.text.charCodeAt(0), 0xfeff);
    assert.ok(csv.text.includes('alpha 第一天'), '导出里要有正文');
    assert.equal(csv.text.trimEnd().split('\r\n').length, ROWS.length + 1);
  } finally {
    off?.();
  }
});

/* ---------------- T6 库不存在 ---------------- */

test('T6 库不存在：空表清单 + 人话，不 500、不白屏', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-db-empty-'));
  const { call, off } = await bootHost(dir);
  try {
    const t = await call('/db/tables');
    assert.equal(t.status, 200);
    assert.deepEqual(t.json.tables, []);
    assert.equal(t.json.message, '还没有日记库');

    const q = await call('/db/query');
    assert.equal(q.status, 200);
    assert.deepEqual(q.json.rows, []);
    assert.equal(q.json.total, 0);
    assert.equal(q.json.message, '还没有日记库');

    const e = await call('/db/export');
    assert.equal(e.status, 200);
    assert.equal(e.json.ok, false);
    assert.equal(e.json.message, '还没有日记库');
  } finally {
    off?.();
  }
});

/* ---------------- T8 既有 /memory 不受影响 ---------------- */

test('T8 防回归：/memory 与 /journal 仍然可用', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-db-regress-'));
  await seed(dir);
  const { call, off } = await bootHost(dir);
  try {
    const m = await call('/memory');
    assert.equal(m.status, 200);
    assert.equal(m.json.ok, true);
    assert.ok(Array.isArray(m.json.chats), '/memory 的会话清单还在');

    const j = await call('/journal');
    assert.equal(j.status, 200);
    assert.equal(j.json.ok, true);
    assert.ok(Array.isArray(j.json.recent), '/journal 的最近日记还在');
  } finally {
    off?.();
  }
});

test('模块：库文件确实被建出来了（夹具自检）', { skip }, () => {
  assert.ok(existsSync(fixFile), '夹具库应该存在');
  assert.equal(sqliteAvailable(), true);
});
