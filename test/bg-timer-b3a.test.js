// F2 B3a · 定时流程入队（consolidate / backup）：开关矩阵、入队参数、去重与重试、
// 入队失败回退同步、run 闭包行为（巩固/做梦/备份/云推/失败/取消）、文档与版本守护。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolScope } from './d2-tool-scope.js';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createJournal } from '../src/journal.js';
import { DEFAULTS, backgroundSettings } from '../src/config.js';
import { BG_KINDS, BG_DEFAULT_KINDS } from '../src/bg-tasks.js';
import { freePort } from './free-port-helper.js';

const noop = () => {};
const noopOff = () => noop;
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const readRepo = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const pkg = JSON.parse(readRepo('package.json'));
const HOST_JS = readRepo('src/host.js');
const OWNER = 'owner1';
/** 真实墙钟：测试里会把 Date.now 固定到 FIXED，waitFor 超时必须用真实时间 */
const CLOCK = Date.now;

async function waitFor(fn, timeoutMs = 5000, label = '条件') {
  const t0 = CLOCK();
  while (!fn()) {
    if (CLOCK() - t0 > timeoutMs) throw new Error(`waitFor 超时：${label}`);
    await tick(5);
  }
}

function localDay(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 固定本地时间 2026-06-15 04:00（巩固 hour 默认 4、做梦窗口 03–05 内） */
const FIXED = new Date(2026, 5, 15, 4, 0, 0).getTime();
const YDAY = localDay(FIXED - 86400_000);

const defaultProfiles = () => [{
  key: 'u123', name: '小明', alias: '', openid: 'u123',
  impression: '旧印象', tips: '旧相处', dislikes: '旧雷区', style: '旧风格', persona: '旧性格',
  notes: '手写备注', tags: ['同事'], addresses: { '*': '小明' }, nicknames: {},
  at: 1, hits: 2,
}];

async function boot({
  background,
  memory = null,
  backup = null,
  extraConfig = {},
  profilesEnabled = false,
  journalRows = null,
  fixedNow = null,
  hangModel = false,
  modelReply = '{}',
  remoteFetch = null,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-bg-timer-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const realDateNow = CLOCK;
  const fixed = fixedNow != null;
  if (fixed) Date.now = () => fixedNow;

  const oldFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init = {}) => {
    let body = null;
    try { body = JSON.parse(init.body || '{}'); } catch {}
    const s = String(url);
    if (s.endsWith('/rpc')) {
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
    if (typeof remoteFetch === 'function') return remoteFetch(url, init);
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  };

  const cleanups = [];
  const logs = { info: [], warn: [], error: [], debug: [] };
  const logger = {
    info: (...a) => logs.info.push(a.map(String).join(' ')),
    warn: (...a) => logs.warn.push(a.map(String).join(' ')),
    error: (...a) => logs.error.push(a.map(String).join(' ')),
    debug: (...a) => logs.debug.push(a.map(String).join(' ')),
  };
  const config = {
    server: { port: await freePort() },
    ownerAliases: [OWNER],
    speakUp: { chatId: OWNER },
    roostHost: { url: 'http://127.0.0.1:6999', token: 'test-token', enabled: false },
    memory: { enabled: true, consolidateChat: 'consolidate', ...(memory || {}) },
    profiles: { enabled: profilesEnabled },
    backup: backup || { schedule: { enabled: false, hour: 4 } },
    ...(background !== undefined ? { background } : {}),
    ...extraConfig,
  };
  writeFileSync(join(data, 'config.json'), JSON.stringify(config), 'utf8');
  writeFileSync(join(data, 'profiles.json'), JSON.stringify(defaultProfiles()), 'utf8');
  writeFileSync(join(data, 'memory.json'), JSON.stringify({
    global: [], chats: {}, meta: { global: {}, chats: {} }, personas: {}, authz: {},
  }), 'utf8');

  const rows = journalRows !== null ? journalRows : (fixedNow != null
    ? [
      { id: 'j1', at: fixedNow - 86400_000, chatId: 'g1', sender: 'u1', role: 'user', kind: 'chat', text: '昨天聊了天气' },
      { id: 'j2', at: fixedNow - 86400_000 + 1000, chatId: 'g1', sender: 'u1', role: 'user', kind: 'chat', text: '还聊了猫' },
    ]
    : []);
  if (rows.length) {
    const j = createJournal({ file: join(data, 'journal.sqlite'), log: noop });
    for (const r of rows) j.add(r);
    j.close();
  }

  const routes = new Map();
  const evHandlers = [];
  let modelCalls = 0;
  let cancelCalls = 0;
  let replyNow = modelReply;
  let hangNow = hangModel;
  const pendingResolvers = [];

  const emit = (ev) => {
    for (const h of evHandlers) {
      try { h(agent.session, ev); } catch {}
    }
  };
  const endTurn = (turn, text, kind = 'completed') => {
    emit({
      type: 'assistant/message',
      data: { turn, step: 1, message: { content: [{ type: 'text', text: String(text ?? '') }] } },
    });
    emit({ type: 'turn/end', data: { turn, reason: { kind } } });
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
      emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } });
    },
    async followup(payload) {
      modelCalls += 1;
      if (hangNow) await new Promise((res) => pendingResolvers.push(res));
      const text = typeof replyNow === 'function' ? await replyNow(payload, modelCalls) : replyNow;
      endTurn(1, text ?? '{}');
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
    logger,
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

  // 捕获启动期注册的 after/every 定时器（consolidate 60s / backup 120s / 10min 周期）
  const captured = { after: [], every: [] };
  const realST = globalThis.setTimeout;
  const realSI = globalThis.setInterval;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 60_000 || ms === 120_000) {
      const h = { unref() {}, ref() {} };
      captured.after.push({ ms, fn, h });
      return h;
    }
    return realST(fn, ms, ...args);
  };
  globalThis.setInterval = (fn, ms, ...args) => {
    if (ms === 10 * 60_000) {
      const h = { unref() {}, ref() {} };
      captured.every.push({ ms, fn, h });
      return h;
    }
    return realSI(fn, ms, ...args);
  };
  const host = await import(`../src/host.js?b3a=${Date.now()}-${Math.random()}`);
  try {
    host.apply(ctx);
  } finally {
    globalThis.setTimeout = realST;
    globalThis.setInterval = realSI;
  }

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
  const ledgerRaw = () => {
    if (!existsSync(ledgerFile)) return null;
    return JSON.parse(readFileSync(ledgerFile, 'utf8'));
  };
  const ledgerTasks = () => ledgerRaw()?.tasks || [];
  const ledgerTask = (id) => ledgerTasks().find((t) => t.id === id) || null;
  const fireConsolidate = () => {
    const e = captured.after.find((x) => x.ms === 60_000);
    assert.ok(e, '没捕获到巩固补跑定时器');
    e.fn();
  };
  const fireBackup = () => {
    const e = captured.after.find((x) => x.ms === 120_000);
    assert.ok(e, '没捕获到备份补跑定时器');
    e.fn();
  };

  return {
    dir, data, call,
    post: (path, body, peer) => call(path, { method: 'POST', body, peer }),
    ledgerFile, ledgerRaw, ledgerTasks, ledgerTask,
    logs,
    allLogs: () => [...logs.info, ...logs.warn, ...logs.error],
    fireConsolidate, fireBackup,
    captured,
    sent: () => sent,
    modelCalls: () => modelCalls,
    cancelCalls: () => cancelCalls,
    setReply: (v) => { replyNow = v; },
    setHang: (v) => { hangNow = Boolean(v); },
    releaseHang: () => {
      for (const r of pendingResolvers.splice(0)) { try { r(); } catch {} }
    },
    backups: () => {
      const bdir = join(data, 'backups');
      try { return readdirSync(bdir).filter((n) => n.endsWith('.zip')); } catch { return []; }
    },
    done: () => {
      try { for (const r of pendingResolvers.splice(0)) { try { r(); } catch {} } } catch {}
      for (const c of cleanups) { try { c(); } catch {} }
      globalThis.fetch = oldFetch;
      if (fixed) Date.now = realDateNow;
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    },
  };
}

