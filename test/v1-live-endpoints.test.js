/**
 * 端到端：真起 `createInboundServer`，把注册的 `/v1` 端点全打一遍。
 *
 * 这条测试的目的是锁住**文档状态列 == 真实行为**：
 *   · 标 ✅ 的必须是 2xx（或 4xx = 参数/权限问题，不是「没实现」）；
 *   · 标 ⛔ / 🚫 的必须是 501。
 *
 * 上一轮就是这里出的问题：`API.md` 把 16 条写得一模一样，实际 10 条恒 501。
 *
 * 跑法：node --test test/v1-live-endpoints.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { createInboundServer } from '../src/server.js';
import { controlledFixture } from './controlled-turn-fixture.js';
import { createExtPromptContexts } from '../src/ext-prompt.js';
import { createExtRules } from '../src/ext-rules.js';
import {
  createApiV1, V1_ROUTES, V1_SCOPES, isRouteImplemented, isRouteDesignedOff,
} from '../src/api-v1.js';
import { createClientStore } from '../src/ext-registry.js';
import { createExtApiHooks } from '../src/ext-api-hooks.js';
import { createExtPersona } from '../src/ext-persona.js';
import { createExtConfigHooks } from '../src/ext-config-hooks.js';
import { createExtMemoryEdit } from '../src/ext-memory-edit.js';
import { createExtObserve } from '../src/ext-observe.js';
import { createExtAct } from '../src/ext-act.js';
import { createSubscriptionApiHooks } from '../src/ext-subscriptions-hooks.js';

function tmpHome(t) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'roost-v1-live-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  });
  return dir;
}

function probeClient(dir) {
  const store = createClientStore({ dir });
  const token = 'live-endpoint-token-1234567890';
  store.add({
    id: 'probe', name: '探针',
    hash: createHash('sha256').update(token).digest('hex'),
    scopes: [...V1_SCOPES], enabled: true,
  });
  return { store, token };
}

function hostHooks(dir) {
  // 全套假依赖：这条测试验的是「接线 + 鉴权 + 状态码」，不是宿主内部逻辑。
  return createExtApiHooks({
    /**
     * `ext.data.*` 三条要一个真目录，否则 `ext.data.path` 会回 500
     * （「宿主数据目录不可用」）—— 那不算 501，但也不是「真的能用」。
     */
    dataDirOf: () => dir,
    cfgOf: () => ({ speakUp: { enabled: false, chatId: 'u1' } }),
    /** `prompt.context` 要一个真 store，否则探针会拿到 501（那是「没接线」的信号） */
    promptContextsOf: () => createExtPromptContexts({ log: () => {} }),
    /** 同上：`prompt.rule` 没有 store 也会 501 */
    rulesOf: () => createExtRules({ log: () => {} }),
    moodOf: () => ({ valence: 0, energy: 0.5 }),
    moodTextOf: () => '平静',
    /** 099 D5：`/v1/mood/nudge` 要真写入落点，否则探针会拿到 501（那是「未注入」信号） */
    moodSetOf: (patch) => ({ valence: 0, energy: 0.5, sociability: 0.5, updatedAt: 1, ...patch }),
    memoryOf: () => ({
      listRanked: () => ({ global: [], chat: [] }),
      add: () => true,
      hasAuthz: () => true,
    }),
    journalOf: () => ({ recent: () => [] }),
    aliasesOf: () => [],
    channelOf: () => ({ get: () => ({
      send: async () => ({ ok: true, id: 'm1' }),
      sendVoice: async () => ({ ok: true, id: 'v1' }),
    }) }),
    speakUpOf: () => ({ state: () => ({}), fire: async () => ({ ok: true }) }),
    agentFor: async () => ({ agent: {} }),
    mount: () => {},
    onInbound: () => {},
    bucketOfFn: () => 'member',
    lastBucketOf: () => '',
    setupOf: () => ({ roostOwner: () => '', ownersConfigured: false }),
  });
}

