/**
 * 170 · 统一异步任务与子智能体委派 B2：host 接线 / 子 preset / 强制委派 / 降级测试。
 *
 * 行为类：真 boot host（假 ctx / 假 subagents / 假 fetch），验默认关零行为、
 * enabled 启动恢复不重跑、pending 补通知走 review 轮、teardown 清理。
 * 结构类：对 ts-src/host.ts 去注释切片断言（与 interrupt-wiring 同法），验
 * handleTurn 强制委派分支、review 轮门、finally/dispose、restrictTurnTools 协同；
 * 纯逻辑验 planForcedMainDeny / keepReadOnly / 判定矩阵；preset 文本断言。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolScope } from './d2-tool-scope.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { createJournal } from '../src/journal.js';
import { createSessions } from '../src/sessions.js';
import {
  planForcedMainDeny,
  isMainAllowedTool,
  isForcedDelegationActive,
  canDelegateActor,
  resolveTaskScope,
  READ_ONLY_KEEP,
} from '../src/delegation-tool.js';
import { createTask } from '../src/delegation-model.js';
import { freePort } from './free-port-helper.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const readSrc = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const HOST_TS = readSrc('ts-src/host.ts');
const HOST = ts.transpileModule(HOST_TS, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: true },
}).outputText;

function between(src, a, b, label = '') {
  const at = src.indexOf(a);
  assert.ok(at >= 0, `${label}找不到起始锚点：${a}`);
  const end = src.indexOf(b, at + a.length);
  assert.ok(end > at, `${label}找不到结束锚点：${b}`);
  return src.slice(at, end);
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 5000, label = '条件') {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor 超时：${label}`);
    await tick(10);
  }
}

function freshDir() {
  return mkdtempSync(join(tmpdir(), 'roost-deleg-wire-'));
}

function makeSubagents() {
  const calls = { start: [], interrupt: [], dispose: [], cancel: [] };
  const sub = {
    getProvider: () => ({ continuable: true }),
    startActivation: (spec) => {
      calls.start.push(spec);
      let resolveResult;
      const result = new Promise((res) => { resolveResult = res; });
      return {
        childId: spec.childId,
        id: 'act',
        agent: { steer: async () => {} },
        result,
        dispose: async () => { calls.dispose.push(spec.childId); },
        resolve: resolveResult,
      };
    },
    interrupt: (child, why) => calls.interrupt.push({ child, why }),
  };
  return { sub, calls };
}

async function boot({
  config = {},
  tasks = null,
  sessionsMap = null,
  subagents = undefined,
  modelReply = '好的，已经处理完了。',
  journalRows = [],
} = {}) {
  const dir = freshDir();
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
        return { ok: true, status: 200, json: async () => ({ ok: true, data: { id: 'm1', pending: false, requestId: body.params?.requestId || '' } }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  };
  const cleanups = [];
  const routes = new Map();
  const evHandlers = [];
  const getCalls = [];
  const restrictCalls = [];
  const registeredTools = [];
  const modelTools = [];
  const followups = [];
  const sg = subagents === null ? null : (subagents || makeSubagents().sub);
  let modelCalls = 0;

  const pool = [
    'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash', 'pwsh',
    'web_search', 'web_fetch', 'mcp__bili__search', 'autotelic_run_python',
    'subagent', 'subagent_fork',
    'qq_send', 'qq_close', 'qq_send_file', 'memory_search', 'memory_note', 'roost_task',
  ];
  const agent = {
    id: 'a-main',
    session: { id: 's-main' },
    model: { current: () => ({ provider: 'stub', model: 'stub-model' }) },
    ctx: {
      systemPrompt: { context: () => () => {} },
      ...toolScope(pool, {
        onRestrict: arg => restrictCalls.push(arg),
        onRegister: def => registeredTools.push(def?.name || def),
      }),
    },
    async followup(payload) {
      modelCalls += 1;
      modelTools.push(agent.ctx.tools.getAll(agent).map(t => t.name));
      followups.push(payload);
      const text = typeof modelReply === 'function' ? await modelReply(payload) : modelReply;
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
      return { ok: true };
    },
  };
  const svc = {
    create: async () => ({ workspace: { workspaceId: 'w1' }, sessionId: 's-new' }),
    rename: async () => {},
    selectModel: async () => {},
    resolveAgent: async () => agent,
    projections: async () => ({ tokenUsage: { uncachedInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5 } }),
    get: () => null,
    list: () => [{ id: 'w1' }],
  };
  const ctx = {
    agents: { get: () => agent, list: () => [agent], create: async () => agent },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: () => () => {} },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return () => {}; } },
    config: {},
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    effect: (cb, label) => {
      if (String(label).includes('收消息服务')) return () => {};
      const off = typeof cb === 'function' ? cb() : null;
      if (typeof off === 'function') cleanups.push(off);
      return () => {};
    },
    on: (ev, fn) => {
      if (ev === 'session/event' && typeof fn === 'function') evHandlers.push(fn);
      return () => {};
    },
    get: (name) => {
      getCalls.push(name);
      if (name === 'subagents') return sg;
      if (name === 'sessionController' || name === 'workspaceController') return svc;
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'stub', model: 'stub-model' }) };
      return null;
    },
    dataDir: data,
    dir,
  };

  const cfg = {
    server: { port: await freePort() },
    ownerAliases: ['owner1'],
    speakUp: { chatId: 'owner1' },
    roostHost: { url: 'http://127.0.0.1:6999', token: 'test-token', enabled: false },
    memory: { enabled: true, consolidateChat: 'consolidate' },
    review: { enabled: false },
    ...config,
  };
  writeFileSync(join(data, 'config.json'), JSON.stringify(cfg), 'utf8');
  if (sessionsMap) {
    const s = createSessions({ dataDir: data, log: () => {} });
    for (const [room, sid, kind] of sessionsMap) s.set(room, sid, { preset: kind === 'group' ? 'roost-social' : 'roost-private', title: room, kind });
  }
  if (tasks) {
    mkdirSync(join(data, 'delegation'), { recursive: true });
    writeFileSync(join(data, 'delegation', 'tasks.json'), JSON.stringify({
      v: 1, scope: { platform: 'qq', botId: '', selfId: '' }, seq: 1, updatedAt: Date.now(), tasks,
    }), 'utf8');
  }
  if (journalRows.length) {
    const j = createJournal({ file: join(data, 'journal.sqlite'), log: () => {} });
    for (const r of journalRows) j.add(r);
    j.close();
  }

  const host = await import(`../src/host.js?dw=${Date.now()}-${Math.random()}`);
  host.apply(ctx);
  const tasksFile = join(data, 'delegation', 'tasks.json');
  return {
    dir, data, routes, host, getCalls, restrictCalls, registeredTools, modelTools, followups, sent, agent, cfg,
    tasksFile,
    ledger: () => (existsSync(tasksFile) ? JSON.parse(readFileSync(tasksFile, 'utf8')) : null),
    modelCalls: () => modelCalls,
    cleanup: () => {
      for (const c of cleanups) { try { c(); } catch {} }
      globalThis.fetch = oldFetch;
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

/* ------------------------------------------------------------------ */
/* W1 默认关零行为                                                       */
/* ------------------------------------------------------------------ */

