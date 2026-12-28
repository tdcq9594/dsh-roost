/**
 * 任务 036：脚本的三个宿主窄接口 —— `llm` / `action` / `memory`。
 *
 * 035 把三条链路接上了，但 `scriptHostOf()` 返回 `{}`，于是声明了
 * `llm` / `panel:action` / `memory:read` 的脚本拿到的 `api.*` 全是 `undefined`。
 * 这一份盯的就是那三个键**真的可用**、且**只给窄的那一面**：
 *   · `llm`    —— **不夹参数、不截 prompt**（040 取消 8000 / 2000 / [0,2] / system 2000），
 *                 额度前置（不通过不调模型）、超上下文如实报 `context_overflow`；
 *   · `action` —— `notify` / `state` / `send`；`send` 只走 `sendOut`（额度前置、
 *                 总开关由 `sendOut` 兜住），未知名字明确拒；超 1200 字**如实拒**不发；
 *   · `memory` —— 全局可读（`chatId` 空 = 全库）、`limit` **不设上限** + `offset` 翻页、**不含 `vec`**；
 *   · 三个接口各自抛错都转成 `{ok:false}`，宿主不崩。
 *
 * 观察点说明（为什么这么测）：
 *   · 动作走**真 `createHost`** + 面板 `/roost/api/quick` → `extensions.ui.action`
 *     —— 断链就在宿主那一层，只测模块层（032 本来就通）测不出问题；
 *   · `send` 的落点用**本地 HTTP 服务**接 `POST /rpc`（`roostHost.url` 指过来，
 *     `enabled` 保持 false 所以不会去连事件流），看 `msg.send` 的真实参数；
 *   · 同时看**日记**：`sendOut` 成功后会写一条 `kind='proactive'` 的日记行。
 *     这是绕过 `sendOut` 直接调通道时**不会**出现的副作用（改坏实证 1 靠它翻红）。
 *
 * 跑法：node --test test/script-host-api.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { join } from 'node:path';

import { createJournal } from '../src/journal.js';
import { runInProcessAction, clearInProcessCache } from '../src/ext-inprocess.js';

const HOMES = [];
test.after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpDir(tag = 'roost-hostapi-') {
  const d = fs.mkdtempSync(join(os.tmpdir(), tag));
  HOMES.push(d);
  return d;
}

const silent = () => {};

let seq = 0;

/**
 * 造一个「已装脚本」的目录：`<dataDir>/scripts/<id>/index.mjs` + `.source.json`。
 * 落位结构与 `ext-market.js` 的 `installScriptInner` 逐字一致。
 */
function installScript({ id = `s${++seq}`, source, permissions = [], version = '1.0.0', dataDir = tmpDir() } = {}) {
  const root = join(dataDir, 'scripts', id);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(join(root, 'index.mjs'), source, 'utf8');
  fs.writeFileSync(join(root, '.source.json'), `${JSON.stringify({
    id, version, sha256: 'a'.repeat(64), size: 1, permissions, url: 'https://example.com/x.mjs', installedAt: 1,
  }, null, 2)}\n`, 'utf8');
  return { id, root, entry: 'index.mjs', dataDir, permissions };
}

/**
 * 假模型服务。`calls` 记每次 `stream()` 的入参（T4 断言夹取后的 maxTokens，
 * T3/T5 断言「根本没调」）。
 */
function fakeLlm({ text = '这是模型写的', throwOnStream = false } = {}) {
  const calls = [];
  return {
    calls,
    stream(args) {
      calls.push(args);
      if (throwOnStream) throw new Error('llm.stream 炸了');
      return (async function* gen() {
        yield { type: 'text-delta', text };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
}

/** 本地 roost 外接协议：收 `POST /rpc`，记下来，回 `{ok:true,data}` */
async function startRpc() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(body); } catch { parsed = null; }
      calls.push({ url: req.url, method: parsed?.method, params: parsed?.params });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, data: { id: 'm1', requestId: parsed?.params?.requestId || 'r1' } }));
    });
  });
  const port = await new Promise((r) => {
    srv.listen(0, '127.0.0.1', () => r(srv.address().port));
  });
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => { try { srv.close(); } catch { /* 忽略 */ } },
  };
}

