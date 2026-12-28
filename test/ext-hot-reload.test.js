/**
 * B2 · 104 子方案 §Q3 / §4.2 / §4.3 / §6 B2：开发者模式 + 热重载
 * ============================================================
 *
 * 覆盖三块：
 *   1. 模块层（真 worker_threads / 真 import）：
 *      · worker 缺口证明（改入口未重载仍是旧结果）→ 指纹换新后新入口生效（先起新后停旧）；
 *      · 新 worker 入口写坏 → 旧 worker 仍可用、调用返回 fail；
 *      · 入口指纹不变不重启；
 *      · inprocess：改入口 → reloadInProcess 后新动作生效；字符串 id 清缓存；
 *      · perScript.disabled / scripts.enabled=false → 返回停用不重启。
 *   2. 配置层：DEFAULTS.extensions.devMode/toolDebug/toolDebugAllowRun 默认 false，
 *      读盘 / 写盘归一化（'true'/'false' 字符串收敛，认不出回落 false）。
 *   3. 路由层（bootHost 夹具）：devMode=false → dev_disabled 且零动作；bad_id /
 *      not_found；MCP → needDshReconnect 不抛；inprocess 扩展 / worker 脚本热重载；
 *      worker 坏入口 → 健康表 fail 且旧 worker 仍可用。
 *   4. 静态切片：OP_SCOPE 归属 ext:manage、host case 关键分支、client 重载按钮。
 *
 * 跑法：node --test test/ext-hot-reload.test.js（需先 npm run build:ts）
 */

import { readClientSource } from './client-source.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import {
  runInProcessAction, warmInProcess, reloadInProcess,
  isInProcessWarm, forgetInProcess, clearInProcessCache,
} from '../src/ext-inprocess.js';
import { OP_SCOPE, allowsOp } from '../src/ext-quick-scopes.js';
import { DEFAULTS, normalizeExtensionsCfg, loadConfig, saveConfig } from '../src/config.js';
import { MANIFEST_FILE } from '../src/ext-registry.js';
import { SCRIPT_ENTRY, SCRIPT_SOURCE_FILE } from '../src/ext-script-perms.js';

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

let seq = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const logsOf = () => {
  const lines = [];
  const log = { warn: (m) => lines.push(String(m)), info: () => {}, debug: () => {} };
  return { lines, log };
};

function makeScript(source, { perms = ['panel:action'], runtime = 'worker' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-hot-'));
  HOMES.push(root);
  writeFileSync(join(root, 'index.mjs'), source, 'utf8');
  return { id: `h${++seq}`, root, entry: 'index.mjs', perms, script: true, runtime };
}

function makeInproc(source) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-hot-inproc-'));
  HOMES.push(root);
  writeFileSync(join(root, 'main.mjs'), source, 'utf8');
  return { id: `hi${++seq}`, root, entry: 'main.mjs' };
}

async function stopExt(ext, lines) {
  forgetInProcess(ext.id);
  if (lines) {
    const deadline = Date.now() + 800;
    while (Date.now() < deadline && !lines.some((l) => /退出/.test(l))) await sleep(10);
  }
  try { rmSync(ext.root, { recursive: true, force: true }); } catch { /* Windows 偶发 EBUSY */ }
}

const WORKER_SRC = (v) => `
export function createActions() {
  return { ping: () => '${v}' };
}
`;
const INPROC_SRC = (v) => `
export function createActions() {
  return { ping: () => '${v}' };
}
`;
/** 经宿主 `/quick extensions.ui.action` 调用时，返回值必须是对象（宿主取 out.data） */
const HOST_WORKER_SRC = (v) => `
export function createActions() {
  return { ping: () => ({ ok: true, data: '${v}' }) };
}
`;
const HOST_INPROC_SRC = (v) => `
export function createActions() {
  return { ping: () => ({ ok: true, data: '${v}' }) };
}
`;

/* ------------------------------------------------------------------------- */
/* 一、模块层：worker 指纹换新                                                */
/* ------------------------------------------------------------------------- */

