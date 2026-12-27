/**
 * U66 P2-B · 最小假框架（roost-host/1 的 HTTP RPC + SSE 桩）
 * ========================================================
 *
 * **只给 `scripts/sandbox-dsh.mjs` / 单测用，不进包（scripts/* 不在 package.json files）**。
 *
 * 安全口径：
 *   · 只监听 `127.0.0.1:0`（系统分配端口），不对外、无 TLS、无代理；
 *   · 无真实 QQ/Roost 连接、无真实凭据、不读任何真实数据目录；
 *   · `createGuardedFetch()` 把全局 `fetch` 换成只允许访问本假框架端口的桩：
 *     其它主机/端口（含 http/https/其它本地端口）一律抛 `SANDBOX_FETCH_BLOCKED` 并记录，
 *     假框架客户端本身走 `node:http` 回环，不经过全局 fetch；
 *   · 内存 outbox / RPC 调用记录 / 未处理方法列表，供测试断言。
 */

import http from 'node:http';
import { Readable } from 'node:stream';

export const SANDBOX_LOOPBACK = '127.0.0.1';
export const SANDBOX_FETCH_BLOCKED = 'SANDBOX_FETCH_BLOCKED';
export const SANDBOX_MOCK_TOKEN = 'sandbox-mock-token';

/** 最小 RPC 能力表（假框架声明支持；实际处理见 handleRpc） */
export const SANDBOX_RPC_METHODS = Object.freeze([
  'system.hello',
  'system.ping',
  'system.capabilities',
  'msg.send',
  'msg.typing',
  'msg.retract',
  'delivery.get',
  'delivery.recent',
  'media.send',
  'media.markdownImage',
  'media.image.list',
  'media.image.delete',
  'media.fetch',
  'gate.get',
  'gate.set',
  'gate.silence',
  'roles.resolve',
  'commands.list',
  'ext.register',
  'ext.call.reply',
  'ext.command.reply',
  'qq.call',
  'qq.methods',
  'people.list',
  'ledger.context',
  'ledger.recent',
  'ledger.timeline',
  'ledger.gap',
  'ledger.search',
  'ledger.mediaPaths',
  'ledger.stats',
  'capabilities.list',
]);

function headerObject(nodeHeaders = {}) {
  const h = new Headers();
  for (const [k, v] of Object.entries(nodeHeaders)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const one of v) h.append(k, String(one));
    else h.set(k, String(v));
  }
  return h;
}

function readReqBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { code: 'BODY_TOO_LARGE' }));
        try { req.destroy(); } catch {}
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

/**
 * 只允许访问指定 `127.0.0.1:<port>` 的 fetch 桩；其余一律抛错（不触网）。
 * 真正的回环请求用 `node:http.request`，返回标准 `Response`（供 host 的 SSE/JSON 解析）。
 */
