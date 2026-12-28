/**
 * 045：历史消息只读出口（`POST /v1/history` + 脚本 `api.history`）。
 *
 * 这一项的价值全在「边界」上，所以这份测试盯的是**越界会不会被拒**，
 * 而不是「端点有没有返回」：
 *
 *   · **分页**：三页拼起来等于全量、无重叠（300 条种子）；
 *   · **跨会话**：默认只能查当前会话；打开后只能查群；**私聊永远拒**；
 *   · **scope**：只给 `memory:read` 不给 `history:read` 要 403（`scopeRequired`
 *     关掉才放行）；
 *   · **上限与保留期**：要 1000 只给 `maxLimit`，并标 `clampedTo`；`from`
 *     早于保留期要 `retention_expired`；
 *   · **附件**：只给类型与描述 —— 返回体里不许出现 base64、不许出现盘符路径；
 *   · **失败必须给 reason**：任何拒绝都是非 200 + 机器可读的码，
 *     绝不用空数组冒充「没有消息」（008 系列的教训）；
 *   · **脚本侧**：没声明 `history:read` 就没有 `api.history`；声明了也只能查
 *     触发它的那个会话，`chats` 这条跨会话能力根本不给。
 *
 * 两段跑法不同，各有理由：
 *   · `/v1` 那半段用**真账本 + 真 hooks + 真 HTTP**（`createInboundServer`）：
 *     账本查询、整形、鉴权、错误码都要真的走一遍；
 *   · 脚本那半段必须用**真 `createHost`**：断链在宿主那一层（`scriptHostOf`
 *     给不给 `history` 键），只测模块层会在修前也全绿。
 *
 * 跑法：node --test test/ext-history.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import { freePort } from './free-port-helper.js';
import { tempDir, waitFor } from './fixtures.js';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import http from 'node:http';

import { createLedgerReader } from '../src/ledger-read.js';
import { createExtApiHooks } from '../src/ext-api-hooks.js';
import { createApiV1 } from '../src/api-v1.js';
import { createClientStore } from '../src/ext-registry.js';
import { createInboundServer } from '../src/server.js';
import { runInProcessAction, clearInProcessCache } from '../src/ext-inprocess.js';

const sqlite = process.getBuiltinModule?.('node:sqlite');
const DAY = 24 * 3600 * 1000;
/** 种子数据的基准时间：固定值，避免「今天跑的用例明天红」 */
const BASE = Date.UTC(2026, 11, 1, 0, 0, 0);
const tmpDir = (tag = 'roost-hist-') => tempDir(test, tag);

/**
 * 造一份真账本。
 *
 * 列与框架 `events-schema.ts` 对齐（v6）：少一列就可能让「按列判」的分支
 * 走到老库退路上，测出来的就不是新版行为。
 */
