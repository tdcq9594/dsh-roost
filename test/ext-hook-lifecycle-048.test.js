/**
 * 048：扩展钩子生命周期与判定隔离（#239 P2-10 / P2-11 / P2-12）。
 *
 * 覆盖：
 *   · P2-10 扩展可用性判据（已安装 + 未停用 + 未撤回）与宿主 retry 门控；
 *   · P2-11 钩子暂存 → 初始化成功才提交；工厂抛错/非对象/超时/中途停用完整回滚，
 *     重建失败保留上一代钩子；
 *   · P2-12 runGroupDecide 入参副本隔离与仅合并同步成功未超时结果。
 *
 * 跑法：node --test test/ext-hook-lifecycle-048.test.js（需先 npm run build:ts）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createExtHookRegistry } from '../src/ext-api-hooks.js';
import {
  warmInProcess, forgetInProcess, reloadInProcess, runInProcessAction, clearInProcessCache,
} from '../src/ext-inprocess.js';
import { MANIFEST_FILE } from '../src/ext-registry.js';

const ORIGINAL = { reply: true, mode: 'must', reason: '原判定', nested: { x: 1 } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let seq = 0;
function makeExt(source) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-hook048-'));
  writeFileSync(join(root, 'main.mjs'), source, 'utf8');
  return { root, id: `l048_${++seq}`, entry: 'main.mjs' };
}

function cleanupExt(ext) {
  try { forgetInProcess(ext.id, 'test-cleanup'); } catch { /* 旁路 */ }
  try { clearInProcessCache(ext.id, 'test-cleanup'); } catch { /* 旁路 */ }
  try { rmSync(ext.root, { recursive: true, force: true }); } catch { /* Windows 偶发 EBUSY */ }
}

async function waitFor(fn, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(10);
  }
  return Boolean(fn());
}

/* ---------------- P2-12 判定隔离 ---------------- */

test('048-P2-12 同步钩子直接改入参不返回：判定不变，原始 decision 不被改', () => {
  const reg = createExtHookRegistry({ log: () => {}, timeoutMs: 50 });
  reg.register('group/decide', (d) => { d.reply = false; d.mode = 'none'; d.nested.x = 2; }, { id: 'mut', owner: 'mut' });
  const decision = { ...ORIGINAL, nested: { x: 1 } };
  const out = reg.runGroupDecide(decision, { chatId: 'G' });
  assert.equal(out.reply, true);
  assert.equal(out.mode, 'must');
  assert.equal(out.nested.x, 1);
  assert.equal(decision.nested.x, 1, '原始 decision 的嵌套对象不能被钩子改到');
  assert.notEqual(out, decision, '返回新对象');
});

test('048-P2-12 返回对象才合并；返回对象+直接改副本只合并返回字段', () => {
  const reg = createExtHookRegistry({ log: () => {}, timeoutMs: 50 });
  reg.register('group/decide', () => ({ reply: false }), { id: 'veto', owner: 'veto' });
  assert.equal(reg.runGroupDecide({ ...ORIGINAL }, {}).reply, false, '返回 {reply:false} 生效');
  reg.clear();
  reg.register('group/decide', (d) => { d.mode = 'none'; d.extra = 'mut'; return { reason: '改写' }; }, { id: 'merge', owner: 'merge' });
  const out = reg.runGroupDecide({ ...ORIGINAL }, {});
  assert.equal(out.reason, '改写', '返回对象字段生效');
  assert.equal(out.mode, 'must', '直接改副本的 mode 不生效');
  assert.equal(out.extra, undefined, '直接改副本新增字段不生效');
});

