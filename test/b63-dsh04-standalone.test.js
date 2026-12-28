/**
 * 063 · DSH 0.4 独立会话兼容修复（同时兼容旧版 DSH 0.3.x）。
 *
 * 锁住四件事：
 * 1. 0.4 形态：create 必须带 meta.cwd / agentOptions；旧 _no-cwd 会话 already exists +
 *    resolve not found 时换稳定新 id（<id>-v2）重建，二次调用不重复撞旧 id。
 * 2. 0.3 形态：create 旧字段仍被识别，already exists 能恢复时继续用原 id，不换 id；
 *    旧内核严格校验未知字段时回退纯旧参数重试。
 * 3. restore：旧快照按重建路径恢复，不崩。
 * 4. applyDefaultModel：活 agent 无 model.select 时走 sessionController.selectModel，
 *    再退回 remote.session.selectModel（从编译后的 src/host.js 抽函数真跑）。
 *
 * 跑法：node --test test/b63-dsh04-standalone.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import { createAgentV1, SESSIONS_FILE } from '../src/agent-v1.js';

function tmpHome(t) {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-b63-'));
  t.after(() => {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  });
  return d;
}

function makeCtx() {
  const registered = [];
  const listeners = [];
  return {
    registered, listeners,
    systemPrompt: {
      getSectionOrder: () => 940,
      section(desc) {
        const rec = { desc, disposed: false };
        registered.push(rec);
        return async () => { rec.disposed = true; };
      },
    },
    on(event, fn) {
      const rec = { event, fn };
      listeners.push(rec);
      return async () => { const i = listeners.indexOf(rec); if (i >= 0) listeners.splice(i, 1); };
    },
    effect(cleanupFactory) {
      return async () => { await cleanupFactory()?.(); };
    },
  };
}

function makeHandle(sessionId, { withModelSelect = true } = {}) {
  const selects = [];
  const agent = {
    ctx: makeCtx(),
    session: { id: sessionId },
    async followup() {},
  };
  if (withModelSelect) agent.model = { select: async (v) => selects.push(v) };
  return {
    agent, selects, disposed: false,
    dispose: async function dispose() { this.disposed = true; },
  };
}

function create04(ctx, opts) {
  ctx.created.push(opts);
  if (!opts.meta?.cwd) throw new Error('invalid options: meta.cwd is required');
  if (ctx.existing.has(opts.sessionId)) throw new Error(`session "${opts.sessionId}" already exists`);
  ctx.existing.add(opts.sessionId);
  const handle = makeHandle(opts.sessionId);
  ctx.live.set(opts.sessionId, handle.agent);
  return handle;
}

async function resolve04(ctx, id) {
  ctx.resolvedCalls.push(id);
  if (ctx.resolvable.includes(id) && ctx.live.has(id)) return ctx.live.get(id);
  throw new Error(`session "${id}" not found`);
}

/** 0.4 夹具：create 只认 meta.cwd / agentOptions，旧 id 已在磁盘但无 cwd（resolve 报 not found） */
function fake04({ oldIds = ['purpose'], resolvable = [] } = {}) {
  const ctx = {
    created: [], existing: new Set(oldIds), live: new Map(), resolvedCalls: [], resolvable,
  };
  for (const id of resolvable) ctx.live.set(id, makeHandle(id).agent);
  const svc = {
    create: async (opts) => create04(ctx, opts),
    resume: async () => { throw new Error('resume expects an options object'); },
    get: (id) => ctx.live.get(id) || null,
  };
  return { ...ctx, svc, resolveAgentOf: async (id) => resolve04(ctx, id) };
}

function check03Unknown(opts) {
  if (opts.meta !== undefined || opts.agentOptions !== undefined) {
    throw new Error('unknown option "meta"/"agentOptions"');
  }
}

