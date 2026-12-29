/**
 * 065 · 独立会话重建归属、恢复误判、模型与预设挂载。
 *
 * 锁住六件事：
 * 1. 重建候选 id 已被其他逻辑会话/快照占用时跳过，不共享 agent、不串话；
 *    closeOne 新会话不影响原会话 section/过滤。
 * 2. findRec/createOne 不再因 requestedId 撞别 rec.sessionId 而误复用。
 * 3. 非会话类 not found（provider/model/preset/no such file）不触发重建。
 * 4. 模型选择走注入的会话级 selectModelOf（sessionId+choice 透传），不直接调
 *    agent.model.select；host 的 selectSessionModel 只写目标会话、不碰 controller。
 * 5. cwd 为空仍带 meta.agentPreset；复用/重建 preset 不一致被识别（不谎报）。
 * 6. restore 遇已占 actualSessionId 跳过并记日志。
 *
 * 跑法：node --test test/b65-agent-rebuild-ownership.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import { createAgentV1, SESSIONS_FILE } from '../src/agent-v1.js';

function tmpHome(t) {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-b65-'));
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

function makeHandle(sessionId, { preset = null } = {}) {
  const selects = [];
  const appends = [];
  const agent = {
    ctx: makeCtx(),
    session: { id: sessionId, append: (k, v) => appends.push([k, v]) },
    model: { select: async (v) => selects.push(v) },
    async followup() {},
  };
  if (preset) agent.preset = preset;
  return {
    agent, selects, appends, disposed: false,
    dispose: async function dispose() { this.disposed = true; },
  };
}

/**
 * 0.4 风格夹具：
 * - `oldIds`：DSH 里已存在但不可恢复（resolve 报 session not found）的旧会话；
 * - `liveIds`：DSH 里已存在且可恢复（resolve 返回活 agent）的会话；
 * - create 对已存在 id 报 already exists，其余新建成功。
 */
function fakeSvc({ oldIds = [], liveIds = [], createFails = false } = {}) {
  const live = new Map();
  const created = [];
  const resolvedCalls = [];
  for (const id of liveIds) live.set(id, makeHandle(id).agent);
  const exists = new Set([...oldIds, ...liveIds]);
  const svc = {
    async create(opts) {
      created.push(opts);
      if (createFails || exists.has(opts.sessionId)) {
        throw new Error(`session "${opts.sessionId}" already exists`);
      }
      exists.add(opts.sessionId);
      const h = makeHandle(opts.sessionId);
      live.set(opts.sessionId, h.agent);
      return h;
    },
    get(id) { return live.get(id) || null; },
  };
  const resolveAgentOf = async (id) => {
    resolvedCalls.push(id);
    if (live.has(id)) return live.get(id);
    throw new Error(`session "${id}" not found`);
  };
  return { svc, created, live, resolvedCalls, resolveAgentOf, exists };
}

function baseOpts(dir, svc, extra = {}) {
  return {
    dir, agents: svc,
    cwdOf: () => join(dir, 'workspace'),
    modelOf: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    ...extra,
  };
}

test('b65-1 重建候选被其他逻辑会话占用时跳过，不共享 agent；close 新会话不影响原会话', async (t) => {
  const dir = tmpHome(t);
  const f = fakeSvc({ oldIds: ['purpose'] });
  const warns = [];
  const a = createAgentV1(baseOpts(dir, f.svc, {
    resolveAgentOf: f.resolveAgentOf,
    log: { warn: (m) => warns.push(String(m)) },
  }));
  // 先占住 purpose-v2（另一逻辑会话）
  const other = await a.createOne({ sessionId: 'purpose-v2', clientId: 'other', sections: [{ name: 'other-rules', text: '原会话规则' }] });
  assert.equal(other.sessionId, 'purpose-v2');
  const otherRec = f.live.get('purpose-v2');
  const otherCtx = otherRec.ctx;
  assert.equal(otherCtx.registered.length, 1, '原会话 section 已注册');
  assert.equal(otherCtx.listeners.length, 1, '原会话指令过滤 listener 已挂');

  // 再建 purpose：旧 purpose 不可恢复，候选 purpose-v2 已占 → 必须跳过用 purpose-v3
  const out = await a.createOne({ sessionId: 'purpose', clientId: 'new', sections: [{ name: 'new-rules', text: '新规则' }] });
  assert.equal(out.ok, true);
  assert.equal(out.sessionId, 'purpose-v3', '被占用的 purpose-v2 必须跳过');
  assert.equal(out.requestedSessionId, 'purpose');
  assert.deepEqual(f.created.map((x) => x.sessionId), ['purpose-v2', 'purpose', 'purpose-v3']);
  assert.notEqual(f.live.get('purpose-v3'), f.live.get('purpose-v2'), '不能共享同一 agent');
  assert.equal(a.list().length, 2);

  // 关掉新会话，原会话的 section / listener 一个都不能被摘
  const closed = await a.closeOne('purpose');
  assert.equal(closed.ok, true);
  assert.equal(closed.sessionId, 'purpose-v3');
  assert.ok(otherCtx.registered.every((r) => !r.disposed), '原会话 section 不得被撤销');
  assert.ok(otherCtx.listeners.some((l) => l.event === 'system-prompt/assemble'), '原会话过滤 listener 仍在');
  assert.equal(a.resolveSessionId('purpose-v2'), 'purpose-v2');
  assert.ok(warns.some((m) => /purpose-v2/.test(m) && /跳过/.test(m)), '跳过被占候选要记 warn');
});

