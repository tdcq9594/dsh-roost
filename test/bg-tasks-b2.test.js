// F2 B2 · 后台任务：mind.refresh / gist.impression.generate 入队、取消路由、
// owner-only bg_list/bg_cancel、面板卡片路径、backup SKIP、审计与 T19 隐私扫描。
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolScope } from './d2-tool-scope.js';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createJournal } from '../src/journal.js';
import { buildToolDefs, registerMemoryTools } from '../src/tools.js';
import { createBgRunner } from '../src/bg-runner.js';
import { createBackup, shouldSkip, stageRestore } from '../src/backup.js';
import { freePort } from './free-port-helper.js';

const noop = () => {};
const noopOff = () => noop;
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const HOST_SRC = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
const TOOLS_SRC = readFileSync(new URL('../ts-src/tools.ts', import.meta.url), 'utf8');
const CLIENT_SRC = readClientSource('client-src/client.ts');

function withTimeout(promise, ms = 2500, label = '调用') {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`超时：${label}`)), ms);
    Promise.resolve(promise).then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

async function waitFor(fn, timeoutMs = 4000, label = '条件') {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor 超时：${label}`);
    await tick(5);
  }
}

function localDay(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const OWNER_LONG = 'owner_openid_1234567890abcdef';

const defaultProfiles = () => [{
  key: 'u123', name: '小明', alias: '', openid: 'u123',
  impression: '旧印象', tips: '旧相处', dislikes: '旧雷区', style: '旧风格', persona: '旧性格',
  notes: '手写备注', tags: ['同事'], addresses: { '*': '小明' }, nicknames: {}, at: 1, hits: 2,
}];

const OLD = Date.now() - 200 * 86400_000;

function seedJournal(data, rows) {
  if (!rows.length) return;
  const j = createJournal({ file: join(data, 'journal.sqlite'), log: noop });
  for (const r of rows) j.add(r);
  j.close();
}

function defaultJournalRows() {
  return [
    {
      id: 'dg1', at: OLD, chatId: 'g1', sender: 'u1', role: 'digest', kind: 'digest',
      level: 'important', text: '绝密日记原文ABC 对方提醒我记得保存文件',
    },
    {
      id: 'dg2', at: OLD + 1000, chatId: 'g2', sender: 'u2', role: 'digest', kind: 'digest',
      level: 'important', text: '第二组旧摘要 群里聊起版本兼容',
    },
  ];
}

/**
 * 起一个真 host（假 ctx / 假 agent / 记录 fetch）。
 * reply 可为字符串或函数 `(payload) => string | Promise<string>`；
 * 测试用 deferred 控制阻塞，验证取消/去重/进度。
 */
async function boot({
  background,
  memory = null,
  facts = ['主人住在杭州', '他喜欢猫'],
  profiles = defaultProfiles(),
  journalRows = defaultJournalRows(),
  reply = null,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-bg-b2-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const oldFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init = {}) => {
    let body = null;
    try { body = JSON.parse(init.body || '{}'); } catch {}
    if (String(url).endsWith('/rpc')) {
      if (body?.method === 'msg.send') {
        sent.push(body.params || {});
        return {
          ok: true, status: 200,
          json: async () => ({ ok: true, data: { id: 'm1', pending: false, requestId: body.params?.requestId || '' } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  };

  const cleanups = [];
  const config = {
    server: { port: await freePort() },
    ownerAliases: [OWNER_LONG],
    speakUp: { chatId: OWNER_LONG },
    roostHost: { url: 'http://127.0.0.1:6999', token: 'test-token', enabled: false },
    memory: { enabled: true, consolidateChat: 'consolidate', ...(memory || {}) },
    profiles: { enabled: true },
    ...(background !== undefined ? { background } : {}),
  };
  writeFileSync(join(data, 'config.json'), JSON.stringify(config), 'utf8');
  writeFileSync(join(data, 'profiles.json'), JSON.stringify(profiles), 'utf8');
  writeFileSync(join(data, 'memory.json'), JSON.stringify({
    global: facts,
    chats: {},
    meta: { global: {}, chats: {} },
    personas: {},
    authz: {},
  }), 'utf8');
  seedJournal(data, journalRows || []);

  const routes = new Map();
  const evHandlers = [];
  let modelCalls = 0;
  let cancelCalls = 0;
  const pendingFollowups = [];

  const emit = (ev) => {
    for (const h of evHandlers) {
      try { h(agent.session, ev); } catch {}
    }
  };
  const endTurn = (turn, text, reasonKind = 'completed') => {
    emit({
      type: 'assistant/message',
      data: { turn, step: 1, message: { content: [{ type: 'text', text: String(text ?? '') }] } },
    });
    emit({ type: 'turn/end', data: { turn, reason: { kind: reasonKind } } });
  };

  const agent = {
    id: 'a1',
    session: { id: 's-bg' },
    model: { current: () => ({ provider: 'stub', model: 'stub-model' }) },
    ctx: {
      systemPrompt: { context: noopOff },
      ...toolScope(['qq_send', 'chat_look']),
    },
    cancel() {
      cancelCalls += 1;
      // 模拟 DSH：收到 cancel 后以 turn/end{kind:'aborted'} 收尾当前等待轮。
      emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } });
    },
    async followup(payload) {
      modelCalls += 1;
      const n = modelCalls;
      const value = typeof reply === 'function' ? reply(payload, n) : reply;
      const emitReply = (v) => {
        const text = v == null ? '{"text":"模型输出秘密XYZ"}' : v;
        if (text === '__HANG__') { pendingFollowups.push(n); return; }
        endTurn(1, text);
      };
      if (value && typeof value.then === 'function') {
        Promise.resolve(value).then(emitReply).catch(() => {});
      } else {
        emitReply(value);
      }
      // 真实 DSH 的 followup 只是把消息挂到会话上就返回；不等模型说话。
    },
  };

  const svc = {
    create: async () => ({ workspace: { workspaceId: 'w1' }, sessionId: 's-bg' }),
    rename: async () => {},
    selectModel: async () => {},
    resolveAgent: async () => ({ agent }),
    projections: async () => ({
      tokenUsage: { uncachedInputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50 },
    }),
    get: () => null,
    list: () => [{ id: 'w1' }],
  };
  const ctx = {
    agents: { get: () => agent, list: () => [agent], create: async () => agent },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: noopOff },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noopOff; } },
    config: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    effect: (cb, label) => {
      if (String(label).includes('收消息服务')) return noop;
      const off = typeof cb === 'function' ? cb() : null;
      if (typeof off === 'function') cleanups.push(off);
      return noopOff;
    },
    on: (ev, fn) => {
      if (ev === 'session/event' && typeof fn === 'function') evHandlers.push(fn);
      return noopOff;
    },
    get: (name) => {
      if (name === 'sessionController' || name === 'workspaceController') return svc;
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'stub', model: 'stub-model' }) };
      return null;
    },
    dataDir: data,
    dir,
  };

  const host = await import(`../src/host.js?b2=${Date.now()}-${Math.random()}`);
  host.apply(ctx);

  const call = async (path, { method = 'GET', body = undefined, peer = { id: 'test-owner', principal: { kind: 'owner' } } } = {}) => {
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      end(s) { try { this.body = JSON.parse(s); } catch { this.body = s; } },
    };
    const req = {
      method,
      url: path,
      headers: { host: '127.0.0.1:8931' },
      async *[Symbol.asyncIterator]() {
        if (body !== undefined && body !== null) yield JSON.stringify(body);
      },
    };
    const key = path.split('?')[0];
    const h = routes.get(key);
    assert.ok(h, `路由没注册：${path}`);
    await h(req, res, peer);
    return { status: res.statusCode, body: res.body };
  };

  const ledgerFile = join(data, 'background', 'tasks.json');
  const readLedger = () => {
    if (!existsSync(ledgerFile)) return null;
    return JSON.parse(readFileSync(ledgerFile, 'utf8'));
  };
  const ledgerTask = (id) => readLedger()?.tasks?.find((t) => t.id === id) || null;

  return {
    dir, data, routes, call,
    quick: async (op, arg) => {
      const r = await call('/roost/api/quick', { method: 'POST', body: { viaExt: '@panel', op, arg } });
      return { httpStatus: r.status, ...(r.body && typeof r.body === 'object' ? r.body : {}) };
    },
    post: (path, body, peer) => call(path, { method: 'POST', body, peer }),
    tasks: async () => (await call('/roost/api/background/tasks', { method: 'GET' })).body,
    ledgerRaw: readLedger,
    ledgerTask,
    ledgerText: () => (existsSync(ledgerFile) ? readFileSync(ledgerFile, 'utf8') : ''),
    auditText: () => (existsSync(join(data, 'audit.log')) ? readFileSync(join(data, 'audit.log'), 'utf8') : ''),
    imps: () => {
      const f = join(data, 'impressions.json');
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
    },
    mindFile: () => join(data, 'mind-model.json'),
    owner: OWNER_LONG,
    sent: () => sent,
    modelCalls: () => modelCalls,
    cancelCalls: () => cancelCalls,
    endHanging: () => { endTurn(1, '{"text":"迟到的输出"}'); pendingFollowups.length = 0; },
    done: () => {
      for (const c of cleanups) { try { c(); } catch {} }
      // 让挂起的 followup 收尾，避免清理期有残留 promise 继续 emit
      try { for (let i = 0; i < pendingFollowups.length; i++) pendingFollowups[i] = 0; } catch {}
      globalThis.fetch = oldFetch;
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

const B2_ON = { enabled: true, maxConcurrent: 1, queueMax: 8, cancelGraceSec: 5 };

/* ------------------------------------------------------------------ *
 * T1 mind.refresh 入队
 * ------------------------------------------------------------------ */

test('T1 mind.refresh：enabled 入队 202、dedupeKey=mind-refresh:<day>、机械刷新 done 且落快照', async () => {
  const b = await boot({ background: B2_ON });
  try {
    const r = await b.quick('mind.refresh', { id: 'default' });
    assert.equal(r.httpStatus, 202, JSON.stringify(r));
    assert.equal(r.ok, true);
    assert.match(r.taskId, /^bg-/);
    assert.ok(['queued', 'running', 'done'].includes(r.status));
    const id = r.taskId;
    await waitFor(() => b.ledgerTask(id)?.status === 'done', 4000, '心智刷新完成');
    const task = b.ledgerTask(id);
    assert.equal(task.kind, 'mind-refresh');
    assert.equal(task.label, '刷新心智模型');
    assert.equal(task.origin, 'panel');
    assert.equal(task.dedupeKey, `mind-refresh:${localDay()}`);
    assert.equal(task.result.ok, true);
    assert.match(task.result.summary, /已更新 2 条/);
    assert.equal(b.modelCalls(), 0, '默认机械投影不调模型');
    assert.equal(b.ledgerText().includes('主人住在杭州'), false, '台账不含事实原文');
    assert.equal(b.ledgerText().includes('他喜欢猫'), false);
    const mf = JSON.parse(readFileSync(b.mindFile(), 'utf8'));
    assert.ok(mf.models?.default?.markdown?.includes('杭州'), '快照应落盘');
    assert.match(b.auditText(), /bg\.task\.create/, '审计有 bg.task.create');
  } finally { b.done(); }
});

test('T2 mind.refresh 模型模式：走 backgroundGenerate(source=roost-mind-refresh)，台账不含模型输出', async () => {
  const b = await boot({
    background: B2_ON,
    memory: { mindModel: { modelRefresh: true } },
    reply: '# 模型心智输出UVM\n\n- 这条内容足够长，能通过输出清洗检查。',
  });
  try {
    const r = await b.quick('mind.refresh', { id: 'default' });
    assert.equal(r.httpStatus, 202, JSON.stringify(r));
    const id = r.taskId;
    await waitFor(() => b.ledgerTask(id)?.status === 'done', 4000, '模型模式心智刷新完成');
    const task = b.ledgerTask(id);
    assert.equal(task.result.ok, true);
    assert.equal(b.modelCalls(), 1, '模型模式调用一次后台模型');
    const snap = JSON.parse(readFileSync(b.mindFile(), 'utf8'));
    assert.ok(snap.models?.default?.markdown?.includes('模型心智输出UVM'), '快照用模型整理输出');
    assert.equal(b.ledgerText().includes('模型心智输出UVM'), false, '台账不含模型输出');
    assert.equal(b.auditText().includes('模型心智输出UVM'), false, '审计不含模型输出');
  } finally { b.done(); }
});

test('T3 mind.refresh 默认关 / dry：旧同步响应不变、不入队、不建台账', async () => {
  const b = await boot();
  try {
    const r = await b.quick('mind.refresh', { id: 'default' });
    assert.equal(r.httpStatus, 200, JSON.stringify(r));
    assert.equal(r.ok, true);
    assert.equal('taskId' in r, false, '默认关不返回 taskId');
    assert.equal(typeof r.markdown, 'string', '旧同步响应带 markdown');
    assert.equal(existsSync(join(b.data, 'background', 'tasks.json')), false, '默认关不建台账');
  } finally { b.done(); }

  const b2 = await boot({ background: B2_ON });
  try {
    const r = await b2.quick('mind.refresh', { id: 'default', dry: true });
    assert.equal(r.httpStatus, 200, JSON.stringify(r));
    assert.equal(r.ok, true);
    assert.equal(r.persisted, false, 'dry 不写盘');
    assert.equal('taskId' in r, false, 'dry 仍同步');
    assert.equal(existsSync(b2.mindFile()), false, 'dry 不写 mind-model.json');
    assert.equal(b2.ledgerRaw()?.tasks?.length || 0, 0, 'dry 不入队');
  } finally { b2.done(); }
});

test('T4 mind.refresh 失败分类：没有可整理事实 → failed(internal)', async () => {
  const b = await boot({ background: B2_ON, facts: [] });
  try {
    const r = await b.quick('mind.refresh', { id: 'default' });
    assert.equal(r.httpStatus, 202, JSON.stringify(r));
    const id = r.taskId;
    await waitFor(() => b.ledgerTask(id)?.status === 'failed', 4000, '空事实失败');
    const task = b.ledgerTask(id);
    assert.equal(task.error.code, 'internal');
    assert.match(task.error.message, /没有可整理的事实/);
    assert.equal(existsSync(b.mindFile()), false, '不写空快照');
  } finally { b.done(); }
});

/* ------------------------------------------------------------------ *
 * T5–T8 gist.impression.generate
 * ------------------------------------------------------------------ */

test('T5 gist.generate：enabled 非 dry 入队 202、逐组进度、done 写印象与 summary', async () => {
  let release = null;
  const gate = new Promise((r) => { release = r; });
  let first = true;
  const b = await boot({
    background: B2_ON,
    reply: async () => {
      if (first) { first = false; await gate; }
      return '{"text":"模型生成印象"}';
    },
  });
  try {
    const r = await withTimeout(b.quick('gist.impression.generate', { days: 180, maxGroups: 4 }), 2500, 'gist 入队响应');
    assert.equal(r.httpStatus, 202, JSON.stringify(r));
    assert.equal(r.ok, true);
    assert.match(r.taskId, /^bg-/);
    const id = r.taskId;
    await waitFor(() => b.ledgerTask(id)?.status === 'running', 4000, 'gist 进入 running');
    const snap = await b.tasks();
    const item = snap.tasks.find((t) => t.id === id);
    assert.ok(item, '运行中可在 GET /background/tasks 看到');
    assert.equal(item.kind, 'gist-impression');
    assert.equal(item.label, '整理旧摘要印象');
    assert.equal(item.progress?.total, 2, '两条分组共 2 组');
    assert.equal(typeof item.progress?.done, 'number');
    assert.equal(item.params, undefined, '视图不含 params');
    assert.equal(item.dedupeKey, undefined);
    assert.equal(b.ledgerTask(id).dedupeKey, `gist-impression:all:${localDay()}`, '整批去重键口径');

    release();
    await waitFor(() => b.ledgerTask(id)?.status === 'done', 5000, 'gist 完成');
    const task = b.ledgerTask(id);
    assert.equal(task.result.ok, true);
    assert.match(task.result.summary, /已生成 2 组印象/);
    assert.equal(b.modelCalls(), 2, '两组各调一次模型');
    const imp = b.imps();
    assert.equal(imp.imps.length, 2, '印象落盘两组');
    assert.equal(b.ledgerText().includes('模型生成印象'), false, '台账不含模型输出/印象正文');
    assert.equal(b.ledgerText().includes('绝密日记原文ABC'), false, '台账不含旧摘要原文');
  } finally { b.done(); }
});

test('T6 gist.generate：dry 仍同步；enabled=false 旧同步 results 结构与写入不变', async () => {
  const b = await boot({ background: B2_ON, reply: '{"text":"同步生成的印象"}' });
  try {
    const dry = await b.quick('gist.impression.generate', { dry: true, days: 180 });
    assert.equal(dry.httpStatus, 200, JSON.stringify(dry));
    assert.equal(dry.ok, true);
    assert.equal(dry.dry, true);
    assert.ok(Array.isArray(dry.groups) && dry.groups.length === 2);
    assert.equal(b.ledgerRaw()?.tasks?.length || 0, 0, 'dry 不入队');
    assert.equal(b.modelCalls(), 0, 'dry 不调模型');

    const off = await boot({ reply: '{"text":"同步生成的印象"}' });
    try {
      const r = await off.quick('gist.impression.generate', { days: 180, maxGroups: 4 });
      assert.equal(r.httpStatus, 200, JSON.stringify(r));
      assert.equal(r.ok, true);
      assert.equal('taskId' in r, false, '默认关不返回 taskId');
      assert.ok(Array.isArray(r.results) && r.results.length === 2);
      assert.ok(r.results.every((x) => x.ok === true && typeof x.text === 'string'));
      assert.equal(existsSync(join(off.data, 'background', 'tasks.json')), false, '默认关不建台账');
      assert.equal(off.imps().imps.length, 2);
    } finally { off.done(); }
  } finally { b.done(); }
});

test('T7 gist.generate 失败分类：模型空输出 → failed(model)，不写盘', async () => {
  const b = await boot({ background: B2_ON, reply: '' });
  try {
    const r = await b.quick('gist.impression.generate', { days: 180 });
    assert.equal(r.httpStatus, 202, JSON.stringify(r));
    const id = r.taskId;
    await waitFor(() => b.ledgerTask(id)?.status === 'failed', 4000, 'gist 失败');
    const task = b.ledgerTask(id);
    assert.equal(task.error.code, 'model');
    assert.ok(task.error.message.length <= 200);
    assert.equal(b.imps()?.imps?.length || 0, 0, '失败不写印象');
  } finally { b.done(); }
});

test('T8 dedupe：同 key 活跃命中返回 deduped:true 同 taskId，不新建第二条', async () => {
  let release = null;
  const gate = new Promise((r) => { release = r; });
  let first = true;
  const b = await boot({
    background: B2_ON,
    reply: async () => {
      if (first) { first = false; await gate; }
      return '{"text":"去重测试印象"}';
    },
  });
  try {
    const r1 = await withTimeout(b.quick('gist.impression.generate', { days: 180 }), 2500, '第一条 gist 入队响应');
    assert.equal(r1.httpStatus, 202);
    await waitFor(() => b.ledgerTask(r1.taskId)?.status === 'running', 4000, '第一条 running');
    const r2 = await withTimeout(b.quick('gist.impression.generate', { days: 180 }), 2500, '第二条 gist 入队响应');
    assert.equal(r2.httpStatus, 202, JSON.stringify(r2));
    assert.equal(r2.deduped, true, '去重命中要标 deduped');
    assert.equal(r2.taskId, r1.taskId, '返回已有 taskId');
    const raw = b.ledgerRaw();
    assert.equal(raw.tasks.length, 1, '不新建第二条任务');
    release();
    await waitFor(() => b.ledgerTask(r1.taskId)?.status === 'done', 4000, '去重任务完成');
  } finally { b.done(); }
});

/* ------------------------------------------------------------------ *
 * T9–T12 取消路由
 * ------------------------------------------------------------------ */

test('T9 POST /background/tasks/cancel：非 owner 403、非 POST 405、缺 id 400、未知 404 + 审计', async () => {
  const b = await boot({ background: B2_ON });
  try {
    const denied = await b.post('/roost/api/background/tasks/cancel', { id: 'bg-x' }, { principal: { kind: 'member' }, id: 'm1' });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.ok, false);

    const get = await b.call('/roost/api/background/tasks/cancel', { method: 'GET' });
    assert.equal(get.status, 405);
    assert.equal(get.body.ok, false);
    const put = await b.call('/roost/api/background/tasks/cancel', { method: 'PUT', body: { id: 'x' } });
    assert.equal(put.status, 405);

    const missing = await b.post('/roost/api/background/tasks/cancel', {});
    assert.equal(missing.status, 400);
    assert.equal(missing.body.ok, false);

    const unknown = await b.post('/roost/api/background/tasks/cancel', { id: 'bg-missing' });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.ok, false);
    const audit = b.auditText();
    assert.match(audit, /bg\.task\.cancel/);
    assert.match(audit, /id=bg-missing ok=false/);
  } finally { b.done(); }
});

test('T10 POST cancel queued：立即 cancelled，任务从未执行；审计 bg.task.cancel 落行', async () => {
  let release = null;
  const gate = new Promise((r) => { release = r; });
  let first = true;
  const b = await boot({
    background: B2_ON,
    reply: async () => {
      if (first) { first = false; await gate; }
      return '{"text":"阻塞任务的印象"}';
    },
  });
  try {
    const g = await withTimeout(b.quick('gist.impression.generate', { days: 180 }), 2500, 'gist 入队响应');
    assert.equal(g.httpStatus, 202);
    await waitFor(() => b.ledgerTask(g.taskId)?.status === 'running', 4000, 'gist running');
    const m = await withTimeout(b.quick('mind.refresh', { id: 'default' }), 2500, '第二条入队响应');
    assert.equal(m.httpStatus, 202, JSON.stringify(m));
    assert.equal(b.ledgerTask(m.taskId)?.status, 'queued', '单并发下第二条排队');

    const c = await b.post('/roost/api/background/tasks/cancel', { id: m.taskId });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.ok, true);
    assert.equal(c.body.changed, true);
    assert.equal(c.body.task.status, 'cancelled');
    assert.equal(c.body.task.id, m.taskId);
    assert.equal(c.body.task.params, undefined, '响应视图不含 params');
    assert.equal(c.body.task.dedupeKey, undefined);
    assert.equal(b.ledgerTask(m.taskId).status, 'cancelled');

    release();
    await waitFor(() => b.ledgerTask(g.taskId)?.status === 'done', 4000, '第一条完成');
    assert.equal(existsSync(b.mindFile()), false, '被取消的排队任务不会执行');
    const audit = b.auditText();
    assert.match(audit, /bg\.task\.cancel/);
    assert.match(audit, /bg\.task\.finish/);
    assert.match(audit, /status=cancelled/);
  } finally { b.done(); }
});

test('T11 POST cancel running：触发 abort（agent.cancel）并等确认 → cancelled；响应不撒谎', async () => {
  let release = null;
  const gate = new Promise((r) => { release = r; });
  const b = await boot({
    background: B2_ON,
    reply: async () => { await gate; return '{"text":"取消后的输出"}'; },
  });
  try {
    const g = await withTimeout(b.quick('gist.impression.generate', { days: 180 }), 2500, 'gist 入队响应');
    assert.equal(g.httpStatus, 202);
    await waitFor(() => b.modelCalls() === 1, 4000, 'gist 已进入模型调用');
    assert.equal(b.ledgerTask(g.taskId)?.status, 'running');
    const c = await b.post('/roost/api/background/tasks/cancel', { id: g.taskId });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.ok, true);
    assert.equal(c.body.changed, true);
    assert.equal(c.body.task.status, 'running', '确认中止前不得先标 cancelled');
    assert.equal(c.body.task.cancelRequested, true);
    await waitFor(() => b.ledgerTask(g.taskId)?.status === 'cancelled', 4000, '确认 abort 后 cancelled');
    assert.ok(b.cancelCalls() >= 1, '应调用 agent.cancel 触发 abort');
    assert.equal(b.ledgerTask(g.taskId).cancelRequested, true);
    assert.equal(b.imps()?.imps?.length || 0, 0, '取消后不写印象');
    const audit = b.auditText();
    assert.match(audit, /bg\.task\.cancel/);
    assert.match(audit, /bg\.task\.finish/);
    assert.match(audit, /status=cancelled/);
    release();
  } finally { b.done(); }
});

test('T12 running 忽略 abort：grace 前保持 running，宽限期后才 failed(cancel-timeout)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-bg-grace-'));
  const items = [];
  const timers = {
    after(fn, ms, label) { const e = { fn, ms, label, done: false }; items.push(e); return e; },
    clearAll() { items.length = 0; },
    fire(pred) {
      const i = items.findIndex((e) => !e.done && (typeof pred === 'string' ? String(e.label).includes(pred) : pred(e)));
      if (i < 0) return false;
      const [e] = items.splice(i, 1);
      e.done = true;
      e.fn();
      return true;
    },
  };
  const audit = [];
  let seenSignal = null;
  const runner = createBgRunner({
    file: join(dir, 'background', 'tasks.json'),
    config: () => ({
      enabled: true, maxConcurrent: 1, queueMax: 8, timeoutSec: 600, cancelGraceSec: 15,
      keepTerminalDays: 7, keepTerminalMax: 200, notifyOnDone: false,
      kinds: ['profile-rebuild', 'gist-impression', 'mind-refresh'],
    }),
    now: () => Date.now(),
    rand: () => 'abcd',
    timers,
    log: { warn: () => {}, info: () => {} },
    audit: (e) => audit.push(e),
    ownerOf: () => '',
    exec: (_task, { signal }) => {
      seenSignal = signal;
      return new Promise(() => {}); // 忽略 abort 永不 settle
    },
  });
  try {
    const s = runner.submit({ kind: 'gist-impression', label: '忽略取消的任务' });
    const id = s.task.id;
    await tick(5);
    assert.equal(runner.view(id).status, 'running');
    const c = runner.cancel(id);
    assert.equal(c.changed, true);
    assert.equal(c.task.status, 'running', '未确认前保持 running');
    assert.equal(c.task.cancelRequested, true);
    assert.equal(seenSignal?.aborted, true, '必须 abort 生产方 signal');
    assert.ok(items.some((e) => String(e.label).includes('bg-cancel-grace:')), '应登记取消宽限定时器');
    assert.equal(runner.view(id).status, 'running', '宽限期未到不落 failed');
    assert.equal(timers.fire('bg-cancel-grace:'), true);
    const v = runner.view(id);
    assert.equal(v.status, 'failed');
    assert.equal(v.error.code, 'cancel-timeout');
    assert.match(v.error.message, /可能仍在运行/);
    assert.ok(audit.some((a) => a.op === 'bg.task.cancel'));
    assert.ok(audit.some((a) => a.op === 'bg.task.finish' && /cancel-timeout/.test(a.note)));
  } finally {
    runner.clear();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* ------------------------------------------------------------------ *
 * T13–T14 工具权限 / 接线
 * ------------------------------------------------------------------ */

function toolRig() {
  let bucket = 'owner';
  const calls = [];
  const defs = buildToolDefs({
    journal: { search: async () => [], add: () => ({ added: true }) },
    graphOf: () => ({}),
    callerOf: () => ({ bucket, chatId: 'owner1' }),
    cfgOf: () => ({ memory: { enabled: true } }),
    bgList: (q) => {
      calls.push(['list', q]);
      return { ok: true, enabled: true, tasks: [{ id: 'bg-1', kind: 'mind-refresh', status: 'done' }] };
    },
    bgCancel: (q) => {
      calls.push(['cancel', q]);
      return { ok: true, changed: true, task: { id: q.id, status: 'cancelled' } };
    },
  });
  const byName = Object.fromEntries(defs.map((d) => [d.name, d]));
  return { byName, calls, setBucket: (b) => { bucket = b; } };
}

test('T13 bg_list/bg_cancel：缺省不注册、owner 可调、非 owner execute 二次校验拒绝、无任意创建工具', async () => {
  const base = buildToolDefs({
    journal: { search: async () => [], add: () => ({ added: true }) },
    graphOf: () => ({}),
    callerOf: () => ({ bucket: 'owner', chatId: 'owner1' }),
    cfgOf: () => ({ memory: { enabled: true } }),
  });
  const baseNames = base.map((d) => d.name);
  assert.deepEqual(baseNames.sort(), ['chat_look', 'memory_note', 'memory_search'], '老调用方缺省不出现新工具');

  const r = toolRig();
  const names = Object.keys(r.byName).sort();
  assert.deepEqual(names, ['bg_cancel', 'bg_list', 'chat_look', 'memory_note', 'memory_search']);
  assert.equal(names.some((n) => /run/i.test(n)), false, '不提供任意创建/执行工具');

  for (const name of ['bg_list', 'bg_cancel']) {
    const rendered = r.byName[name].output.render({}, { ok: true });
    assert.ok(Array.isArray(rendered) && rendered.length === 1 && rendered[0].type === 'text');
  }

  const list = await r.byName.bg_list.execute({ status: 'bogus', limit: 999 });
  assert.equal(list.ok, true);
  assert.deepEqual(r.calls.at(-1), ['list', { limit: 50 }], '非法 status 丢弃、limit 夹到 50');

  const cancel = await r.byName.bg_cancel.execute({ id: ' bg-9 ' });
  assert.equal(cancel.ok, true);
  assert.deepEqual(r.calls.at(-1), ['cancel', { id: 'bg-9' }]);

  const empty = await r.byName.bg_cancel.execute({});
  assert.equal(empty.ok, false);

  for (const bucket of ['member', 'admin', 'manager', 'helper', 'unknown']) {
    r.setBucket(bucket);
    const before = r.calls.length;
    const l = await r.byName.bg_list.execute({ limit: 5 });
    const c = await r.byName.bg_cancel.execute({ id: 'bg-9' });
    assert.equal(l.ok, false, `${bucket} 调 bg_list 必须拒绝`);
    assert.equal(c.ok, false, `${bucket} 调 bg_cancel 必须拒绝`);
    assert.match(String(l.message), /主人/);
    assert.equal(r.calls.length, before, '非 owner 不得触达运行器/台账');
  }
});

test('T14 接线切片：host 注入回调 + restrictTurnTools/能力策略按 owner+enabled 门控 + 前端路径字面量', () => {
  assert.match(HOST_SRC, /import \{[^}]*BG_TOOLS[^}]*\} from '\.\/tools\.js';/);
  assert.match(HOST_SRC, /registerMemoryTools\(\{[\s\S]*?bgList:/, 'host 必须注入 bgList');
  assert.match(HOST_SRC, /bgCancel:/, 'host 必须注入 bgCancel');
  const bgOccurrences = HOST_SRC.split('BG_TOOLS').length - 1;
  assert.ok(bgOccurrences >= 3, `BG_TOOLS 应在导入与两条收权路径都登记，实际 ${bgOccurrences}`);
  assert.match(HOST_SRC, /bgRunner\.snapshot\(\{ status: args\?\.status, limit: args\?\.limit \}\)/, 'bg_list 复用 snapshot 白名单视图');
  assert.match(HOST_SRC, /route\('\/background\/tasks\/cancel'/, '取消路由必须用 route() 自动过 fence');
  assert.match(HOST_SRC, /POST/);
  assert.equal(HOST_SRC.includes('bg_run'), false, 'host 不得提供任意后台执行工具');
  assert.equal(TOOLS_SRC.includes('bg_run'), false, 'tools 不得提供任意后台执行工具');
  assert.ok(CLIENT_SRC.includes("'/background/tasks?limit=20'"), '面板卡片调用带 limit 的列表路由');
  assert.ok(CLIENT_SRC.includes("'/background/tasks/cancel'"), '面板卡片取消调用取消路由');
});

/* ------------------------------------------------------------------ *
 * T15 备份 SKIP
 * ------------------------------------------------------------------ */

test('T15 backup SKIP：background 目录不进备份，不误伤同名前缀', (t) => {
  assert.equal(shouldSkip('background'), true);
  assert.equal(shouldSkip('background/tasks.json'), true);
  assert.equal(shouldSkip('background/tasks.json.bak'), true);
  assert.equal(shouldSkip('background-notes.json'), false);
  assert.equal(shouldSkip('x/background/tasks.json'), false);

  const root = mkdtempSync(join(tmpdir(), 'roost-bg-bak-'));
  const out = mkdtempSync(join(tmpdir(), 'roost-bg-bak-out-'));
  const target = mkdtempSync(join(tmpdir(), 'roost-bg-bak-t-'));
  t.after(() => {
    for (const d of [root, out, target]) {
      try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  });
  writeFileSync(join(root, 'config.json'), JSON.stringify({ server: { port: 17321 } }), 'utf8');
  mkdirSync(join(root, 'background'), { recursive: true });
  writeFileSync(join(root, 'background', 'tasks.json'), '{"tasks":[{"secret":"不该进包"}]}', 'utf8');
  const exp = createBackup({ root, out, now: new Date('2026-12-19T00:00:00.000Z') });
  stageRestore({ zip: exp.file, root: target });
  const stage = join(target, '.restore');
  assert.equal(existsSync(join(stage, 'config.json')), true);
  assert.equal(existsSync(join(stage, 'background')), false, 'background 目录不得进备份');
});

/* ------------------------------------------------------------------ *
 * T16 T19 隐私扫描
 * ------------------------------------------------------------------ */

test('T16 T19 隐私扫描：台账 JSON / audit note 不含 prompt、模型输出、聊天原文、完整 openid', async () => {
  const b = await boot({
    background: { ...B2_ON, notifyOnDone: true },
    memory: { mindModel: { modelRefresh: true } },
    reply: '{"text":"模型输出秘密XYZ"}',
  });
  try {
    const g = await b.quick('gist.impression.generate', { days: 180 });
    assert.equal(g.httpStatus, 202);
    await waitFor(() => b.ledgerTask(g.taskId)?.status === 'done', 5000, 'gist 完成');
    await waitFor(() => b.ledgerTask(g.taskId)?.notify?.state === 'sent', 4000, '回执已发');
    const m = await b.quick('mind.refresh', { id: 'default' });
    assert.equal(m.httpStatus, 202, JSON.stringify(m));
    await waitFor(() => b.ledgerTask(m.taskId)?.status === 'done', 5000, 'mind 完成');
    await waitFor(() => b.ledgerTask(m.taskId)?.notify?.state === 'sent', 4000, 'mind 回执已发');

    const ledger = b.ledgerText();
    const audit = b.auditText();
    for (const secret of ['绝密日记原文ABC', '模型输出秘密XYZ', '主人住在杭州', b.owner]) {
      assert.equal(ledger.includes(secret), false, `台账泄露：${secret}`);
      assert.equal(audit.includes(secret), false, `审计泄露：${secret}`);
    }
    // 回执只发给主人私聊，正文不含原文/模型输出
    const sends = b.sent();
    assert.ok(sends.length >= 2, '每个终态任务一条回执');
    for (const s of sends) {
      assert.equal(s.chatId, b.owner);
      assert.equal(s.kind, 'c2c');
      assert.equal(String(s.content).includes('绝密日记原文ABC'), false);
      assert.equal(String(s.content).includes('模型输出秘密XYZ'), false);
      assert.equal(String(s.content).includes('主人住在杭州'), false);
    }
    const notes = audit.split('\n').filter((l) => l.includes('bg.task.')).join('\n');
    assert.match(notes, /bg\.task\.create/);
    assert.equal(/bg\.task\.(create|finish|cancel|notify|recover)[^\n]*(绝密|模型输出|杭州|owner_openid_1234567890abcdef)/.test(notes), false);
  } finally { b.done(); }
});

/* ------------------------------------------------------------------ *
 * T17 面板卡片
 * ------------------------------------------------------------------ */

test('T17 面板后台任务卡：列表/进度/取消/通知态/未开启提示文案齐全', () => {
  for (const must of [
    "get('/background/tasks?limit=20')",
    "post('/background/tasks/cancel'",
    '后台任务',
    '后台任务未开启',
    '审核中',
    '已发送',
    '未送达',
    '已取消',
    '取消',
  ]) {
    assert.ok(CLIENT_SRC.includes(must), `面板卡片缺少「${must}」`);
  }
  const iCard = CLIENT_SRC.indexOf('后台任务');
  assert.ok(iCard > 0);
  assert.match(CLIENT_SRC, /bgList|bgTasks/);
  assert.match(CLIENT_SRC, /t\.progress/, '卡片应展示进度');
  assert.match(CLIENT_SRC, /t\.notify\?\.state/, '终态应展示通知状态');
});