/** 0.3 夹具：只认旧字段；meta/agentOptions 被忽略；可配置是否严格拒绝未知字段 */
function fake03({ strictUnknown = false, existingIds = [] } = {}) {
  const created = [];
  const existing = new Set(existingIds);
  const live = new Map();
  const svc = {
    async create(opts) {
      created.push(opts);
      if (strictUnknown) check03Unknown(opts);
      if (existing.has(opts.sessionId)) throw new Error(`session "${opts.sessionId}" already exists`);
      existing.add(opts.sessionId);
      const handle = makeHandle(opts.sessionId);
      live.set(opts.sessionId, handle.agent);
      return handle;
    },
    get(id) { return live.get(id) || null; },
  };
  return { svc, created, existing, live };
}

test('0.4：create 带 meta.cwd/agentOptions；旧无 cwd 会话重建为 purpose-v2，二次调用不重复撞旧 id', async (t) => {
  const dir = tmpHome(t);
  const f = fake04();
  const promptCalls = [];
  const warns = [];
  const a = createAgentV1({
    dir,
    agents: f.svc,
    cwdOf: () => join(dir, 'workspace'),
    modelOf: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    resolveAgentOf: f.resolveAgentOf,
    log: { warn: (m) => warns.push(String(m)) },
    promptFn: async (handle, text, onChunk, meta) => {
      promptCalls.push({ handle, text, meta });
      onChunk('ok');
      return 'ok';
    },
  });

  const out = await a.createOne({
    sessionId: 'purpose', clientId: 'autotelic', persist: true,
    sections: [{ name: 'rules', text: '规则正文' }],
  });
  assert.equal(out.ok, true);
  assert.equal(out.sessionId, 'purpose-v2', 'createOne 必须返回实际可用的新 id');
  assert.equal(out.requestedSessionId, 'purpose');
  assert.equal(f.created.length, 2, '先撞旧 id，再用新 id 重建');
  const [first, second] = f.created;
  assert.equal(first.sessionId, 'purpose');
  assert.equal(first.meta?.cwd, join(dir, 'workspace'), '0.4 必须收到 meta.cwd');
  assert.deepEqual(first.agentOptions, { provider: 'deepseek', model: 'deepseek-chat' });
  assert.equal(first.persist, true, '旧版字段同时保留');
  assert.equal(first.provider, 'deepseek');
  assert.equal(second.sessionId, 'purpose-v2');
  assert.equal(second.meta?.cwd, join(dir, 'workspace'));
  assert.deepEqual(second.agentOptions, { provider: 'deepseek', model: 'deepseek-chat' });
  assert.equal(second.persist, true);
  assert.ok(fs.existsSync(join(dir, 'workspace')), 'cwdOf 目录要自动建好');

  assert.equal(a.resolveSessionId('purpose'), 'purpose-v2');
  assert.equal(a.resolveSessionId('purpose-v2'), 'purpose-v2');
  const listed = a.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionId, 'purpose-v2');
  assert.equal(listed[0].requestedSessionId, 'purpose');

  const snap = JSON.parse(fs.readFileSync(join(dir, SESSIONS_FILE), 'utf8'));
  assert.equal(snap.sessions[0].sessionId, 'purpose', '快照保留原请求 id');
  assert.equal(snap.sessions[0].actualSessionId, 'purpose-v2', '实际新 id 落盘');

  const again = await a.createOne({ sessionId: 'purpose', clientId: 'autotelic', persist: true });
  assert.equal(again.ok, true);
  assert.equal(again.reused, true);
  assert.equal(again.sessionId, 'purpose-v2');
  assert.equal(f.created.length, 2, '第二次 ensure 直接复用，不再撞旧 id');

  const text = await a.prompt('purpose', '你好');
  assert.equal(text, 'ok');
  assert.equal(promptCalls[0].meta.sessionId, 'purpose-v2', 'prompt 必须用重建后的实际 id');
  assert.equal(promptCalls[0].handle.agent.session.id, 'purpose-v2');

  const hookPrompt = await a.handleHook({
    key: 'POST /v1/agent.prompt',
    body: { sessionId: 'purpose', text: '再来' },
    req: { url: '/v1/agent.prompt?wait=1' },
  });
  assert.equal(hookPrompt.status, 200, JSON.stringify(hookPrompt.body));
  assert.equal(hookPrompt.body.text, 'ok');
  assert.equal(promptCalls[1].meta.sessionId, 'purpose-v2');

  const closed = await a.closeOne('purpose-v2');
  assert.equal(closed.ok, true);
  assert.equal(closed.sessionId, 'purpose-v2');
  assert.equal(a.list().length, 0);
  assert.ok(warns.some((m) => /purpose-v2/.test(m)), '重建要记录 warn');
});