export function createGuardedFetch({ port, onCall = null, onBlocked = null } = {}) {
  const allowedPort = Number(port);
  const calls = [];
  const blocked = [];

  async function guardedFetch(input, init = {}) {
    const rawUrl = typeof input === 'string' ? input : String(input?.url ?? input ?? '');
    let u;
    try { u = new URL(rawUrl); } catch {
      const err = Object.assign(new Error(`sandbox-dsh: 非法 URL（${rawUrl}）`), { code: SANDBOX_FETCH_BLOCKED });
      blocked.push({ url: rawUrl, reason: 'bad-url' });
      onBlocked?.({ url: rawUrl, reason: 'bad-url' });
      throw err;
    }
    const allowed = u.protocol === 'http:'
      && u.hostname === SANDBOX_LOOPBACK
      && Number(u.port) === allowedPort;
    if (!allowed) {
      const rec = { url: rawUrl, host: u.hostname, port: u.port, reason: 'not-fake-framework' };
      blocked.push(rec);
      onBlocked?.(rec);
      throw Object.assign(
        new Error(`sandbox-dsh: fetch 被拦截（只允许 127.0.0.1:${allowedPort} 假框架，实际 ${u.hostname}:${u.port || u.protocol}）`),
        { code: SANDBOX_FETCH_BLOCKED },
      );
    }
    const rec = { url: rawUrl, method: String(init.method || 'GET').toUpperCase() };
    calls.push(rec);
    onCall?.(rec);
    return await new Promise((resolve, reject) => {
      const headers = {};
      if (init.headers) {
        if (typeof init.headers.entries === 'function') {
          for (const [k, v] of init.headers.entries()) headers[k] = v;
        } else {
          for (const [k, v] of Object.entries(init.headers)) headers[k] = v;
        }
      }
      let body = init.body;
      if (body !== undefined && body !== null && typeof body !== 'string' && !Buffer.isBuffer(body)) {
        try { body = JSON.stringify(body); } catch { body = String(body); }
      }
      if (body !== undefined && body !== null) {
        headers['content-length'] = Buffer.byteLength(body);
      }
      let settled = false;
      let responded = false;
      let req;
      let resStream = null;
      let timer = null;
      const cleanupAbort = () => {
        try { init.signal?.removeEventListener?.('abort', onAbort); } catch {}
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        if (timer) clearTimeout(timer);
        reject(err);
      };
      const onAbort = () => {
        try { req?.destroy(); } catch {}
        try { resStream?.destroy(); } catch {}
        fail(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      };
      if (init.signal) {
        if (init.signal.aborted) return void onAbort();
        try { init.signal.addEventListener('abort', onAbort, { once: true }); } catch {}
      }
      try {
        req = http.request({
          host: SANDBOX_LOOPBACK,
          port: allowedPort,
          method: rec.method,
          path: `${u.pathname}${u.search}`,
          headers,
        }, (res) => {
          responded = true;
          resStream = res;
          if (settled) { try { res.destroy(); } catch {} return; }
          settled = true;
          cleanupAbort();
          if (timer) clearTimeout(timer);
          const status = Number(res.statusCode) || 200;
          const noBody = status === 204 || status === 304;
          const webBody = noBody ? null : Readable.toWeb(res);
          let response;
          try {
            response = new Response(webBody, {
              status,
              statusText: res.statusMessage || '',
              headers: headerObject(res.headers),
            });
          } catch (e) {
            try { res.destroy(); } catch {}
            reject(e);
            return;
          }
          resolve(response);
        });
        req.on('error', (e) => {
          if (settled) return;
          const code = e?.code || '';
          const err = Object.assign(new Error(`连不上假框架（${code || e?.message || 'error'}）`), { code: 'NETWORK', cause: e });
          fail(err);
        });
        if (body !== undefined && body !== null) req.write(body);
        req.end();
      } catch (e) {
        fail(Object.assign(e, { code: e?.code || 'NETWORK' }));
      }
    });
  }
  guardedFetch.calls = calls;
  guardedFetch.blocked = blocked;
  guardedFetch.allowedPort = allowedPort;
  return guardedFetch;
}

/**
 * 最小假框架。
 * @param {object} [o]
 * @param {string} [o.token] 必须与临时 config 的 roostHost.token 一致
 * @param {string} [o.ownerId] 主人 openid（roles.resolve 返回 owner 档）
 * @param {string} [o.botId] 假 bot 信息
 */
export function createFakeFramework({ token = SANDBOX_MOCK_TOKEN, ownerId = 'sandbox-owner-0001', botId = 'sandbox-mock' } = {}) {
  const clients = new Set();
  const frames = [];
  const outbox = [];
  const rpcCalls = [];
  const unhandledRpc = [];
  const catalogs = [];
  const typed = [];
  let seq = 0;
  let server = null;
  let port = 0;
  let started = false;
  let stopped = false;
  let msgSeq = 0;
  const waiters = new Set();
  const notifyWaiters = () => {
    for (const fn of [...waiters]) {
      try { if (fn()) waiters.delete(fn); } catch { waiters.delete(fn); }
    }
  };
  const waitUntil = (pred, timeoutMs = 8000, label = '条件') => new Promise((resolve, reject) => {
    if (pred()) return resolve(true);
    if (stopped) return reject(new Error(`假框架已停止：${label}`));
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      waiters.delete(check);
      reject(new Error(`假框架等待超时：${label}`));
    }, timeoutMs);
    // 等待本身持有超时句柄。Node 22 在只剩 unref 定时器时会取消尚未结束的用例。
    const check = () => {
      if (done) return true;
      try {
        if (pred()) resolve(true);
        else if (stopped) reject(new Error(`假框架已停止：${label}`));
        else return false;
      } catch (error) { reject(error); }
      done = true;
      clearTimeout(timer);
      return true;
    };
    waiters.add(check);
  });

  const methodsList = SANDBOX_RPC_METHODS.map((name) => ({
    name,
    scope: /^(?:system\.|roles\.|commands\.|people\.|ledger\.|media\.image\.|gate\.get|delivery\.(?:get|recent))/.test(name) ? 'read' : 'write',
    desc: `sandbox mock ${name}`,
  }));

  function handleRpc(method, params = {}) {
    const m = String(method || '');
    rpcCalls.push({ method: m, params });
    switch (m) {
      case 'system.hello':
        return { protocol: 1, client: 'dsh-roost', bot: { appId: 'sandbox-appid', name: botId, id: 'sandbox-bot' }, methods: methodsList };
      case 'system.ping':
        return { ok: true, pong: true };
      case 'system.capabilities':
        return { methods: methodsList, version: 'sandbox-mock-1' };
      case 'capabilities.list':
        return { methods: methodsList };
      case 'msg.send': {
        msgSeq += 1;
        const rec = {
          id: `sandbox-out-${msgSeq}`,
          at: Date.now(),
          params,
          kind: String(params?.kind || ''),
          chatId: String(params?.chatId || ''),
          content: String(params?.content ?? params?.markdown?.content ?? ''),
        };
        outbox.push(rec);
        return { id: rec.id, pending: false, requestId: String(params?.requestId || '') };
      }
      case 'msg.typing':
        typed.push(params);
        return { ok: true };
      case 'msg.retract':
        return { ok: true };
      case 'gate.silence':
      case 'gate.set':
        return { ok: true };
      case 'gate.get':
        return { silenceUntil: 0, paused: false };
      case 'roles.resolve': {
        const userId = String(params?.userId ?? '');
        if (userId && userId === String(ownerId)) return { bucket: 'owner', level: 0, role: 'owner' };
        return { bucket: 'member', level: 5, role: 'member' };
      }
      case 'ext.register': {
        catalogs.push(params);
        return { ok: true, renamed: [], rejected: [] };
      }
      case 'ext.call.reply':
      case 'ext.command.reply':
        return { ok: true };
      case 'commands.list':
        return { commands: [] };
      case 'people.list':
        return { rows: [], people: [] };
      case 'delivery.get':
        return { status: 'sent', id: String(params?.requestId || params?.id || '') };
      case 'delivery.recent':
        return { rows: [] };
      case 'media.send':
      case 'media.markdownImage':
        return { ok: true, id: 'sandbox-media-1' };
      case 'media.image.list':
        return { rows: [], list: [] };
      case 'media.image.delete':
        return { ok: true };
      case 'media.fetch':
        return { ok: true, notFound: true };
      case 'qq.call':
        return { ok: true, data: null };
      case 'qq.methods':
        return { methods: [] };
      case 'ledger.context':
      case 'ledger.recent':
      case 'ledger.timeline':
      case 'ledger.gap':
      case 'ledger.search':
      case 'ledger.stats':
        return { rows: [], gaps: [], total: 0 };
      case 'ledger.mediaPaths':
        return { mediaDir: '', paths: {} };
      default:
        unhandledRpc.push({ method: m, params });
        return { ok: true };
    }
  }

  const handler = async (req, res) => {
    try {
      const u = new URL(req.url || '/', `http://${SANDBOX_LOOPBACK}`);
      if (u.pathname === '/health') {
        if (req.method !== 'GET') return void sendJson(res, 405, { ok: false, error: { code: 'METHOD', message: '只支持 GET' } });
        return void sendJson(res, 200, { ok: true, mock: true, bot: botId });
      }
      if (!['/rpc', '/events'].includes(u.pathname)) {
        return void sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'mock 没有这个路径' } });
      }
      const auth = String(req.headers.authorization || '');
      if (token && auth !== `Bearer ${token}`) {
        return void sendJson(res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'token 不匹配' } });
      }
      if (u.pathname === '/events') {
        if (req.method !== 'GET') return void sendJson(res, 405, { ok: false, error: { code: 'METHOD', message: '只支持 GET' } });
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-store',
          'connection': 'keep-alive',
          'x-accel-buffering': 'no',
        });
        res.write(': mock-dsh sandbox event stream\n\n');
        const client = { res, at: Date.now(), heart: null };
        clients.add(client);
        const sendFrame = (frame) => {
          try {
            res.write(`data: ${JSON.stringify(frame)}\n\n`);
            return true;
          } catch { return false; }
        };
        sendFrame({
          type: 'welcome',
          protocol: 1,
          seq,
          bot: { appId: 'sandbox-appid', name: botId, id: 'sandbox-bot' },
          methods: methodsList,
        });
        client.heart = setInterval(() => {
          try { res.write(': ping\n\n'); } catch {}
        }, 15000);
        client.heart.unref?.();
        const drop = () => {
          clients.delete(client);
          if (client.heart) clearInterval(client.heart);
          client.heart = null;
          notifyWaiters();
        };
        req.on('close', drop);
        req.on('error', drop);
        res.on('close', drop);
        res.on('error', drop);
        notifyWaiters();
        return;
      }
      // /rpc
      if (req.method !== 'POST') return void sendJson(res, 405, { ok: false, error: { code: 'METHOD', message: '只支持 POST' } });
      let raw;
      try { raw = await readReqBody(req); } catch (e) {
        return void sendJson(res, 413, { ok: false, error: { code: e?.code || 'BAD_BODY', message: '请求体读取失败' } });
      }
      let body;
      try { body = JSON.parse(raw || '{}'); } catch {
        return void sendJson(res, 400, { ok: false, error: { code: 'BAD_JSON', message: '不是合法 JSON' } });
      }
      if (!body || typeof body.method !== 'string') {
        return void sendJson(res, 400, { ok: false, error: { code: 'BAD_PARAMS', message: '缺 method' } });
      }
      try {
        const data = handleRpc(body.method, body.params && typeof body.params === 'object' ? body.params : {});
        // 所有 RPC 都会改变 rpcCalls，必须在相应的 outbox / catalogs 更新后再通知。
        notifyWaiters();
        return void sendJson(res, 200, { ok: true, data });
      } catch (e) {
        return void sendJson(res, 500, { ok: false, error: { code: String(e?.code || 'MOCK_ERROR'), message: String(e?.message || e) } });
      }
    } catch (e) {
      try { sendJson(res, 500, { ok: false, error: { code: 'MOCK_ERROR', message: String(e?.message || e) } }); } catch {}
    }
  };

  function pushFrame(frame) {
    const f = { seq: ++seq, ...frame };
    frames.push(f);
    if (frames.length > 200) frames.shift();
    for (const c of [...clients]) {
      try { c.res.write(`data: ${JSON.stringify(f)}\n\n`); } catch {}
    }
    notifyWaiters();
    return f.seq;
  }

  return {
    /** 启动只绑 127.0.0.1:0；返回 {port,url} */
    async start() {
      if (started) return { port, url: `http://${SANDBOX_LOOPBACK}:${port}` };
      server = http.createServer(handler);
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, SANDBOX_LOOPBACK, () => {
          server.off('error', reject);
          resolve();
        });
      });
      port = Number(server.address()?.port) || 0;
      if (!port) throw new Error('假框架没拿到端口');
      started = true;
      stopped = false;
      return { port, url: `http://${SANDBOX_LOOPBACK}:${port}` };
    },
    get port() { return port; },
    get url() { return port ? `http://${SANDBOX_LOOPBACK}:${port}` : ''; },
    get clients() { return [...clients]; },
    frames,
    outbox,
    rpcCalls,
    unhandledRpc,
    catalogs,
    typed,
    token,
    botId,
    ownerId,
    /** 等任意 SSE 客户端连上（且 welcome 已写入） */
    waitForClient(timeoutMs = 8000) {
      return waitUntil(() => clients.size > 0, timeoutMs, 'SSE 客户端连接');
    },
    waitUntil,
    /** 推送一条 message 事件帧（data 是框架事件对象） */
    pushMessage(evt) {
      return pushFrame({ type: 'event', event: 'message', data: evt });
    },
    pushFrame,
    pushNotice(event, data) {
      return pushFrame({ type: 'event', event, data });
    },
    /** 等 outbox 满足条件 */
    waitForOutbox(pred, timeoutMs = 8000, label = 'outbox') {
      return waitUntil(() => (typeof pred === 'function' ? pred(outbox) : outbox.length >= Number(pred)), timeoutMs, label);
    },
    /** 关闭全部 SSE + HTTP 服务；幂等 */
    async stop() {
      if (stopped) return { closed: true, clients: 0 };
      stopped = true;
      const n = clients.size;
      for (const c of [...clients]) {
        try { if (c.heart) clearInterval(c.heart); } catch {}
        try { c.res.end(); } catch {}
        try { c.res.destroy?.(); } catch {}
        clients.delete(c);
      }
      if (server) {
        await new Promise((resolve, reject) => {
          server.close((err) => err ? reject(err) : resolve());
          server.closeAllConnections();
        });
        server = null;
      }
      started = false;
      notifyWaiters();
      return { closed: true, clients: n };
    },
  };
}
