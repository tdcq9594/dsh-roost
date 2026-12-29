import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import {
  createSandboxServer,
  echoModel,
  splitSegments,
  ringPush,
  validateSendInput,
  validateAttachments,
  detectImageMime,
  publicUsers,
  publicConversations,
  conversationIdOf,
  isAllowedHost,
  isAllowedOrigin,
  SANDBOX_CSP,
  SANDBOX_ASSET_CSP,
  SANDBOX_LIMITS,
  SANDBOX_USERS,
} from '../scripts/sandbox-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'sandbox.mjs');
const SERVER_FILE = path.join(ROOT, 'scripts', 'sandbox-server.mjs');
const WEB_DIR = path.join(ROOT, 'scripts', 'sandbox-web');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(fn, timeout = 4000, step = 25) {
  const start = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - start > timeout) return false;
    await sleep(step);
  }
}

function rawRequest(port, { method = 'GET', path: urlPath = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    const lower = {};
    for (const k of Object.keys(h)) lower[k.toLowerCase()] = k;
    let payload = null;
    if (body !== undefined) {
      payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
      if (!lower['content-type']) h['Content-Type'] = 'application/json';
      if (!lower['content-length']) h['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        const text = buffer.toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json, buffer });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function authHeaders(port, extra = {}) {
  return {
    Origin: `http://127.0.0.1:${port}`,
    'X-Roost-Sandbox': '1',
    ...extra,
  };
}

async function doAuth(port, token, extra = {}) {
  const r = await rawRequest(port, {
    method: 'POST',
    path: '/api/auth',
    headers: authHeaders(port, extra),
    body: { token },
  });
  const sc = r.headers['set-cookie'];
  const first = Array.isArray(sc) ? sc[0] : sc || '';
  const cookie = first ? first.split(';')[0] : '';
  return { res: r, cookie, setCookie: first };
}

function postApi(port, cookie, urlPath, body, extraHeaders = {}) {
  return rawRequest(port, {
    method: 'POST',
    path: urlPath,
    headers: authHeaders(port, { Cookie: cookie, ...extraHeaders }),
    body,
  });
}

function openSse(port, cookie, headers = {}, urlPath = '/api/stream') {
  return new Promise((resolve, reject) => {
    const client = {
      status: 0,
      headers: {},
      events: [],
      waiters: [],
      closed: false,
      res: null,
      close() {
        try {
          if (this.res) this.res.destroy();
        } catch {
          /* ignore */
        }
        try {
          this.req.destroy();
        } catch {
          /* ignore */
        }
      },
      waitFor(pred, ms = 8000) {
        if (pred(client.events)) return Promise.resolve(client.events);
        return new Promise((res2, rej2) => {
          const w = { pred, resolve: res2, reject: rej2 };
          w.timer = setTimeout(() => {
            const idx = client.waiters.indexOf(w);
            if (idx >= 0) client.waiters.splice(idx, 1);
            rej2(new Error('sse wait timeout'));
          }, ms);
          client.waiters.push(w);
        });
      },
    };
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: urlPath,
        headers: { Cookie: cookie, Accept: 'text/event-stream', ...headers },
      },
      (res) => {
        client.status = res.statusCode;
        client.headers = res.headers;
        client.res = res;
        if (res.statusCode !== 200) {
          res.resume();
          resolve(client);
          return;
        }
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            let ev = 'message';
            const dataLines = [];
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) ev = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            const item = dataLines.length
              ? { event: ev, data: JSON.parse(dataLines.join('\n')) }
              : { event: 'comment', data: block };
            client.events.push(item);
            for (const w of [...client.waiters]) {
              if (w.pred(client.events)) {
                client.waiters.splice(client.waiters.indexOf(w), 1);
                clearTimeout(w.timer);
                w.resolve(client.events);
              }
            }
          }
        });
        res.on('close', () => {
          client.closed = true;
          for (const w of [...client.waiters]) {
            client.waiters.splice(client.waiters.indexOf(w), 1);
            clearTimeout(w.timer);
            w.reject(new Error('sse closed'));
          }
        });
        resolve(client);
      }
    );
    client.req = req;
    req.on('error', (err) => {
      if (!client.res) reject(err);
    });
    req.end();
  });
}

async function startSandbox(extra = {}) {
  const s = await createSandboxServer({ port: 0, log: () => {}, ...extra });
  return s;
}

function listSandboxTmp(dir = os.tmpdir()) {
  try {
    return fs.readdirSync(dir).filter((n) => n.startsWith('roost-sandbox-'));
  } catch {
    return [];
  }
}

function waitPortClosed(port, timeout = 8000) {
  const start = Date.now();
  return new Promise((resolve) => {
    const attempt = () => {
      const sock = net.connect({ host: '127.0.0.1', port });
      let settled = false;
      const finish = (closed) => {
        if (settled) return;
        settled = true;
        sock.destroy();
        if (closed) return resolve(true);
        if (Date.now() - start > timeout) return resolve(false);
        setTimeout(attempt, 80);
      };
      sock.once('connect', () => finish(false));
      sock.once('error', () => finish(true));
      sock.setTimeout(500, () => finish(true));
    };
    attempt();
  });
}

function assertErrorShape(res, status) {
  assert.equal(res.status, status);
  assert.equal(res.json && res.json.ok, false);
  assert.equal(typeof res.json.error, 'string');
  assert.equal(typeof res.json.message, 'string');
  assert.ok(res.json.message.length > 0);
}

/* ---------- P1 测试夹具：图片字节 / data URL ---------- */

function pngBytes(extra = 24) {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(extra, 7),
  ]);
}

function jpegBytes(extra = 8) {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(extra, 3)]);
}

function gifBytes(extra = 8) {
  return Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(extra, 2)]);
}

function webpBytes(extra = 8) {
  return Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    Buffer.from([0x24, 0, 0, 0]),
    Buffer.from('WEBP', 'ascii'),
    Buffer.from('VP8 ', 'ascii'),
    Buffer.alloc(extra, 1),
  ]);
}

function imageDataUrl(sub, bytes) {
  return `data:image/${sub};base64,${Buffer.from(bytes).toString('base64')}`;
}

function assetHeadersOk(res, mime) {
  assert.equal(res.headers['content-type'], mime);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.equal(res.headers['content-security-policy'], SANDBOX_ASSET_CSP);
  assert.equal(res.headers['content-security-policy'], "default-src 'none'; sandbox");
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  assert.equal(res.headers['access-control-allow-credentials'], undefined);
}