test('0.4：restore 旧快照（无 actualSessionId）走重建路径，不崩；带 actualSessionId 时直接恢复', async (t) => {
  const dir = tmpHome(t);
  const file = join(dir, SESSIONS_FILE);
  fs.writeFileSync(file, JSON.stringify({
    sessions: [{
      sessionId: 'purpose', clientId: 'autotelic',
      sections: [{ name: 'rules', order: 900, text: '规则正文' }], createdAt: 1,
    }],
  }), 'utf8');
  const f = fake04();
  const a = createAgentV1({
    dir, agents: f.svc,
    cwdOf: () => join(dir, 'workspace'),
    modelOf: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    resolveAgentOf: f.resolveAgentOf,
  });
  const r = await a.restore();
  assert.equal(r.restored, 1);
  assert.equal(a.list().length, 1);
  assert.equal(a.list()[0].sessionId, 'purpose-v2');
  const registered = f.live.get('purpose-v2').ctx.registered;
  assert.ok(registered.some((x) => x.desc.name === 'rules'), '重建后 section 照常注册');
  assert.equal(registered.find((x) => x.desc.name === 'rules').desc.text(), '规则正文');
  const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(snap.sessions[0].actualSessionId, 'purpose-v2');

  /** 第二个实例按落盘的实际 id 恢复：purpose-v2 已在 DSH 里且可恢复，直接复用不再换 id */
  const f2 = fake04({ oldIds: ['purpose', 'purpose-v2'], resolvable: ['purpose-v2'] });
  const b = createAgentV1({
    dir, agents: f2.svc,
    cwdOf: () => join(dir, 'workspace'),
    modelOf: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    resolveAgentOf: f2.resolveAgentOf,
  });
  const r2 = await b.restore();
  assert.equal(r2.restored, 1);
  assert.equal(b.list()[0].sessionId, 'purpose-v2');
  assert.deepEqual(f2.created.map((x) => x.sessionId), ['purpose-v2'], '直接按落盘实际 id 恢复，不再撞旧 id 或继续换名');
  await a.dispose();
  await b.dispose();
});

test('0.3：create 收到旧字段、正常建会话不换 id；already exists 能恢复时继续用原 id', async (t) => {
  const dir = tmpHome(t);
  const f = fake03();
  const a = createAgentV1({
    dir, agents: f.svc,
    cwdOf: () => join(dir, 'workspace'),
    modelOf: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
  });
  const out = await a.createOne({ sessionId: 'bili-duty', clientId: 'bili', preset: 'chat' });
  assert.equal(out.ok, true);
  assert.equal(out.sessionId, 'bili-duty', '0.3 正常路径不换 id');
  assert.equal(out.requestedSessionId, undefined);
  assert.equal(f.created.length, 1);
  assert.equal(f.created[0].sessionId, 'bili-duty');
  assert.equal(f.created[0].persist, false);
  assert.equal(f.created[0].preset, 'chat');
  assert.equal(f.created[0].provider, 'deepseek');
  assert.equal(f.created[0].model, 'deepseek-chat');
  assert.equal(a.resolveSessionId('bili-duty'), 'bili-duty');

  /** 0.3 残留会话：create 报 already exists，但 resolveAgentOf 能恢复活 agent → 原 id 复用 */
  const liveAgent = makeHandle('purpose').agent;
  let resolved = '';
  const svc = {
    async create() { throw new Error('session "purpose" already exists'); },
    async get() { return null; },
  };
  const b = createAgentV1({
    dir: tmpHome(t), agents: svc,
    resolveAgentOf: async (sid) => { resolved = sid; return liveAgent; },
  });
  const reused = await b.createOne({ sessionId: 'purpose', sections: [{ name: 'r', text: 'x' }] });
  assert.equal(reused.ok, true);
  assert.equal(reused.sessionId, 'purpose', '旧版可恢复会话必须保留原 id');
  assert.equal(resolved, 'purpose');
  assert.equal(reused.registeredSections.length, 1);
});

