/**
 * 阶段 3.1 / 3.2：`/v1` 骨架与方案 L 令牌链路（门 G3 的鉴权 / 幂等 / 吊销部分）。
 *
 * 用真实 `createClientStore` + `createExtSecrets` + 临时 dataDir，端到端验证
 * 「只存 hash、明文只在 secrets、缺值 401、轮换旧令牌失效」；不碰真实家目录。
 *
 * 跑法：node --test test/api-v1.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import {
  createApiV1, V1_ROUTES, V1_SCOPES, V1_IMPLEMENTED_HOOKS, V1_BUILTIN_ROUTES, MAX_BODY_BYTES, IDEMPOTENT_TTL_MS,
  V1_DESIGNED_OFF, isRouteImplemented, isRouteDesignedOff,
} from '../src/api-v1.js';
import { createClientStore, createExtSecrets, createExtRegistry, EXT_KIND } from '../src/ext-registry.js';

function tmpHome(t) {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-api-v1-'));
  t.after(() => {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  });
  return d;
}

/** 造一个已装扩展（阶段 1 的落位另有测试，这里直接摆目录）。 */
function seedExtension(dir, id = 'bili', over = {}) {
  const ext = join(dir, 'extensions', id);
  fs.mkdirSync(ext, { recursive: true });
  fs.writeFileSync(join(ext, 'plugin.json'), JSON.stringify({
    api: 1, kind: EXT_KIND, id, name: `扩展 ${id}`, description: 'd',
    transport: 'stdio', command: 'node', args: ['./server.mjs'], serverName: id, ...over,
  }, null, 2), 'utf8');
  return ext;
}

function fixture(t, over = {}) {
  const dir = tmpHome(t);
  const store = createClientStore({ dir });
  const secrets = createExtSecrets({ dir });
  seedExtension(dir);
  const issued = secrets.issue('bili', store);
  const audits = [];
  const warns = [];
  const api = createApiV1({
    dir, clientStore: store, auditFn: (e) => audits.push(e),
    log: { warn: (m) => warns.push(m) }, hooks: {}, now: () => 1_700_000_000_000,
    ...over,
  });
  return { dir, store, secrets, issued, audits, warns, api };
}

/** 带 `hooks.agent` 的 api：验授权客户端确实能走到独立会话入口（不直调 handleHook）。 */
function createApiV1ForAgent(f) {
  return createApiV1({
    dir: f.dir, clientStore: f.store, auditFn: (e) => f.audits.push(e),
    log: { warn: (m) => f.warns.push(m) }, now: () => 1_700_000_000_000,
    hooks: { agent: async () => ({ status: 200, body: { ok: true, sessionId: 's1' } }) },
  });
}

function call(api, method, path, { token, body = {}, headers = {} } = {}) {
  const req = { method, url: `http://127.0.0.1${path}`, headers: { ...headers } };
  if (token) req.headers.authorization = `Bearer ${token}`;
  const res = { headersSent: false, writableEnded: false, headers: {}, setHeader(k, v) { this.headers[k] = v; } };
  const send = (code, data) => { res.status = code; res.body = data; return res; };
  const readJson = async () => ({ value: body });
  const url = new URL(req.url, 'http://127.0.0.1');
  return api.handle(req, res, url, { send, readJson }).then(() => res);
}

// ---------------------------------------------------------------- 3.1 鉴权骨架

test('turn-request：主动权限先于业务，来源取自令牌，普通幂等缓存不能冒充受控回合', async (t) => {
  const seen = [];
  const f = fixture(t, { hooks: {
    'turn-request': ({ client }) => {
      seen.push(client.extId);
      return { status: 202, body: { ok: true, state: 'review' } };
    },
  } });
  const route = '/v1/turn-request';
  const opt = { token: f.issued.token, body: { requestId: 'shared' } };
  const c = f.store.get('ext:bili');
  f.store.add({ ...c, scopes: ['message:write'] });
  assert.equal((await call(f.api, 'POST', route, opt)).status, 403);
  f.store.add({ ...c, scopes: ['proactive:write', 'message:write', 'agent:write'] });
  await call(f.api, 'GET', '/v1/whoami', { token: opt.token, headers: { 'x-request-id': 'shared' } });
  assert.equal((await call(f.api, 'POST', route, opt)).status, 202);
  assert.deepEqual(seen, ['bili']);
  assert.equal(isRouteImplemented('POST /v1/turn-request'), true);
});