test('b65-1b 持久化快照里已占的 id 也被跳过', async (t) => {
  const dir = tmpHome(t);
  fs.writeFileSync(join(dir, SESSIONS_FILE), JSON.stringify({
    sessions: [{ sessionId: 'other', actualSessionId: 'purpose-v2', clientId: 'x', sections: [], createdAt: 1 }],
  }), 'utf8');
  const f = fakeSvc({ oldIds: ['purpose'] });
  const a = createAgentV1(baseOpts(dir, f.svc, { resolveAgentOf: f.resolveAgentOf }));
  const out = await a.createOne({ sessionId: 'purpose' });
  assert.equal(out.sessionId, 'purpose-v3', '快照里已占的 purpose-v2 不能当重建候选');
  assert.deepEqual(f.created.map((x) => x.sessionId), ['purpose', 'purpose-v3']);
});

test('b65-1c 候选 already exists 但无法证明归属时不 adopt；全部失败回退不崩', async (t) => {
  const dir = tmpHome(t);
  // DSH 里有 purpose-v2（别的会话留下、可恢复），但没有任何映射证明属于本逻辑会话
  const f = fakeSvc({ oldIds: ['purpose'], liveIds: ['purpose-v2'] });
  const warns = [];
  const a = createAgentV1(baseOpts(dir, f.svc, {
    resolveAgentOf: f.resolveAgentOf,
    log: { warn: (m) => warns.push(String(m)) },
  }));
  const out = await a.createOne({ sessionId: 'purpose' });
  assert.equal(out.sessionId, 'purpose-v3', '未证明归属的 purpose-v2 必须跳过');
  assert.notEqual(f.live.get('purpose-v3'), f.live.get('purpose-v2'));
  assert.ok(warns.some((m) => /无法证明/.test(m)));

  // 全部候选都失败（create 恒 already exists 且都不可证明归属）：不崩、不 adopt
  const dir2 = tmpHome(t);
  const g = fakeSvc({ oldIds: ['purpose'], liveIds: ['purpose-v2', 'purpose-v3'], createFails: true });
  const a2 = createAgentV1(baseOpts(dir2, g.svc, { resolveAgentOf: g.resolveAgentOf }));
  const out2 = await a2.createOne({ sessionId: 'purpose' });
  assert.equal(out2.ok, true, '全部候选失败也不能抛错');
  assert.equal(out2.sessionId, 'purpose', '保留原 id 交由 promptFn 处理');
  assert.equal(out2.reused, true);
  assert.equal(a2.list().length, 1);
});

