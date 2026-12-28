// 014：`already` 的判据是「当天 daily 文件已存在」，不是「账本里有 review 行」。
//
// 缺陷（修前）：`planDailyReview` 用 `rows.some(kind === 'review' && 本地日 === day)`
// 判「今天已经有一页了」。但**手动路径**（`/autotelic/review` 路由）直接调
// `review()`，它内部会 `appendLedger({ kind: 'review' })` 写一条账本行，**却不写刊物**。
// 于是主人白天手动点过一次「复盘」→ 晚上自动检查判 `already` → 当天的
// `daily/<日期>.md` 反而不生成，且跳过是静默的（连「自驱每日一页」那行日志都不打）。
//
// 判据应当是**文件存在**：「账本里有一次复盘动作」与「这一天已经有一页」不是一回事。
//
// 本文件钉四层：
//   A. 纯函数：`hasPage` 是 `already` 的唯一依据 —— T1…T3；
//   B. 手动路由真的落一页（真起 host、真打 HTTP）—— P1…P2。
//
// ## 为什么用动态 import
//
// 修前 `planDailyReview` 没有 `hasPage` 形参，静态 `import` 会让整份文件加载失败、
// 只报一条错；动态 import 则让**每条用例各自红**（各自断言失败），「修前必红」才有鉴别力。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

/** `/support/open` 认这个变量：命中就只回 200、不弹文件管理器 */
process.env.ROOST_NO_OPEN = '1';

/** 测试不该依赖本机真跑着的 Roost（默认 15207），否则断言会假红 */
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

const p2 = (n) => String(n).padStart(2, '0');
/** 期望值自己算：本地时区的 YYYY-MM-DD（与被测实现无关） */
const localDayOf = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;

/** 取被测纯函数。修前也在（只是缺 `hasPage`），所以每条用例的红都落在语义断言上。 */
async function loadPlan() {
  const url = new URL('../src/autotelic.js', import.meta.url);
  const mod = await import(url.href);
  return mod.planDailyReview;
}

/** 造一行账本（只喂假数据，不碰真账本文件） */
const row = (kind, at) => ({ kind, at: new Date(at).getTime() });

/* ============ A. 纯函数：`already` 只认 `hasPage`，账本行不参与 ============ */

test('T1 hasPage: true → already（哪怕账本里一条 review 行都没有）', async () => {
  const planDailyReview = await loadPlan();
  assert.equal(typeof planDailyReview, 'function', 'planDailyReview 未从 src/autotelic.js 导出');
  const now = new Date(2026, 2, 5, 23, 5).getTime();
  // 关键：rows 为空。修前没有 hasPage 形参，到点就判 hour → 这条必红
  const p = planDailyReview({ enabled: true, rows: [], now, hour: 23, batch: 3, hasPage: true });
  assert.equal(p.run, false, '文件已经在，就不该再跑（一天一页）');
  assert.equal(p.why, 'already');
  assert.equal(p.pending, 0);
});

test('T2 账本有当天 review 行、hasPage: false → run: true（核心修复）', async () => {
  const planDailyReview = await loadPlan();
  assert.equal(typeof planDailyReview, 'function', 'planDailyReview 未从 src/autotelic.js 导出');
  const now = new Date(2026, 2, 5, 23, 5).getTime();
  /**
   * 这是主人白天手动点过「复盘」的现场：账本里有当天 review 行，但 daily 文件没有。
   * 修前据此判 already（红）；修后只看 hasPage=false → 到点照跑（绿）。
   */
  const rows = [row('step', new Date(2026, 2, 5, 22, 0)), row('review', new Date(2026, 2, 5, 9, 0))];
  const p = planDailyReview({ enabled: true, rows, now, hour: 23, batch: 3, hasPage: false });
  assert.equal(p.run, true, '账本有 review 行 ≠ 已经有一页：文件不在就该生成');
  assert.equal(p.why, 'hour');
});

test('T3 hasPage 缺省 → 当作 false（不因漏传而永远 already）', async () => {
  const planDailyReview = await loadPlan();
  assert.equal(typeof planDailyReview, 'function', 'planDailyReview 未从 src/autotelic.js 导出');
  const now = new Date(2026, 2, 5, 23, 5).getTime();
  // 同样带一条当天 review 行，但**不传** hasPage：默认 false，到点该跑
  const rows = [row('review', new Date(2026, 2, 5, 9, 0))];
  const p = planDailyReview({ enabled: true, rows, now, hour: 23, batch: 3 });
  assert.equal(p.run, true, 'hasPage 缺省必须当 false：宁可多跑一次，不可永远判「已有」');
  assert.equal(p.why, 'hour');
});

/* ============ B. 手动路由：调一次就落一页（真起 host、真打 HTTP） ============ */

const noop = () => () => {};

async function bootHost(cfgPatch = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-daily-page-'));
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

/** 当天 daily 页面的路径（与被测实现无关：自己算本地日期） */
const pagePath = (dir) => join(dir, 'autotelic-journal', 'daily', `${localDayOf(new Date())}.md`);

test('P1 手动调 /autotelic/review → 返回 JSON 且 daily/<本地今天>.md 真出现', async () => {
  const { dir, call, off } = await bootHost();
  try {
    const file = pagePath(dir);
    assert.equal(existsSync(file), false, '前置：调用前不该有当天的页面');

    const r = await call('/autotelic/review');
    assert.equal(r.status, 200);
    assert.equal(r.json?.ok, true, '手动复盘仍要返回 JSON（既有契约）');

    assert.ok(existsSync(file), `手动复盘必须落一页，实际没有 ${file}`);
    const text = readFileSync(file, 'utf8');
    assert.match(text, /自驱日志/, '页面要含「自驱日志」标题（buildDailyPage 的产物形态）');
    assert.ok(text.length > 0, '页面内容不能为空');
  } finally { off?.(); rmSync(dir, { recursive: true, force: true }); }
});

test('P2 连续调两次 → 不抛错、文件仍是一份、内容非空', async () => {
  const { dir, call, off } = await bootHost();
  try {
    const first = await call('/autotelic/review');
    assert.equal(first.status, 200);
    const second = await call('/autotelic/review');
    assert.equal(second.status, 200, '手动连点两次不该炸（只是覆盖同名文件）');

    const file = pagePath(dir);
    assert.ok(existsSync(file), '第二次调用后文件仍要在');
    assert.ok(statSync(file).isFile(), 'daily 目录下应当是同名文件被覆盖，不是多份');
    const text = readFileSync(file, 'utf8');
    assert.ok(text.length > 0, '覆盖后内容不能为空');
    assert.match(text, /自驱日志/);
  } finally { off?.(); rmSync(dir, { recursive: true, force: true }); }
});