test('048-P2-12 异步/超时/抛错钩子直接改入参：判定不变，后续钩子仍生效', async () => {
  const logs = [];
  const reg = createExtHookRegistry({ log: (m) => logs.push(m), timeoutMs: 20 });
  reg.register('group/decide', async (d) => { d.reply = false; d.nested.x = 9; await Promise.resolve(); }, { id: 'async', owner: 'async' });
  reg.register('group/decide', (d) => { d.reply = false; const end = Date.now() + 35; while (Date.now() < end) {} return { reply: false }; }, { id: 'slow', owner: 'slow' });
  reg.register('group/decide', (d) => { d.reply = false; d.nested.x = 8; throw new Error('boom'); }, { id: 'throw', owner: 'throw' });
  reg.register('group/decide', () => ({ reason: 'ok-hook' }), { id: 'ok', owner: 'ok' });
  const out = reg.runGroupDecide({ ...ORIGINAL, nested: { x: 1 } }, {});
  assert.equal(out.reply, true);
  assert.equal(out.nested.x, 1);
  assert.equal(out.reason, 'ok-hook', '抛错/异步/超时钩子被丢弃，后续成功钩子仍生效');
  assert.ok(logs.some((m) => m.includes('Promise')));
  assert.ok(logs.some((m) => m.includes('超时')));
  assert.ok(logs.some((m) => m.includes('保持原判定')));
});

test('048-P2-12 两个钩子链式：第一个成功改写，第二个失败/异步只保留第一个', () => {
  const reg = createExtHookRegistry({ log: () => {}, timeoutMs: 50 });
  reg.register('group/decide', () => ({ reason: 'first' }), { id: 'a', owner: 'a' });
  reg.register('group/decide', async (d) => { d.reason = 'async'; return { reason: 'async-ret' }; }, { id: 'b', owner: 'b' });
  const out = reg.runGroupDecide({ ...ORIGINAL }, {});
  assert.equal(out.reason, 'first');
});

/* ---------------- P2-11 钩子暂存/提交/回滚 ---------------- */

test('048-P2-11 工厂挂起期间钩子不可见，resolve 成功后才生效', async () => {
  const reg = createExtHookRegistry({ log: () => {}, timeoutMs: 50 });
  const ext = makeExt(`
export async function createActions({ hooks }) {
  hooks.on('group/decide', () => ({ reply: false, reason: 'veto-late' }));
  globalThis.__h048Pending = true;
  await new Promise((r) => setTimeout(r, 80));
  return { ping: () => 'pong' };
}
`);
  try {
    globalThis.__h048Pending = false;
    const p = warmInProcess({ ...ext, hookRegistry: reg });
    assert.equal(await waitFor(() => globalThis.__h048Pending === true), true, '工厂已执行到 hooks.on');
    assert.deepEqual(reg.list()['group/decide'] || [], [], '初始化成功前判定链看不到新钩子');
    assert.equal(reg.runGroupDecide({ ...ORIGINAL }, {}).reply, true);
    const w = await p;
    assert.equal(w.ok, true);
    assert.deepEqual(reg.list()['group/decide'], [ext.id]);
    const out = reg.runGroupDecide({ ...ORIGINAL }, {});
    assert.equal(out.reply, false);
    assert.equal(out.reason, 'veto-late');
  } finally {
    delete globalThis.__h048Pending;
    cleanupExt(ext);
  }
});

test('048-P2-11 工厂抛错 / 返回非对象 / 超时：钩子完整回滚且不影响判定链', async () => {
  const reg = createExtHookRegistry({ log: () => {}, timeoutMs: 50 });
  const cases = [
    ['throw', `export function createActions({ hooks }) { hooks.on('group/decide', () => ({ reply: false, reason: 'veto-throw' })); throw new Error('boom'); }`],
    ['non-object', `export function createActions({ hooks }) { hooks.on('group/decide', () => ({ reply: false, reason: 'veto-null' })); return null; }`],
    ['timeout', `export async function createActions({ hooks }) { hooks.on('group/decide', () => ({ reply: false, reason: 'veto-timeout' })); await new Promise(() => {}); return {}; }`],
  ];
  for (const [tag, src] of cases) {
    const ext = makeExt(src);
    try {
      const w = await warmInProcess({ ...ext, hookRegistry: reg, factoryTimeoutMs: 40 });
      assert.equal(w.ok, false, `${tag} 应失败`);
      if (tag === 'timeout') assert.match(w.reason, /超过/);
      assert.deepEqual(reg.list()['group/decide'] || [], [], `${tag} 后注册表无该钩子`);
      assert.equal(reg.runGroupDecide({ ...ORIGINAL }, {}).reply, true, `${tag} 后判定不受影响`);
    } finally {
      cleanupExt(ext);
    }
  }
});

