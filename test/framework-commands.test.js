/**
 * 198 · 批14 · U56b-1 框架命令只读展示（dsh-roost 侧）
 *
 * 覆盖任务书 §2 九条：
 *   1. 能力支持 + RPC 成功：frameworkCommands.available/total/rows、key 前缀、截断字段；
 *   2. RPC 参数确为 { includeHidden:true } 且 timeout 3000（mock + AbortSignal.timeout 捕获）；
 *   3. 能力表缺失/旧框架不调用 RPC → {available:false,total:0,rows:[]}；
 *   4. RPC 拒绝/抛错/超时 → 200 + available:false，不 500、至多一次 warn；
 *   5. 既有字段零变化（14/16 场景、framework deepEqual、其余只多 frameworkCommands）；
 *   6. POST /commands/save 对 framework: key → 404 unknown_command，配置不写；
 *   7. 面板 CommandsTab 只读区源码契约（无编辑/禁用入口、旧框架兜底说明）；
 *   8. includeHidden 保留 hidden/aliasOf、去重不重复、>500 截断并标 truncated/total；
 *   9. 安全：白名单映射，截断上限，不透传 secret/path 等额外字段。
 */
import { readClientSource } from './client-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

const noop = () => () => {};

function seedExtension(dir, id = 'bili') {
  const ext = join(dir, 'extensions', id);
  mkdirSync(ext, { recursive: true });
  writeFileSync(join(ext, 'plugin.json'), JSON.stringify({
    api: 1,
    kind: 'dsh-extension',
    id,
    name: 'B站扩展',
    description: '测试扩展',
    transport: 'stdio',
    command: 'node',
    args: ['./s.mjs'],
    serverName: id,
    ui: {
      nav: { label: 'B站', group: 'mods' },
      runtime: 'inprocess',
      entry: 'index.mjs',
      view: { kind: 'list', source: { file: 'data.json' } },
      actions: [{ id: 'refresh', label: '刷新' }],
      commands: [
        { name: 'refresh', aliases: ['刷新'], desc: '刷新列表', action: 'refresh' },
        { name: 'hot', desc: '热门内容', action: 'refresh' },
      ],
    },
  }, null, 2), 'utf8');
  return ext;
}

async function bootHost({ cfg = {}, ext = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-fwcmd-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg), 'utf8');
  if (ext) seedExtension(dir);
  process.env.DSH_ROOST_DATA = dir;

  const routes = new Map();
  const logs = [];
  const fakeCtx = {
    agents: { get: () => null, create: async () => ({ id: 'a1', ctx: { systemPrompt: { context: noop }, tools: {} } }), list: () => [] },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's1' }) },
    systemPrompt: { context: () => noop },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
    config: {},
    logger: { info: () => {}, warn: (m) => logs.push(m), error: (m) => logs.push(m), debug: () => {} },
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

  const call = async (path, { method = 'GET', body = null, raw = undefined, headers = {} } = {}) => {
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
    await handler(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    let fallback = null;
    await Promise.race([finished, new Promise((r) => { fallback = setTimeout(r, 2000); })]);
    if (fallback) clearTimeout(fallback);
    const rawRes = Buffer.concat(chunks);
    let json = null;
    try { json = rawRes.length ? JSON.parse(rawRes.toString('utf8')) : null; } catch { json = null; }
    return { status: res.statusCode, json, raw: rawRes.toString('utf8') };
  };
  return { dir, routes, call, off, logs };
}

