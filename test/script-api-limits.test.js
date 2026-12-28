/**
 * 任务 040：取消脚本接口的硬限制（036 补全）。
 *
 * 036 落地时宿主替脚本做了几个决定：8000 字拒、maxTokens 夹 2000、
 * temperature 夹 [0,2]、system 截 2000、memory 最多 50 条且不能翻页、
 * send 静默截到 1200。040 的口径是「不替脚本做决定」：不夹、不截，
 * 真的做不到就如实报错（`context_overflow` / `too_long`），绝不静默降级。
 *
 * 这份测试盯的是**限制被取消**这件事本身，所以每条都在断「传进去的值
 * 原样到达下游」，而不是断某个具体上限——上限再变一次，这些用例仍然有效。
 *
 * 跑法：node --test test/script-api-limits.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { join } from 'node:path';

import { createJournal } from '../src/journal.js';
import { clearInProcessCache } from '../src/ext-inprocess.js';

const HOMES = [];
test.after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpDir(tag = 'roost-apilimits-') {
  const d = fs.mkdtempSync(join(os.tmpdir(), tag));
  HOMES.push(d);
  return d;
}

const silent = () => {};
let seq = 0;

/** 造一个「已装脚本」的目录：`<dataDir>/scripts/<id>/index.mjs` + `.source.json` */
function installScript({ id = `lim${++seq}`, source, permissions = [], version = '1.0.0', dataDir = tmpDir() } = {}) {
  const root = join(dataDir, 'scripts', id);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(join(root, 'index.mjs'), source, 'utf8');
  fs.writeFileSync(join(root, '.source.json'), `${JSON.stringify({
    id, version, sha256: 'a'.repeat(64), size: 1, permissions, url: 'https://example.com/x.mjs', installedAt: 1,
  }, null, 2)}\n`, 'utf8');
  return { id, root, entry: 'index.mjs', dataDir, permissions };
}

/**
 * 假模型服务。`calls` 记每次 `stream()` 的入参。
 * `throwMessage` 非空时 `stream()` 直接抛该错误（用来测 `context_overflow` 的翻译）。
 */