test('B2-worker-1 修前必绿缺口：改入口未重载，动作仍是旧结果 a', { timeout: 15000 }, async () => {
  const ext = makeScript(WORKER_SRC('a'));
  const { lines, log } = logsOf();
  try {
    const warm = await warmInProcess({ ...ext, runtime: 'worker', log });
    assert.equal(warm.ok, true, `warm 失败：${warm.reason || ''}`);
    const before = await runInProcessAction({ ...ext, action: 'ping', runtime: 'worker', log });
    assert.equal(before.handled, true);
    assert.equal(before.result, 'a');

    /** 改入口内容，但**不**重载：现有 worker 仍跑旧模块 */
    writeFileSync(join(ext.root, 'index.mjs'), WORKER_SRC('b'), 'utf8');
    const gap = await runInProcessAction({ ...ext, action: 'ping', runtime: 'worker', log });
    assert.equal(gap.handled, true);
    assert.equal(gap.result, 'a', '缺口证明：改入口后不重载，worker 仍返回旧结果');
  } finally {
    await stopExt(ext, lines);
  }
});

test('B2-worker-2 指纹换新：先起新后停旧，新入口 b 生效', { timeout: 15000 }, async () => {
  const ext = makeScript(WORKER_SRC('a'));
  const { lines, log } = logsOf();
  try {
    const warm = await warmInProcess({ ...ext, runtime: 'worker', log });
    assert.equal(warm.ok, true);
    writeFileSync(join(ext.root, 'index.mjs'), WORKER_SRC('b'), 'utf8');
    const r = await reloadInProcess({ ...ext, runtime: 'worker', log, config: {}, secrets: {}, env: {} });
    assert.equal(r.ok, true, `reload 失败：${r.reason || ''}`);
    assert.equal(r.mode, 'worker');
    const out = await runInProcessAction({ ...ext, action: 'ping', runtime: 'worker', log });
    assert.equal(out.handled, true);
    assert.equal(out.result, 'b', '重载后必须跑新入口');
    assert.ok(lines.some((l) => /stop：reload/.test(l)), '旧 worker 应在新 worker 就绪后被 stop(reload)');
  } finally {
    await stopExt(ext, lines);
  }
});

test('B2-worker-3 新入口写坏：保留旧 worker 可用 + 返回 fail', { timeout: 15000 }, async () => {
  const ext = makeScript(WORKER_SRC('a'));
  const { lines, log } = logsOf();
  try {
    const warm = await warmInProcess({ ...ext, runtime: 'worker', log });
    assert.equal(warm.ok, true);
    writeFileSync(join(ext.root, 'index.mjs'), 'export function createActions( {', 'utf8');
    const r = await reloadInProcess({ ...ext, runtime: 'worker', log, config: {}, secrets: {}, env: {} });
    assert.equal(r.ok, false, '坏入口应返回失败');
    assert.ok(String(r.reason || '').length > 0, '失败要带 reason');
    assert.equal(isInProcessWarm(ext.id), true, '旧 worker 仍应可用');
    const out = await runInProcessAction({ ...ext, action: 'ping', runtime: 'worker', log });
    assert.equal(out.handled, true);
    assert.equal(out.result, 'a', '新起失败后旧 worker 仍返回旧结果');
  } finally {
    await stopExt(ext, lines);
  }
});

test('B2-worker-4 入口指纹不变：不重启 worker（无 stop 日志）', { timeout: 15000 }, async () => {
  const ext = makeScript(WORKER_SRC('a'));
  const { lines, log } = logsOf();
  try {
    assert.equal((await warmInProcess({ ...ext, runtime: 'worker', log })).ok, true);
    const again = await warmInProcess({ ...ext, runtime: 'worker', log });
    assert.equal(again.ok, true);
    assert.equal(lines.some((l) => /stop：/.test(l)), false, '内容未变不该停旧 worker');
    const out = await runInProcessAction({ ...ext, action: 'ping', runtime: 'worker', log });
    assert.equal(out.result, 'a');
  } finally {
    await stopExt(ext, lines);
  }
});

/* ------------------------------------------------------------------------- */
/* 二、模块层：inprocess 重载与停用门                                          */
/* ------------------------------------------------------------------------- */

