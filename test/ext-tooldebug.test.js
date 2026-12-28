/**
 * B4 · 104 子方案 §Q4 / §4.4 / §6 B4：ToolDebug 被动观测 + 只读白名单试跑
 * ======================================================================
 *
 * 覆盖：
 *   1. ext-tooldebug 纯逻辑：环形 200 覆盖最旧、redactValue 敏感键、结果/入参 >2048
 *      截断并标 truncated、query 过滤与 limit、clear 返回条数、formatEntry；
 *   2. wrapExecute 外挂：recorder=null 逐字节回归；开启记录 ms>=0/ok/error/预览；
 *      同步工具仍同步、异步工具仍返 Promise；this/入参不变；
 *   3. guard pre 记录：非 Roost 会话不记；Roost 会话记 phase:'pre' / resultKnown:false；
 *   4. 路由层（bootHost 夹具）：trace/clear/run 的 devMode + toolDebug 门、
 *      toolDebugAllowRun 门、not_readonly / needs_confirm / bad_args / 试跑成功；
 *   5. 静态切片：三个 op 归 ext:manage、trace 审计豁免、client 卡片门控。
 *
 * 跑法：node --test test/ext-tooldebug.test.js（需先 npm run build:ts）
 */

import { readClientSource } from './client-source.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  record, query, clear, formatEntry, redactValue,
  createToolDebug, normalizeEntry, validateRunRequest, READONLY_RUN_WHITELIST,
  TOOLDEBUG_MAX, TOOLDEBUG_MAX_CHARS,
} from '../src/ext-tooldebug.js';
import { wrapExecute, shapeTool, setToolRecorder } from '../src/tools.js';
import { OP_SCOPE, allowsOp } from '../src/ext-quick-scopes.js';

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)));
const readSrc = (rel) => readFileSync(join(ROOT, rel), 'utf8');

/* ------------------------------------------------------------------------- */
/* 一、ext-tooldebug 纯逻辑                                                   */
/* ------------------------------------------------------------------------- */

test('B4-td-1 环形 200：超过上限覆盖最旧', () => {
  clear();
  for (let i = 0; i < 205; i += 1) {
    record({ name: `tool_${i}`, source: 'host', phase: 'done', args: { i }, ms: 1, ok: true, result: { i } });
  }
  const all = query({ limit: 500 });
  assert.equal(all.length, TOOLDEBUG_MAX, '环形缓冲最多 200 条');
  assert.equal(all[0].name, 'tool_204', '最新条目在最前');
  assert.equal(all[all.length - 1].name, 'tool_5', '最旧 5 条被覆盖');
  assert.ok(!all.some((e) => e.name === 'tool_0'), 'tool_0 应已被覆盖');
  assert.equal(clear(), 200, 'clear 返回清掉的条数');
  assert.equal(query({}).length, 0);
});

test('B4-td-2 redactValue：命中 token/authorization/password/secret 等敏感键', () => {
  const out = redactValue({
    token: 'tok-abcdef123456',
    authorization: 'Bearer abcdef123456',
    password: 'p@ssword',
    secret: 's3cr3t-value',
    nested: { api_key: 'sk-abcdefghijklmnopqrstuvwx', keep: 'hello' },
  });
  assert.equal(out.token, '***');
  assert.equal(out.authorization, '***');
  assert.equal(out.password, '***');
  assert.equal(out.secret, '***');
  assert.equal(out.nested.api_key, '***');
  assert.equal(out.nested.keep, 'hello', '非敏感字段原样保留');
  /** 字符串文本也走同一脱敏口径 */
  assert.equal(redactValue('Authorization: Bearer abcdefgh123456'), 'Authorization: ***');
});

