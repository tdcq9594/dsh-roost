/**
 * U56：`POST /commands/save` + `GET /panel/chat-commands` 扩展字段
 * 真实路由级测试：起假 ctx 注册路由，打 /roost/api/*。
 *
 * 跑法：node --test test/commands-save-route.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

const noop = () => () => {};

globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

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

async function bootHost({ cfg = {}, ext = false, runServer = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-commands-route-'));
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
      if (!runServer && String(label).includes('收消息服务')) return noop;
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

function auditLines(dir) {
  const file = join(dir, 'audit.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('GET /panel/chat-commands：旧字段保留 + 追加 rows/overrides/reserved/limits/revision/framework', async () => {
  const h = await bootHost({ cfg: { commands: { enabled: true, disabled: ['mood'], overrides: { 'host:model': { aliases: ['选模型'], disabledNames: ['换模型'], cooldownSec: 30, authorities: [4, 5] } } } } });
  try {
    const r = await h.call('/panel/chat-commands');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.ok, true);
    // 旧字段
    assert.equal(r.json.enabled, true);
    assert.deepEqual(r.json.disabled, ['mood']);
    assert.equal(r.json.commands.length, 15);
    assert.equal(r.json.support, false);
    assert.equal(r.json.prefix, '/');
    assert.equal(r.json.report, null);

    // 新字段
    assert.equal(Array.isArray(r.json.rows), true);
    assert.equal(r.json.rows.length, 15);
    assert.equal(r.json.reserved.length, 17);
    assert.ok(r.json.reserved.includes('help') && r.json.reserved.includes('群插件'));
    assert.deepEqual(r.json.limits, { maxAliases: 4, maxCustomAliases: 4, maxCooldownSec: 86400, maxAuthorities: 5 });
    assert.equal(typeof r.json.revision, 'string');
    assert.ok(r.json.revision.length > 0, 'revision 是 configRevision 内容哈希');
    assert.deepEqual(r.json.framework, {
      editable: false,
      note: '框架插件命令由框架注册，本页不可改；重名由框架自动改名',
    });
    assert.deepEqual(r.json.overrides, {
      'host:model': { aliases: ['选模型'], disabledNames: ['换模型'], cooldownSec: 30, authorities: [4, 5] },
    });

    const model = r.json.rows.find((x) => x.key === 'host:model');
    assert.equal(model.name, 'model');
    assert.equal(model.source, 'host');
    assert.equal(model.ownerId, '');
    assert.equal(model.ownerName, 'DSH 内置');
    assert.match(model.desc, /模型/);
    assert.match(model.usage, /^\/model/);
    assert.deepEqual(model.declaredAliases, ['模型', '换模型']);
    assert.deepEqual(model.customAliases, ['选模型']);
    assert.deepEqual(model.disabledNames, ['换模型']);
    assert.equal(model.cooldownSec, 30);
    assert.deepEqual(model.authorities, [4, 5]);
    assert.deepEqual(model.declaredGate, { admin: true, ownerOnly: false });
    assert.equal(model.effectiveDisabled, false);
    assert.equal(model.hidden, false);
    assert.equal(model.editable, true);
    const t = (n) => model.triggers.find((x) => x.name === n);
    assert.deepEqual(t('model'), { name: 'model', kind: 'primary', enabled: true });
    assert.deepEqual(t('换模型'), { name: '换模型', kind: 'declared', enabled: false });
    assert.deepEqual(t('选模型'), { name: '选模型', kind: 'custom', enabled: true });

    const mood = r.json.rows.find((x) => x.key === 'host:mood');
    assert.equal(mood.effectiveDisabled, true, 'legacy commands.disabled 折算为 effectiveDisabled');
    assert.ok(mood.triggers.every((x) => x.enabled === false));

    const reset = r.json.rows.find((x) => x.key === 'host:reset');
    assert.deepEqual(reset.authorities, [5], 'ownerOnly 默认权限显示为声明门允许档');

    const post = await h.call('/panel/chat-commands', { method: 'POST', body: {} });
    assert.equal(post.status, 405, '读接口仍只读');
  } finally { h.off?.(); }
});

test('GET：扩展 ui.commands 以 ext:<id>:<name> 列入 rows；无效/MCP 扩展不列', async () => {
  const h = await bootHost({ ext: true });
  try {
    const r = await h.call('/panel/chat-commands');
    assert.equal(r.status, 200);
    assert.equal(r.json.rows.length, 17, '15 宿主 + 2 扩展');
    const ext = r.json.rows.find((x) => x.key === 'ext:bili:refresh');
    assert.ok(ext, '缺扩展命令行');
    assert.equal(ext.name, 'refresh');
    assert.equal(ext.source, 'ext');
    assert.equal(ext.ownerId, 'bili');
    assert.equal(ext.ownerName, 'B站扩展');
    assert.deepEqual(ext.declaredAliases, ['刷新']);
    assert.deepEqual(ext.declaredGate, { admin: false, ownerOnly: false });
    assert.equal(ext.usage, '/refresh');
  } finally { h.off?.(); }
});

test('POST /commands/save：保存覆盖、整条替换、override:null 与 reset:true 删除、审计与落盘', async () => {
  const h = await bootHost();
  try {
    const g0 = await h.call('/panel/chat-commands');
    const rev0 = g0.json.revision;

    const save = await h.call('/commands/save', {
      method: 'POST',
      body: {
        revision: rev0,
        key: 'host:model',
        override: { aliases: [' 选模型 '], disabledNames: ['换模型'], cooldownSec: 30, authorities: [5, 4, 4] },
      },
    });
    assert.equal(save.status, 200, JSON.stringify(save.json));
    assert.equal(save.json.ok, true);
    assert.equal(save.json.key, 'host:model');
    assert.deepEqual(save.json.override, { aliases: ['选模型'], disabledNames: ['换模型'], cooldownSec: 30, authorities: [4, 5] });
    assert.equal(save.json.enabled, true);
    assert.notEqual(save.json.revision, rev0, '保存后 revision 变化');
    assert.ok(save.json.report === null || typeof save.json.report === 'object');

    const onDisk = JSON.parse(readFileSync(join(h.dir, 'config.json'), 'utf8'));
    assert.deepEqual(onDisk.commands.overrides['host:model'], {
      aliases: ['选模型'], disabledNames: ['换模型'], cooldownSec: 30, authorities: [4, 5],
    });
    assert.deepEqual(onDisk.commands.disabled, []);
    assert.equal(onDisk.commands.enabled, true);

    let rows = (await h.call('/panel/chat-commands')).json.rows;
    let model = rows.find((x) => x.key === 'host:model');
    assert.deepEqual(model.customAliases, ['选模型']);
    assert.deepEqual(model.disabledNames, ['换模型']);
    assert.equal(model.cooldownSec, 30);
    assert.deepEqual(model.authorities, [4, 5]);

    // 整条替换（非深合并）：新对象省略的字段回落默认
    const replace = await h.call('/commands/save', {
      method: 'POST',
      body: { key: 'host:model', override: { aliases: [], disabledNames: [], cooldownSec: 0, authorities: [] } },
    });
    assert.equal(replace.status, 200, JSON.stringify(replace.json));
    assert.deepEqual(replace.json.override, { aliases: [], disabledNames: [], cooldownSec: 0, authorities: [] });
    const afterReplace = JSON.parse(readFileSync(join(h.dir, 'config.json'), 'utf8'));
    assert.deepEqual(afterReplace.commands.overrides['host:model'], { aliases: [], disabledNames: [], cooldownSec: 0, authorities: [] });

    // override:null 删除
    const del = await h.call('/commands/save', {
      method: 'POST', body: { key: 'host:model', override: null },
    });
    assert.equal(del.status, 200, JSON.stringify(del.json));
    assert.equal(del.json.override, null);
    const afterDel = JSON.parse(readFileSync(join(h.dir, 'config.json'), 'utf8'));
    assert.equal('host:model' in afterDel.commands.overrides, false, '删除后磁盘不留空壳');

    // reset:true 删除
    await h.call('/commands/save', {
      method: 'POST', body: { key: 'host:effort', override: { aliases: ['想久点'], disabledNames: [], cooldownSec: 5, authorities: [] } },
    });
    const reset = await h.call('/commands/save', {
      method: 'POST', body: { key: 'host:effort', reset: true },
    });
    assert.equal(reset.status, 200, JSON.stringify(reset.json));
    assert.equal(reset.json.override, null);
    const afterReset = JSON.parse(readFileSync(join(h.dir, 'config.json'), 'utf8'));
    assert.equal('host:effort' in afterReset.commands.overrides, false);

    // enabled 单独保存
    const off = await h.call('/commands/save', { method: 'POST', body: { enabled: false } });
    assert.equal(off.status, 200, JSON.stringify(off.json));
    assert.equal(off.json.enabled, false);
    assert.equal(JSON.parse(readFileSync(join(h.dir, 'config.json'), 'utf8')).commands.enabled, false);
    const on = await h.call('/commands/save', { method: 'POST', body: { enabled: true } });
    assert.equal(on.status, 200);
    assert.equal(on.json.enabled, true);

    // 审计
    const audits = auditLines(h.dir);
    const saveAudits = audits.filter((x) => x.op === 'commands.save');
    assert.ok(saveAudits.length >= 6, `应有保存审计行，实际 ${saveAudits.length}`);
    const first = saveAudits.find((x) => String(x.note || '').includes('host:model aliases=1'));
    assert.ok(first, '审计 note 带 key 与计数');
    assert.equal(first.chatId, 'panel');
    assert.equal(first.peer, 'owner');
    assert.ok(saveAudits.some((x) => String(x.note).includes('host:model reset')));
  } finally { h.off?.(); }
});

test('POST /commands/save：扩展命令覆盖可存；别名冲突/保留名/规范冲突 409', async () => {
  const h = await bootHost({ ext: true });
  try {
    // 扩展命令覆盖
    const r = await h.call('/commands/save', {
      method: 'POST',
      body: {
        key: 'ext:bili:refresh',
        override: { aliases: ['刷一下'], disabledNames: ['刷新'], cooldownSec: 5, authorities: [4, 5] },
      },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.override, { aliases: ['刷一下'], disabledNames: ['刷新'], cooldownSec: 5, authorities: [4, 5] });
    const rows = (await h.call('/panel/chat-commands')).json.rows;
    const ext = rows.find((x) => x.key === 'ext:bili:refresh');
    assert.deepEqual(ext.customAliases, ['刷一下']);
    assert.deepEqual(ext.disabledNames, ['刷新']);
    assert.equal(ext.cooldownSec, 5);

    // 别名撞宿主其它命令的声明别名
    const a1 = await h.call('/commands/save', {
      method: 'POST', body: { key: 'host:effort', override: { aliases: ['换模型'] } },
    });
    assert.equal(a1.status, 409);
    assert.equal(a1.json.error, 'alias_conflict');

    // 别名撞其它扩展命令主名
    const a2 = await h.call('/commands/save', {
      method: 'POST', body: { key: 'ext:bili:hot', override: { aliases: ['refresh'] } },
    });
    assert.equal(a2.status, 409);
    assert.equal(a2.json.error, 'alias_conflict');

    // 别名撞已有覆盖里的自定义别名
    const a3 = await h.call('/commands/save', {
      method: 'POST', body: { key: 'host:effort', override: { aliases: ['刷一下'] } },
    });
    assert.equal(a3.status, 409);
    assert.equal(a3.json.error, 'alias_conflict');

    // 保留名（框架内核 17 条）
    for (const reserved of ['help', 'ping', '群插件', 'reload']) {
      const a4 = await h.call('/commands/save', {
        method: 'POST', body: { key: 'host:effort', override: { aliases: [reserved] } },
      });
      assert.equal(a4.status, 409, `${reserved} 应被保留名挡下`);
      assert.equal(a4.json.error, 'reserved_name');
    }

    // 撞已禁用的旧名字也 409（换模型属于 model，虽然 model 被禁用了别名）
    await h.call('/commands/save', {
      method: 'POST', body: { key: 'host:model', override: { disabledNames: ['换模型'] } },
    });
    const a5 = await h.call('/commands/save', {
      method: 'POST', body: { key: 'host:effort', override: { aliases: ['换模型'] } },
    });
    assert.equal(a5.status, 409);
    assert.equal(a5.json.error, 'alias_conflict');
  } finally { h.off?.(); }
});

test('POST /commands/save：400 坏 JSON/缺参/非法字段、404 未知 key、409 revision、413 超体、405 非 POST', async () => {
  const h = await bootHost({ ext: true });
  try {
    const auditBefore = auditLines(h.dir).length;
    const r405 = await h.call('/commands/save', { method: 'GET' });
    assert.equal(r405.status, 405);

    const rBadJson = await h.call('/commands/save', { method: 'POST', raw: '{bad json' });
    assert.equal(rBadJson.status, 400);
    assert.equal(rBadJson.json.error, 'bad_request');

    const rEmpty = await h.call('/commands/save', { method: 'POST', body: {} });
    assert.equal(rEmpty.status, 400);
    assert.match(rEmpty.json.message, /key|enabled/);

    for (const badKey of ['', 'model', 'host:Model', 'host:model:x', 'ext:Bili:refresh']) {
      const r = await h.call('/commands/save', { method: 'POST', body: { key: badKey, override: {} } });
      assert.equal(r.status, 400, `key=${badKey} 应 400`);
      assert.equal(r.json.error, 'bad_request');
    }

    const fieldCases = [
      { aliases: 'x' },
      { aliases: ['bad name'] },
      { aliases: ['/模型'] },
      { aliases: ['x'.repeat(17)] },
      { aliases: ['模型'] }, // 撞自身声明别名
      { aliases: ['model'] }, // 撞自身主名
      { aliases: ['a', 'b', 'c'] }, // model 声明 2 + 3 = 5 > 4
      { disabledNames: '换模型' },
      { disabledNames: ['随便一个'] },
      { cooldownSec: -1 },
      { cooldownSec: 86401 },
      { cooldownSec: '30' },
      { cooldownSec: 1.2, aliases: [] }, // 允许取整，但单独验证见下
      { authorities: [0] },
      { authorities: [6] },
      { authorities: [2.5] },
      { authorities: ['5'] },
    ];
    for (const ov of fieldCases) {
      const r = await h.call('/commands/save', { method: 'POST', body: { key: 'host:model', override: ov } });
      if (ov.cooldownSec === 1.2) {
        assert.equal(r.status, 200, '小数冷却可四舍五入');
        continue;
      }
      assert.equal(r.status, 400, `override=${JSON.stringify(ov)} 应 400，实际 ${r.status} ${JSON.stringify(r.json)}`);
    }
    const unknownName = await h.call('/commands/save', {
      method: 'POST', body: { key: 'host:model', override: { disabledNames: ['随便一个'] } },
    });
    assert.equal(unknownName.json.error, 'unknown_name');

    const authOwner = await h.call('/commands/save', {
      method: 'POST', body: { key: 'host:model', override: { authorities: [1] } },
    });
    assert.equal(authOwner.status, 400, 'admin 声明门不允许把权限降到 1');
    const authOwnerOnly = await h.call('/commands/save', {
      method: 'POST', body: { key: 'host:reset', override: { authorities: [4] } },
    });
    assert.equal(authOwnerOnly.status, 400, 'ownerOnly 只允许 5');

    const r404a = await h.call('/commands/save', {
      method: 'POST', body: { key: 'host:nope', override: {} },
    });
    assert.equal(r404a.status, 404);
    assert.equal(r404a.json.error, 'unknown_command');
    const r404b = await h.call('/commands/save', {
      method: 'POST', body: { key: 'ext:ghost:refresh', override: {} },
    });
    assert.equal(r404b.status, 404);
    const r404c = await h.call('/commands/save', {
      method: 'POST', body: { key: 'ext:bili:nope', override: {} },
    });
    assert.equal(r404c.status, 404);

    const rev = (await h.call('/panel/chat-commands')).json.revision;
    const r409 = await h.call('/commands/save', {
      method: 'POST', body: { revision: 'stale', key: 'host:model', override: {} },
    });
    assert.equal(r409.status, 409);
    assert.equal(r409.json.error, 'revision_conflict');
    assert.equal(typeof r409.json.revision, 'string');
    const okRev = await h.call('/commands/save', {
      method: 'POST', body: { revision: rev, key: 'host:model', override: {} },
    });
    assert.equal(okRev.status, 200);

    const big = '{"key":"host:model","override":{},"pad":"' + 'x'.repeat(70 * 1024) + '"}';
    const r413 = await h.call('/commands/save', { method: 'POST', raw: big });
    assert.equal(r413.status, 413);
    assert.equal(r413.json.error, 'payload_too_large');

    const rCt = await h.call('/commands/save', {
      method: 'POST', body: { key: 'host:model', override: {} },
      headers: { 'content-type': 'text/plain' },
    });
    assert.equal(rCt.status, 400);

    // 失败不写审计（只有上面的成功保存写）
    const auditRows = auditLines(h.dir);
    assert.ok(auditRows.length >= auditBefore, '审计文件仍可读');
    assert.ok(auditRows.slice(auditBefore).every((x) => x.op === 'commands.save'));
  } finally { h.off?.(); }
});

/* ------------------------------------------------------------------ */
/* 宿主接线：假 Roost（/health + SSE /events + /rpc）捕获 ext.register  */
/* ------------------------------------------------------------------ */