/* ------------------------------------------------------------------ *
 * T1/T2 开关与 kind 双条件矩阵：不满足 → 原同步路径且不建台账
 * ------------------------------------------------------------------ */

test('T1 enabled=false：即使 kinds 含两项，巩固/备份仍走原同步路径且不建台账', async () => {
  const b = await boot({
    fixedNow: FIXED,
    background: { enabled: false, kinds: ['consolidate', 'backup', 'mind-refresh'] },
    backup: { schedule: { enabled: true, hour: 0, keep: 7 }, remote: { kind: '' } },
  });
  try {
    b.fireConsolidate();
    await waitFor(() => b.allLogs().some((m) => m.includes(`巩固定时器：开始处理 ${YDAY}`)), 5000, '同步巩固开始日志');
    await waitFor(() => b.allLogs().some((m) => m.includes(`巩固 ${YDAY} 完成`)), 5000, '同步巩固完成日志');
    b.fireBackup();
    await waitFor(() => b.allLogs().some((m) => m.includes('定时备份完成：')), 5000, '同步备份完成日志');
    assert.equal(existsSync(b.ledgerFile), false, 'enabled=false 不创建后台台账');
    assert.equal(b.ledgerTasks().length, 0);
    assert.ok(b.backups().length >= 1, '同步备份仍落盘 zip');
    assert.equal(b.logs.warn.some((m) => m.includes('入队失败')), false);
  } finally { b.done(); }
});

