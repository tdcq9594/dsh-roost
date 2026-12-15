/**
 * 067 · 订阅中心 S5：扩展 API `/v1/subscriptions/*` + 新 scope + 文档守卫。
 *
 * 跑法：node --test test/subscriptions-api-v1.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { createApiV1, V1_ROUTES, V1_SCOPES, V1_IMPLEMENTED_HOOKS, isRouteImplemented } from '../src/api-v1.js';
import { createClientStore, createExtRegistry, EXT_ALLOWED_SCOPES, EXT_SENSITIVE_SCOPES, sensitiveScopesOf, validateManifest } from '../src/ext-registry.js';
import { createSubscriptionHub, isValidOrigin, roomKeyOf } from '../src/subscriptions.js';
import { createSubscriptionApiHooks } from '../src/ext-subscriptions-hooks.js';
import { createExtPanel, SENSITIVE_SCOPES } from '../src/ext-panel.js';
import { deriveTier, SCOPE_INFO } from '../src/ext-tier.js';
import { renderApiMd, renderDts, API_DOC, DTS_DOC } from '../src/ext-docs.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const originOf = (id = 'g1', extra = {}) => ({
  platform: 'qq', botId: 'bot1', selfId: 'self1', type: 'group', id, ...extra,
});

const featuresOf = (id = 'g1') => [{
  id: 'video', name: '视频更新', description: 'UP 主发新视频',
  origins: [originOf(id)],
}];

function tmpHome(t) {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-sub-api-'));
  t.after(() => {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  });
  return d;
}

function fixture(t) {
  const dir = tmpHome(t);
  const store = createClientStore({ dir });
  const tokens = {
    alpha: 'tok-alpha-0123456789',
    beta: 'tok-beta-0123456789',
    reader: 'tok-reader-0123456789',
    writer: 'tok-writer-0123456789',
    none: 'tok-none-0123456789',
    panel: 'tok-panel-0123456789',
  };
  store.add({ id: 'ext:alpha', extId: 'alpha', name: 'A', hash: sha(tokens.alpha), scopes: ['subscriptions:write', 'subscriptions:read'], enabled: true });
  store.add({ id: 'ext:beta', extId: 'beta', name: 'B', hash: sha(tokens.beta), scopes: ['subscriptions:write', 'subscriptions:read'], enabled: true });
  store.add({ id: 'ext:reader', extId: 'reader', name: 'R', hash: sha(tokens.reader), scopes: ['subscriptions:read'], enabled: true });
  store.add({ id: 'ext:writer', extId: 'writer', name: 'W', hash: sha(tokens.writer), scopes: ['subscriptions:write'], enabled: true });
  store.add({ id: 'ext:none', extId: 'none', name: 'N', hash: sha(tokens.none), scopes: ['state:read'], enabled: true });
  /** 面板发放的客户端：没有 extId，不能注册 / 投递 / 注销订阅来源 */
  store.add({ id: 'panel-x', name: 'P', hash: sha(tokens.panel), scopes: ['subscriptions:write', 'subscriptions:read'], enabled: true });

  const sent = [];
  const hub = createSubscriptionHub({
    send: async (target, content) => {
      sent.push({ target, content });
      return { ok: true, ids: [`msg-${target.id}`] };
    },
    log: () => {},
  });
  const subApi = createSubscriptionApiHooks({ hubOf: () => hub, log: () => {} });
  const api = createApiV1({
    dir, clientStore: store, auditFn: () => {}, log: { warn: () => {} }, hooks: subApi.hooks,
  });
  return { dir, store, hub, subApi, api, tokens, sent };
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

const registerBody = (id = 'alpha-src', over = {}) => ({
  id, name: 'A 来源', emptyHint: '还没有内容', features: featuresOf('g1'), ...over,
});

// ---------------------------------------------------------------- T1 scope 校验