test('B4-td-3 结果 >2048 截断且标 truncated:true（入参同理）', () => {
  clear();
  const big = 'x'.repeat(TOOLDEBUG_MAX_CHARS + 500);
  const e = record({
    name: 'big_tool', source: 'host', phase: 'done',
    args: { query: big }, ms: 3, ok: true, result: big,
  });
  assert.equal(e.truncated, true);
  assert.equal(e.resultPreview.length, TOOLDEBUG_MAX_CHARS);
  assert.equal(e.resultBytes, big.length);
  assert.equal(typeof e.args, 'string', '超长入参序列化后截成字符串');
  assert.equal(e.args.length, TOOLDEBUG_MAX_CHARS);

  const small = record({ name: 'small_tool', source: 'host', phase: 'done', args: { a: 1 }, ms: 1, ok: true, result: { ok: true } });
  assert.equal(small.truncated, false);
  assert.equal(small.resultPreview, '{"ok":true}');
});

test('B4-td-4 query 过滤与 limit（name/sessionId/ok）', () => {
  clear();
  record({ name: 'memory_search', sessionId: 's1', source: 'host', phase: 'done', args: { q: 1 }, ms: 1, ok: true, result: {} });
  record({ name: 'memory_search', sessionId: 's2', source: 'host', phase: 'done', args: { q: 2 }, ms: 1, ok: false, result: { ok: false } });
  record({ name: 'qq_send', sessionId: 's1', source: 'host', phase: 'done', args: {}, ms: 2, ok: true, result: {} });
  record({ name: 'mcp__x__tool', sessionId: 's1', source: 'mcp', phase: 'pre', args: {} });

  assert.equal(query({ name: 'memory_search' }).length, 2);
  assert.equal(query({ sessionId: 's1' }).length, 3);
  assert.equal(query({ ok: true }).length, 2, 'pre 条目没有 ok，不命中 ok:true');
  assert.equal(query({ ok: false }).length, 1);
  assert.equal(query({ name: 'memory_search', ok: false }).length, 1);
  assert.equal(query({ limit: 1 }).length, 1);
  assert.equal(query({ limit: 1 })[0].name, 'mcp__x__tool', '默认按时间倒序取最新');
});

test('B4-td-5 条目形状：pre / mcp 条目缺省 ms/ok/resultPreview 且 resultKnown:false', () => {
  const e = normalizeEntry({ name: 'mcp__a__b', source: 'mcp', phase: 'pre', sessionId: 's1', args: { token: 'abcdef' } });
  assert.equal(e.phase, 'pre');
  assert.equal(e.resultKnown, false);
  assert.equal('ms' in e, false);
  assert.equal('ok' in e, false);
  assert.equal('resultPreview' in e, false);
  assert.equal(e.error, '');
  assert.equal(e.args.token, '***');
  assert.ok(formatEntry(e).includes('mcp__a__b'));
  assert.ok(formatEntry({ ...e, source: 'host', phase: 'done', ms: 12, ok: true, truncated: true }).includes('12ms'));
});

/* ------------------------------------------------------------------------- */
/* 二、wrapExecute 外挂                                                       */
/* ------------------------------------------------------------------------- */

test('B4-wrap-1 recorder=null 直通：返回与原来逐字节一致（同步 + 异步）', async () => {
  const syncDef = { name: 'sync_t', parameters: {}, execute: ({ x }) => ({ ok: true, got: x, drop: undefined }) };
  const wrapped = wrapExecute(syncDef, null);
  const a = wrapped.execute({ x: 7 });
  const b = syncDef.execute({ x: 7 });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(JSON.stringify(a), '{"ok":true,"got":7}');
  assert.equal('targets' in a, false);
  assert.equal(typeof a.then, 'undefined', '同步工具不能变成异步');

  const asyncDef = { name: 'async_t', parameters: {}, execute: async ({ x }) => ({ ok: true, x, when: new Date(0) }) };
  const wAsync = wrapExecute(asyncDef, null);
  const p = wAsync.execute({ x: 9 });
  assert.equal(typeof p.then, 'function', '异步工具仍返 Promise');
  assert.equal(JSON.stringify(await p), JSON.stringify(await asyncDef.execute({ x: 9 })));

  /** 模块级 recorder 为 null 时同样走直通路径 */
  setToolRecorder(null);
  const wrapped2 = wrapExecute(syncDef);
  assert.equal(JSON.stringify(wrapped2.execute({ x: 7 })), JSON.stringify(b));
});