test('0.3：内核严格校验未知字段时回退纯旧参数重试一次并成功', async (t) => {
  const dir = tmpHome(t);
  const f = fake03({ strictUnknown: true });
  const warns = [];
  const a = createAgentV1({
    dir, agents: f.svc,
    cwdOf: () => join(dir, 'workspace'),
    modelOf: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    log: { warn: (m) => warns.push(String(m)) },
  });
  const out = await a.createOne({ sessionId: 'bili-duty', clientId: 'bili' });
  assert.equal(out.ok, true);
  assert.equal(out.sessionId, 'bili-duty');
  assert.equal(f.created.length, 2, '先合并参数报错，再回退旧参数重试一次');
  assert.equal(f.created[0].meta?.cwd, join(dir, 'workspace'));
  assert.equal(f.created[1].meta, undefined, '回退后不带新字段');
  assert.equal(f.created[1].agentOptions, undefined);
  assert.equal(f.created[1].provider, 'deepseek');
  assert.equal(f.created[1].model, 'deepseek-chat');
  assert.ok(warns.some((m) => /回退/.test(m)));
});

test('0.3：恢复失败是 IPC/权限等非 not-found 错误时保留原 id，不无脑换 -v2', async (t) => {
  const dir = tmpHome(t);
  const ids = [];
  const warns = [];
  const svc = {
    async create(opts) { ids.push(opts.sessionId); throw new Error(`session "${opts.sessionId}" already exists`); },
    async get() { return null; },
  };
  const a = createAgentV1({
    dir, agents: svc,
    resolveAgentOf: async () => { throw new Error('IPC timeout: cannot reach DSH session store'); },
    log: { warn: (m) => warns.push(String(m)) },
  });
  const out = await a.createOne({ sessionId: 'purpose' });
  assert.equal(out.ok, true);
  assert.equal(out.sessionId, 'purpose', '非 not-found 失败不得改名重建');
  assert.equal(out.reused, true);
  assert.deepEqual(ids, ['purpose'], '只尝试原 id 一次，不创建 -v2');
  assert.ok(warns.some((m) => /IPC timeout/.test(m)));
  assert.equal(a.resolveSessionId('purpose'), 'purpose');
});

test('0.4：get(id) 抛错时仍尝试 session- 前缀恢复（不跳过旧路径）', async (t) => {
  const dir = tmpHome(t);
  const live = makeHandle('x').agent;
  const getCalls = [];
  let creates = 0;
  const svc = {
    async create() { creates++; throw new Error('session "x" already exists'); },
    async get(id) {
      getCalls.push(id);
      if (id === 'x') throw new Error('session "x" not found');
      if (id === 'session-x') return live;
      return null;
    },
  };
  const a = createAgentV1({ dir, agents: svc });
  const out = await a.createOne({ sessionId: 'x' });
  assert.equal(out.sessionId, 'x', '前缀命中应复用原 id');
  assert.equal(creates, 1);
  assert.deepEqual(getCalls, ['x', 'session-x']);
});