function makeRoostMock() {
  const calls = [];
  const replies = [];
  const enc = new TextEncoder();
  let sseController = null;
  let seq = 1;
  const state = { roleBucket: 'owner', failRoles: false, connected: false };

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
        return jsonRes({ ok: true, data: [{ name: 'ext.command.reply', scope: 'message', desc: '' }] });
      }
      if (method === 'ext.register') {
        state.lastRegister = params;
        return jsonRes({ ok: true, data: { renamed: state.renamed ?? [], rejected: [] } });
      }
      if (method === 'roles.resolve') {
        if (state.failRoles) return jsonRes({ ok: false, error: { message: 'roles boom', code: 'ERR' } }, 500);
        return jsonRes({ ok: true, data: { bucket: state.roleBucket } });
      }
      if (method === 'ext.command.reply') {
        replies.push(params);
        return jsonRes({ ok: true, data: {} });
      }
      return jsonRes({ ok: true, data: {} });
    }
    throw new Error(`mock 未覆盖：${String(url)}`);
  };

  const pushCommand = (data) => {
    if (!sseController) throw new Error('SSE 还没连上');
    const frame = { type: 'event', seq: ++seq, event: 'ext.command.request', data };
    sseController.enqueue(enc.encode(`data: ${JSON.stringify(frame)}\n\n`));
  };
  const close = () => { try { sseController?.close(); } catch { /* closed */ } };
  return { calls, replies, state, fetchMock, pushCommand, close };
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