test('048-P2-11 超时后 building 复位可重试；重建失败保留上一代钩子', async () => {
  const reg = createExtHookRegistry({ log: () => {}, timeoutMs: 50 });
  const ext = makeExt(`
export async function createActions({ hooks }) {
  hooks.on('group/decide', () => ({ reply: false, reason: 'veto-hang' }));
  await new Promise(() => {});
  return {};
}
`);
  try {
    const t = await warmInProcess({ ...ext, hookRegistry: reg, factoryTimeoutMs: 35 });
    assert.equal(t.ok, false);
    writeFileSync(join(ext.root, 'main.mjs'), `
export function createActions({ hooks }) {
  hooks.on('group/decide', () => ({ reply: false, reason: 'veto-v1' }));
  return { ping: () => 'v1' };
}
`, 'utf8');
    const ok = await warmInProcess({ ...ext, hookRegistry: reg, factoryTimeoutMs: 200 });
    assert.equal(ok.ok, true, '超时后 building 已复位，可重新预热');
    assert.equal(reg.runGroupDecide({ ...ORIGINAL }, {}).reason, 'veto-v1');

    writeFileSync(join(ext.root, 'main.mjs'), `
export function createActions({ hooks }) {
  hooks.on('group/decide', () => ({ reply: false, reason: 'veto-v2-bad' }));
  throw new Error('v2 boom');
}
`, 'utf8');
    const bad = await warmInProcess({ ...ext, hookRegistry: reg, factoryTimeoutMs: 200 });
    assert.equal(bad.ok, false);
    assert.deepEqual(reg.list()['group/decide'], [ext.id], '上一代钩子仍在');
    assert.equal(reg.runGroupDecide({ ...ORIGINAL }, {}).reason, 'veto-v1', '上一代钩子仍有效');

    writeFileSync(join(ext.root, 'main.mjs'), `
export function createActions({ hooks }) {
  hooks.on('group/decide', () => ({ reply: false, reason: 'veto-v3' }));
  return { ping: () => 'v3' };
}
`, 'utf8');
    const r3 = await reloadInProcess({ ...ext, hookRegistry: reg });
    assert.equal(r3.ok, true);
    assert.equal(reg.runGroupDecide({ ...ORIGINAL }, {}).reason, 'veto-v3');
  } finally {
    cleanupExt(ext);
  }
});

test('048-P2-11/P2-10 工厂执行期间扩展被停用/撤回：完成后不提交、不生效', async () => {
  const reg = createExtHookRegistry({ log: () => {}, timeoutMs: 50 });
  const ext = makeExt(`
export async function createActions({ hooks }) {
  hooks.on('group/decide', () => ({ reply: false, reason: 'veto-inactive' }));
  globalThis.__h048Inactive = true;
  await new Promise((r) => setTimeout(r, 60));
  return { ping: () => 'pong' };
}
`);
  try {
    let active = true;
    globalThis.__h048Inactive = false;
    const p = warmInProcess({ ...ext, hookRegistry: reg, isActive: () => active, factoryTimeoutMs: 500 });
    assert.equal(await waitFor(() => globalThis.__h048Inactive === true), true);
    active = false;
    const w = await p;
    assert.equal(w.ok, false);
    assert.match(w.reason, /停用或撤回/);
    assert.deepEqual(reg.list()['group/decide'] || [], []);
    assert.equal(reg.runGroupDecide({ ...ORIGINAL }, {}).reply, true);
  } finally {
    delete globalThis.__h048Inactive;
    cleanupExt(ext);
  }
});