test('0.4：报错点名旧字段并列出合法新字段时只回退 modern 一次', async (t) => {
  const dir = tmpHome(t);
  const created = [];
  const svc = {
    async create(opts) {
      created.push(opts);
      if (opts.persist !== undefined) {
        throw new Error('unknown option "persist" (valid options: sessionId, meta, agentOptions)');
      }
      return makeHandle(opts.sessionId);
    },
  };
  const a = createAgentV1({
    dir, agents: svc,
    cwdOf: () => join(dir, 'workspace'),
    modelOf: () => ({ provider: 'p', model: 'm' }),
  });
  const out = await a.createOne({ sessionId: 'purpose' });
  assert.equal(out.ok, true);
  assert.equal(out.sessionId, 'purpose');
  assert.equal(created.length, 2, 'dual 失败后直接 modern，不再多试 legacy');
  assert.equal(created[1].persist, undefined);
  assert.equal(created[1].meta?.cwd, join(dir, 'workspace'));
});

test('0.4：非典型拒绝措辞（字段在前 / 冒号分隔）也只回退一次', async (t) => {
  for (const message of ['option "persist" is not allowed', 'unsupported field: persist']) {
    const dir = tmpHome(t);
    const created = [];
    const svc = {
      async create(opts) {
        created.push(opts);
        if (opts.persist !== undefined) throw new Error(message);
        return makeHandle(opts.sessionId);
      },
    };
    const a = createAgentV1({
      dir, agents: svc,
      cwdOf: () => join(dir, 'workspace'),
      modelOf: () => ({ provider: 'p', model: 'm' }),
    });
    const out = await a.createOne({ sessionId: 'purpose' });
    assert.equal(out.ok, true);
    assert.equal(created.length, 2, `${message} 应只回退 modern 一次`);
    assert.equal(created[1].persist, undefined);
  }
});

test('0.4：invalid options（meta.cwd 缺失）不当作形状错误反复重试', async (t) => {
  const dir = tmpHome(t);
  let calls = 0;
  const svc = {
    async create() { calls++; throw new Error('invalid options: meta.cwd is required'); },
  };
  const a = createAgentV1({ dir, agents: svc });
  await assert.rejects(() => a.createOne({ sessionId: 'purpose' }), /meta\.cwd is required/);
  assert.equal(calls, 1, '参数缺失直接抛，不换形状重试');
});

test('0.4：-v2 已存在但可恢复时复用并返回 reused 标记', async (t) => {
  const dir = tmpHome(t);
  const f = fake04({ oldIds: ['purpose', 'purpose-v2'], resolvable: ['purpose-v2'] });
  const a = createAgentV1({
    dir, agents: f.svc,
    cwdOf: () => join(dir, 'workspace'),
    modelOf: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    resolveAgentOf: f.resolveAgentOf,
  });
  const out = await a.createOne({ sessionId: 'purpose' });
  assert.equal(out.ok, true);
  assert.equal(out.sessionId, 'purpose-v2');
  assert.equal(out.reused, true, '复用已有 -v2 要标记 reused');
  assert.deepEqual(f.created.map((x) => x.sessionId), ['purpose', 'purpose-v2'], '不继续建 v3');
});

/* ---------------- applyDefaultModel（从编译后的 src/host.js 抽函数真跑） ---------------- */

function loadApplyDefaultModel() {
  const src = fs.readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');
  const start = src.indexOf('async function applyDefaultModel(');
  const end = src.indexOf('async function agentFor(', start);
  assert.ok(start > 0 && end > start, 'src/host.js 里要能定位 applyDefaultModel');
  const block = src.slice(start, end);
  return new Function(
    'ctx', 'cfg', 'modelApplied', 'modelFailed', 'warnOnce',
    'pickModelFor', 'pickEffortFor', 'pickReasoningEffort',
    'modelAvailability', 'ModelUnavailable', 'controller', 'log',
    `${block}\nreturn applyDefaultModel;`,
  );
}