test('G3-1 401：无 Bearer / 错令牌 / 已禁用客户端，且记 ext.auth_failed 审计', async (t) => {
  const f = fixture(t);
  assert.equal((await call(f.api, 'GET', '/v1/whoami')).status, 401);
  assert.equal((await call(f.api, 'GET', '/v1/whoami', { token: 'wrong' })).status, 401);
  assert.ok(f.audits.some((a) => a.op === 'ext.auth_failed'));
  const c = f.store.get('ext:bili');
  f.store.add({ ...c, enabled: false });
  const off = await call(f.api, 'GET', '/v1/whoami', { token: f.issued.token });
  assert.equal(off.status, 401);
  /**
   * 「哪个扩展在 401」要说得出。
   *
   * 面板原来只有一句「检查令牌是否被吊销或凭据缺失」——而最常见的真实原因
   * 是「面板上把扩展停了、DSH 里的进程还在跑」，令牌本身是好的。用户照着
   * 那句话去查令牌，方向从一开始就是错的。
   */
  assert.match(off.body.message, /ext:bili/, '401 消息里要带上扩展 id');
  assert.match(off.body.message, /停用/, '要说清是被停用，不是令牌坏了');
  assert.ok(
    f.audits.some((a) => a.op === 'ext.auth_failed' && /disabled ext:bili/.test(String(a.note))),
    '审计 note 要记成 disabled ext:<id>，面板据此点名',
  );
});

test('G3-2 403：scope 不足 / 扩展令牌调 /v1/say 仍被硬隔离', async (t) => {
  const f = fixture(t);
  assert.equal((await call(f.api, 'POST', '/v1/say', { token: f.issued.token })).status, 403);
  /**
   * 2026-11-14 起 `agent.*` 不再被 EXT_ONLY_DENY 一刀切挡下，改由
   * `agent:write` scope 把关。fixture 的默认 scopes 只有
   * `memory:write / state:read`，所以这里仍是 403 —— 但原因是缺 scope。
   */
  assert.equal((await call(f.api, 'POST', '/v1/agent.new', { token: f.issued.token })).status, 403);
  /**
   * 阶段 8 起扩展令牌默认带 `state:read`（读状态心情是安全能力），
   * 所以 `/v1/state` 不再被 403 拦；这里 501 是因为本测试的 fixture
   * 只传了部分 hook —— 真实宿主里是 200。关键断言是：**不是 403**。
   */
  const st = await call(f.api, 'GET', '/v1/state', { token: f.issued.token });
  assert.notEqual(st.status, 403, '默认 scope 含 state:read，不该再被拒');
  // 非扩展客户端拿到对应 scope 后可以调用，说明按 scope 判定而非一刀切。
  const other = f.secrets.issue('other', f.store);
  f.store.add({ ...f.store.get('ext:other'), extId: null, scopes: ['state:read'] });
  assert.equal((await call(f.api, 'GET', '/v1/state', { token: other.token })).status, 501);
});

test('G3-3 429：同一客户端每分钟 120 次，第 121 次被挡并给 retry-after', async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 120; i++) {
    assert.equal((await call(f.api, 'GET', '/v1/whoami', { token: f.issued.token })).status, 200);
  }
  const last = await call(f.api, 'GET', '/v1/whoami', { token: f.issued.token });
  assert.equal(last.status, 429);
  assert.equal(last.headers['retry-after'], '60');
});