test('b65-2 requestedId 撞别 rec.sessionId 时不误复用（createOne 拒绝共享）', async (t) => {
  const dir = tmpHome(t);
  const f = fakeSvc({ oldIds: ['purpose'] });
  const promptCalls = [];
  const a = createAgentV1(baseOpts(dir, f.svc, {
    resolveAgentOf: f.resolveAgentOf,
    promptFn: async (handle, text, onChunk, meta) => {
      promptCalls.push({ handle, meta, text });
      onChunk('ok');
      return 'ok';
    },
  }));
  const first = await a.createOne({ sessionId: 'purpose', clientId: 'a' });
  assert.equal(first.sessionId, 'purpose-v2');
  // 按实际 id 的 prompt / resolveSessionId 仍能找到原会话（单独走 sessionId 查找）
  assert.equal(a.resolveSessionId('purpose-v2'), 'purpose-v2');
  assert.equal(await a.prompt('purpose-v2', 'hi'), 'ok');
  assert.equal(promptCalls[0].meta.sessionId, 'purpose-v2');

  // 新请求拿 purpose-v2 当 requestedId：不能反向命中 purpose 的 rec 误复用
  await assert.rejects(
    () => a.createOne({ sessionId: 'purpose-v2', clientId: 'b' }),
    /占用|拒绝共享/,
  );
  assert.equal(a.list().length, 1, '不得偷偷复用或新增共享 rec');
  const viaHook = await a.handleHook({
    key: 'POST /v1/agent.new',
    body: { sessionId: 'purpose-v2', clientId: 'b' },
    req: { url: '/' },
  });
  assert.equal(viaHook.status, 400);
  assert.match(viaHook.body.message, /占用|拒绝共享/);
});

test('b65-3 非会话类 not found 不触发重建；会话级 not found / no-cwd 才重建', async (t) => {
  for (const message of [
    'provider "deepseek" not found',
    'model "deepseek-chat" not found',
    'preset "coder" not found',
    'ENOENT: no such file or directory, open /tmp/x',
    '会话不存在',
  ]) {
    const dir = tmpHome(t);
    const created = [];
    const svc = {
      async create(opts) {
        created.push(opts.sessionId);
        throw new Error(`session "${opts.sessionId}" already exists`);
      },
      async get() { return null; },
    };
    const warns = [];
    const a = createAgentV1({
      dir, agents: svc,
      log: { warn: (m) => warns.push(String(m)) },
      resolveAgentOf: async () => { throw new Error(message); },
    });
    const out = await a.createOne({ sessionId: 'purpose' });
    assert.equal(out.ok, true, message);
    assert.equal(out.sessionId, 'purpose', `${message} 不该改名重建`);
    assert.equal(out.reused, true);
    assert.deepEqual(created, ['purpose'], `${message} 只应尝试原 id 一次`);
    assert.ok(warns.some((m) => m.includes(message)), '要记录原始错误');
  }

  // 会话级 not found 触发重建
  for (const message of ['session "purpose" not found', 'session not found', 'old session has no cwd', 'code _no-cwd']) {
    const dir = tmpHome(t);
    const f = fakeSvc({ oldIds: ['purpose'] });
    const a = createAgentV1({
      dir, agents: f.svc,
      resolveAgentOf: async (id) => { throw new Error(message.replace('purpose', id)); },
    });
    const out = await a.createOne({ sessionId: 'purpose' });
    assert.equal(out.sessionId, 'purpose-v2', `${message} 应触发重建`);
  }
});

test('b65-4 模型选择走 selectModelOf（sessionId+choice 透传），不直接调 agent.model.select', async (t) => {
  const dir = tmpHome(t);
  let modelSelectCalled = 0;
  let appendCalled = 0;
  const createdHandles = [];
  const svc = {
    async create(opts) {
      const h = makeHandle(opts.sessionId);
      h.agent.model = { select: async () => { modelSelectCalled++; throw new Error('不应直接调 agent.model.select'); } };
      h.agent.session = { id: opts.sessionId, append: () => { appendCalled++; } };
      createdHandles.push(h);
      return h;
    },
  };
  const selectCalls = [];
  const a = createAgentV1({
    dir, agents: svc,
    modelOf: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    selectModelOf: async (sessionId, choice) => { selectCalls.push([sessionId, choice]); return true; },
  });
  const out = await a.createOne({ sessionId: 's1', preset: 'chat' });
  assert.equal(out.ok, true);
  assert.deepEqual(selectCalls, [['s1', { provider: 'deepseek', model: 'deepseek-chat' }]]);
  assert.equal(modelSelectCalled, 0, '注入了会话级 selectModelOf 就不该再走 agent.model.select');
  assert.equal(appendCalled, 0);

  // 未注入 selectModelOf 时保留原会话级路径 agent.model.select
  const dir2 = tmpHome(t);
  const selects = [];
  const svc2 = {
    async create(opts) {
      const h = makeHandle(opts.sessionId);
      h.agent.model = { select: async (v) => selects.push([opts.sessionId, v]) };
      return h;
    },
  };
  const b = createAgentV1({ dir: dir2, agents: svc2, modelOf: () => ({ provider: 'p', model: 'm' }) });
  await b.createOne({ sessionId: 's2' });
  assert.deepEqual(selects, [['s2', { provider: 'p', model: 'm' }]]);

  // 注入的 selectModelOf 返回 false 时退回 agent.model.select
  const selects2 = [];
  const svc3 = {
    async create(opts) {
      const h = makeHandle(opts.sessionId);
      h.agent.model = { select: async (v) => selects2.push([opts.sessionId, v]) };
      return h;
    },
  };
  const c = createAgentV1({
    dir: tmpHome(t), agents: svc3,
    modelOf: () => ({ provider: 'p', model: 'm' }),
    selectModelOf: async () => false,
  });
  await c.createOne({ sessionId: 's3' });
  assert.deepEqual(selects2, [['s3', { provider: 'p', model: 'm' }]]);
});