function fakeLlm({ text = '这是模型写的', throwMessage = '' } = {}) {
  const calls = [];
  return {
    calls,
    stream(args) {
      calls.push(args);
      if (throwMessage) throw new Error(throwMessage);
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

/** 起一个真宿主（与 `script-host-api.test.js` 同一套桩） */
async function bootHost({ dataDir, scripts = { enabled: true }, llm = null, extraConfig = null } = {}) {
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
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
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
  const host = await import(`../src/host.js?apilimits=${Date.now()}-${Math.random()}`);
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

async function runAction(h, id, action, payload = null) {
  const r = await h.quick('extensions.ui.action', { id, action, payload });
  return { status: r.statusCode, body: r.body };
}

const dataOf = (r) => {
  assert.equal(r.status, 200, `动作应该成功，实际 HTTP ${r.status}：${JSON.stringify(r.body)}`);
  return r.body.data;
};

const MODEL = { model: { default: { provider: 'p1', model: 'm1' } } };

/** 脚本：直接把 `api.llm(prompt, opts)` 的结果当 data 交回去 */
const llmScript = (call) => `
export function createActions({ api }) {
  return { async go() { return { ok: true, data: await ${call} }; } };
}
`;

/** 脚本：`api.memory.<body>` */
const memScript = (body) => `
export function createActions({ api }) {
  return { async go(p) { return { ok: true, data: await api.memory.${body} }; } };
}
`;

/** 往库里塞 N 条（同会话、按 at 递增），返回 now */
function seedRows(dataDir, n, chatId = 'c2c:1') {
  const j = createJournal({ file: join(dataDir, 'journal.sqlite'), log: () => {} });
  const now = Date.now();
  try {
    for (let i = 0; i < n; i += 1) {
      j.add({ id: `bulk-${i}`, at: now - (n - i) * 1_000, chatId, sender: 'u1', role: 'user', text: `第 ${i} 条` });
    }
  } finally {
    try { j.close(); } catch { /* 忽略 */ }
  }
  return now;
}

// ================================================================ llm：不夹、不拒、不截

test('T1 api.llm 传 20000 字：不因宿主上限被拒（模型真被调用）', async () => {
  const fake = fakeLlm();
  const s = installScript({
    permissions: ['llm', 'panel:action'],
    dataDir: tmpDir(),
    source: llmScript("api.llm('字'.repeat(20000))"),
  });
  const h = await bootHost({ dataDir: s.dataDir, llm: fake, extraConfig: MODEL });
  try {
    const d = dataOf(await runAction(h, s.id, 'go'));
    assert.notEqual(d.reason, 'too_long', `不该再因宿主 8000 字上限被拒：${JSON.stringify(d)}`);
    assert.equal(d.ok, true, `应该真的调到模型，实际 ${JSON.stringify(d)}`);
    assert.equal(fake.calls.length, 1, '超长 prompt 应该照常进模型调用');
    assert.equal(fake.calls[0].messages[0].content[0].text.length, 20000, 'prompt 原样透传，不截');
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('T2 api.llm({maxTokens:5000})：原样透传给 llm.stream（不夹 2000）', async () => {
  const fake = fakeLlm();
  const s = installScript({
    permissions: ['llm', 'panel:action'],
    dataDir: tmpDir(),
    source: llmScript("api.llm('hi', { maxTokens: 5000 })"),
  });
  const h = await bootHost({ dataDir: s.dataDir, llm: fake, extraConfig: MODEL });
  try {
    dataOf(await runAction(h, s.id, 'go'));
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].maxTokens, 5000, 'maxTokens 必须原样透传，不许夹到 2000');
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('T3 api.llm({temperature:-1})：原样透传（不夹 [0,2]）', async () => {
  const fake = fakeLlm();
  const s = installScript({
    permissions: ['llm', 'panel:action'],
    dataDir: tmpDir(),
    source: llmScript("api.llm('hi', { temperature: -1 })"),
  });
  const h = await bootHost({ dataDir: s.dataDir, llm: fake, extraConfig: MODEL });
  try {
    dataOf(await runAction(h, s.id, 'go'));
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].temperature, -1, 'temperature 必须原样透传，不许夹到 0');
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('T4 api.llm({system: 3000 字})：system 完整透传（不截 2000）', async () => {
  const fake = fakeLlm();
  const s = installScript({
    permissions: ['llm', 'panel:action'],
    dataDir: tmpDir(),
    source: llmScript("api.llm('hi', { system: 'x'.repeat(3000) })"),
  });
  const h = await bootHost({ dataDir: s.dataDir, llm: fake, extraConfig: MODEL });
  try {
    dataOf(await runAction(h, s.id, 'go'));
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].system.length, 3000, 'system 不许截断');
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('T4b 模型报「超上下文」：翻译成 context_overflow 且带实际字数', async () => {
  const fake = fakeLlm({ throwMessage: 'This model\'s maximum context length is 8192 tokens, but you requested 30000 tokens' });
  const s = installScript({
    permissions: ['llm', 'panel:action'],
    dataDir: tmpDir(),
    source: llmScript("api.llm('字'.repeat(20000))"),
  });
  const h = await bootHost({ dataDir: s.dataDir, llm: fake, extraConfig: MODEL });
  try {
    const d = dataOf(await runAction(h, s.id, 'go'));
    assert.equal(d.ok, false);
    assert.equal(d.reason, 'context_overflow', `超上下文要单独报，实际 ${JSON.stringify(d)}`);
    assert.match(d.message, /20000/, 'message 要带实际字数');
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('T4c 普通异常：仍是 exception（不许冒充 context_overflow）', async () => {
  const fake = fakeLlm({ throwMessage: 'socket hang up' });
  const s = installScript({
    permissions: ['llm', 'panel:action'],
    dataDir: tmpDir(),
    source: llmScript("api.llm('hi')"),
  });
  const h = await bootHost({ dataDir: s.dataDir, llm: fake, extraConfig: MODEL });
  try {
    const d = dataOf(await runAction(h, s.id, 'go'));
    assert.equal(d.ok, false);
    assert.equal(d.reason, 'exception', `普通异常不许说成 context_overflow，实际 ${JSON.stringify(d)}`);
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

// ================================================================ memory：不夹 50、支持 offset

test('T5 memory.search({limit:200}) 有 200 条：返回 200 条（不再 50 上限）', async () => {
  const dataDir = tmpDir();
  seedRows(dataDir, 200);
  const s = installScript({ permissions: ['memory:read', 'panel:action'], dataDir, source: memScript('search(p)') });
  const h = await bootHost({ dataDir });
  try {
    const d = dataOf(await runAction(h, s.id, 'go', { limit: 200 }));
    assert.equal(d.ok, true);
    assert.equal(d.rows.length, 200, `上限已取消，应该拿到 200 条，实际 ${d.rows.length}`);
    assert.equal(d.limit, 200, '返回值要带 limit 便于翻页');
    assert.equal(d.offset, 0, '返回值要带 offset 便于翻页');
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('T6 search({limit:20,offset:20}) 与 offset:0 不重叠，合计 40 条不重不漏', async () => {
  const dataDir = tmpDir();
  seedRows(dataDir, 60);
  const s = installScript({ permissions: ['memory:read', 'panel:action'], dataDir, source: memScript('search(p)') });
  const h = await bootHost({ dataDir });
  try {
    const first = dataOf(await runAction(h, s.id, 'go', { limit: 20, offset: 0 }));
    const second = dataOf(await runAction(h, s.id, 'go', { limit: 20, offset: 20 }));
    assert.equal(first.rows.length, 20);
    assert.equal(second.rows.length, 20, `offset 生效时第二页也应有 20 条，实际 ${second.rows.length}`);
    assert.equal(second.offset, 20);
    assert.equal(second.limit, 20);
    const a = new Set(first.rows.map((r) => r.id));
    const b = new Set(second.rows.map((r) => r.id));
    const overlap = [...a].filter((id) => b.has(id));
    assert.deepEqual(overlap, [], `两页不许重叠，实际重叠 ${JSON.stringify(overlap)}`);
    assert.equal(new Set([...a, ...b]).size, 40, '两页合计 40 条不重不漏');
    /** 直接对 journal 断言 offset 语义：offset:5 要跳过最近 5 条（SQLite 版与内存版同口径） */
    const j = createJournal({ file: join(dataDir, 'journal.sqlite'), log: () => {} });
    try {
      const now = Date.now();
      const skipped = j.inRange({ from: now - 600_000, to: now + 600_000, limit: 5, offset: 5, chatId: 'c2c:1' });
      assert.deepEqual(skipped.map((r) => r.id), ['bulk-54', 'bulk-53', 'bulk-52', 'bulk-51', 'bulk-50'], `offset 5 要跳过最近 5 条，实际 ${JSON.stringify(skipped.map((r) => r.id))}`);
    } finally {
      try { j.close(); } catch { /* 忽略 */ }
    }
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('T9 journal.inRange 不传 offset：结果与改前逐条相同（默认 0）', () => {
  const dataDir = tmpDir();
  const now = seedRows(dataDir, 10);
  const j = createJournal({ file: join(dataDir, 'journal.sqlite'), log: () => {} });
  try {
    const base = j.inRange({ from: now - 60_000, to: now + 60_000, limit: 5, chatId: 'c2c:1' });
    assert.equal(base.length, 5);
    assert.deepEqual(base.map((r) => r.id), ['bulk-9', 'bulk-8', 'bulk-7', 'bulk-6', 'bulk-5'], '不传 offset 仍是最近的 5 条');
    /** 显式 offset:0 必须与不传等价——默认值写漏会让这里 undefined 进 SQL 直接报错 */
    const explicit = j.inRange({ from: now - 60_000, to: now + 60_000, limit: 5, offset: 0, chatId: 'c2c:1' });
    assert.deepEqual(explicit.map((r) => r.id), base.map((r) => r.id), 'offset 默认值必须是 0');
    /** 不带 offset 且不带 chatId：同样按最近 5 条走（全库） */
    const globalTop = j.inRange({ from: now - 60_000, to: now + 60_000, limit: 5 });
    assert.deepEqual(globalTop.map((r) => r.id), base.map((r) => r.id), '不带 chatId 时行为同样不变');
  } finally {
    try { j.close(); } catch { /* 忽略 */ }
  }
});

// ================================================================ action：超长如实拒，不静默截断

test('T7 api.action("send", 1500 字)：reason=too_long 且一条都没发', async () => {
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
    /** 互不相同的 1500 字：避开 `guardOutgoing` 的退化检测，测的才是长度这一条 */
    const long = Array.from({ length: 1500 }, (_, i) => String.fromCharCode(0x4e00 + i)).join('');
    const d = dataOf(await runAction(h, s.id, 'go', { text: long }));
    assert.equal(d.ok, false, `超长必须如实拒，实际 ${JSON.stringify(d)}`);
    assert.equal(d.reason, 'too_long');
    assert.match(d.message, /1500/, 'message 要带实际字数');
    assert.match(d.message, /1200/, 'message 要带上限，脚本才知道怎么分段');
    const sent = rpc.calls.filter((c) => c.method === 'msg.send');
    assert.equal(sent.length, 0, '超长不许静默截断后发出去');
  } finally {
    h.done();
    rpc.close();
    clearInProcessCache(s.id);
  }
});

// ================================================================ 回归守卫（改前改后都绿）

test('T8 回归：空 prompt 仍 bad_prompt / 额度不足仍 quota / 未声明 llm 仍 undefined', async () => {
  /** ① 空 prompt */
  {
    const fake = fakeLlm();
    const s = installScript({
      permissions: ['llm', 'panel:action'],
      dataDir: tmpDir(),
      source: llmScript("api.llm('   ')"),
    });
    const h = await bootHost({ dataDir: s.dataDir, llm: fake, extraConfig: MODEL });
    try {
      const d = dataOf(await runAction(h, s.id, 'go'));
      assert.equal(d.ok, false);
      assert.equal(d.reason, 'bad_prompt', '空 prompt 仍要拒（取消的是长度上限，不是空值校验）');
      assert.equal(fake.calls.length, 0, '空 prompt 不该调模型');
    } finally {
      h.done();
      clearInProcessCache(s.id);
    }
  }
  /** ② 额度不足 */
  {
    const fake = fakeLlm();
    const s = installScript({
      permissions: ['llm', 'panel:action'],
      dataDir: tmpDir(),
      source: llmScript("api.llm('hi')"),
    });
    const h = await bootHost({
      dataDir: s.dataDir,
      llm: fake,
      extraConfig: { ...MODEL, quota: { script_llm: { max: 0 } } },
    });
    try {
      const d = dataOf(await runAction(h, s.id, 'go'));
      assert.equal(d.ok, false);
      assert.equal(d.reason, 'quota', '额度仍要前置，不通过不调模型');
      assert.equal(fake.calls.length, 0);
    } finally {
      h.done();
      clearInProcessCache(s.id);
    }
  }
  /** ③ 未声明 llm 权限 */
  {
    const s = installScript({
      permissions: ['panel:action'],
      dataDir: tmpDir(),
      source: `
export function createActions({ api }) {
  return { async go() { return { ok: true, data: { undef: api.llm === undefined } }; } };
}
`,
    });
    const h = await bootHost({ dataDir: s.dataDir, llm: fakeLlm() });
    try {
      const d = dataOf(await runAction(h, s.id, 'go'));
      assert.equal(d.undef, true, '权限门控不许动：没声明 llm 就没有 api.llm');
    } finally {
      h.done();
      clearInProcessCache(s.id);
    }
  }
});