test('B2-inprocess-1 改入口 → reloadInProcess 后新动作生效', async () => {
  const ext = makeInproc(INPROC_SRC('a'));
  try {
    assert.equal((await warmInProcess({ id: ext.id, root: ext.root, entry: ext.entry })).ok, true);
    const before = await runInProcessAction({ id: ext.id, root: ext.root, entry: ext.entry, action: 'ping' });
    assert.equal(before.result, 'a');
    writeFileSync(join(ext.root, 'main.mjs'), INPROC_SRC('b'), 'utf8');
    const r = await reloadInProcess({ id: ext.id, root: ext.root, entry: ext.entry });
    assert.equal(r.ok, true);
    assert.equal(r.mode, 'inprocess');
    const after = await runInProcessAction({ id: ext.id, root: ext.root, entry: ext.entry, action: 'ping' });
    assert.equal(after.handled, true);
    assert.equal(after.result, 'b');
    assert.equal(isInProcessWarm(ext.id), true);
  } finally {
    clearInProcessCache(ext.id);
  }
});

test('B2-inprocess-2 字符串 id 只清缓存：warm 变 false，下次动作加载新入口', async () => {
  const ext = makeInproc(INPROC_SRC('a'));
  try {
    assert.equal((await warmInProcess({ id: ext.id, root: ext.root, entry: ext.entry })).ok, true);
    writeFileSync(join(ext.root, 'main.mjs'), INPROC_SRC('b'), 'utf8');
    const r = await reloadInProcess(ext.id);
    assert.equal(r.ok, true);
    assert.equal(r.cleared, true);
    assert.equal(isInProcessWarm(ext.id), false, '清缓存后应视为未预热');
    const after = await runInProcessAction({ id: ext.id, root: ext.root, entry: ext.entry, action: 'ping' });
    assert.equal(after.result, 'b');
  } finally {
    clearInProcessCache(ext.id);
  }
});

test('B2-inprocess-3 perScript.disabled：reload 返回停用而非重启', async () => {
  const ext = makeInproc(INPROC_SRC('a'));
  const cfg = { scripts: { enabled: true, perScript: { [ext.id]: { disabled: true } } } };
  try {
    assert.equal((await warmInProcess({ id: ext.id, root: ext.root, entry: ext.entry, script: true, cfg: { scripts: { enabled: true } } })).ok, true);
    writeFileSync(join(ext.root, 'main.mjs'), INPROC_SRC('b'), 'utf8');
    const r = await reloadInProcess({ id: ext.id, root: ext.root, entry: ext.entry, script: true, cfg });
    assert.equal(r.ok, false);
    assert.equal(r.disabled, true);
    assert.equal(r.reason, 'disabled');
    assert.match(String(r.message || ''), /停用/);
    assert.equal(isInProcessWarm(ext.id), false, '停用门生效后旧缓存应清掉');
    const out = await runInProcessAction({ id: ext.id, root: ext.root, entry: ext.entry, script: true, cfg, action: 'ping' });
    assert.equal(out.handled, false);
  } finally {
    clearInProcessCache(ext.id);
  }
});

test('B2-inprocess-4 scripts.enabled=false：reload 同样返回停用', async () => {
  const ext = makeInproc(INPROC_SRC('a'));
  const cfg = { scripts: { enabled: false } };
  try {
    const r = await reloadInProcess({ id: ext.id, root: ext.root, entry: ext.entry, script: true, cfg });
    assert.equal(r.ok, false);
    assert.equal(r.disabled, true);
    assert.equal(r.reason, 'disabled');
    assert.match(String(r.message || ''), /脚本功能已停用/);
  } finally {
    clearInProcessCache(ext.id);
  }
});

/* ------------------------------------------------------------------------- */
/* 三、配置：devMode 默认关 + 归一化                                           */
/* ------------------------------------------------------------------------- */

