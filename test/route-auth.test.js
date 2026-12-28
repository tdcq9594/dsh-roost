import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PEER } from '../src/peer.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'roost-route-auth-'));

/**
 * 假宿主：只收 route 对象，不跑任何鉴权。
 * DSH 0.4 的 webServer 在 `auth: 'required'` 路由上会把准入 Peer 作为 handler 第三参数交回。
 */
function makeCtx(dir, routes, cleanups) {
  const noop = () => () => {};
  return {
    agents: { get: () => null, list: () => [], create: async () => ({ id: 'a', ctx: {} }) },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: noop },
    webServer: {
      register: (r) => {
        routes.set(r.path, r);
        return noop;
      },
    },
    config: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    effect: (cb) => {
      const off = cb();
      if (typeof off === 'function') cleanups.push(off);
      return noop;
    },
    on: () => noop,
    get: () => undefined,
    dataDir: join(dir, 'data'),
    dir,
  };
}

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    setHeader(k, v) {
      this.headers[k] = v;
    },
    end(s) {
      this.body = s ? JSON.parse(s) : undefined;
    },
  };
}

/** 按 DSH 0.4 的方式调 handler：第三参数传宿主交回的 Peer。 */
function call(route, req, peer) {
  const res = makeRes();
  const out = route.handler(req, res, peer);
  return Promise.resolve(out).then(() => res);
}

const loopbackReq = () => ({ headers: { host: '127.0.0.1:8931' }, url: '/roost/api/status' });

async function withHost(fn) {
  const host = await import('../src/host.js');
  const dir = tmp();
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = join(dir, 'data');
  const routes = new Map();
  const cleanups = [];
  try {
    host.apply(makeCtx(dir, routes, cleanups));
    await fn(routes);
  } finally {
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
    for (const c of cleanups) {
      try {
        await c();
      } catch {}
    }
    // sqlite 句柄释放要一拍；Windows 上立即删会 EBUSY
    await new Promise((r) => setTimeout(r, 50));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('路由声明：面板 API 是 required，扩展静态页是 anonymous', async () => {
  await withHost(async (routes) => {
    const status = routes.get('/roost/api/status');
    const ext = routes.get('/roost/api/ext-pages');
    assert.ok(status, '没注册 /status');
    assert.ok(ext, '没注册 /ext-pages');
    assert.equal(status.auth, 'required', '面板 API 必须声明 required');
    assert.equal(ext.auth, 'anonymous', '扩展静态页必须声明 anonymous');
  });
});

test('面板 API：拿不到宿主 Peer 时 fail-closed 403', async () => {
  await withHost(async (routes) => {
    const status = routes.get('/roost/api/status');
    const res = await call(status, loopbackReq(), undefined);
    assert.equal(res.statusCode, 403, '没有 Peer 不得放行');
  });
});

test('面板 API：用宿主交回的 peer，并挂到 req 上给审计用', async () => {
  await withHost(async (routes) => {
    const status = routes.get('/roost/api/status');
    const req = loopbackReq();
    const peer = { id: 'peer-owner-1', principal: { kind: 'owner' } };
    const res = await call(status, req, peer);
    assert.equal(res.statusCode, 200, `状态 ${res.statusCode}：${JSON.stringify(res.body)}`);
    assert.equal(req[PEER], peer, 'peer 要挂到 req 上给审计用');
  });
});

test('面板 API：peer 没有 principal 或 kind 未定义时沿用历史语义放行', async () => {
  await withHost(async (routes) => {
    const status = routes.get('/roost/api/status');
    for (const peer of [{ id: 'peer-legacy-1' }, { id: 'peer-legacy-2', principal: {} }]) {
      const req = loopbackReq();
      const res = await call(status, req, peer);
      assert.equal(res.statusCode, 200, `状态 ${res.statusCode}：${JSON.stringify(res.body)}`);
      assert.equal(req[PEER], peer, 'peer 要挂到 req 上给审计用');
    }
  });
});

test('面板 API：非 owner 的 peer 仍然 403', async () => {
  await withHost(async (routes) => {
    const status = routes.get('/roost/api/status');
    const res = await call(status, loopbackReq(), { id: 'p-member', principal: { kind: 'member' } });
    assert.equal(res.statusCode, 403, '非 owner 必须被拒');
  });
});

test('扩展静态页：anonymous 路由不走 owner 校验', async () => {
  await withHost(async (routes) => {
    const ext = routes.get('/roost/api/ext-pages');
    const req = { headers: { host: 'evil.example.com' }, url: '/roost/api/ext-pages?id=x&file=y' };
    const res = await call(ext, req, undefined);
    assert.notEqual(res.statusCode, 403, `静态页被拦了：${JSON.stringify(res.body)}`);
  });
});
