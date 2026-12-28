// 009：面板「单任务流水账」的 id 口径与决策阶段关联。
//
// 两个真实缺陷（不是实现口味问题，都是面板上能看见的结果）：
//   a) 任务 id 写在 `payload.id`（立项落账 `kind:'ticket'` 就是这么写的），
//      而 route 只比顶层 `id / taskId / seq` → 拿 `tk-…` 去查必然 404；
//   b) 面板「详情」传的是 `seq`，能命中账本行（流水账能显示），但拿 `seq` 去比
//      决策行的 `payload.ticketId` / `round` 打不中 → 「相关决策阶段」恒空。
//
// 断言全落在 HTTP 结果上（状态码 / rows / decisions / taskId / round / decisionsNote），
// 不落在实现细节上。造数一律走真 API：账本用 `appendLedger`（会算 prev/hash 并写盘），
// 决策链用 `createDecisionLog(...).append(...)`，不手搓 JSON——手搓会绕过哈希链，
// 后续链校验的测试会互相干扰。
//
// 起 host 的方式照 test/autotelic-silent-defects.test.js：假 ctx 跳过第一条 `effect`
// （收消息服务，会真 bind 端口），面板路由照常注册、真打 `/roost/api/*`。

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

async function bootHost(cfgPatch = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-task-detail-'));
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

/**
 * 造账本：真 `appendLedger`（会校验整条链、算 prev/hash、写盘）。
 *
 * 第一条固定是一条 `boot`，让「立项行」落在 seq=2 上——这样「按 seq 查」与
 * 「决策行 round=1」不会因为数字恰好相等而假命中（那是另一类误判）。
 */
function seedLedger(dir) {
  const file = join(dir, 'autotelic-ledger.jsonl');
  const boot = appendLedger(file, { kind: 'boot', note: '引擎启动', payload: {} });
  assert.equal(boot.ok, true, `账本第一条写失败：${boot.reason || ''}`);
  const ticket = appendLedger(file, {
    kind: 'ticket',
    payload: { id: 'tk-1', intent: '把面板流水账修好', tag: 'fix', round: 1, status: 'pending' },
    note: '立项 tk-1',
  });
  assert.equal(ticket.ok, true, `账本第二条写失败：${ticket.reason || ''}`);
  return { file, seq: ticket.entry.seq };
}

/** 决策链：真 createDecisionLog 写一行（payload 带 ticketId，round 与立项行同轮） */
async function seedDecision(dir) {
  const log = createDecisionLog({ file: join(dir, 'decisions.jsonl') });
  return log.append('review', 1, { ticketId: 'tk-1' });
}

/* ---------------- 1. 任务 id（payload.id）能定位账本行 ---------------- */

test('T1 按任务 id 查：payload.id 命中，200 且只有这一行', async () => {
  const { dir, call, off } = await bootHost();
  try {
    seedLedger(dir);
    await seedDecision(dir);

    const r = await call('/autotelic/task-detail?id=tk-1');
    assert.equal(r.status, 200, `任务 id 必须能定位账本行，实际 ${r.status}`);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.rows.length, 1, `应该只命中立项那一行，实际 ${r.json.rows.length} 行`);
    assert.equal(r.json.rows[0].payload.id, 'tk-1');
  } finally { off?.(); rmSync(dir, { recursive: true, force: true }); }
});

/* ---------------- 2. 任务 id 查时决策阶段不空 ---------------- */

test('T2 按任务 id 查：关联到决策行（payload.ticketId）', async () => {
  const { dir, call, off } = await bootHost();
  try {
    seedLedger(dir);
    await seedDecision(dir);

    const r = await call('/autotelic/task-detail?id=tk-1');
    assert.equal(r.status, 200);
    assert.equal(r.json.decisions.length, 1, `决策行的 payload.ticketId 必须能对上任务 id，实际 ${r.json.decisions.length} 行`);
    assert.equal(r.json.decisions[0].payload.ticketId, 'tk-1');
  } finally { off?.(); rmSync(dir, { recursive: true, force: true }); }
});

/* ---------------- 3. 按 seq 查：反查任务 id + 轮次后再关联 ---------------- */

test('T3 按 seq 查：反查到 payload.id/round，决策阶段有值且回显 taskId/round', async () => {
  const { dir, call, off } = await bootHost();
  try {
    const { seq } = seedLedger(dir);
    await seedDecision(dir);

    const r = await call(`/autotelic/task-detail?id=${seq}`);
    assert.equal(r.status, 200, `seq 是面板现在实际传的值，必须 200，实际 ${r.status}`);
    assert.equal(r.json.rows.length, 1);
    assert.equal(r.json.decisions.length, 1, `拿 seq 反查 taskId/round 后应该能关联上，实际 ${r.json.decisions.length} 行`);
    assert.equal(r.json.taskId, 'tk-1', `响应要回显任务 id，实际 ${JSON.stringify(r.json.taskId)}`);
    assert.equal(r.json.round, '1', `响应要回显轮次，实际 ${JSON.stringify(r.json.round)}`);
  } finally { off?.(); rmSync(dir, { recursive: true, force: true }); }
});

/* ---------------- 4. 不存在的 id 仍然 404 ---------------- */

test('T4 不存在的 id：404，文案不变', async () => {
  const { dir, call, off } = await bootHost();
  try {
    seedLedger(dir);
    await seedDecision(dir);

    const r = await call('/autotelic/task-detail?id=tk-does-not-exist');
    assert.equal(r.status, 404);
    assert.equal(r.json.ok, false);
    assert.match(String(r.json.message || ''), /账本里没有这条任务/, '404 文案是既有契约，不许改');
  } finally { off?.(); rmSync(dir, { recursive: true, force: true }); }
});

/* ---------------- 5. 老账本行（无 payload.id/round）不报错、给说明 ---------------- */

test('T5 老账本行：200、decisions 为空、decisionsNote 说明无法关联', async () => {
  const { dir, call, off } = await bootHost();
  try {
    const file = join(dir, 'autotelic-ledger.jsonl');
    // 升级前的老行：payload 里只有 project，没有 id / ticketId / round
    const old = appendLedger(file, { kind: 'project', note: '老账本行', payload: { project: '旧项目' } });
    assert.equal(old.ok, true, `老账本行写失败：${old.reason || ''}`);

    const r = await call(`/autotelic/task-detail?id=${old.entry.seq}`);
    assert.equal(r.status, 200, `老行必须照常打开，实际 ${r.status}`);
    assert.deepEqual(r.json.decisions, [], '没有任务标识就如实返回空，不编条目');
    assert.ok(String(r.json.decisionsNote || '').length > 0,
      `关联不上时必须给可判断的说明，实际 ${JSON.stringify(r.json.decisionsNote)}`);
    assert.equal(r.json.taskId, null);
    assert.equal(r.json.round, null);
  } finally { off?.(); rmSync(dir, { recursive: true, force: true }); }
});