test('T1 scope 校验：缺 / 错 scope 一律 403，读与写互不越权', async (t) => {
  const f = fixture(t);

  // 完全没订阅 scope 的令牌：三条写端点 + 读端点全 403
  for (const [method, path, body] of [
    ['POST', '/v1/subscriptions/register', registerBody()],
    ['POST', '/v1/subscriptions/publish', { source: 'alpha-src', notice: {} }],
    ['POST', '/v1/subscriptions/unregister', { id: 'alpha-src' }],
    ['GET', '/v1/subscriptions/list', undefined],
  ]) {
    const r = await call(f.api, method, path, { token: f.tokens.none, body });
    assert.equal(r.status, 403, `${method} ${path} 缺 scope 应 403`);
    assert.equal(r.body.error, 'forbidden');
    assert.match(r.body.message, /缺少 scope：subscriptions:/);
  }

  // 只有读 scope：读 200，三条写端点 403
  const rd = await call(f.api, 'GET', '/v1/subscriptions/list', { token: f.tokens.reader });
  assert.equal(rd.status, 200);
  assert.deepEqual(rd.body.sources, []);
  assert.equal((await call(f.api, 'POST', '/v1/subscriptions/register', { token: f.tokens.reader, body: registerBody() })).status, 403);
  assert.equal((await call(f.api, 'POST', '/v1/subscriptions/publish', { token: f.tokens.reader, body: { source: 'x', notice: {} } })).status, 403);
  assert.equal((await call(f.api, 'POST', '/v1/subscriptions/unregister', { token: f.tokens.reader, body: { id: 'x' } })).status, 403);

  // 只有写 scope：写 200，读 403
  const reg = await call(f.api, 'POST', '/v1/subscriptions/register', { token: f.tokens.writer, body: registerBody('writer-src') });
  assert.equal(reg.status, 200);
  const list = await call(f.api, 'GET', '/v1/subscriptions/list', { token: f.tokens.writer });
  assert.equal(list.status, 403);
  assert.match(list.body.message, /subscriptions:read/);
});

// ---------------------------------------------------------------- T2 注册 / 归属 / 校验

