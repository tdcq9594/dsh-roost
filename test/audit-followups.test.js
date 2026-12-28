/**
 * 023：022 审计的四条建议项收尾（只收口，不改对外语义）。
 *
 *   T1 `/autotelic/decisions` 的 `chain` **不含 `rows`**（决策日志随运行线性增长，
 *      整份塞进响应等于响应体无上限），`total/brokenAt/breaks` 原样保留；
 *   T2 `/autotelic/task-detail` 仍能反查到 decisions（`rows` 在函数内部保留）——
 *      **防回归**：这条在改前就该是绿的，红了说明「摘 rows」摘错了地方；
 *   T3 `/memory/recall-preview` 的 `when` 是**本地日期**，不是 UTC。
 *
 * 起 host 的方式照 `test/autotelic-task-detail.test.js`：假 ctx 跳过会 bind 端口的
 * 那条 `effect`，面板路由照常注册、真打 `/roost/api/*`。造数走真 API
 * （`appendLedger` / `createDecisionLog` / `createJournal`），不手搓哈希链。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import { createDecisionLog } from '../src/autotelic-decisions.js';
import { appendLedger } from '../src/autotelic-ledger.js';

/** `/support/open` 认这个变量：命中就只回 200、不弹文件管理器 */
process.env.ROOST_NO_OPEN = '1';

/** 测试不该依赖本机真跑着的 Roost（默认 15207），否则断言会假红 */
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

const noop = () => () => {};

/**
 * 清临时目录。Windows 上 host 还开着 `journal.sqlite` / `graph.sqlite`，
 * 句柄未释放时 `rmSync` 报 EBUSY——临时目录，忽略即可，不能让清理失败变成用例失败。
 */
function cleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* EBUSY */ }
}

/**
 * @param {object} cfgPatch 写进临时目录的 config.json
 * @param {(dir:string)=>Promise<void>|void} [seed] 起 host **之前**造数（journal 是
 *   sqlite，必须在 host 打开它之前写好；用独立实例写完就 close）
 */
async function bootHost(cfgPatch = {}, seed = null) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-audit-023-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfgPatch), 'utf8');
  process.env.DSH_ROOST_DATA = dir;
  if (seed) await seed(dir);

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

  const call = async (path, { method = 'GET', body = null, headers = {} } = {}) => {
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
      method,
      // 真实面板请求就是这样：回环 Host + 同源标记（fence 靠这两个头放行）
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin', ...headers },
      [Symbol.asyncIterator]: async function* () {
        if (body) yield Buffer.from(JSON.stringify(body));
      },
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
      body: raw,
      headers: resHeaders,
    };
  };

  return { dir, call, off };
}

/** 决策链：真 createDecisionLog 写三行（intent → gate → review），payload 带 ticketId */
async function seedDecisions(dir, n = 3) {
  const log = createDecisionLog({ file: join(dir, 'decisions.jsonl') });
  const phases = ['intent', 'gate', 'review'];
  for (let i = 0; i < n; i++) {
    await log.append(phases[i % phases.length], 1, { ticketId: 'tk-1', candidates: i });
  }
  return n;
}

/* ---------------- T1 decisions 路由：chain 不含 rows ---------------- */

test('T1 /autotelic/decisions：chain 不含 rows，total/brokenAt/breaks 原样', async () => {
  const { dir, call, off } = await bootHost();
  try {
    const n = await seedDecisions(dir);

    const r = await call('/autotelic/decisions');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);

    const chain = r.json.chain;
    assert.ok(chain && typeof chain === 'object', `要有 chain，实际 ${JSON.stringify(chain)}`);
    assert.equal(Object.prototype.hasOwnProperty.call(chain, 'rows'), false,
      `chain 不许带 rows（决策日志随运行线性增长，响应体不能跟着长）：${Object.keys(chain).join(',')}`);
    assert.equal(chain.total, n, 'total 要原样保留（它本来就是计数，不是整份日志）');
    assert.equal(chain.brokenAt, null, 'brokenAt 原样');
    assert.deepEqual(chain.breaks, [], 'breaks 原样');
    assert.equal(chain.ok, true, '链完好要能看出来');

    /** `tail` 是面板要「最近几轮」时该用的那份，仍是最多 20 行 */
    assert.ok(Array.isArray(r.json.tail), 'tail 要保留');
    assert.equal(r.json.tail.length, Math.min(n, 20), `tail 应是最近 ${Math.min(n, 20)} 行`);
    assert.ok(r.json.tail[0].phase, 'tail 的行是解析后的对象');
  } finally { off?.(); cleanup(dir); }
});