test('G3-2b agent.* 必须 agent:write：零 scope 客户端被挡，授权客户端才进 hook', async (t) => {
  const f = fixture(t);
  const { createHash } = await import('node:crypto');
  const weak = 'weak-client-token';
  f.store.add({ id: 'weak', name: '只读客户端', hash: createHash('sha256').update(weak).digest('hex'), scopes: ['state:read'], enabled: true });
  assert.equal((await call(f.api, 'POST', '/v1/agent.new', { token: weak })).status, 403);
  assert.equal((await call(f.api, 'GET', '/v1/agent.list', { token: weak })).status, 403);
  const strong = 'agent-client-token';
  f.store.add({ id: 'agent-client', name: '裁判客户端', hash: createHash('sha256').update(strong).digest('hex'), scopes: ['agent:write'], enabled: true });
  const api = createApiV1ForAgent(f);
  assert.equal((await call(api, 'POST', '/v1/agent.new', { token: strong, body: { clientId: 'game' } })).status, 200);

  /**
   * 2026-11-14 主人授权放宽的回归守门：扩展令牌只要显式拿到
   * `agent:write`，也要能开独立会话（bili 手动刷走的就是这条）。
   * 少了这条，以后有人把 EXT_ONLY_DENY 加回去会静默变回「点了没反应」。
   */
  const ext = f.store.get('ext:bili');
  f.store.add({ ...ext, scopes: [...(ext.scopes || []), 'agent:write'] });
  assert.equal(
    (await call(api, 'POST', '/v1/agent.new', { token: f.issued.token, body: { clientId: 'bili' } })).status,
    200,
    '拿到 agent:write 的扩展令牌必须能开独立会话',
  );

  /**
   * 全放开守门：以前 `/v1/say` 因为「是扩展令牌」被 EXT_ONLY_DENY 一刀切
   * 挡下，现在只要有 `say:write` 就该进 hook（fixture hooks 为空 → 501，
   * 关键是**不能是 403**）。防止以后有人把硬隔离加回来而没人发现。
   */
  const ext2 = f.store.get('ext:bili');
  f.store.add({ ...ext2, scopes: [...(ext2.scopes || []), 'say:write'] });
  const say = await call(f.api, 'POST', '/v1/say', { token: f.issued.token });
  assert.notEqual(say.status, 403, '扩展令牌不该再被身份硬隔离挡下');
});

test('敏感写逐路由核对：仅精确 scope 生效，confirm 和试运行不能代替授权', async (t) => {
  const cases = [
    ['/v1/config', 'config:write', 'config.patch'],
    ['/v1/group/mute', 'group:write', 'group.mute'],
    ['/v1/group/kick', 'group:write', 'group.kick'],
    ['/v1/ext.data.write', 'state:write', 'ext.data.write'],
  ];
  const seen = [], denied = [];
  const hooks = Object.fromEntries(cases.map(([, , hook]) => [hook, async ({ client }) => {
    seen.push([client.extId, hook]);
    return { body: { ok: true } };
  }]));
  const f = fixture(t, { hooks, onReject: e => denied.push(e) });
  const client = f.store.get('ext:bili');
  for (const [path, scope, hook] of cases) {
    assert.deepEqual(V1_ROUTES['POST ' + path], { scope, hook });
    const req = { token: f.issued.token, body: { confirm: true, dryRun: true, requestId: 'shared' } };
    f.store.add({ ...client, scopes: [scope] });
    assert.equal((await call(f.api, 'POST', path, req)).status, 200);
    assert.equal((await call(f.api, 'POST', path, req)).status, 200);
    f.store.add({ ...client, scopes: V1_SCOPES.filter(s => s !== scope) });
    assert.equal((await call(f.api, 'POST', path, req)).status, 403, '已缓存的结果也须重新授权');
  }
  assert.deepEqual(seen, cases.map(([, , hook]) => ['bili', hook]));
  assert.equal(denied.length, cases.length);
});

test('错误的字符串 scopes 不能靠子串命中敏感写权限', async (t) => {
  const f = fixture(t, {
    clientStore: { verify: () => ({ id: 'bad', scopes: 'not-config:write', enabled: true }) },
    hooks: { 'config.patch': async () => ({ body: { ok: true } }) },
  });
  const res = await call(f.api, 'POST', '/v1/config', { token: f.issued.token });
  assert.equal(res.status, 403);
});

