// 010：账本侧「按天分组」必须与日记侧同口径（本地时区）。
//
// 缺陷：同一个「今天」，账本侧用 UTC 切片（`new Date(x).toISOString().slice(0, 10)`），
// 日记侧用本地 `getFullYear/getMonth/getDate`（`journal.dayOf`）。UTC+8 的凌晨 0–8 点，
// 两边差一天：`/autotelic/day?date=D` 返回的 journal / autotelicDaily / dream 是本地 D，
// 而 rows 是 UTC D 的账本行。
//
// 本文件同时钉住五处口径：`dayStats`（默认「今天」+ 行过滤）、`stepsToday`（经 gate，
// 由 status() 的 steps 体现）、`status().today`、`review()`、`/autotelic/day` 的 rows。
//
// ## 时区鉴别力（重要）
//
// 「UTC vs 本地」只有在本机时区不是 UTC 时才可区分。GitHub CI 是 UTC，本地日期 == UTC
// 日期，任何实现都能过 —— 那里必须 **skip**，不能算绿。断言里先做时区判断。
//
// ## 为什么 T3/T4 用两行
//
// T3/T4 走的是「默认今天」，取 `Date.now()`。若只放一行「本地今天 00:30」：
//   · 本地 08:00 之后：UTC 今天 == 本地今天，那一行的 UTC 日期是昨天 → 修前统计 0 行（红）；
//   · 本地 00:00–08:00：UTC 今天 == 本地昨天，那一行的 UTC 日期正好是昨天 → 修前也能统计到（假绿）。
// 所以再放一行「本地昨天 23:30」（本地属于昨天、UTC 也落在昨天），修前无论几点都统计到
// **两行**，与「只该统计一行」的期望稳定不符 —— 修前必红，且与跑测试的时刻无关。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import { appendLedger, readLedger, dayStats } from '../src/autotelic-ledger.js';

/** `/support/open` 认这个变量：命中就只回 200、不弹文件管理器 */
process.env.ROOST_NO_OPEN = '1';

/** 测试不该依赖本机真跑着的 Roost（默认 15207），否则断言会假红 */
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

const noop = () => () => {};

/**
 * 清临时目录。Windows 上 `/autotelic/day` 会打开 journal 的 sqlite，
 * 句柄还在时 `rmSync` 报 EBUSY——临时目录，忽略即可，不能让清理失败变成用例失败。
 */
function cleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* EBUSY：句柄未释放 */ }
}

const p2 = (n) => String(n).padStart(2, '0');
/** 期望值自己算：本地时区的 YYYY-MM-DD（与被测实现无关） */
const localDayOf = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const utcDayOf = (d) => d.toISOString().slice(0, 10);

/**
 * 时区鉴别力：拿「本地 00:30」这个必然跨越 UTC 日界（东半球）的时刻试一下。
 * 本机时区为 UTC 时两者相等 → 所有用例 skip，不许当作绿。
 */
function hasTimeZonePower() {
  const probe = new Date(2026, 2, 5, 0, 30);
  return localDayOf(probe) !== utcDayOf(probe);
}

const SKIP = '本机时区为 UTC，UTC/本地无差别，此用例无鉴别力';

async function bootHost(cfgPatch = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-day-local-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfgPatch), 'utf8');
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
    webServer: {
      register: (r) => { routes.set(r.path, r.handler); return noop; },
    },
    config: {},
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    effect: (cb, label) => {
      // 跳过会 bind 端口的那条，否则测试进程吊着不放
      if (String(label).includes('收消息服务')) return noop;
      const off = cb();
      return typeof off === 'function' ? off : noop;
    },
    on: () => noop,
  };

  // 每次 boot 都重新 import，让 config 缓存跟着新的 DSH_ROOST_DATA 走
  const url = new URL('../src/host.js', import.meta.url);
  url.searchParams.set('t', String(Date.now()) + Math.random());
  const host = await import(url.href);
  const off = host.apply(fakeCtx);

  const call = async (path) => {
    const handler = routes.get('/roost/api' + path.split('?')[0]);
    if (!handler) throw new Error(`路由没注册：${path}`);
    const chunks = [];
    const resHeaders = {};
    const res = new Writable({
      write(chunk, enc, cb) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc)); cb(); },
    });
    const finished = new Promise((resolve) => {
      res.once('finish', resolve);
      res.once('close', resolve);
    });
    res.statusCode = 0;
    res.headers = resHeaders;
    res.setHeader = (k, v) => { resHeaders[String(k).toLowerCase()] = v; };
    res.writeHead = (code, hdrs) => {
      res.statusCode = Number(code) || res.statusCode;
      for (const [k, v] of Object.entries(hdrs || {})) resHeaders[String(k).toLowerCase()] = v;
      return res;
    };
    const req = {
      url: path,
      method: 'GET',
      // 真实面板请求就是这样：回环 Host + 同源标记（fence 靠这两个头放行）
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin' },
      [Symbol.asyncIterator]: async function* () { },
    };
    await handler(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    let fallback = null;
    await Promise.race([finished, new Promise((r) => { fallback = setTimeout(r, 2000); })]);
    if (fallback) clearTimeout(fallback);
    const raw = Buffer.concat(chunks);
    const isJson = String(resHeaders['content-type'] || '').includes('json')
      || (!resHeaders['content-type'] && raw.length > 0);
    return {
      status: res.statusCode,
      json: isJson && raw.length ? JSON.parse(raw.toString('utf8')) : null,
    };
  };

  return { dir, call, off };
}