test('B2-config-1 DEFAULTS 与读盘/写盘归一化：devMode 默认 false，字符串收敛', () => {
  assert.equal(DEFAULTS.extensions.devMode, false);
  assert.equal(DEFAULTS.extensions.toolDebug, false);
  assert.equal(DEFAULTS.extensions.toolDebugAllowRun, false);

  const norm = normalizeExtensionsCfg({ devMode: ' TRUE ', toolDebug: 'true', toolDebugAllowRun: 'yes' });
  assert.equal(norm.devMode, true);
  assert.equal(norm.toolDebug, true);
  assert.equal(norm.toolDebugAllowRun, false, '认不出的值回落 false（fail-closed）');
  assert.equal(normalizeExtensionsCfg({}).devMode, false);
  assert.equal(normalizeExtensionsCfg({ devMode: 'false' }).devMode, false);
  assert.equal(normalizeExtensionsCfg({ devMode: 1 }).devMode, false);

  const dir = mkdtempSync(join(tmpdir(), 'roost-hot-cfg-'));
  HOMES.push(dir);
  process.env.DSH_ROOST_DATA = dir;
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    extensions: { enabled: true, devMode: 'true', toolDebug: 'false', toolDebugAllowRun: 'x' },
  }), 'utf8');
  const c = loadConfig();
  assert.equal(c.extensions.devMode, true);
  assert.equal(c.extensions.toolDebug, false);
  assert.equal(c.extensions.toolDebugAllowRun, false);

  saveConfig(c);
  const disk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  assert.equal(disk.extensions.devMode, true);
  assert.equal(disk.extensions.toolDebug, false);
  assert.equal(disk.extensions.toolDebugAllowRun, false);
  assert.equal(typeof disk.extensions.devMode, 'boolean', '存盘必须是布尔而非字符串');
});

/* ------------------------------------------------------------------------- */
/* 四、路由层：bootHost 真路由                                                 */
/* ------------------------------------------------------------------------- */

const noop = () => {};
process.env.ROOST_NO_OPEN = '1';
/** 把 homedir 指到临时目录：避免 MCP 分支 syncBlock 写到真实 DSH profile */
const FAKE_HOME = mkdtempSync(join(tmpdir(), 'roost-hot-home-'));
HOMES.push(FAKE_HOME);
process.env.USERPROFILE = FAKE_HOME;
process.env.HOME = FAKE_HOME;
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

async function bootHost(cfgPatch = {}) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'roost-hot-route-'));
  HOMES.push(dir);
  fs.writeFileSync(join(dir, 'config.json'), JSON.stringify(cfgPatch), 'utf8');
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
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
    config: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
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
    return { status: res.statusCode, headers, text: raw.toString('utf8'), json: isJson && raw.length ? JSON.parse(raw.toString('utf8')) : null };
  };

  return { dir, call, off };
}

const quickOp = (call, op, arg = {}) => call('/quick', {
  method: 'POST', body: { viaExt: '@panel', op, arg, chatId: '' },
});

function mcpManifest(id) {
  return {
    id, serverName: id, name: `扩展${id}`, description: `${id} 的说明`,
    transport: 'stdio', command: 'node', args: ['server.mjs'],
    sha256: 'b'.repeat(64), size: 128, publishedAt: '2026-11-10',
  };
}

function inprocManifest(id) {
  return {
    ...mcpManifest(id),
    ui: {
      nav: { label: '热重载测试' },
      runtime: 'inprocess',
      entry: 'index.mjs',
      page: 'page.html',
      actions: [{ id: 'ping', label: 'Ping' }],
    },
  };
}

