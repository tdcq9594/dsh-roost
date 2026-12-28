/**
 * U44 `/memory/browse` facts 接向量候选：真 host 启动集成测试。
 * stub 本地 HTTP `/embeddings`（OpenAI 兼容），钉住：
 * 默认未配=现状、语义命中、kw+vec 合并、失败/超时/禁用/`semantic=0` 逐字回落、
 * 分页一致、归档口径、作用域隔离、批量校验/维度不符。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const noop = () => () => {};

/** 向量表：查询与事实共用一张表（文本精确匹配），未登记走默认正交向量 */
const VECTORS = {
  '睡不好': [1, 0, 0, 0],
  '最近经常熬夜': [0.8, 0.6, 0, 0], // cos 0.8
  '午睡打盹': [0.6, 0.8, 0, 0], // cos 0.6
  '熬夜看球': [0.8, 0.6, 0, 0],
  '以前经常熬夜': [0.8, 0.6, 0, 0],
  '旧住址记录': [0.6, 0.8, 0, 0],
  'A会话的熬夜习惯': [0.8, 0.6, 0, 0],
  'B会话的秘密熬夜': [0.8, 0.6, 0, 0],
  '咖啡': [0, 0, 0, 1],
  '下午喜欢喝咖啡': [0, 0, 0, 1], // cos 1
  '咖啡机坏了': [0.8, 0.6, 0, 0], // cos 0（仅关键词命中）
  '主人说睡不好': [0, 0, 1, 0], // 对『睡不好』cos 0（仅关键词）
  '今天睡不好': [0, 0, 1, 0],
  '喝下午茶': [1, 0], // 维度不符（2 维）
};
const DEFAULT_VEC = [0, 0, 1, 0];

function startStub() {
  const state = {
    mode: 'ok',
    requests: [],
    sockets: new Set(),
    vectors: { ...VECTORS },
    defaultVec: DEFAULT_VEC,
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let input = [];
      try {
        input = JSON.parse(body)?.input || [];
      } catch {
        input = [];
      }
      state.requests.push(Array.isArray(input) ? input.slice() : []);
      if (state.mode === 'hang') return; // 永不回应 → 触发整体超时
      if (state.mode === 'hangMany' && input.length > 1) return; // 只挂起 facts 批量 → 触发 1500ms 整体超时
      if (state.mode === 'fail500') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
        return;
      }
      const vecOf = (t) => state.vectors[t] ?? state.defaultVec;
      let data;
      if (state.mode === 'badLen') {
        // 少给一条 → embed.ts 抛「返回条数不对」→ 整批失败
        data = input.slice(1).map((t, i) => ({ index: i, embedding: vecOf(t) }));
      } else if (state.mode === 'emptyVec') {
        data = input.map((t, i) => ({ index: i, embedding: [] }));
      } else {
        data = input.map((t, i) => ({ index: i, embedding: vecOf(t) }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data }));
    });
  });
  server.on('connection', (s) => {
    state.sockets.add(s);
    s.on('close', () => state.sockets.delete(s));
  });
  state.server = server;
  state.close = async () => {
    try { for (const s of state.sockets) s.destroy(); } catch {}
    try { server.closeAllConnections?.(); } catch {}
    await new Promise((resolve) => server.close(() => resolve()));
  };
  return state;
}

function metaOf(f) {
  const m = { w: 1, at: f.at ?? 1000 };
  if (f.until !== undefined) m.until = f.until;
  if (f.archivedAt !== undefined) m.archivedAt = f.archivedAt;
  return m;
}

function makeSeed({ global = [], chat = {} } = {}) {
  const meta = { global: {}, chats: {} };
  const chats = {};
  for (const f of global) meta.global[f.text] = metaOf(f);
  for (const [cid, arr] of Object.entries(chat)) {
    chats[cid] = arr.map((f) => f.text);
    meta.chats[cid] = {};
    for (const f of arr) meta.chats[cid][f.text] = metaOf(f);
  }
  return { schemaVersion: 3, global: global.map((f) => f.text), chats, meta };
}