/** 假 Roost：/health + SSE /events + /rpc（capabilities / ext.register / commands.list） */
function makeRoostMock() {
  const calls = [];
  const enc = new TextEncoder();
  let sseController = null;
  let seq = 1;
  const state = {
    caps: ['ext.command.reply'],
    mode: 'ok', // ok | reject | throw | timeout
    reply: { ok: true, total: 0, commands: [] },
    connected: false,
  };
  const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), {
    status, headers: { 'content-type': 'application/json' },
  });
  const fetchMock = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname === '/health') return jsonRes({ ok: true });
    if (u.pathname === '/events') {
      if (init.signal?.aborted) throw new Error('aborted');
      const stream = new ReadableStream({
        start(controller) {
          sseController = controller;
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'welcome', seq: 1 })}\n\n`));
          init.signal?.addEventListener('abort', () => {
            try { controller.error(new Error('aborted')); } catch { /* closed */ }
          });
        },
      });
      state.connected = true;
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (u.pathname === '/rpc') {
      const body = JSON.parse(String(init.body || '{}'));
      const method = String(body.method || '');
      const params = body.params || {};
      calls.push({ method, params });
      if (method === 'system.capabilities') {
        return jsonRes({ ok: true, data: state.caps.map((name) => ({ name, scope: 'read', desc: '' })) });
      }
      if (method === 'ext.register') return jsonRes({ ok: true, data: { renamed: [], rejected: [] } });
      if (method === 'commands.list') {
        if (state.mode === 'throw') throw new Error('mock network down');
        if (state.mode === 'timeout') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
        if (state.mode === 'reject') return jsonRes({ ok: false, error: { message: 'rpc boom', code: 'ERR' } }, 500);
        return jsonRes({ ok: true, data: state.reply });
      }
      return jsonRes({ ok: true, data: {} });
    }
    throw new Error(`mock 未覆盖：${String(url)}`);
  };
  const close = () => { try { sseController?.close(); } catch { /* closed */ } };
  return { calls, state, fetchMock, close };
}

async function waitFor(fn, { timeout = 3000, label = '条件' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`等待超时：${label}`);
}

/** 启动宿主 + 假 Roost，等连上并拉到能力表；返回 { h, mock, restore } */
async function bootConnected({ baseCfg = {}, ext = false, caps = ['ext.command.reply'], reply = null, mode = 'ok', connect = true } = {}) {
  const mock = makeRoostMock();
  mock.state.caps = caps;
  if (reply) mock.state.reply = reply;
  mock.state.mode = mode;
  const savedFetch = globalThis.fetch;
  const origTimeout = AbortSignal.timeout;
  const timeouts = [];
  AbortSignal.timeout = function (ms) { timeouts.push(Number(ms)); return origTimeout.call(AbortSignal, ms); };
  globalThis.fetch = mock.fetchMock;
  const h = await bootHost({ cfg: baseCfg, ext });
  if (connect) {
    const conn = await h.call('/config', {
      method: 'POST',
      body: { roostHost: { enabled: true, url: 'http://127.0.0.1:6807', token: 'tk', transport: 'sse' } },
    });
    assert.equal(conn.status, 200, JSON.stringify(conn.json));
    await waitFor(() => mock.state.connected, { label: 'SSE 连接' });
    await waitFor(() => mock.calls.some((c) => c.method === 'system.capabilities')
      || !caps.includes('commands.list'), { label: '能力表刷新' });
    await waitFor(() => mock.calls.some((c) => c.method === 'ext.register'), { label: '首报 ext.register' }).catch(() => {});
    // 等 capabilities 请求确实落地并写入 caps（ext.register 可能在 refresh 后发）
    await new Promise((r) => setTimeout(r, 30));
  }
  const restore = async () => {
    await h.call('/config', { method: 'POST', body: { roostHost: { enabled: false } } }).catch(() => {});
    mock.close();
    h.off?.();
    globalThis.fetch = savedFetch;
    AbortSignal.timeout = origTimeout;
    await new Promise((r) => setTimeout(r, 30));
  };
  return { h, mock, timeouts, restore };
}

const SAMPLE_REPLY = {
  ok: true,
  total: 3,
  commands: [
    {
      name: 'roll', pluginId: 'dice', plugin: '掷骰子', source: 'plugin', desc: '掷骰子',
      usage: '/roll [面数]', pattern: 'roll [面数]', section: '指令',
      admin: false, globalAdmin: false, ownerOnly: false, hidden: false, aliasOf: null,
    },
    {
      name: 'model', pluginId: 'ext:dsh', plugin: 'dsh', source: 'ext', desc: '查看或切换模型',
      usage: '/model', pattern: 'model', section: '指令',
      admin: true, globalAdmin: false, ownerOnly: false, hidden: false, aliasOf: null,
    },
    {
      name: 'help', pluginId: '__core', plugin: '内核', source: 'core', desc: '帮助',
      usage: '/help', pattern: 'help', section: '核心',
      admin: false, globalAdmin: true, ownerOnly: true, hidden: false, aliasOf: null,
    },
  ],
};

/* ---------------- 1. 成功路径字段/映射 ---------------- */

test('T1 能力支持且 RPC 成功：available/total/rows 字段与 key 前缀、截断映射', async () => {
  const b = await bootConnected({
    caps: ['ext.command.reply', 'commands.list'],
    reply: SAMPLE_REPLY,
  });
  try {
    const r = await b.h.call('/panel/chat-commands');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const fc = r.json.frameworkCommands;
    assert.equal(fc.available, true);
    assert.equal(fc.total, 3);
    assert.equal(fc.truncated, undefined, '未截断不带 truncated');
    assert.equal(fc.rows.length, 3);
    assert.deepEqual(fc.rows[0], {
      key: 'framework:dice:roll', name: 'roll', pluginId: 'dice', plugin: '掷骰子',
      source: 'plugin', desc: '掷骰子', usage: '/roll [面数]', pattern: 'roll [面数]',
      section: '指令', admin: false, globalAdmin: false, ownerOnly: false, hidden: false, aliasOf: null,
    });
    assert.deepEqual(fc.rows.map((x) => x.key), ['framework:dice:roll', 'framework:ext:dsh:model', 'framework:__core:help']);
    assert.ok(fc.rows.every((x) => x.key.startsWith('framework:')));
    assert.equal(fc.rows[1].plugin, 'dsh');
    assert.equal(fc.rows[1].admin, true);
    assert.equal(fc.rows[2].ownerOnly, true);
    assert.equal(fc.rows[2].globalAdmin, true);
    assert.match(fc.rows[2].key, /^framework:__core:/);
    // 既有 rows 不被框架命令混入
    assert.equal(r.json.rows.length, 15);
    assert.ok(r.json.rows.every((x) => !x.key.startsWith('framework:')));
  } finally { await b.restore(); }
});

/* ---------------- 2. 调用参数与 timeout ---------------- */

test('T2 RPC 调用参数确为 { includeHidden:true } 且 timeout 3000', async () => {
  const b = await bootConnected({
    caps: ['ext.command.reply', 'commands.list'],
    reply: SAMPLE_REPLY,
  });
  try {
    b.mock.calls.length = 0;
    b.timeouts.length = 0;
    const r = await b.h.call('/panel/chat-commands');
    assert.equal(r.status, 200);
    const listCalls = b.mock.calls.filter((c) => c.method === 'commands.list');
    assert.equal(listCalls.length, 1, '每次 GET 现调一次 commands.list');
    assert.deepEqual(listCalls[0].params, { includeHidden: true }, '必须显式 includeHidden:true');
    assert.ok(b.timeouts.includes(3000), `应使用 3000ms 超时，捕获到的 timeout：${JSON.stringify(b.timeouts)}`);
    // 再 GET 一次仍每次现调（不缓存旧结果）
    await b.h.call('/panel/chat-commands');
    assert.equal(b.mock.calls.filter((c) => c.method === 'commands.list').length, 2);
  } finally { await b.restore(); }
});

/* ---------------- 3. 旧框架/能力缺失不调用 ---------------- */

test('T3 能力表缺失/旧框架：不调用 RPC，available:false,total:0,rows:[]', async () => {
  const b = await bootConnected({
    caps: ['ext.command.reply'], // 旧框架：没有 commands.list
  });
  try {
    b.mock.calls.length = 0;
    const r = await b.h.call('/panel/chat-commands');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.frameworkCommands, { available: false, total: 0, rows: [] });
    assert.equal(b.mock.calls.filter((c) => c.method === 'commands.list').length, 0, '能力表没有 commands.list 不得调用');
    assert.equal(b.h.logs.filter((m) => m.includes('框架插件命令清单读取失败')).length, 0, '旧框架降级不刷 warn');
    // 旧字段仍在
    assert.equal(r.json.rows.length, 15);
    assert.equal(r.json.framework.editable, false);
  } finally { await b.restore(); }
});

/* ---------------- 4. RPC 拒绝/抛错/超时降级 ---------------- */

test('T4 RPC 拒绝/抛错/超时：200 + available:false，不 500，至多一次 warn', async () => {
  const b = await bootConnected({
    caps: ['ext.command.reply', 'commands.list'],
    reply: SAMPLE_REPLY,
  });
  try {
    for (const mode of ['reject', 'throw', 'timeout', 'reject']) {
      b.mock.state.mode = mode;
      const r = await b.h.call('/panel/chat-commands');
      assert.equal(r.status, 200, `${mode} 仍应 200，实际 ${r.status} ${r.raw}`);
      assert.deepEqual(r.json.frameworkCommands, { available: false, total: 0, rows: [] }, `${mode} 降级为空`);
      assert.equal(r.json.ok, true);
    }
    const warns = b.h.logs.filter((m) => m.includes('框架插件命令清单读取失败'));
    assert.equal(warns.length, 1, `多次失败只 warn 一次，实际 ${warns.length}: ${JSON.stringify(warns)}`);
    assert.match(warns[0], /降级为只读说明/);
    // 后来恢复也能继续展示
    b.mock.state.mode = 'ok';
    const ok = await b.h.call('/panel/chat-commands');
    assert.equal(ok.json.frameworkCommands.available, true);
    assert.equal(ok.json.frameworkCommands.rows.length, 3);
  } finally { await b.restore(); }
});

/* ---------------- 5. 既有字段零变化（15/17） ---------------- */

test('T5 既有字段零变化：rows 15/17、framework deepEqual、除 frameworkCommands 外一致', async () => {
  const baseCfg = { commands: { enabled: true, disabled: ['mood'], overrides: { 'host:model': { aliases: ['选模型'], disabledNames: [], cooldownSec: 30, authorities: [4, 5] } } } };
  const strip = (json) => {
    const { frameworkCommands, report, ...rest } = json;
    return rest;
  };
  for (const ext of [false, true]) {
    const old = await bootConnected({ baseCfg, ext, caps: ['ext.command.reply'] });
    let oldJson;
    try {
      const r = await old.h.call('/panel/chat-commands');
      assert.equal(r.status, 200);
      oldJson = r.json;
    } finally { await old.restore(); }
    const neu = await bootConnected({ baseCfg, ext, caps: ['ext.command.reply', 'commands.list'], reply: SAMPLE_REPLY });
    try {
      const r = await neu.h.call('/panel/chat-commands');
      assert.equal(r.status, 200);
      assert.equal(r.json.rows.length, ext ? 17 : 15, `rows 长度应保持 ${ext ? 17 : 15}`);
      assert.deepEqual(r.json.framework, oldJson.framework, 'framework 必须 deepEqual 原值');
      assert.deepEqual(r.json.framework, {
        editable: false,
        note: '框架插件命令由框架注册，本页不可改；重名由框架自动改名',
      });
      assert.deepEqual(r.json.limits, oldJson.limits);
      assert.equal(r.json.revision, oldJson.revision);
      assert.deepEqual(r.json.rows, oldJson.rows, '既有可编辑行不受框架命令影响');
      assert.deepEqual(strip(r.json), strip(oldJson), '除 frameworkCommands 外响应逐字段一致');
      assert.equal(r.json.frameworkCommands.available, true);
    } finally { await neu.restore(); }
  }
});

/* ---------------- 6. POST /commands/save 对 framework: key 仍 404 ---------------- */

test('T6 POST /commands/save 提交 framework: key → 404 unknown_command，不写配置/审计', async () => {
  const h = await bootHost({ cfg: { commands: { enabled: true, overrides: {} } } });
  try {
    const cfgFile = join(h.dir, 'config.json');
    const before = readFileSync(cfgFile, 'utf8');
    for (const body of [
      { key: 'framework:dice:roll', override: { cooldownSec: 5 } },
      { key: 'framework:__core:help', reset: true },
      { key: 'framework:plugin:cmd', enabled: false },
    ]) {
      const r = await h.call('/commands/save', { method: 'POST', body });
      assert.equal(r.status, 404, `${JSON.stringify(body)} 应 404，实际 ${r.status} ${r.raw}`);
      assert.equal(r.json.ok, false);
      assert.equal(r.json.error, 'unknown_command');
      assert.match(r.json.message, /只读|框架插件命令/);
    }
    assert.equal(readFileSync(cfgFile, 'utf8'), before, '配置不能写');
    assert.equal(existsSync(join(h.dir, 'audit.log'))
      ? readFileSync(join(h.dir, 'audit.log'), 'utf8').split('\n').filter((x) => x.includes('commands.save')).length
      : 0, 0, '拒绝不应写审计');
  } finally { h.off?.(); }
});

/* ---------------- 7. 面板渲染契约（源码 + 产物） ---------------- */

test('T7 面板 CommandsTab：只读区渲染且无编辑/禁用入口，旧框架显示只读说明', () => {
  const src = readClientSource('client-src/client.ts');
  const built = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  const start = src.indexOf('function CommandsTab(');
  const end = src.indexOf('function ConfigTab(', start);
  assert.ok(start >= 0 && end > start, '找不到 CommandsTab 切片');
  const block = src.slice(start, end);
  assert.ok(block.includes('view?.frameworkCommands'), '要读取 view.frameworkCommands');
  assert.ok(block.includes('const fwRows = Array.isArray(fwView?.rows)'), '要取只读行数组');
  assert.ok(block.includes('框架插件命令（只读）'), '保留只读区分节标题');
  assert.ok(block.includes('旧框架不支持读取插件命令（此区自动隐藏）'), '旧框架要显示现有只读说明');
  assert.ok(block.includes('fwView?.available && fwRows.length'), '只读区按 available + 非空渲染');
  const a = block.indexOf('fwView?.available && fwRows.length');
  const b = block.indexOf('框架内核保留名', a);
  assert.ok(a >= 0 && b > a, '找不到只读区渲染块');
  const fwBlock = block.slice(a, b);
  for (const field of ['fwRow.key', 'fwRow.name', 'fwRow.desc', 'fwRow.source', 'fwRow.plugin',
    'fwRow.pluginId', 'fwRow.usage', 'fwRow.pattern', 'fwRow.ownerOnly', 'fwRow.admin',
    'fwRow.globalAdmin', 'fwRow.hidden', 'fwRow.aliasOf', '只读，本页不可改']) {
    assert.ok(fwBlock.includes(field), `只读区缺 ${field}`);
  }
  assert.doesNotMatch(fwBlock, /h\('button'|h\('input'|checkbox|openEditor|setEditing|setDraft|setDisabledDraft|commands\/save/,
    '只读区不得出现编辑按钮/禁用勾选/保存入口');
  // 产物同步
  assert.ok(built.includes('旧框架不支持读取插件命令（此区自动隐藏）'), 'client.js 需 build:ts 同步');
  assert.ok(built.includes('fw-commands'), 'client.js 缺只读区容器类');
  assert.ok(built.includes('frameworkCommands'), 'client.js 缺 frameworkCommands 读取');
});

/* ---------------- 8. 隐藏/别名/去重/上限 500 ---------------- */

test('T8 隐藏命令与别名保留、去重、超 500 截断并标 truncated/total', async () => {
  const commands = [];
  commands.push({ name: 'alias-cmd', pluginId: 'p', plugin: 'P', source: 'plugin', desc: 'first', hidden: true, aliasOf: 'main' });
  commands.push({ name: 'alias-cmd', pluginId: 'p', plugin: 'P', source: 'plugin', desc: 'dup', hidden: true, aliasOf: 'main' });
  for (let i = 0; i < 510; i++) {
    commands.push({
      name: `c${String(i).padStart(3, '0')}`, pluginId: 'p', plugin: 'P', source: 'plugin',
      desc: `d${i}`, hidden: i % 2 === 0, aliasOf: i % 3 === 0 ? 'main' : null,
    });
  }
  const b = await bootConnected({
    caps: ['ext.command.reply', 'commands.list'],
    reply: { ok: true, total: 620, commands },
  });
  try {
    const r = await b.h.call('/panel/chat-commands');
    assert.equal(r.status, 200);
    const fc = r.json.frameworkCommands;
    assert.equal(fc.available, true);
    assert.equal(fc.rows.length, 500, '超过 500 只返回前 500');
    assert.equal(fc.truncated, true, '截断必须标记 truncated:true');
    assert.equal(fc.total, 620, 'total 仍为框架总数');
    assert.equal(new Set(fc.rows.map((x) => x.key)).size, 500, 'key 不得重复');
    assert.equal(fc.rows.filter((x) => x.key === 'framework:p:alias-cmd').length, 1, '重复行去重');
    assert.equal(fc.rows[0].hidden, true, 'includeHidden 下 hidden 保留');
    assert.equal(fc.rows[0].aliasOf, 'main', 'aliasOf 保留');
    const even = fc.rows.find((x) => x.name === 'c002');
    assert.equal(even.hidden, true);
    assert.equal(even.aliasOf, null);
    assert.equal(fc.rows.find((x) => x.name === 'c001').hidden, false);
  } finally { await b.restore(); }
});

/* ---------------- 9. 安全：白名单与截断、不泄额外字段 ---------------- */

test('T9 安全白名单：只取契约字段、截断上限、不透传 secret/path，日志不泄漏', async () => {
  const b = await bootConnected({
    caps: ['ext.command.reply', 'commands.list'],
    reply: {
      ok: true,
      total: 1,
      commands: [{
        name: 'x'.repeat(300),
        pluginId: 'p'.repeat(100),
        plugin: 'q'.repeat(100),
        source: 'plugin',
        desc: 'd'.repeat(300),
        usage: 'u'.repeat(300),
        pattern: 'w'.repeat(300),
        section: 's'.repeat(200),
        admin: true, globalAdmin: true, ownerOnly: true, hidden: true,
        aliasOf: 'a'.repeat(200),
        secret: 'TOP_SECRET_TOKEN_ABC',
        apiKey: 'KEY_LEAK_XYZ',
        path: '/etc/passwd',
        token: 'TOKEN_SHOULD_NOT_LEAK',
        env: { HOME: '/root' },
      }],
    },
  });
  try {
    const r = await b.h.call('/panel/chat-commands');
    assert.equal(r.status, 200);
    const row = r.json.frameworkCommands.rows[0];
    assert.deepEqual(Object.keys(row).sort(), [
      'admin', 'aliasOf', 'desc', 'globalAdmin', 'hidden', 'key', 'name', 'ownerOnly',
      'pattern', 'plugin', 'pluginId', 'section', 'source', 'usage',
    ]);
    assert.equal(row.name.length, 120);
    assert.equal(row.pluginId.length, 60);
    assert.equal(row.plugin.length, 60);
    assert.equal(row.desc.length, 160);
    assert.equal(row.usage.length, 120);
    assert.equal(row.pattern.length, 120);
    assert.equal(row.section.length, 60);
    assert.equal(row.aliasOf.length, 120);
    assert.equal(row.key, `framework:${'p'.repeat(60)}:${'x'.repeat(120)}`);
    assert.ok(!r.raw.includes('TOP_SECRET_TOKEN_ABC'), '响应不能含 secret');
    assert.ok(!r.raw.includes('KEY_LEAK_XYZ'), '响应不能含 apiKey');
    assert.ok(!r.raw.includes('TOKEN_SHOULD_NOT_LEAK'), '响应不能含 token');
    assert.ok(!r.raw.includes('/etc/passwd'), '响应不能含 path');
    assert.ok(!r.raw.includes('/root'), '响应不能含 env');
    assert.ok(b.h.logs.every((m) => !String(m).includes('TOP_SECRET_TOKEN_ABC') && !String(m).includes('/etc/passwd')),
      '日志不能泄漏敏感字段');
    assert.equal(({}).secret, undefined, '不得污染原型');
  } finally { await b.restore(); }
});