test('048-P2-11 hooks.on 返回形状保持；提交前 off 可撤销；提交异常回滚本次已插入钩子', async () => {
  const reg = createExtHookRegistry({ log: () => {}, timeoutMs: 50 });
  const ext = makeExt(`
export function createActions({ hooks }) {
  const r1 = hooks.on('group/decide', () => ({ reply: false, reason: 'off-before-commit' }));
  const r2 = hooks.on('group/decide', () => ({ reply: false, reason: 'keep' }));
  r1.off();
  return { shape: () => ({ ok: r1.ok, id: r1.id, tokenType: typeof r1.token, offType: typeof r1.off, unique: r1.token !== r2.token }) };
}
`);
  try {
    const w = await warmInProcess({ ...ext, hookRegistry: reg });
    assert.equal(w.ok, true);
    const shape = await runInProcessAction({ ...ext, action: 'shape', hookRegistry: reg });
    assert.equal(shape.result.ok, true);
    assert.equal(shape.result.id, ext.id);
    assert.equal(shape.result.tokenType, 'number');
    assert.equal(shape.result.offType, 'function');
    assert.equal(shape.result.unique, true, '不同注册 token 唯一');
    assert.deepEqual(reg.list()['group/decide'], [ext.id]);
    assert.equal(reg.runGroupDecide({ ...ORIGINAL }, {}).reason, 'keep', '提交前 off 的那次注册不生效');
  } finally {
    cleanupExt(ext);
  }

  const reg2 = createExtHookRegistry({ log: () => {}, timeoutMs: 50 });
  let failRegister = true;
  const flaky = {
    ...reg2,
    register(...args) {
      if (failRegister) throw new Error('commit boom');
      return reg2.register(...args);
    },
  };
  const ext2 = makeExt(`
export function createActions({ hooks }) {
  hooks.on('group/decide', () => ({ reply: false, reason: 'veto-commit-fail' }));
  return { ping: () => 'pong' };
}
`);
  try {
    const bad = await warmInProcess({ ...ext2, hookRegistry: flaky });
    assert.equal(bad.ok, false);
    assert.match(bad.reason, /钩子提交失败/);
    assert.deepEqual(reg2.list()['group/decide'] || [], [], '提交异常回滚本次钩子');
    assert.equal(reg2.runGroupDecide({ ...ORIGINAL }, {}).reply, true);
    failRegister = false;
    const retry = await warmInProcess({ ...ext2, hookRegistry: flaky });
    assert.equal(retry.ok, true, '提交失败后 building 复位可重试');
    assert.deepEqual(reg2.list()['group/decide'], [ext2.id]);
  } finally {
    cleanupExt(ext2);
  }
});

test('048-P2-10 不可用扩展在初始化前直接拒绝，不执行工厂', async () => {
  const reg = createExtHookRegistry({ log: () => {}, timeoutMs: 50 });
  const ext = makeExt(`
export function createActions({ hooks }) {
  globalThis.__h048Ran = true;
  hooks.on('group/decide', () => ({ reply: false, reason: 'veto-ran' }));
  return { ping: () => 'pong' };
}
`);
  try {
    globalThis.__h048Ran = false;
    const w = await warmInProcess({ ...ext, hookRegistry: reg, isActive: () => false });
    assert.equal(w.ok, false);
    assert.match(w.reason, /停用或撤回/);
    assert.equal(globalThis.__h048Ran, false, '不可用扩展不应执行工厂');
    assert.deepEqual(reg.list()['group/decide'] || [], []);
    const act = await runInProcessAction({ ...ext, action: 'ping', hookRegistry: reg, isActive: () => false });
    assert.equal(act.handled, false);
    assert.equal(globalThis.__h048Ran, false);
  } finally {
    delete globalThis.__h048Ran;
    cleanupExt(ext);
  }
});

/* ---------------- P2-10 判据与宿主门控 ---------------- */

test('048-P2-10 extActiveNow：已安装 + 未停用 + 未撤回', async () => {
  const { extActiveNow } = await import('../src/host.js');
  assert.equal(extActiveNow({ id: 'demo', installed: true, clientRec: null, forceDeny: [] }), true, '手写无记录按启用');
  assert.equal(extActiveNow({ id: 'demo', installed: true, clientRec: { enabled: true }, forceDeny: [] }), true);
  assert.equal(extActiveNow({ id: 'demo', installed: true, clientRec: { enabled: false }, forceDeny: [] }), false, '停用');
  assert.equal(extActiveNow({ id: 'demo', installed: true, clientRec: { enabled: 'false' }, forceDeny: [] }), false, '字符串 false 也判停用');
  assert.equal(extActiveNow({ id: 'demo', installed: true, clientRec: null, forceDeny: ['mcp__demo__*'] }), false, '撤回 forceDeny');
  assert.equal(extActiveNow({ id: 'demo', installed: true, clientRec: null, forceDeny: ['mcp__other__*'] }), true, '别的扩展撤回不误伤');
  assert.equal(extActiveNow({ id: 'demo', installed: false, clientRec: null, forceDeny: [] }), false, '未安装');
  assert.equal(extActiveNow({ id: '../bad', installed: true, clientRec: null, forceDeny: [] }), false, '非法 id');
});