function harnessApply({ agent = null, ctl = null, effort = '' } = {}) {
  const selectCalls = [];
  const warns = [];
  const modelApplied = new Set();
  const modelFailed = new Set();
  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) };
      if (name === 'llm') return { resolveModelInfo: async () => ({}) };
      return null;
    },
    agents: { get: (id) => (id === 'purpose-v2' || id === 'purpose' ? agent : undefined) },
  };
  const cfg = { model: { byChat: {}, byKind: {}, default: {}, effort: '' } };
  const factory = loadApplyDefaultModel();
  const applyDefaultModel = factory(
    ctx, cfg, modelApplied, modelFailed,
    (key, msg) => warns.push({ key, msg }),
    () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    () => '',
    async () => effort,
    { modelFailure: (_p, e) => e, reset: () => {} },
    class ModelUnavailable extends Error {},
    () => ctl,
    { warn: (m) => warns.push({ key: 'log', msg: m }) },
  );
  return { applyDefaultModel, selectCalls, warns, modelApplied, modelFailed };
}

test('applyDefaultModel 0.4：活 agent 无 model.select 时调用 sessionController.selectModel 一次', async () => {
  const selectCalls = [];
  const ctl = {
    selectModel: async (req) => { selectCalls.push(req); },
    remote: { session: { selectModel: async () => { throw new Error('不该走 remote'); } } },
  };
  const h = harnessApply({ agent: { session: { id: 'purpose-v2' } }, ctl });
  await h.applyDefaultModel('purpose-v2', '', 'agent');
  assert.equal(selectCalls.length, 1);
  assert.deepEqual(selectCalls[0], { sessionId: 'purpose-v2', provider: 'deepseek', model: 'deepseek-chat' });
  assert.equal(h.warns.some((w) => w.key === 'no-select'), false, '不再报「宿主没有暴露」');
  assert.ok(h.modelApplied.has('purpose-v2'));
});

test('applyDefaultModel：agent.model.select 优先；旧版 remote.session.selectModel 仍可用且透传 reasoningEffort', async () => {
  const direct = [];
  const ctl = { selectModel: async () => { throw new Error('不该走 controller'); } };
  const h1 = harnessApply({ agent: { session: { id: 'purpose' }, model: { select: async (v) => direct.push(v) } }, ctl });
  await h1.applyDefaultModel('purpose', '', 'agent');
  assert.equal(direct.length, 1);
  assert.deepEqual(direct[0], { provider: 'deepseek', model: 'deepseek-chat' });

  const remoteCalls = [];
  const ctl03 = { remote: { session: { selectModel: async (req) => remoteCalls.push(req) } } };
  const h2 = harnessApply({ agent: null, ctl: ctl03, effort: 'low' });
  await h2.applyDefaultModel('purpose', '', 'agent');
  assert.equal(remoteCalls.length, 1);
  assert.deepEqual(remoteCalls[0], { sessionId: 'purpose', provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' });
});

test('host 接线静态守门：cwdOf 注入、promptFn 明确报错、autotelicRun 用实际 id、selectModel 回退顺序', () => {
  const src = fs.readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.match(src, /createAgentV1\(\{[\s\S]{0,4000}?cwdOf: \(\) => join\(dataDir\(\), 'workspace'\)/,
    'createAgentV1 必须注入独立会话 cwd');
  assert.match(src, /没有可用 agent（旧会话不可恢复或创建失败）/,
    'promptFn 拿不到可用 agent 时要抛明确错误');
  assert.match(src, /agentV1\.resolveSessionId\(sid\)/,
    'autotelicRun 要通过映射解析重建后的实际 id');
  assert.match(src, /created\.sessionId/,
    'autotelicRun 要用 createOne 返回的实际 id');
  assert.match(src, /agentPromptExt\.get\(sid\) \|\| agentPromptExt\.get\(String\(rec\?\.requestedSessionId/,
    '重建会话的 promptFn 要按实际 id 取 extId，并回退 requestedSessionId');
  const at = src.indexOf('async function applyDefaultModel');
  const block = src.slice(at, src.indexOf('async function agentFor', at));
  const iAgent = block.indexOf('agent?.model?.select');
  const iCtl = block.indexOf('ctl?.selectModel');
  const iRemote = block.indexOf('remote?.selectModel');
  assert.ok(iAgent > 0 && iCtl > iAgent && iRemote > iCtl, '顺序必须是 agent.model.select → controller.selectModel → remote.session.selectModel');
});