test('T2 enabled=true 但 kinds 不含两项：仍走原同步路径（不因开关单独翻正）', async () => {
  const b = await boot({
    fixedNow: FIXED,
    background: { enabled: true, kinds: ['mind-refresh'] },
    backup: { schedule: { enabled: true, hour: 0, keep: 7 }, remote: { kind: '' } },
  });
  try {
    assert.deepEqual(b.captured.after.filter((x) => x.ms === 60_000).length >= 1, true);
    b.fireConsolidate();
    await waitFor(() => b.allLogs().some((m) => m.includes(`巩固定时器：开始处理 ${YDAY}`)), 5000, '同步巩固开始日志');
    await waitFor(() => b.allLogs().some((m) => m.includes(`巩固 ${YDAY} 完成`)), 5000, '同步巩固完成日志');
    b.fireBackup();
    await waitFor(() => b.allLogs().some((m) => m.includes('定时备份完成：')), 5000, '同步备份完成日志');
    assert.equal(existsSync(b.ledgerFile), false, 'kinds 不含 → 不建台账');
    assert.equal(b.ledgerTasks().length, 0);
  } finally { b.done(); }
});

/* ------------------------------------------------------------------ *
 * T3/T4 单项开启交叉：开 consolidate 不影响 backup，反之亦然
 * ------------------------------------------------------------------ */

test('T3 只开 consolidate：巩固入队为后台任务，备份仍同步', async () => {
  const b = await boot({
    fixedNow: FIXED,
    background: { enabled: true, kinds: ['consolidate'] },
    backup: { schedule: { enabled: true, hour: 0, keep: 7 }, remote: { kind: '' } },
  });
  try {
    b.fireConsolidate();
    await waitFor(() => b.ledgerTasks().some((t) => t.kind === 'consolidate' && t.status === 'done'), 6000, '巩固任务完成');
    b.fireBackup();
    await waitFor(() => b.allLogs().some((m) => m.includes('定时备份完成：')), 5000, '备份同步完成');
    const kinds = b.ledgerTasks().map((t) => t.kind);
    assert.deepEqual(kinds, ['consolidate'], '备份未入队');
    assert.equal(b.logs.info.some((m) => m.includes('巩固定时器：开始处理')), false, '巩固未走同步路径');
    assert.ok(b.backups().length >= 1, '备份仍落盘');
  } finally { b.done(); }
});

test('T4 只开 backup：备份入队为后台任务，巩固仍同步', async () => {
  const b = await boot({
    fixedNow: FIXED,
    background: { enabled: true, kinds: ['backup'] },
    backup: { schedule: { enabled: true, hour: 0, keep: 7 }, remote: { kind: '' } },
  });
  try {
    b.fireBackup();
    await waitFor(() => b.ledgerTasks().some((t) => t.kind === 'backup' && t.status === 'done'), 6000, '备份任务完成');
    b.fireConsolidate();
    await waitFor(() => b.allLogs().some((m) => m.includes(`巩固定时器：开始处理 ${YDAY}`)), 5000, '巩固同步开始');
    await waitFor(() => b.allLogs().some((m) => m.includes(`巩固 ${YDAY} 完成`)), 5000, '巩固同步完成');
    assert.deepEqual(b.ledgerTasks().map((t) => t.kind), ['backup'], '巩固未入队');
  } finally { b.done(); }
});

/* ------------------------------------------------------------------ *
 * T5 consolidate 入队参数 + run 闭包成功行为（日志 / reviewStore / dream / summary）
 * ------------------------------------------------------------------ */

