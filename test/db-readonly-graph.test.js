// 041 · 只读面板扩到「两库五表」：模块层（db-readonly.ts）+ 路由层（/db/*）。
//
// 为什么要单独一份文件，而不是往 `db-readonly.test.js` 里加：031 那份守的是
// **一张表**的老契约（默认库、默认表、`vec` 不出库），041 之后它们仍然是回归
// 底线，一个字都不该改。新的契约（`db` 参数、跨库拒绝、按表列头、截断标记）
// 全在这份里验，红的时候一眼能分清是「老契约破了」还是「新契约没做」。
//
// 修前必红的口径（任务书 ⑥）：T1/T2/T3/T6/T7 在基线（7471c56）上必须红，
// T4/T5 是守卫、基线就该绿。所以这里**只用命名空间导入** `db-readonly.js`：
// 基线没有 `DB_FILES` / `TABLE_META`，命名导入会在链接期就抛，整份文件连
// T4/T5 一起红，就验不出「守卫本来是对的」了。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as dbm from '../src/db-readonly.js';

const sqlite = process.getBuiltinModule?.('node:sqlite');
/** 老 Node（22.0~22.4）没有 node:sqlite：整组跳过，而不是假装通过 */
const skip = sqlite && dbm.sqliteAvailable() ? false : '当前 Node 没有 node:sqlite';

/** 不让任何一条路由真去连外网（宿主 import 时可能碰 fetch） */
process.env.ROOST_NO_OPEN = '1';
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

/** 本地时间构造毫秒：日记的 `day`、图谱的 `at` 都是本地口径 */
const at = (y, m, d, hh = 10) => new Date(y, m - 1, d, hh, 0, 0, 0).getTime();

/* ---------------- 夹具：两个库一起建 ---------------- */

const JROWS = [
  { id: 'r1', at: at(2026, 12, 1), chatId: 'g1', sender: 'u1', kind: 'chat', text: 'alpha 第一天' },
  { id: 'r2', at: at(2026, 12, 2), chatId: 'g1', sender: 'u1', kind: 'chat', text: 'beta 第二天' },
  { id: 'r3', at: at(2026, 12, 2, 11), chatId: 'g2', sender: 'u2', kind: 'chat', text: 'gamma 也是第二天' },
  { id: 'r4', at: at(2026, 12, 3), chatId: 'g1', sender: 'u1', kind: 'digest', text: 'delta 摘要' },
  { id: 'r5', at: at(2026, 12, 3, 12), chatId: 'g1', sender: 'u1', kind: 'chat', text: '长'.repeat(300) },
];

async function seedJournal(dir, rows = JROWS) {
  const { createJournal } = await import('../src/journal.js');
  const j = createJournal({ file: join(dir, 'journal.sqlite') });
  for (const r of rows) j.add(r);
  j.close();
  return join(dir, 'journal.sqlite');
}

/**
 * 图谱夹具：两个实体、两个片段、两条边、一条墓碑。
 *
 * 名字特意用 `Al  pha`（**双空格**）：`normKey` 会把连续空格压成一个，
 * 于是 `name` 是 `Al  pha`、`key` 是 `al pha`——T6 靠这个差值分别验证
 * 「name 被搜到了」和「key 被搜到了」，不然两个列都含同一个子串，测不出来。
 * 别名 `zeta` 只落在 `aliases_json` 里，任何实体名/键都不含它。
 */