function personaAndConfigHooks() {
  /**
   * 人格与配置这两组用**真实现 + 内存桩**，不用「一律 200」的占位：
   * 它们的行为（404 / 400 / 409 / 403）正是这条测试要锁的东西，桩掉就等于没测。
   */
  const personaFiles = new Map([['default', '默认人格']]);
  const personaHooks = createExtPersona({
    personas: {
      list: () => [...personaFiles.keys()].map((id) => ({ id, label: id, name: id, selfName: '', tags: [], chars: 1 })),
      read: (id) => (personaFiles.has(id) ? { id, label: id, name: id, raw: personaFiles.get(id) } : null),
      save: (id, raw) => { personaFiles.set(id, raw); return { id }; },
      remove: (id) => { personaFiles.delete(id); return { id }; },
    },
    cfgOf: () => ({ persona: { current: 'default', byChat: {} }, model: { default: {}, byChat: {} } }),
    loadDiskCfg: () => ({ persona: { current: 'default', byChat: {} }, model: { default: {}, byChat: {} } }),
    saveCfg: (next) => next,
  });
  const configHooks = createExtConfigHooks({
    readConfig: () => ({ config: { memory: { injectCount: 12 } }, revision: 'rev-live' }),
    applyPatch: () => ({ status: 200, body: { ok: true, config: { memory: { injectCount: 8 } }, revision: 'rev-live' } }),
  });
  return { ...personaHooks, ...configHooks };
}

function memoryAndActionHooks() {
  /** 记忆 / 观察 / 动作三组同样用真实现 + 内存桩，理由同上 */
  const memoryEditHooks = createExtMemoryEdit({
    memoryOf: () => ({
      listFull: () => ({ global: [{ id: 'f1', text: '喜欢猫', at: 1, tier: 'long' }], chat: [] }),
      editFact: () => ({ ok: true, id: 'f1', text: '喜欢狗', tier: 'long' }),
    }),
  });
  const observeHooks = createExtObserve({
    journalOf: () => ({ backend: () => 'sqlite', recent: () => [], search: async () => [], digests: () => [] }),
    usageOf: () => ({ summary: () => ({ total: 0 }) }),
    stickersOf: () => ({ snapshot: () => ({ roots: [], items: [], cats: [], missing: [] }) }),
    cfgOf: () => ({ selfExpression: {} }),
  });
  const actHooks = createExtAct({
    ask: async () => ({ ok: true }),
    groupAdminOf: () => ({
      info: async () => ({ ok: true, members: 3 }),
      mute: async () => ({ ok: true }),
      kick: async () => ({ ok: true }),
    }),
    ttsOf: () => ({ synthesize: async () => ({ audio: Buffer.from('x'), contentType: 'audio/mpeg' }) }),
    roostOf: () => ({ rpc: async () => ({ ok: true }) }),
    cfgOf: () => ({ tts: {} }),
  });
  return { ...memoryEditHooks, ...observeHooks, ...actHooks };
}

function probeHooks(dir, controlled) {
  return {
    'turn-request': controlled.hook,
    // 真实宿主里这几个由 agentV1 / extMemory / ext-llm 提供，这里给占位
    agent: async () => ({ status: 200, body: { ok: true, sessions: [] } }),
    'memory.ext.add': async () => ({ status: 200, body: { ok: true } }),
    /** 看图：参数不合法时给 400，重点是「不是 501」 */
    'llm.vision': async () => ({ status: 400, body: { ok: false, message: '没有可用的图片' } }),
    /** 099 D6：纯文本生成同样给 400（缺 prompt），重点是「不是 501」 */
    'llm.text': async () => ({ status: 400, body: { ok: false, message: '缺 prompt' } }),
    ...hostHooks(dir),
    ...personaAndConfigHooks(),
    ...memoryAndActionHooks(),
    /** 订阅中心 S5：探针令牌没绑 extId，会得到 403（不是 501）；这里不需要真 hub */
    ...createSubscriptionApiHooks().hooks,
  };
}