test('b65-4b host 注入 selectModelOf，且 selectSessionModel 只写目标会话不碰 controller', async (t) => {
  const src = fs.readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.match(src, /selectModelOf: \(sid, choice\) => selectSessionModel\(sid, choice\)/,
    'host 必须给 createAgentV1 注入会话级 selectModelOf');
  const js = fs.readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');
  const start = js.indexOf('function sessionModelEntryOf(');
  const end = js.indexOf('async function agentFor(', start);
  assert.ok(start > 0 && end > start, 'src/host.js 里要能定位 sessionModelEntryOf/selectSessionModel');
  const block = js.slice(start, end);
  assert.equal(block.includes('selectModelFallback'), false, '独立会话不得退回会 saveSelection 的 controller.selectModel');
  assert.equal(block.includes('controller('), false, '独立会话不得直接调 controller');
  assert.equal(block.includes('selectModel('), false, '不得调 sessionController.selectModel');

  const selects = [];
  const agent = { session: { id: 'sid-1' }, model: { select: async (v) => selects.push(v) } };
  const factory = new Function('ctx', 'resolveAgent', `${block}\nreturn selectSessionModel;`);
  const selectSessionModel = factory(
    { agents: { get: (id) => (id === 'sid-1' ? agent : undefined) } },
    async () => { throw new Error('不该走 resolveAgent'); },
  );
  assert.equal(await selectSessionModel('sid-1', { provider: 'p', model: 'm' }), true);
  assert.deepEqual(selects, [{ provider: 'p', model: 'm' }]);
  assert.equal(await selectSessionModel('missing', { provider: 'p', model: 'm' }), false);
});