/* ------------------------------------------------------------------ */
/* T1 绑定与 Host                                                      */
/* ------------------------------------------------------------------ */
test('T1 绑定与 Host：只监听 127.0.0.1，Host 白名单校验', async () => {
  const s = await startSandbox();
  try {
    const addr = s.server.address();
    assert.equal(addr.address, '127.0.0.1');
    assert.ok(addr.port > 0);
    assert.equal(s.port, addr.port);
    assert.equal(s.host, '127.0.0.1');
    assert.ok(isAllowedHost(`127.0.0.1:${s.port}`, s.port));
    assert.ok(isAllowedHost(`localhost:${s.port}`, s.port));
    assert.ok(!isAllowedHost(`127.0.0.1:${s.port + 1}`, s.port));
    assert.ok(!isAllowedHost('evil.example:1234', s.port));

    const bad = await rawRequest(s.port, {
      path: '/api/state',
      headers: { Host: 'evil.example:1234' },
    });
    assertErrorShape(bad, 403);

    const badPort = await rawRequest(s.port, {
      path: '/',
      headers: { Host: `127.0.0.1:${s.port + 1}` },
    });
    assertErrorShape(badPort, 403);

    const okLocal = await rawRequest(s.port, { path: '/', headers: { Host: `localhost:${s.port}` } });
    assert.equal(okLocal.status, 200);
    const okIp = await rawRequest(s.port, { path: '/' });
    assert.equal(okIp.status, 200);

    const src = fs.readFileSync(SERVER_FILE, 'utf8');
    assert.ok(!src.includes('0.0.0.0'), '服务端源码不应出现 0.0.0.0 绑定');
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T2 一次性口令与会话                                                 */
/* ------------------------------------------------------------------ */
test('T2 一次性口令与会话：timingSafeEqual、首次消费失效、HttpOnly cookie', async () => {
  const s = await startSandbox();
  try {
    const wrong = await doAuth(s.port, '0'.repeat(64));
    assert.ok([401, 403].includes(wrong.res.status));
    assert.equal(wrong.res.json.ok, false);

    const good = await doAuth(s.port, s.token);
    assert.equal(good.res.status, 200);
    assert.equal(good.res.json.ok, true);
    assert.match(good.setCookie, /HttpOnly/i);
    assert.match(good.setCookie, /SameSite=Strict/i);
    assert.match(good.setCookie, /Path=\//i);
    assert.match(good.cookie, /^roost_sandbox=[0-9a-f]{64}$/);

    const reuse = await doAuth(s.port, s.token);
    assert.ok([401, 403].includes(reuse.res.status));
    assert.equal(reuse.res.json.ok, false);

    const noCookieState = await rawRequest(s.port, { path: '/api/state' });
    assertErrorShape(noCookieState, 401);

    const noCookieStream = await rawRequest(s.port, { path: '/api/stream' });
    assertErrorShape(noCookieStream, 401);

    const fakeSid = await rawRequest(s.port, {
      path: '/api/state',
      headers: { Cookie: `roost_sandbox=${'a'.repeat(64)}` },
    });
    assertErrorShape(fakeSid, 401);

    const state = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: good.cookie } });
    assert.equal(state.status, 200);
    assert.equal(state.json.ok, true);
    assert.equal(state.json.self.name, '沙盒机器人');
    // P1：内置假用户扩充到 ≤10（保留 P0 三个身份）
    assert.ok(
      state.json.users.length >= 3 && state.json.users.length <= 10,
      `假用户数量应在 3..10：${state.json.users.length}`
    );
    for (const id of ['owner', 'member', 'stranger']) {
      assert.ok(state.json.users.some((u) => u.id === id), `应保留 P0 假身份 ${id}`);
    }
    for (const u of state.json.users) {
      assert.equal(u.persona, undefined, '公开用户元数据不应暴露 persona');
      assert.ok(u.avatar && typeof u.avatar.text === 'string' && Number.isInteger(u.avatar.tone));
    }
    assert.ok(Array.isArray(state.json.conversations));
    assert.ok(state.json.conversations.some((c) => c.id === 'group'));
    assert.ok(state.json.conversations.some((c) => c.id === 'private:owner'));
    assert.deepEqual(state.json.scenes, ['private', 'group']);
    assert.equal(state.json.model, 'echo');
    assert.ok(!state.text.includes(s.token), 'state 不应包含一次性口令');
    assert.ok(!state.text.includes('roost_sandbox'), 'state 不应包含 cookie/sid');
    assert.ok(!/Set-Cookie/i.test(JSON.stringify(state.headers)));
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T3 Origin / CSRF                                                    */
/* ------------------------------------------------------------------ */
test('T3 Origin/CSRF：跨站/缺 Origin/null/缺自定义头/错 Content-Type/跨站 Fetch 全拒且无 CORS 头', async () => {
  const s = await startSandbox();
  try {
    const auth = await doAuth(s.port, s.token);
    const cookie = auth.cookie;
    const base = { kind: 'private', userId: 'owner', text: '正常一条' };

    const ok = await postApi(s.port, cookie, '/api/send', base);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);

    const crossOrigin = await postApi(s.port, cookie, '/api/send', base, {
      Origin: 'https://evil.example',
    });
    assertErrorShape(crossOrigin, 403);

    const noOrigin = await rawRequest(s.port, {
      method: 'POST',
      path: '/api/send',
      headers: { Cookie: cookie, 'X-Roost-Sandbox': '1', 'Content-Type': 'application/json' },
      body: base,
    });
    assertErrorShape(noOrigin, 403);

    const nullOrigin = await postApi(s.port, cookie, '/api/send', base, { Origin: 'null' });
    assertErrorShape(nullOrigin, 403);

    const hostMismatch = await postApi(s.port, cookie, '/api/send', base, {
      Origin: `http://localhost:${s.port}`,
    });
    assertErrorShape(hostMismatch, 403);

    const noHeader = await rawRequest(s.port, {
      method: 'POST',
      path: '/api/send',
      headers: {
        Cookie: cookie,
        Origin: `http://127.0.0.1:${s.port}`,
        'Content-Type': 'application/json',
      },
      body: base,
    });
    assertErrorShape(noHeader, 403);

    const textPlain = await postApi(s.port, cookie, '/api/send', base, {
      'Content-Type': 'text/plain',
    });
    assertErrorShape(textPlain, 415);

    const crossSite = await postApi(s.port, cookie, '/api/send', base, {
      'Sec-Fetch-Site': 'cross-site',
    });
    assertErrorShape(crossSite, 403);

    const crossSiteGet = await rawRequest(s.port, {
      path: '/api/state',
      headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' },
    });
    assertErrorShape(crossSiteGet, 403);

    assert.ok(isAllowedOrigin(`http://127.0.0.1:${s.port}`, `127.0.0.1:${s.port}`));
    assert.ok(!isAllowedOrigin('null', `127.0.0.1:${s.port}`));
    assert.ok(!isAllowedOrigin('', `127.0.0.1:${s.port}`));

    for (const r of [ok, crossOrigin, noOrigin, nullOrigin, noHeader, textPlain, crossSite, crossSiteGet]) {
      assert.equal(r.headers['access-control-allow-origin'], undefined);
      assert.equal(r.headers['access-control-allow-credentials'], undefined);
    }
    const page = await rawRequest(s.port, { path: '/' });
    assert.equal(page.headers['access-control-allow-origin'], undefined);
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T4 安全头与静态                                                     */
/* ------------------------------------------------------------------ */
test('T4 安全头与静态：CSP/nosniff/no-store/no-referrer、无内联脚本/on*、无外部资源', async () => {
  const s = await startSandbox();
  try {
    for (const p of ['/', '/sandbox.css', '/sandbox.js']) {
      const r = await rawRequest(s.port, { path: p });
      assert.equal(r.status, 200, p);
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.equal(r.headers['referrer-policy'], 'no-referrer');
      const csp = r.headers['content-security-policy'];
      assert.ok(csp, `${p} 缺少 CSP`);
      assert.ok(csp.includes("default-src 'none'"));
      assert.ok(csp.includes("script-src 'self'"));
      assert.ok(csp.includes("style-src 'self'"));
      assert.ok(csp.includes("connect-src 'self'"));
      assert.ok(csp.includes("frame-ancestors 'none'"));
      assert.ok(csp.includes("object-src 'none'"));
      assert.ok(!csp.includes('unsafe-inline'));
      assert.ok(!csp.includes('unsafe-eval'));
      assert.equal(csp, SANDBOX_CSP);
    }

    const html = (await rawRequest(s.port, { path: '/' })).text;
    assert.ok(!/<script(?![^>]*\bsrc\s*=)/i.test(html), 'HTML 不应有内联脚本');
    assert.ok(!/<style/i.test(html), 'HTML 不应有内联样式块');
    assert.ok(!/\son[a-z]+\s*=/i.test(html), 'HTML 不应有 on* 事件属性');
    assert.ok(!/https?:\/\//i.test(html), 'HTML 不应引用外部资源');

    const css = fs.readFileSync(path.join(WEB_DIR, 'sandbox.css'), 'utf8');
    const js = fs.readFileSync(path.join(WEB_DIR, 'sandbox.js'), 'utf8');
    assert.ok(!/https?:\/\//i.test(css), 'CSS 不应引用外部资源');
    assert.ok(!/https?:\/\//i.test(js), '页面脚本不应引用外部资源');
    assert.ok(!/innerHTML/i.test(js), '页面脚本不应使用 innerHTML');
    assert.ok(!/@import/i.test(css));

    const unknown = await rawRequest(s.port, { path: '/nope' });
    assertErrorShape(unknown, 404);
    const traversal = await rawRequest(s.port, { path: '/..%2fpackage.json' });
    assertErrorShape(traversal, 404);
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T5 P0 全流程                                                        */
/* ------------------------------------------------------------------ */
test('T5 假入站 + 流式 SSE 全流程：snapshot → 入站 message → deltas → out message → done', async () => {
  const s = await startSandbox();
  try {
    const auth = await doAuth(s.port, s.token);
    const sse = await openSse(s.port, auth.cookie);
    assert.equal(sse.status, 200);
    assert.ok(String(sse.headers['content-type']).includes('text/event-stream'));
    await sse.waitFor((ev) => ev.some((e) => e.event === 'snapshot'));
    const snap = sse.events.find((e) => e.event === 'snapshot').data;
    assert.equal(snap.model, 'echo');
    assert.ok(snap.users.length >= 3 && snap.users.length <= 10);
    assert.equal(snap.messages.length, 0);

    const text = '在吗，今天天气不错';
    const sent = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text,
    });
    assert.equal(sent.status, 200);
    assert.equal(sent.json.ok, true);
    assert.equal(typeof sent.json.id, 'string');
    const replyId = sent.json.replyId;
    assert.ok(replyId);

    await sse.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === replyId), 10000);

    const inMsg = sse.events.find(
      (e) => e.event === 'message' && e.data.direction === 'in' && e.data.id === sent.json.id
    );
    const outMsg = sse.events.find(
      (e) => e.event === 'message' && e.data.direction === 'out' && e.data.id === replyId
    );
    const deltas = sse.events.filter((e) => e.event === 'delta' && e.data.id === replyId);
    const doneIdx = sse.events.findIndex((e) => e.event === 'done' && e.data.id === replyId);
    assert.ok(inMsg, '应收到入站 message');
    assert.ok(outMsg, '应收到出站 message');
    assert.ok(deltas.length >= 12 && deltas.length <= 24, `分段数应在 12-24：${deltas.length}`);

    const firstDeltaIdx = sse.events.findIndex((e) => e.event === 'delta' && e.data.id === replyId);
    const outIdx = sse.events.indexOf(outMsg);
    const inIdx = sse.events.indexOf(inMsg);
    assert.ok(inIdx < firstDeltaIdx, '入站 message 应在 delta 之前');
    assert.ok(firstDeltaIdx < outIdx, 'delta 应在 out message 之前');
    assert.ok(outIdx < doneIdx, 'out message 应在 done 之前');

    const joined = deltas.map((e) => e.data.delta).join('');
    assert.equal(joined, outMsg.data.text);
    assert.equal(outMsg.data.userName, '沙盒机器人');
    assert.equal(outMsg.data.direction, 'out');
    assert.ok(joined.includes('（沙盒假模型回显）'));
    assert.ok(joined.includes(text.slice(0, 80)));
    assert.equal(outMsg.data.text, echoModel(text, { kind: 'private', userName: '主人' }));

    const state = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
    assert.equal(state.json.messages.length, 2);
    assert.deepEqual(
      state.json.messages.map((m) => m.direction),
      ['in', 'out']
    );
    assert.deepEqual(
      state.json.messages.map((m) => m.seq),
      [1, 2]
    );
    assert.equal(state.json.messages[0].text, text);
    assert.equal(state.json.messages[1].text, outMsg.data.text);
    assert.equal(state.json.messages[1].userName, '沙盒机器人');

    // 纯函数：分段数与拼接守恒
    const full = echoModel('x'.repeat(300), { kind: 'group', userName: '小群友' });
    const parts = splitSegments(full);
    assert.ok(parts.length >= 12 && parts.length <= 24);
    assert.equal(parts.join(''), full);
    assert.equal(echoModel('a'.repeat(200), { kind: 'private', userName: '主人' }).includes('a'.repeat(80)), true);
    assert.ok(!echoModel('a'.repeat(200), { kind: 'private', userName: '主人' }).includes('a'.repeat(81)));

    sse.close();
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T6 群聊 / 点名 / 排队 / 清空                                        */
/* ------------------------------------------------------------------ */
test('T6 群聊/点名/排队/清空：mentioned 区分、FIFO 不串 id、reset 清空并取消进行中回复', async () => {
  const s = await startSandbox();
  try {
    const auth = await doAuth(s.port, s.token);
    const sse = await openSse(s.port, auth.cookie);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'snapshot'));

    const m1 = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'group',
      userId: 'member',
      text: '群里点名测试',
      mentioned: true,
    });
    assert.equal(m1.status, 200);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === m1.json.replyId), 10000);

    const m2 = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'group',
      userId: 'stranger',
      text: '群里没点名',
      mentioned: false,
    });
    assert.equal(m2.status, 200);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === m2.json.replyId), 10000);

    let state = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
    const ins = state.json.messages.filter((m) => m.direction === 'in');
    assert.equal(ins.length, 2);
    assert.equal(ins[0].mentioned, true);
    assert.equal(ins[0].kind, 'group');
    assert.equal(ins[0].userId, 'member');
    assert.equal(ins[0].userName, '小群友');
    assert.equal(ins[1].mentioned, false);
    assert.equal(ins[1].userId, 'stranger');
    assert.equal(ins[1].userName, '路人');

    // 快速连发 2 条：FIFO、各自完整、不串 id
    const [q1, q2] = await Promise.all([
      postApi(s.port, auth.cookie, '/api/send', { kind: 'private', userId: 'owner', text: '排队一' }),
      postApi(s.port, auth.cookie, '/api/send', { kind: 'private', userId: 'owner', text: '排队二' }),
    ]);
    assert.equal(q1.status, 200);
    assert.equal(q2.status, 200);
    assert.notEqual(q1.json.replyId, q2.json.replyId);
    await sse.waitFor(
      (ev) =>
        ev.some((e) => e.event === 'done' && e.data.id === q1.json.replyId) &&
        ev.some((e) => e.event === 'done' && e.data.id === q2.json.replyId),
      12000
    );

    const outOf = (id) => sse.events.find((e) => e.event === 'message' && e.data.id === id).data;
    const deltasOf = (id) => sse.events.filter((e) => e.event === 'delta' && e.data.id === id);
    const out1 = outOf(q1.json.replyId);
    const out2 = outOf(q2.json.replyId);
    assert.equal(deltasOf(q1.json.replyId).map((e) => e.data.delta).join(''), out1.text);
    assert.equal(deltasOf(q2.json.replyId).map((e) => e.data.delta).join(''), out2.text);
    assert.ok(out1.text.includes('排队一') && !out1.text.includes('排队二'));
    assert.ok(out2.text.includes('排队二') && !out2.text.includes('排队一'));
    const idx = (pred) => sse.events.findIndex(pred);
    const lastDelta1 = sse.events.map((e, i) => ({ e, i })).filter(({ e }) => e.event === 'delta' && e.data.id === q1.json.replyId).pop().i;
    const firstDelta2 = idx((e) => e.event === 'delta' && e.data.id === q2.json.replyId);
    assert.ok(lastDelta1 < firstDelta2, 'FIFO：第一条回复完成后才开始第二条');
    assert.ok(
      idx((e) => e.event === 'done' && e.data.id === q1.json.replyId) < firstDelta2,
      '第一条 done 应在第二条 delta 之前'
    );

    // 消息环上限 300
    const ring = [];
    for (let i = 0; i < 305; i++) ringPush(ring, i, SANDBOX_LIMITS.maxMessages);
    assert.equal(ring.length, 300);
    assert.equal(ring[0], 5);
    assert.equal(ring[299], 304);

    // reset：取消进行中回复、清空环与序号、广播 reset
    const beforeReset = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '重置前发送',
    });
    assert.equal(beforeReset.status, 200);
    const resetRes = await postApi(s.port, auth.cookie, '/api/reset', {});
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.ok, true);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'reset'));
    const resetIndex = sse.events.findIndex((e) => e.event === 'reset');
    await sleep(650);
    assert.ok(
      !sse.events.slice(resetIndex).some((e) => e.event === 'done' && e.data.id === beforeReset.json.replyId),
      'reset 后旧回复不应再发 done'
    );
    assert.ok(
      !sse.events.slice(resetIndex).some((e) => e.event === 'message'),
      'reset 后旧回复不应再发 message'
    );
    state = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
    assert.equal(state.json.messages.length, 0);
    assert.equal(state.json.seq, 0);
    assert.equal(s.stats().replyTimers, 0);
    assert.equal(s.stats().messages, 0);

    sse.close();
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T7 SSE 管理                                                         */
/* ------------------------------------------------------------------ */
test('T7 SSE 管理：未认证 401、上限 8 第 9 个 503、断开计数回落、心跳与定时器清理', async () => {
  const s = await startSandbox();
  try {
    const unauth = await rawRequest(s.port, { path: '/api/stream' });
    assertErrorShape(unauth, 401);
    const auth = await doAuth(s.port, s.token);
    const clients = [];
    for (let i = 0; i < 8; i++) {
      const c = await openSse(s.port, auth.cookie);
      assert.equal(c.status, 200, `第 ${i + 1} 个连接应成功`);
      clients.push(c);
    }
    await waitUntil(() => s.stats().sse === 8, 2000);
    assert.equal(s.stats().sse, 8);

    const ninth = await rawRequest(s.port, {
      path: '/api/stream',
      headers: { Cookie: auth.cookie, Accept: 'text/event-stream' },
    });
    assertErrorShape(ninth, 503);
    assert.equal(ninth.json.error, 'too_many_connections');

    clients[0].close();
    assert.ok(await waitUntil(() => s.stats().sse === 7, 3000), '断开后连接计数应回落');
    for (const c of clients.slice(1)) c.close();
    assert.ok(await waitUntil(() => s.stats().sse === 0, 3000));
  } finally {
    await s.close();
  }
  assert.equal(s.stats().timers, 0, 'stop 后不应残留定时器');
  assert.equal(s.stats().heartbeats, 0);
  assert.equal(s.stats().sse, 0);

  const hb = await startSandbox({ heartbeatMs: 60 });
  try {
    const auth = await doAuth(hb.port, hb.token);
    const sse = await openSse(hb.port, auth.cookie);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'comment' && String(e.data).includes('ping')), 2000);
    sse.close();
  } finally {
    await hb.close();
  }
  assert.equal(hb.stats().timers, 0, '关闭后心跳定时器应清空');
});

