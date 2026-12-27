/**
 * 099 · 翻唱扩展对齐补项（宿主侧）：
 *   D5 `POST /v1/mood/nudge` —— 心情写入口（新 scope `mood:write`，敏感 L2）；
 *   D6 `POST /v1/llm.text` —— 纯文本单轮生成（复用 `agent:write`，无图无工具）。
 *
 * 盯住的点：
 *   · 七处 scope / 路由 / hook 联动一处不漏；
 *   · D5 只改 valence、delta 单次夹 ±0.5、最终夹 -1..1、零/非数 400 不落盘、
 *     body 其余键不透传、未注入 moodSetOf 回 501；
 *   · D6 的 prompt/system/maxTokens/temperature 边界、sel 覆盖、无模型/无 llm 兜错、
 *     usage 只在有回报时回调 `source:'ext-llm'`、extId 只从令牌注入。
 *
 * 跑法：node --test test/songcover-d5d6.test.js
 */

import { readClientSource } from './client-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import {
  createApiV1, V1_ROUTES, V1_SCOPES, V1_IMPLEMENTED_HOOKS, isRouteImplemented,
} from '../src/api-v1.js';
import * as extHooks from '../src/ext-api-hooks.js';
import {
  EXT_ALLOWED_SCOPES, EXT_SENSITIVE_SCOPES, sensitiveScopesOf,
} from '../src/ext-registry.js';
import { SCOPE_INFO, deriveTier } from '../src/ext-tier.js';
import { createClientStore } from '../src/ext-registry.js';
import * as extLlm from '../src/ext-llm.js';
import { createMood } from '../src/mood.js';

/** 命名空间取用：基线没有新导出时测试仍能加载（红在断言/调用，不是模块链接错误） */
const { createExtApiHooks } = extHooks;
const { createLlmText } = extLlm;

const readSrc = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const close = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

/* ================================================================ 契约表 / scope 联动 */

test('D5 路由 / hook / scope 七处联动：V1_SCOPES / EXT_ALLOWED / EXT_SENSITIVE / SCOPE_INFO / 路由 / 实现名单 / 客户端标签', () => {
  assert.deepEqual(V1_ROUTES['POST /v1/mood/nudge'], { scope: 'mood:write', hook: 'mood.nudge' });
  assert.ok(V1_IMPLEMENTED_HOOKS.includes('mood.nudge'), 'mood.nudge 要进已接线名单');
  assert.ok(isRouteImplemented('POST /v1/mood/nudge'), '路由应判为已实现');

  assert.ok(V1_SCOPES.includes('mood:write'), 'V1_SCOPES 缺 mood:write');
  assert.ok(EXT_ALLOWED_SCOPES.includes('mood:write'), 'EXT_ALLOWED_SCOPES 缺 mood:write');
  assert.ok(EXT_SENSITIVE_SCOPES.includes('mood:write'), 'mood:write 必须敏感：安装时要二次确认');
  assert.deepEqual(sensitiveScopesOf({ scopes: ['state:read', 'mood:write'] }), ['mood:write']);

  const info = SCOPE_INFO['mood:write'];
  assert.ok(info, 'SCOPE_INFO 缺 mood:write 风险文案');
  assert.equal(info.level, 2, 'mood:write 定 L2（与 prompt:write / rule:write 同级）');
  assert.match(info.text, /心情/);
  const tier = deriveTier({ scopes: ['mood:write'] });
  assert.equal(tier.level, 2);
  assert.equal(tier.confirm, 'checkbox');
  assert.ok(tier.reasons.some((r) => r.kind === 'scope' && r.key === 'mood:write' && r.level === 2));

  assert.ok(readClientSource('client-src/client.ts').includes("'mood:write': '改心情'"), 'SCOPE_LABEL 缺 mood:write 中文标签');
  assert.ok(readSrc('client/client.js').includes("'mood:write': '改心情'"), 'client/client.js 未重建（缺 mood:write 标签）');

  assert.equal(extHooks.MOOD_NUDGE_MAX, 0.5, '单次 delta 幅度上限常量应为 0.5');
});