test('b65-5 cwd 为空仍带 agentPreset；复用/重建 preset 不一致被识别且不谎报', async (t) => {
  // cwd 为空 + preset：meta 仍带 agentPreset
  const created = [];
  const svc = {
    async create(opts) { created.push(opts); return makeHandle(opts.sessionId); },
  };
  const a = createAgentV1({ dir: tmpHome(t), agents: svc, cwdOf: () => '' });
  await a.createOne({ sessionId: 'p1', preset: 'chat' });
  assert.deepEqual(created[0].meta, { agentPreset: 'chat' }, 'cwd 为空时 preset 不能跟着丢');
  assert.equal(created[0].meta.cwd, undefined);

  const dir2 = tmpHome(t);
  const created2 = [];
  const svc2 = { async create(opts) { created2.push(opts); return makeHandle(opts.sessionId); } };
  const b = createAgentV1({ dir: dir2, agents: svc2, cwdOf: () => join(dir2, 'ws') });
  await b.createOne({ sessionId: 'p2', preset: 'chat' });
  assert.deepEqual(created2[0].meta, { cwd: join(dir2, 'ws'), agentPreset: 'chat' });

  // 内存 rec 复用：请求 preset 变了 → presetMismatch + 返回实际 preset（不谎报请求值）
  const warns = [];
  const dir3 = tmpHome(t);
  const svc3 = { async create(opts) { return makeHandle(opts.sessionId); } };
  const c = createAgentV1({
    dir: dir3, agents: svc3, cwdOf: () => join(dir3, 'ws'),
    log: { warn: (m) => warns.push(String(m)) },
  });
  const first = await c.createOne({ sessionId: 'same', preset: 'chat' });
  assert.equal(first.preset, 'chat');
  const second = await c.createOne({ sessionId: 'same', preset: 'coder' });
  assert.equal(second.ok, true);
  assert.equal(second.reused, true);
  assert.equal(second.presetMismatch, true);
  assert.equal(second.preset, 'chat', '必须回报实际 preset，不能谎报 coder');
  assert.ok(warns.some((m) => /preset 不一致/.test(m)));

  // 已有会话 live preset 不一致 → 换候选重建，新会话按请求 preset
  const dir4 = tmpHome(t);
  const f = fakeSvc({ oldIds: ['p2'], liveIds: ['p2'] });
  const ctxPreset = {
    get(name) {
      if (name === 'agentPresets') return { presetForSession: () => 'other', composedPreset: () => 'other' };
      return null;
    },
  };
  const d = createAgentV1({
    dir: dir4, agents: f.svc, ctx: ctxPreset,
    cwdOf: () => join(dir4, 'ws'),
    resolveAgentOf: f.resolveAgentOf,
    log: { warn: () => {} },
  });
  const rebuilt = await d.createOne({ sessionId: 'p2', preset: 'coder' });
  assert.equal(rebuilt.sessionId, 'p2-v2', 'preset 不一致不得静默复用旧会话');
  assert.equal(rebuilt.preset, 'coder');
  assert.notEqual(rebuilt.presetMismatch, true);
  assert.ok(f.created.some((x) => x.sessionId === 'p2-v2' && x.meta?.agentPreset === 'coder'));

  // 归属候选已存在但 preset 不一致 → 跳过该候选继续下一个
  const dir5 = tmpHome(t);
  fs.writeFileSync(join(dir5, SESSIONS_FILE), JSON.stringify({
    sessions: [{ sessionId: 'p3', actualSessionId: 'p3-v2', clientId: 'x', sections: [], createdAt: 1 }],
  }), 'utf8');
  const g = fakeSvc({ oldIds: ['p3'], liveIds: ['p3-v2'] });
  const e = createAgentV1({
    dir: dir5, agents: g.svc, ctx: ctxPreset,
    cwdOf: () => join(dir5, 'ws'),
    resolveAgentOf: g.resolveAgentOf,
    log: { warn: () => {} },
  });
  const skipped = await e.createOne({ sessionId: 'p3', preset: 'coder' });
  assert.equal(skipped.sessionId, 'p3-v3', '归属候选 preset 不一致要跳过');
  assert.equal(skipped.preset, 'coder');
});

test('b65-6 restore 遇 actualSessionId 已被别的 rec 占用时跳过并记日志', async (t) => {
  const dir = tmpHome(t);
  const f = fakeSvc({ oldIds: ['purpose', 'x', 'z'] });
  const warns = [];
  const a = createAgentV1(baseOpts(dir, f.svc, {
    resolveAgentOf: f.resolveAgentOf,
    log: { warn: (m) => warns.push(String(m)) },
  }));
  const recA = await a.createOne({ sessionId: 'x', clientId: 'a' });
  assert.equal(recA.sessionId, 'x-v2', '先让 x 重建占住 x-v2');

  fs.writeFileSync(join(dir, SESSIONS_FILE), JSON.stringify({
    sessions: [
      { sessionId: 'y', actualSessionId: 'x-v2', clientId: 'b', sections: [{ name: 'y-rules', order: 900, text: 'y' }], createdAt: 1 },
      { sessionId: 'z', clientId: 'c', sections: [{ name: 'z-rules', order: 900, text: 'z' }], createdAt: 1 },
    ],
  }), 'utf8');
  // z 旧会话不可恢复 → 走重建；x-v2 已被 recA 占 → y 必须跳过
  const r = await a.restore();
  assert.equal(r.restored, 1, '只应恢复 z，y 因实际 id 被占跳过');
  assert.ok(a.list().some((x) => x.requestedSessionId === 'x' && x.sessionId === 'x-v2'));
  assert.ok(a.list().some((x) => x.sessionId === 'z-v2'));
  assert.equal(a.list().some((x) => x.requestedSessionId === 'y'), false);
  assert.ok(warns.some((m) => /跳过/.test(m) && /x-v2/.test(m)), '跳过要记日志');
});