/* ------------------------------------------------------------------ */
/* T8 输入校验与限流                                                   */
/* ------------------------------------------------------------------ */
test('T8 输入校验与限流：空白/超长/非法 JSON/未知用户/超体/错类型 400/413/415，auth 超频 429', async () => {
  const s = await startSandbox();
  try {
    const auth = await doAuth(s.port, s.token);
    const cookie = auth.cookie;

    const blank = await postApi(s.port, cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '   ',
    });
    assertErrorShape(blank, 400);
    assert.equal(blank.json.error, 'empty_text');

    const tooLong = await postApi(s.port, cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: 'a'.repeat(4001),
    });
    assertErrorShape(tooLong, 413);
    assert.equal(tooLong.json.error, 'text_too_long');

    const unknownUser = await postApi(s.port, cookie, '/api/send', {
      kind: 'private',
      userId: 'nobody',
      text: '你好',
    });
    assertErrorShape(unknownUser, 400);
    assert.equal(unknownUser.json.error, 'unknown_user');

    const badKind = await postApi(s.port, cookie, '/api/send', {
      kind: 'guild',
      userId: 'owner',
      text: '你好',
    });
    assertErrorShape(badKind, 400);

    const badJson = await rawRequest(s.port, {
      method: 'POST',
      path: '/api/send',
      headers: authHeaders(s.port, { Cookie: cookie, 'Content-Type': 'application/json' }),
      body: '{bad',
    });
    assertErrorShape(badJson, 400);
    assert.equal(badJson.json.error, 'bad_json');

    const wrongType = await postApi(s.port, cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '你好',
    }, { 'Content-Type': 'text/plain' });
    assertErrorShape(wrongType, 415);

    const huge = await postApi(s.port, cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: 'x'.repeat(70 * 1024),
    });
    assertErrorShape(huge, 413);
    assert.equal(huge.json.error, 'payload_too_large');

    // 校验函数纯函数边界
    assert.equal(validateSendInput({ kind: 'private', userId: 'owner', text: 'ok' }).ok, true);
    assert.equal(validateSendInput({ kind: 'group', userId: 'owner', text: 'ok', mentioned: true }).value.mentioned, true);
    assert.equal(validateSendInput({ kind: 'private', userId: 'owner', text: 'ok', mentioned: true }).value.mentioned, false);
    assert.ok(SANDBOX_USERS.length >= 3 && SANDBOX_USERS.length <= 10);
  } finally {
    await s.close();
  }

  // auth 限速：同一秒 6 次尝试 → 5 个 401 + 1 个 429
  const s2 = await startSandbox();
  try {
    const results = await Promise.all(
      Array.from({ length: 6 }, () => doAuth(s2.port, 'f'.repeat(64)))
    );
    const statuses = results.map((r) => r.res.status).sort();
    assert.equal(statuses.filter((x) => x === 429).length, 1, `应有 1 个 429：${statuses}`);
    assert.equal(statuses.filter((x) => x === 401 || x === 403).length, 5);
    const limited = results.find((r) => r.res.status === 429);
    assertErrorShape(limited.res, 429);
    assert.equal(limited.res.json.error, 'rate_limited');
  } finally {
    await s2.close();
  }
});