test('幂等键区分客户端和扩展，正文优先于请求头，重复命中不续期', async (t) => {
  let clock = 1000;
  let calls = 0;
  const client = { id: 'client:1', extId: 'alpha', scopes: ['config:write'] };
  const f = fixture(t, {
    now: () => clock,
    clientStore: { verify: () => client },
    hooks: { 'config.patch': async () => ({ status: 201, body: { n: ++calls } }) },
  });
  const write = async (requestId, header = 'id:1') => {
    const result = await call(f.api, 'POST', '/v1/config', {
      token: f.issued.token, body: { requestId }, headers: { 'x-request-id': header },
    });
    assert.equal(result.status, 201);
    return result.body.n;
  };
  assert.equal(await write('id:1', 'other'), 1);
  clock += IDEMPOTENT_TTL_MS;
  assert.equal(await write(''), 1);
  clock++;
  assert.equal(await write(null), 2);
  client.extId = 'beta';
  assert.equal(await write('id:1'), 3);
  client.id = 'client:2';
  assert.equal(await write('id:1'), 4);
  assert.equal(await write('id:1'), 4);
  assert.equal(f.api.stats().idempotentEntries, 3);
});

test('先鉴权再读 POST，坏 JSON、过大请求和已写流都不进回执缓存', async (t) => {
  const client = { id: 'stream', scopes: [] };
  let calls = 0;
  const f = fixture(t, {
    clientStore: { verify: () => client },
    hooks: { 'config.patch': async ({ res }) => { calls++; res.headersSent = true; } },
  });
  const post = (readJson) => f.api.handle(
    { method: 'POST', headers: { authorization: 'Bearer test', 'x-request-id': 'same' } },
    {}, new URL('http://127.0.0.1/v1/config'), { readJson, send: (status, body) => [status, body.error] },
  );
  assert.deepEqual(await post(() => assert.fail('越权请求不能读正文')), [403, 'forbidden']);
  client.scopes = ['config:write'];
  assert.deepEqual(await post(limit => {
    assert.equal(limit, MAX_BODY_BYTES);
    return { error: 'too_large' };
  }), [413, 'request_too_large']);
  assert.deepEqual(await post(() => ({ error: 'bad' })), [400, 'invalid_json']);
  assert.equal(calls, 0);
  assert.equal(await post(() => ({ value: {} })), undefined);
  assert.equal(calls, 1);
  assert.equal(f.api.stats().idempotentEntries, 0);
});

test('G3-4 requestId 幂等：重复请求不重复执行 hook，返回首次结果', async (t) => {
  let calls = 0;
  const f = fixture(t, { hooks: { memory: { }, 'memory.ext.add': async () => { calls++; return { body: { ok: true, n: calls } }; } } });
  const a = await call(f.api, 'POST', '/v1/memory/ext.add', { token: f.issued.token, body: { requestId: 'r-1', fact: 'x' } });
  const b = await call(f.api, 'POST', '/v1/memory/ext.add', { token: f.issued.token, body: { requestId: 'r-1', fact: 'x' } });
  assert.equal(a.status, 200);
  assert.equal(calls, 1);
  assert.deepEqual(b.body, a.body);
});