/* ---------------- T2 task-detail 仍能反查 decisions（防回归） ---------------- */

test('T2 /autotelic/task-detail：rows 在内部保留，仍能反查到决策阶段', async () => {
  const { dir, call, off } = await bootHost();
  try {
    const file = join(dir, 'autotelic-ledger.jsonl');
    const boot = appendLedger(file, { kind: 'boot', note: '引擎启动', payload: {} });
    assert.equal(boot.ok, true, `账本第一条写失败：${boot.reason || ''}`);
    const ticket = appendLedger(file, {
      kind: 'ticket',
      payload: { id: 'tk-1', intent: '收口审计建议项', tag: 'fix', round: 1, status: 'pending' },
      note: '立项 tk-1',
    });
    assert.equal(ticket.ok, true, `账本第二条写失败：${ticket.reason || ''}`);
    await seedDecisions(dir, 1);

    const r = await call('/autotelic/task-detail?id=tk-1');
    assert.equal(r.status, 200, `任务 id 必须能定位，实际 ${r.status}`);
    assert.equal(r.json.decisions.length, 1,
      `verifyDecisionLog 的 rows 必须保留（摘的是路由响应，不是函数返回），实际 ${r.json.decisions.length} 行`);
    assert.equal(r.json.decisions[0].payload.ticketId, 'tk-1');
  } finally { off?.(); cleanup(dir); }
});

/* ---------------- T3 recall-preview 的 when 是本地日期 ---------------- */

const p2 = (n) => String(n).padStart(2, '0');
/** 期望值自己算：本地时区的 YYYY-MM-DD（与被测实现无关） */
const localDayOf = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const utcDayOf = (d) => d.toISOString().slice(0, 10);

/**
 * 时区鉴别力：本地 00:30 必然跨 UTC 日界（东半球）。
 * 本机时区为 UTC 时两者相等 → skip，不许当作绿。
 */
function hasTimeZonePower() {
  const probe = new Date(2026, 2, 5, 0, 30);
  return localDayOf(probe) !== utcDayOf(probe);
}

test('T3 /memory/recall-preview：when 给本地日期（UTC+8 凌晨样本不落到前一天）', async (t) => {
  if (!hasTimeZonePower()) return t.skip('本机时区为 UTC，UTC/本地无差别，此用例无鉴别力');

  /** 本地 00:30 写的日记：用户眼里是「今天」，UTC 还是「昨天」 */
  const at = new Date(2026, 11, 10, 0, 30).getTime();
  const wantLocal = localDayOf(new Date(at));
  const wantUtc = utcDayOf(new Date(at));
  assert.notEqual(wantLocal, wantUtc, '前置：这个样本的本地日与 UTC 日必须不同');

  const { dir, call, off } = await bootHost({}, async (d) => {
    const { createJournal } = await import('../src/journal.js');
    const j = createJournal({ file: join(d, 'journal.sqlite') });
    j.add({ id: 'm1', chatId: 'g1', text: '杭州搬家那天下了大雨', at, level: 'important' });
    /** 独立实例写完就关句柄：下面 host 要自己打开同一个库 */
    j.close();
  });

  try {
    const r = await call('/memory/recall-preview', {
      method: 'POST',
      body: { text: '杭州搬家', chatId: 'g1' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true, `预览失败：${r.json.message || ''}`);
    assert.ok(Array.isArray(r.json.hits) && r.json.hits.length > 0, '前置：要真命中那条日记');

    const hit = r.json.hits.find((h) => String(h.text || '').includes('杭州搬家'));
    assert.ok(hit, `命中里要有那条日记：${JSON.stringify(r.json.hits.map((h) => h.text))}`);
    assert.equal(hit.when, wantLocal,
      `when 应是本地日期 ${wantLocal}（UTC 会给出 ${wantUtc}，正是要修的那个偏差）`);
  } finally { off?.(); cleanup(dir); }
});