test('命令回执：重名后的触发词仍查原命令权限、冷却，伪造或过期改名不生效', async (t) => {
  const mock = makeRoostMock();
  mock.state.renamed = [{ plugin: 'dsh', from: 'model', to: 'dsh-model' }];
  const savedFetch = globalThis.fetch;
  globalThis.fetch = mock.fetchMock;
  const h = await bootHost({ cfg: { commands: { enabled: true, overrides: {
    'host:model': { authorities: [4, 5], cooldownSec: 30 },
  } } } });
  t.after(async () => {
    await h.call('/config', { method: 'POST', body: { roostHost: { enabled: false } } });
    mock.close();
    h.off?.();
    globalThis.fetch = savedFetch;
  });
  await h.call('/config', { method: 'POST', body: {
    roostHost: { enabled: true, url: 'http://127.0.0.1:6807', token: 'tk', transport: 'sse' },
  } });
  await waitFor(() => mock.state.lastRegister);
  const send = async (requestId, command) => {
    mock.pushCommand({ requestId, target: 'host', name: 'model', msg: {
      command, content: '/' + command, chat: { chatId: 'g1', kind: 'group' }, sender: { openid: 'u1' }, args: [],
    } });
    return (await waitFor(() => mock.replies.find((r) => r.requestId === requestId))).reply;
  };
  mock.state.roleBucket = 'member';
  assert.match(await send('member', 'dsh-model'), /权限不够/);
  mock.state.roleBucket = 'owner';
  assert.match(await send('owner', 'dsh-model'), /本会话模型/);
  assert.match(await send('alias', '模型'), /秒后才能再用/);
  assert.match(await send('unknown', 'other-model'), /已被禁用/);
  mock.state.renamed = [];
  const first = mock.state.lastRegister;
  await h.call('/commands/save', { method: 'POST', body: { key: 'host:effort', override: { aliases: ['思索'] } } });
  await waitFor(() => mock.state.lastRegister !== first);
  assert.match(await send('stale', 'dsh-model'), /已被禁用/);
});