test('T2 register：归属只认令牌 extId，冒名 / 非法声明 / callbacks 全部拒绝', async (t) => {
  const f = fixture(t);

  const ok = await call(f.api, 'POST', '/v1/subscriptions/register', {
    token: f.tokens.alpha, body: { ...registerBody(), extId: 'beta' },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.updated, false);
  assert.equal(ok.body.source.id, 'alpha-src');
  assert.deepEqual(f.subApi.ownersSnapshot(), { 'alpha-src': 'alpha' }, 'extId 由令牌决定，body 自报的 beta 被忽略');

  // 同一扩展再注册 = 更新
  const upd = await call(f.api, 'POST', '/v1/subscriptions/register', {
    token: f.tokens.alpha, body: registerBody('alpha-src', { name: 'A 来源 v2' }),
  });
  assert.equal(upd.status, 200);
  assert.equal(upd.body.updated, true);
  assert.equal(f.hub.sourceOf('alpha-src').name, 'A 来源 v2');

  // 别的扩展同名注册 → 403（防冒名）
  const steal = await call(f.api, 'POST', '/v1/subscriptions/register', {
    token: f.tokens.beta, body: registerBody('alpha-src'),
  });
  assert.equal(steal.status, 403);
  assert.equal(steal.body.error, 'forbidden');

  // 没绑 extId 的面板令牌 → 403
  const panel = await call(f.api, 'POST', '/v1/subscriptions/register', {
    token: f.tokens.panel, body: registerBody('panel-src'),
  });
  assert.equal(panel.status, 403);
  assert.match(panel.body.message, /没有绑定扩展/);

  // 非法来源声明 → 400
  for (const bad of [
    registerBody('A-Bad'),
    registerBody('alpha-src', { name: '' }),
    registerBody('alpha-src', { features: [] }),
    registerBody('alpha-src', { features: [{ id: 'video', name: '视频', origins: [{ platform: 'qq' }] }] }),
    registerBody('alpha-src', { features: [{ id: 'video', name: '视频' }, { id: 'video', name: '重复' }] }),
    registerBody('alpha-src', { features: [{ id: '视频', name: '非法 id' }] }),
  ]) {
    const r = await call(f.api, 'POST', '/v1/subscriptions/register', { token: f.tokens.beta, body: bad });
    assert.equal(r.status, 400, `非法注册应 400：${JSON.stringify(bad).slice(0, 80)}`);
    assert.equal(r.body.error, 'bad_request');
  }

  // callbacks 本批不支持 → 明确 unsupported，且 hub 上不挂回调
  const cb = await call(f.api, 'POST', '/v1/subscriptions/register', {
    token: f.tokens.beta,
    body: registerBody('beta-src', { callbacks: { cancel: 'cancel', deduplicate: 'dedup' } }),
  });
  assert.equal(cb.status, 400);
  assert.equal(cb.body.error, 'unsupported');
  const src = f.hub.sourceOf('alpha-src');
  assert.equal(src.cancel, undefined);
  assert.equal(src.deduplicate, undefined);
});

// ---------------------------------------------------------------- T3 publish 归属与形状

test('T3 publish：只能投自己的 source；invalid notice 拒绝；成功返回 SubDelivery', async (t) => {
  const f = fixture(t);
  await call(f.api, 'POST', '/v1/subscriptions/register', { token: f.tokens.alpha, body: registerBody('alpha-src') });
  await call(f.api, 'POST', '/v1/subscriptions/register', { token: f.tokens.beta, body: registerBody('beta-src', { features: featuresOf('g2') }) });

  const notice = {
    feature: 'video', key: 'evt-1', content: { text: 'SECRET-BODY' }, source: originOf('g1'),
  };

  // 投别人的 source / 不存在的 source / 面板令牌 → 403
  assert.equal((await call(f.api, 'POST', '/v1/subscriptions/publish', { token: f.tokens.beta, body: { source: 'alpha-src', notice } })).status, 403);
  assert.equal((await call(f.api, 'POST', '/v1/subscriptions/publish', { token: f.tokens.alpha, body: { source: 'nope', notice } })).status, 403);
  assert.equal((await call(f.api, 'POST', '/v1/subscriptions/publish', { token: f.tokens.panel, body: { source: 'alpha-src', notice } })).status, 403);

  // 非法 notice → 400
  for (const badNotice of [
    undefined,
    {},
    { ...notice, feature: '' },
    { ...notice, key: '   ' },
    { ...notice, content: undefined },
    { ...notice, content: ['x'] },
    { ...notice, source: { platform: 'qq', botId: 'b', selfId: 's', type: 'dm', id: 'g1' } },
    { ...notice, expiresAt: 'tomorrow' },
    { ...notice, distribution: { candidates: ['ok', 3] } },
    { ...notice, distribution: { event: '' } },
  ]) {
    const r = await call(f.api, 'POST', '/v1/subscriptions/publish', {
      token: f.tokens.alpha, body: { source: 'alpha-src', notice: badNotice },
    });
    assert.equal(r.status, 400, `非法 notice 应 400：${String(JSON.stringify(badNotice) ?? 'undefined').slice(0, 80)}`);
  }

  // 成功：返回 SubDelivery，不回显正文
  const ok = await call(f.api, 'POST', '/v1/subscriptions/publish', {
    token: f.tokens.alpha, body: { source: 'alpha-src', notice },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.receipts.length, 1);
  assert.deepEqual(ok.body.receipts[0].ids, ['msg-g1']);
  assert.equal(ok.body.receipts[0].target.id, 'g1');
  assert.ok(!JSON.stringify(ok.body).includes('SECRET-BODY'), '响应不能带正文');

  // 台账行不含正文
  const rows = f.hub.reportsSnapshot();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, 'alpha-src');
  assert.ok(!('content' in rows[0]));

  // 未知 feature：hub 返回 ok:false（不是 500，也不是 400）
  const unknown = await call(f.api, 'POST', '/v1/subscriptions/publish', {
    token: f.tokens.alpha, body: { source: 'alpha-src', notice: { ...notice, feature: 'nope' } },
  });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body.ok, false);
  assert.deepEqual(unknown.body.receipts, []);
});

// ---------------------------------------------------------------- T4 unregister / 卸载清理