test('B4-wrap-2 开启记录：ms>=0 / ok / error / resultPreview / resultBytes / truncated', async () => {
  const seen = [];
  const rec = (e) => seen.push(e);
  const okTool = wrapExecute({
    name: 'ok_tool', parameters: {},
    execute: ({ q }) => ({ ok: true, echo: q }),
  }, rec);
  const out = okTool.execute({ q: 'hi' });
  assert.equal(out.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].name, 'ok_tool');
  assert.equal(seen[0].source, 'host');
  assert.equal(seen[0].phase, 'done');
  assert.ok(seen[0].ms >= 0);
  assert.equal(seen[0].ok, true);
  assert.equal(seen[0].error, '');
  assert.match(seen[0].resultPreview, /hi/);
  assert.ok(seen[0].resultBytes > 0);
  assert.equal(seen[0].truncated, false);

  const boomTool = wrapExecute({
    name: 'boom_tool', parameters: {},
    execute: () => { throw new Error('炸了'); },
  }, rec);
  assert.throws(() => boomTool.execute({}), /炸了/);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].ok, false);
  assert.match(seen[1].error, /炸了/);
  assert.ok(seen[1].ms >= 0);

  const asyncBoom = wrapExecute({
    name: 'async_boom', parameters: {},
    execute: async () => { throw new Error('异步炸了'); },
  }, rec);
  await assert.rejects(() => asyncBoom.execute({}), /异步炸了/);
  assert.equal(seen.length, 3);
  assert.equal(seen[2].ok, false);
  assert.match(seen[2].error, /异步炸了/);

  /** 结果超 2048：记录 truncated:true */
  const bigTool = wrapExecute({
    name: 'big_tool', parameters: {},
    execute: () => ({ ok: true, blob: 'y'.repeat(TOOLDEBUG_MAX_CHARS + 100) }),
  }, rec);
  bigTool.execute({});
  assert.equal(seen[3].truncated, true);
  assert.equal(seen[3].resultPreview.length, TOOLDEBUG_MAX_CHARS);
});

test('B4-wrap-3 同步仍同步 / 异步仍 Promise，this 与入参保留', async () => {
  const seen = [];
  const rec = (e) => seen.push(e);
  const ctxObj = { tag: 'ctx' };
  const syncTool = wrapExecute({
    name: 's', parameters: {},
    execute: function (a) { return { ok: true, tag: this.tag, a }; },
  }, rec);
  const sOut = syncTool.execute.call(ctxObj, { a: 1 });
  assert.equal(typeof sOut.then, 'undefined');
  assert.deepEqual(sOut, { ok: true, tag: 'ctx', a: { a: 1 } });
  assert.equal(syncTool.execute.length, 1, 'execute.length 照抄原函数');

  const asyncTool = wrapExecute({
    name: 'a', parameters: {},
    execute: async function (a) { return { ok: true, tag: this.tag, a }; },
  }, rec);
  const p = asyncTool.execute.call(ctxObj, { a: 2 });
  assert.equal(typeof p.then, 'function');
  assert.deepEqual(await p, { ok: true, tag: 'ctx', a: { a: 2 } });
  assert.equal(seen.length, 2);
  assert.ok(seen.every((e) => e.ms >= 0 && e.ok === true));
});

/* ------------------------------------------------------------------------- */
/* 三、路由层（bootHost 夹具）                                                 */
/* ------------------------------------------------------------------------- */

const noop = () => {};
process.env.ROOST_NO_OPEN = '1';
const FAKE_HOME = mkdtempSync(join(os.tmpdir(), 'roost-td-home-'));
HOMES.push(FAKE_HOME);
process.env.USERPROFILE = FAKE_HOME;
process.env.HOME = FAKE_HOME;
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