test('宿主接线：extCatalog/reportExtCatalog 上报受禁用名/别名影响；保存后重报一次', async () => {
  const roostMock = makeRoostMock();
  const savedFetch = globalThis.fetch;
  globalThis.fetch = roostMock.fetchMock;
  const h = await bootHost({
    ext: true,
    cfg: {
      commands: {
        enabled: true,
        disabled: ['mood'],
        overrides: {
          'host:model': { aliases: ['选模型'], disabledNames: ['换模型'], cooldownSec: 0, authorities: [] },
          'host:dstatus': { aliases: [], disabledNames: ['dstatus'], cooldownSec: 0, authorities: [] },
          'ext:bili:refresh': { aliases: ['刷一下'], disabledNames: ['刷新'], cooldownSec: 0, authorities: [] },
          'ext:bili:hot': { aliases: [], disabledNames: ['hot'], cooldownSec: 0, authorities: [] },
        },
      },
    },
  });
  try {
    const conn = await h.call('/config', {
      method: 'POST',
      body: { roostHost: { enabled: true, url: 'http://127.0.0.1:6807', token: 'tk', transport: 'sse' } },
    });
    assert.equal(conn.status, 200, JSON.stringify(conn.json));
    const firstReg = await waitFor(
      () => roostMock.calls.find((c) => c.method === 'ext.register'),
      { label: '首次 ext.register 上报' },
    );
    const hostCmds = firstReg.params.host.commands;
    assert.equal(hostCmds.some((c) => c.name === 'mood'), false, 'legacy commands.disabled 的宿命令不上报');
    const model = hostCmds.find((c) => c.name === 'model');
    assert.deepEqual(model.aliases, ['模型', '选模型'], '声明别名在自定义前；被禁的「换模型」剔除');
    const dstatus = hostCmds.find((c) => c.name === 'dstatus');
    assert.equal(dstatus.hidden, true, '主名被禁但声明别名仍可用 → 保留主名 hidden');
    assert.deepEqual(dstatus.aliases, ['状态']);
    assert.equal('hidden' in hostCmds.find((c) => c.name === 'effort'), false);

    const exts = firstReg.params.extensions;
    assert.equal(exts.length, 1);
    assert.equal(exts[0].id, 'bili');
    assert.equal(exts[0].commands.length, 1, 'hot 全部触发名被禁 → 整条不上报');
    assert.equal(exts[0].commands[0].name, 'refresh');
    assert.deepEqual(exts[0].commands[0].aliases, ['刷一下'], '被禁的声明别名「刷新」剔除，自定义别名保留');
    assert.equal('hidden' in exts[0].commands[0], false);

    const registerCountBefore = roostMock.calls.filter((c) => c.method === 'ext.register').length;
    const save = await h.call('/commands/save', {
      method: 'POST',
      body: { key: 'host:effort', override: { aliases: ['想久点'], disabledNames: [], cooldownSec: 0, authorities: [] } },
    });
    assert.equal(save.status, 200, JSON.stringify(save.json));
    await waitFor(
      () => roostMock.calls.filter((c) => c.method === 'ext.register').length > registerCountBefore,
      { label: '保存后重报一次' },
    );
    const later = roostMock.calls.filter((c) => c.method === 'ext.register').at(-1);
    const effort = later.params.host.commands.find((c) => c.name === 'effort');
    assert.deepEqual(effort.aliases, ['思考', '想久点'], '保存后新别名立刻进入下一次上报');
  } finally {
    await h.call('/config', { method: 'POST', body: { roostHost: { enabled: false } } }).catch(() => {});
    roostMock.close();
    h.off?.();
    globalThis.fetch = savedFetch;
    await new Promise((r) => setTimeout(r, 30));
  }
});