test('T5 consolidate 入队参数与 run 闭包：完成日志、reviewStore.lastConsolidate、dream、摘要不含正文', async () => {
  const b = await boot({
    fixedNow: FIXED,
    background: { enabled: true, kinds: ['consolidate'] },
    memory: { dream: { enabled: true } },
  });
  try {
    b.fireConsolidate();
    await waitFor(() => b.ledgerTasks().some((t) => t.kind === 'consolidate' && t.status === 'done'), 8000, '巩固任务完成');
    const t = b.ledgerTasks().find((x) => x.kind === 'consolidate');
    assert.equal(t.kind, 'consolidate');
    assert.equal(t.label, '每日记忆巩固');
    assert.equal(t.origin, 'timer');
    assert.deepEqual(t.params, { day: YDAY });
    assert.equal(t.dedupeKey, `consolidate:${YDAY}`);
    assert.deepEqual(t.owner, { peer: 'owner' });
    assert.equal(t.result.ok, true);
    assert.match(t.result.summary, new RegExp(`巩固 ${YDAY} 完成`));
    assert.ok(t.result.summary.length <= 360, '摘要 ≤360 字');
    assert.equal(t.result.summary.includes('昨天聊了天气'), false, '摘要不含日记正文');

    assert.ok(b.logs.info.some((m) => m.includes(`巩固 ${YDAY} 完成：`)), '成功日志走原格式');
    const stateFile = join(b.data, 'memory-review-state.json');
    await waitFor(() => existsSync(stateFile), 3000, 'review 状态文件');
    const st = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(st.lastConsolidate?.day, YDAY, 'reviewOn 时写 lastConsolidate');
    assert.ok(Number(st.lastConsolidate?.at) > 0);

    const dreamFile = join(b.data, 'dreams', `${YDAY}.md`);
    await waitFor(() => existsSync(dreamFile), 5000, '做梦文件');
    assert.ok(b.logs.info.some((m) => m.includes(`做梦 ${YDAY}`)), '做梦分支执行');
  } finally { b.done(); }
});

/* ------------------------------------------------------------------ *
 * T6 同 key 活跃任务去重（重复 tick 不新建）
 * ------------------------------------------------------------------ */

test('T6 重复 tick 去重：同 key 活跃任务不新建，完成后仍只有一条', async () => {
  const b = await boot({
    fixedNow: FIXED,
    background: { enabled: true, kinds: ['consolidate'] },
    hangModel: true,
  });
  try {
    b.fireConsolidate();
    await waitFor(() => b.ledgerTasks().some((t) => t.kind === 'consolidate' && t.status === 'running'), 6000, '首个任务 running');
    const first = b.ledgerTasks().find((t) => t.kind === 'consolidate');
    b.fireConsolidate();
    b.fireConsolidate();
    await tick(250);
    const list = b.ledgerTasks().filter((t) => t.kind === 'consolidate');
    assert.equal(list.length, 1, '同 key 活跃任务重复 tick 不新建');
    assert.equal(list[0].id, first.id);
    assert.equal(list[0].dedupeKey, `consolidate:${YDAY}`);

    b.setHang(false);
    b.releaseHang();
    await waitFor(() => b.ledgerTask(first.id)?.status === 'done', 8000, '首个任务完成');
    assert.equal(b.ledgerTasks().filter((t) => t.kind === 'consolidate').length, 1, '去重 tick 不补建任务');
  } finally { b.done(); }
});

/* ------------------------------------------------------------------ *
 * T7 入队失败回退同步路径并 warn（queue_full）
 * ------------------------------------------------------------------ */

test('T7 queue_full 入队失败：回退同步路径并 warn，不丢当次备份', async () => {
  const b = await boot({
    background: { enabled: true, kinds: ['consolidate', 'backup', 'mind-refresh'], queueMax: 1 },
    memory: { mindModel: { modelRefresh: true } },
    backup: { schedule: { enabled: true, hour: 0, keep: 7 }, remote: { kind: '' } },
    hangModel: true,
  });
  try {
    const r = await b.post('/roost/api/quick', { viaExt: '@panel', op: 'mind.refresh', arg: { id: 'default' } });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    await waitFor(() => b.ledgerTasks().some((t) => t.kind === 'mind-refresh' && t.status === 'running'), 6000, '占位任务 running');

    b.fireBackup();
    await waitFor(() => b.allLogs().some((m) => m.includes('定时备份完成：')), 6000, '回退同步备份完成');
    const warns = b.logs.warn.join('\n');
    assert.match(warns, /定时备份入队失败，回退同步执行/, '回退时记 warn');
    assert.match(warns, /后台任务队列已满|queue_full/, 'warn 带队列满原因');
    assert.equal(b.ledgerTasks().some((t) => t.kind === 'backup'), false, '队列满的这次不新建 backup 任务');
    assert.ok(b.backups().length >= 1, '回退同步路径真的生成了备份');
    b.setHang(false);
    b.releaseHang();
  } finally { b.done(); }
});

/* ------------------------------------------------------------------ *
 * T8 consolidate r.ok=false：失败码与 reason、失败回执
 * ------------------------------------------------------------------ */