async function seedGraph(dir) {
  const { createGraph } = await import('../src/graph.js');
  const g = createGraph({ file: join(dir, 'graph.sqlite') });
  g.addEpisode({ at: at(2026, 12, 1), chatId: 'g1', text: 'ep-one 第一次见面', journalId: 'r1' });
  g.addEpisode({ at: at(2026, 12, 3), chatId: 'g2', text: 'ep-two 第二次见面' });
  g.ensureEntity('Al  pha', { chatId: 'g1', at: at(2026, 12, 1), aliases: ['zeta'] });
  g.ensureEntity('Beta', { chatId: 'g1', at: at(2026, 12, 1) });
  g.addEdge({ src: 'Al  pha', rel: '认识', dst: 'Beta', at: at(2026, 12, 1), chatId: 'g1' });
  g.addEdge({ src: 'Beta', rel: '喜欢', dst: 'Al  pha', at: at(2026, 12, 3), chatId: 'g1' });
  /** 墓碑：删一条本来不存在的边，只留记录，不动上面那两条 */
  const s = g.suppressEdge({
    src: 'Al  pha', rel: '认识', dst: 'Gamma', chatId: 'g1', why: '不是真的', at: at(2026, 12, 2),
  });
  g.close();
  assert.equal(s.ok, true, '墓碑夹具要写成功');
  return join(dir, 'graph.sqlite');
}

async function seedBoth(dir) {
  const journal = await seedJournal(dir);
  const graph = await seedGraph(dir);
  return { dir, journal, graph };
}

/** 行数期望：journal 5 / entity 2 / episode 2 / edge 2 / suppress 1 */
const COUNTS = { journal: 5, entity: 2, episode: 2, edge: 2, suppress: 1 };
const TOTAL_ROWS = Object.values(COUNTS).reduce((a, b) => a + b, 0);

/* ---------------- 假宿主（与 db-readonly.test.js 同源） ---------------- */

const noop = () => {};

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

/** `TABLE_META` 在基线里不存在：这里取不到就给一句能看懂的话，而不是 `undefined.columns` */
function metaOf(table) {
  const meta = (dbm.TABLE_META || {})[table];
  assert.ok(meta && Array.isArray(meta.columns) && meta.columns.length,
    `TABLE_META.${table}.columns 应该存在（041 新契约）`);
  return meta;
}

/* ---------------- T1 两库五表 ---------------- */

test('T1 两库都建：/db/tables 列 5 张表，每项带 db', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-db-g-t1-'));
  await seedBoth(dir);
  const { call, off } = await bootHost(dir);
  try {
    const r = await call('/db/tables');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    const list = r.json.tables || [];

    assert.equal(list.length, 5, '两库共 5 张表');
    for (const t of list) {
      assert.ok(t.db === 'journal' || t.db === 'graph', `每项都要带 db：${JSON.stringify(t)}`);
      assert.equal(typeof t.table, 'string', '每项都要带 table');
    }
    assert.deepEqual(
      list.map((t) => `${t.db}.${t.table}`).sort(),
      ['graph.edge', 'graph.entity', 'graph.episode', 'graph.suppress', 'journal.journal'],
    );
    /** `journal` 属于日记库，不是图谱库——这是「库 + 表」而不是「表」的关键 */
    const j = list.find((t) => t.table === 'journal');
    assert.equal(j.db, 'journal');
    assert.equal(j.rows, COUNTS.journal);
    for (const t of list) assert.equal(t.rows, COUNTS[t.table], `${t.table} 行数不对`);
    assert.equal(r.json.total, TOTAL_ROWS, 'total 是两库相加');
    assert.equal(r.json.message || '', '', '两库都在时不该有提示语');
  } finally {
    off?.();
  }
});

test('T1b 只建图谱库：日记库缺席不影响图谱表列出来', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-db-g-t1b-'));
  await seedGraph(dir);
  const { call, off } = await bootHost(dir);
  try {
    const r = await call('/db/tables');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.tables.map((t) => `${t.db}.${t.table}`).sort(),
      ['graph.edge', 'graph.entity', 'graph.episode', 'graph.suppress']);
    assert.match(r.json.message || '', /日记库|JSONL/, '要说明日记库为什么不在');
  } finally {
    off?.();
  }
});

/* ---------------- T2 图谱表翻页 / 列头 / 时间筛 ---------------- */