test('G3-5 whoami 不回显 hash / 明文；未知路径 404；未接线 hook 明确 501', async (t) => {
  const f = fixture(t);
  const ok = await call(f.api, 'GET', '/v1/whoami', { token: f.issued.token });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.id, 'ext:bili');
  assert.ok(!JSON.stringify(ok.body).includes(f.issued.hash));
  assert.ok(!JSON.stringify(ok.body).includes(f.issued.token));
  assert.equal((await call(f.api, 'GET', '/v1/nope', { token: f.issued.token })).status, 404);
  assert.equal((await call(f.api, 'GET', '/v1/memory', { token: f.issued.token })).status, 403, '缺 memory:read');
  /**
   * 20 = 原 13（§七 表格 9 + agent:write + core:write + config:write / group:write）
   *    + 2026-11-21 面板 API 管理面的 5 个（groups:read / model:write /
   *      host:maintenance / memory:purge / ext:manage）
   *    + 2026-11-26 `rule:write`（`POST /v1/prompt.rule`，扩展加长期规则）
   *    + 2026-12-04 `state:write`（`POST /v1/ext.data.write`，扩展存自己那一格数据）。
   *    + 2026-12-13 `history:read`（`POST /v1/history`，读账本原文，045）。
   *    + 2026-12-15 `subscriptions:read` / `subscriptions:write`（S5 订阅中心扩展 API）。
   *    + 2026-12-17 `mood:write`（`POST /v1/mood/nudge`，调她当前的心情，D5）。
   * 那五个只给 `/quick` 的 op 判权用，`/v1` 还没有端点；
   * 但令牌是按这份表发放的，所以必须在这里。
   */
  assert.equal(V1_SCOPES.length, 24, 'scope 表条数变了就回来对一遍（见上）');
  assert.ok(V1_SCOPES.includes('core:write'), '最高等级能力要在 scope 表里才能被清单声明');
  assert.ok(V1_SCOPES.includes('config:write'), '改配置有专用 scope，别复用 prompt:write');
  assert.ok(V1_SCOPES.includes('group:write'), '踢人 / 禁言有专用 scope，别复用 message:write');
  assert.ok(V1_SCOPES.includes('rule:write'), '加规则有专用 scope：它每轮都在，影响面比改人格大');
  assert.ok(V1_SCOPES.includes('state:write'), '写自己的数据目录要单独声明，别复用 state:read');
  assert.ok(V1_SCOPES.includes('mood:write'), '改心情有专用 scope，别复用 state:write / agent:write');
  assert.ok(V1_SCOPES.includes('subscriptions:write'), '订阅播报写权限要单独声明');
  assert.ok(V1_SCOPES.includes('subscriptions:read'), '订阅来源只读权限要单独声明');
  assert.ok(V1_ROUTES['POST /v1/message']);
});

test('G3-6 extId 从令牌读：body 传 extId 被忽略并记 warn', async (t) => {
  let got = null;
  const f = fixture(t, { hooks: { 'memory.ext.add': async ({ body }) => { got = body; return { body: { ok: true } }; } } });
  await call(f.api, 'POST', '/v1/memory/ext.add', {
    token: f.issued.token, body: { extId: 'evil-other', fact: 'x' },
  });
  assert.equal(got.extId, 'bili');
  assert.ok(f.warns.some((m) => m.includes('忽略请求体里的 extId')));
});

// ---------------------------------------------------------------- 3.2 令牌链路

test('G3-7 api.clients 只存 hash；明文只在 secrets/<id>.json', (t) => {
  const f = fixture(t);
  const raw = fs.readFileSync(f.store.file, 'utf8');
  assert.ok(raw.includes(f.issued.hash));
  assert.ok(!raw.includes(f.issued.token));
  const secretPath = join(f.dir, 'secrets', 'bili.json');
  const sec = JSON.parse(fs.readFileSync(secretPath, 'utf8'));
  assert.equal(sec.token, f.issued.token);
  assert.equal(sec.ref, 'ROOST_EXT_BILI_TOKEN');
  // 默认 scope：写自己记忆 + 读状态（阶段 8 起的策略）
  assert.equal(f.store.get('ext:bili').scopes.join(), 'memory:write,state:read');
});

test('G3-8 吊销生效；轮换后旧令牌 401、新令牌可用', async (t) => {
  const f = fixture(t);
  const rotated = f.secrets.rotate('bili', f.store);
  assert.equal((await call(f.api, 'GET', '/v1/whoami', { token: f.issued.token })).status, 401);
  assert.equal((await call(f.api, 'GET', '/v1/whoami', { token: rotated.token })).status, 200);
  f.secrets.revoke('bili', f.store);
  assert.equal((await call(f.api, 'GET', '/v1/whoami', { token: rotated.token })).status, 401);
  assert.equal(fs.existsSync(join(f.dir, 'secrets', 'bili.json')), false);
});

test('G3-9 备份还原缺失自动重建：hash 变化、旧令牌失效', async (t) => {
  const f = fixture(t);
  fs.rmSync(join(f.dir, 'secrets', 'bili.json'));
  const rebuilt = f.secrets.ensure('bili', f.store);
  assert.equal(rebuilt.regenerated, true);
  assert.notEqual(rebuilt.hash, f.issued.hash);
  assert.equal((await call(f.api, 'GET', '/v1/whoami', { token: f.issued.token })).status, 401);
  assert.equal((await call(f.api, 'GET', '/v1/whoami', { token: rebuilt.token })).status, 200);
  assert.equal(f.secrets.ensure('bili', f.store).regenerated, false);
});