test('W1 显式关：不建 delegation 目录/台账、不探测 subagents、不注册任务工具、无委派路由', async () => {
  // B3b 默认已翻正；这里显式关，保留「关闭时零行为」的测试价值
  const b = await boot({ config: { chat: { subagent: { enabled: false } } } });
  try {
    assert.equal(existsSync(join(b.data, 'delegation')), false, '关闭时不建目录');
    assert.equal(existsSync(b.tasksFile), false, '关闭时不建台账');
    assert.equal(b.getCalls.includes('subagents'), false, '关闭时不访问 ctx.get("subagents")');
    assert.equal(b.registeredTools.includes('roost_task'), false, '关闭时不注册任务工具');
    // /tasks 是静态注册的只读摘要路由（关时返回空，见 delegation-b3b.test.js），不算委派副作用
    assert.ok([...b.routes.keys()].includes('/roost/api/tasks'), '/tasks 只读路由静态存在');
    assert.equal([...b.routes.keys()].some((p) => /delegation/i.test(p)), false, '无委派路由');
  } finally { b.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* W2 启动恢复：不重跑、状态落盘                                         */
/* ------------------------------------------------------------------ */

test('W2 enabled 启动恢复：starting/running→interrupted、sending→done、不调 startActivation、不重跑', async () => {
  const t0 = Date.now() - 60_000;
  const base = { kind: 'subagent', room: 'owner1', sid: 's-main', user: 'owner1', login: '', botId: '', platform: 'qq', now: t0 };
  const mkTask = (over) => {
    const t = createTask({ ...base, ...over });
    t.bucket = 'owner'; t.chatKind = 'c2c'; t.sessionKey = 'owner1';
    return t;
  };
  const starting = mkTask({ id: 'a00000000001', child: 'child-a', goal: '启动中' });
  const running = mkTask({ id: 'a00000000002', child: 'child-b', goal: '运行中' });
  const sending = mkTask({ id: 'a00000000003', child: 'child-c', goal: '发送中' });
  sending.state = 'completed'; sending.endedAt = t0 + 5; sending.notice = { state: 'sending', attempts: 1, claimedAt: t0 + 6, lastError: '' };
  const pending = mkTask({ id: 'a00000000004', child: 'child-d', goal: '待通知' });
  pending.state = 'failed'; pending.endedAt = t0 + 7; pending.notice = { state: 'pending', attempts: 0, claimedAt: 0, lastError: '' };
  const made = makeSubagents();
  const b = await boot({
    config: { chat: { subagent: { enabled: true } } },
    tasks: [starting, running, sending, pending],
    subagents: made.sub,
    sessionsMap: [['owner1', 's-main', 'c2c']],
  });
  try {
    assert.equal(made.calls.start.length, 0, '启动恢复不重跑');
    assert.equal(made.calls.interrupt.length, 2, '两个 active 恢复补 interrupt');
    const rows = Object.fromEntries(b.ledger().tasks.map((t) => [t.id, t]));
    assert.equal(rows.a00000000001.state, 'interrupted');
    assert.equal(rows.a00000000001.error.code, 'INTERRUPTED_RESTART');
    assert.match(rows.a00000000001.result, /未自动重跑/);
    assert.equal(rows.a00000000002.state, 'interrupted');
    assert.equal(rows.a00000000003.notice.state, 'done', 'sending→done 不重投');
    assert.equal(rows.a00000000004.state, 'failed', '终态保持');
    assert.equal(rows.a00000000004.notice.state === 'pending' || rows.a00000000004.notice.state === 'sending' || rows.a00000000004.notice.state === 'done', true, 'pending 按状态机补通知');
    await waitFor(() => {
      const cur = b.ledger()?.tasks.find((t) => t.id === 'a00000000004');
      return cur && cur.notice.state === 'done';
    }, 5000, 'pending 恢复补通知完成');
    assert.equal(made.calls.start.length, 0, '补通知过程也不重跑');
  } finally { b.cleanup(); }
});

test('W3 enabled 无台账：apply 后不提前创建 tasks.json；teardown 不抛且清定时器', async () => {
  const b = await boot({ config: { chat: { subagent: { enabled: true } } } });
  try {
    assert.equal(existsSync(b.tasksFile), false, 'store.load 空台账不建文件');
    assert.equal(b.getCalls.includes('subagents'), false, '无任务时不在启动阶段探测 subagents');
  } finally { b.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* W4 pending 恢复 → review 轮（真实 host 路径）                         */
/* ------------------------------------------------------------------ */

test('W4 pending 补通知进入 review 轮：仅 task 工具、模型文本经审核后发送、notice done 恰一次', async () => {
  const t0 = Date.now() - 60_000;
  const base = { kind: 'subagent', room: 'owner1', sid: 's-main', user: 'owner1', login: '', botId: '', platform: 'qq', now: t0 };
  const task = createTask({ ...base, id: 'b00000000001', child: 'child-x', goal: '整理本周记录' });
  task.bucket = 'owner'; task.chatKind = 'c2c'; task.sessionKey = 'owner1';
  task.state = 'completed';
  task.endedAt = t0 + 10;
  task.result = '已经整理完，共 3 条';
  task.notice = { state: 'pending', attempts: 0, claimedAt: 0, lastError: '' };
  const made = makeSubagents();
  const b = await boot({
    config: { chat: { subagent: { enabled: true } } },
    tasks: [task],
    subagents: made.sub,
    sessionsMap: [['owner1', 's-main', 'c2c']],
    modelReply: '都处理好了，共整理三条。',
  });
  try {
    await waitFor(() => b.ledger()?.tasks.find((t) => t.id === 'b00000000001')?.notice?.state === 'done', 6000, 'review 轮完成并投递');
    await waitFor(() => b.sent.length >= 1, 4000, '回复已发送');
    assert.equal(b.sent.length, 1, '恰一次投递');
    assert.match(b.sent[0].content, /共整理三条|都处理好了/);
    assert.equal(b.modelCalls(), 1, 'review 轮调用一次模型');
    assert.deepEqual(b.modelTools, [['roost_task']], '实际送达 review 轮的工具只能有 roost_task');
    const followText = (b.followups[0]?.content || []).map((c) => String(c?.text ?? '')).join('\n');
    assert.ok(followText.includes('【后台任务结束通知】'), 'review prompt 进入模型');
    assert.equal(followText.includes('child-x'), false, 'prompt 不泄露 child');
    const reviewCut = b.restrictCalls.find((r) => Array.isArray(r?.deny) && r.deny.includes('qq_send') && !r.deny.includes('roost_task'));
    assert.ok(reviewCut, 'review 轮 restrict 只保留 roost_task（deny 除它外全部）');
    assert.ok(b.registeredTools.includes('roost_task'), 'review 轮前确保 task 工具已注册');
    assert.equal(made.calls.start.length, 0, '不重跑');
    const row = b.ledger().tasks.find((t) => t.id === 'b00000000001');
    assert.equal(row.notice.state, 'done');
    assert.equal(row.notice.attempts, 1);
  } finally { b.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* W5-W8 结构：host 接线                                                         */
/* ------------------------------------------------------------------ */

test('W5 host 接线：import/runtime/store 路径/仅 enabled 实例化与 load/工具注册', () => {
  assert.match(HOST, /from '\.\/delegation-store\.js'/, '导入 delegation-store');
  assert.match(HOST, /from '\.\/delegation-runtime\.js'/, '导入 delegation-runtime');
  assert.match(HOST, /from '\.\/delegation-tool\.js'/, '导入 delegation-tool');
  assert.match(HOST, /from '\.\/delegation-model\.js'/, '导入 delegation-model');
  assert.match(HOST, /createRoundGuard/, '导入 round guard');
  assert.match(HOST, /join\(dataDir\(\), 'delegation', 'tasks\.json'\)/, '台账路径 delegation/tasks.json');
  const envFn = between(HOST, 'function ensureDelegation(', 'function ensureTaskTool(', 'ensureDelegation：');
  assert.match(envFn, /cfg\.chat\?\.subagent\?\.enabled !== true/, '非 enabled 早退不创建实例');
  assert.match(envFn, /createDelegationStore\(/, '创建独立台账 store');
  assert.match(envFn, /createDelegationRuntime\(/, '创建运行时');
  assert.match(envFn, /\.load\(\)/, '启动时 load 恢复');
  assert.match(envFn, /recordUsage:/, '注入用量归属');
  assert.match(envFn, /degradeNotice|onDegrade/, '注入降级提示');
  assert.match(envFn, /getSubagents/, '注入子智能体服务探测');
  const toolFn = between(HOST, 'function ensureTaskTool(', 'function delegationTurnPolicy(', 'ensureTaskTool：');
  assert.match(toolFn, /registerTaskTool\(/, '通过 registerTaskTool 注册');
  assert.match(toolFn, /cfg\.chat\?\.subagent\?\.enabled !== true/, '仅开关打开时注册');
  const mountFn = between(HOST, 'function mount(agent, chat) {', 'async function handleTurn(payload)', 'mount：');
  assert.match(mountFn, /ensureTaskTool\(agent, chat\)/, 'mount 挂任务工具');
  assert.match(HOST, /if \(cfg\.chat\?\.subagent\?\.enabled === true\)\s*ensureDelegation\(\)/, '启动时仅在 enabled 初始化');
});

test('W6 handleTurn / restrictTurnTools 协同：强制委派分支、提示词、round guard、finally、旧调用形状保留', () => {
  const restrictFn = between(HOST, 'function restrictTurnTools(', 'async function tightenForSteer', 'restrictTurnTools：');
  assert.match(restrictFn, /extraAllow = \[\]/, '保留 extraAllow 默认值');
  assert.match(restrictFn, /forceMain = false/, 'restrictTurnTools 接 forceMain');
  assert.match(restrictFn, /keepReadOnly = false/, 'restrictTurnTools 接 keepReadOnly');
  assert.match(restrictFn, /reviewOnly = false/, 'restrictTurnTools 接 reviewOnly');
  assert.match(restrictFn, /if \(reviewOnly\) \{/, 'review 专用分支');
  assert.match(restrictFn, /n !== TASK_TOOL_NAME/, 'review 分支只保留 roost_task');
  assert.match(restrictFn, /planForcedMainDeny\(/, '强制委派用实际 schema 算 mainDeny');
  assert.match(restrictFn, /planByCapabilities\(agent,\s*\{[^}]*extraAllow\s*\}/s, '能力策略调用保留 extraAllow');
  const capFn = between(HOST, 'function planByCapabilities(', 'function restrictTurnTools(', 'planByCapabilities：');
  assert.match(capFn, /extraAllow = \[\]/, 'planByCapabilities 保留 extraAllow');
  assert.match(capFn, /forceMain = false/, 'planByCapabilities 接 forceMain');
  assert.match(capFn, /planForcedMainDeny\(/, '能力策略路并入 mainDeny');
  assert.match(capFn, /\.\.\.\(capNow\.forceDeny \|\| \[\]\),\s*\.\.\.subDefaultDeny/, '既有 deny-first 保留');

  const ht = between(HOST, 'async function handleTurn(payload) {', 'function onInbound(payload) {', 'handleTurn：');
  assert.match(ht, /delegationTurnPolicy\(agent, payload, chat, bucket, sid\)/, '每轮算委派策略');
  assert.match(ht, /if \(delegationTurn\.forced\) \{/, '强制委派分支');
  assert.match(ht, /forceMain: true, keepReadOnly: delegationTurn\.keepReadOnly/, '强制委派传入 forceMain/keepReadOnly');
  assert.match(ht, /restrictTurnTools\(agent, \{ mode, bucket, chatId: chat\.chatId, personaTools, extraAllow: subExtraAllow \}\)/, '旧调用形状必须保留');
  assert.match(ht, /TASK_TURN_HINT/, '强制委派注入任务提示词');
  assert.match(ht, /taskGuards\.set\(sidTurn, createRoundGuard\(\)\)/, '每轮建 round guard');
  assert.match(ht, /roundStep\(/, 'onAssistantMessage 计步');
  assert.match(ht, /taskGuards\.delete\(sid\)/, 'finally 清理 round guard');
});

test('W7 review 轮接线：只 task 工具、review token 门、turns.run 选项、沉默不发送、不写用户日记', () => {
  const fn = between(HOST, 'async function runTaskReviewTurn(', 'function mount(agent, chat) {', 'runTaskReviewTurn：');
  assert.match(fn, /taskReviewTokens\.set\(/, '设 review token');
  assert.match(fn, /taskReviewTokens\.delete\(/, 'finally 清 review token');
  assert.match(fn, /reviewOnly: true/, 'review 轮 restrictOnly');
  assert.match(fn, /retryEmptyThinking: false/, 'review 轮不触发空思考重试');
  assert.match(fn, /kind: 'roost-task-review'/, 'review 来源标记');
  assert.match(fn, /applyMemoryMarkers\(/, '走正常记忆标记');
  assert.equal(/reviewer\.review\(|createReviewer\(/.test(fn), false, '014 移除逐句审核后任务验收轮不再过发送前审核');
  assert.match(fn, /guardOutbound\(reply, chat\)/, '仍走 guardOutbound 常规出站清洗出口');
  assert.match(fn, /postReply\(/, '走正常回话出口');
  assert.match(fn, /skip|静默|silent/, '允许沉默');
  assert.equal(fn.includes('journalAdd('), false, 'review 轮不写用户日记');
  assert.match(HOST, /async function wakeTaskReview\(/, 'wakeTaskReview 存在');
  const wakeFn = between(HOST, 'async function wakeTaskReview(', 'async function runTaskReviewTurn(', 'wakeTaskReview：');
  assert.match(wakeFn, /taskEligible\(/, 'wake 先判失格');
  assert.match(wakeFn, /turnQueue\.isBusy\(/, 'busy 回退 pending');
  assert.match(wakeFn, /turnQueue\.push\(/, '复用 turnQueue 同 lane 串行');
  assert.match(wakeFn, /reason: 'busy'/, 'busy 信号');
  assert.match(wakeFn, /'disabled'/, 'disabled 信号');
});

test('W8 teardown / 降级 / 无新路由 / 原始子代理与强制 deny 协同', () => {
  assert.match(HOST_TS, /delegationRuntime\?\.dispose\(\)/, 'teardown 调用 runtime.dispose');
  assert.match(HOST, /from '\.\/subagent-bridge\.js'/, 'host 引用 subagent-bridge（RAW_SUBAGENT_DENY 等）');
  assert.match(HOST, /RAW_SUBAGENT_DENY/, 'RAW_SUBAGENT_DENY 参与收口');
  const degradeText = between(HOST_TS, 'function delegationNotifyDegrade', 'function ensureDelegation', 'degradeNotice：');
  assert.match(degradeText, /sendOut\(/, '一次性提示经 sendOut 发给主人');
  assert.match(degradeText, /不支持后台子任务|直接用|直接方式/, '提示文案明确');
  assert.equal(/"route\('\/(?:delegation|tasks)'/.test(HOST_TS), false, '不新增任务/委派路由');
  assert.equal(typeof planForcedMainDeny, 'function');
});

/* ------------------------------------------------------------------ */
/* W9-W10 纯逻辑：强制委派工具收窄 / 判定矩阵                               */
/* ------------------------------------------------------------------ */

test('W9 主会话收窄：keepReadOnly 与硬边界，不覆盖更严格 deny（并集语义）', () => {
  const pool = [
    'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash', 'pwsh', 'web_search', 'web_fetch',
    'mcp__x', 'autotelic_run_python', 'autotelic_write_module', 'subagent', 'subagent_fork',
    'qq_send', 'qq_close', 'memory_search', 'roost_task', 'persona_view_reference_images',
  ];
  const strict = planForcedMainDeny(pool, { keepReadOnly: false });
  for (const n of ['read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash', 'pwsh', 'web_search', 'web_fetch', 'mcp__x', 'autotelic_run_python', 'autotelic_write_module', 'subagent', 'subagent_fork']) {
    assert.ok(strict.includes(n), `应 deny ${n}`);
  }
  for (const n of ['qq_send', 'qq_close', 'memory_search', 'roost_task', 'persona_view_reference_images']) {
    assert.equal(strict.includes(n), false, `应保留 ${n}`);
  }
  const keep = planForcedMainDeny(pool, { keepReadOnly: true });
  for (const n of READ_ONLY_KEEP) assert.equal(keep.includes(n), false, `keepReadOnly 保留 ${n}`);
  for (const n of ['write', 'edit', 'apply_patch', 'bash', 'pwsh', 'mcp__x', 'autotelic_run_python', 'subagent', 'subagent_fork']) {
    assert.ok(keep.includes(n), `keepReadOnly 仍 deny ${n}`);
  }
  assert.equal(isMainAllowedTool('autotelic_run_python', { keepReadOnly: true }), false, '本机执行类永不在白名单');
  assert.equal(isMainAllowedTool('mcp__x', { keepReadOnly: true }), false, 'MCP 永不在白名单');
  assert.equal(isMainAllowedTool('subagent', { keepReadOnly: true }), false, '原始子代理永不在白名单');
  assert.equal(strict.includes('load_tools'), false, 'pool 里没有不吐');
});

test('W10 强制委派判定矩阵 & 档位解析', () => {
  const owner = { bucket: 'owner', kind: 'c2c', user: 'owner1', fromVerifiedTextMessage: true };
  const cfgOn = (o = {}) => ({ chat: { tools: true, subagent: { _schema: 2, enabled: true, forceDelegate: true, allowInGroup: false, allowAdmin: false, ...o } } });
  assert.equal(isForcedDelegationActive({ cfg: cfgOn(), actor: owner, supported: true }), true);
  assert.equal(isForcedDelegationActive({ cfg: cfgOn({ forceDelegate: false }), actor: owner, supported: true }), false);
  assert.equal(isForcedDelegationActive({ cfg: cfgOn({ enabled: false }), actor: owner, supported: true }), false);
  assert.equal(isForcedDelegationActive({ cfg: cfgOn(), actor: owner, supported: false }), false, '降级恢复本机工具');
  assert.equal(isForcedDelegationActive({ cfg: cfgOn(), actor: { ...owner, kind: 'group' }, supported: true }), false, '群默认不强制');
  assert.equal(isForcedDelegationActive({ cfg: cfgOn({ allowInGroup: true }), actor: { ...owner, kind: 'group' }, supported: true }), true);
  assert.equal(isForcedDelegationActive({ cfg: cfgOn(), actor: { ...owner, bucket: 'admin' }, supported: true }), false);
  assert.equal(isForcedDelegationActive({ cfg: cfgOn({ allowAdmin: true }), actor: { ...owner, bucket: 'admin' }, supported: true }), true);
  assert.equal(isForcedDelegationActive({ cfg: cfgOn(), actor: owner, supported: true, kind: 'system' }), false, '系统轮不强制');
  assert.equal(isForcedDelegationActive({ cfg: cfgOn(), actor: { ...owner, fromVerifiedTextMessage: false }, supported: true }), false, '未核验来源不强制');
  assert.equal(canDelegateActor(owner, cfgOn()), true);
  assert.equal(canDelegateActor(null, cfgOn()), false);
  assert.equal(resolveTaskScope({ cfg: cfgOn(), bucket: 'owner', kind: 'c2c' }).scope, 'host');
  assert.equal(resolveTaskScope({ cfg: cfgOn({ allowAdmin: true }), bucket: 'admin', kind: 'c2c' }).scope, 'workspace');
  assert.equal(resolveTaskScope({ cfg: cfgOn(), bucket: 'owner', kind: 'c2c' }).agentPreset, 'roost-subagent');
});

/* ------------------------------------------------------------------ */
/* W11 子 preset 文本 / 白名单守卫                                       */
/* ------------------------------------------------------------------ */

test('W11 cordis.patch.yml：新增两个子 preset、工具白名单收紧、不教子级 QQ/人格/subagent、原两 preset 不坏', () => {
  const yml = readSrc('cordis.patch.yml');
  const subStart = yml.indexOf('- id: preset-roost-subagent');
  const wsStart = yml.indexOf('- id: preset-roost-subagent-workspace');
  assert.ok(subStart > 0, '缺少 preset-roost-subagent');
  assert.ok(wsStart > subStart, '缺少 preset-roost-subagent-workspace');
  const subBlock = yml.slice(subStart, wsStart);
  const wsBlock = yml.slice(wsStart);
  assert.match(subBlock, /id:\s*roost-subagent\b/);
  assert.match(subBlock, /name:\s*'@deepseek-ai\/dsh-agent-preset'/);
  for (const pkg of ['dsh-time-context', 'dsh-tool-fs\'', 'dsh-tool-bash', 'dsh-tool-pwsh', 'dsh-compaction-basic', 'dsh-compaction-tool-result-pruner']) {
    assert.ok(subBlock.includes(pkg), `子 preset 缺 ${pkg}`);
  }
  /**
   * P2-5（批19）：`@deepseek-ai/dsh-tool-fs-search` 未真机确认本机 DSH 自带，
   * 先不挂（缺包会让 preset 加载失败 → 子任务降级 PRESET_UNAVAILABLE）。
   * 去注释行后不得出现该工具的挂载（注释里保留的恢复说明不算）；防无声恢复。
   */
  const subActive = subBlock.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.equal(subActive.includes('tool-fs-search'), false, 'preset-roost-subagent 暂不得挂工具 tool-fs-search');
  assert.equal(subActive.includes('dsh-tool-fs-search'), false, 'preset-roost-subagent 暂不得挂 @deepseek-ai/dsh-tool-fs-search');
  assert.match(subBlock, /PRESET_UNAVAILABLE/, '移除说明里要写明缺包加载失败的降级与恢复条件');
  for (const bad of ['dsh-persona', 'dsh-tool-subagent', 'dsh-tool-subagent-control', 'dsh-roost']) {
    assert.equal(subBlock.includes(bad), false, `子 preset 不得包含 ${bad}`);
  }
  assert.match(wsBlock, /id:\s*roost-subagent-workspace\b/);
  assert.ok(wsBlock.includes('dsh-time-context'));
  assert.ok(wsBlock.includes('dsh-compaction-basic'));
  for (const bad of ['dsh-persona', 'dsh-tool-subagent', 'dsh-tool-subagent-control', 'dsh-roost', 'dsh-tool-fs\'', 'dsh-tool-bash', 'dsh-tool-pwsh']) {
    assert.equal(wsBlock.includes(bad), false, `workspace 子 preset 不得包含 ${bad}`);
  }
  assert.match(subBlock, /order:\s*62/);
  assert.match(wsBlock, /order:\s*63/);
  assert.match(yml, /重启 DSH/, '注释说明改后需重启 DSH');
  assert.match(yml, /PRESET_UNAVAILABLE/, '注释说明不支持时降级 PRESET_UNAVAILABLE');
  // 既有 private / social 不放松
  const privStart = yml.indexOf('- id: preset-roost-private');
  const socStart = yml.indexOf('- id: preset-roost-social');
  assert.ok(privStart > 0 && socStart > privStart);
  const priv = yml.slice(privStart, socStart);
  const soc = yml.slice(socStart, subStart);
  assert.match(priv, /id:\s*roost-private/);
  assert.match(priv, /dsh-persona/);
  assert.match(priv, /dsh-tool-fs'/);
  assert.match(priv, /dsh-tool-pwsh/);
  assert.match(soc, /id:\s*roost-social/);
  assert.match(soc, /dsh-persona/);
  assert.match(soc, /dsh-tool-fs'/);
});
