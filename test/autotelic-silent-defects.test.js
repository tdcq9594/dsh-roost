// 008：host.ts 里五处「静默失效」的行为回归。
//
// 与 006 相反——这些不是类型标注，**每一处都改变运行期行为**，正是本次要修的。
// 所以断言全落在「看得见的结果」上，不落在实现细节上：
//   D1 决策链能不能抓到篡改、decisions 有没有值；
//   D2 那天有日记时 journal 是不是行数组；
//   D3 扩展来源显示的是扩展名还是 extId；
//   D4 真解释器跑完是不是「跑完了（Nms）」；
//   D5 试运行分支还会不会把 log 当函数调。
//
// 起 host 的方式照 test/routes.test.js：假 ctx 跳过第一条 `effect`（收消息服务，
// 会真 bind 端口），面板路由照常注册、真打 /roost/api/*。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import { createDecisionLog } from '../src/autotelic-decisions.js';
import { makeEntry } from '../src/autotelic-ledger.js';

/** `/support/open` 认这个变量：命中就只回 200、不弹文件管理器 */
process.env.ROOST_NO_OPEN = '1';

/** 测试不该依赖本机真跑着的 Roost（默认 15207），否则断言会假红 */
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

const noop = () => () => {};

/** 日记的 `day` 是**本地日期**（`journal.js` 的 `dayOf`），不能用 toISOString 算 */
const localDay = (ts) => {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

async function bootHost(cfgPatch = {}, seed = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-autotelic-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfgPatch), 'utf8');
  if (seed.journal?.length) {
    const { createJournal } = await import('../src/journal.js');
    const j = createJournal({ file: join(dir, 'journal.sqlite') });
    for (const row of seed.journal) j.add(row);
    j.close();
  }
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

/** 用真实的 createDecisionLog 写链，不手搓哈希 */
async function writeChain(dir, rows) {
  const file = join(dir, 'decisions.jsonl');
  const log = createDecisionLog({ file });
  for (const [phase, round, payload] of rows) await log.append(phase, round, payload);
  return file;
}

/** 改第二行 payload 一个字符，hash 不动——链必须被校验器抓出来 */
function tamperSecondLine(file, mutate) {
  const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
  const rec = JSON.parse(lines[1]);
  mutate(rec.payload);
  lines[1] = JSON.stringify(rec);
  writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
}

/**
 * 造一条能被 /autotelic/task-detail 认出来的账本行。
 *
 * 该路由先按 `r.id / r.taskId / r.seq` 过滤账本行，过滤不到直接 404——
 * 所以「查决策」的前置是「账本里有这条任务」。`taskId` 是 route 本来就会读的
 * 字段（台账里目前没人写它），而 `makeEntry` 的哈希只覆盖
 * `seq/at/kind/note/payload` 等固定字段，额外顶层字段不参与哈希，链仍是连续的。
 */
function seedTicket(dir, taskId) {
  const file = join(dir, 'autotelic-ledger.jsonl');
  const entry = {
    ...makeEntry({ seq: 1, at: Date.now(), kind: 'ticket', payload: { ticketId: taskId }, note: `行动单 ${taskId}` }),
    taskId,
  };
  writeFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
  return file;
}

/** 装一个能通过清单校验的假扩展 */
function seedExt(dir, id, name) {
  const d = join(dir, 'extensions', id);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'plugin.json'), JSON.stringify({
    id, serverName: id, name, description: '说明', transport: 'stdio', command: 'node',
  }), 'utf8');
}

/** 直接落一份扩展记忆（store 每次调用都读目录，不用走 add） */
function seedExtMemory(dir, id, text) {
  const d = join(dir, 'ext-memory');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, `${id}.json`), JSON.stringify({
    version: 1,
    rows: [{ text, w: 1, at: Date.now(), until: 0, src: `ext:${id}` }],
    meta: {},
  }), 'utf8');
}

const quickOp = (call, op, arg = {}) => call('/quick', {
  method: 'POST', body: { viaExt: '@panel', op, arg, chatId: '' },
});

/* ---------------- D1 决策链校验 ---------------- */

test('D1-t1 决策链：合法链在两个路由上都 chainOk=true', async () => {
  const { call, off, dir } = await bootHost();
  try {
    await writeChain(dir, [['review', 1, { ticketId: 'T1' }], ['gate', 1, { verdicts: ['pass'] }]]);
    seedTicket(dir, 'T1');

    const day = await call(`/autotelic/day?date=${localDay(Date.now())}`);
    assert.equal(day.status, 200);
    assert.equal(day.json.chainOk, true, '合法链不该报断');

    const td = await call('/autotelic/task-detail?id=T1');
    assert.equal(td.status, 200);
    assert.equal(td.json.chainOk, true, '合法链不该报断');
  } finally { off?.(); }
});

test('D1-t2 决策链：改一个字符（hash 不动）必须 chainOk=false', async () => {
  const { call, off, dir } = await bootHost();
  try {
    const file = await writeChain(dir, [['review', 1, { ticketId: 'T1' }], ['gate', 1, { verdicts: ['pass'] }]]);
    seedTicket(dir, 'T1');
    tamperSecondLine(file, (payload) => { payload.verdicts = ['fail']; });

    const day = await call(`/autotelic/day?date=${localDay(Date.now())}`);
    assert.equal(day.json.chainOk, false, '被改过的决策行必须能被查出来');

    const td = await call('/autotelic/task-detail?id=T1');
    assert.equal(td.json.chainOk, false, '被改过的决策行必须能被查出来');
  } finally { off?.(); }
});