/**
 * 起一个真宿主。与 `script-wire.test.js` 同一套桩，多两样：
 *   · `llm` —— 经 `ctx.get('llm')` 交进去（宿主是**现取**的，不能塞常量）；
 *   · `logger` —— 可捕获，T6 要断言那条 `[script:<id>]` 日志。
 */
async function bootHost({ dataDir, scripts = { enabled: true }, llm = null, extraConfig = null, logs = null } = {}) {
  const data = dataDir;
  fs.mkdirSync(data, { recursive: true });
  const prev = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  fs.writeFileSync(join(data, 'config.json'), `${JSON.stringify({
    server: { port: 0 },
    scripts,
    ...(extraConfig || {}),
  }, null, 2)}\n`, 'utf8');

  const routes = new Map();
  const cleanups = [];
  const logger = {
    info: (...a) => { if (logs) logs.push(a.map(String).join(' ')); },
    warn: () => {},
    error: () => {},
    debug: () => {},
  };
  const ctx = {
    agents: { get: () => null, list: () => [], create: async () => ({ id: 'a', ctx: {} }) },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: () => silent },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return silent; } },
    config: {},
    logger,
    effect: (cb) => {
      const off = typeof cb === 'function' ? cb() : null;
      if (typeof off === 'function') cleanups.push(off);
      return silent;
    },
    on: () => silent,
    dataDir: data,
    dir: data,
    /** 宿主只认 `ctx.get('llm')`；别的键一律 undefined（与真宿主一致） */
    get: (k) => (k === 'llm' ? llm : undefined),
  };
  const host = await import(`../src/host.js?hostapi=${Date.now()}-${Math.random()}`);
  host.apply(ctx);

  const call = async (path, body) => {
    const res = {
      statusCode: 0, headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      end(s) { this.body = JSON.parse(s); },
    };
    const req = {
      method: 'POST', url: path,
      headers: { host: '127.0.0.1:8931' },
      async *[Symbol.asyncIterator]() { if (body) yield JSON.stringify(body); },
    };
    const h = routes.get(path);
    assert.ok(h, `路由没注册：${path}`);
    await h(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    return res;
  };
  const quick = (op, arg) => call('/roost/api/quick', { viaExt: '@panel', op, arg });

  return {
    quick,
    data,
    done: () => {
      for (const c of cleanups) { try { c(); } catch { /* 忽略 */ } }
      if (prev === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = prev;
    },
  };
}

/** 调一个脚本动作：返回 `{ status, body }`（面板路由回 `{ok,mode,message,data}`） */
async function runAction(h, id, action, payload = null) {
  const r = await h.quick('extensions.ui.action', { id, action, payload });
  return { status: r.statusCode, body: r.body };
}

/** 动作返回 `data` 的简写：脚本里统一 `return { ok:true, data:{...} }` */
const dataOf = (r) => {
  assert.equal(r.status, 200, `动作应该成功，实际 HTTP ${r.status}：${JSON.stringify(r.body)}`);
  return r.body.data;
};

/**
 * 读同一个库里的日记（宿主那边的实例还开着，sqlite 多读者没问题）。
 * `kind` 传 `proactive` 只看 `sendOut` 写的那条。
 */
function readJournal(dataDir, { kind = 'proactive', chatId = '' } = {}) {
  const j = createJournal({ file: join(dataDir, 'journal.sqlite'), log: () => {} });
  try {
    return kind ? j.recent(chatId, 50, kind) : j.recent(chatId, 50);
  } finally {
    try { j.close(); } catch { /* 忽略 */ }
  }
}

// ================================================================ llm

test('T1 未声明 llm：api.llm 是 undefined（防回归）', async () => {
  const s = installScript({
    permissions: ['panel:action'],
    dataDir: tmpDir(),
    source: `
export function createActions({ api }) {
  return { async probe() { return { ok: true, data: { undef: api.llm === undefined } }; } };
}
`,
  });
  const h = await bootHost({ dataDir: s.dataDir, llm: fakeLlm() });
  try {
    const d = dataOf(await runAction(h, s.id, 'probe'));
    assert.equal(d.undef, true, '没声明 llm 就不许有 api.llm');
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('T2 声明 llm：api.llm 拿到模型文本，默认 maxTokens=800 / temperature=0.7', async () => {
  const fake = fakeLlm({ text: '床前明月光' });
  const s = installScript({
    permissions: ['llm', 'panel:action'],
    dataDir: tmpDir(),
    source: `
export function createActions({ api }) {
  return { async ask() { return { ok: true, data: await api.llm('写句诗') }; } };
}
`,
  });
  const h = await bootHost({ dataDir: s.dataDir, llm: fake, extraConfig: { model: { default: { provider: 'p1', model: 'm1' } } } });
  try {
    const d = dataOf(await runAction(h, s.id, 'ask'));
    assert.equal(d.ok, true, `修前这里是 undefined（api.llm 不存在），实际 ${JSON.stringify(d)}`);
    assert.equal(d.text, '床前明月光');
    assert.equal(typeof d.ms, 'number');
    assert.equal(fake.calls.length, 1, '应该只调一次模型');
    assert.equal(fake.calls[0].maxTokens, 800, '默认 800 tokens');
    assert.equal(fake.calls[0].temperature, 0.7);
    assert.equal(fake.calls[0].provider, 'p1');
    assert.equal(fake.calls[0].model, 'm1');
    assert.match(fake.calls[0].messages[0].content[0].text, /写句诗/);
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

/**
 * 040 改口径：8000 字上限取消（长度不设限，真超上下文由模型侧报错）。
 * 这条从「超长要在调模型之前拒掉」翻成「超长也要真的进模型调用，且 prompt 原样透传」。
 */
test('T3 prompt 超 8000 字：不再因宿主上限被拒，照常调模型且不截断', async () => {
  const fake = fakeLlm();
  const s = installScript({
    permissions: ['llm', 'panel:action'],
    dataDir: tmpDir(),
    source: `
export function createActions({ api }) {
  return { async ask() { return { ok: true, data: await api.llm('字'.repeat(20000)) }; } };
}
`,
  });
  const h = await bootHost({ dataDir: s.dataDir, llm: fake, extraConfig: { model: { default: { provider: 'p1', model: 'm1' } } } });
  try {
    const d = dataOf(await runAction(h, s.id, 'ask'));
    assert.equal(d.ok, true, `040 取消 8000 上限后应照常调模型，实际 ${JSON.stringify(d)}`);
    assert.notEqual(d.reason, 'too_long', '不许再出现宿主侧 too_long');
    assert.equal(fake.calls.length, 1, '超长 prompt 也要真的进模型调用');
    assert.equal(fake.calls[0].messages[0].content[0].text.length, 20000, 'prompt 原样透传，不截断');
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

/**
 * 040 改口径：maxTokens / temperature **不夹**，原样透传给模型（行不行由模型侧决定）。
 * 原断言是「999999 → 2000 / 9 → 2」，与「不静默降级」的新口径互斥，故同步翻新。
 */
test('T4 maxTokens / temperature 不夹：999999 与 9 原样透传（断言传给 stream 的实参）', async () => {
  const fake = fakeLlm();
  const s = installScript({
    permissions: ['llm', 'panel:action'],
    dataDir: tmpDir(),
    source: `
export function createActions({ api }) {
  return { async ask() { return { ok: true, data: await api.llm('hi', { maxTokens: 999999, temperature: 9 }) }; } };
}
`,
  });
  const h = await bootHost({ dataDir: s.dataDir, llm: fake, extraConfig: { model: { default: { provider: 'p1', model: 'm1' } } } });
  try {
    const d = dataOf(await runAction(h, s.id, 'ask'));
    assert.equal(d.ok, true);
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].maxTokens, 999999, 'maxTokens 原样透传，不许夹到 2000');
    assert.equal(fake.calls[0].temperature, 9, 'temperature 原样透传，不许夹到 2');
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('T5 额度拒：reason=quota，且 stream 一次都没调', async () => {
  const fake = fakeLlm();
  const s = installScript({
    permissions: ['llm', 'panel:action'],
    dataDir: tmpDir(),
    source: `
export function createActions({ api }) {
  return { async ask() { return { ok: true, data: await api.llm('hi') }; } };
}
`,
  });
  const h = await bootHost({
    dataDir: s.dataDir,
    llm: fake,
    extraConfig: { model: { default: { provider: 'p1', model: 'm1' } }, quota: { script_llm: { max: 0 } } },
  });
  try {
    const d = dataOf(await runAction(h, s.id, 'ask'));
    assert.equal(d.ok, false);
    assert.equal(d.reason, 'quota');
    assert.equal(fake.calls.length, 0, '额度不通过必须在调模型之前早退');
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

// ================================================================ action

test('T6 api.action("notify")：返回 ok，且日志里有一条带脚本 id 的行', async () => {
  const logs = [];
  const s = installScript({
    permissions: ['panel:action'],
    dataDir: tmpDir(),
    source: `
export function createActions({ api }) {
  return { async ping() { return { ok: true, data: await api.action('notify', { text: '来自脚本的通知' }) }; } };
}
`,
  });
  const h = await bootHost({ dataDir: s.dataDir, logs });
  try {
    const d = dataOf(await runAction(h, s.id, 'ping'));
    assert.equal(d.ok, true);
    assert.ok(
      logs.some((x) => x.includes(`[script:${s.id}]`) && x.includes('来自脚本的通知')),
      `日志里要有一条 [script:${s.id}] 的通知，实际：${JSON.stringify(logs.filter((x) => x.includes('script:')))}`,
    );
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('T7 api.action("state")：返回 paused / connected / bucket / model', async () => {
  const s = installScript({
    permissions: ['panel:action'],
    dataDir: tmpDir(),
    source: `
export function createActions({ api }) {
  return { async st() { return { ok: true, data: await api.action('state') }; } };
}
`,
  });
  const h = await bootHost({
    dataDir: s.dataDir,
    extraConfig: { model: { default: { provider: 'p1', model: 'm1' } } },
  });
  try {
    const d = dataOf(await runAction(h, s.id, 'st'));
    assert.equal(d.ok, true);
    for (const k of ['paused', 'connected', 'bucket', 'model']) {
      assert.ok(Object.prototype.hasOwnProperty.call(d, k), `state 必须带 ${k} 键，实际 ${JSON.stringify(d)}`);
    }
    assert.equal(typeof d.paused, 'boolean');
    assert.equal(typeof d.connected, 'boolean');
    assert.equal(d.model, 'p1::m1');
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('T8 没声明 panel:action / 宿主没给 action：api.action 都是 undefined（防回归）', async () => {
  /**
   * 这条只能在**模块层**测：没声明 `panel:action` 的脚本在宿主侧根本调不动
   * （那道门就是它本身），所以「api.action 是不是 undefined」没法从面板路径观察。
   * 这里同时钉住两条：①没声明就没有；②声明了但宿主没给也没有（不许兜底）。
   */
  const src = `
export function createActions({ api }) {
  return { async probe() { return { action: api.action === undefined, llm: api.llm === undefined }; } };
}
`;
  const root = tmpDir();
  const s = installScript({ permissions: ['llm'], dataDir: root, source: src });

  const undeclared = await runInProcessAction({
    id: s.id, root: s.root, entry: s.entry, action: 'probe',
    script: true, perms: ['llm'], dataDir: s.dataDir,
    host: { llm: () => ({ ok: true }), action: () => ({ ok: true }), memory: {} },
    cfg: { scripts: { enabled: true } },
  });
  assert.equal(undeclared.handled, true);
  assert.equal(undeclared.result.action, true, '没声明 panel:action 就不许有 api.action');

  clearInProcessCache(s.id);
  const s2 = installScript({ permissions: ['panel:action'], dataDir: tmpDir(), source: src });
  const noHost = await runInProcessAction({
    id: s2.id, root: s2.root, entry: s2.entry, action: 'probe',
    script: true, perms: s2.permissions, dataDir: s2.dataDir,
    host: {},
    cfg: { scripts: { enabled: true } },
  });
  assert.equal(noHost.handled, true);
  assert.equal(noHost.result.action, true, '宿主没给 action 时不许拿整个 host 兜底');
  clearInProcessCache(s2.id);
});

test('T9 api.action("send")：走 sendOut（msg.send 真发出去 + 日记记一条 proactive）', async () => {
  const rpc = await startRpc();
  const s = installScript({
    permissions: ['panel:action'],
    dataDir: tmpDir(),
    source: `
export function createActions({ api }) {
  return { async go(p) { return { ok: true, data: await api.action('send', { chatId: p.chatId, text: p.text }) }; } };
}
`,
  });
  const h = await bootHost({
    dataDir: s.dataDir,
    extraConfig: { roostHost: { enabled: false, url: rpc.url, token: 't' } },
  });
  try {
    const d = dataOf(await runAction(h, s.id, 'go', { chatId: 'c2c:1', text: '你好呀' }));
    assert.equal(d.ok, true, `修前这里是 undefined（api.action 不存在），实际 ${JSON.stringify(d)}`);
    assert.equal(d.pending, false);

    const sent = rpc.calls.filter((c) => c.method === 'msg.send');
    assert.equal(sent.length, 1, `应该只发一条，实际 ${JSON.stringify(rpc.calls.map((c) => c.method))}`);
    assert.equal(sent[0].params.chatId, 'c2c:1');
    assert.equal(sent[0].params.kind, 'c2c', 'chatId 没有 group: 前缀 → scene 缺省是 c2c');
    assert.equal(sent[0].params.content, '你好呀');

    /**
     * `sendOut` 成功后会写一条 `kind='proactive'` 的日记行 —— 这是绕过
     * `sendOut` 直接调 `channels.active().send` 时**不会**有的副作用。
     */
    const rows = readJournal(s.dataDir, { kind: 'proactive', chatId: 'c2c:1' });
    assert.equal(rows.length, 1, '走 sendOut 必须留下 proactive 日记行');
    assert.equal(rows[0].text, '你好呀');
  } finally {
    h.done();
    rpc.close();
    clearInProcessCache(s.id);
  }
});

test('T9b 总开关关着：send 一条都不发（由 sendOut 兜住）', async () => {
  const rpc = await startRpc();
  const s = installScript({
    permissions: ['panel:action'],
    dataDir: tmpDir(),
    source: `
export function createActions({ api }) {
  return { async go() { return { ok: true, data: await api.action('send', { chatId: 'c2c:1', text: '不该发出去' }) }; } };
}
`,
  });
  const h = await bootHost({
    dataDir: s.dataDir,
    extraConfig: { enabled: false, roostHost: { enabled: false, url: rpc.url, token: 't' } },
  });
  try {
    const d = dataOf(await runAction(h, s.id, 'go'));
    assert.equal(d.ok, false, '总开关关着时 send 必须失败');
    assert.equal(rpc.calls.filter((c) => c.method === 'msg.send').length, 0, '一条都不许发');
    assert.equal(readJournal(s.dataDir, { kind: 'proactive' }).length, 0, '没发出去就不该有日记行');
  } finally {
    h.done();
    rpc.close();
    clearInProcessCache(s.id);
  }
});

test('T10 send 缺 chatId / 空 text / 非法 scene：各拒，一条都不发', async () => {
  const rpc = await startRpc();
  const s = installScript({
    permissions: ['panel:action'],
    dataDir: tmpDir(),
    source: `
export function createActions({ api }) {
  return {
    async noChat() { return { ok: true, data: await api.action('send', { text: '有字没会话' }) }; },
    async noText() { return { ok: true, data: await api.action('send', { chatId: 'c2c:1', text: '   ' }) }; },
    async badScene() { return { ok: true, data: await api.action('send', { chatId: 'c2c:1', text: 'x', scene: 'guild' }) }; },
  };
}
`,
  });
  const h = await bootHost({
    dataDir: s.dataDir,
    extraConfig: { roostHost: { enabled: false, url: rpc.url, token: 't' } },
  });
  try {
    const a = dataOf(await runAction(h, s.id, 'noChat'));
    assert.equal(a.ok, false);
    assert.equal(a.reason, 'no_chat');
    const b = dataOf(await runAction(h, s.id, 'noText'));
    assert.equal(b.ok, false);
    assert.equal(b.reason, 'empty_text');
    const c = dataOf(await runAction(h, s.id, 'badScene'));
    assert.equal(c.ok, false);
    assert.equal(c.reason, 'bad_scene');
    assert.equal(rpc.calls.filter((x) => x.method === 'msg.send').length, 0, '三种拒法都不许真发');
  } finally {
    h.done();
    rpc.close();
    clearInProcessCache(s.id);
  }
});

/**
 * 040 改口径：从「静默截到 1200 再发」翻成「超 1200 如实拒、一条都不发」。
 * 上限值本身不变（与 `deliver` 同口径），变的是「不许替脚本改它想说的话」。
 */
test('T11 send 的 text 超 1200：reason=too_long，且一条都没发', async () => {
  const rpc = await startRpc();
  const s = installScript({
    permissions: ['panel:action'],
    dataDir: tmpDir(),
    source: `
export function createActions({ api }) {
  return { go(p) { return api.action('send', { chatId: 'c2c:1', text: p.text }).then((r) => ({ ok: true, data: r })); } };
}
`,
  });
  const h = await bootHost({
    dataDir: s.dataDir,
    extraConfig: { roostHost: { enabled: false, url: rpc.url, token: 't' } },
  });
  try {
    /**
     * 2000 个**互不相同**的字：`guardOutgoing` 的退化检测会把「同一段重复四次
     * 以上」判成 degenerate 拦下来（那是给模型复读用的闸），拿 `'字'.repeat(2000)`
     * 测会被出站闸挡在通道层，测不到长度这一条。
     */
    const long = Array.from({ length: 2000 }, (_, i) => String.fromCharCode(0x4e00 + i)).join('');
    const d = dataOf(await runAction(h, s.id, 'go', { chatId: 'c2c:1', text: long }));
    assert.equal(d.ok, false, `超长必须如实拒，实际 ${JSON.stringify(d)}`);
    assert.equal(d.reason, 'too_long');
    assert.match(d.message, /2000/, 'message 要带实际字数');
    assert.match(d.message, /1200/, 'message 要带上限');
    const sent = rpc.calls.filter((c) => c.method === 'msg.send');
    assert.equal(sent.length, 0, '超长不许静默截断后发出去');
  } finally {
    h.done();
    rpc.close();
    clearInProcessCache(s.id);
  }
});

test('T12 send 的额度拒：sendOut 一次都没调', async () => {
  const rpc = await startRpc();
  const s = installScript({
    permissions: ['panel:action'],
    dataDir: tmpDir(),
    source: `
export function createActions({ api }) {
  return { async go() { return { ok: true, data: await api.action('send', { chatId: 'c2c:1', text: '不该发' }) }; } };
}
`,
  });
  const h = await bootHost({
    dataDir: s.dataDir,
    extraConfig: { roostHost: { enabled: false, url: rpc.url, token: 't' }, quota: { script_send: { max: 0 } } },
  });
  try {
    const d = dataOf(await runAction(h, s.id, 'go'));
    assert.equal(d.ok, false);
    assert.equal(d.reason, 'quota');
    assert.equal(rpc.calls.filter((x) => x.method === 'msg.send').length, 0, '额度不通过一条都不许发');
    assert.equal(readJournal(s.dataDir, { kind: 'proactive' }).length, 0, '没发出去就不该有日记行');
  } finally {
    h.done();
    rpc.close();
    clearInProcessCache(s.id);
  }
});

test('T18 未知 action 名：reason=unknown_action', async () => {
  const s = installScript({
    permissions: ['panel:action'],
    dataDir: tmpDir(),
    source: `
export function createActions({ api }) {
  return { async go() { return { ok: true, data: await api.action('啥也不是') }; } };
}
`,
  });
  const h = await bootHost({ dataDir: s.dataDir });
  try {
    const d = dataOf(await runAction(h, s.id, 'go'));
    assert.equal(d.ok, false);
    assert.equal(d.reason, 'unknown_action');
    assert.match(d.message, /啥也不是/);
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

// ================================================================ memory

/** 往库里塞几条（跨会话），其中一条带向量（T15 要证明它不出库） */
function seedJournal(dataDir, now = Date.now()) {
  const j = createJournal({ file: join(dataDir, 'journal.sqlite'), log: () => {} });
  try {
    j.add({ id: 'j-a', at: now - 3_000, chatId: 'c2c:1', sender: 'u1', role: 'user', text: '一号会话：今天吃了面' });
    j.add({ id: 'j-b', at: now - 2_000, chatId: 'group:9', sender: 'u2', role: 'user', text: '九号群：明天爬山' });
    j.add({ id: 'j-c', at: now - 1_000, chatId: 'group:9', sender: 'u3', role: 'bot', text: '九号群：记得带水' });
    /** 真塞一份向量：`vec` 是 BLOB，必须被裁掉 */
    j.setVec('j-a', [0.1, 0.2, 0.3], 'fake-model');
    /** 超过 7 天的一条：默认窗口外，用来证明默认窗口真的生效 */
    j.add({ id: 'j-old', at: now - 30 * 24 * 3600 * 1000, chatId: 'c2c:1', sender: 'u1', role: 'user', text: '很久以前的话' });
  } finally {
    try { j.close(); } catch { /* 忽略 */ }
  }
  return now;
}

const memScript = (body) => `
export function createActions({ api }) {
  return { async go(p) { return { ok: true, data: await api.memory.${body} }; } };
}
`;

test('T13 memory.search({})：不传 chatId = 跨会话（全局）', async () => {
  const s = installScript({ permissions: ['memory:read', 'panel:action'], dataDir: tmpDir(), source: memScript('search({})') });
  const now = seedJournal(s.dataDir);
  const h = await bootHost({ dataDir: s.dataDir });
  try {
    const d = dataOf(await runAction(h, s.id, 'go'));
    assert.equal(d.ok, true, `修前这里是 undefined（api.memory 不存在），实际 ${JSON.stringify(d)}`);
    const chats = new Set(d.rows.map((r) => r.chatId));
    assert.ok(chats.has('c2c:1'), `应该包含 c2c:1，实际 ${JSON.stringify([...chats])}`);
    assert.ok(chats.has('group:9'), `应该包含 group:9（全局），实际 ${JSON.stringify([...chats])}`);
    assert.ok(d.rows.length >= 3, `至少三条，实际 ${d.rows.length}`);
    assert.ok(!d.rows.some((r) => r.id === 'j-old'), '默认窗口是 7 天，30 天前那条不该出现');
    assert.ok(d.rows.every((r) => typeof r.at === 'number' && r.at <= now + 5_000));
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('T13b memory.search({chatId})：只返回该会话', async () => {
  const s = installScript({ permissions: ['memory:read', 'panel:action'], dataDir: tmpDir(), source: memScript("search({ chatId: 'group:9' })") });
  seedJournal(s.dataDir);
  const h = await bootHost({ dataDir: s.dataDir });
  try {
    const d = dataOf(await runAction(h, s.id, 'go'));
    assert.equal(d.ok, true);
    assert.ok(d.rows.length >= 2);
    assert.ok(d.rows.every((r) => r.chatId === 'group:9'), `只该有 group:9，实际 ${JSON.stringify(d.rows.map((r) => r.chatId))}`);
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

/**
 * 040 改口径：50 条上限取消，`limit` 只夹下界（至少 1 条），上界交给调用方。
 * 夹具只有 60 条，`limit: 999` 应原样拿到 60 条。
 */
test('T14 memory.search({limit:999})：不再夹 50（返回全部 60 条）', async () => {
  const dataDir = tmpDir();
  const j = createJournal({ file: join(dataDir, 'journal.sqlite'), log: () => {} });
  const now = Date.now();
  try {
    for (let i = 0; i < 60; i += 1) {
      j.add({ id: `bulk-${i}`, at: now - (60 - i) * 1_000, chatId: 'c2c:1', sender: 'u1', role: 'user', text: `第 ${i} 条` });
    }
  } finally {
    try { j.close(); } catch { /* 忽略 */ }
  }
  const s = installScript({ permissions: ['memory:read', 'panel:action'], dataDir, source: memScript('search({ limit: 999 })') });
  const h = await bootHost({ dataDir });
  try {
    const d = dataOf(await runAction(h, s.id, 'go'));
    assert.equal(d.ok, true);
    assert.equal(d.rows.length, 60, `上限已取消，60 条应该全拿到，实际 ${d.rows.length}`);
    assert.equal(d.limit, 999, '返回值带 limit（原样回显）');
    assert.equal(d.offset, 0, '返回值带 offset');
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('T15 返回行不含 vec（库里真塞了 BLOB）', async () => {
  const s = installScript({ permissions: ['memory:read', 'panel:action'], dataDir: tmpDir(), source: memScript("search({ chatId: 'c2c:1' })") });
  seedJournal(s.dataDir);
  /** 先确认库里那条真的有 vec，否则这条用例是恒绿的假锁 */
  const probe = createJournal({ file: join(s.dataDir, 'journal.sqlite'), log: () => {} });
  let hasVec = false;
  try {
    hasVec = probe.recent('c2c:1', 10, 'chat').some((r) => r.id === 'j-a' && r.vec);
  } finally {
    try { probe.close(); } catch { /* 忽略 */ }
  }
  assert.equal(hasVec, true, '夹具没塞上向量，这条用例会变成假锁');

  const h = await bootHost({ dataDir: s.dataDir });
  try {
    const d = dataOf(await runAction(h, s.id, 'go'));
    assert.equal(d.ok, true);
    assert.ok(d.rows.length >= 1);
    for (const r of d.rows) {
      assert.ok(!Object.prototype.hasOwnProperty.call(r, 'vec'), `返回行不许带 vec：${JSON.stringify(Object.keys(r))}`);
      assert.ok(!Object.prototype.hasOwnProperty.call(r, 'digest'), 'digest 也不给');
      assert.ok(!Object.prototype.hasOwnProperty.call(r, 'keepUntil'), 'keepUntil 也不给');
    }
    assert.deepEqual(
      Object.keys(d.rows[0]).sort(),
      ['at', 'chatId', 'day', 'id', 'kind', 'level', 'role', 'sender', 'text'],
      '字段白名单固定，多一个都是泄漏',
    );
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('T16 未声明 memory:read：api.memory 是 undefined（防回归）', async () => {
  const s = installScript({
    permissions: ['panel:action'],
    dataDir: tmpDir(),
    source: `
export function createActions({ api }) {
  return { async probe() { return { ok: true, data: { undef: api.memory === undefined } }; } };
}
`,
  });
  const h = await bootHost({ dataDir: s.dataDir });
  try {
    const d = dataOf(await runAction(h, s.id, 'probe'));
    assert.equal(d.undef, true);
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('T17 三个接口各自抛错：返回 {ok:false}，宿主不崩', async () => {
  const fake = fakeLlm({ throwOnStream: true });
  const s = installScript({
    permissions: ['llm', 'panel:action', 'memory:read'],
    dataDir: tmpDir(),
    source: `
export function createActions({ api }) {
  return {
    async go() {
      const out = {};
      out.llm = await api.llm('hi');
      /** 带 getter 的 payload：宿主一读 text 就抛，检验 catch 那一层 */
      out.action = await api.action('notify', { get text() { throw new Error('boom-notify'); } });
      out.memory = await api.memory.search({ get limit() { throw new Error('boom-memory'); } });
      return { ok: true, data: out };
    },
  };
}
`,
  });
  const h = await bootHost({ dataDir: s.dataDir, llm: fake, extraConfig: { model: { default: { provider: 'p1', model: 'm1' } } } });
  try {
    const d = dataOf(await runAction(h, s.id, 'go'));
    assert.equal(d.llm.ok, false, `llm 抛错要转成 ok:false，实际 ${JSON.stringify(d.llm)}`);
    assert.equal(d.llm.reason, 'exception');
    assert.equal(d.action.ok, false, `action 抛错要转成 ok:false，实际 ${JSON.stringify(d.action)}`);
    assert.equal(d.action.reason, 'exception');
    assert.equal(d.memory.ok, false, `memory 抛错要转成 ok:false，实际 ${JSON.stringify(d.memory)}`);
    assert.equal(d.memory.reason, 'exception');
    assert.deepEqual(d.memory.rows, [], '失败时 rows 也要给空数组（形状统一）');
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});