test('T2 db=graph&table=edge：只回 edge 行，字段集合 = TABLE_META.columns', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-db-g-t2-'));
  await seedBoth(dir);
  const { call, off } = await bootHost(dir);
  try {
    const r = await call('/db/query?db=graph&table=edge&limit=50');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.db, 'graph');
    assert.equal(r.json.table, 'edge');
    assert.equal(r.json.total, COUNTS.edge);

    const cols = metaOf('edge').columns;
    assert.deepEqual(r.json.columns, cols, '列头要按表给，不是写死日记那套');
    assert.deepEqual(Object.keys(r.json.rows[0]).sort(), [...cols].sort(), '返回字段集合 = 列白名单');
    assert.equal(r.json.rows.length, 2);
    /** 倒序按时间列（edge 是 valid_from） */
    assert.deepEqual(r.json.rows.map((x) => x.rel), ['喜欢', '认识']);

    /** 翻页 */
    const p = await call('/db/query?db=graph&table=edge&limit=1&offset=1');
    assert.deepEqual(p.json.rows.map((x) => x.rel), ['认识']);
    assert.equal(p.json.total, 2, '翻页不影响总数');

    /** 时间筛：epoch 列按本地日边界换算 */
    const f = await call('/db/query?db=graph&table=edge&dayFrom=2026-12-03&dayTo=2026-12-03');
    assert.deepEqual(f.json.rows.map((x) => x.rel), ['喜欢']);
    const f2 = await call('/db/query?db=graph&table=edge&dayFrom=2026-12-02');
    assert.deepEqual(f2.json.rows.map((x) => x.rel), ['喜欢'], '只给起点时按 >= 当天 0 点');

    /** 其余三张表也要能翻（列头各不相同） */
    for (const [table, expect] of [['entity', 2], ['episode', 2], ['suppress', 1]]) {
      const q = await call(`/db/query?db=graph&table=${table}`);
      assert.equal(q.status, 200, `${table} 应该能查`);
      assert.equal(q.json.rows.length, expect, `${table} 行数不对`);
      assert.deepEqual(q.json.columns, metaOf(table).columns, `${table} 列头不对`);
      assert.deepEqual(Object.keys(q.json.rows[0]).sort(), [...metaOf(table).columns].sort());
    }
  } finally {
    off?.();
  }
});

/* ---------------- T3 跨库不匹配必须明确拒 ---------------- */

test('T3 db=graph&table=journal：明确拒绝，不是空结果', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-db-g-t3-'));
  await seedBoth(dir);
  const { call, off } = await bootHost(dir);
  try {
    const r = await call('/db/query?db=graph&table=journal');
    assert.equal(r.status, 400, '库表不匹配要 400，不能 200 空列表');
    assert.equal(r.json.ok, false);
    assert.match(r.json.message, /白名单/);
    assert.equal(r.json.rows, undefined, '拒绝时不该带 rows');

    /** 未知库同样拒（不回落默认值） */
    const u = await call('/db/query?db=nope&table=journal');
    assert.equal(u.status, 400);
    assert.match(u.json.message, /白名单/);

    /** 未知表同样拒 */
    const t = await call('/db/query?db=journal&table=edge');
    assert.equal(t.status, 400, 'edge 不属于日记库');
    assert.match(t.json.message, /白名单/);

    /** 导出走同一条判定 */
    const e = await call('/db/export?db=graph&table=journal');
    assert.equal(e.status, 400);
    assert.equal(e.json.ok, false);
    assert.match(e.json.message, /白名单/);

    /** POST 也一样（换参数来源，不换判定） */
    const p = await call('/db/query', { method: 'POST', body: { db: 'graph', table: 'journal' } });
    assert.equal(p.status, 400);
  } finally {
    off?.();
  }
});

/* ---------------- T4 db 缺省 = 改前行为 ---------------- */