function seedExt(dir, id, manifest) {
  const d = join(dir, 'extensions', id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(join(d, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return d;
}

function seedWorkerScript(dir, id, v) {
  const d = join(dir, 'scripts', id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(join(d, SCRIPT_SOURCE_FILE), JSON.stringify({
    version: '1.0.0', permissions: ['panel:action'], runtime: 'worker',
  }), 'utf8');
  fs.writeFileSync(join(d, SCRIPT_ENTRY), HOST_WORKER_SRC(v), 'utf8');
  return d;
}

async function waitFor(fn, { timeoutMs = 10000, every = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(every);
  }
  return last;
}

test('B2-route-1 devMode=false → dev_disabled 403 且零动作（worker 仍旧结果）', { timeout: 20000 }, async () => {
  const h = await bootHost({ extensions: { enabled: true, devMode: false } });
  const sid = 'hotw-off';
  try {
    const d = seedWorkerScript(h.dir, sid, 'a');
    const act = () => quickOp(h.call, 'extensions.ui.action', { id: sid, action: 'ping' });
    const first = (await act()).json;
    assert.equal(first.ok, true);
    assert.equal(first.data, 'a');
    fs.writeFileSync(join(d, SCRIPT_ENTRY), HOST_WORKER_SRC('b'), 'utf8');
    const r = await quickOp(h.call, 'extensions.dev.reload', { id: sid });
    assert.equal(r.status, 403);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.reason, 'dev_disabled');
    const after = (await act()).json;
    assert.equal(after.data, 'a', 'devMode 关时不得触发任何重载动作');
  } finally {
    forgetInProcess(sid);
    h.off?.();
  }
});

test('B2-route-2 坏 id → bad_id 400；未知 id → not_found 404', { timeout: 20000 }, async () => {
  const h = await bootHost({ extensions: { enabled: true, devMode: true } });
  try {
    const bad = await quickOp(h.call, 'extensions.dev.reload', { id: 'Bad_ID!' });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.reason, 'bad_id');
    const missing = await quickOp(h.call, 'extensions.dev.reload', { id: 'nosuch-ext' });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.reason, 'not_found');
  } finally {
    h.off?.();
  }
});

test('B2-route-3 MCP 扩展 → needDshReconnect:true，不抛', { timeout: 20000 }, async () => {
  const h = await bootHost({ extensions: { enabled: true, devMode: true } });
  try {
    seedExt(h.dir, 'mcpext', mcpManifest('mcpext'));
    const r = await quickOp(h.call, 'extensions.dev.reload', { id: 'mcpext' });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.mode, 'mcp');
    assert.equal(r.json.waiting, false);
    assert.equal(r.json.needDshReconnect, true);
    assert.match(String(r.json.message || ''), /DSH/);
  } finally {
    h.off?.();
  }
});

test('B2-route-4 inprocess 扩展 → waiting/mode inprocess，改入口后新动作生效', { timeout: 20000 }, async () => {
  const h = await bootHost({ extensions: { enabled: true, devMode: true } });
  const id = 'hotinproc';
  try {
    const d = seedExt(h.dir, id, inprocManifest(id));
    fs.writeFileSync(join(d, 'index.mjs'), HOST_INPROC_SRC('a'), 'utf8');
    fs.writeFileSync(join(d, 'page.html'), '<!doctype html><title>t</title>', 'utf8');
    const act = () => quickOp(h.call, 'extensions.ui.action', { id, action: 'ping' });
    const first = (await act()).json;
    assert.equal(first.ok, true);
    assert.equal(first.data, 'a');
    fs.writeFileSync(join(d, 'index.mjs'), HOST_INPROC_SRC('b'), 'utf8');
    const r = await quickOp(h.call, 'extensions.dev.reload', { id });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.waiting, true);
    assert.equal(r.json.mode, 'inprocess');
    const second = (await act()).json;
    assert.equal(second.ok, true);
    assert.equal(second.data, 'b', '重载后新入口动作生效');
  } finally {
    clearInProcessCache(id);
    h.off?.();
  }
});

test('B2-route-5 worker 脚本 → 指纹换新后动作变 b', { timeout: 20000 }, async () => {
  const h = await bootHost({ extensions: { enabled: true, devMode: true } });
  const id = 'hotw-on';
  try {
    const d = seedWorkerScript(h.dir, id, 'a');
    const act = () => quickOp(h.call, 'extensions.ui.action', { id, action: 'ping' });
    assert.equal((await act()).json.data, 'a');
    fs.writeFileSync(join(d, SCRIPT_ENTRY), HOST_WORKER_SRC('b'), 'utf8');
    const r = await quickOp(h.call, 'extensions.dev.reload', { id });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.waiting, true);
    assert.equal(r.json.mode, 'worker');
    const got = await waitFor(async () => {
      const out = (await act()).json;
      return out && out.data === 'b' ? out : null;
    });
    assert.ok(got, '重载后 worker 动作应变为 b');
  } finally {
    forgetInProcess(id);
    h.off?.();
  }
});