test('T8 consolidate 失败：r.ok=false 映射 internal 与 r.reason，终态 failed 且发失败回执', async () => {
  const b = await boot({
    fixedNow: FIXED,
    background: { enabled: true, kinds: ['consolidate'] },
    hangModel: true,
  });
  try {
    // 先通过面板手动触发一个卡在模型上的巩固，使内部 running=true
    const panelRun = b.post('/roost/api/consolidate', { day: YDAY }).catch(() => null);
    await waitFor(() => b.modelCalls() >= 1, 6000, '面板巩固进入模型调用');
    b.fireConsolidate();
    await waitFor(() => b.ledgerTasks().some((t) => t.kind === 'consolidate' && t.status === 'failed'), 8000, '后台巩固失败终态');
    const t = b.ledgerTasks().find((x) => x.kind === 'consolidate');
    assert.equal(t.status, 'failed');
    assert.equal(t.error?.code, 'internal');
    assert.match(String(t.error?.message || ''), /上一次巩固还没跑完/);
    assert.ok(b.logs.warn.some((m) => m.includes(`巩固 ${YDAY} 没跑成：上一次巩固还没跑完`)), '失败日志带 reason');
    await waitFor(() => b.sent().some((p) => String(p.content || '').includes('失败')), 4000, '失败回执');
    assert.equal(b.sent().some((p) => String(p.content || '').includes('【后台任务】每日记忆巩固 失败')), true);
    b.setHang(false);
    b.releaseHang();
    await panelRun;
  } finally { b.done(); }
});

/* ------------------------------------------------------------------ *
 * T9 backup 失败 + 同 key 终态后可重试
 * ------------------------------------------------------------------ */

test('T9 backup 失败：错误码 internal、warn 原因；终态后同 key 可重试且新建任务', async () => {
  const b = await boot({
    background: { enabled: true, kinds: ['backup'] },
    backup: { schedule: { enabled: true, hour: 0, keep: 7 }, remote: { kind: '' } },
  });
  try {
    // 删掉 config.json 让 createBackup 必然失败（不生成新备份 → lastAt 仍 0 → 同 key）
    rmSync(join(b.data, 'config.json'));
    b.fireBackup();
    await waitFor(() => b.ledgerTasks().some((t) => t.kind === 'backup' && t.status === 'failed'), 6000, '首个备份失败');
    const first = b.ledgerTasks().find((t) => t.kind === 'backup');
    assert.equal(first.error?.code, 'internal');
    assert.match(String(first.error?.message || ''), /config\.json/);
    assert.equal(first.dedupeKey, 'backup:0');
    assert.deepEqual(first.params, { push: true });
    assert.ok(b.logs.warn.some((m) => m.includes('定时备份失败：')), '失败走原 warn 文案');

    b.fireBackup();
    await waitFor(() => b.ledgerTasks().filter((t) => t.kind === 'backup').length === 2, 6000, '同 key 重试新建任务');
    const two = b.ledgerTasks().filter((t) => t.kind === 'backup');
    assert.notEqual(two[1].id, first.id, '终态后同 key 可重试');
    assert.equal(two[1].dedupeKey, 'backup:0');
    await waitFor(() => b.ledgerTask(two[1].id)?.status === 'failed', 6000, '第二个备份失败终态');
  } finally { b.done(); }
});

/* ------------------------------------------------------------------ *
 * T10 backup 成功：参数、日志、回执口径（notifyOnDone → 主人 c2c）
 * ------------------------------------------------------------------ */

test('T10 backup 成功：入队参数、完成日志、回执只发主人 c2c 恰一次', async () => {
  const b = await boot({
    background: { enabled: true, kinds: ['backup'], notifyTimer: 'all' },
    backup: { schedule: { enabled: true, hour: 0, keep: 7 }, remote: { kind: '' } },
  });
  try {
    b.fireBackup();
    await waitFor(() => b.ledgerTasks().some((t) => t.kind === 'backup' && t.status === 'done'), 8000, '备份任务完成');
    const t = b.ledgerTasks().find((x) => x.kind === 'backup');
    assert.equal(t.kind, 'backup');
    assert.equal(t.label, '定时备份');
    assert.equal(t.origin, 'timer');
    assert.deepEqual(t.params, { push: true });
    assert.equal(t.dedupeKey, 'backup:0');
    assert.deepEqual(t.owner, { peer: 'owner' });
    assert.equal(t.result.ok, true);
    assert.match(t.result.summary, /定时备份完成：dsh-roost-backup-/);
    assert.ok(b.logs.info.some((m) => m.includes('定时备份完成：')), '成功日志沿原文案');
    assert.ok(b.backups().length >= 1, '备份 zip 落盘');

    await waitFor(() => b.ledgerTask(t.id)?.notify?.state === 'sent', 6000, '回执已发');
    const sends = b.sent();
    assert.equal(sends.length, 1, '恰一条回执');
    assert.equal(sends[0].chatId, OWNER);
    assert.equal(sends[0].kind, 'c2c');
    assert.match(sends[0].content, /【后台任务】定时备份 已完成/);
    assert.ok(sends[0].content.includes(t.id));
    await tick(60);
    assert.equal(b.sent().length, 1, '不重复发');
  } finally { b.done(); }
});