test('T4 unregister：不能注销别人的来源；注销后 publish 失败；卸载清理名下来源', async (t) => {
  const f = fixture(t);
  await call(f.api, 'POST', '/v1/subscriptions/register', { token: f.tokens.alpha, body: registerBody('alpha-src') });
  await call(f.api, 'POST', '/v1/subscriptions/register', { token: f.tokens.beta, body: registerBody('beta-src') });

  // 别人的来源不能注销
  const cross = await call(f.api, 'POST', '/v1/subscriptions/unregister', { token: f.tokens.beta, body: { id: 'alpha-src' } });
  assert.equal(cross.status, 403);

  // 自己注销（id 别名 source 也认）
  const gone = await call(f.api, 'POST', '/v1/subscriptions/unregister', { token: f.tokens.alpha, body: { source: 'alpha-src' } });
  assert.equal(gone.status, 200);
  assert.equal(gone.body.ok, true);
  assert.equal(gone.body.removed, true);
  assert.equal(f.hub.sourceOf('alpha-src'), null);

  // 注销后 publish 失败（403）
  const pub = await call(f.api, 'POST', '/v1/subscriptions/publish', {
    token: f.tokens.alpha,
    body: { source: 'alpha-src', notice: { feature: 'video', key: 'k', content: { text: 'x' }, source: originOf('g1') } },
  });
  assert.equal(pub.status, 403);

  // 幂等：再注销回 removed:false
  const again = await call(f.api, 'POST', '/v1/subscriptions/unregister', { token: f.tokens.alpha, body: { id: 'alpha-src' } });
  assert.equal(again.status, 200);
  assert.equal(again.body.removed, false);

  // 扩展卸载清理：cleanupExt 注销该扩展名下所有来源
  await call(f.api, 'POST', '/v1/subscriptions/register', { token: f.tokens.alpha, body: registerBody('alpha-src') });
  assert.ok(f.hub.sourceOf('alpha-src'));
  assert.equal(f.subApi.cleanupExt('alpha'), 1);
  assert.equal(f.hub.sourceOf('alpha-src'), null);
  assert.ok(f.hub.sourceOf('beta-src'), '别的扩展的来源不受影响');
  assert.equal((await call(f.api, 'POST', '/v1/subscriptions/publish', {
    token: f.tokens.alpha,
    body: { source: 'alpha-src', notice: { feature: 'video', key: 'k', content: { text: 'x' }, source: originOf('g1') } },
  })).status, 403);
});

// ---------------------------------------------------------------- T5 list 只读隔离 / 无正文 / room 过滤

test('T5 list：只返回自己的来源 / 目标 / 播报摘要，不含正文，可 room 过滤', async (t) => {
  const f = fixture(t);
  await call(f.api, 'POST', '/v1/subscriptions/register', { token: f.tokens.alpha, body: registerBody('alpha-src') });
  await call(f.api, 'POST', '/v1/subscriptions/register', { token: f.tokens.beta, body: registerBody('beta-src', { features: featuresOf('g2') }) });

  const n1 = { feature: 'video', key: 'k1', content: { text: 'SECRET-ALPHA' }, source: originOf('g1') };
  const n2 = { feature: 'video', key: 'k1', content: { text: 'SECRET-BETA' }, source: originOf('g2') };
  assert.equal((await call(f.api, 'POST', '/v1/subscriptions/publish', { token: f.tokens.alpha, body: { source: 'alpha-src', notice: n1 } })).status, 200);
  assert.equal((await call(f.api, 'POST', '/v1/subscriptions/publish', { token: f.tokens.beta, body: { source: 'beta-src', notice: n2 } })).status, 200);

  const list = await call(f.api, 'GET', '/v1/subscriptions/list', { token: f.tokens.alpha });
  assert.equal(list.status, 200);
  assert.equal(list.body.sources.length, 1);
  assert.equal(list.body.sources[0].id, 'alpha-src');
  assert.ok(!JSON.stringify(list.body).includes('beta-src'), '不能看到别的扩展的来源');
  assert.ok(!JSON.stringify(list.body).includes('SECRET-ALPHA'), '不能返回播报正文');

  const src = list.body.sources[0];
  const g1Room = roomKeyOf(originOf('g1'));
  assert.ok(src.targets.includes(g1Room), '目标里要有 origins 推出的 roomKey');
  assert.equal(src.features[0].id, 'video');
  assert.equal(src.reports.length, 1);
  assert.equal(src.reports[0].source, 'alpha-src');
  assert.equal(src.reports[0].feature, 'video');
  assert.equal(src.reports[0].name, '视频更新');
  assert.deepEqual(src.reports[0].ids, ['msg-g1']);
  assert.ok(!('content' in src.reports[0]));

  // room 过滤：只保留该会话的目标与播报
  const filtered = await call(f.api, 'GET', `/v1/subscriptions/list?room=${encodeURIComponent(g1Room)}`, { token: f.tokens.alpha });
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.room, g1Room);
  assert.equal(filtered.body.sources[0].reports.length, 1);
  assert.deepEqual(filtered.body.sources[0].targets, [g1Room]);

  const otherRoom = roomKeyOf(originOf('g2'));
  const empty = await call(f.api, 'GET', `/v1/subscriptions/list?room=${encodeURIComponent(otherRoom)}`, { token: f.tokens.alpha });
  assert.equal(empty.status, 200);
  assert.equal(empty.body.sources[0].reports.length, 0);
  assert.deepEqual(empty.body.sources[0].targets, []);
});