test('B2-route-6 worker 坏入口 → 健康表记 fail，旧 worker 仍可用', { timeout: 20000 }, async () => {
  const h = await bootHost({ extensions: { enabled: true, devMode: true } });
  const id = 'hotw-bad';
  try {
    const d = seedWorkerScript(h.dir, id, 'a');
    const act = () => quickOp(h.call, 'extensions.ui.action', { id, action: 'ping' });
    assert.equal((await act()).json.data, 'a');
    fs.writeFileSync(join(d, SCRIPT_ENTRY), 'export function createActions( {', 'utf8');
    const r = await quickOp(h.call, 'extensions.dev.reload', { id });
    assert.equal(r.status, 200);
    assert.equal(r.json.mode, 'worker');
    const failed = await waitFor(async () => {
      const st = (await quickOp(h.call, 'extensions.status')).json;
      const hit = (st.loadErrors || []).find((x) => x.id === id);
      return hit || null;
    });
    assert.ok(failed, '坏入口重载失败应写入健康表（loadErrors）');
    assert.ok(String(failed.reason || '').length > 0);
    const after = (await act()).json;
    assert.equal(after.ok, true);
    assert.equal(after.data, 'a', '新起失败后旧 worker 仍可用');
  } finally {
    forgetInProcess(id);
    h.off?.();
  }
});

/* ------------------------------------------------------------------------- */
/* 五、静态切片                                                                */
/* ------------------------------------------------------------------------- */

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)));
const readSrc = (rel) => readFileSync(join(ROOT, rel), 'utf8');

test('B2-static-1 OP_SCOPE：extensions.dev.reload 归 ext:manage（fail-closed）', () => {
  assert.equal(OP_SCOPE['extensions.dev.reload'], 'ext:manage');
  assert.equal(allowsOp('extensions.dev.reload', []).ok, false);
  assert.equal(allowsOp('extensions.dev.reload', ['state:read']).ok, false);
  assert.equal(allowsOp('extensions.dev.reload', ['ext:manage']).ok, true);
});

test('B2-static-2 host.ts：dev.reload case 具备全部分支与动作', () => {
  const src = readSrc('ts-src/host.ts');
  const at = src.indexOf("case 'extensions.dev.reload':");
  assert.ok(at > 0, 'host.ts 缺 extensions.dev.reload case');
  const rest = src.slice(at + 1);
  const m = /\n[ \t]*case '/.exec(rest);
  const block = src.slice(at, m ? at + 1 + m.index : src.length);
  for (const needle of [
    "devMode !== true", "reason: 'dev_disabled'", "reason: 'bad_id'", "reason: 'not_found'",
    "needDshReconnect: true", 'syncBlock', 'reloadInProcess', 'scheduleExtWarm',
    'warmScript', 'waiting: true', "mode: 'inprocess'", "mode: rt", "scriptRuntimeOf(reloadScript) === 'worker'",
  ]) {
    assert.ok(block.includes(needle), `dev.reload case 缺：${needle}`);
  }
});

test('B2-static-3 client.ts：devMode 为真显示重载按钮且走 marketAct 不误弹必填缺口', () => {
  const src = readClientSource('client-src/client.ts');
  const block = src.slice(src.indexOf("'已装扩展'"), src.indexOf('合计预算'));
  assert.ok(block.includes("marketAct('extensions.dev.reload', x.id)"), '已装行缺重载按钮调用');
  assert.ok(block.includes('devMode'), '重载按钮要受 devMode 门控');
  assert.ok(block.includes("'重载'"), '按钮文案应为「重载」');
  assert.ok(src.includes('setDevMode('), '需要从 /config 读取 devMode');
  assert.ok(src.includes("r.config?.extensions?.devMode === true"), 'devMode 必须读 config.extensions.devMode');
  /** B1 已限定：必填缺口只对 install 计算，reload 不会误弹 */
  assert.ok(src.includes("const gap = op === 'extensions.market.install' ? installGapOf(r, id, fresh) : null"),
    'marketAct 必填缺口必须只对 install 计算');
});