async function bootHost(cfgPatch = {}, { seedSession = false } = {}) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'roost-td-route-'));
  HOMES.push(dir);
  fs.writeFileSync(join(dir, 'config.json'), JSON.stringify(cfgPatch), 'utf8');
  if (seedSession) {
    fs.writeFileSync(join(dir, 'sessions.json'), JSON.stringify({
      chats: {
        'QQC2C:1001': {
          sessionId: 'qq-session-1', preset: 'roost-private', title: '测试', kind: 'c2c', at: 1,
        },
      },
    }), 'utf8');
  }
  process.env.DSH_ROOST_DATA = dir;

  const routes = new Map();
  let guardFn = null;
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
    tools: { guard: (fn) => { guardFn = fn; return noop; } },
  };

  const url = new URL('../src/host.js', import.meta.url);
  url.searchParams.set('t', String(Date.now()) + Math.random());
  const host = await import(url.href);
  const off = host.apply(fakeCtx);

  const call = async (path, { method = 'GET', body = null } = {}) => {
    const handler = routes.get('/roost/api' + path.split('?')[0]);
    if (!handler) throw new Error(`路由没注册：${path}`);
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
      status: res.statusCode, headers, text: raw.toString('utf8'),
      json: isJson && raw.length ? JSON.parse(raw.toString('utf8')) : null,
    };
  };

  return { dir, call, off, guard: () => guardFn };
}

const quickOp = (call, op, arg = {}) => call('/quick', {
  method: 'POST', body: { viaExt: '@panel', op, arg, chatId: '' },
});

test('B4-route-1 devMode=false 或 toolDebug=false：三 op 全拒 dev_disabled', async () => {
  const cases = [
    { extensions: { enabled: true, devMode: false, toolDebug: true, toolDebugAllowRun: true } },
    { extensions: { enabled: true, devMode: true, toolDebug: false, toolDebugAllowRun: true } },
  ];
  for (const cfg of cases) {
    const h = await bootHost(cfg);
    try {
      for (const [op, arg] of [
        ['extensions.toolDebug.trace', {}],
        ['extensions.toolDebug.clear', {}],
        ['extensions.toolDebug.run', { name: 'roost_tools', args: {}, confirm: true }],
      ]) {
        const r = await quickOp(h.call, op, arg);
        assert.equal(r.status, 403, `${op} 应 403`);
        assert.equal(r.json.ok, false);
        assert.equal(r.json.reason, 'dev_disabled', `${op} reason`);
      }
    } finally {
      h.off?.();
    }
  }
});

test('B4-route-2 toolDebugAllowRun=false：trace/clear 可用，run 拒 dev_disabled', async () => {
  const h = await bootHost({ extensions: { enabled: true, devMode: true, toolDebug: true, toolDebugAllowRun: false } });
  try {
    const tr = await quickOp(h.call, 'extensions.toolDebug.trace', {});
    assert.equal(tr.status, 200);
    assert.equal(tr.json.ok, true);
    assert.equal(tr.json.enabled, true);
    assert.ok(Array.isArray(tr.json.rows));
    const cl = await quickOp(h.call, 'extensions.toolDebug.clear', {});
    assert.equal(cl.status, 200);
    assert.equal(cl.json.ok, true);
    const run = await quickOp(h.call, 'extensions.toolDebug.run', { name: 'roost_tools', args: {}, confirm: true });
    assert.equal(run.status, 403);
    assert.equal(run.json.ok, false);
    assert.equal(run.json.reason, 'dev_disabled');
  } finally {
    h.off?.();
  }
});

test('B4-route-3 run：写工具必拒 not_readonly', async () => {
  const h = await bootHost({ extensions: { enabled: true, devMode: true, toolDebug: true, toolDebugAllowRun: true } });
  try {
    for (const name of ['qq_send', 'memory_note']) {
      const r = await quickOp(h.call, 'extensions.toolDebug.run', { name, args: {}, confirm: true });
      assert.equal(r.status, 403, `${name} 应 403`);
      assert.equal(r.json.ok, false);
      assert.equal(r.json.reason, 'not_readonly');
    }
  } finally {
    h.off?.();
  }
});