test('G3-10 install 自动发令牌、remove 自动吊销（ext-registry 接线）', (t) => {
  const dir = tmpHome(t);
  const src = join(dir, 'bili');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(join(src, 'plugin.json'), JSON.stringify({
    api: 1, kind: EXT_KIND, id: 'bili', name: 'B', description: 'd',
    transport: 'stdio', command: 'node', args: ['./s.mjs'], serverName: 'bili',
  }), 'utf8');
  const store = createClientStore({ dir });
  const secrets = createExtSecrets({ dir });
  const reg = createExtRegistry({ dir, secrets, clientStore: store });
  const r = reg.install(src, { source: { repo: 'market' } });
  assert.equal(r.ok, true);
  assert.equal(r.tokenIssued, true);
  assert.ok(store.get('ext:bili'));
  assert.ok(secrets.read('bili').token);
  assert.equal(reg.remove('bili').ok, true);
  assert.equal(store.get('ext:bili'), null);
  assert.equal(secrets.read('bili'), null);
});

/**
 * 自查补的守卫：**文档说的「可用」必须等于真实行为**。
 *
 * 之前 `docs/API.md` 把 16 条端点写得一模一样，而实际只有 5 条能跑、10 条恒回
 * 501。第三方照着文档开发，写完才发现一半端点不通。这条断言把「未接线清单」
 * 钉成快照：接一条就少一条，测试会红，逼着同步文档与 `V1_IMPLEMENTED_HOOKS`。
 */
test('自查：未接线端点清单是硬快照（已清空）', () => {
  const notReady = Object.keys(V1_ROUTES).filter((k) => !isRouteImplemented(k)).sort();
  assert.deepEqual(notReady, [], '接线一条就更新这份快照，并重跑 build-ext-docs');

  /**
   * 2026-11-14 全放开：不再有「设计上永久不开放」的端点。安全边界改由
   * 清单静态声明 + 安装时分级告知（ext-tier.js L0–L3）。
   *
   * 2026-11-16：`session.configure` 与人格 / 配置七条一起接线，这份清单
   * 因此清空 —— 路由表里的每一条现在都真能跑，文档的「可用」列全绿。
   */
  assert.deepEqual([...V1_DESIGNED_OFF], []);
  assert.equal(isRouteDesignedOff('POST /v1/session.configure'), false);
  assert.equal(isRouteImplemented('POST /v1/session.configure'), true);

  // 已实现的 hook 必须真在路由表里被用到，不能是死名单
  for (const name of V1_IMPLEMENTED_HOOKS) {
    assert.ok(
      Object.values(V1_ROUTES).some((r) => r.hook === name),
      `V1_IMPLEMENTED_HOOKS 里的「${name}」没有任何路由在用`,
    );
  }
  // 内置路由不能靠 hook 蒙混
  for (const key of V1_BUILTIN_ROUTES) {
    assert.ok(key in V1_ROUTES, `V1_BUILTIN_ROUTES 里的「${key}」不在路由表`);
    assert.equal(V1_ROUTES[key].hook, null, `内置路由「${key}」不该声明 hook`);
  }
  // 每条未实现的路由都必须有 hook 名（否则是漏写了路由定义，不是「未接线」）
  for (const key of notReady) {
    assert.ok(V1_ROUTES[key].hook, `${key} 既没实现也没 hook 名，路由表定义不完整`);
  }
});

test('自查：声明已实现但没传 hook 时要有 warn（不静默降级成 501）', (t) => {
  const warns = [];
  createApiV1({
    dir: tmpHome(t),
    clientStore: null,
    auditFn: () => {},
    hooks: {}, // 一个都不传
    log: { warn: (m) => warns.push(m) },
  });
  for (const name of V1_IMPLEMENTED_HOOKS) {
    assert.ok(warns.some((w) => w.includes(name)), `缺 hook「${name}」没告警：${warns.join(' | ')}`);
  }
});