async function startApi(t, { dir, store, hooks }, basePort) {
  const api = createApiV1({ dir, clientStore: store, auditFn: () => {}, hooks });
  const port = basePort + Math.floor(Math.random() * 2000);
  const inst = createInboundServer({
    port, ports: [port, port + 1, port + 2], token: '',
    onInbound: () => {}, onV1: (req, res, url, h) => api.handle(req, res, url, h), log: () => {},
  });
  t.after(() => { try { inst.server.close(); } catch { /* 已关 */ } });
  await new Promise((r) => { if (inst.server.listening) return r(); inst.server.once('listening', r); });
  const origin = `http://127.0.0.1:${inst.actualPort()}`;
  return async (token, method, path, body) => {
    const headers = { authorization: `Bearer ${token}` };
    if (method === 'POST') headers['content-type'] = 'application/json';
    const res = await fetch(origin + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
}

async function probeRoutes(call, token) {
  const rows = [];
  for (const key of Object.keys(V1_ROUTES)) {
    const [method, path] = key.split(' ');
    // GET 端点的参数只能走 query（没有 body），这也是被测行为的一部分
    const qs = method === 'GET' ? '?chatId=g1' : '';
    const input = method === 'POST' ? { chatId: 'g1', target: 'g1', text: '你好', fact: '哦' } : undefined;
    const { status, body } = await call(token, method, path + qs, input);
    rows.push({ key, status, error: body.error ?? '' });
  }
  return rows;
}

async function assertTurnRequest(rows, call, { store, token, controlled }) {
  assert.equal(rows.find(r => r.key === 'POST /v1/turn-request').status, 403, '无绑定扩展不得请求回合');
  assert.equal(controlled.calls.length, 0);
  assert.equal(controlled.sent.length, 0);
  store.add({ ...store.get('probe'), extId: 'fixture' });
  controlled.client = store.get('probe');
  const ask = await call(token, 'POST', '/v1/turn-request', controlled.body);
  assert.equal(ask.status, 200);
  assert.deepEqual(ask.body, { ok: true, state: 'sent' });
  assert.equal(controlled.calls.length, 1);
  assert.equal(controlled.sent.length, 1);
}

function assertRouteStatus(rows) {
  const not501 = rows.filter((r) => r.status !== 501);
  const only501 = rows.filter((r) => r.status === 501);

  // 1) 已实现的端点一条都不许是 501
  for (const key of Object.keys(V1_ROUTES).filter((k) => isRouteImplemented(k))) {
    const hit = rows.find((r) => r.key === key);
    assert.notEqual(hit.status, 501, `${key} 文档说可用，实际 501`);
  }

  // 2) 未实现 / 设计不开放的必须恰好是 501
  const expect501 = Object.keys(V1_ROUTES)
    .filter((k) => !isRouteImplemented(k))
    .sort();
  assert.deepEqual(only501.map((r) => r.key).sort(), expect501, '501 的端点集合与实现状态不一致');

  // 3) 设计不开放的单独确认一次（避免将来被顺手实现又忘了改文档）
  for (const key of Object.keys(V1_ROUTES).filter((k) => isRouteDesignedOff(k))) {
    const hit = rows.find((r) => r.key === key);
    assert.equal(hit.status, 501, `${key} 声明为「设计不开放」，不该有实现`);
  }

  // 4) 只读端点必须真的回 200（不是 4xx 蒙混过关）
  for (const key of ['GET /v1/state', 'GET /v1/mood', 'GET /v1/context', 'GET /v1/memory']) {
    const hit = rows.find((r) => r.key === key);
    assert.equal(hit.status, 200, `${key} 应是 200，实际 ${hit.status} ${hit.error}`);
  }

  /**
   * 不写死数字：端点会一直加，写死「15」的结果就是每加一条端点都要改一次
   * 测试（而且改的人往往只是把数字 +1，并没有真的验过）。
   * 判据改成「非 501 的数量 === 声明已实现的数量」，加端点自动跟上。
   */
  const implemented = Object.keys(V1_ROUTES).filter((k) => isRouteImplemented(k)).length;
  assert.equal(not501.length, implemented, `非 501 的端点数应等于已实现数 ${implemented}，实际 ${not501.length}`);
}

test('全部端点：已实现的不是 501，未实现/不开放的才是 501', async (t) => {
  const dir = tmpHome(t);
  const { store, token } = probeClient(dir);
  const controlled = controlledFixture(dir);
  const call = await startApi(t, { dir, store, hooks: probeHooks(dir, controlled) }, 34000);
  const rows = await probeRoutes(call, token);
  await assertTurnRequest(rows, call, { store, token, controlled });
  assertRouteStatus(rows);
});

/**
 * 数据目录三端点的**全链路**：拿路径 → 写 → 读 → 越界拒 → 缺 scope 拒。
 *
 * 为什么单开一条：上面那条只验「不是 501」，验不了「拿到的路径真能写、
 * 写进去真能读回来、越界真的被拒、缺 scope 真的 403」。而这三条端点的
 * 全部价值就在这几步 —— 单测直调 hook 绕过了 HTTP 层，探不到
 * 请求体上限、鉴权、错误码这些只有真链路才有的东西。
 */
test('ext.data.* 全链路：拿路径 → 写 → 读 → 越界拒 → 缺 scope 拒', async (t) => {
  const dir = tmpHome(t);

  const store = createClientStore({ dir });
  const token = 'ext-data-live-token-1234567890';
  store.add({
    /** 记录形状和 `extSecrets.issue()` 生成的一致：id 带 `ext:` 前缀，extId 是裸 id */
    id: 'ext:kb', extId: 'kb', name: '知识库',
    hash: createHash('sha256').update(token).digest('hex'),
    scopes: ['state:read', 'state:write'], enabled: true,
  });

  const hooks = createExtApiHooks({ dataDirOf: () => dir, log: () => {} });
  const call = await startApi(t, { dir, store, hooks }, 36000);
  await assertDataReadWrite(call, token, dir);
  await assertDataIsolation(call, token, store);
});

async function assertDataReadWrite(call, token, dir) {
  // ① 拿路径
  const p = await call(token, 'GET', '/v1/ext.data.path');
  assert.equal(p.status, 200, `拿路径失败：${p.status} ${p.body?.message ?? ''}`);
  assert.equal(p.body.dir, join(dir, 'extension-data', 'kb'));
  assert.equal(p.body.depsDir, join(dir, 'deps'), 'depsDir 要一起给：原生二进制靠它 loadExtension');

  // ② 写 → 读
  const w = await call(token, 'POST', '/v1/ext.data.write', { path: 'docs/a.md', text: '# 退款流程' });
  assert.equal(w.status, 200, `写失败：${w.status} ${w.body?.message ?? ''}`);
  const r = await call(token, 'POST', '/v1/ext.data.read', { path: 'docs/a.md' });
  assert.equal(r.status, 200);
  assert.equal(r.body.text, '# 退款流程');
}

async function assertDataIsolation(call, token, store) {
  // ③ 越界拒（走真实 HTTP，不是直调 hook）
  for (const bad of ['../../x.json', '\\\\?\\C://Windows//win.ini', '//server/share/x.json']) {
    const rr = await call(token, 'POST', '/v1/ext.data.read', { path: bad });
    assert.equal(rr.status, 400, `${bad} 应被拒，实际 ${rr.status}`);
    assert.equal(rr.body.text, undefined, `${bad} 不能带出内容`);
  }

  // ④ 只声明 state:read 的令牌写不了
  const token2 = 'ext-data-readonly-token-123456';
  store.add({
    id: 'ext:ro', extId: 'ro', name: '只读',
    hash: createHash('sha256').update(token2).digest('hex'),
    scopes: ['state:read'], enabled: true,
  });
  const ro = await call(token2, 'POST', '/v1/ext.data.write', { path: 'x.json', text: '{}' });
  assert.equal(ro.status, 403, `缺 state:write 应 403，实际 ${ro.status}`);

  // ⑤ 跨扩展隔离：只读令牌读别人目录里的东西
  const cross = await call(token2, 'POST', '/v1/ext.data.read', { path: '../kb/docs/a.md' });
  assert.equal(cross.status, 400, '不能读别的扩展那一格');
}