test('D6 路由 / hook / scope：复用 agent:write，不新增 scope；createLlmText 已导出', () => {
  assert.deepEqual(V1_ROUTES['POST /v1/llm.text'], { scope: 'agent:write', hook: 'llm.text' });
  assert.ok(V1_IMPLEMENTED_HOOKS.includes('llm.text'), 'llm.text 要进已接线名单');
  assert.ok(isRouteImplemented('POST /v1/llm.text'));
  assert.equal(typeof createLlmText, 'function', 'ext-llm 应导出 createLlmText');
  assert.ok(!V1_SCOPES.some((s) => /llm/.test(s)), 'D6 不得新增 scope，应复用 agent:write');
});

test('宿主接线：moodSetOf 注入 mood.set；llm.text hook 的 extId 只从令牌读并顶掉 body.extId', () => {
  const host = readSrc('ts-src/host.ts');
  assert.ok(host.includes('moodSetOf: (patch) => mood.set(patch),'), 'createExtApiHooks 要注入 moodSetOf → mood.set');
  assert.ok(host.includes('const llmText = createLlmText({'), 'host 要建 llmText 实例');
  assert.ok(
    host.includes("const r = await llmText({ ...body, extId: String(client?.extId ?? '') });"),
    'llm.text hook 必须从 client（令牌）注入 extId',
  );
  assert.ok(!/llmText\(\{[^}]*extId:\s*String\(body\??\.extId/.test(host), 'llm.text 不许从 body.extId 取 extId');
  const at = host.indexOf("'llm.text': async ({ body, client }) => {");
  assert.ok(at > 0, '找不到 llm.text hook');
  const seg = host.slice(at, host.indexOf("'memory.ext.add':", at));
  assert.ok(seg.includes("String(client?.extId ?? '')"), 'llm.text hook 片段里要有令牌 extId');
});

/* ================================================================ D5 hook 行为 */

function moodFixture({ valence = 0, energy = 0.5, sociability = 0.5, withSet = true } = {}) {
  const patches = [];
  const cur = { valence, energy, sociability, reason: '', reasonAt: 0, updatedAt: 1 };
  const hooks = createExtApiHooks({
    moodOf: () => ({ ...cur }),
    moodTextOf: () => '平静',
    ...(withSet ? {
      moodSetOf: (patch) => {
        patches.push(patch);
        return { ...cur, ...patch, updatedAt: 2 };
      },
    } : {}),
  });
  return { hooks, patches };
}

test('D5 未注入 moodSetOf：回 501 not_configured，不静默成功', async () => {
  const { hooks } = moodFixture({ withSet: false });
  const r = await hooks['mood.nudge']({ body: { delta: 0.2 } });
  assert.equal(r.status, 501);
  assert.equal(r.body.ok, false);
  assert.equal(r.body.error, 'not_configured');
  assert.match(r.body.message, /宿主未注入心情写入/);
});

test('D5 delta 缺失 / 非数字 / 零：400 bad_request 且不调 mood.set（不留「什么都没变」的历史）', async () => {
  const { hooks, patches } = moodFixture();
  for (const delta of [undefined, null, 0, -0, '0.2', '', NaN, Infinity, -Infinity, {}, [], true, false]) {
    const r = await hooks['mood.nudge']({ body: delta === undefined ? {} : { delta } });
    assert.equal(r.status, 400, `delta=${String(delta)} 应 400`);
    assert.equal(r.body.ok, false);
    assert.equal(r.body.error, 'bad_request');
    assert.match(r.body.message, /delta/);
  }
  assert.equal(patches.length, 0, '非法 delta 不应调用 mood.set');
});

test('D5 正常：只改 valence（当前值 + delta），reason 去空白截断，响应带 applied 与完整快照', async () => {
  const { hooks, patches } = moodFixture({ valence: 0.1, energy: 0.4, sociability: 0.6 });
  const r = await hooks['mood.nudge']({ body: { delta: 0.2, reason: '  唱完歌开心  ' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.applied, true);
  assert.equal(patches.length, 1);
  assert.ok(close(patches[0].valence, 0.3), `valence 应为 0.1+0.2=0.3，实际 ${patches[0].valence}`);
  assert.equal(patches[0].reason, '唱完歌开心');
  assert.deepEqual(Object.keys(patches[0]).sort(), ['reason', 'valence'], '只允许传 valence 与 reason');
  assert.ok(close(r.body.valence, 0.3));
  assert.equal(r.body.energy, 0.4);
  assert.equal(r.body.sociability, 0.6);
  assert.equal(r.body.reason, '唱完歌开心');
  assert.equal(r.body.updatedAt, 2);
});

test('D5 幅度上限：delta ±2 夹到 ±0.5；±0.7 同样夹到 ±0.5', async () => {
  const pos = moodFixture({ valence: 0 });
  const r1 = await pos.hooks['mood.nudge']({ body: { delta: 2 } });
  assert.equal(r1.status, 200);
  assert.ok(close(pos.patches[0].valence, 0.5), `+2 应夹到 +0.5，实际 ${pos.patches[0].valence}`);

  const neg = moodFixture({ valence: 0 });
  const r2 = await neg.hooks['mood.nudge']({ body: { delta: -2 } });
  assert.equal(r2.status, 200);
  assert.ok(close(neg.patches[0].valence, -0.5), `-2 应夹到 -0.5，实际 ${neg.patches[0].valence}`);

  const pos2 = moodFixture({ valence: 0 });
  await pos2.hooks['mood.nudge']({ body: { delta: 0.7 } });
  assert.ok(close(pos2.patches[0].valence, 0.5));

  const neg2 = moodFixture({ valence: 0 });
  await neg2.hooks['mood.nudge']({ body: { delta: -0.7 } });
  assert.ok(close(neg2.patches[0].valence, -0.5));
});

test('D5 结果夹在 -1..1：0.8 + 0.5 → 1；-0.8 - 0.5 → -1', async () => {
  const hi = moodFixture({ valence: 0.8 });
  const r1 = await hi.hooks['mood.nudge']({ body: { delta: 0.5 } });
  assert.equal(r1.status, 200);
  assert.equal(hi.patches[0].valence, 1);

  const lo = moodFixture({ valence: -0.8 });
  const r2 = await lo.hooks['mood.nudge']({ body: { delta: -0.5 } });
  assert.equal(r2.status, 200);
  assert.equal(lo.patches[0].valence, -1);
});

test('D5 禁止透传：body 里的 energy / sociability / 自定义情绪键 / 其它键一律不进 mood.set', async () => {
  const { hooks, patches } = moodFixture({ valence: 0 });
  const r = await hooks['mood.nudge']({
    body: {
      delta: 0.1,
      energy: 0.99,
      sociability: 0.99,
      joy: 0.9,
      emotions: { joy: 1 },
      valence: 0.99,
      extra: 'x',
    },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(patches[0]), ['valence'], '只允许传 valence（未给 reason 时）');
  assert.ok(close(patches[0].valence, 0.1), '目标值必须由当前 valence + delta 算，不能用 body.valence');
});

test('D5 reason：可选；空白不传；超长截断 60 字；非字符串转字符串', async () => {
  const a = moodFixture();
  await a.hooks['mood.nudge']({ body: { delta: 0.1 } });
  assert.ok(!('reason' in a.patches[0]), '没给 reason 就不传 reason 键');

  const b = moodFixture();
  await b.hooks['mood.nudge']({ body: { delta: 0.1, reason: '   ' } });
  assert.ok(!('reason' in b.patches[0]), '空白 reason 当没给');

  const c = moodFixture();
  const long = '好'.repeat(100);
  await c.hooks['mood.nudge']({ body: { delta: 0.1, reason: long } });
  assert.equal(c.patches[0].reason.length, 60, 'reason 截断到 60 字');

  const d = moodFixture();
  await d.hooks['mood.nudge']({ body: { delta: 0.1, reason: 12345 } });
  assert.equal(d.patches[0].reason, '12345');
});

test('D5 当前 moodOf 缺 valence 时按 0 起算；mood.set 抛错回 500 internal', async () => {
  const hooks = createExtApiHooks({
    moodOf: () => ({ energy: 0.5 }),
    moodSetOf: (patch) => {
      hooks.__last = patch;
      return { ...patch, energy: 0.5 };
    },
  });
  const r = await hooks['mood.nudge']({ body: { delta: 0.2 } });
  assert.equal(r.status, 200);
  assert.ok(close(r.body.valence, 0.2));

  const boom = createExtApiHooks({
    moodOf: () => ({ valence: 0 }),
    moodSetOf: () => { throw new Error('磁盘满了'); },
  });
  const rb = await boom['mood.nudge']({ body: { delta: 0.2 } });
  assert.equal(rb.status, 500);
  assert.equal(rb.body.error, 'internal');
  assert.match(rb.body.message, /磁盘满了/);
});

test('D5 真 mood 实例端到端：nudge 落盘 + 进历史；零 delta 不留下历史', async (t) => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'roost-d5d6-mood-'));
  const prevData = process.env.DSH_ROOST_DATA;
  const prevBot = process.env.DSH_ROOST_BOT;
  process.env.DSH_ROOST_DATA = dir;
  delete process.env.DSH_ROOST_BOT;
  t.after(() => {
    if (prevData === undefined) delete process.env.DSH_ROOST_DATA; else process.env.DSH_ROOST_DATA = prevData;
    if (prevBot === undefined) delete process.env.DSH_ROOST_BOT; else process.env.DSH_ROOST_BOT = prevBot;
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  });
  try {
    const mood = createMood();
    const beforeHist = mood.history().length;
    const hooks = createExtApiHooks({
      moodOf: () => mood.get(),
      moodTextOf: () => mood.text(),
      moodSetOf: (patch) => mood.set(patch),
    });
    const r = await hooks['mood.nudge']({ body: { delta: 0.3, reason: '唱完了' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.applied, true);
    assert.ok(close(r.body.valence, 0.3, 1e-9));
    assert.equal(r.body.reason, '唱完了');
    assert.equal(mood.get().reason, '唱完了');
    assert.equal(mood.history().length, beforeHist + 1, '成功 nudge 应进历史');
    const disk = JSON.parse(fs.readFileSync(join(dir, 'mood.json'), 'utf8'));
    assert.ok(close(Number(disk.valence), 0.3, 1e-9), 'mood.json 应已落盘');

    const bad = await hooks['mood.nudge']({ body: { delta: 0 } });
    assert.equal(bad.status, 400);
    assert.equal(mood.history().length, beforeHist + 1, '零 delta 被拒后不应新增历史');
  } finally {
    if (prevData === undefined) delete process.env.DSH_ROOST_DATA; else process.env.DSH_ROOST_DATA = prevData;
    if (prevBot === undefined) delete process.env.DSH_ROOST_BOT; else process.env.DSH_ROOST_BOT = prevBot;
  }
});

/* ================================================================ /v1 鉴权接线（D5 / D6） */

function apiFixture(t, clients) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'roost-d5d6-api-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  });
  const store = createClientStore({ dir });
  const tokens = {};
  for (const c of clients) {
    store.add({
      id: c.id, extId: c.extId ?? null, name: c.name ?? c.id,
      hash: createHash('sha256').update(c.token).digest('hex'),
      scopes: c.scopes, enabled: true,
    });
    tokens[c.name] = c.token;
  }
  return { dir, store, tokens };
}

function call(api, method, path, { token, body = {} } = {}) {
  const req = { method, url: `http://127.0.0.1${path}`, headers: {} };
  if (token) req.headers.authorization = `Bearer ${token}`;
  const res = { headersSent: false, writableEnded: false, headers: {}, setHeader(k, v) { this.headers[k] = v; } };
  const send = (code, data) => { res.status = code; res.body = data; return res; };
  const readJson = async () => ({ value: body });
  const url = new URL(req.url, 'http://127.0.0.1');
  return api.handle(req, res, url, { send, readJson }).then(() => res);
}

test('D5 HTTP 链路：缺 mood:write 回 403；带 mood:write 走通并返回 applied', async (t) => {
  const f = apiFixture(t, [
    { id: 'ext:plain', extId: 'plain', name: 'plain', token: 'tok-plain', scopes: ['memory:write', 'state:read'] },
    { id: 'ext:sing', extId: 'sing', name: 'sing', token: 'tok-sing', scopes: ['mood:write'] },
  ]);
  const patches = [];
  const hooks = createExtApiHooks({
    moodOf: () => ({ valence: 0.1, energy: 0.5, sociability: 0.5 }),
    moodSetOf: (p) => { patches.push(p); return { valence: p.valence, energy: 0.5, sociability: 0.5, reason: p.reason ?? '', reasonAt: 1, updatedAt: 2 }; },
  });
  const api = createApiV1({ dir: f.dir, clientStore: f.store, auditFn: () => {}, log: { warn: () => {} }, hooks });
  const denied = await call(api, 'POST', '/v1/mood/nudge', { token: f.tokens.plain, body: { delta: 0.2 } });
  assert.equal(denied.status, 403);
  assert.match(denied.body.message, /mood:write/);
  assert.equal(patches.length, 0);

  const ok = await call(api, 'POST', '/v1/mood/nudge', { token: f.tokens.sing, body: { delta: 0.2, reason: '翻唱' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.applied, true);
  assert.ok(close(ok.body.valence, 0.3));
  assert.equal(ok.body.reason, '翻唱');
  assert.equal(patches.length, 1);
});

test('D6 HTTP 链路：复用 agent:write；缺 scope 403，带 scope 进 hook', async (t) => {
  const f = apiFixture(t, [
    { id: 'ext:plain', extId: 'plain', name: 'plain', token: 'tok-plain2', scopes: ['state:read'] },
    { id: 'ext:sing', extId: 'sing', name: 'sing', token: 'tok-sing2', scopes: ['agent:write'] },
  ]);
  const seen = [];
  const hooks = {
    'llm.text': async ({ body }) => { seen.push(body); return { status: 200, body: { ok: true, text: '好', model: 'm', ms: 1 } }; },
  };
  const api = createApiV1({ dir: f.dir, clientStore: f.store, auditFn: () => {}, log: { warn: () => {} }, hooks });
  const denied = await call(api, 'POST', '/v1/llm.text', { token: f.tokens.plain, body: { prompt: '说一句' } });
  assert.equal(denied.status, 403);
  assert.equal(seen.length, 0);

  const ok = await call(api, 'POST', '/v1/llm.text', { token: f.tokens.sing, body: { prompt: '说一句' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.text, '好');
  assert.equal(seen.length, 1);
});

/* ================================================================ D6 createLlmText */

function fakeTextCtx({
  deltas = ['你好'], finish = { kind: 'stop' }, usageChunk = null, throwErr = null,
  selection = { provider: 'p', model: 'm' }, hasLlm = true,
} = {}) {
  const calls = { stream: 0, params: null, gotNames: [] };
  const ctx = {
    get(name) {
      calls.gotNames.push(name);
      if (name === 'llm') {
        if (!hasLlm) return null;
        return {
          stream(params) {
            calls.stream += 1;
            calls.params = params;
            return (async function* gen() {
              for (const d of deltas) yield { type: 'text-delta', text: d };
              if (usageChunk) yield usageChunk;
              if (throwErr) throw throwErr;
              if (finish) yield { type: 'finish', reason: finish };
            })();
          },
        };
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => selection };
      if (name === 'attachments') throw new Error('文本生成不应访问附件服务');
      return null;
    },
  };
  return { ctx, calls };
}

test('D6 正常：单轮纯文本、默认 system、messages 形状、不走附件、返回 text/model/ms', async () => {
  const { ctx, calls } = fakeTextCtx({ deltas: ['  今天', '也要开心  '] });
  const text = createLlmText({ getCtx: () => ctx, cfgOf: () => ({}) });
  const r = await text({ prompt: '  让模型说一句口语  ', extId: 'sing' });
  assert.equal(r.ok, true);
  assert.equal(r.text, '今天也要开心', '输出应 trim');
  assert.equal(r.model, 'm');
  assert.equal(typeof r.ms, 'number');
  assert.equal(calls.stream, 1);
  assert.ok(!calls.gotNames.includes('attachments'), '文本生成不得访问附件服务');
  const p = calls.params;
  assert.equal(p.provider, 'p');
  assert.equal(p.model, 'm');
  assert.match(p.system, /你只输出要说的那一句话/);
  assert.equal(p.messages.length, 1);
  const msg = p.messages[0];
  assert.equal(msg.role, 'user');
  assert.equal(typeof msg.id, 'string');
  assert.ok(msg.id.length > 0);
  assert.deepEqual(msg.content, [{ type: 'text', text: '让模型说一句口语' }]);
  assert.deepEqual(msg.source, { kind: 'plugin', plugin: 'dsh-roost' });
  assert.equal(p.maxTokens, 120);
  assert.equal(p.temperature, 0.7);
  assert.equal(p.sessionId, 'ext-text-sing');
});

test('D6 缺 prompt / 空白：明确拒绝，不发请求', async () => {
  const { ctx, calls } = fakeTextCtx();
  const text = createLlmText({ getCtx: () => ctx, cfgOf: () => ({}) });
  for (const body of [{}, { prompt: '' }, { prompt: '   ' }, { prompt: null }]) {
    const r = await text(body);
    assert.equal(r.ok, false);
    assert.equal(r.message, '缺 prompt');
  }
  assert.equal(calls.stream, 0);
});

test('D6 边界：prompt ≤2000、system ≤1000 且可覆盖、maxTokens 16..400、temperature 0..1（0 不回落默认）', async () => {
  const { ctx, calls } = fakeTextCtx();
  const text = createLlmText({ getCtx: () => ctx, cfgOf: () => ({}) });

  await text({ prompt: 'a'.repeat(2500), system: 'b'.repeat(1500), maxTokens: 9999, temperature: 5, extId: 'x' });
  assert.equal(calls.params.messages[0].content[0].text.length, 2000);
  assert.equal(calls.params.system.length, 1000);
  assert.equal(calls.params.maxTokens, 400);
  assert.equal(calls.params.temperature, 1);

  await text({ prompt: 'p', system: '自定义系统提示', maxTokens: 1, temperature: -3 });
  assert.equal(calls.params.system, '自定义系统提示');
  assert.equal(calls.params.maxTokens, 16);
  assert.equal(calls.params.temperature, 0);

  await text({ prompt: 'p', temperature: 0 });
  assert.equal(calls.params.temperature, 0, 'temperature=0 是合法值，不能当缺省回落 0.7');

  await text({ prompt: 'p', system: '   ' });
  assert.match(calls.params.system, /你只输出要说的那一句话/, '空白 system 回落默认');
});

test('D6 sel 覆盖优先；缺 sel 时走 pickModelFor 链；没有可用模型时明确报错', async () => {
  const a = fakeTextCtx({ selection: { provider: 'gp', model: 'gm' } });
  const textA = createLlmText({ getCtx: () => a.ctx, cfgOf: () => ({}) });
  const rA = await textA({ prompt: 'hi', sel: { provider: ' sp ', model: ' sm ' } });
  assert.equal(rA.ok, true);
  assert.equal(rA.model, 'sm');
  assert.equal(a.calls.params.provider, 'sp');

  const b = fakeTextCtx({ selection: { provider: 'gp', model: 'gm' } });
  const textB = createLlmText({ getCtx: () => b.ctx, cfgOf: () => ({ model: { default: { provider: 'dp', model: 'dm' } } }) });
  const rB = await textB({ prompt: 'hi', sel: { provider: '', model: '' } });
  assert.equal(rB.ok, true);
  assert.equal(rB.model, 'dm', '空 sel 不算覆盖：pickModelFor 里 model.default 优先于全局默认');

  const c = fakeTextCtx({ selection: null });
  const textC = createLlmText({ getCtx: () => c.ctx, cfgOf: () => ({}) });
  const rC = await textC({ prompt: 'hi' });
  assert.equal(rC.ok, false);
  assert.match(rC.message, /还没有可用的模型/);
  assert.equal(c.calls.stream, 0);
});

test('D6 宿主没暴露 llm：明确报错，不抛异常', async () => {
  const { ctx } = fakeTextCtx({ hasLlm: false });
  const r = await createLlmText({ getCtx: () => ctx, cfgOf: () => ({}) })({ prompt: 'hi' });
  assert.equal(r.ok, false);
  assert.match(r.message, /宿主没有暴露 llm/);

  const r2 = await createLlmText({ getCtx: () => null, cfgOf: () => ({}) })({ prompt: 'hi' });
  assert.equal(r2.ok, false);
  assert.match(r2.message, /宿主没有暴露 llm/);
});

test('D6 流内报错 / 抛异常 / 空输出：各自带出原因', async () => {
  const errFinish = fakeTextCtx({ finish: { kind: 'error', failure: { message: '上游 429' } } });
  const r1 = await createLlmText({ getCtx: () => errFinish.ctx, cfgOf: () => ({}) })({ prompt: 'hi' });
  assert.equal(r1.ok, false);
  assert.match(r1.message, /模型报错：上游 429/);

  const thrown = fakeTextCtx({ throwErr: new Error('连接断开') });
  const r2 = await createLlmText({ getCtx: () => thrown.ctx, cfgOf: () => ({}) })({ prompt: 'hi' });
  assert.equal(r2.ok, false);
  assert.match(r2.message, /生成失败：连接断开/);

  const empty = fakeTextCtx({ deltas: [] });
  const r3 = await createLlmText({ getCtx: () => empty.ctx, cfgOf: () => ({}) })({ prompt: 'hi' });
  assert.equal(r3.ok, false);
  assert.equal(r3.message, '模型没有输出');

  const blank = fakeTextCtx({ deltas: ['   \n  '] });
  const r4 = await createLlmText({ getCtx: () => blank.ctx, cfgOf: () => ({}) })({ prompt: 'hi' });
  assert.equal(r4.ok, false);
  assert.equal(r4.message, '模型没有输出');
});

test('D6 用量归集：有 usage 回报才回调 onUsage（extId 来自 body）；无回报不估算；回调抛错不影响结果', async () => {
  const withUsage = fakeTextCtx({
    usageChunk: { type: 'usage', usage: { inputTokens: 12, outputTokens: 7 } },
  });
  const got = [];
  const r1 = await createLlmText({
    getCtx: () => withUsage.ctx, cfgOf: () => ({}),
    onUsage: (u) => got.push(u),
  })({ prompt: 'hi', extId: 'sing' });
  assert.equal(r1.ok, true);
  assert.equal(got.length, 1);
  assert.equal(got[0].extId, 'sing');
  assert.equal(got[0].model, 'm');
  assert.deepEqual(got[0].usage, { uncached: 12, cacheRead: 0, cacheWrite: 0, output: 7 });

  const noUsage = fakeTextCtx();
  const got2 = [];
  const r2 = await createLlmText({
    getCtx: () => noUsage.ctx, cfgOf: () => ({}),
    onUsage: (u) => got2.push(u),
  })({ prompt: 'hi', extId: 'sing' });
  assert.equal(r2.ok, true);
  assert.equal(got2.length, 0, '没有 usage 回报就不回调（不估算）');

  const boom = fakeTextCtx({ usageChunk: { type: 'usage', usage: { outputTokens: 3 } } });
  const r3 = await createLlmText({
    getCtx: () => boom.ctx, cfgOf: () => ({}),
    onUsage: () => { throw new Error('账本坏了'); },
    log: {}, // 非函数 log 不能炸（成功路径上会调 say）
  })({ prompt: 'hi', extId: 'sing' });
  assert.equal(r3.ok, true, '用量归集失败不能把已生成的结果判成失败');
  assert.equal(r3.text, '你好');
});

test('D6 sessionId 用 extId：缺省 unknown，超长截断 32 位', async () => {
  const a = fakeTextCtx();
  const textA = createLlmText({ getCtx: () => a.ctx, cfgOf: () => ({}) });
  await textA({ prompt: 'hi' });
  assert.equal(a.calls.params.sessionId, 'ext-text-unknown');

  const b = fakeTextCtx();
  const textB = createLlmText({ getCtx: () => b.ctx, cfgOf: () => ({}) });
  const longId = 'x'.repeat(80);
  await textB({ prompt: 'hi', extId: longId });
  assert.equal(b.calls.params.sessionId, 'ext-text-' + 'x'.repeat(32));
});
