// F2 B1 · 后台任务接线测试（真 host）：默认关旧路径不变、enabled 异步入队且可查询、
// 完成回执经 sendOut + U15 恰一次、启动恢复不重跑、热关开关回旧路、失败回执与权限。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolScope } from './d2-tool-scope.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createJournal } from '../src/journal.js';
import { freePort } from './free-port-helper.js';

const noop = () => {};
const noopOff = () => noop;
const logFn = () => {};
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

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

const defaultProfiles = () => [{
  key: 'u123', name: '小明', alias: '', openid: 'u123',
  impression: '旧印象', tips: '旧相处', dislikes: '旧雷区', style: '旧风格', persona: '旧性格',
  notes: '手写备注', tags: ['同事'], addresses: { '*': '小明' }, nicknames: { G1: ['明明'] },
  at: 1, hits: 2,
}];

const rowsOf = (n = 3, sender = 'u123', tag = '') => Array.from({ length: n }, (_, i) => ({
  id: `j-${sender}-${tag}-${i + 1}`,
  at: Date.now() - 1000 * (n - i),
  chatId: i % 2 ? 'G2' : 'G1',
  sender,
  role: 'user',
  kind: 'chat',
  text: `${tag || '他'}最近说第${i + 1}件事`,
}));

async function boot({
  background,
  profiles = defaultProfiles(),
  journalRows = rowsOf(3),
  response = null,
  ledgerTasks = null,
  extraConfig = {},
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-bg-wiring-'));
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
          ok: true,
          status: 200,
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
    ownerAliases: ['owner1'],
    speakUp: { chatId: 'owner1' },
    roostHost: { url: 'http://127.0.0.1:6999', token: 'test-token', enabled: false },
    memory: { enabled: true, consolidateChat: 'consolidate' },
    profiles: { enabled: true },
    ...(background !== undefined ? { background } : {}),
    ...extraConfig,
  };
  writeFileSync(join(data, 'config.json'), JSON.stringify(config), 'utf8');
  writeFileSync(join(data, 'profiles.json'), JSON.stringify(profiles), 'utf8');
  if (journalRows.length) {
    const j = createJournal({ file: join(data, 'journal.sqlite'), log: logFn });
    for (const r of journalRows) j.add(r);
    j.close();
  }
  if (Array.isArray(ledgerTasks)) {
    mkdirSync(join(data, 'background'), { recursive: true });
    writeFileSync(join(data, 'background', 'tasks.json'), JSON.stringify({
      version: 1,
      seq: ledgerTasks.reduce((m, t) => Math.max(m, Number(t?.seq) || 0), 0),
      updatedAt: Date.now(),
      tasks: ledgerTasks,
    }), 'utf8');
  }

  const routes = new Map();
  const evHandlers = [];
  let modelCalls = 0;
  let modelText = response ?? JSON.stringify({
    impression: '新印象', tips: '新相处', dislikes: '新雷区', style: '新风格', persona: '新性格',
  });
  const agent = {
    id: 'a1',
    session: { id: 's-bg' },
    model: { current: () => ({ provider: 'stub', model: 'stub-model' }) },
    ctx: {
      systemPrompt: { context: noopOff },
      ...toolScope(['qq_send', 'chat_look']),
    },
    async followup(payload) {
      modelCalls += 1;
      const text = typeof modelText === 'function' ? await modelText(payload) : modelText;
      const emit = (ev) => {
        for (const h of evHandlers) {
          try { h(agent.session, ev); } catch {}
        }
      };
      emit({
        type: 'assistant/message',
        data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: String(text) }] } },
      });
      emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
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

  const host = await import(`../src/host.js?bgw=${Date.now()}-${Math.random()}`);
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
  return {
    dir,
    data,
    call,
    post: (path, body, peer) => call(path, { method: 'POST', body, peer }),
    put: (path, body) => call(path, { method: 'PUT', body }),
    get: (path, peer) => call(path, { method: 'GET', peer }).then((x) => x.body),
    tasks: async () => (await call('/roost/api/background/tasks', { method: 'GET' })).body,
    ledgerRaw: () => (existsSync(ledgerFile) ? JSON.parse(readFileSync(ledgerFile, 'utf8')) : null),
    ledgerTask: (id) => {
      if (!existsSync(ledgerFile)) return null;
      return JSON.parse(readFileSync(ledgerFile, 'utf8')).tasks?.find((t) => t.id === id) || null;
    },
    auditText: () => (existsSync(join(data, 'audit.log')) ? readFileSync(join(data, 'audit.log'), 'utf8') : ''),
    usageDay: (day = localDay()) => {
      const f = join(data, 'usage', 'days', `${day}.json`);
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
    },
    profileRows: () => JSON.parse(readFileSync(join(data, 'profiles.json'), 'utf8')),
    sent: () => sent,
    modelCalls: () => modelCalls,
    setResponse: (v) => { modelText = v; },
    done: () => {
      for (const c of cleanups) { try { c(); } catch {} }
      globalThis.fetch = oldFetch;
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test('W1 默认关：GET /background/tasks 返回契约空列表；/person/rebuild 仍旧同步、不建台账', async () => {
  const b = await boot();
  try {
    const list = await b.tasks();
    assert.equal(list.ok, true);
    assert.equal(list.enabled, false);
    assert.deepEqual(list.tasks, []);
    assert.equal(list.total, 0);
    assert.equal(list.running, 0);
    assert.equal(list.queued, 0);
    assert.equal(existsSync(join(b.data, 'background', 'tasks.json')), false, '默认关不创建台账文件');

    const r = await b.post('/roost/api/person/rebuild', { key: 'u123' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true);
    assert.equal(r.body.message, '按记忆重写好了');
    assert.equal('taskId' in r.body, false, '旧同步响应不出现 taskId');
    assert.equal(b.modelCalls(), 1, '默认关仍同步调用一次模型');
    assert.equal(b.profileRows()[0].impression, '新印象');
    assert.equal(existsSync(join(b.data, 'background', 'tasks.json')), false, '同步路径不碰后台台账');
  } finally { b.done(); }
});

test('W2 权限与只读：非 owner 403、非 GET 405', async () => {
  const b = await boot();
  try {
    const denied = await b.call('/roost/api/background/tasks', {
      method: 'GET', peer: { principal: { kind: 'member' }, id: 'm1' },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.ok, false);
    const post = await b.post('/roost/api/background/tasks', {});
    assert.equal(post.status, 405);
    assert.equal(post.body.ok, false);
  } finally { b.done(); }
});

test('W3 enabled=true：入队返回 taskId、轮询到 done、台账/视图不泄正文、用量仍归 background', async () => {
  const b = await boot({ background: { enabled: true } });
  try {
    const r = await b.post('/roost/api/person/rebuild', { key: 'u123' });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.ok, true);
    assert.match(r.body.taskId, /^bg-/);
    assert.ok(['queued', 'running', 'done'].includes(r.body.status));

    await waitFor(() => b.ledgerTask(r.body.taskId)?.status === 'done', 5000, '后台任务完成');
    const list = await b.tasks();
    assert.equal(list.enabled, true);
    const item = list.tasks.find((t) => t.id === r.body.taskId);
    assert.ok(item, 'GET /background/tasks 能查到任务');
    assert.equal(item.kind, 'profile-rebuild');
    assert.equal(item.status, 'done');
    assert.equal(item.result.ok, true);
    assert.match(item.result.summary, /档案已更新/);
    assert.equal(item.params, undefined, '视图不含 params');
    assert.equal(item.dedupeKey, undefined, '视图不含 dedupeKey');
    assert.equal(item.owner.chatId, undefined, '视图不含 owner.chatId');
    assert.equal(item.result.ref, undefined, '视图不含 result.ref');

    assert.equal(b.modelCalls(), 1, '后台仍走一次 backgroundGenerate');
    assert.equal(b.profileRows()[0].impression, '新印象', '后台完成后写入档案');
    const day = b.usageDay();
    assert.ok(day, '应写 usage 日文件');
    assert.equal(day.sources?.background?.total?.uncached, 100, '后台用量仍归 background');
    assert.equal(day.sources?.background?.total?.output, 50);

    const raw = readFileSync(join(b.data, 'background', 'tasks.json'), 'utf8');
    assert.equal(raw.includes('他最近说第1件事'), false, '台账不含日记原文');
    assert.equal(raw.includes('新印象'), false, '台账不含模型输出正文');
    assert.equal(raw.includes('绝密'), false);

    const auditRaw = b.auditText();
    assert.match(auditRaw, /bg\.task\.create/, '审计应有 bg.task.create');
    assert.equal(auditRaw.includes('他最近说第1件事'), false, '审计不含正文');
    assert.equal(auditRaw.includes('新印象'), false, '审计不含模型输出');
  } finally { b.done(); }
});

test('W4 完成回执：sendOut + U15 恰一次，先落盘 inflight，attemptId 作 requestId', async () => {
  const b = await boot({ background: { enabled: true } });
  try {
    const r = await b.post('/roost/api/person/rebuild', { key: 'u123' });
    assert.equal(r.status, 202);
    const id = r.body.taskId;
    await waitFor(() => b.ledgerTask(id)?.notify?.state === 'sent', 5000, '回执已发');
    const sends = b.sent();
    assert.equal(sends.length, 1, '只发一条回执');
    const p = sends[0];
    assert.equal(p.chatId, 'owner1');
    assert.equal(p.kind, 'c2c');
    assert.match(p.content, /【后台任务】/);
    assert.ok(p.content.includes(id), '回执含任务 id');
    assert.equal(p.content.includes('他最近说第1件事'), false, '回执不含用户原文');
    const task = b.ledgerTask(id);
    assert.equal(task.notify.state, 'sent');
    assert.match(task.notify.attemptId, /^bg:[^:]{1,16}:[0-9a-z]+:[0-9a-z]{4}$/);
    assert.equal(p.requestId, task.notify.attemptId, 'requestId 复用 U15 attemptId');
    await tick(50);
    assert.equal(b.sent().length, 1, '不会重复发送');
  } finally { b.done(); }
});

test('W5 启动恢复：遗留 running/queued/inflight 按契约收尾，不重跑不重发', async () => {
  const t0 = Date.now() - 10_000;
  const ledgerTasks = [
    {
      id: 'bg-run-old', kind: 'profile-rebuild', label: '运行中遗留', status: 'running',
      createdAt: t0, startedAt: t0 + 10, origin: 'panel', owner: { peer: 'owner' },
      notify: { state: 'none' }, seq: 1,
    },
    {
      id: 'bg-queue-old', kind: 'gist-impression', label: '排队遗留', status: 'queued',
      createdAt: t0, origin: 'panel', owner: { peer: 'owner' },
      notify: { state: 'none' }, seq: 2,
    },
    {
      id: 'bg-done-old', kind: 'mind-refresh', label: '完成在途通知', status: 'done',
      createdAt: t0, finishedAt: t0 + 20, origin: 'panel', owner: { peer: 'owner' },
      result: { ok: true, summary: '旧结果' },
      notify: { state: 'inflight', attemptId: 'bg:owner1:aaaa:bbbb', at: t0 + 21 }, seq: 3,
    },
  ];
  const b = await boot({ background: { enabled: true }, ledgerTasks });
  try {
    const list = await b.tasks();
    const byId = Object.fromEntries(list.tasks.map((t) => [t.id, t]));
    assert.equal(byId['bg-run-old'].status, 'failed');
    assert.equal(byId['bg-run-old'].error.code, 'interrupted-restart');
    assert.equal(byId['bg-queue-old'].status, 'cancelled');
    assert.equal(byId['bg-queue-old'].error.code, 'stale-before-restart');
    assert.equal(byId['bg-done-old'].status, 'done');
    assert.equal(byId['bg-done-old'].notify.state, 'unknown');
    assert.equal(b.modelCalls(), 0, '重启不重跑遗留任务');
    assert.equal(b.sent().length, 0, 'inflight 可能已发，不重发');
    const raw = b.ledgerRaw();
    assert.equal(raw.tasks.find((t) => t.id === 'bg-run-old').status, 'failed');
    assert.equal(raw.tasks.find((t) => t.id === 'bg-done-old').notify.state, 'unknown');
    const auditRaw = b.auditText();
    assert.match(auditRaw, /bg\.task\.recover/);
    assert.match(auditRaw, /recovered=3/);
    assert.equal(auditRaw.includes('他最近说第1件事'), false);
  } finally { b.done(); }
});

test('W6 热读开关：enabled 设回 false 后下一条重建立刻回同步旧路径', async () => {
  const profiles = [
    ...defaultProfiles(),
    {
      key: 'u456', name: '小红', alias: '', openid: 'u456',
      impression: '旧印象B', tips: '旧相处B', dislikes: '旧雷区B', style: '旧风格B', persona: '旧性格B',
      notes: '', tags: [], addresses: {}, nicknames: {}, at: 1, hits: 1,
    },
  ];
  const journalRows = [...rowsOf(3, 'u123', '小明'), ...rowsOf(3, 'u456', '小红')];
  const b = await boot({ background: { enabled: true }, profiles, journalRows });
  try {
    const r1 = await b.post('/roost/api/person/rebuild', { key: 'u123' });
    assert.equal(r1.status, 202);
    await waitFor(() => b.ledgerTask(r1.body.taskId)?.status === 'done', 5000, '第一条异步完成');

    const saved = await b.put('/roost/api/config', { background: { enabled: false } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.ok, true);

    const r2 = await b.post('/roost/api/person/rebuild', { key: 'u456' });
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.equal(r2.body.ok, true);
    assert.equal(r2.body.message, '按记忆重写好了');
    assert.equal('taskId' in r2.body, false, '热关后走旧同步响应');
    assert.equal(b.modelCalls(), 2, '第二次同步调用一次模型');
    const row = b.profileRows().find((x) => x.key === 'u456');
    assert.equal(row.impression, '新印象');
  } finally { b.done(); }
});

test('W7 后台失败：模型返回不可解析 → failed(model) 并发出失败回执', async () => {
  const b = await boot({ background: { enabled: true }, response: '这不是 JSON' });
  try {
    const r = await b.post('/roost/api/person/rebuild', { key: 'u123' });
    assert.equal(r.status, 202);
    const id = r.body.taskId;
    await waitFor(() => b.ledgerTask(id)?.status === 'failed', 5000, '失败终态');
    const task = b.ledgerTask(id);
    assert.equal(task.error.code, 'model');
    assert.ok(task.error.message.length <= 200);
    await waitFor(() => b.ledgerTask(id)?.notify?.state === 'sent', 5000, '失败回执');
    const sends = b.sent();
    assert.equal(sends.length, 1);
    assert.match(sends[0].content, /【后台任务】/);
    assert.match(sends[0].content, /失败/);
    assert.equal(b.profileRows()[0].impression, '旧印象', '失败不改档案');
  } finally { b.done(); }
});