test('B4-route-4 run：白名单工具 confirm!==true 拒 needs_confirm；坏参数 bad_args', async () => {
  const h = await bootHost({ extensions: { enabled: true, devMode: true, toolDebug: true, toolDebugAllowRun: true } });
  try {
    assert.ok(READONLY_RUN_WHITELIST.includes('roost_tools'));
    const noConfirm = await quickOp(h.call, 'extensions.toolDebug.run', { name: 'roost_tools', args: {} });
    assert.equal(noConfirm.status, 400);
    assert.equal(noConfirm.json.reason, 'needs_confirm');

    const badArgs = await quickOp(h.call, 'extensions.toolDebug.run', {
      name: 'roost_tools', args: [1, 2], confirm: true,
    });
    assert.equal(badArgs.status, 400);
    assert.equal(badArgs.json.reason, 'bad_args');
  } finally {
    h.off?.();
  }
});

test('B4-route-5 run 成功：执行白名单只读工具并记 source:panel 条目', async () => {
  const h = await bootHost({ extensions: { enabled: true, devMode: true, toolDebug: true, toolDebugAllowRun: true } });
  try {
    /** 借 tools.ts 的唯一注入点登记一个假 roost_tools（与宿主同一 recorder 实例） */
    const def = shapeTool({
      name: 'roost_tools',
      parameters: { filter: { type: 'string' } },
      execute: ({ filter }) => ({ ok: true, connected: true, filter: filter || '', token: 'secret-abcdef' }),
    }, null);
    assert.equal(typeof def.execute, 'function');

    const r = await quickOp(h.call, 'extensions.toolDebug.run', {
      name: 'roost_tools', args: { filter: 'delivery' }, confirm: true,
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.enabled, true);
    assert.ok(r.json.ms >= 0);
    assert.match(r.json.resultPreview, /delivery/);
    assert.equal(r.json.truncated, false);
    assert.equal(r.json.entry.source, 'panel');
    assert.equal(r.json.entry.phase, 'done');
    assert.equal(r.json.entry.args.filter, 'delivery');

    const tr = await quickOp(h.call, 'extensions.toolDebug.trace', { name: 'roost_tools' });
    assert.equal(tr.status, 200);
    assert.equal(tr.json.total, 1);
    assert.equal(tr.json.rows[0].source, 'panel');
    assert.match(tr.json.rows[0].resultPreview, /secret-abcdef|delivery/);

    const bad = await quickOp(h.call, 'extensions.toolDebug.run', {
      name: 'roost_tools', args: { nope: 1 }, confirm: true,
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.reason, 'bad_args');
  } finally {
    h.off?.();
  }
});

test('B4-route-6 guard pre：非 Roost 会话不记录；Roost 会话记 phase:pre / resultKnown:false', async () => {
  const h = await bootHost({
    extensions: { enabled: true, devMode: true, toolDebug: true, toolDebugAllowRun: true },
  }, { seedSession: true });
  try {
    const guard = h.guard();
    assert.equal(typeof guard, 'function', '宿主应注册 tools.guard');

    /** 非 Roost 会话（sessions.list 无命中）→ 不记录 */
    guard({ name: 'web_search', callId: 'c-out', args: { q: 'x' }, agent: { session: { id: 'user-coding-session' } } });
    const before = await quickOp(h.call, 'extensions.toolDebug.trace', {});
    assert.equal(before.json.total, 0, '非 Roost 会话不该记入 trace');

    /** Roost 会话 → 记 phase:'pre' / resultKnown:false */
    guard({
      name: 'mcp__demo__echo', callId: 'c-1',
      args: { token: 'tok-abcdef', q: 'hello' },
      agent: { session: { id: 'qq-session-1' } },
    });
    const after = await quickOp(h.call, 'extensions.toolDebug.trace', {});
    assert.equal(after.json.total, 1);
    const row = after.json.rows[0];
    assert.equal(row.name, 'mcp__demo__echo');
    assert.equal(row.source, 'mcp');
    assert.equal(row.phase, 'pre');
    assert.equal(row.resultKnown, false);
    assert.equal(row.callId, 'c-1');
    assert.equal(row.sessionId, 'qq-session-1');
    assert.equal(row.args.token, '***');
    assert.equal('ms' in row, false);
    assert.equal('ok' in row, false);
    assert.equal('resultPreview' in row, false);

    /** 清空 */
    const cl = await quickOp(h.call, 'extensions.toolDebug.clear', {});
    assert.equal(cl.json.cleared, 1);
    const empty = await quickOp(h.call, 'extensions.toolDebug.trace', {});
    assert.equal(empty.json.total, 0);
  } finally {
    h.off?.();
  }
});

/* ------------------------------------------------------------------------- */
/* 四、静态切片 / 校验函数                                                    */
/* ------------------------------------------------------------------------- */

test('B4-static-1 三个 op 全归 ext:manage（fail-closed）', () => {
  for (const op of [
    'extensions.toolDebug.trace',
    'extensions.toolDebug.clear',
    'extensions.toolDebug.run',
  ]) {
    assert.equal(OP_SCOPE[op], 'ext:manage', `${op} 应归 ext:manage`);
    assert.equal(allowsOp(op, []).ok, false);
    assert.equal(allowsOp(op, ['state:read']).ok, false);
    assert.equal(allowsOp(op, ['ext:manage']).ok, true);
  }
});

test('B4-static-2 trace 审计豁免；host guard / 三 case 齐全', () => {
  const host = readSrc('ts-src/host.ts');
  const auditLine = host.split('\n').find((l) => l.includes("op !== 'extensions.toolDebug.trace'") && l.includes('audit('));
  assert.ok(auditLine, 'trace 应加入 /quick 审计豁免名单');
  assert.ok(host.includes("case 'extensions.toolDebug.trace':"));
  assert.ok(host.includes("case 'extensions.toolDebug.clear':"));
  assert.ok(host.includes("case 'extensions.toolDebug.run':"));
  assert.ok(host.includes("phase: 'pre'"), 'guard 回调应写 phase:pre 记录');
  assert.ok(host.includes('toolDebugAllowRun !== true'), 'run 应检查 toolDebugAllowRun');
});

test('B4-static-3 client：工具调试卡片受 devMode && toolDebug 门控，含 confirm 二次确认', () => {
  const src = readClientSource('client-src/client.ts');
  assert.ok(src.includes("extensions.toolDebug.trace"), '缺 trace 调用');
  assert.ok(src.includes("extensions.toolDebug.clear"), '缺 clear 调用');
  assert.ok(src.includes("extensions.toolDebug.run"), '缺 run 调用');
  assert.ok(src.includes('devMode && toolDebug'), '卡片应受 devMode && toolDebug 门控');
  assert.ok(src.includes('confirm: true'), '试跑必须带 confirm:true');
  assert.ok(src.includes('setToolDebug('), '应从 /config 读取 toolDebug');
  assert.ok(src.includes('工具调试（ToolDebug）'));
});

test('B4-unit-1 validateRunRequest 与白名单', () => {
  assert.deepEqual(READONLY_RUN_WHITELIST, ['roost_tools', 'roost_tool', 'roost_status', 'roost_delivery']);
  assert.equal(validateRunRequest({ name: 'memory_note', confirm: true }).reason, 'not_readonly');
  assert.equal(validateRunRequest({ name: 'qq_send', confirm: true }).reason, 'not_readonly');
  assert.equal(validateRunRequest({ name: 'roost_tools', args: {} }).reason, 'needs_confirm');
  assert.equal(validateRunRequest({ name: 'roost_tools', args: {}, confirm: true }).ok, true);
  assert.equal(validateRunRequest({
    name: 'roost_tool', args: {}, confirm: true, params: { name: { type: 'string', required: true } },
  }).reason, 'bad_args');
});

test('B4-unit-2 createToolDebug 关闭时 record 短路；registerDef 可被 getDef 取到', () => {
  let on = false;
  const db = createToolDebug({ isEnabled: () => on });
  assert.equal(db.record({ name: 'x', source: 'host', phase: 'done', ms: 0, ok: true, result: {} }), null);
  assert.equal(db.count({}), 0);
  on = true;
  assert.ok(db.record({ name: 'x', source: 'host', phase: 'done', ms: 0, ok: true, result: {} }));
  assert.equal(db.count({}), 1);
  const def = { name: 'roost_tools', parameters: {}, execute: () => ({ ok: true }) };
  db.registerDef(def);
  assert.equal(db.getDef('roost_tools'), def);
  assert.equal(db.clear(), 1);
});