// ---------------------------------------------------------------- T6 敏感 scope 二次确认

test('T6 敏感 scope：subscriptions:write 进敏感清单，面板发令牌需二次确认；read 不敏感', async (t) => {
  assert.ok(V1_SCOPES.includes('subscriptions:read'));
  assert.ok(V1_SCOPES.includes('subscriptions:write'));
  assert.ok(EXT_ALLOWED_SCOPES.includes('subscriptions:read'));
  assert.ok(EXT_ALLOWED_SCOPES.includes('subscriptions:write'));
  assert.ok(EXT_SENSITIVE_SCOPES.includes('subscriptions:write'), '写权限必须敏感');
  assert.ok(!EXT_SENSITIVE_SCOPES.includes('subscriptions:read'), '只读权限不敏感');
  assert.ok(SENSITIVE_SCOPES.includes('subscriptions:write'));
  assert.ok(SCOPE_INFO['subscriptions:read'] && SCOPE_INFO['subscriptions:write']);
  assert.equal(deriveTier({ scopes: ['subscriptions:write'] }).id, 'L2');
  assert.equal(deriveTier({ scopes: ['subscriptions:read'] }).id, 'L0');
  assert.deepEqual(sensitiveScopesOf({ scopes: ['subscriptions:read', 'subscriptions:write'] }), ['subscriptions:write']);
  const manifest = {
    api: 1, kind: 'dsh-extension', id: 'alpha', serverName: 'alpha', name: 'A', description: 'd',
    transport: 'stdio', command: 'node', args: ['s.mjs'],
    scopes: ['subscriptions:read', 'subscriptions:write'],
  };
  assert.equal(validateManifest(manifest).ok, true);

  // 面板发放客户端：写 scope 不 confirm 被拒，confirm 才成；读 scope 直接成
  const dir = tmpHome(t);
  const registry = createExtRegistry({ dir });
  const clientStore = createClientStore({ dir });
  const panel = createExtPanel({ dir, registry, clientStore, log: { warn: () => {} } });
  const need = panel.createClient({ name: 'x', scopes: ['subscriptions:write'], principal: 'owner' });
  assert.equal(need.ok, false);
  assert.equal(need.reason, 'needs_confirm');
  const okWrite = panel.createClient({ name: 'x', scopes: ['subscriptions:write'], confirm: true, principal: 'owner' });
  assert.equal(okWrite.ok, true);
  const okRead = panel.createClient({ name: 'y', scopes: ['subscriptions:read'], principal: 'owner' });
  assert.equal(okRead.ok, true);
});

// ---------------------------------------------------------------- T7 文档 / 类型 / 路由表同步

