/**
 * U66 P2-B · 最小 fake-DSH 上下文（给真实 `src/host.js apply()` 用）
 * ==================================================================
 *
 * **只给 `scripts/sandbox-dsh.mjs` / 单测用，不进包**。
 *
 * 提供 208 §2.3 桩表里的最小服务面：
 *   · `ctx.agents`：内存 agent 注册表；fake agent 的 `followup()` 按脚本回
 *     纯文本（`assistant/message` + `turn/end` 经 `ctx.on('session/event')` 派发）；
 *   · `ctx.sessions`：内存 map（get/list/create/flush/remove/set）；
 *   · `agent.ctx.tools`：按会话注册、收权、校验和撤销，只记录声明，不执行工具；
 *   · `ctx.systemPrompt.context`：收集注册项并返回释放函数；
 *   · `ctx.webServer.register`：内存路由表（不绑 DSH 真端口）；
 *   · `ctx.effect` / `ctx.on`：收集全部 cleanup，`cleanup()` **逆序**执行；
 *   · `ctx.get(name)`：sessionController / workspaceController / llm /
 *     agentDefaultModel 等最小桩；其余返回 null（宿主按既有降级分支处理）。
 *
 * 不读真实凭据、不访问网络、不触碰临时目录之外的文件。
 */

const noop = () => {};
const offNoop = () => {};

function once(fn) {
  let done = false;
  let result;
  return (...args) => {
    if (done) return result;
    done = true;
    result = fn(...args);
    return result;
  };
}

// 每个 agent 独立持有一层。restrict 只裁剪继承项，本层由 include 来源决定
// 是否可见。变更通知必须同步且允许抛错，不能经会吞异常的 session/event 分发。
export function toolScope(names, { onRegister, onRestrict, current = () => undefined } = {}) {
  const inherited = new Map(names.map(name => [name, { name }]));
  const masks = new Set();
  const sources = new Set();
  const changes = new Set();
  const guards = new Set();
  const admitted = name => ![...masks].some(mask => mask.has(name));

  function notify() {
    for (const fn of [...changes]) fn();
  }
  function publish(set, item, record) {
    set.add(item);
    try {
      notify();
      record();
    } catch (error) {
      set.delete(item);
      throw error;
    }
    return once(() => { if (set.delete(item)) notify(); });
  }
  function include(source) {
    const entries = source.getAll();
    for (const tool of entries) {
      if ([...sources].some(other => other.get(tool.name))) throw new Error('工具名重复：' + tool.name);
    }
    return publish(sources, source, () => {
      for (const tool of entries) onRegister?.(tool);
    });
  }
  function getAll(scope = current()) {
    const visible = new Map([...inherited].filter(([name]) => admitted(name)));
    for (const source of sources) {
      for (const tool of source.getAll(scope)) visible.set(tool.name, tool);
    }
    return [...visible.values()];
  }
  const tools = {
    include, getAll,
    guard(fn) { guards.add(fn); return () => guards.delete(fn); },
    // 模拟器只检查守卫，不调用真实工具体。
    checkGuards(exec) {
      for (const guard of guards) {
        const denial = guard(exec);
        if (denial !== undefined) return typeof denial === 'string' ? { reason: denial } : denial;
      }
    },
    register(tool) {
      return include({ get: n => n === tool.name ? tool : undefined, getAll: () => [tool] });
    },
    get(name, scope = current()) {
      for (const source of sources) {
        const hit = source.get(name, scope);
        if (hit) return hit;
      }
      if (admitted(name)) return inherited.get(name);
    },
    restrict(filter) {
      return publish(masks, new Set(filter.deny), () => onRestrict?.(filter));
    },
  };
  return {
    tools,
    on(event, fn) {
      if (event !== 'tools/change') throw new Error('未知事件 ' + event);
      changes.add(fn);
      return () => changes.delete(fn);
    },
    disposeTools() {
      for (const set of [changes, guards, masks, sources, inherited]) set.clear();
    },
  };
}