function seedLedger(dir, rows) {
  const bots = join(dir, 'data', 'bots', 'main');
  fs.mkdirSync(bots, { recursive: true });
  const file = join(bots, 'events.db');
  const db = new sqlite.DatabaseSync(file);
  try {
    // 每套独立账本一次提交整批种子，保留真实落盘、唯一约束与全部查询。
    db.exec('BEGIN');
    db.exec(`
      CREATE TABLE events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        bot_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        msg_id TEXT,
        user_id TEXT,
        user_name TEXT,
        content TEXT NOT NULL DEFAULT '',
        at INTEGER NOT NULL,
        observed_at INTEGER NOT NULL,
        time_basis TEXT NOT NULL,
        dedupe TEXT NOT NULL UNIQUE,
        msg_idx TEXT,
        ref_msg_idx TEXT,
        union_openid TEXT,
        quoted TEXT,
        payload TEXT NOT NULL,
        plugin TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        reply_to TEXT,
        content_raw TEXT NOT NULL DEFAULT '',
        media TEXT NOT NULL DEFAULT ''
      );
    `);
    const cols = ['id', 'bot_id', 'kind', 'chat_id', 'msg_id', 'user_id', 'user_name',
      'content', 'at', 'observed_at', 'time_basis', 'dedupe', 'payload', 'media', 'plugin', 'source'];
    const ins = db.prepare(
      `INSERT INTO events (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
    );
    for (const r of rows) {
      ins.run(
        r.id, 'main', r.kind ?? 'group', r.chatId, r.msgId ?? r.id, r.userId ?? '',
        r.userName ?? '', r.content ?? '', r.at, r.at, r.timeBasis ?? 'server', r.id,
        r.payload ?? '{}', r.media ?? '', r.plugin ?? '', r.source ?? '',
      );
    }
    db.exec('COMMIT');
  } finally {
    db.close(); // 未提交的事务随连接关闭回滚
  }
  return file;
}

/** 300 条主群 + 另一个群 + 一个私聊；第 150 条带关键词，第 151 条带附件 */
function seedFixture(dir) {
  const rows = [];
  for (let i = 1; i <= 300; i += 1) {
    rows.push({
      id: `e${i}`,
      chatId: 'g1',
      msgId: `m${i}`,
      userId: i % 2 ? 'u1' : 'u2',
      userName: i % 2 ? '主人' : '李四',
      content: i === 150 ? '第150句 关键词在这里' : `第${i}句 普通内容`,
      at: BASE + i * 1000,
      payload: i === 151
        ? JSON.stringify({
          attachments: [
            {
              type: 'image', url: 'https://example.com/a.jpg', width: 800, height: 600, size: 204800,
              /** 下面这两个字段是**必须被丢掉**的东西：二进制与本地路径 */
              base64: 'iVBORw0KGgoAAAANSUhEUg==',
              path: 'C:\\Users\\q9079\\Pictures\\secret.jpg',
            },
            { type: 'file', filename: '报告.pdf', size: 1024, path: 'C:\\Users\\q9079\\Desktop\\报告.pdf' },
            { type: 'voice', asrText: '我说了句话' },
          ],
          elements: [{ type: 'ark', ark: { title: '卡片标题' } }],
          /** 只在 searchAttachments 打开时该被命中的词 */
          note: '隐藏词在附件描述里',
        })
        : '{}',
    });
  }
  for (let i = 1; i <= 5; i += 1) {
    rows.push({
      id: `h${i}`, chatId: 'g2', msgId: `hm${i}`, userId: 'u3', userName: '王五',
      content: `别的群第${i}句`, at: BASE + (400 + i) * 1000,
    });
  }
  for (let i = 1; i <= 3; i += 1) {
    rows.push({
      id: `p${i}`, chatId: 'p1', kind: 'c2c', msgId: `pm${i}`, userId: 'u1', userName: '主人',
      content: `私聊第${i}句`, at: BASE + (500 + i) * 1000,
    });
  }
  return seedLedger(dir, rows);
}

const DEFAULT_HISTORY = {
  enabled: true,
  scopeRequired: true,
  crossChat: false,
  maxLimit: 500,
  retentionDays: 0,
  defaultInclude: ['text', 'sender', 'time'],
  allowScript: true,
  searchAttachments: false,
};

/** 起一套「真账本 + 真 hooks + 真 HTTP」的 /v1，只覆盖历史出口要用的依赖 */
async function boot({
  history = {}, scopes = ['history:read', 'state:read'], lastChat = 'g1', seed = true,
} = {}) {
  if (!sqlite?.DatabaseSync) return null;
  const dir = tmpDir();
  /** `seed:false` = 造一个**没开账本**的部署（找不到 events.db） */
  if (seed) seedFixture(dir);

  const cfg = { extensions: { history: { ...DEFAULT_HISTORY, ...history } } };
  const store = createClientStore({ dir });
  const token = `hist-token-${Math.random().toString(36).slice(2)}`;
  store.add({
    id: 'ext:probe', extId: 'probe', name: '探针',
    hash: createHash('sha256').update(token).digest('hex'),
    scopes, enabled: true,
  });

  const ledger = createLedgerReader({ roostDirOf: () => dir, log: () => {} });
  const sessions = {
    g1: { kind: 'group', title: '群一' },
    g2: { kind: 'group', title: '群二' },
    p1: { kind: 'c2c', title: '私聊' },
  };
  const hooks = createExtApiHooks({
    cfgOf: () => cfg,
    ledgerOf: () => ledger,
    sessionOf: (id) => sessions[id] ?? null,
    lastChatOf: () => lastChat,
    ownerOf: () => 'u1',
    log: () => {},
  });
  const api = createApiV1({ dir, clientStore: store, auditFn: () => {}, hooks });

  // 产品端会过滤 0，使用系统分配的候选端口并保留监听冲突时的退避。
  const ports = await Promise.all([freePort(), freePort(), freePort()]);
  const inst = createInboundServer({
    port: ports[0], ports, token: '',
    onInbound: () => {}, onV1: (req, res, url, h) => api.handle(req, res, url, h), log: () => {},
  });
  const close = async () => {
    const closed = inst.server.listening ? once(inst.server, 'close') : null;
    inst.close();
    inst.server.closeAllConnections();
    try { await closed; } finally { ledger.close(); }
  };
  let at;
  try {
    at = await waitFor(() => inst.actualPort(), 3000, '历史服务监听');
  } catch (error) {
    await close();
    throw error;
  }

  /**
   * 164（H10 偶发 `fetch failed` 稳定化）：原 `fetch` 走全局 undici 连接池并默认
   * keep-alive，同进程 14 个用例各起一套 server，`server.close()` 不等连接归还，
   * 下一次请求可能复用正在关闭的 socket → `TypeError: fetch failed`。
   * 这里改用 `node:http` + `agent: false`（短连接、无全局池、连接随响应结束），
   * 返回形状与断言不变。
   */
  const call = (body, tk = token) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(`http://127.0.0.1:${at}/v1/history`, {
      method: 'POST',
      agent: false,
      headers: {
        authorization: `Bearer ${tk}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(data),
      },
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let parsed = {};
        try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = {}; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(data);
  });

  return { dir, call, at, close };
}

/** 每个用例自己起一套，跑完关掉（端口与临时目录都不共享） */
async function withHost(opts, fn) {
  const h = await boot(opts);
  if (!h) return; // 老 Node 没有 node:sqlite，跳过
  try {
    return await fn(h);
  } finally {
    await h.close();
  }
}

// ================================================================ /v1 分页

test('H1 recent 分页：三页拼起来等于全量，无重叠（300 条）', async () => {
  await withHost({}, async ({ call }) => {
    const seen = [];
    let cursor = '';
    for (let i = 0; i < 4; i += 1) {
      const r = await call({ op: 'recent', limit: 120, cursor });
      assert.equal(r.status, 200, `第 ${i + 1} 页失败：${JSON.stringify(r.body)}`);
      assert.equal(r.body.ok, true);
      assert.equal(r.body.op, 'recent');
      /** 每页内部按时间正序：翻记录最怕顺序反了，模型会以为先说的在后 */
      const at = r.body.rows.map((x) => x.at);
      assert.deepEqual(at, [...at].sort((a, b) => a - b), '每页必须是时间正序');
      seen.push(...r.body.rows.map((x) => x.id));
      cursor = r.body.next;
      if (!cursor) break;
    }
    assert.equal(seen.length, 300, `三页应拼出 300 条，实际 ${seen.length}`);
    assert.equal(new Set(seen).size, 300, '分页之间不许重叠');
    assert.equal(cursor, '', '最后一页的 next 必须是空串（到底了）');
  });
});

test('H2 chats：按最近活跃排序、带最后一条时间；私聊不出现在清单里', async () => {
  await withHost({ history: { crossChat: true } }, async ({ call }) => {
    const r = await call({ op: 'chats' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const ids = r.body.rows.map((x) => x.chatId);
    assert.deepEqual(ids, ['g2', 'g1'], `应按 lastAt 倒序且不含私聊，实际 ${ids.join(',')}`);
    for (const row of r.body.rows) {
      assert.ok(row.lastAt > 0, '每个会话都要带最后一条时间');
      assert.ok(row.lastAtText, '面板/脚本要能直接显示，别只给毫秒');
    }
    assert.ok(!ids.includes('p1'), '私聊永不出现在会话清单里');
  });
});

test('H3 search：默认只搜正文，不搜附件描述（可配）', async () => {
  await withHost({}, async ({ call }) => {
    const hit = await call({ op: 'search', q: '关键词' });
    assert.equal(hit.status, 200, JSON.stringify(hit.body));
    assert.equal(hit.body.rows.length, 1, '正文命中应只有一条');
    assert.equal(hit.body.rows[0].id, 'e150');

    /** 那个词只在 `payload.note`（附件描述）里 —— 默认不该命中 */
    const miss = await call({ op: 'search', q: '隐藏词' });
    assert.equal(miss.status, 200);
    assert.equal(miss.body.rows.length, 0, '默认不搜附件描述');
  });

  await withHost({ history: { searchAttachments: true } }, async ({ call }) => {
    const hit = await call({ op: 'search', q: '隐藏词' });
    assert.equal(hit.status, 200, JSON.stringify(hit.body));
    assert.equal(hit.body.rows.length, 1, '开了 searchAttachments 才命中附件描述');
    assert.equal(hit.body.rows[0].id, 'e151');
  });
});

test('H4 around：中心 + 前后各 N 条、时间正序；找不到明确 not_found', async () => {
  await withHost({}, async ({ call }) => {
    const r = await call({ op: 'around', messageId: 'm150', before: 3, after: 3 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.rows.length, 7, `中心 + 前 3 + 后 3，实际 ${r.body.rows.length}`);
    const ids = r.body.rows.map((x) => x.id);
    assert.ok(ids.includes('e150'), '中心那条必须在结果里');
    assert.deepEqual(ids, ['e147', 'e148', 'e149', 'e150', 'e151', 'e152', 'e153']);
    const at = r.body.rows.map((x) => x.at);
    assert.deepEqual(at, [...at].sort((a, b) => a - b), '必须是时间正序');

    const miss = await call({ op: 'around', messageId: 'no-such-message' });
    assert.equal(miss.status, 404, '找不到就是 404，不许拿空数组冒充');
    assert.equal(miss.body.reason, 'not_found');
  });
});

test('H5 跨会话：默认拒；打开后可查群；私聊永远拒', async () => {
  /** ① 默认关：查别的会话 → cross_chat_denied */
  await withHost({}, async ({ call }) => {
    const r = await call({ op: 'recent', chatId: 'g2' });
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.equal(r.body.reason, 'cross_chat_denied');

    /** 当前会话（lastChat）不受影响 */
    const own = await call({ op: 'recent', chatId: 'g1', limit: 5 });
    assert.equal(own.status, 200, JSON.stringify(own.body));

    /** 会话清单本身属跨会话能力，关着就拒 */
    const list = await call({ op: 'chats' });
    assert.equal(list.status, 403);
    assert.equal(list.body.reason, 'cross_chat_denied');
  });

  /** ② 打开：群可以，私聊仍拒 */
  await withHost({ history: { crossChat: true } }, async ({ call }) => {
    const ok = await call({ op: 'recent', chatId: 'g2', limit: 3 });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.rows.length, 3);

    const priv = await call({ op: 'recent', chatId: 'p1' });
    assert.equal(priv.status, 403, '打开跨会话也不许查别人的私聊');
    assert.equal(priv.body.reason, 'cross_chat_denied');
    assert.match(priv.body.message, /私聊/);
  });
});

test('H6 scope：只给 memory:read 时按 scopeRequired 决定放不放', async () => {
  await withHost({ scopes: ['memory:read', 'state:read'] }, async ({ call }) => {
    const r = await call({ op: 'recent', limit: 1 });
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.equal(r.body.reason, 'scope_denied');
  });

  await withHost({ history: { scopeRequired: false }, scopes: ['memory:read', 'state:read'] }, async ({ call }) => {
    const r = await call({ op: 'recent', limit: 1 });
    assert.equal(r.status, 200, 'scopeRequired=false 时 memory:read 也放行');
    assert.equal(r.body.ok, true);
  });

  /** 连 memory:read 都没有：怎么配都拒 */
  await withHost({ history: { scopeRequired: false }, scopes: ['state:read'] }, async ({ call }) => {
    const r = await call({ op: 'recent', limit: 1 });
    assert.equal(r.status, 403);
    assert.equal(r.body.reason, 'scope_denied');
  });
});

test('H7 maxLimit：要 1000 只给上限，并在返回里标 clampedTo', async () => {
  await withHost({ history: { maxLimit: 50 } }, async ({ call }) => {
    const r = await call({ op: 'recent', limit: 1000 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.rows.length, 50, `应被夹到 50，实际 ${r.body.rows.length}`);
    assert.equal(r.body.clampedTo, 50, '夹了就要说清楚，别让调用方以为拿全了');

    /** 没超上限时不带这个字段（省得调用方每次都判） */
    const small = await call({ op: 'recent', limit: 10 });
    assert.equal(small.body.rows.length, 10);
    assert.equal(small.body.clampedTo, undefined);
  });
});

test('H8 retentionDays：from 早于保留期 → retention_expired', async () => {
  await withHost({ history: { retentionDays: 7 } }, async ({ call }) => {
    const old = await call({ op: 'recent', from: Date.now() - 10 * DAY });
    assert.equal(old.status, 400, JSON.stringify(old.body));
    assert.equal(old.body.reason, 'retention_expired');

    /** 保留期内的 from 照常 */
    const ok = await call({ op: 'recent', from: Date.now() - 1 * DAY });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });
});

test('H9 附件只给类型与描述：无 base64、无盘符路径', async () => {
  await withHost({}, async ({ call }) => {
    const r = await call({
      op: 'recent', limit: 1, cursor: '', include: ['text', 'sender', 'time', 'attachments'],
    });
    /** 最近一条是 e300（无附件），先翻到 e151 那一页拿附件行 */
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const around = await call({
      op: 'around', messageId: 'm151', before: 0, after: 0, include: ['text', 'sender', 'time', 'attachments'],
    });
    assert.equal(around.status, 200, JSON.stringify(around.body));
    const row = around.body.rows[0];
    assert.equal(row.id, 'e151');
    const atts = row.attachments;
    assert.ok(Array.isArray(atts) && atts.length >= 3, `附件应至少 3 条，实际 ${JSON.stringify(atts)}`);

    /**
     * **先验泄漏**（这是本项的红线）：原始载荷里的 `base64` 与盘符路径
     * 一个都不许出现在返回体里。放在形状断言之前，是为了让「改坏实证」
     * 能精确命中这一条，而不是被前面某个字段形状的差异挡住。
     */
    const text = JSON.stringify(around.body);
    assert.ok(!/base64/i.test(text), `返回体里出现了 base64：${text.slice(0, 400)}`);
    assert.ok(!text.includes('C:\\\\') && !text.includes('C:\\'), `返回体里出现了盘符路径：${text.slice(0, 400)}`);
    assert.ok(!text.includes('secret.jpg'), '本地文件名也不该漏出来');
    assert.ok(!text.includes('Users'), '本地用户目录不该漏出来');

    assert.equal(atts[0].kind, 'image');
    assert.equal(atts[0].url, 'https://example.com/a.jpg', '远端地址可以给（它是 QQ 的下载地址）');
    assert.match(atts[1].desc, /报告\.pdf/, '文件要给文件名与大小');
    assert.equal(atts[1].url, undefined, '没有 http 地址时不许带 url 字段');
  });
});

test('H10 失败一律非 200 + reason：不许空数组冒充「没有消息」', async () => {
  await withHost({ history: { enabled: false } }, async ({ call }) => {
    const r = await call({ op: 'recent' });
    assert.equal(r.status, 403);
    assert.equal(r.body.reason, 'history_disabled');
  });

  await withHost({}, async ({ call }) => {
    /** 不认识的 op 是明确的 400，不是「没有消息」 */
    const bad = await call({ op: 'nope' });
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
  });

  /** 账本没开（找不到 events.db）：503 + history_disabled，不是空数组 */
  await withHost({ seed: false }, async ({ call }) => {
    const r = await call({ op: 'recent' });
    assert.equal(r.status, 503, JSON.stringify(r.body));
    assert.equal(r.body.reason, 'history_disabled');
    assert.match(r.body.message, /账本/);
  });
});

test('H11 没有当前会话且不传 chatId → no_chat（不去猜）', async () => {
  await withHost({ lastChat: '' }, async ({ call }) => {
    const r = await call({ op: 'recent' });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.reason, 'no_chat');
  });
});

// ================================================================ 脚本侧

let seq = 0;

function installScript({ id = `s${++seq}`, source, permissions = [], dataDir }) {
  const root = join(dataDir, 'scripts', id);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(join(root, 'index.mjs'), source, 'utf8');
  fs.writeFileSync(join(root, '.source.json'), `${JSON.stringify({
    id, version: '1.0.0', sha256: 'a'.repeat(64), size: 1, permissions, url: 'https://example.com/x.mjs', installedAt: 1,
  }, null, 2)}\n`, 'utf8');
  return { id, root, entry: 'index.mjs', dataDir, permissions };
}

/** 起一个真宿主（面板 `/roost/api/quick` 那条路），脚本动作走 `extensions.ui.action` */
async function bootHost({ dataDir, scripts = { enabled: true }, extraConfig = null }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const prev = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dataDir;
  fs.writeFileSync(join(dataDir, 'config.json'), `${JSON.stringify({
    server: { port: 0 },
    scripts,
    ...(extraConfig || {}),
  }, null, 2)}\n`, 'utf8');

  const routes = new Map();
  const cleanups = [];
  const ctx = {
    agents: { get: () => null, list: () => [], create: async () => ({ id: 'a', ctx: {} }) },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: () => () => {} },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return () => {}; } },
    config: {},
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    effect: (cb) => {
      const off = typeof cb === 'function' ? cb() : null;
      if (typeof off === 'function') cleanups.push(off);
      return () => {};
    },
    on: () => () => {},
    dataDir,
    dir: dataDir,
    get: () => undefined,
  };
  const host = await import(`../src/host.js?hist=${Date.now()}-${Math.random()}`);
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

  return {
    quick: (op, arg) => call('/roost/api/quick', { viaExt: '@panel', op, arg }),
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

const SCRIPT_PROBE = `
export function createActions({ api }) {
  return {
    async probe() {
      const has = Boolean(api.history);
      if (!has) return { ok: true, data: { has: false, chats: false } };
      const other = await api.history.recent({ chatId: 'g2' });
      const none = await api.history.recent({});
      return {
        ok: true,
        data: {
          has,
          ops: Object.keys(api.history).sort(),
          other,
          none,
        },
      };
    },
  };
}
`;

test('H12 脚本：没声明 history:read → api.history 是 undefined', async () => {
  const dataDir = tmpDir('roost-hist-script-');
  const s = installScript({ source: SCRIPT_PROBE, permissions: ['panel:action'], dataDir });
  const h = await bootHost({ dataDir });
  try {
    const r = await runAction(h, s.id, 'probe');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.has, false, '没声明就不许有 api.history（与 032 同一口径）');
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('H13 脚本：声明 history:read → 可用、只有三个 op、chatId 不能外跳', async () => {
  const dataDir = tmpDir('roost-hist-script-');
  const s = installScript({
    source: SCRIPT_PROBE, permissions: ['panel:action', 'history:read'], dataDir,
  });
  const h = await bootHost({ dataDir });
  try {
    const r = await runAction(h, s.id, 'probe');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const d = r.body.data;
    assert.equal(d.has, true, '声明了 history:read 就该拿到 api.history');
    assert.deepEqual(d.ops, ['around', 'recent', 'search'], 'chats 属跨会话能力，脚本侧不给');
    /** 面板按钮触发时没有会话：任何 chatId 都算外跳 */
    assert.equal(d.other.ok, false);
    assert.equal(d.other.reason, 'cross_chat_denied', `实际 ${JSON.stringify(d.other)}`);
    assert.equal(d.none.reason, 'no_chat', '没有会话上下文就明说，不去猜「最近那个」');
    assert.deepEqual(d.none.rows, []);
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});

test('H14 脚本：allowScript=false → 沙箱里不挂 api.history', async () => {
  const dataDir = tmpDir('roost-hist-script-');
  const s = installScript({
    source: SCRIPT_PROBE, permissions: ['panel:action', 'history:read'], dataDir,
  });
  /**
   * 配置必须在**预热之前**就位：`api` 是建动作表那一刻按权限与配置拼的，
   * 等宿主起来再写 config.json，测到的还是旧的那份。
   */
  const h = await bootHost({ dataDir, extraConfig: { extensions: { history: { allowScript: false } } } });
  try {
    const r = await runAction(h, s.id, 'probe');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.has, false, 'allowScript=false 时脚本拿不到 api.history');
  } finally {
    h.done();
    clearInProcessCache(s.id);
  }
});