test('048-P2-10 宿主 extensions.retry：停用/撤回后不再重新预热，恢复后仍可预热', { timeout: 20000 }, async () => {
  const oldEnv = process.env.DSH_ROOST_DATA;
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hook048-host-'));
  const marker = join(dir, 'warm-marker.txt');
  const id = 'hook048host';
  const noop = () => {};
  try {
    fs.writeFileSync(join(dir, 'config.json'), JSON.stringify({ extensions: { enabled: true } }), 'utf8');
    const d = join(dir, 'extensions', id);
    fs.mkdirSync(d, { recursive: true });
    const manifest = {
      id, serverName: id, name: `扩展${id}`, description: `${id} 的说明`,
      transport: 'stdio', command: 'node', args: ['server.mjs'],
      sha256: 'b'.repeat(64), size: 128, publishedAt: '2026-11-10',
      ui: {
        nav: { label: '测试' }, runtime: 'inprocess', entry: 'main.mjs', page: 'page.html',
        actions: [{ id: 'ping', label: 'Ping' }],
      },
    };
    fs.writeFileSync(join(d, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    fs.writeFileSync(join(d, 'main.mjs'), `
import { writeFileSync } from 'node:fs';
export function createActions() {
  writeFileSync(${JSON.stringify(marker)}, String(Date.now()), 'utf8');
  return { ping: () => 'pong' };
}
`, 'utf8');
    process.env.DSH_ROOST_DATA = dir;

    const routes = new Map();
    const fakeCtx = {
      agents: { get: () => null, create: async () => ({ id: 'a1', ctx: { systemPrompt: { context: noop }, tools: {} } }), list: () => [] },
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
    const quick = async (op, arg) => {
      const handler = routes.get('/roost/api/quick');
      assert.ok(handler, 'quick 路由已注册');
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
      const body = { viaExt: '@panel', op, arg, chatId: '' };
      const req = {
        url: '/quick', method: 'POST',
        headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin' },
        [Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify(body)); },
      };
      await handler(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
      return { status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') };
    };
    const retry = () => quick('extensions.retry', { id });
    const reset = () => { try { fs.rmSync(marker, { force: true }); } catch { /* 旁路 */ } };
    try {
      reset();
      assert.equal((await retry()).status, 200);
      assert.equal(await waitFor(() => fs.existsSync(marker), 4000), true, '启用状态可预热');

      reset();
      fs.writeFileSync(join(dir, 'api-clients.json'), JSON.stringify({
        clients: [{ id: `ext:${id}`, name: `扩展 ${id}`, extId: id, enabled: false, scopes: [], hash: 'x' }],
      }, null, 2), 'utf8');
      assert.equal((await retry()).status, 200);
      await sleep(300);
      assert.equal(fs.existsSync(marker), false, '停用后 retry 不再预热');

      fs.writeFileSync(join(dir, 'api-clients.json'), JSON.stringify({ clients: [] }, null, 2), 'utf8');
      fs.writeFileSync(join(dir, 'capabilities.json'), JSON.stringify({ mode: 'strict', forceDeny: [`mcp__${id}__*`] }, null, 2), 'utf8');
      reset();
      assert.equal((await retry()).status, 200);
      await sleep(300);
      assert.equal(fs.existsSync(marker), false, '撤回（forceDeny）后 retry 不再预热');

      fs.writeFileSync(join(dir, 'capabilities.json'), JSON.stringify({ mode: 'strict', forceDeny: [] }, null, 2), 'utf8');
      reset();
      assert.equal((await retry()).status, 200);
      assert.equal(await waitFor(() => fs.existsSync(marker), 4000), true, '恢复启用后仍可预热');
    } finally {
      try { off(); } catch { /* 旁路 */ }
    }
  } finally {
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
    try { forgetInProcess(id, 'test-cleanup'); } catch { /* 旁路 */ }
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 旁路 */ }
  }
});
