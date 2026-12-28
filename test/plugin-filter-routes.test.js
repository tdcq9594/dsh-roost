/**
 * U55 批 3：5 条 /panel/plugin-filters* 路由（真实路由级 harness）
 *
 * 跑法：node --test test/plugin-filter-routes.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

const noop = () => () => {};
const ACCESS_KEY = 'SECRETKEY145';

const jsonRes = (body, status = 200) => ({
  ok: status < 400,
  status,
  text: async () => JSON.stringify(body),
});

const SUPPORTED_PLUGINS = [
  { id: '__core', name: '内核', enabled: true, filter: { enabled: false, valid: true } },
  { id: 'ext:dsh', name: 'DSH', enabled: true, filter: { enabled: false, valid: true } },
  { id: 'p1', name: '插件一', version: '1.0.0', enabled: true, filter: { enabled: true, valid: true, expression: "session.kind === 'group'", prompt: '旧描述' } },
];

async function bootHost({ cfg = {}, framework = null, plugins = SUPPORTED_PLUGINS } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-pf-route-'));
  const roostDir = join(dir, 'roost');
  mkdirSync(join(roostDir, 'src'), { recursive: true });
  mkdirSync(join(roostDir, 'config'), { recursive: true });
  writeFileSync(join(roostDir, 'src', 'main.js'), '// stub\n', 'utf8');
  writeFileSync(join(roostDir, 'package.json'), JSON.stringify({ name: 'qq-bot-roost', version: '1.2.7-beta.4' }), 'utf8');
  writeFileSync(join(roostDir, 'config', 'bot.json'), JSON.stringify({
    webui: { port: 15299, accessKey: ACCESS_KEY },
  }), 'utf8');
  const fullCfg = { setup: { roostDir }, ...cfg };
  writeFileSync(join(dir, 'config.json'), JSON.stringify(fullCfg), 'utf8');
  process.env.DSH_ROOST_DATA = dir;

  const fwCalls = [];
  const fwHandler = framework || (async ({ path, method, body }) => {
    if (path === '/api/plugins' && method === 'GET') return jsonRes(plugins);
    const m = path.match(/^\/api\/plugins\/([^/]+)\/filter$/);
    if (m && method === 'GET') {
      return jsonRes({ ok: true, filter: { prompt: '旧描述', expression: "session.kind === 'group'", valid: true } });
    }
    if (m && method === 'PUT') {
      const expr = String(body?.expression ?? '');
      if (expr.includes('bad')) {
        return jsonRes({ ok: false, error: 'syntax_error', message: '括号未闭合', pos: 5 }, 400);
      }
      return jsonRes({ ok: true, filter: { prompt: body?.prompt ?? '', expression: expr, valid: true, description: '群聊' } });
    }
    if (m && method === 'DELETE') return jsonRes({ ok: true, removed: true });
    if (path === '/api/plugin-filters/check' && method === 'POST') {
      const expr = String(body?.expression ?? '');
      if (expr.includes('session.foo')) {
        return jsonRes({ ok: true, valid: false, error: 'unsupported_field', message: '不支持的字段：foo', pos: 8 });
      }
      if (expr.includes('force400')) {
        return jsonRes({ ok: false, error: 'bad_request', message: 'expression 必须是字符串' }, 400);
      }
      const out = { ok: true, valid: true, normalized: expr, description: '群聊' };
      if (Array.isArray(body?.samples)) {
        out.results = body.samples.map((s, index) => ({ index, pass: s.kind === 'group' }));
      }
      return jsonRes(out);
    }
    return jsonRes({ error: 'not_found' }, 404);
  });

  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = String(init.method || 'GET').toUpperCase();
    let body;
    if (init.body) {
      try { body = JSON.parse(String(init.body)); } catch { body = init.body; }
    }
    fwCalls.push({ url: String(url), path: u.pathname, search: u.search, method, body, init });
    return await fwHandler({ path: u.pathname, method, body, url: String(url), init });
  };

  const routes = new Map();
  const logs = [];
  const fakeCtx = {
    agents: { get: () => null, create: async () => ({ id: 'a1', ctx: { systemPrompt: { context: noop }, tools: {} } }), list: () => [] },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's1' }) },
    systemPrompt: { context: () => noop },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
    config: {},
    logger: { info: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)), debug: () => {} },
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
  await new Promise((r) => setTimeout(r, 5));

  const call = async (path, { method = 'GET', body = null, raw = undefined, headers = {}, peer = { id: 'test-owner', principal: { kind: 'owner' } } } = {}) => {
    const handler = routes.get('/roost/api' + path.split('?')[0]);
    if (!handler) throw new Error(`路由没注册：${path}`);
    const chunks = [];
    const resHeaders = {};
    const res = new Writable({
      write(chunk, enc, cb) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc));
        cb();
      },
    });
    const finished = new Promise((resolve) => {
      res.once('finish', resolve);
      res.once('close', resolve);
    });
    res.statusCode = 0;
    res.setHeader = (k, v) => { resHeaders[String(k).toLowerCase()] = v; };
    res.writeHead = (code, hdrs) => {
      res.statusCode = Number(code) || res.statusCode;
      for (const [k, v] of Object.entries(hdrs || {})) resHeaders[String(k).toLowerCase()] = v;
      return res;
    };
    const payload = raw !== undefined ? raw : (body === null ? '' : JSON.stringify(body));
    const req = {
      url: path,
      method,
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin', ...headers },
      [Symbol.asyncIterator]: async function* () {
        if (payload) yield Buffer.from(String(payload));
      },
    };
    await handler(req, res, peer);
    let fallback = null;
    await Promise.race([finished, new Promise((r) => { fallback = setTimeout(r, 2000); })]);
    if (fallback) clearTimeout(fallback);
    const rawRes = Buffer.concat(chunks);
    let json = null;
    try { json = rawRes.length ? JSON.parse(rawRes.toString('utf8')) : null; } catch { json = null; }
    return { status: res.statusCode, json, raw: rawRes.toString('utf8') };
  };
  return { dir, routes, call, off, logs, fwCalls };
}

test('路由：5 条 /panel/plugin-filters* 全部注册', async () => {
  const h = await bootHost();
  try {
    for (const p of [
      '/roost/api/panel/plugin-filters/plugins',
      '/roost/api/panel/plugin-filters/generate',
      '/roost/api/panel/plugin-filters/check',
      '/roost/api/panel/plugin-filters/save',
      '/roost/api/panel/plugin-filters',
    ]) {
      assert.ok(h.routes.has(p), `缺路由 ${p}`);
    }
  } finally { h.off?.(); }
});

test('GET /panel/plugin-filters/plugins：筛掉 ext:* / __core，带 filter；响应不回显 accessKey', async () => {
  const h = await bootHost();
  try {
    const r = await h.call('/panel/plugin-filters/plugins');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.ok, true);
    assert.deepEqual(r.json.plugins.map((p) => p.id), ['p1']);
    assert.equal(r.json.plugins[0].filter.enabled, true);
    assert.equal(r.raw.includes(ACCESS_KEY), false, '响应不得包含 accessKey');
    assert.equal(h.fwCalls.some((c) => c.path === '/api/plugins' && c.search.includes(`key=${ACCESS_KEY}`)), true);
    const bad = await h.call('/panel/plugin-filters/plugins', { method: 'POST', body: {} });
    assert.equal(bad.status, 405);
  } finally { h.off?.(); }
});

test('GET plugins：旧框架首行无 filter 字段 → 426 升级提示并缓存', async () => {
  const h = await bootHost({
    plugins: [{ id: 'p1', name: '插件一', enabled: true }],
  });
  try {
    const r = await h.call('/panel/plugin-filters/plugins');
    assert.equal(r.status, 426, JSON.stringify(r.json));
    assert.equal(r.json.ok, false);
    assert.equal(r.json.error, 'framework_too_old');
    assert.match(r.json.message, /框架版本过低/);
    const count = h.fwCalls.filter((c) => c.path === '/api/plugins').length;
    const r2 = await h.call('/panel/plugin-filters/plugins');
    assert.equal(r2.status, 426);
    assert.equal(h.fwCalls.filter((c) => c.path === '/api/plugins').length, count, '应命中能力探测缓存');
  } finally { h.off?.(); }
});

test('POST /panel/plugin-filters/check：405/400/200 与 valid:false / framework 400 透传', async () => {
  const h = await bootHost();
  try {
    assert.equal((await h.call('/panel/plugin-filters/check')).status, 405);
    const missing = await h.call('/panel/plugin-filters/check', { method: 'POST', body: {} });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.error, 'bad_request');
    const tooMany = await h.call('/panel/plugin-filters/check', {
      method: 'POST', body: { expression: 'true', samples: new Array(51).fill({}) },
    });
    assert.equal(tooMany.status, 400);
    assert.match(tooMany.json.message, /50/);

    const ok = await h.call('/panel/plugin-filters/check', {
      method: 'POST',
      body: { expression: "session.kind === 'group'", samples: [{ kind: 'group' }, { kind: 'c2c' }] },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.valid, true);
    assert.deepEqual(ok.json.results, [{ index: 0, pass: true }, { index: 1, pass: false }]);

    const invalid = await h.call('/panel/plugin-filters/check', {
      method: 'POST', body: { expression: 'session.foo === 1' },
    });
    assert.equal(invalid.status, 200, 'D6：语法非法按诊断结果 200 valid:false');
    assert.equal(invalid.json.valid, false);
    assert.equal(invalid.json.error, 'unsupported_field');
    assert.equal(invalid.json.pos, 8);

    const fw400 = await h.call('/panel/plugin-filters/check', {
      method: 'POST', body: { expression: 'force400' },
    });
    assert.equal(fw400.status, 400);
    assert.equal(fw400.json.error, 'bad_request');
    assert.equal(fw400.json.message, 'expression 必须是字符串');
  } finally { h.off?.(); }
});

test('POST /panel/plugin-filters/generate：旧框架 426（不调模型）、405、400；支持框架但模型不可用 → 502 且不保存', async () => {
  {
    const h = await bootHost({ plugins: [{ id: 'p1', name: '插件一', enabled: true }] });
    try {
      const r = await h.call('/panel/plugin-filters/generate', {
        method: 'POST', body: { pluginId: 'p1', description: '只群聊' },
      });
      assert.equal(r.status, 426, JSON.stringify(r.json));
      assert.equal(r.json.error, 'framework_too_old');
    } finally { h.off?.(); }
  }
  {
    const h = await bootHost();
    try {
      assert.equal((await h.call('/panel/plugin-filters/generate')).status, 405);
      const missing = await h.call('/panel/plugin-filters/generate', {
        method: 'POST', body: { pluginId: 'p1', description: '' },
      });
      assert.equal(missing.status, 400);
      const r = await h.call('/panel/plugin-filters/generate', {
        method: 'POST', body: { pluginId: 'p1', description: '只群聊' },
      });
      assert.equal(r.status, 502, JSON.stringify(r.json));
      assert.equal(r.json.ok, false);
      assert.equal(r.json.error, 'model_failed');
      assert.equal(h.fwCalls.some((c) => c.method === 'PUT' || c.method === 'DELETE'), false, '生成失败绝不能保存');
    } finally { h.off?.(); }
  }
});

test('PUT /panel/plugin-filters/save：405/400；成功 200、经 setup.api PUT、日志只记摘要不记正文/密钥', async () => {
  const h = await bootHost();
  try {
    assert.equal((await h.call('/panel/plugin-filters/save', { method: 'POST', body: {} })).status, 405);
    assert.equal((await h.call('/panel/plugin-filters/save', { method: 'PUT', body: {} })).status, 400);
    const badType = await h.call('/panel/plugin-filters/save', {
      method: 'PUT', body: { pluginId: 'p1', expression: 123 },
    });
    assert.equal(badType.status, 400);

    const promptText = '绝密描述-不要写进日志-XYZ';
    const r = await h.call('/panel/plugin-filters/save', {
      method: 'PUT',
      body: { pluginId: 'p1', prompt: promptText, expression: "session.kind === 'group'" },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.ok, true);
    assert.equal(r.json.filter.expression, "session.kind === 'group'");
    assert.equal(r.raw.includes(ACCESS_KEY), false, '响应不得包含 accessKey');
    const put = h.fwCalls.find((c) => c.method === 'PUT' && c.path === '/api/plugins/p1/filter');
    assert.ok(put, '必须经 setup.api PUT 框架');
    assert.deepEqual(put.body, { prompt: promptText, expression: "session.kind === 'group'" });
    assert.equal(put.search.includes(`key=${ACCESS_KEY}`), true, 'setup.api 自动带 key');
    const logText = h.logs.join('\n');
    assert.ok(logText.includes('插件过滤器已保存') && logText.includes('plugin=p1'), '成功日志要记插件 id');
    assert.ok(/旧=[0-9a-f]{12}/.test(logText) && /新=[0-9a-f]{12}/.test(logText), '日志要记旧/新表达式摘要');
    assert.equal(logText.includes(promptText), false, '日志不得记 prompt 正文');
    assert.equal(logText.includes(ACCESS_KEY), false, '日志不得记 accessKey');
    assert.equal(logText.includes("session.kind === 'group'"), false, '日志不得记表达式正文');
  } finally { h.off?.(); }
});

test('PUT save：框架 400 透传 error/message/pos；框架 404 → 426', async () => {
  {
    const h = await bootHost();
    try {
      const r = await h.call('/panel/plugin-filters/save', {
        method: 'PUT', body: { pluginId: 'p1', prompt: 'x', expression: 'bad(' },
      });
      assert.equal(r.status, 400, JSON.stringify(r.json));
      assert.equal(r.json.error, 'syntax_error');
      assert.equal(r.json.message, '括号未闭合');
      assert.equal(r.json.pos, 5);
    } finally { h.off?.(); }
  }
  {
    const h = await bootHost({
      framework: async ({ path, method }) => {
        if (path === '/api/plugins' && method === 'GET') return jsonRes(SUPPORTED_PLUGINS);
        if (path === '/api/plugins/p1/filter' && method === 'GET') {
          return jsonRes({ ok: true, filter: { prompt: '', expression: '', valid: true } });
        }
        if (method === 'PUT') return jsonRes({ error: 'not_found' }, 404);
        return jsonRes({ error: 'not_found' }, 404);
      },
    });
    try {
      const r = await h.call('/panel/plugin-filters/save', {
        method: 'PUT', body: { pluginId: 'p1', prompt: 'x', expression: "session.kind === 'group'" },
      });
      assert.equal(r.status, 426, JSON.stringify(r.json));
      assert.equal(r.json.error, 'framework_too_old');
    } finally { h.off?.(); }
  }
});

test('DELETE /panel/plugin-filters：405/400；body 或 query 带 pluginId 成功清空', async () => {
  const h = await bootHost();
  try {
    assert.equal((await h.call('/panel/plugin-filters', { method: 'POST', body: {} })).status, 405);
    assert.equal((await h.call('/panel/plugin-filters', { method: 'DELETE' })).status, 400);
    const byBody = await h.call('/panel/plugin-filters', {
      method: 'DELETE', body: { pluginId: 'p1' },
    });
    assert.equal(byBody.status, 200, JSON.stringify(byBody.json));
    assert.equal(byBody.json.ok, true);
    assert.equal(byBody.json.removed, true);
    const byQuery = await h.call('/panel/plugin-filters?pluginId=p1', { method: 'DELETE' });
    assert.equal(byQuery.status, 200, JSON.stringify(byQuery.json));
    assert.equal(h.fwCalls.filter((c) => c.method === 'DELETE' && c.path === '/api/plugins/p1/filter').length, 2);
  } finally { h.off?.(); }
});

test('鉴权：opaque origin / 无 Peer / 非 owner 403；body.actor 不参与判定（不能绕过也不能放行）', async () => {
  const h = await bootHost();
  try {
    const before = h.fwCalls.length;
    const opaque = await h.call('/panel/plugin-filters/plugins', { headers: { origin: 'null' } });
    assert.equal(opaque.status, 403);

    const noPeer = await h.call('/panel/plugin-filters/save', {
      method: 'PUT',
      peer: null,
      body: { pluginId: 'p1', prompt: 'x', expression: "session.kind === 'group'", actor: 'owner' },
    });
    assert.equal(noPeer.status, 403, '没有 Peer 必须 403，即使 body.actor=owner');
    assert.equal(h.fwCalls.length, before, '被拒绝的请求不应触发框架调用');

    const peer403 = await h.call('/panel/plugin-filters/plugins', {
      peer: { id: 'p-other', principal: { kind: 'guest' } },
    });
    assert.equal(peer403.status, 403);

    const actorIgnored = await h.call('/panel/plugin-filters/check', {
      method: 'POST',
      body: { expression: "session.kind === 'group'", actor: 'someone-else' },
    });
    assert.equal(actorIgnored.status, 200, '同源请求即使 body.actor 乱填也应照常处理（不读 actor）');
  } finally { h.off?.(); }
});

test('masterOff 不拦：与 /panel/chat-commands 同口径，enabled=false 仍可读插件列表', async () => {
  const h = await bootHost({ cfg: { enabled: false } });
  try {
    const r = await h.call('/panel/plugin-filters/plugins');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.ok, true);
  } finally { h.off?.(); }
});