test('T10b backup 成功（默认 notifyTimer）：定时任务成功终态不回执，notify skipped 且无发送', async () => {
  const b = await boot({
    background: { enabled: true, kinds: ['backup'] },
    backup: { schedule: { enabled: true, hour: 0, keep: 7 }, remote: { kind: '' } },
  });
  try {
    b.fireBackup();
    await waitFor(() => b.ledgerTasks().some((t) => t.kind === 'backup' && t.status === 'done'), 8000, '备份任务完成');
    const t = b.ledgerTasks().find((x) => x.kind === 'backup');
    assert.equal(t.origin, 'timer');
    await waitFor(() => b.ledgerTask(t.id)?.notify?.state === 'skipped', 6000, '默认成功回执静默');
    await tick(60);
    assert.equal(b.sent().length, 0, '定时成功不发主人 c2c');
    assert.equal(b.ledgerTask(t.id).notify.attemptId, undefined, '未认领、未写 inflight');
  } finally { b.done(); }
});

/* ------------------------------------------------------------------ *
 * T11 云推日志（成功 / 失败）
 * ------------------------------------------------------------------ */

test('T11 backup 云推日志：成功带已推、失败带没推成原因', async () => {
  const remoteCfg = {
    schedule: { enabled: true, hour: 0, keep: 7 },
    remote: {
      kind: 'webdav',
      passphrase: 'secret-pass',
      webdav: { url: 'https://dav.example/root', user: 'u', pass: 'p' },
    },
  };
  const bOk = await boot({
    background: { enabled: true, kinds: ['backup'] },
    backup: remoteCfg,
    remoteFetch: async () => ({ ok: true, status: 201 }),
  });
  try {
    bOk.fireBackup();
    await waitFor(() => bOk.ledgerTasks().some((t) => t.kind === 'backup' && t.status === 'done'), 8000, '云推成功备份完成');
    assert.ok(bOk.logs.info.some((m) => /定时备份完成：.*，云备份已推/.test(m)), '成功带云备份已推');
    const tOk = bOk.ledgerTasks().find((x) => x.kind === 'backup');
    assert.match(tOk.result.summary, /云备份已推/);
  } finally { bOk.done(); }

  const bFail = await boot({
    background: { enabled: true, kinds: ['backup'] },
    backup: remoteCfg,
    remoteFetch: async () => ({ ok: false, status: 502 }),
  });
  try {
    bFail.fireBackup();
    await waitFor(() => bFail.ledgerTasks().some((t) => t.kind === 'backup' && t.status === 'done'), 8000, '云推失败备份仍完成');
    assert.ok(bFail.logs.info.some((m) => /定时备份完成：.*，但云备份没推成（upstream:/.test(m)), '失败日志带云推原因');
    const tFail = bFail.ledgerTasks().find((x) => x.kind === 'backup');
    assert.match(tFail.result.summary, /云备份没推成（upstream）/);
  } finally { bFail.done(); }
});

/* ------------------------------------------------------------------ *
 * T12 取消 / abort
 * ------------------------------------------------------------------ */