/* ------------------------------------------------------------------ */
/* T10 数据隔离                                                        */
/* ------------------------------------------------------------------ */
test('T10 数据隔离：不碰 DSH_ROOST_DATA 哨兵目录、临时目录默认删、keepData 保留', async () => {
  const sentinelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roost-sentinel-'));
  const marker = path.join(sentinelDir, 'marker.txt');
  const cfg = path.join(sentinelDir, 'config.json');
  fs.writeFileSync(marker, 'sentinel-content-188');
  fs.writeFileSync(cfg, '{"sentinel":true}');
  const before = {
    entries: fs.readdirSync(sentinelDir).sort(),
    markerText: fs.readFileSync(marker, 'utf8'),
    markerMtime: fs.statSync(marker).mtimeMs,
    cfgText: fs.readFileSync(cfg, 'utf8'),
    cfgMtime: fs.statSync(cfg).mtimeMs,
  };
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = sentinelDir;
  let s;
  let kept;
  try {
    s = await startSandbox();
    assert.ok(s.tmpDir.startsWith(path.join(os.tmpdir(), 'roost-sandbox-')));
    assert.notEqual(path.resolve(s.tmpDir), path.resolve(sentinelDir));
    const auth = await doAuth(s.port, s.token);
    const send = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '隔离检查',
    });
    assert.equal(send.status, 200);
    const finished = await waitUntil(async () => {
      const st = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
      return st.json.messages.length === 2;
    }, 8000);
    assert.ok(finished, '假回复应完成');
    const reset = await postApi(s.port, auth.cookie, '/api/reset', {});
    assert.equal(reset.status, 200);
    const tmpDir = s.tmpDir;
    await s.close();
    assert.equal(fs.existsSync(tmpDir), false, '默认 close 后应删除临时目录');

    assert.deepEqual(fs.readdirSync(sentinelDir).sort(), before.entries);
    assert.equal(fs.readFileSync(marker, 'utf8'), before.markerText);
    assert.equal(fs.statSync(marker).mtimeMs, before.markerMtime);
    assert.equal(fs.readFileSync(cfg, 'utf8'), before.cfgText);
    assert.equal(fs.statSync(cfg).mtimeMs, before.cfgMtime);

    kept = await startSandbox({ keepData: true });
    assert.equal(fs.existsSync(kept.tmpDir), true);
    await kept.close();
    assert.equal(fs.existsSync(kept.tmpDir), true, 'keepData 应保留临时目录');
  } finally {
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
    if (s && fs.existsSync(s.tmpDir)) fs.rmSync(s.tmpDir, { recursive: true, force: true });
    if (kept && fs.existsSync(kept.tmpDir)) fs.rmSync(kept.tmpDir, { recursive: true, force: true });
    fs.rmSync(sentinelDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* T11 零外呼                                                          */
/* ------------------------------------------------------------------ */
test('T11 零外呼：静态扫描无宿主依赖/无外呼 API，运行时替换 fetch 为抛错桩仍走通', async () => {
  const files = [
    SERVER_FILE,
    CLI,
    path.join(WEB_DIR, 'sandbox.js'),
    path.join(WEB_DIR, 'index.html'),
    path.join(WEB_DIR, 'sandbox.css'),
  ];
  const importRe = /(?:from|import)\s*\(?\s*['"][^'"]*(?:host\.js|roost-host\.js|channel\.js|api-v1\.js)['"]/;
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(!importRe.test(src), `${path.basename(file)} 不应 import 宿主/通道模块`);
    assert.ok(!src.includes('fetch('), `${path.basename(file)} 不应出现 fetch(`);
    assert.ok(!src.includes('http.request'), `${path.basename(file)} 不应出现 http.request`);
    assert.ok(!src.includes('WebSocket'), `${path.basename(file)} 不应出现 WebSocket`);
  }
  const serverSrc = fs.readFileSync(SERVER_FILE, 'utf8');
  assert.ok(!serverSrc.includes('DSH_ROOST_DATA'), '服务端不应读取 DSH_ROOST_DATA');
  assert.ok(!serverSrc.includes('roost-host'), '服务端不应引用 roost-host');

  const oldFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('沙盒不应发起网络请求');
  };
  const s = await startSandbox();
  try {
    const auth = await doAuth(s.port, s.token);
    const sse = await openSse(s.port, auth.cookie);
    const sent = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '无外呼测试',
    });
    assert.equal(sent.status, 200);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === sent.json.replyId), 10000);
    const out = sse.events.find((e) => e.event === 'message' && e.data.id === sent.json.replyId);
    assert.ok(out.data.text.includes('无外呼测试'));
    sse.close();
  } finally {
    globalThis.fetch = oldFetch;
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T12 CLI 生命周期                                                    */
/* ------------------------------------------------------------------ */
test('T12 CLI 生命周期：--host 拒绝、URL 打印与认证、优雅退出码 0、临时目录清理、端口释放', async () => {
  /**
   * 并发负载下 node 启动 / 优雅关闭都会变慢：8s 余量在 16 路并行实测里
   * T12 已接近 6–8s。统一放宽到 20s，断言判据不变。
   */
  const SYNC_TIMEOUT = 20000;
  const READY_TIMEOUT = 20000;
  const EXIT_TIMEOUT = 15000;
  const hostRejected = spawnSync(process.execPath, [CLI, '--host', '0.0.0.0'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: SYNC_TIMEOUT,
  });
  assert.notEqual(hostRejected.status, 0, '--host 应非 0 退出');
  assert.match(String(hostRejected.stderr), /--host/);

  const help = spawnSync(process.execPath, [CLI, '--help'], { cwd: ROOT, encoding: 'utf8', timeout: SYNC_TIMEOUT });
  assert.equal(help.status, 0);
  assert.match(String(help.stdout), /用法/);

  const parseUrl = (text) => {
    const m = String(text).match(/http:\/\/127\.0\.0\.1:(\d+)\/#token=([0-9a-f]{64})/);
    return m ? { port: Number(m[1]), token: m[2] } : null;
  };

  /**
   * 每个 T12 用独立 TMP 基目录：CLI 的 os.tmpdir() 走 TEMP/TMP/TMPDIR，
   * 临时目录清理断言只数本用例的目录，不再把并行测试进程的 roost-sandbox-*
   * 误判成残留（16 路并发下原写法会随机失败在「优雅退出后应清理临时目录」），
   * 也避免 Windows 分支误删别的进程正在用的临时目录。
   */
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'roost-t12-'));
  const childEnv = { ...process.env, TEMP: tmpBase, TMP: tmpBase, TMPDIR: tmpBase };
  const liveChildren = new Set();
  let keptDir = null;
  const track = (c) => {
    liveChildren.add(c);
    c.once('exit', () => liveChildren.delete(c));
    return c;
  };
  const stopChild = async (c, signal = 'SIGTERM') => {
    if (!c || c.exitCode !== null || c.signalCode !== null) return;
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try { c.kill('SIGKILL'); } catch { /* 已退 */ }
        finish();
      }, 3000);
      timer.unref?.();
      c.once('exit', finish);
      try { c.kill(signal); } catch { finish(); }
    });
  };

  try {
    // 直接 spawn：验证 URL 打印与 token 认证
    const beforeTmp = new Set(listSandboxTmp(tmpBase));
    const child = track(spawn(process.execPath, [CLI, '--port', '0'], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv,
    }));
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      out += c;
    });
    let parsed = null;
    const gotUrl = await waitUntil(() => {
      parsed = parseUrl(out);
      return !!parsed;
    }, READY_TIMEOUT);
    assert.ok(gotUrl, `CLI 应打印入口 URL，实际 stdout=${JSON.stringify(out)}`);
    const directAuth = await doAuth(parsed.port, parsed.token);
    assert.equal(directAuth.res.status, 200);
    const directState = await rawRequest(parsed.port, {
      path: '/api/state',
      headers: { Cookie: directAuth.cookie },
    });
    assert.equal(directState.status, 200);
    const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    child.kill('SIGTERM');
    const exit = await exitPromise;
    if (process.platform === 'win32') {
      // Windows 上 child.kill 是强制终止，不触发 JS 信号处理器；清理本次残留并让下面的 wrapper 验证优雅路径
      assert.ok(exit.code !== 0 || exit.signal);
      for (const name of listSandboxTmp(tmpBase)) {
        if (!beforeTmp.has(name)) {
          fs.rmSync(path.join(tmpBase, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }
    } else {
      assert.equal(exit.code, 0, `SIGTERM 后退出码应为 0（实际 ${JSON.stringify(exit)}）`);
      assert.ok(await waitPortClosed(parsed.port, EXIT_TIMEOUT), '退出后端口应释放');
      const after = listSandboxTmp(tmpBase).filter((n) => !beforeTmp.has(n));
      assert.equal(after.length, 0, `退出后不应残留临时目录：${after.join(',')}`);
    }

    // 优雅关闭路径（Windows 用 IPC 触发同一 SIGTERM 处理器；POSIX 用真实 SIGTERM 由上面覆盖）
    const wrapperCode = [
      'const u = process.argv[1];',
      'const extra = process.argv.slice(2);',
      'process.argv = [process.argv[0], "sandbox.mjs", ...extra];',
      'process.on("message", (m) => { if (m === "term") process.emit("SIGTERM"); });',
      'import(u);',
    ].join(' ');
    const runWrapper = (extraArgs = []) => {
      const c = track(spawn(process.execPath, ['-e', wrapperCode, pathToFileURL(CLI).href, ...extraArgs], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: childEnv,
      }));
      let stdout = '';
      let stderr = '';
      c.stdout.setEncoding('utf8');
      c.stderr.setEncoding('utf8');
      c.stdout.on('data', (d) => {
        stdout += d;
      });
      c.stderr.on('data', (d) => {
        stderr += d;
      });
      return { c, getOut: () => stdout, getErr: () => stderr };
    };

    const beforeGraceful = new Set(listSandboxTmp(tmpBase));
    const g = runWrapper(['--port', '0']);
    let gParsed = null;
    const gReady = await waitUntil(() => {
      gParsed = parseUrl(g.getOut());
      return !!gParsed;
    }, READY_TIMEOUT);
    assert.ok(gReady, `优雅路径应打印入口 URL，实际 stdout=${JSON.stringify(g.getOut())}`);
    const gAuth = await doAuth(gParsed.port, gParsed.token);
    assert.equal(gAuth.res.status, 200);
    const gExitP = new Promise((resolve) => g.c.once('exit', (code, signal) => resolve({ code, signal })));
    g.c.send('term');
    const gExit = await gExitP;
    assert.equal(gExit.code, 0, `优雅退出码应为 0（实际 ${JSON.stringify(gExit)}）`);
    assert.ok(await waitPortClosed(gParsed.port, EXIT_TIMEOUT), '优雅退出后端口应释放');
    assert.ok(
      await waitUntil(() => listSandboxTmp(tmpBase).filter((n) => !beforeGraceful.has(n)).length === 0, EXIT_TIMEOUT),
      '优雅退出后应清理临时目录'
    );

    // --keep-data：保留临时目录并在 stderr 打印路径
    const k = runWrapper(['--port', '0', '--keep-data']);
    let kParsed = null;
    const kReady = await waitUntil(() => {
      kParsed = parseUrl(k.getOut());
      return !!kParsed;
    }, READY_TIMEOUT);
    assert.ok(kReady, '--keep-data 应正常启动');
    const kAuth = await doAuth(kParsed.port, kParsed.token);
    assert.equal(kAuth.res.status, 200);
    const keptMatch = await waitUntil(() => /临时目录保留：(.+)/.test(k.getErr()), EXIT_TIMEOUT);
    assert.ok(keptMatch, `--keep-data 应打印临时目录：${k.getErr()}`);
    keptDir = k.getErr().match(/临时目录保留：(.+)/)[1].trim();
    const kExitP = new Promise((resolve) => k.c.once('exit', (code, signal) => resolve({ code, signal })));
    k.c.send('term');
    const kExit = await kExitP;
    assert.equal(kExit.code, 0);
    assert.equal(fs.existsSync(keptDir), true, '--keep-data 应保留临时目录');
    fs.rmSync(keptDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    keptDir = null;
  } finally {
    // 失败路径也收干净：杀掉还活着的 CLI/wrapper，删掉本用例临时基目录，避免拖住测试进程退出
    for (const c of [...liveChildren]) await stopChild(c);
    if (keptDir) {
      try { fs.rmSync(keptDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  }
});

/* ------------------------------------------------------------------ */
/* T13 回归                                                            */
/* ------------------------------------------------------------------ */
test('T13 回归：node --check、check-lifecycle、check:ts-sync、pack 不含 scripts/sandbox*', async () => {
  for (const file of [SERVER_FILE, CLI, path.join(WEB_DIR, 'sandbox.js')]) {
    const r = spawnSync(process.execPath, ['--check', file], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(r.status, 0, `node --check 失败：${file}\n${r.stderr}`);
  }

  const lifecycle = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-lifecycle.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(lifecycle.status, 0, `check-lifecycle 失败：\n${lifecycle.stdout}\n${lifecycle.stderr}`);

  const tsSync = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-ts.mjs'), '--check'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(tsSync.status, 0, `check:ts-sync 失败：\n${tsSync.stdout}\n${tsSync.stderr}`);

  const pack = spawnSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: true,
    timeout: 120000,
  });
  assert.equal(pack.status, 0, `npm pack --dry-run 失败：\n${pack.stdout}\n${pack.stderr}`);
  const text = String(pack.stdout);
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  assert.ok(start >= 0 && end > start, `无法解析 npm pack 输出：${text.slice(0, 400)}`);
  const data = JSON.parse(text.slice(start, end + 1));
  const files = data[0].files.map((f) => f.path);
  const addedFiles = [
    'src/host-online-media.js', 'src/host-broker-deps.js', 'src/host-persona-switch.js',
    'src/group-settings.js', 'src/turn-request.js', 'src/autotelic-revisit.js',
    'docs/接话判定第二波.md', 'src/ext-command-catalog.js',
  ];
  assert.equal(files.length, 372, '基线 364 项与 D1、D4、D7 新增的 8 项必须同时入包');
  for (const name of addedFiles) assert.ok(files.includes(name), '缺少 ' + name);
  assert.equal(files.filter(f => !addedFiles.includes(f)).length, 364);
  assert.ok(files.includes('icon.svg'), '品牌图标 icon.svg 应进包');
  assert.ok(files.includes('src/turn-context.js'), '当轮动态上下文模块 src/turn-context.js 应进包');
  assert.ok(!files.some((f) => f.startsWith('scripts/sandbox')), 'scripts/sandbox* 不应进包');
  assert.ok(!files.some((f) => f.startsWith('test/sandbox')), 'test/sandbox* 不应进包');
});

/* ================================================================== */
/* P1（194）新增用例：假用户 / 图片资产 / since 重放 / 详情 / 隔离回归   */
/* ================================================================== */

/* ------------------------------------------------------------------ */
/* T14 合法图片上传 + 资产端点                                          */
/* ------------------------------------------------------------------ */
test('T14 P1 合法图片上传与资产端点：PNG/JPEG/GIF/WebP 可发送，/api/assets/<id> 带 cookie 取回且头正确', async () => {
  const s = await startSandbox({ deltaMs: 5 });
  try {
    const auth = await doAuth(s.port, s.token);
    const sse = await openSse(s.port, auth.cookie);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'snapshot'));

    const pngBuf = pngBytes(40);
    const jpegBuf = jpegBytes(12);
    const gifBuf = gifBytes(12);
    const webpBuf = webpBytes(12);
    const urls = [
      imageDataUrl('png', pngBuf),
      imageDataUrl('jpeg', jpegBuf),
      imageDataUrl('gif', gifBuf),
      imageDataUrl('webp', webpBuf),
    ];
    const sent = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '看图说话',
      attachments: urls,
    });
    assert.equal(sent.status, 200);
    assert.equal(sent.json.ok, true);
    assert.ok(Array.isArray(sent.json.attachments));
    assert.equal(sent.json.attachments.length, 4);
    for (const att of sent.json.attachments) {
      assert.match(att.id, /^[A-Za-z0-9_-]{1,64}$/);
      assert.equal(att.url, `/api/assets/${att.id}`);
      assert.ok(att.size > 0);
    }
    assert.deepEqual(
      sent.json.attachments.map((a) => a.mime),
      ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
    );

    await sse.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === sent.json.replyId), 8000);
    const outMsg = sse.events.find((e) => e.event === 'message' && e.data.id === sent.json.replyId);
    assert.ok(outMsg.data.text.includes('（含 4 张图片：[图片]）'));
    assert.ok(outMsg.data.text.includes('看图说话'));
    assert.equal(outMsg.data.conversationId, 'private:owner');

    const state = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
    assert.equal(state.json.assets, 4);
    const inMsg = state.json.messages.find((m) => m.id === sent.json.id);
    assert.equal(inMsg.conversationId, 'private:owner');
    assert.equal(inMsg.attachments.length, 4);
    assert.equal(inMsg.replyTo, null);
    assert.equal(inMsg.quote, null);
    assert.deepEqual(
      inMsg.attachments.map((a) => a.mime),
      ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
    );

    // 无 cookie → 401
    const noCookie = await rawRequest(s.port, { path: `/api/assets/${sent.json.attachments[0].id}` });
    assertErrorShape(noCookie, 401);

    // 带 cookie → 200，字节/类型/CSP/nosniff/no-store 正确
    const expected = [
      ['image/png', pngBuf],
      ['image/jpeg', jpegBuf],
      ['image/gif', gifBuf],
      ['image/webp', webpBuf],
    ];
    for (let i = 0; i < expected.length; i++) {
      const att = sent.json.attachments[i];
      const res = await rawRequest(s.port, {
        path: `/api/assets/${att.id}`,
        headers: { Cookie: auth.cookie },
      });
      assert.equal(res.status, 200, att.mime);
      assetHeadersOk(res, expected[i][0]);
      assert.ok(res.buffer.equals(expected[i][1]), `${att.mime} 字节应逐字节一致`);
      assert.equal(Number(res.headers['content-length']), expected[i][1].length);
      assert.ok(!res.text.includes(s.token));
      assert.ok(!res.text.includes('roost_sandbox'));
    }

    // image 单字段别名 + 空文本允许（有附件时）
    const single = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'alice',
      text: '',
      image: imageDataUrl('png', pngBuf),
    });
    assert.equal(single.status, 200);
    assert.equal(single.json.attachments.length, 1);
    const singleState = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
    const singleMsg = singleState.json.messages.find((m) => m.id === single.json.id);
    assert.equal(singleMsg.conversationId, 'private:alice');
    assert.equal(singleMsg.attachments.length, 1);
    assert.ok(singleMsg.text.includes('[图片]'));

    // files 数组别名
    const filesAlias = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'group',
      userId: 'member',
      text: '文件别名',
      mentioned: true,
      files: [imageDataUrl('png', pngBuf)],
    });
    assert.equal(filesAlias.status, 200);
    assert.equal(filesAlias.json.attachments.length, 1);

    // 附件只存内存：临时目录保持为空
    assert.deepEqual(fs.readdirSync(s.tmpDir), [], '附件不应落临时目录/磁盘');
    assert.equal(s.stats().assets, 6);
    sse.close();
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T15 附件拒绝矩阵                                                     */
/* ------------------------------------------------------------------ */
test('T15 P1 附件拒绝：SVG/HTML/伪造 magic/类型不符/超 5 个/超 5MB/缺字段/非法 JSON → 400', async () => {
  const s = await startSandbox({ deltaMs: 5 });
  try {
    const auth = await doAuth(s.port, s.token);
    const send = (body) =>
      postApi(s.port, auth.cookie, '/api/send', {
        kind: 'private',
        userId: 'owner',
        text: '拒绝测试',
        ...body,
      });

    const svg = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>').toString('base64')}`;
    const rSvg = await send({ attachments: [svg] });
    assertErrorShape(rSvg, 400);
    assert.equal(rSvg.json.error, 'unsupported_image_type');

    const rSvgPlain = await send({ attachments: ['data:image/svg+xml,<svg onload=alert(1)>'] });
    assertErrorShape(rSvgPlain, 400);

    const html = `data:text/html;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`;
    const rHtml = await send({ attachments: [html] });
    assertErrorShape(rHtml, 400);

    const fakeMagic = imageDataUrl('png', Buffer.from('<html><script>alert(1)</script>'));
    const rFake = await send({ attachments: [fakeMagic] });
    assertErrorShape(rFake, 400);
    assert.equal(rFake.json.error, 'bad_magic');

    const mismatch = imageDataUrl('png', jpegBytes());
    const rMismatch = await send({ attachments: [mismatch] });
    assertErrorShape(rMismatch, 400);
    assert.equal(rMismatch.json.error, 'mime_mismatch');

    const tiny = imageDataUrl('png', pngBytes(8));
    const rTooMany = await send({ attachments: Array.from({ length: 6 }, () => tiny) });
    assertErrorShape(rTooMany, 400);
    assert.equal(rTooMany.json.error, 'too_many_attachments');

    const big = imageDataUrl('png', pngBytes(Math.floor(2.6 * 1024 * 1024)));
    const rTooBig = await send({ attachments: [big, big] });
    assertErrorShape(rTooBig, 400);
    assert.equal(rTooBig.json.error, 'attachments_too_large');

    const rMissingField = await send({ attachments: [{}] });
    assertErrorShape(rMissingField, 400);
    assert.equal(rMissingField.json.error, 'bad_attachment');
    const rNullItem = await send({ attachments: [null] });
    assertErrorShape(rNullItem, 400);
    const rNotArray = await send({ attachments: 'not-an-array' });
    assertErrorShape(rNotArray, 400);
    assert.equal(rNotArray.json.error, 'bad_attachments');
    const rFilesNotArray = await send({ files: { dataUrl: tiny } });
    assertErrorShape(rFilesNotArray, 400);
    const rImageBad = await send({ image: 123 });
    assertErrorShape(rImageBad, 400);

    // 非法 JSON 仍 400
    const badJson = await rawRequest(s.port, {
      method: 'POST',
      path: '/api/send',
      headers: authHeaders(s.port, { Cookie: auth.cookie, 'Content-Type': 'application/json' }),
      body: '{bad',
    });
    assertErrorShape(badJson, 400);
    assert.equal(badJson.json.error, 'bad_json');

    // 纯函数边界
    assert.equal(detectImageMime(pngBytes()), 'png');
    assert.equal(detectImageMime(jpegBytes()), 'jpeg');
    assert.equal(detectImageMime(gifBytes()), 'gif');
    assert.equal(detectImageMime(webpBytes()), 'webp');
    assert.equal(detectImageMime(Buffer.from('<svg>')), '');
    assert.equal(validateAttachments([tiny]).ok, true);
    assert.equal(validateAttachments(Array.from({ length: 6 }, () => tiny)).ok, false);
    assert.equal(validateAttachments([svg]).ok, false);
    assert.equal(SANDBOX_LIMITS.maxAttachments, 5);
    assert.equal(SANDBOX_LIMITS.maxAttachmentBytes, 5 * 1024 * 1024);

    // 全部被拒：没有资产入表
    const state = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
    assert.equal(state.json.assets, 0);
    assert.equal(s.stats().assets, 0);
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T16 资产端点安全 / reset 清理                                        */
/* ------------------------------------------------------------------ */
test('T16 P1 资产端点安全：非法/穿越/编码/超长/未知 id → 404，无 cookie → 401，reset 后资产 404', async () => {
  const s = await startSandbox({ deltaMs: 5 });
  try {
    const auth = await doAuth(s.port, s.token);
    const sent = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '资产安全',
      attachments: [imageDataUrl('png', pngBytes())],
    });
    assert.equal(sent.status, 200);
    const id = sent.json.attachments[0].id;
    assert.match(id, /^[A-Za-z0-9_-]{1,64}$/);

    const okRes = await rawRequest(s.port, { path: `/api/assets/${id}`, headers: { Cookie: auth.cookie } });
    assert.equal(okRes.status, 200);
    assetHeadersOk(okRes, 'image/png');

    const badPaths = [
      '/api/assets/',
      '/api/assets',
      '/api/assets/unknown_id',
      '/api/assets/../x',
      '/api/assets/%2e%2e%2fx',
      '/api/assets/..%2Fx',
      `/api/assets/${'a'.repeat(65)}`,
      '/api/assets/abc%00def',
      '/api/assets/abc/def',
      '/api/assets/%20',
      `/api/assets/${id}%20`,
    ];
    for (const p of badPaths) {
      const r = await rawRequest(s.port, { path: p, headers: { Cookie: auth.cookie } });
      assertErrorShape(r, 404);
      assert.equal(r.json.error, 'not_found');
      assert.ok(!r.text.includes(s.token));
      assert.ok(!r.text.includes('roost_sandbox'));
    }

    const noCookie = await rawRequest(s.port, { path: `/api/assets/${id}` });
    assertErrorShape(noCookie, 401);

    const wrongMethod = await postApi(s.port, auth.cookie, `/api/assets/${id}`, {});
    assertErrorShape(wrongMethod, 405);

    const reset = await postApi(s.port, auth.cookie, '/api/reset', {});
    assert.equal(reset.status, 200);
    const afterReset = await rawRequest(s.port, { path: `/api/assets/${id}`, headers: { Cookie: auth.cookie } });
    assertErrorShape(afterReset, 404);
    const state = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
    assert.equal(state.json.assets, 0);
    assert.equal(s.stats().assets, 0);
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T17 假用户列表与切换                                                 */
/* ------------------------------------------------------------------ */
test('T17 P1 假用户与切换：列表 ≤10 含原 3 身份、元数据脱敏、发送归属/私聊分栏正确、越界用户 400', async () => {
  const s = await startSandbox({ deltaMs: 5 });
  try {
    const auth = await doAuth(s.port, s.token);
    const sse = await openSse(s.port, auth.cookie);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'snapshot'));

    const state0 = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
    assert.ok(state0.json.users.length >= 3 && state0.json.users.length <= 10);
    assert.ok(SANDBOX_USERS.length <= 10);
    const ids = state0.json.users.map((u) => u.id);
    for (const id of ['owner', 'member', 'stranger', 'alice', 'dave']) {
      assert.ok(ids.includes(id), `应包含假用户 ${id}`);
    }
    assert.equal(new Set(ids).size, ids.length, '假用户 id 不应重复');
    for (const u of state0.json.users) {
      assert.equal(typeof u.id, 'string');
      assert.equal(typeof u.name, 'string');
      assert.equal(typeof u.label, 'string');
      assert.ok(u.kind === 'private' || u.kind === 'group');
      assert.equal(typeof u.role, 'string');
      assert.equal(typeof u.avatar.text, 'string');
      assert.ok(u.avatar.tone >= 0 && u.avatar.tone < 6);
      assert.equal(u.persona, undefined);
    }
    assert.ok(!state0.text.includes(s.token));
    assert.ok(!state0.text.includes('roost_sandbox'));
    const convs = state0.json.conversations;
    assert.ok(convs.some((c) => c.id === 'private:owner'));
    assert.ok(convs.some((c) => c.id === 'private:alice'));
    assert.ok(convs.some((c) => c.id === 'group'));
    assert.equal(conversationIdOf('private', 'alice'), 'private:alice');
    assert.equal(conversationIdOf('group', 'alice'), 'group');

    const publicList = publicUsers();
    assert.ok(publicList.length <= 10);
    assert.ok(!JSON.stringify(publicList).includes('persona'));
    assert.ok(publicConversations().some((c) => c.id === 'group'));

    // 切换假用户发送：归属与私聊分栏
    const a1 = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'alice',
      text: '来自阿狸',
    });
    assert.equal(a1.status, 200);
    const d1 = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'dave',
      text: '来自阿哲',
    });
    assert.equal(d1.status, 200);
    const g1 = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'group',
      userId: 'bob',
      text: '来自老白',
      mentioned: true,
    });
    assert.equal(g1.status, 200);
    await sse.waitFor(
      (ev) =>
        ev.some((e) => e.event === 'done' && e.data.id === a1.json.replyId) &&
        ev.some((e) => e.event === 'done' && e.data.id === d1.json.replyId) &&
        ev.some((e) => e.event === 'done' && e.data.id === g1.json.replyId),
      10000
    );

    const state = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
    const mAlice = state.json.messages.find((m) => m.id === a1.json.id);
    assert.equal(mAlice.userId, 'alice');
    assert.equal(mAlice.userName, '阿狸');
    assert.equal(mAlice.conversationId, 'private:alice');
    assert.equal(mAlice.kind, 'private');
    const outAlice = state.json.messages.find((m) => m.id === a1.json.replyId);
    assert.equal(outAlice.conversationId, 'private:alice');
    assert.ok(outAlice.text.includes('发言人：阿狸'));

    const mDave = state.json.messages.find((m) => m.id === d1.json.id);
    assert.equal(mDave.userId, 'dave');
    assert.equal(mDave.conversationId, 'private:dave');
    assert.notEqual(mDave.conversationId, mAlice.conversationId);

    const mBob = state.json.messages.find((m) => m.id === g1.json.id);
    assert.equal(mBob.userId, 'bob');
    assert.equal(mBob.userName, '老白');
    assert.equal(mBob.conversationId, 'group');
    assert.equal(mBob.mentioned, true);

    // 越界 / 原型键 / 非字符串用户 → 400 unknown_user
    for (const badUser of ['nobody', '__proto__', 'constructor', 'toString', '', 'owner2']) {
      const r = await postApi(s.port, auth.cookie, '/api/send', {
        kind: 'private',
        userId: badUser,
        text: '越界用户',
      });
      assertErrorShape(r, 400);
      assert.equal(r.json.error, 'unknown_user');
    }
    const numUser = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 123,
      text: '越界用户',
    });
    assertErrorShape(numUser, 400);
    assert.equal(numUser.json.error, 'unknown_user');
    sse.close();
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T18 群聊 @ / 引用 / 消息详情字段                                     */
/* ------------------------------------------------------------------ */
test('T18 P1 群聊 @/引用与消息详情字段：mentioned/replyTo/quote 回显与校验', async () => {
  const s = await startSandbox({ deltaMs: 5 });
  try {
    const auth = await doAuth(s.port, s.token);
    const sse = await openSse(s.port, auth.cookie);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'snapshot'));

    const first = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'group',
      userId: 'member',
      text: '第一条群消息',
      mentioned: true,
    });
    assert.equal(first.status, 200);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === first.json.replyId), 8000);

    const quoted = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'group',
      userId: 'stranger',
      text: '引用回复一条',
      mentioned: false,
      replyTo: first.json.id,
    });
    assert.equal(quoted.status, 200);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === quoted.json.replyId), 8000);

    const state = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
    const m2 = state.json.messages.find((m) => m.id === quoted.json.id);
    assert.equal(m2.direction, 'in');
    assert.equal(m2.kind, 'group');
    assert.equal(m2.conversationId, 'group');
    assert.equal(m2.userId, 'stranger');
    assert.equal(m2.userName, '路人');
    assert.equal(m2.mentioned, false);
    assert.equal(m2.replyTo, first.json.id);
    assert.ok(m2.quote && typeof m2.quote === 'object');
    assert.equal(m2.quote.id, first.json.id);
    assert.equal(m2.quote.userId, 'member');
    assert.equal(m2.quote.userName, '小群友');
    assert.equal(m2.quote.text, '第一条群消息');
    assert.equal(m2.quote.direction, 'in');
    assert.equal(typeof m2.seq, 'number');
    assert.equal(typeof m2.at, 'number');
    assert.ok(Array.isArray(m2.attachments));

    const out2 = state.json.messages.find((m) => m.id === quoted.json.replyId);
    assert.equal(out2.direction, 'out');
    assert.equal(out2.conversationId, 'group');
    assert.ok(out2.text.includes('（引用 小群友：「第一条群消息」）'));
    assert.ok(out2.text.includes('引用回复一条'));

    // 详情字段完整（in / out 都带统一结构）
    for (const m of state.json.messages) {
      for (const key of ['id', 'seq', 'direction', 'kind', 'conversationId', 'userId', 'userName', 'text', 'mentioned', 'replyTo', 'quote', 'attachments', 'at']) {
        assert.ok(Object.prototype.hasOwnProperty.call(m, key), `消息应包含详情字段 ${key}`);
      }
    }

    const unknownReply = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'group',
      userId: 'member',
      text: '引用不存在',
      replyTo: 'm999999',
    });
    assertErrorShape(unknownReply, 400);
    assert.equal(unknownReply.json.error, 'unknown_reply');

    // 跨会话引用拒绝
    const crossConv = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '跨会话引用',
      replyTo: first.json.id,
    });
    assertErrorShape(crossConv, 400);
    assert.equal(crossConv.json.error, 'unknown_reply');

    const badReplyType = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'group',
      userId: 'member',
      text: '引用类型错误',
      replyTo: 123,
    });
    assertErrorShape(badReplyType, 400);
    assert.equal(badReplyType.json.error, 'bad_reply');

    const badReplyLong = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'group',
      userId: 'member',
      text: '引用过长',
      replyTo: 'm'.repeat(65),
    });
    assertErrorShape(badReplyLong, 400);
    assert.equal(badReplyLong.json.error, 'bad_reply');

    // 纯函数回显：图片/引用附加片段，无附加时与 P0 模板逐字一致
    const plain = echoModel('你好', { kind: 'private', userName: '主人' });
    assert.equal(
      plain,
      '（沙盒假模型回显）收到你这句话：「你好」。当前场景：私聊，发言人：主人。'
    );
    const rich = echoModel('看图', {
      kind: 'group',
      userName: '小群友',
      images: 2,
      quote: { userName: '路人', text: '原消息' },
    });
    assert.ok(rich.includes('（含 2 张图片：[图片]）'));
    assert.ok(rich.includes('（引用 路人：「原消息」）'));
    sse.close();
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T19 SSE since 重放                                                   */
/* ------------------------------------------------------------------ */
test('T19 P1 SSE since 重放：只重放 seq>since、顺序不重复；非法/越界回落全量；窗口受环上限约束', async () => {
  const s = await startSandbox({ deltaMs: 5 });
  try {
    const auth = await doAuth(s.port, s.token);
    const sse0 = await openSse(s.port, auth.cookie);
    await sse0.waitFor((ev) => ev.some((e) => e.event === 'snapshot'));

    const s1 = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '第一轮',
    });
    await sse0.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === s1.json.replyId), 8000);
    const s2 = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '第二轮',
    });
    await sse0.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === s2.json.replyId), 8000);
    sse0.close();

    // since=2：只重放 seq 3、4（第二轮一入一出）
    const sse1 = await openSse(s.port, auth.cookie, {}, '/api/stream?since=2');
    assert.equal(sse1.status, 200);
    await sse1.waitFor(
      (ev) => ev.some((e) => e.event === 'snapshot') && ev.filter((e) => e.event === 'message').length >= 2
    );
    const snap1 = sse1.events.find((e) => e.event === 'snapshot').data;
    assert.equal(snap1.since, 2);
    assert.equal(snap1.replayed, 2);
    assert.deepEqual(snap1.messages, []);
    assert.equal(snap1.seq, 4);
    const replayed = sse1.events.filter((e) => e.event === 'message').map((e) => e.data);
    assert.deepEqual(
      replayed.map((m) => m.seq),
      [3, 4]
    );
    assert.deepEqual(
      replayed.map((m) => m.id),
      [s2.json.id, s2.json.replyId]
    );
    assert.ok(replayed.every((m) => m.seq > 2));
    assert.equal(new Set(replayed.map((m) => m.seq)).size, replayed.length);

    // 续流：新消息 seq 5、6，且整体严格递增不重复
    const s3 = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '续流一条',
    });
    await sse1.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === s3.json.replyId), 8000);
    const allMsgEvents = sse1.events.filter((e) => e.event === 'message').map((e) => e.data);
    const seqs = allMsgEvents.map((m) => m.seq);
    assert.deepEqual(seqs, [3, 4, 5, 6]);
    for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1], '重放+续流应按 seq 严格递增');
    assert.equal(new Set(allMsgEvents.map((m) => m.id)).size, allMsgEvents.length, '不应重复消息');
    assert.equal(sse1.events.filter((e) => e.event === 'snapshot').length, 1);
    sse1.close();

    // since=当前 seq：不重放旧消息，仅续流
    const sse2 = await openSse(s.port, auth.cookie, {}, '/api/stream?since=6');
    await sse2.waitFor((ev) => ev.some((e) => e.event === 'snapshot'));
    const snap2 = sse2.events.find((e) => e.event === 'snapshot').data;
    assert.equal(snap2.since, 6);
    assert.equal(snap2.replayed, 0);
    assert.equal(sse2.events.filter((e) => e.event === 'message').length, 0);
    sse2.close();

    // 非法/越界 since → 安全回落全量 snapshot
    const state = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
    const totalMessages = state.json.messages.length;
    assert.equal(totalMessages, 6);
    for (const bad of ['abc', '-1', '1.5', '999', '999999999999999999999', '1e2', ' 2x ']) {
      const sseB = await openSse(s.port, auth.cookie, {}, `/api/stream?since=${encodeURIComponent(bad)}`);
      await sseB.waitFor((ev) => ev.some((e) => e.event === 'snapshot'));
      const snapB = sseB.events.find((e) => e.event === 'snapshot').data;
      assert.equal(snapB.since, undefined, `非法 since=${bad} 应回落全量 snapshot`);
      assert.equal(snapB.messages.length, totalMessages, `非法 since=${bad} 应返回全量消息`);
      assert.equal(sseB.events.filter((e) => e.event === 'message').length, 0);
      sseB.close();
    }

    // Last-Event-ID 头作为 since 回退
    const sseLast = await openSse(s.port, auth.cookie, { 'Last-Event-ID': '4' });
    await sseLast.waitFor(
      (ev) => ev.some((e) => e.event === 'snapshot') && ev.filter((e) => e.event === 'message').length >= 2
    );
    const snapLast = sseLast.events.find((e) => e.event === 'snapshot').data;
    assert.equal(snapLast.since, 4);
    assert.equal(snapLast.replayed, 2);
    assert.deepEqual(
      sseLast.events.filter((e) => e.event === 'message').map((e) => e.data.seq),
      [5, 6]
    );
    sseLast.close();

    // 窗口外 since=0：仍只重放环内消息（受 maxMessages 约束，不越界不崩溃）
    const tiny = await startSandbox({ deltaMs: 5, maxMessages: 4 });
    try {
      const ta = await doAuth(tiny.port, tiny.token);
      for (const txt of ['a', 'b', 'c']) {
        const r = await postApi(tiny.port, ta.cookie, '/api/send', {
          kind: 'private',
          userId: 'owner',
          text: txt,
        });
        assert.equal(r.status, 200);
        const done = await waitUntil(async () => {
          const st = await rawRequest(tiny.port, { path: '/api/state', headers: { Cookie: ta.cookie } });
          return st.json.messages.some((m) => m.id === r.json.replyId);
        }, 8000);
        assert.ok(done, '假回复应完成');
      }
      const tsse = await openSse(tiny.port, ta.cookie, {}, '/api/stream?since=0');
      await tsse.waitFor(
        (ev) => ev.some((e) => e.event === 'snapshot') && ev.filter((e) => e.event === 'message').length >= 4
      );
      const tsnap = tsse.events.find((e) => e.event === 'snapshot').data;
      assert.equal(tsnap.since, 0);
      assert.equal(tsnap.replayed, 4);
      assert.deepEqual(
        tsse.events.filter((e) => e.event === 'message').map((e) => e.data.seq),
        [3, 4, 5, 6]
      );
      tsse.close();
    } finally {
      await tiny.close();
    }
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T20 P1 安全回归                                                      */
/* ------------------------------------------------------------------ */
test('T20 P1 安全回归：P1 端点仍拒跨站/缺头/错类型，静态头不退化，页面无内联/外链，零外呼', async () => {
  const s = await startSandbox({ deltaMs: 5 });
  try {
    const auth = await doAuth(s.port, s.token);
    const png = imageDataUrl('png', pngBytes());
    const body = { kind: 'private', userId: 'owner', text: '安全回归', attachments: [png] };

    const crossOrigin = await postApi(s.port, auth.cookie, '/api/send', body, {
      Origin: 'https://evil.example',
    });
    assertErrorShape(crossOrigin, 403);
    const noOrigin = await rawRequest(s.port, {
      method: 'POST',
      path: '/api/send',
      headers: { Cookie: auth.cookie, 'X-Roost-Sandbox': '1', 'Content-Type': 'application/json' },
      body,
    });
    assertErrorShape(noOrigin, 403);
    const nullOrigin = await postApi(s.port, auth.cookie, '/api/send', body, { Origin: 'null' });
    assertErrorShape(nullOrigin, 403);
    const noHeader = await rawRequest(s.port, {
      method: 'POST',
      path: '/api/send',
      headers: {
        Cookie: auth.cookie,
        Origin: `http://127.0.0.1:${s.port}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    assertErrorShape(noHeader, 403);
    const textPlain = await postApi(s.port, auth.cookie, '/api/send', body, {
      'Content-Type': 'text/plain',
    });
    assertErrorShape(textPlain, 415);
    const crossSite = await postApi(s.port, auth.cookie, '/api/send', body, {
      'Sec-Fetch-Site': 'cross-site',
    });
    assertErrorShape(crossSite, 403);
    const resetCross = await postApi(s.port, auth.cookie, '/api/reset', {}, {
      Origin: 'https://evil.example',
    });
    assertErrorShape(resetCross, 403);
    const evilHost = await rawRequest(s.port, {
      path: '/api/state',
      headers: { Cookie: auth.cookie, Host: 'evil.example:1234' },
    });
    assertErrorShape(evilHost, 403);

    // 先正常上传一张，检查资产端点跨站/Host 拒绝且无 CORS
    const sent = await postApi(s.port, auth.cookie, '/api/send', body);
    assert.equal(sent.status, 200);
    const assetId = sent.json.attachments[0].id;
    const assetCross = await rawRequest(s.port, {
      path: `/api/assets/${assetId}`,
      headers: { Cookie: auth.cookie, 'Sec-Fetch-Site': 'cross-site' },
    });
    assertErrorShape(assetCross, 403);
    const assetEvilHost = await rawRequest(s.port, {
      path: `/api/assets/${assetId}`,
      headers: { Cookie: auth.cookie, Host: 'evil.example:1234' },
    });
    assertErrorShape(assetEvilHost, 403);
    const assetOk = await rawRequest(s.port, {
      path: `/api/assets/${assetId}`,
      headers: { Cookie: auth.cookie },
    });
    assert.equal(assetOk.status, 200);
    assetHeadersOk(assetOk, 'image/png');

    for (const r of [crossOrigin, noOrigin, nullOrigin, noHeader, textPlain, crossSite, resetCross, evilHost, assetCross, assetEvilHost, assetOk]) {
      assert.equal(r.headers['access-control-allow-origin'], undefined);
      assert.equal(r.headers['access-control-allow-credentials'], undefined);
    }

    // 静态头/CSP 不退化
    for (const p of ['/', '/sandbox.css', '/sandbox.js']) {
      const r = await rawRequest(s.port, { path: p });
      assert.equal(r.status, 200);
      assert.equal(r.headers['content-security-policy'], SANDBOX_CSP);
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.equal(r.headers['referrer-policy'], 'no-referrer');
    }
    const html = (await rawRequest(s.port, { path: '/' })).text;
    assert.ok(!/<script(?![^>]*\bsrc\s*=)/i.test(html));
    assert.ok(!/<style/i.test(html));
    assert.ok(!/\son[a-z]+\s*=/i.test(html));
    assert.ok(!/https?:\/\//i.test(html));
    assert.ok(!/\sstyle\s*=/i.test(html), 'HTML 不应使用内联 style 属性（CSP style-src self）');

    const webFiles = ['sandbox.js', 'sandbox.css', 'index.html'].map((f) => path.join(WEB_DIR, f));
    for (const file of webFiles) {
      const src = fs.readFileSync(file, 'utf8');
      assert.ok(!/https?:\/\//i.test(src), `${path.basename(file)} 不应出现外部 URL`);
      assert.ok(!/\bouterHTML\b/i.test(src));
      assert.ok(!/\beval\s*\(/.test(src), `${path.basename(file)} 不应出现 eval`);
      assert.ok(!/new Function\s*\(/.test(src));
    }
    for (const file of [SERVER_FILE, CLI]) {
      const src = fs.readFileSync(file, 'utf8');
      assert.ok(!/\bouterHTML\b/i.test(src));
      assert.ok(!/\beval\s*\(/.test(src), `${path.basename(file)} 不应出现 eval`);
      assert.ok(!/new Function\s*\(/.test(src));
    }
    const js = fs.readFileSync(path.join(WEB_DIR, 'sandbox.js'), 'utf8');
    assert.ok(!/innerHTML/i.test(js), '页面脚本不应使用 innerHTML');
    assert.ok(js.includes("textContent"), '页面脚本应使用 textContent 渲染');
    assert.ok(js.includes('/api/assets/'), '页面脚本应通过同源资产端点加载缩略图');
    assert.ok(js.includes('?since='), '页面脚本应支持 since 重连');
    assert.ok(js.includes('replyTo'), '页面脚本应支持引用回复');
    assert.ok(js.includes('attachments'), '页面脚本应支持附件');

    const serverSrc = fs.readFileSync(SERVER_FILE, 'utf8');
    assert.ok(!serverSrc.includes('0.0.0.0'));
    assert.ok(!/fetch\s*\(/.test(serverSrc));
    assert.ok(!serverSrc.includes('http.request'));
    assert.ok(!serverSrc.includes('WebSocket'));
    assert.ok(serverSrc.includes(SANDBOX_ASSET_CSP));
    assert.ok(/\[\^A-Za-z0-9_-\]\{1,64\}/.test(serverSrc) || serverSrc.includes('A-Za-z0-9_-]{1,64}'));

    // 运行时零外呼：fetch 抛错桩下 P1 上传+回显仍成功
    const oldFetch = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error('沙盒不应发起网络请求');
    };
    try {
      const sse = await openSse(s.port, auth.cookie);
      await sse.waitFor((ev) => ev.some((e) => e.event === 'snapshot'));
      const r = await postApi(s.port, auth.cookie, '/api/send', {
        kind: 'private',
        userId: 'owner',
        text: '零外呼图片',
        attachments: [png],
      });
      assert.equal(r.status, 200);
      await sse.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === r.json.replyId), 8000);
      const out = sse.events.find((e) => e.event === 'message' && e.data.id === r.json.replyId);
      assert.ok(out.data.text.includes('[图片]'));
      sse.close();
    } finally {
      globalThis.fetch = oldFetch;
    }
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T21 P1 数据隔离                                                      */
/* ------------------------------------------------------------------ */
test('T21 P1 数据隔离：DSH_ROOST_DATA 哨兵目录跑 P1 全流程零变动，附件仅内存，stop 清理临时目录', async () => {
  const sentinelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roost-sentinel-'));
  const marker = path.join(sentinelDir, 'marker.txt');
  const cfg = path.join(sentinelDir, 'config.json');
  fs.writeFileSync(marker, 'sentinel-content-194');
  fs.writeFileSync(cfg, '{"sentinel":194}');
  const before = {
    entries: fs.readdirSync(sentinelDir).sort(),
    markerText: fs.readFileSync(marker, 'utf8'),
    markerMtime: fs.statSync(marker).mtimeMs,
    cfgText: fs.readFileSync(cfg, 'utf8'),
    cfgMtime: fs.statSync(cfg).mtimeMs,
  };
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = sentinelDir;
  let s;
  try {
    s = await startSandbox({ deltaMs: 5 });
    assert.ok(s.tmpDir.startsWith(path.join(os.tmpdir(), 'roost-sandbox-')));
    assert.notEqual(path.resolve(s.tmpDir), path.resolve(sentinelDir));
    const auth = await doAuth(s.port, s.token);
    const sse = await openSse(s.port, auth.cookie);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'snapshot'));

    const img = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'alice',
      text: '隔离图片',
      attachments: [imageDataUrl('png', pngBytes())],
    });
    assert.equal(img.status, 200);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === img.json.replyId), 8000);
    const quoted = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'alice',
      text: '隔离引用',
      replyTo: img.json.id,
    });
    assert.equal(quoted.status, 200);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === quoted.json.replyId), 8000);

    const assetId = img.json.attachments[0].id;
    const asset = await rawRequest(s.port, {
      path: `/api/assets/${assetId}`,
      headers: { Cookie: auth.cookie },
    });
    assert.equal(asset.status, 200);
    assert.deepEqual(fs.readdirSync(s.tmpDir), [], 'P1 全流程期间临时目录应保持为空（仅内存）');

    // since 重放路径
    const state = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
    const replay = await openSse(s.port, auth.cookie, {}, `/api/stream?since=${state.json.seq - 1}`);
    await replay.waitFor((ev) => ev.some((e) => e.event === 'snapshot'));
    replay.close();

    const reset = await postApi(s.port, auth.cookie, '/api/reset', {});
    assert.equal(reset.status, 200);
    const tmpDir = s.tmpDir;
    sse.close();
    await s.close();
    assert.equal(fs.existsSync(tmpDir), false, '默认 close 后应删除临时目录');
    assert.deepEqual(fs.readdirSync(sentinelDir).sort(), before.entries);
    assert.equal(fs.readFileSync(marker, 'utf8'), before.markerText);
    assert.equal(fs.statSync(marker).mtimeMs, before.markerMtime);
    assert.equal(fs.readFileSync(cfg, 'utf8'), before.cfgText);
    assert.equal(fs.statSync(cfg).mtimeMs, before.cfgMtime);
  } finally {
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
    if (s && fs.existsSync(s.tmpDir)) fs.rmSync(s.tmpDir, { recursive: true, force: true });
    fs.rmSync(sentinelDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* T22 P1 reset / 生命周期清理                                          */
/* ------------------------------------------------------------------ */
test('T22 P1 生命周期：reset 停进行中 delta 并清资产，close 后无残留 timer/心跳/连接', async () => {
  const s = await startSandbox({ deltaMs: 40 });
  try {
    const auth = await doAuth(s.port, s.token);
    const sse = await openSse(s.port, auth.cookie);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'snapshot'));
    const sent = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '重置前图片',
      attachments: [imageDataUrl('png', pngBytes())],
    });
    assert.equal(sent.status, 200);
    const assetId = sent.json.attachments[0].id;
    await sse.waitFor((ev) => ev.some((e) => e.event === 'delta'), 4000);
    assert.ok(s.stats().replyTimers > 0 || s.stats().messages.length > 0);

    const reset = await postApi(s.port, auth.cookie, '/api/reset', {});
    assert.equal(reset.status, 200);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'reset'));
    const resetIndex = sse.events.findIndex((e) => e.event === 'reset');
    await sleep(400);
    assert.ok(
      !sse.events.slice(resetIndex).some((e) => e.event === 'done' && e.data.id === sent.json.replyId),
      'reset 后旧回复不应再发 done'
    );
    assert.ok(!sse.events.slice(resetIndex).some((e) => e.event === 'message'), 'reset 后旧回复不应再发 message');
    assert.equal(s.stats().replyTimers, 0);
    assert.equal(s.stats().assets, 0);
    assert.equal(s.stats().messages, 0);
    const assetAfter = await rawRequest(s.port, {
      path: `/api/assets/${assetId}`,
      headers: { Cookie: auth.cookie },
    });
    assertErrorShape(assetAfter, 404);
    const state = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
    assert.equal(state.json.messages.length, 0);
    assert.equal(state.json.seq, 0);
    assert.equal(state.json.assets, 0);
    sse.close();
  } finally {
    await s.close();
  }
  assert.equal(s.stats().timers, 0, 'close 后不应残留定时器');
  assert.equal(s.stats().heartbeats, 0);
  assert.equal(s.stats().sse, 0);
  assert.equal(s.stats().assets, 0);
});

/* ------------------------------------------------------------------ */
/* T23 P1 静态契约与文档                                                */
/* ------------------------------------------------------------------ */
test('T23 P1 静态契约与文档：页面 P1 元素/安全渲染、服务端契约、文档 P1 能力与边界、发版版本 1.5.4/不进包', async () => {
  const html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(WEB_DIR, 'sandbox.js'), 'utf8');
  const css = fs.readFileSync(path.join(WEB_DIR, 'sandbox.css'), 'utf8');
  const server = fs.readFileSync(SERVER_FILE, 'utf8');

  assert.ok(html.includes('id="detail-panel"'), '页面应有消息详情面板');
  assert.ok(html.includes('id="detail-body"'));
  assert.ok(html.includes('id="file-input"'));
  assert.ok(html.includes('accept="image/png,image/jpeg,image/gif,image/webp"'), '文件选择应限制白名单图片类型');
  assert.ok(html.includes('id="reply-bar"'));
  assert.ok(html.includes('id="attach-bar"'));
  assert.ok(html.includes('假模型回显'), '假模型回显标注应保留');
  assert.ok(!/<script(?![^>]*\bsrc\s*=)/i.test(html));
  assert.ok(!/\son[a-z]+\s*=/i.test(html));
  assert.ok(!/\sstyle\s*=/i.test(html));
  assert.ok(!/https?:\/\//i.test(html));

  assert.ok(js.includes('textContent'));
  assert.ok(!/innerHTML/i.test(js));
  assert.ok(!/\beval\s*\(/.test(js));
  assert.ok(!/https?:\/\//i.test(js));
  assert.ok(js.includes('/api/assets/'));
  assert.ok(js.includes('since='));
  assert.ok(js.includes('mentioned'));
  assert.ok(js.includes('replyTo'));
  assert.ok(js.includes('attachments'));
  assert.ok(js.includes('detail-panel'));
  assert.ok(html.includes('消息详情'));

  assert.ok(!/https?:\/\//i.test(css));
  assert.ok(!/@import/i.test(css));
  assert.ok(css.includes('@media (prefers-color-scheme: dark)'));
  assert.ok(css.includes('.detail-panel'));
  assert.ok(css.includes('.thumb'));

  assert.ok(server.includes("default-src 'none'; sandbox"));
  assert.ok(server.includes('maxAttachments: 5'));
  assert.ok(server.includes('maxAttachmentBytes: 5 * 1024 * 1024'));
  assert.ok(server.includes('A-Za-z0-9_-]{1,64}'));
  assert.ok(/last-event-id/i.test(server));
  assert.ok(server.includes('SANDBOX_ASSET_CSP'));
  assert.ok(!server.includes('0.0.0.0'));

  const docs = fs.readFileSync(path.join(ROOT, 'docs', 'USER-MANUAL.md'), 'utf8');
  const idx = docs.indexOf('### 本地聊天沙盒');
  assert.ok(idx >= 0, '文档应有本地聊天沙盒小节');
  const section = docs.slice(idx, idx + 4000);
  for (const kw of ['假用户', '图片', '/api/assets', 'since', '详情', 'magic', '5MB', 'P1']) {
    assert.ok(section.includes(kw), `文档沙盒小节应说明 P1 能力/边界：${kw}`);
  }
  assert.ok(/不发布\s*npm|不进\s*npm\s*包|不进包/.test(section), '文档应写明不发布/不进包');
  assert.ok(/不跑真实|不接\s*QQ|不接真实|真实宿主|真实模型/.test(section), '文档应写明不跑真实宿主/模型');
  assert.ok(/P2/.test(section), '文档应写明 P2 边界');

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '1.5.4', '发版后版本应为 1.5.4');
  assert.equal(pkg.scripts.sandbox, 'node scripts/sandbox.mjs');
  assert.ok(!pkg.files.some((f) => f.includes('sandbox')), 'files 白名单不应包含 sandbox');
});