test('D1-t3 决策链：按 payload.ticketId 宽匹配，decisions 有值', async () => {
  const { call, off, dir } = await bootHost();
  try {
    await writeChain(dir, [['review', 1, { ticketId: 'T1' }], ['gate', 1, { verdicts: ['pass'] }]]);
    seedTicket(dir, 'T1');

    const td = await call('/autotelic/task-detail?id=T1');
    assert.equal(td.status, 200);
    assert.equal(td.json.decisions.length, 1, '决策行的 payload.ticketId 必须能对上任务 id');
    assert.equal(td.json.decisions[0].payload.ticketId, 'T1');
  } finally { off?.(); }
});

/* ---------------- D2 journal 字段 ---------------- */

const J_AT = Date.now() - 2 * 86_400_000;
const J_DAY = localDay(J_AT);

test('D2 某天复盘：当天有日记时 journal 是行数组，没有时是 null', async () => {
  const { call, off } = await bootHost({}, {
    journal: [{ id: 'jd1', at: J_AT, chatId: 'g1', sender: '张三', text: '今天在修 host 的静默失效' }],
  });
  try {
    const hit = await call(`/autotelic/day?date=${J_DAY}`);
    assert.equal(hit.status, 200);
    assert.ok(Array.isArray(hit.json.journal), `journal 应该是行数组，实际 ${JSON.stringify(hit.json.journal)}`);
    assert.equal(hit.json.journal.length, 1);
    assert.match(hit.json.journal[0].text, /静默失效/);

    const miss = await call('/autotelic/day?date=2001-01-01');
    assert.equal(miss.status, 200);
    assert.equal(miss.json.journal, null, '那天没有日记就如实回 null');
  } finally { off?.(); }
});

/* ---------------- D3 扩展来源显示名 ---------------- */

test('D3 来源统计：显示扩展名；扩展删了退回 extId 且不抛错', async () => {
  const { call, off, dir } = await bootHost();
  try {
    seedExt(dir, 'demo-ext', '算命扩展');
    seedExtMemory(dir, 'demo-ext', '算了一卦');

    const r = await quickOp(call, 'stats.sources');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    const row = r.json.sources.find((x) => x.source === 'ext:demo-ext');
    assert.ok(row, '记忆来源必须在统计里');
    assert.equal(row.extFacts, 1);
    assert.equal(row.label, '算命扩展', '有清单时必须显示扩展名，而不是退化成 extId');

    // 扩展被删、记忆还在：显示名退回 extId，但不能把整条统计拖垮
    rmSync(join(dir, 'extensions', 'demo-ext'), { recursive: true, force: true });
    const r2 = await quickOp(call, 'stats.sources');
    assert.equal(r2.status, 200);
    assert.equal(r2.json.ok, true, '扩展缺失不能让来源统计整体失败');
    const row2 = r2.json.sources.find((x) => x.source === 'ext:demo-ext');
    assert.ok(row2, '记忆还在，来源行就该还在');
    assert.equal(row2.label, 'demo-ext');
  } finally { off?.(); }
});

/* ---------------- D4 handOf.python 的 await ---------------- */

test('D4 Python：真解释器跑完是「跑完了（Nms）」，产物里必须有 await', async (t) => {
  // handOf 是 host.apply() 里的闭包，没有 HTTP 入口（工具只在真实消息的 mount 时注册），
  // 测试内存里够不到它；行为面由下面「返回 Promise」钉住，产物面在这里钉住 await。
  //
  // **产物断言放最前**：它不需要 Python，是这条用例在任何机器上都有的覆盖率。
  // 原来 `t.skip` 写在它之前就 return，没装 Python 的机器上这条等于零覆盖。
  const artifact = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');
  assert.match(artifact, /const r = await runPython\(/, '产物里 handOf.python 必须 await runPython');

  const py = await import('../src/autotelic-python.js');
  const env = await py.probePython({ configured: '' }).catch(() => null);
  if (!env?.pythonBin) return t.skip('本机没探测到 Python：只做了产物断言，端到端未做');

  const dir = mkdtempSync(join(tmpdir(), 'roost-py-'));
  try {
    // 缺 await 时拿到的是 Promise：r.ok / r.ms 全 undefined，
    // 拼出来就是「没跑成（undefinedms）」——这条断言把那个时序钉住。
    const pending = py.runPython({
      dir, pythonBin: env.pythonBin, code: 'print("hi from py")', timeoutMs: 30_000,
    });
    assert.equal(typeof pending?.then, 'function', 'runPython 主路径返回 Promise（这就是缺 await 的成因）');
    const r = await pending;
    assert.equal(r.ok, true, `脚本应该跑成：${r.error || ''}`);
    assert.ok(Number.isFinite(r.ms), `ms 必须是数字，实际 ${r.ms}`);
    assert.match(String(r.stdout || ''), /hi from py/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/* ---------------- D5 试运行分支的 log 调用 ---------------- */

test('D5 试运行分支：log 不再当函数调，路由也不会 500', async () => {
  const artifact = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');
  assert.doesNotMatch(artifact, /log\('试运行：互动召回没真发/, '产物里该分支不许再出现 log(…) 直接调用');
  assert.match(artifact, /log\.info\('试运行：互动召回没真发/, '该分支应改成 log.info(…)');

  const { call, off } = await bootHost();
  try {
    const r = await call('/wakeup/run-now', { method: 'POST', body: {} });
    // 测试环境没有可用通道，跑不到 dryRun 分支（见报告「未做项」）；
    // 这里只钉住「手动触发这条路不会因为日志调用把 200 变成 500」。
    assert.ok([200, 409].includes(r.status), `手动触发不该 500，实际 ${r.status}`);
    assert.equal(typeof r.json, 'object');
  } finally { off?.(); }
});