test('T7 文档与类型同步：新路由与 scope 在 API.md / extension.d.ts 里，ROUTE_NOTES 完整', () => {
  const apiMd = fs.readFileSync(new URL(`../docs/${API_DOC}`, import.meta.url), 'utf8');
  const dts = fs.readFileSync(new URL(`../docs/${DTS_DOC}`, import.meta.url), 'utf8');
  assert.equal(apiMd, renderApiMd({ version: VERSION }), 'docs/API.md 与源码生成结果不一致（重跑 build-ext-docs）');
  assert.equal(dts, renderDts(), 'docs/extension.d.ts 与源码生成结果不一致（重跑 build-ext-docs）');

  for (const [key, scope] of [
    ['POST /v1/subscriptions/register', 'subscriptions:write'],
    ['POST /v1/subscriptions/publish', 'subscriptions:write'],
    ['POST /v1/subscriptions/unregister', 'subscriptions:write'],
    ['GET /v1/subscriptions/list', 'subscriptions:read'],
  ]) {
    assert.ok(V1_ROUTES[key], `路由表缺 ${key}`);
    assert.equal(V1_ROUTES[key].scope, scope, `${key} 的 scope 应为 ${scope}`);
    assert.equal(isRouteImplemented(key), true, `${key} 应标记已实现`);
    assert.ok(V1_IMPLEMENTED_HOOKS.includes(V1_ROUTES[key].hook));
    const [method, path] = key.split(' ');
    assert.ok(apiMd.includes(`| ${method} | \`${path}\` | \`${scope}\` | ✅ 可用 |`), `API.md 缺 ${key} 的可用行`);
  }
  assert.ok(apiMd.includes('- `subscriptions:read`'), 'API.md scope 清单缺 subscriptions:read');
  assert.ok(apiMd.includes('- `subscriptions:write`（**敏感**：面板发放要二次确认）'), 'API.md 没把 write 标成敏感');
  assert.ok(dts.includes("| 'subscriptions:read'"), 'extension.d.ts 的 V1Scope 缺 subscriptions:read');
  assert.ok(dts.includes("| 'subscriptions:write'"), 'extension.d.ts 的 V1Scope 缺 subscriptions:write');
  const sensBlock = dts.slice(dts.indexOf('export type SensitiveScope'), dts.indexOf('/** 拒绝诊断的五层来源'));
  assert.ok(sensBlock.includes("| 'subscriptions:write'"), 'extension.d.ts 的 SensitiveScope 缺 subscriptions:write');

  // 每条路由都在文档里（renderApiMd 本身对 ROUTE_NOTES 做双向校验）
  for (const key of Object.keys(V1_ROUTES)) {
    const [method, path] = key.split(' ');
    assert.ok(apiMd.includes(`| ${method} | \`${path}\` |`), `API.md 缺 ${key}`);
  }
});

// ---------------------------------------------------------------- T9 notice 合法边界

test('T9 publish：合法可选字段通过，content 字符串可用，distribution 只传候选过滤目标', async (t) => {
  const f = fixture(t);
  await call(f.api, 'POST', '/v1/subscriptions/register', {
    token: f.tokens.alpha,
    body: registerBody('alpha-src', { features: [{ id: 'video', name: '视频更新', origins: [originOf('g1'), originOf('g2')] }] }),
  });
  const g1Room = roomKeyOf(originOf('g1'));

  const ok = await call(f.api, 'POST', '/v1/subscriptions/publish', {
    token: f.tokens.alpha,
    body: {
      source: 'alpha-src',
      notice: {
        feature: 'video', key: 'k-str', content: '纯文本载荷', source: originOf('g1'),
        expiresAt: Date.now() + 60_000,
        distribution: { event: 'evt', candidates: [g1Room] },
      },
    },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.receipts.length, 1);
  assert.equal(ok.body.receipts[0].target.id, 'g1', 'candidates 只留 g1');
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].content, '纯文本载荷');
});

// ---------------------------------------------------------------- T10 宿主/内部来源不可被冒名覆盖或注销