async function boot({ seed = null, embedding = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-browse-sem-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const cleanups = [];

  const stub = startStub();
  const port = await new Promise((resolve) => {
    stub.server.listen(0, '127.0.0.1', () => resolve(stub.server.address().port));
  });
  const stubBaseUrl = `http://127.0.0.1:${port}/v1`;

  const cfg = { server: { port: 17329 } };
  if (embedding) {
    cfg.memory = {
      embedding: {
        model: embedding.model || 'stub-embed',
        baseUrl: embedding.baseUrl !== undefined ? embedding.baseUrl : stubBaseUrl,
        batch: embedding.batch || 16,
        minScore: embedding.minScore ?? 0.4,
      },
    };
  }
  writeFileSync(join(data, 'config.json'), JSON.stringify(cfg), 'utf8');
  if (seed) writeFileSync(join(data, 'memory.json'), JSON.stringify(seed), 'utf8');

  const routes = new Map();
  const ctx = {
    agents: { get: () => null, list: () => [], create: async () => ({ id: 'a', ctx: {} }) },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: () => noop },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
    config: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    effect: (cb) => { const off = typeof cb === 'function' ? cb() : null; if (typeof off === 'function') cleanups.push(off); return noop; },
    on: () => noop,
    dataDir: data,
    dir,
  };
  const host = await import(`../src/host.js?browse-sem=${Date.now()}-${Math.random()}`);
  host.apply(ctx);

  const call = async (path, body, method = 'POST') => {
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      end(s) { try { this.body = JSON.parse(s); } catch { this.body = s; } },
    };
    const req = {
      method,
      url: path,
      headers: { host: '127.0.0.1:17329' },
      async *[Symbol.asyncIterator]() { if (body) yield JSON.stringify(body); },
    };
    const key = path.split('?')[0];
    const h = routes.get(path) || routes.get(key);
    assert.ok(h, `路由没注册：${path}`);
    await h(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    return { status: res.statusCode, ...res.body };
  };

  const browse = (params = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) qs.set(k, String(v));
    }
    const s = qs.toString();
    return call(`/roost/api/memory/browse${s ? `?${s}` : ''}`, null, 'GET');
  };

  return {
    browse,
    call,
    stub,
    facts: (r) => (r.items || []).filter((i) => i.kind === 'fact'),
    factByText: (r, text) => (r.items || []).find((i) => i.kind === 'fact' && i.text === text),
    done: async () => {
      for (const c of cleanups) { try { c(); } catch {} }
      await stub.close();
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

const noViaAnywhere = (r) => {
  for (const it of r.items || []) {
    assert.equal('via' in it, false, `不应出现 via：${JSON.stringify(it)}`);
    assert.equal('score' in it, false, `不应出现 score：${JSON.stringify(it)}`);
  }
};

test('默认未配 embedding：响应与现状一致，无 via/score，stub 零请求', async () => {
  const b = await boot({
    seed: makeSeed({
      global: [
        { text: '主人喜欢养猫', at: 200 },
        { text: '下午喜欢喝咖啡', at: 100 },
      ],
    }),
  });
  try {
    const r = await b.browse({ q: '猫' });
    assert.equal(r.status, 200);
    assert.equal(r.ok, true);
    assert.deepEqual(Object.keys(r).sort().filter((k) => k !== 'status'), ['hasMore', 'items', 'ok', 'total']);
    const facts = b.facts(r);
    assert.equal(facts.length, 1);
    assert.equal(facts[0].text, '主人喜欢养猫');
    assert.deepEqual(
      Object.keys(facts[0]),
      ['kind', 'scope', 'id', 'text', 'at', 'tier', 'pin', 'brightness', 'archived'],
      '默认路径的 fact 字段形状必须逐字不变',
    );
    noViaAnywhere(r);
    assert.equal(b.stub.requests.length, 0, '未配 embedding 不得发任何 /embeddings 请求');
  } finally {
    await b.done();
  }
});

test('配了 embedding：语义相关但无子串的 fact 被带回（via=vec, score≈0.8）', async () => {
  const b = await boot({
    seed: makeSeed({
      global: [
        { text: '最近经常熬夜', at: 2000 },
        { text: '下午喜欢喝咖啡', at: 1000 },
      ],
    }),
    embedding: { minScore: 0.4 },
  });
  try {
    const r = await b.browse({ q: '睡不好' });
    assert.equal(r.ok, true);
    assert.equal(r.total, 1);
    assert.equal(r.hasMore, false);
    const facts = b.facts(r);
    assert.equal(facts.length, 1);
    const hit = facts[0];
    assert.equal(hit.text, '最近经常熬夜');
    assert.equal(hit.via, 'vec');
    assert.equal(hit.score, 0.8);
    assert.equal(hit.archived, false);
    assert.equal(b.factByText(r, '下午喜欢喝咖啡'), undefined, '无关事实不得被向量带回');
    assert.ok(b.stub.requests.length >= 1, '应真的请求了 /embeddings');
  } finally {
    await b.done();
  }
});

test('关键词+语义同时命中：一条 via=kw+vec；仅关键词命中 via=kw 不带 score；total 不重复', async () => {
  const b = await boot({
    seed: makeSeed({
      global: [
        { text: '下午喜欢喝咖啡', at: 3000 },
        { text: '咖啡机坏了', at: 2000 },
      ],
    }),
    embedding: { minScore: 0.4 },
  });
  try {
    const r = await b.browse({ q: '咖啡' });
    assert.equal(r.ok, true);
    const facts = b.facts(r);
    assert.equal(facts.length, 2, '双命中只出一条');
    assert.equal(r.total, 2);
    const both = b.factByText(r, '下午喜欢喝咖啡');
    assert.equal(both.via, 'kw+vec');
    assert.equal(both.score, 1);
    const kwOnly = b.factByText(r, '咖啡机坏了');
    assert.equal(kwOnly.via, 'kw');
    assert.equal('score' in kwOnly, false, '仅关键词命中不带 score');
    const ids = facts.map((x) => `${x.scope}:${x.id}`);
    assert.equal(new Set(ids).size, ids.length, '不得重复返回同一条 fact');
  } finally {
    await b.done();
  }
});

test('stub 返回 500：回落纯关键词，响应与基线一致（HTTP 200 / 无 via/score）', async () => {
  const b = await boot({
    seed: makeSeed({
      global: [
        { text: '最近经常熬夜', at: 2000 },
        { text: '主人说睡不好', at: 1000 },
      ],
    }),
    embedding: { minScore: 0.4 },
  });
  b.stub.mode = 'fail500';
  try {
    const r = await b.browse({ q: '睡不好' });
    assert.equal(r.status, 200);
    assert.equal(r.ok, true);
    const facts = b.facts(r);
    assert.equal(facts.length, 1);
    assert.equal(facts[0].text, '主人说睡不好');
    assert.equal(r.total, 1);
    noViaAnywhere(r);
    assert.ok(b.stub.requests.length >= 1, '应尝试过向量接口');
  } finally {
    await b.done();
  }
});

test('facts 批量请求挂起超过 1500ms 超时：回落关键词，不报错不挂死', async () => {
  const b = await boot({
    seed: makeSeed({
      global: [
        { text: '最近经常熬夜', at: 2000 },
        { text: '主人说睡不好', at: 1000 },
      ],
    }),
    embedding: { minScore: 0.4 },
  });
  /** 只挂起批量（facts many）；单条查询保持可用（日记半边自己的语义路不受本改动影响） */
  b.stub.mode = 'hangMany';
  try {
    const t0 = Date.now();
    const r = await b.browse({ q: '睡不好' });
    const dt = Date.now() - t0;
    assert.ok(dt >= 1300, `应在超时 deadline 附近返回，实际 ${dt}ms`);
    assert.ok(dt < 6000, `不得挂死，实际 ${dt}ms`);
    assert.equal(r.status, 200);
    assert.equal(r.ok, true);
    const facts = b.facts(r);
    assert.equal(facts.length, 1);
    assert.equal(facts[0].text, '主人说睡不好');
    noViaAnywhere(r);
    assert.ok(b.stub.requests.some((arr) => arr.length > 1), '应确实发过 facts 批量请求并超时');
  } finally {
    await b.done();
  }
});

test('semantic=0 / false 只关 facts 向量候选：不发 facts 批量请求；不传则默认启用', async () => {
  const b = await boot({
    seed: makeSeed({
      global: [
        { text: '最近经常熬夜', at: 2000 },
        { text: '主人说睡不好', at: 1000 },
      ],
    }),
    embedding: { minScore: 0.4 },
  });
  try {
    for (const flag of ['0', 'false']) {
      const r = await b.browse({ q: '睡不好', semantic: flag });
      assert.equal(r.ok, true);
      const facts = b.facts(r);
      assert.equal(facts.length, 1, `semantic=${flag} 应只留关键词命中`);
      assert.equal(facts[0].text, '主人说睡不好');
      noViaAnywhere(r);
      assert.equal(
        b.stub.requests.some((arr) => arr.length > 1),
        false,
        `semantic=${flag} 不得为 facts 发批量向量请求（日记半边既有语义路不归本参数管）`,
      );
    }
    const before = b.stub.requests.length;
    const on = await b.browse({ q: '睡不好' });
    assert.equal(b.factByText(on, '最近经常熬夜')?.via, 'vec', '缺省应启用语义候选');
    assert.ok(b.stub.requests.length > before, '缺省路径应真的发了向量请求');
    assert.ok(b.stub.requests.some((arr) => arr.length > 1), '缺省路径应发 facts 批量请求');
  } finally {
    await b.done();
  }
});

test('分页稳定：limit=2 逐页翻完并集=全量、无重无漏、hasMore 边界正确、关键词相对顺序不变、缓存生效', async () => {
  const b = await boot({
    seed: makeSeed({
      global: [
        { text: '最近经常熬夜', at: 6000 },
        { text: '主人说睡不好', at: 5000 },
        { text: '午睡打盹', at: 4000 },
        { text: '每天早起跑步', at: 3000 },
        { text: '晚上喝牛奶', at: 2000 },
      ],
      chat: {
        CHAT_P: [
          { text: '熬夜看球', at: 5500 },
          { text: '今天睡不好', at: 2500 },
          { text: '周末去爬山', at: 1500 },
        ],
      },
    }),
    embedding: { minScore: 0.4 },
  });
  try {
    const pages = [];
    const seen = [];
    let offset = 0;
    for (let guard = 0; guard < 10; guard += 1) {
      const r = await b.browse({ q: '睡不好', chatId: 'CHAT_P', limit: 2, offset });
      assert.equal(r.ok, true);
      assert.equal(r.total, 5, '候选集合：3 条向量命中 + 2 条关键词命中');
      assert.equal(r.hasMore, offset + 2 < r.total, `offset=${offset} hasMore 边界`);
      const facts = b.facts(r);
      assert.equal(facts.length, Math.min(2, r.total - offset));
      for (const f of facts) seen.push(f.text);
      pages.push(facts.map((f) => f.text));
      if (!r.hasMore) break;
      offset += 2;
    }
    assert.deepEqual(pages, [
      ['最近经常熬夜', '熬夜看球'],
      ['主人说睡不好', '午睡打盹'],
      ['今天睡不好'],
    ]);
    assert.equal(new Set(seen).size, seen.length, '跨页不得重复');
    assert.equal(seen.length, 5, '不得漏条');
    // 关键词相对顺序（at 降序）与现状一致
    const kwOrder = seen.filter((t) => t.includes('睡不好'));
    assert.deepEqual(kwOrder, ['主人说睡不好', '今天睡不好']);
    for (const bad of ['每天早起跑步', '晚上喝牛奶', '周末去爬山']) {
      assert.equal(seen.includes(bad), false, `无关事实不应出现：${bad}`);
    }
    // 缓存：只有第一页把整批 facts 交给 many；后续页只算查询向量（input 长度 1）
    const batched = b.stub.requests.filter((arr) => arr.length > 1);
    assert.equal(batched.length, 1, '后续页必须命中进程内缓存，不再重算 facts 向量');
  } finally {
    await b.done();
  }
});

test('归档 / 带 until 的条目仍进入向量候选并标 archived:true', async () => {
  const b = await boot({
    seed: makeSeed({
      global: [
        { text: '以前经常熬夜', at: 2000, until: 1700000000000 },
        { text: '旧住址记录', at: 1500, archivedAt: 1700000000001 },
        { text: '最近经常熬夜', at: 1000 },
      ],
    }),
    embedding: { minScore: 0.4 },
  });
  try {
    const r = await b.browse({ q: '睡不好' });
    assert.equal(r.ok, true);
    const oldUntil = b.factByText(r, '以前经常熬夜');
    assert.ok(oldUntil, '带 until 的旧事实也应被向量带回');
    assert.equal(oldUntil.via, 'vec');
    assert.equal(oldUntil.archived, true);
    const oldArchived = b.factByText(r, '旧住址记录');
    assert.ok(oldArchived, '带 archivedAt 的旧事实也应被向量带回');
    assert.equal(oldArchived.via, 'vec');
    assert.equal(oldArchived.archived, true);
    const normal = b.factByText(r, '最近经常熬夜');
    assert.equal(normal.archived, false);
    assert.equal(b.facts(r).length, 3);
  } finally {
    await b.done();
  }
});

test('作用域隔离：global 与当前 chat 两层都能被向量命中；其它 chat 不串', async () => {
  const b = await boot({
    seed: makeSeed({
      global: [{ text: '最近经常熬夜', at: 100 }],
      chat: {
        CHAT_A: [{ text: 'A会话的熬夜习惯', at: 200 }],
        CHAT_B: [{ text: 'B会话的秘密熬夜', at: 300 }],
      },
    }),
    embedding: { minScore: 0.4 },
  });
  try {
    const a = await b.browse({ q: '睡不好', chatId: 'CHAT_A' });
    assert.equal(a.ok, true);
    const aFacts = b.facts(a);
    assert.deepEqual(aFacts.map((x) => x.text).sort(), ['A会话的熬夜习惯', '最近经常熬夜'].sort());
    const aScope = Object.fromEntries(aFacts.map((x) => [x.text, x.scope]));
    assert.equal(aScope['A会话的熬夜习惯'], 'chat');
    assert.equal(aScope['最近经常熬夜'], 'global');
    assert.equal(b.factByText(a, 'B会话的秘密熬夜'), undefined, 'A 会话不得看到 B 会话事实');
    assert.equal(aFacts.every((x) => x.via === 'vec'), true);

    const bb = await b.browse({ q: '睡不好', chatId: 'CHAT_B' });
    assert.deepEqual(b.facts(bb).map((x) => x.text).sort(), ['B会话的秘密熬夜', '最近经常熬夜'].sort());
    assert.equal(b.factByText(bb, 'A会话的熬夜习惯'), undefined);
  } finally {
    await b.done();
  }
});

test('many 返回条数不符（stub 少给一条）→ 整段回落关键词，无 via/score', async () => {
  const b = await boot({
    seed: makeSeed({
      global: [
        { text: '最近经常熬夜', at: 200 },
        { text: '主人说睡不好', at: 100 },
      ],
    }),
    embedding: { minScore: 0.4 },
  });
  b.stub.mode = 'badLen';
  try {
    const r = await b.browse({ q: '睡不好' });
    assert.equal(r.ok, true);
    const facts = b.facts(r);
    assert.equal(facts.length, 1);
    assert.equal(facts[0].text, '主人说睡不好');
    noViaAnywhere(r);
    assert.ok(b.stub.requests.length >= 1);
  } finally {
    await b.done();
  }
});

test('many 返回空向量 → 整段回落关键词，无 via/score', async () => {
  const b = await boot({
    seed: makeSeed({
      global: [
        { text: '最近经常熬夜', at: 200 },
        { text: '主人说睡不好', at: 100 },
      ],
    }),
    embedding: { minScore: 0.4 },
  });
  b.stub.mode = 'emptyVec';
  try {
    const r = await b.browse({ q: '睡不好' });
    assert.equal(r.ok, true);
    const facts = b.facts(r);
    assert.equal(facts.length, 1);
    assert.equal(facts[0].text, '主人说睡不好');
    noViaAnywhere(r);
    assert.ok(b.stub.requests.length >= 1);
  } finally {
    await b.done();
  }
});

test('embedding 配置不完整（baseUrl 为空）→ 视为未启用，回落关键词且零请求', async () => {
  const b = await boot({
    seed: makeSeed({
      global: [
        { text: '最近经常熬夜', at: 200 },
        { text: '主人说睡不好', at: 100 },
      ],
    }),
    embedding: { model: 'm', baseUrl: '', minScore: 0.4 },
  });
  try {
    const r = await b.browse({ q: '睡不好' });
    assert.equal(r.ok, true);
    const facts = b.facts(r);
    assert.equal(facts.length, 1);
    assert.equal(facts[0].text, '主人说睡不好');
    noViaAnywhere(r);
    assert.equal(b.stub.requests.length, 0);
  } finally {
    await b.done();
  }
});

test('q 为空（最近列表）：不跑向量，全量 facts、无 via/score、零请求', async () => {
  const b = await boot({
    seed: makeSeed({
      global: [
        { text: '甲', at: 100 },
        { text: '乙', at: 200 },
      ],
    }),
    embedding: { minScore: 0.4 },
  });
  try {
    const r = await b.browse({});
    assert.equal(r.ok, true);
    const facts = b.facts(r);
    assert.deepEqual(facts.map((x) => x.text), ['乙', '甲'], '仍按 at 降序');
    noViaAnywhere(r);
    assert.equal(b.stub.requests.length, 0, 'q 为空不得请求向量接口');
  } finally {
    await b.done();
  }
});

test('单条向量维度不符：只跳过该条，其余照常向量命中', async () => {
  const b = await boot({
    seed: makeSeed({
      global: [
        { text: '最近经常熬夜', at: 300 },
        { text: '喝下午茶', at: 200 },
        { text: '主人说睡不好', at: 100 },
      ],
    }),
    embedding: { minScore: 0.4 },
  });
  try {
    const r = await b.browse({ q: '睡不好' });
    assert.equal(r.ok, true);
    const facts = b.facts(r);
    assert.deepEqual(facts.map((x) => x.text), ['最近经常熬夜', '主人说睡不好']);
    assert.equal(b.factByText(r, '最近经常熬夜').via, 'vec');
    assert.equal(b.factByText(r, '最近经常熬夜').score, 0.8);
    assert.equal(b.factByText(r, '主人说睡不好').via, 'kw');
    assert.equal(b.factByText(r, '喝下午茶'), undefined, '维度不符的向量不得参与、也不得报错拖垮整批');
  } finally {
    await b.done();
  }
});