test('宿主接线：handleExtCommandRequest 用 msg.command 判禁用/权限/冷却，拒绝走 ok:true + 文案', async () => {
  const roostMock = makeRoostMock();
  const savedFetch = globalThis.fetch;
  globalThis.fetch = roostMock.fetchMock;
  const h = await bootHost({
    ext: true,
    cfg: {
      commands: {
        enabled: true,
        disabled: ['mood'],
        overrides: {
          'host:model': {
            aliases: ['选模型'], disabledNames: ['换模型'], cooldownSec: 30, authorities: [4, 5],
          },
          'ext:bili:refresh': { aliases: ['刷一下'], disabledNames: ['刷新'], cooldownSec: 0, authorities: [] },
        },
      },
    },
  });
  try {
    const conn = await h.call('/config', {
      method: 'POST',
      body: { roostHost: { enabled: true, url: 'http://127.0.0.1:6807', token: 'tk', transport: 'sse' } },
    });
    assert.equal(conn.status, 200, JSON.stringify(conn.json));
    await waitFor(() => roostMock.calls.some((c) => c.method === 'ext.register'), { label: '首报' });
    const baseMsg = (over = {}) => ({
      chat: { chatId: 'g1', kind: 'group', ...(over.chat || {}) },
      sender: { openid: 'u1', name: '张三', ...(over.sender || {}) },
      args: [], content: '/model',
      ...over,
    });
    const sendHost = async (requestId, { name = 'model', msg }) => {
      roostMock.pushCommand({ requestId, target: 'host', name, msg });
      return await waitFor(
        () => roostMock.replies.find((r) => r.requestId === requestId),
        { label: `回执 ${requestId}` },
      );
    };

    // 1) 触发名禁用：data.name 是主名 model，真实触发词「换模型」被禁 → ok:true + 文案
    const r1 = await sendHost('req-disabled-alias', {
      name: 'model',
      msg: baseMsg({ command: '换模型', content: '/换模型' }),
    });
    assert.equal(r1.ok, true, '策略拒绝不能 ok:false（框架会当内部故障）');
    assert.equal(r1.reply, '这个命令已被禁用');
    assert.equal(roostMock.calls.some((c) => c.method === 'roles.resolve' && c.params.userId === 'u1'), false,
      '触发名禁用先于权限查询');

    // 2) legacy commands.disabled 整条禁用
    const r2 = await sendHost('req-legacy-disabled', {
      name: 'mood', msg: baseMsg({ command: 'mood', content: '/mood' }),
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.reply, '这个命令已被禁用');

    // 3) 权限不足：roles.resolve 回 member → ok:true + 权限文案
    roostMock.state.roleBucket = 'member';
    const r3 = await sendHost('req-forbidden', {
      name: 'model', msg: baseMsg({ command: 'model' }),
    });
    assert.equal(r3.ok, true, '权限拒绝也是 ok:true + 文案');
    assert.match(r3.reply, /权限不够/);
    assert.ok(roostMock.calls.some((c) => c.method === 'roles.resolve' && c.params.userId === 'u1'),
      '配置了 authorities 要查 roles.resolve');

    // 4) roles.resolve 失败按无权限拒（fail-closed）
    roostMock.state.failRoles = true;
    const r4 = await sendHost('req-roles-fail', {
      name: 'model', msg: baseMsg({ command: 'model' }),
    });
    assert.equal(r4.ok, true);
    assert.match(r4.reply, /权限不够/);
    roostMock.state.failRoles = false;

    // 5) owner 通过权限后执行；再发一次触发冷却（剩余秒数提示）
    roostMock.state.roleBucket = 'owner';
    const r5 = await sendHost('req-owner-ok', {
      name: 'model', msg: baseMsg({ command: 'model' }),
    });
    assert.equal(r5.ok, true);
    assert.match(r5.reply, /本会话模型/);
    const r6 = await sendHost('req-cooldown', {
      name: 'model', msg: baseMsg({ command: 'model' }),
    });
    assert.equal(r6.ok, true);
    assert.match(r6.reply, /^这个命令 \d+ 秒后才能再用$/);
    // 别的用户不共享这个冷却
    const r7 = await sendHost('req-other-user', {
      name: 'model', msg: baseMsg({ command: 'model', sender: { openid: 'u2' } }),
    });
    assert.match(r7.reply, /本会话模型/);

    // 6) 扩展命令也按 msg.command 判禁用触发名，ok:true + 文案
    roostMock.pushCommand({
      requestId: 'req-ext-disabled',
      target: 'ext',
      extId: 'bili',
      name: 'refresh',
      msg: baseMsg({ command: '刷新', content: '/刷新' }),
    });
    const r8 = await waitFor(() => roostMock.replies.find((r) => r.requestId === 'req-ext-disabled'), { label: '扩展回执' });
    assert.equal(r8.ok, true);
    assert.equal(r8.reply, '这个命令已被禁用');
  } finally {
    await h.call('/config', { method: 'POST', body: { roostHost: { enabled: false } } }).catch(() => {});
    roostMock.close();
    h.off?.();
    globalThis.fetch = savedFetch;
    await new Promise((r) => setTimeout(r, 30));
  }
});