test('T12 取消运行中巩固：cancel 路由生效、任务终态 cancelled 且不回退同步；源码有 aborted 处理', async () => {
  const b = await boot({
    fixedNow: FIXED,
    background: { enabled: true, kinds: ['consolidate'] },
    hangModel: true,
  });
  try {
    b.fireConsolidate();
    await waitFor(() => b.ledgerTasks().some((t) => t.kind === 'consolidate' && t.status === 'running'), 6000, '巩固 running');
    const t = b.ledgerTasks().find((x) => x.kind === 'consolidate');
    const r = await b.post('/roost/api/background/tasks/cancel', { id: t.id });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    await tick(30);
    assert.equal(b.ledgerTask(t.id)?.status, 'running', 'cancel 后等生产方确认，不先标终态');
    b.setHang(false);
    b.releaseHang();
    await waitFor(() => ['cancelled', 'failed'].includes(b.ledgerTask(t.id)?.status), 8000, '取消进入终态');
    assert.equal(b.ledgerTask(t.id)?.status, 'cancelled');
    assert.equal(b.logs.info.some((m) => m.includes('巩固定时器：开始处理')), false, '取消不回退同步路径');
  } finally { b.done(); }

  // 源码契约：两个 run 闭包均有 signal?.aborted 检查与 aborted 错误码
  const cIdx = HOST_JS.indexOf("kinds.includes('consolidate')");
  const bIdx = HOST_JS.indexOf("kinds.includes('backup')");
  assert.ok(cIdx > 0 && bIdx > 0, '两个 kinds 判据应在构建产物中');
  const cBlock = HOST_JS.slice(cIdx, bIdx);
  const bBlock = HOST_JS.slice(bIdx, bIdx + 4500);
  for (const [name, block] of [['consolidate', cBlock], ['backup', bBlock]]) {
    assert.match(block, /signal\?\.aborted/, `${name} 闭包要查 signal.aborted`);
    assert.match(block, /code: 'aborted'/, `${name} 闭包要抛 aborted 错误码`);
  }
});

/* ------------------------------------------------------------------ *
 * T13 源码契约：开关判据 / 失败映射 / 回退 warn / 默认 kinds 不含两项
 * ------------------------------------------------------------------ */

test('T13 源码契约：双条件判据、失败映射、回退 warn、默认 kinds 不含两项', () => {
  const cStart = HOST_JS.indexOf("backgroundSettings(cfg.background).kinds.includes('consolidate')");
  const bStart = HOST_JS.indexOf("backgroundSettings(cfg.background).kinds.includes('backup')");
  assert.ok(cStart > 0 && bStart > cStart, '两段开关判据应在构建产物中');
  const consolidateBlock = HOST_JS.slice(cStart, bStart);
  assert.match(consolidateBlock, /cfg\.background\?\.enabled === true/);
  assert.match(consolidateBlock, /backgroundSettings\(cfg\.background\)\.kinds\.includes\('consolidate'\)/);
  assert.match(consolidateBlock, /kind: 'consolidate'/);
  assert.match(consolidateBlock, /label: '每日记忆巩固'/);
  assert.match(consolidateBlock, /origin: 'timer'/);
  assert.match(consolidateBlock, /owner: \{ peer: 'owner' \}/);
  assert.match(consolidateBlock, /dedupeKeyOf\(\{ kind: 'consolidate', day \}\)/);
  assert.match(consolidateBlock, /params: \{ day \}/);
  assert.match(consolidateBlock, /reviewStore\.save/);
  assert.match(consolidateBlock, /dream\.run\(\{ day \}\)/);
  assert.ok(consolidateBlock.includes("'model'"), '失败映射含 model');
  assert.ok(consolidateBlock.includes("'aborted'"), '失败映射含 aborted');
  assert.ok(consolidateBlock.includes("'internal'"), '失败映射含 internal');
  assert.match(consolidateBlock, /入队失败，回退同步执行/);
  assert.match(consolidateBlock, /submitted\.deduped\)\s*return/);

  const backupBlock = HOST_JS.slice(bStart, bStart + 4500);
  assert.match(backupBlock, /backgroundSettings\(cfg\.background\)\.kinds\.includes\('backup'\)/);
  assert.match(backupBlock, /kind: 'backup'/);
  assert.match(backupBlock, /label: '定时备份'/);
  assert.match(backupBlock, /origin: 'timer'/);
  assert.match(backupBlock, /dedupeKeyOf\(\{ kind: 'backup', key: backupKey \}\)/);
  assert.match(backupBlock, /params: \{ push: true \}/);
  assert.match(backupBlock, /runBackup\(\{ push: true \}\)/);
  assert.match(backupBlock, /定时备份完成：/);
  assert.match(backupBlock, /定时备份失败：/);
  assert.match(backupBlock, /入队失败，回退同步执行/);
  assert.match(backupBlock, /submitted\.deduped\)\s*return/);

  // 默认配置不含 consolidate / backup（产物 config/bg-tasks 实读）
  assert.ok(BG_KINDS.includes('consolidate') && BG_KINDS.includes('backup'), 'BG_KINDS 已含两项');
  assert.deepEqual(BG_DEFAULT_KINDS, ['profile-rebuild', 'gist-impression', 'mind-refresh'], 'BG_DEFAULT_KINDS 未改');
  assert.deepEqual(DEFAULTS.background.kinds, BG_DEFAULT_KINDS, '默认 background.kinds 仍取 BG_DEFAULT_KINDS');
  assert.equal(DEFAULTS.background.enabled, false, '默认仍关');
  const norm = backgroundSettings({ enabled: true });
  assert.equal(norm.kinds.includes('consolidate'), false);
  assert.equal(norm.kinds.includes('backup'), false);
  assert.equal(backgroundSettings({ enabled: true, kinds: ['consolidate', 'backup'] }).kinds.includes('backup'), true);
  /** 206（F2 B3b）已实现 DSH jobs 桥接，但默认关：本线（B3a）不因它改变 timer 判据 */
  assert.equal(DEFAULTS.background.dshJobs, false, 'DSH jobs 桥接默认关（206 引入）');
});