/** 造两行：本地目标日 00:30（属目标日）、本地目标日前一天 23:30（属前一天） */
function seedBoundary(dir, dayStart) {
  const file = join(dir, 'autotelic-ledger.jsonl');
  const atBoundary = dayStart.getTime();
  const atPrev = atBoundary - 60 * 60 * 1000; // 前一小时 = 前一天 23:30
  const a = appendLedger(file, { kind: 'step', at: atBoundary, payload: { project: '跨日界' }, note: '本地 00:30 那一行' });
  assert.equal(a.ok, true, `边界行写失败：${a.reason || ''}`);
  const b = appendLedger(file, { kind: 'deny', at: atPrev, payload: {}, note: '本地前一天 23:30 那一行' });
  assert.equal(b.ok, true, `前一天行写失败：${b.reason || ''}`);
  return { file, atBoundary, atPrev };
}

/* ---------------- T1 dayStats：显式本地日期要能统计到本地 00:30 那一行 ---------------- */

test('T1 dayStats(rows, 本地日期)：本地 00:30 的行算当天', (t) => {
  if (!hasTimeZonePower()) return t.skip(SKIP);
  const dir = mkdtempSync(join(tmpdir(), 'roost-day-local-t1-'));
  try {
    const dayStart = new Date(2026, 2, 5, 0, 30);
    const want = localDayOf(dayStart);
    const { file } = seedBoundary(dir, dayStart);

    const { rows } = readLedger(file, { limit: 0 });
    const s = dayStats(rows, want);
    assert.equal(s.day, want);
    assert.equal(s.total, 1, `只该统计本地 ${want} 的行（本地 00:30 那一条），实际 ${s.total} 条`);
    assert.equal(s.steps, 1);
    assert.equal(s.denies, 0, `本地前一天 23:30 的 deny 不该算进 ${want}`);
  } finally { cleanup(dir); }
});

/* ---------------- T2 /autotelic/day：rows 与 journal 用同一个本地日期 ---------------- */

test('T2 /autotelic/day?date=本地日期：rows 含本地 00:30 那一行', async (t) => {
  if (!hasTimeZonePower()) return t.skip(SKIP);
  const { dir, call, off } = await bootHost();
  try {
    const dayStart = new Date(2026, 2, 5, 0, 30);
    const want = localDayOf(dayStart);
    seedBoundary(dir, dayStart);

    const r = await call(`/autotelic/day?date=${want}`);
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.date, want);
    assert.equal(r.json.rows.length, 1, `rows 只该有本地 ${want} 的那一条，实际 ${r.json.rows.length} 条`);
    assert.equal(r.json.rows[0].kind, 'step');
  } finally { off?.(); cleanup(dir); }
});

/* ---------------- T3 status().today：默认「今天」按本地 ---------------- */

test('T3 status().today：默认今天统计到本地今天 00:30 那一行', async (t) => {
  if (!hasTimeZonePower()) return t.skip(SKIP);
  const { dir, call, off } = await bootHost();
  try {
    const now = new Date();
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 30);
    seedBoundary(dir, dayStart);

    const r = await call('/autotelic/status');
    assert.equal(r.status, 200);
    const today = r.json.today;
    assert.equal(today.day, localDayOf(now), `默认「今天」应是本地日期，实际 ${today.day}`);
    assert.equal(today.total, 1, `默认今天只该有本地 00:30 那一条，实际 ${today.total} 条`);
    assert.equal(today.steps, 1);
    assert.equal(today.denies, 0, '本地昨天 23:30 的 deny 不该算进今天');
  } finally { off?.(); cleanup(dir); }
});

/* ---------------- T4 review()：每日复盘的 day 与 stats 同口径 ---------------- */

test('T4 review()：day 是本地今天，stats 含本地今天 00:30 那一行', async (t) => {
  if (!hasTimeZonePower()) return t.skip(SKIP);
  const { dir, call, off } = await bootHost();
  try {
    const now = new Date();
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 30);
    seedBoundary(dir, dayStart);

    const r = await call('/autotelic/review');
    assert.equal(r.status, 200);
    assert.equal(r.json.day, localDayOf(now), `复盘的 day 应是本地日期，实际 ${r.json.day}`);
    assert.equal(r.json.stats.total, 1, `复盘只该统计本地今天那一条，实际 ${r.json.stats.total} 条`);
    assert.equal(r.json.stats.steps, 1);
    assert.equal(r.json.stats.denies, 0);
  } finally { off?.(); cleanup(dir); }
});

/* ---------------- T5 时区为 UTC 时全部 skip（不误解为绿） ---------------- */

test('T5 时区为 UTC 时：T1–T4 全部 skip，不当作通过', (t) => {
  const probe = new Date(2026, 2, 5, 0, 30);
  const localDay = localDayOf(probe);
  const utcDay = utcDayOf(probe);
  if (localDay !== utcDay) {
    // 有鉴别力的机器：这条用例本身无事可做，如实说明
    t.skip(`本机时区非 UTC（本地 ${localDay} vs UTC ${utcDay}），T1–T4 正常执行，无需降级`);
    return;
  }
  // UTC 机器：上面四条必然 skip，这里把「跳过而非通过」这个事实钉住
  t.skip(SKIP);
});