test('T10 宿主已注册的来源不能被扩展同名注册或注销', async (t) => {
  const f = fixture(t);
  f.hub.register({
    id: 'host-src', name: '宿主来源', features: () => [{ id: 'video', name: '视频' }],
  });
  const reg = await call(f.api, 'POST', '/v1/subscriptions/register', {
    token: f.tokens.alpha, body: registerBody('host-src'),
  });
  assert.equal(reg.status, 403, '同名宿主来源不能被扩展覆盖');
  assert.equal(f.hub.sourceOf('host-src').name, '宿主来源');

  const un = await call(f.api, 'POST', '/v1/subscriptions/unregister', {
    token: f.tokens.alpha, body: { id: 'host-src' },
  });
  assert.equal(un.status, 403, '宿主来源不能被扩展注销');
  assert.ok(f.hub.sourceOf('host-src'));
});

// ---------------------------------------------------------------- T11 list 摘要排序与上限

test('T11 list：播报摘要按时间倒序且每来源最多 20 条', async (t) => {
  const f = fixture(t);
  let clock = 1_700_000_000_000;
  const hub = createSubscriptionHub({
    now: () => clock,
    send: async (target) => ({ ok: true, ids: [`msg-${clock}`] }),
    log: () => {},
  });
  const subApi = createSubscriptionApiHooks({ hubOf: () => hub, log: () => {} });
  const api = createApiV1({ dir: f.dir, clientStore: f.store, auditFn: () => {}, log: { warn: () => {} }, hooks: subApi.hooks });
  const reg = await call(api, 'POST', '/v1/subscriptions/register', { token: f.tokens.alpha, body: registerBody('alpha-src') });
  assert.equal(reg.status, 200);

  for (let i = 0; i < 22; i++) {
    clock += 1000;
    const r = await call(api, 'POST', '/v1/subscriptions/publish', {
      token: f.tokens.alpha,
      body: { source: 'alpha-src', notice: { feature: 'video', key: `k-${i}`, content: { text: `body-${i}` }, source: originOf('g1') } },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
  }
  const list = await call(api, 'GET', '/v1/subscriptions/list', { token: f.tokens.alpha });
  assert.equal(list.status, 200);
  const reports = list.body.sources[0].reports;
  assert.equal(reports.length, 20, '每来源摘要最多 20 条');
  assert.equal(reports[0].at, clock, '最新一条在最前');
  for (let i = 1; i < reports.length; i++) {
    assert.ok(Number(reports[i - 1].at) >= Number(reports[i].at), '按时间倒序');
  }
  assert.ok(!JSON.stringify(list.body).includes('body-21'), '摘要不含正文');
});

// ---------------------------------------------------------------- T8 宿主接线（源码切片）

test('T8 宿主接线：hook 以闭包注入 subscriptionHub，卸载时清理，产物与路由名一致', () => {
  const host = fs.readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const apiV1 = fs.readFileSync(new URL('../ts-src/api-v1.ts', import.meta.url), 'utf8');
  assert.match(host, /import \{ createSubscriptionApiHooks \} from '\.\/ext-subscriptions-hooks\.js'/);
  assert.match(host, /createSubscriptionApiHooks\(\{\s*hubOf: \(\) => subscriptionHub/);
  assert.match(host, /\.\.\.subscriptionApi\.hooks/);
  assert.match(host, /if \(r\.ok\) subscriptionApi\.cleanupExt\(String\(arg\?\.id \?\? ''\)\)/);
  for (const hook of ['subscriptions.register', 'subscriptions.publish', 'subscriptions.unregister', 'subscriptions.list']) {
    assert.ok(apiV1.includes(`hook: '${hook}'`), `api-v1.ts 缺 ${hook}`);
  }
  // 回调不支持：SubSource 不挂 cancel / deduplicate
  const hooksSrc = fs.readFileSync(new URL('../ts-src/ext-subscriptions-hooks.ts', import.meta.url), 'utf8');
  assert.ok(!/cancel\s*:/.test(hooksSrc.replace(/\/\*[\s\S]*?\*\//g, '')), 'SubSource 不应挂 cancel 回调');
  assert.ok(!/deduplicate\s*:/.test(hooksSrc.replace(/\/\*[\s\S]*?\*\//g, '')), 'SubSource 不应挂 deduplicate 回调');
});