/* ------------------------------------------------------------------ *
 * T14 文档 / 版本 / RELEASE_NOTES
 * ------------------------------------------------------------------ */

test('T14 文档补开关说明；版本为 1.5.4、RELEASE_NOTES 未写 B3a 草稿', () => {
  assert.equal(pkg.version, '1.5.4', '发版后版本应为 1.5.4');
  const manual = readRepo('docs/USER-MANUAL.md');
  assert.match(manual, /后台任务台账（定时巩固 \/ 定时备份）/);
  assert.match(manual, /background\.enabled/);
  assert.match(manual, /background\.kinds/);
  assert.match(manual, /'consolidate'/);
  assert.match(manual, /'backup'/);
  assert.match(manual, /默认 `false`|默认.*false/);
  assert.match(manual, /回退为同步执行|回退同步/);
  const notes = readRepo('RELEASE_NOTES.md');
  assert.ok(notes.startsWith('## v1.5.4'), 'RELEASE_NOTES.md 顶部应为 v1.5.4');
  assert.equal(notes.includes('B3a'), false, 'RELEASE_NOTES.md 未写 B3a 草稿（发版统一写 1.5.4）');
});

/* ------------------------------------------------------------------ *
 * T15 路由数基线（189 U61 新增 2 → 291；203 U14 新增 /media-cache/status 与 /media-cache/clear → 293；204 新增 /memes/lookup → 294；205 新增 /image-refs/rehydrate → 295；014 删 3 条 /review/* → 292）
 * ------------------------------------------------------------------ */

test('T15 无新路由：dry-run 注册路由数为 292（014 删 /review/log、/review/release、/review/clear）', () => {
  const r = spawnSync(process.execPath, [join('scripts', 'dry-run.mjs')], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(r.status, 0, `dry-run 应成功：${r.stderr || r.stdout}`);
  assert.match(String(r.stdout), /注册了 292 条路由/);
});

/* ------------------------------------------------------------------ *
 * T16 consolidate 入队失败回退同步（与 backup 同一回退口径）
 * ------------------------------------------------------------------ */

test('T16 consolidate 入队失败（queue_full）：同样回退同步并 warn，不丢当日巩固', async () => {
  const b = await boot({
    fixedNow: FIXED,
    background: { enabled: true, kinds: ['consolidate', 'backup'], queueMax: 1 },
    backup: {
      schedule: { enabled: true, hour: 0, keep: 7 },
      remote: {
        kind: 'webdav',
        passphrase: 'secret-pass',
        webdav: { url: 'https://dav.example/root', user: 'u', pass: 'p' },
      },
    },
    // 用永不返回的云推占住唯一并发位（不占模型会话，回退的同步巩固可正常跑完）
    remoteFetch: async () => new Promise(() => {}),
  });
  try {
    b.fireBackup();
    await waitFor(() => b.ledgerTasks().some((t) => t.kind === 'backup' && t.status === 'running'), 6000, '占位备份 running');
    b.fireConsolidate();
    await waitFor(() => b.logs.warn.some((m) => m.includes('巩固定时任务入队失败，回退同步执行')), 5000, '巩固回退 warn');
    await waitFor(() => b.logs.info.some((m) => m.includes(`巩固定时器：开始处理 ${YDAY}`)), 5000, '同步巩固开始');
    await waitFor(() => b.logs.info.some((m) => m.includes(`巩固 ${YDAY} 完成`)), 8000, '同步巩固完成');
    assert.equal(b.ledgerTasks().some((t) => t.kind === 'consolidate'), false, '队列满的这次不新建 consolidate 任务');
    assert.equal(b.logs.warn.some((m) => m.includes('后台任务队列已满')), true, 'warn 带队列满原因');
  } finally { b.done(); }
});