function textOfPayload(payload) {
  const content = Array.isArray(payload?.content) ? payload.content : [];
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

/**
 * @param {object} [opts]
 * @param {string} [opts.dataDir] 临时数据目录（仅记录/兜底，不写真实目录）
 * @param {string} [opts.root] 临时根
 * @param {string|((payload:any, info:any)=>string)} [opts.reply] 假模型固定回复/脚本
 * @param {'text'|'throw'|'hang'} [opts.agentMode] 假 agent 行为（异常/超时测试用）
 * @param {string[]} [opts.toolPool] agent 的假工具池（供 restrict 调用）
 */
export function createFakeDsh({ dataDir = '', root = '', reply = '这是假模型回复：收到你的测试消息。', agentMode = 'text', toolPool = null } = {}) {
  const logs = [];
  const cleanups = [];
  const cleanupOrder = [];
  const cleanupErrors = [];
  const followups = [];
  const replies = [];
  const emissions = [];
  const selections = [];
  const restricts = [];
  const registeredTools = [];
  const promptContexts = [];
  const routes = [];
  const guards = [];
  const sessionEvents = new Map();
  const agents = new Map();
  const sessionMap = new Map();
  const getCalls = [];
  const serviceCalls = [];
  let sidSeq = 0;
  let stopped = false;
  let cleaned = false;
  const pool = Array.isArray(toolPool) && toolPool.length ? toolPool : [
    'read', 'write', 'edit', 'glob', 'grep', 'bash',
    'qq_send', 'qq_close', 'qq_send_file', 'memory_search', 'memory_note', 'roost_task',
  ];

  function logLine(level, args) {
    const line = { at: Date.now(), level, text: args.map((a) => {
      if (a instanceof Error) return a.message;
      if (a && typeof a === 'object') {
        try { return JSON.stringify(a); } catch { return String(a); }
      }
      return String(a);
    }).join(' ') };
    logs.push(line);
    if (logs.length > 600) logs.shift();
    if (typeof optsVerbose === 'function') {
      try { optsVerbose(line); } catch {}
    }
  }
  const optsVerbose = null;

  const logger = {
    info: (...a) => logLine('info', a),
    warn: (...a) => logLine('warn', a),
    error: (...a) => logLine('error', a),
    debug: (...a) => logLine('debug', a),
  };

  function pushCleanup(label, fn) {
    if (typeof fn !== 'function') fn = offNoop;
    const wrapped = once(() => {
      try {
        fn();
      } catch (e) {
        cleanupErrors.push({ label, message: String(e?.message ?? e) });
      }
      cleanupOrder.push(label);
    });
    cleanups.push({ label, fn: wrapped });
    return wrapped;
  }

  function emit(eventName, ...args) {
    const set = sessionEvents.get(eventName);
    if (!set || !set.size) return 0;
    let n = 0;
    for (const fn of [...set]) {
      try {
        fn(...args);
        n += 1;
      } catch (e) {
        logLine('warn', [`session/event 回调异常（已吞）：${e?.message ?? e}`]);
      }
    }
    return n;
  }

  function makeAgent(sessionId, { source = 'controller' } = {}) {
    const id = String(sessionId || `sandbox-session-${++sidSeq}`);
    let turnNo = 0;
    const scope = toolScope(pool, {
      current: () => agent,
      onRestrict: filter => restricts.push({ sessionId: id, ...filter }),
      onRegister: tool => registeredTools.push({ sessionId: id, name: tool.name }),
    });
    // 保留模拟器的旧查询入口，始终从同一份已裁剪声明读取。
    const list = () => scope.tools.getAll(agent).map(tool => tool.name);
    pushCleanup(`tools:${id}`, scope.disposeTools);
    const agent = {
      id: `mock-agent-${id}`,
      session: { id },
      source,
      model: {
        current: () => ({ provider: 'sandbox-mock', model: 'sandbox-mock-chat' }),
        select: async (choice) => {
          selections.push({ sessionId: id, choice });
          return { ok: true };
        },
      },
      ctx: {
        systemPrompt: {
          context: (o) => {
            promptContexts.push({ sessionId: id, ...o });
            return offNoop;
          },
        },
        tools: { ...scope.tools, list, schemas: list },
        on: scope.on,
      },
      async followup(payload) {
        const textIn = textOfPayload(payload);
        followups.push({ sessionId: id, payload, text: textIn, tools: list(), at: Date.now() });
        if (agentMode === 'throw') {
          const err = new Error('sandbox mock agent followup 抛错（预期异常路径）');
          err.code = 'SANDBOX_AGENT_THROW';
          throw err;
        }
        if (agentMode === 'hang') {
          // 不吐任何事件：交给宿主 turnTimeoutSec 超时收尾（验证不崩 + 可清理）
          return { ok: true, hang: true };
        }
        turnNo += 1;
        const turn = turnNo;
        let text;
        try {
          text = typeof reply === 'function'
            ? await reply(payload, { sessionId: id, turn, text: textIn, agent })
            : String(reply);
        } catch (e) {
          // 脚本自身抛错 → 按模型轮错误收尾
          queueMicrotask(() => {
            emit('session/event', agent.session, {
              type: 'turn/end',
              data: { turn, reason: { kind: 'error', message: String(e?.message ?? e) } },
            });
          });
          return { ok: true, turn, error: true };
        }
        if (text === null || text === undefined) text = '';
        replies.push({ sessionId: id, turn, text: String(text) });
        // 异步发事件，贴近 DSH；emit 时宿主 waiter 已挂好
        queueMicrotask(() => {
          if (stopped) return;
          const evt1 = {
            type: 'assistant/message',
            data: {
              turn,
              step: 1,
              message: { role: 'assistant', content: [{ type: 'text', text: String(text) }] },
            },
          };
          emissions.push({ sessionId: id, event: 'assistant/message', turn });
          emit('session/event', agent.session, evt1);
        });
        queueMicrotask(() => {
          if (stopped) return;
          const evt2 = { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } };
          emissions.push({ sessionId: id, event: 'turn/end', turn });
          emit('session/event', agent.session, evt2);
        });
        return { ok: true, turn };
      },
      cancel(cause) {
        serviceCalls.push({ kind: 'agent.cancel', sessionId: id, cause });
        try {
          emit('session/event', agent.session, {
            type: 'turn/end',
            data: { turn: turnNo, reason: { kind: 'aborted', cause: cause ?? null } },
          });
        } catch {}
      },
      async steer(msg) {
        serviceCalls.push({ kind: 'agent.steer', sessionId: id, msg });
        return { ok: true };
      },
    };
    agents.set(id, agent);
    return agent;
  }

  const controller = {
    async create({ workspaceId = 'sandbox-ws', agentPreset = '' } = {}) {
      const sid = `sandbox-session-${++sidSeq}`;
      makeAgent(sid, { source: 'controller.create' });
      serviceCalls.push({ kind: 'controller.create', sessionId: sid, workspaceId, agentPreset });
      return { sessionId: sid, workspaceId };
    },
    async rename({ sessionId, title }) {
      serviceCalls.push({ kind: 'controller.rename', sessionId, title });
      return { ok: true };
    },
    async resolveAgent(sessionId) {
      const a = agents.get(String(sessionId));
      return a ? { agent: a } : { error: { message: 'mock 会话不存在' } };
    },
    remote: {
      session: {
        async selectModel(args) {
          selections.push(args);
          return { ok: true };
        },
      },
    },
  };

  const workspaceController = {
    async create({ path = '' } = {}) {
      serviceCalls.push({ kind: 'workspace.create', path });
      return { workspace: { workspaceId: 'sandbox-ws', title: 'sandbox-mock' } };
    },
    async rename(args = {}) { serviceCalls.push({ kind: 'workspace.rename', ...args }); return { ok: true }; },
  };
  const workspaceRegistry = { async list() { return [{ id: 'sandbox-ws', title: 'sandbox-mock' }]; } };

  const llm = {
    listProviders() { return ['sandbox-mock']; },
    listModels(provider) { return [{ id: 'sandbox-mock-chat', name: 'Mock Chat', provider }]; },
    async resolveModelInfo() { return { inputModalities: ['text', 'image'], reasoning: { efforts: [], defaultEffort: '' } }; },
    stream() {
      const asyncIterable = {
        async *[Symbol.asyncIterator]() {
          yield { type: 'text-delta', text: 'mock' };
          yield { type: 'finish', finishReason: 'stop' };
        },
      };
      return asyncIterable;
    },
  };
  const agentDefaultModel = { currentSelection: () => ({ provider: 'sandbox-mock', model: 'sandbox-mock-chat' }) };

  const ctx = {
    name: 'sandbox-dsh-mock',
    config: {},
    logger,
    dataDir,
    dir: root || dataDir,
    agents: {
      get: (id) => {
        const key = String(id ?? '');
        return agents.get(key) || (key.startsWith('session-') ? agents.get(key.slice('session-'.length)) : undefined) || null;
      },
      create: async () => {
        const sid = `sandbox-session-${++sidSeq}`;
        return makeAgent(sid, { source: 'agents.create' });
      },
      list: () => [...agents.values()],
    },
    sessions: {
      get: (key) => sessionMap.get(String(key ?? '')) || null,
      list: () => [...sessionMap.values()],
      create: ({ key, id } = {}) => {
        const s = { id: id || `sandbox-s-${sessionMap.size + 1}`, key: key || '' };
        if (key) sessionMap.set(String(key), s);
        return s;
      },
      set: (key, value) => { sessionMap.set(String(key), value); return value; },
      remove: (key) => { sessionMap.delete(String(key)); },
      flush: async (session) => {
        serviceCalls.push({ kind: 'sessions.flush', sessionId: String(session?.id ?? '') });
        return true;
      },
    },
    systemPrompt: {
      context: (o) => {
        promptContexts.push({ scope: 'global', ...o });
        return offNoop;
      },
    },
    webServer: {
      register: (r) => {
        routes.push({ kind: r?.kind, path: r?.path, auth: r?.auth });
        return offNoop;
      },
    },
    effect: (cb, label = 'effect') => {
      if (typeof cb !== 'function') return offNoop;
      const r = cb();
      const cleanup = pushCleanup(String(label), typeof r === 'function' ? r : offNoop);
      return () => cleanup();
    },
    on: (eventName, fn) => {
      const ev = String(eventName ?? '');
      if (!sessionEvents.has(ev)) sessionEvents.set(ev, new Set());
      const set = sessionEvents.get(ev);
      set.add(fn);
      const off = once(() => { set.delete(fn); });
      pushCleanup(`on:${ev}`, off);
      return off;
    },
    get: (name) => {
      const key = String(name ?? '');
      getCalls.push(key);
      switch (key) {
        case 'sessionController': return controller;
        case 'workspaceController': return workspaceController;
        case 'workspaceRegistry': return workspaceRegistry;
        case 'agentDefaultModel': return agentDefaultModel;
        case 'llm': return llm;
        default: return null;
      }
    },
  };

  return {
    ctx,
    logs,
    followups,
    replies,
    emissions,
    selections,
    restricts,
    registeredTools,
    promptContexts,
    routes,
    guards,
    getCalls,
    serviceCalls,
    agents,
    controller,
    llm,
    logText: () => logs.map((x) => `[${x.level}] ${x.text}`).join('\n'),
    followupCount: () => followups.length,
    routePaths: () => routes.map((r) => r.path),
    cleanupCount: () => cleanups.length,
    cleanupOrder,
    cleanupErrors,
    get stopped() { return stopped; },
    /** 逆序执行全部 cleanup（幂等）；返回执行记录 */
    async cleanup() {
      if (cleaned) return { already: true, order: [...cleanupOrder], errors: [...cleanupErrors] };
      cleaned = true;
      stopped = true;
      for (let i = cleanups.length - 1; i >= 0; i -= 1) {
        cleanups[i].fn();
      }
      // 让宿主 cleanup 里 `void ...` 的异步收尾（如 agentV1.dispose）跑一轮
      await new Promise((r) => setImmediate(r));
      return { already: false, order: [...cleanupOrder], errors: [...cleanupErrors] };
    },
  };
}