test('T4 db 缺省：两次调用字节相同，且与显式 journal 一致', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-db-g-t4-'));
  await seedBoth(dir);
  const { call, off } = await bootHost(dir);
  try {
    const a = await call('/db/query?limit=3&offset=0');
    const b = await call('/db/query?limit=3&offset=0');
    assert.equal(a.status, 200);
    assert.equal(a.text, b.text, '同参数两次调用必须字节相同（顺序要确定）');

    const c = await call('/db/query?db=journal&table=journal&limit=3&offset=0');
    assert.equal(a.text, c.text, 'db 缺省 == 显式 db=journal&table=journal');

    assert.deepEqual(a.json.columns, dbm.JOURNAL_COLUMNS, '缺省列头仍是日记那套');
    assert.equal(a.json.total, COUNTS.journal);
    assert.deepEqual(a.json.rows.map((r) => r.id), ['r5', 'r4', 'r3']);
    /** 老筛选参数照旧生效 */
    const f = await call('/db/query?dayFrom=2026-12-02&dayTo=2026-12-02&chatId=g1');
    assert.deepEqual(f.json.rows.map((r) => r.id), ['r2']);
    /** 老单行全文照旧 */
    const one = await call('/db/query?id=r5');
    assert.equal(one.json.row.id, 'r5');
    assert.equal(one.json.row.text.length, 300);
  } finally {
    off?.();
  }
});

/* ---------------- T5 vec 永不出库 ---------------- */

test('T5 journal 行键集合不含 vec（真塞向量也不漏）', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-db-g-t5-'));
  const file = await seedJournal(dir);
  const { call, off } = await bootHost(dir);
  try {
    /** 真写一个向量进去：证明它被列白名单挡掉，而不是「库里本来没有」 */
    const w = new sqlite.DatabaseSync(file);
    w.prepare('UPDATE journal SET vec = ?, vec_model = ? WHERE id = ?')
      .run(Buffer.from([1, 2, 3, 4]), 'test-model', 'r5');
    w.close();

    const list = await call('/db/query?q=' + encodeURIComponent('长长'));
    assert.equal(list.json.rows.length, 1);
    const row = list.json.rows[0];
    assert.equal('vec' in row, false, 'vec 列不该出现在列表里');
    assert.equal(row.vec_model, 'test-model', '同一行别的列还在，说明只是挡了 vec');
    assert.deepEqual(Object.keys(row).sort(), [...dbm.JOURNAL_COLUMNS].sort());

    const one = await call('/db/query?id=r5');
    assert.equal('vec' in one.json.row, false, '展开单行也不许带 vec');
    assert.deepEqual(Object.keys(one.json.row).sort(), [...dbm.JOURNAL_COLUMNS].sort());

    /** 导出同样不许带 */
    const csv = await call('/db/export?q=' + encodeURIComponent('长长'));
    const header = csv.text.replace(/^\ufeff/, '').split('\r\n')[0];
    assert.equal(header.split(',').includes('vec'), false, 'CSV 表头不许有 vec');
  } finally {
    off?.();
  }
});

/* ---------------- T6 entity 的 q 只搜 name / key ---------------- */

test('T6 q 在 entity 上：命中 name / key，不命中 aliases_json', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-db-g-t6-'));
  await seedBoth(dir);
  const { call, off } = await bootHost(dir);
  try {
    /** 单空格 = 只可能命中 key（name 是双空格） */
    const byKey = await call('/db/query?db=graph&table=entity&q=' + encodeURIComponent('al pha'));
    assert.equal(byKey.status, 200, 'entity 应该能查（基线会 400）');
    assert.deepEqual(byKey.json.rows.map((r) => r.name), ['Al  pha'], 'key 要被搜到');

    /** 双空格 = 只可能命中 name（key 被 normKey 压成了单空格） */
    const byName = await call('/db/query?db=graph&table=entity&q=' + encodeURIComponent('Al  pha'));
    assert.equal(byName.status, 200);
    assert.deepEqual(byName.json.rows.map((r) => r.name), ['Al  pha'], 'name 要被搜到');

    /** 别名只在 aliases_json 里：搜它必须一条都不命中（否则是假命中） */
    const alias = await call('/db/query?db=graph&table=entity&q=zeta');
    assert.equal(alias.status, 200);
    assert.deepEqual(alias.json.rows, [], 'aliases_json 的子串不该被搜到');

    /** 别的表也能按自己的列搜 */
    const ep = await call('/db/query?db=graph&table=episode&q=ep-two');
    assert.equal(ep.status, 200);
    assert.deepEqual(ep.json.rows.map((r) => r.text.slice(0, 6)), ['ep-two']);
    const sup = await call('/db/query?db=graph&table=suppress&q=' + encodeURIComponent('不是真的'));
    assert.equal(sup.status, 200);
    assert.equal(sup.json.rows.length, 1, 'suppress 要能按 why 搜');
  } finally {
    off?.();
  }
});

/* ---------------- T7 导出上限与截断标记 ---------------- */

test('T7 导出 6000 行：只出 5000 且明确标截断', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-db-g-t7-'));
  const { createJournal } = await import('../src/journal.js');
  const file = join(dir, 'journal.sqlite');
  /** 只为了让 journal.ts 把建表语句跑一遍（它没有单独的 open 出口，加一行最省事） */
  const j = createJournal({ file });
  j.add({ id: 'seed', at: at(2026, 11, 1), chatId: 'g1', text: 'seed' });
  j.close();

  /** 再灌 5,999 行，总数正好 6,000：直接写表（读侧不关心行怎么进去的，事务里才快） */
  const w = new sqlite.DatabaseSync(file);
  w.exec('BEGIN');
  const ins = w.prepare('INSERT INTO journal(id,at,day,text) VALUES (?,?,?,?)');
  for (let i = 0; i < 5999; i++) {
    ins.run('bulk' + i, at(2026, 11, 2) + i * 1000, '2026-11-02', 'bulk ' + i);
  }
  w.exec('COMMIT');
  w.close();
  assert.ok(existsSync(file));

  const { call, off } = await bootHost(dir);
  try {
    const csv = await call('/db/export');
    assert.equal(csv.status, 200);
    assert.match(String(csv.headers['content-type']), /text\/csv/);
    const lines = csv.text.replace(/^\ufeff/, '').trimEnd().split('\r\n');
    assert.equal(lines.length, 5001, '表头 + 5000 行（不是 6000）');
    assert.equal(String(csv.headers['x-db-truncated']), 'true', '超限必须明说被截断');
    assert.equal(Number(csv.headers['x-db-total']), 6000, '要给未截断前的总数');
    assert.equal(Number(csv.headers['x-db-rows']), 5000);

    /** 列表侧的上限没被放大：limit=9999 仍然只给 200 */
    const big = await call('/db/query?limit=9999');
    assert.equal(big.json.rows.length, 200, '列表单页上限还是 200');

    /** 没超限时不标截断（别让「截断」变成永远为真的噪音） */
    const dir2 = mkdtempSync(join(tmpdir(), 'roost-db-g-t7b-'));
    await seedJournal(dir2);
    const h2 = await bootHost(dir2);
    try {
      const small = await h2.call('/db/export');
      assert.equal(String(small.headers['x-db-truncated']), 'false');
      assert.equal(small.text.replace(/^\ufeff/, '').trimEnd().split('\r\n').length, COUNTS.journal + 1);
    } finally {
      h2.off?.();
    }
  } finally {
    off?.();
  }
});

/* ---------------- 两库并存不串连接 ---------------- */

test('T1c 两库交错查：图谱结果不影响日记结果', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-db-g-t1c-'));
  await seedBoth(dir);
  const { call, off } = await bootHost(dir);
  try {
    const j1 = await call('/db/query');
    const g = await call('/db/query?db=graph&table=entity');
    const j2 = await call('/db/query');
    assert.equal(j1.text, j2.text, '中间插一次图谱查询，日记结果必须一字不差');
    assert.equal(j1.json.total, COUNTS.journal);
    assert.equal(g.json.total, COUNTS.entity);
    /** 两库各查一次后表清单也要是 5 张（连接用完就关，不残留） */
    const t = await call('/db/tables');
    assert.equal(t.json.tables.length, 5);
  } finally {
    off?.();
  }
});
