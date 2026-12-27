// 宿主路由级测试：真的把 apply() 跑起来、真的打 /roost/api/*。
//
// 为什么需要这一层：前面那些测试都是纯函数，测不到"接没接上"。
// 上一轮 `journal.clearChat` 就是功能写好了、没人调——纯函数测试全绿，
// 但那条路根本没通。这里专治这一类。
//
// 关键技巧：`ctx.effect` 有 label，第一条是"收消息服务"（会真 bind 端口）。
// 假 ctx 跳过它、只跑第二条（面板接口），于是路由注册了、端口没起。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

const sqlite = process.getBuiltinModule?.('node:sqlite');

/**
 * 不让测试真的弹文件管理器。
 *
 * `/support/open` 认这个变量：命中就只回 200、不 spawn。否则每跑一次测试
 * 就在桌面上弹一个资源管理器窗口（CI 上则是一个空的失败进程）。
 */
process.env.ROOST_NO_OPEN = '1';

/**
 * 在临时 roost 目录里造一份账本。
 *
 * 路径必须是 `<dir>/roost/data/bots/main/events.db`：`cfg.setup.roostDir`
 * 没配时 `resolveLedger` 走的就是 `dataDir()/roost`，而 `dataDir()` 读
 * `DSH_ROOST_DATA`（`bootHost` 已设成临时目录）。
 *
 * 只建 `gap()` 会读的列，列的取舍和 `test/ledger-gap.test.js` 保持一致。
 *
 * @param {string} dir 临时 roost 目录
 * @param {Array} rows 事件行；`self: true` 表示机器人自己发的（出站没有 user_name）
 */
function seedLedger(dir, rows) {
  if (!sqlite) return ''; // 老 Node 没 sqlite：调用方自己 skip
  const botsDir = join(dir, 'roost', 'data', 'bots', 'main');
  mkdirSync(botsDir, { recursive: true });
  const file = join(botsDir, 'events.db');
  const db = new sqlite.DatabaseSync(file);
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
      source TEXT NOT NULL DEFAULT ''
    );
  `);
  const ins = db.prepare(
    'INSERT INTO events (id,bot_id,kind,chat_id,msg_id,user_id,user_name,content,at,observed_at,time_basis,dedupe,payload,plugin,source)'
    + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  for (const r of rows) {
    const at = r.at ?? Date.now();
    /**
     * 自己发的行要和框架真账本一致：`plugin='host'` + `source='host'`
     * （`host/dispatch.js` 的 `HOST_PLUGIN`）。`gap()` 只放行这一种出站，
     * 随手编个 `'outbound'` 会被当成「别的插件说的」剔掉。
     */
    ins.run(
      r.id, r.botId ?? 'main', r.kind ?? 'group_message', r.chatId ?? 'g1', r.msgId ?? r.id,
      r.self ? '' : (r.userId ?? 'u1'), r.self ? '' : (r.userName ?? '群友'),
      r.content ?? '', at, at, 'server', r.id, '{}',
      r.self ? 'host' : (r.plugin ?? ''), r.self ? 'host' : (r.source ?? 'gateway'),
    );
  }
  db.close();
  return file;
}
import { Writable } from 'node:stream';

const noop = () => () => {};

/**
 * 路由层测试不该依赖真实网络。
 *
 * 本机若真跑着 Roost（默认 15207），`setup.api()` 会打到它，于是
 * 「连不上 roost」那几条断言会假红（2026-11-08 实测：本机 15207 在线，
 * `/account/scan` 的 `roost.ok` 变成 true，5 条测试挂掉）。
 * 整文件把 fetch 打死，测试可重复、也不受用户开着面板影响。
 */
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

/**
 * 造一个假 ctx 并把 host 跑起来。
 * @param {object} cfgPatch 写进 config.json 的覆盖项
 */
async function bootHost(cfgPatch = {}, seed = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-routes-'));
  mkdirSync(dir, { recursive: true });
  /**
   * `cfgPatch` 也接受函数：有些配置项要写**绝对路径**（表情库目录），
   * 而临时目录是这里才建出来的，调用方事先不知道。
   */
  const patch = typeof cfgPatch === 'function' ? cfgPatch(dir) : cfgPatch;
  writeFileSync(join(dir, 'config.json'), JSON.stringify(patch), 'utf8');
  // 塞几条真实事实，才能区分"关掉了"和"本来就是空的"
  if (seed.memory) {
    writeFileSync(join(dir, 'memory.json'), JSON.stringify(seed.memory), 'utf8');
  }
  // 种子会话映射：面板的会话下拉读它
  if (seed.sessions) {
    writeFileSync(join(dir, 'sessions.json'), JSON.stringify({ chats: seed.sessions }), 'utf8');
  }
  /**
   * 种子人格归属账本。
   *
   * 人格隔离的「开着」是**两个条件同时成立**：`config.persona.scope.enabled`
   * 和账本里有一个合法策略（`persona-scope.js` 的 `state()`）。只改配置
   * 不算开——那是「想开但没选归属方式」的中间态，代码故意不生效。
   * 所以测继承这类「必须隔离开着」的功能，两个都得给。
   */
  if (seed.ownership) {
    writeFileSync(join(dir, 'persona-ownership.json'), JSON.stringify(seed.ownership), 'utf8');
  }
  // 种子日记：用同一个模块写库，路径和 host 里的一致
  if (seed.journal?.length) {
    const { createJournal } = await import('../src/journal.js');
    const j = createJournal({ file: join(dir, 'journal.sqlite') });
    const stale = [];
    for (const row of seed.journal) {
      const { invalid, ...rest } = row;
      j.add(rest);
      /** 种子里要「已作废」的行走真 invalidate，不手改库 */
      if (invalid) stale.push(rest.id);
    }
      if (stale.length) j.invalidate(stale, { supersededBy: 'seed' });
    j.close();
  }
  // 种子账本：测「缺口补齐」时当数据源
  if (seed.ledger?.length) seedLedger(dir, seed.ledger);
  /**
   * 种子「刚才说到」的水位线（`gap-mark.json`）。
   *
   * 传 `{ g1: 2 }` = 「这个会话已经露到账本 seq 2」。账本 seq 是 AUTOINCREMENT，
   * 按 `seed.ledger` 的**数组顺序**从 1 开始，所以第 N 条就是 seq N。
   */
  if (seed.gapMark) {
    const chats = {};
    for (const [chatId, seq] of Object.entries(seed.gapMark)) {
      chats[chatId] = { seq: Number(seq) || 0, at: Date.now() };
    }
    writeFileSync(join(dir, 'gap-mark.json'), JSON.stringify({ v: 1, chats }), 'utf8');
  }
  // host 里的 dataDir() 读这个环境变量，必须在 import 之前设
  process.env.DSH_ROOST_DATA = dir;

  const routes = new Map();
  const logs = [];
  const fakeCtx = {
    agents: {
      get: () => null,
      create: async () => ({ id: 'a1', ctx: { systemPrompt: { context: noop }, tools: {} } }),
      list: () => [],
    },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's1' }) },
    systemPrompt: { context: () => noop },
    webServer: {
      register: (r) => {
        routes.set(r.path, r.handler);
        return noop;
      },
    },
    config: {},
    logger: { info: () => {}, warn: (m) => logs.push(m), error: (m) => logs.push(m), debug: () => {} },
    effect: (cb, label) => {
      // 跳过会 bind 端口的那条，否则测试进程吊着不放
      if (String(label).includes('收消息服务')) return noop;
      const off = cb();
      return typeof off === 'function' ? off : noop;
    },
    on: () => noop,
  };
  /**
   * 想测「宿主给了 llm / 附件服务」这类分支时，从外面补进假 ctx。
   * 覆盖而不是先建后改：`get` 这类方法在 host 里到处用，只有测试知道要不要给。
   */
  Object.assign(fakeCtx, seed.ctx || {});

  // 每次 boot 都重新 import，让 config 缓存跟着新的 DSH_ROOST_DATA 走
  const url = new URL('../src/host.js', import.meta.url);
  url.searchParams.set('t', String(Date.now()) + Math.random());
  const host = await import(url.href);
  const off = host.apply(fakeCtx);

  /**
   * `preBody` 模拟「宿主自己的 webServer 已经把请求体读完并挂到 req.body 上」。
   * 我们不知道 DSH 到底预不预读，所以两种形态都要测（见文件末尾 /autotelic/* 那组）。
   */
  const call = async (path, { method = 'GET', body = null, headers = {}, preBody = undefined } = {}) => {
    const handler = routes.get('/roost/api' + path.split('?')[0]);
    if (!handler) throw new Error(`路由没注册：${path}`);
    /**
     * 假响应要能装**二进制**：缩略图、表情图那几条路由走的是
     * `createReadStream(file).pipe(res)`，`pipe` 要的是真正的 Writable
     * （`on` / `once` / `emit` 都得有）。原来只有一个 `end(s)` 的对象，
     * 测这些路由会得到 `res.writeHead is not a function` 或 `dest.on is not a function`。
     *
     * 用 `Writable` 而不是手搓：管道会把流接在上面，手搓的壳子迟早少一个方法。
     */
    const chunks = [];
    const resHeaders = {};
    const res = new Writable({
      write(chunk, enc, cb) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc));
        cb();
      },
    });
    /** `pipe` 是异步的：handler 返回时文件可能还没读完，等 finish 再取值 */
    const finished = new Promise((resolve) => {
      res.once('finish', resolve);
      res.once('close', resolve);
    });
    res.statusCode = 0;
    res.headers = resHeaders;
    res.setHeader = (k, v) => { resHeaders[String(k).toLowerCase()] = v; };
    res.writeHead = (code, headers) => {
      res.statusCode = Number(code) || res.statusCode;
      for (const [k, v] of Object.entries(headers || {})) {
        resHeaders[String(k).toLowerCase()] = v;
      }
      return res;
    };
    const req = {
      url: path,
      method,
      ...(preBody !== undefined ? { body: preBody } : {}),
      /**
       * 真实面板请求就是这样：回环 Host + 同源标记。
       * 路由层现在统一过栅栏（`fence.js`），少了这两个头会被 403——
       * 那不是测试噪音，正是要断言的行为（见文件末尾那两条）。
       */
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin', ...headers },
      [Symbol.asyncIterator]: async function* () {
        if (body) yield Buffer.from(JSON.stringify(body));
      },
    };
    await handler(req, res);
    /**
     * 等响应真的写完。
     *
     * `send()` 是同步 `end()`，管道那条是异步读文件——不 wait 的话 `/gallery/thumb`
     * 拿到的永远是空 body。给个上限：真有路由忘了 end，测试失败而不是永久挂住。
     */
    let fallback = null;
    await Promise.race([
      finished,
      new Promise((r) => { fallback = setTimeout(r, 2000); }),
    ]);
    if (fallback) clearTimeout(fallback);
    const raw = Buffer.concat(chunks);
    /**
     * JSON 与二进制的分岔：`send()` 走 `end(JSON 字符串)`，图片路由走
     * `writeHead(200, {'Content-Type': 'image/*'}) + 管道`。老测试只看 `json`，
     * 图片路由再给一份 `body`（Buffer）和 `headers`。
     */
    const isJson = String(resHeaders['content-type'] || '').includes('json')
      || (!resHeaders['content-type'] && raw.length > 0);
    return {
      status: res.statusCode,
      json: isJson && raw.length ? JSON.parse(raw.toString('utf8')) : null,
      body: raw,
      headers: resHeaders,
    };
  };

  return { dir, routes, call, off, logs };
}

test('路由：apply 之后面板接口都在', async () => {
  const { routes, off } = await bootHost();
  for (const p of ['/roost/api/memory', '/roost/api/mind', '/roost/api/journal', '/roost/api/graph',
    '/roost/api/awake', '/roost/api/compact', '/roost/api/channels', '/roost/api/registrations']) {
    assert.ok(routes.has(p), `缺路由 ${p}`);
  }
  off?.();
});

const SEED = { memory: { global: ['主人住在杭州'], chats: { g1: ['这群管张三叫鱼头'] }, personas: {} } };

/**
 * 聊天图片（`/chat-media`）：报两处目录 + 状态。
 *
 * 测试环境没有真框架，`ledger.mediaPaths` 一定失败——这正是要覆盖的分支：
 * **连不上框架时必须明说**，不能回一个空路径让面板显示成「（还没读到）」
 * 却不知道为什么。DSH 自己的目录（`dshDir`）不依赖框架，必须照样给。
 */
test('聊天图片：框架连不上也有说明，本插件目录照样给', async () => {
  const { call, off } = await bootHost();
  const r = await call('/chat-media');
  assert.equal(r.status, 200);
  assert.equal(typeof r.json.dshDir, 'string');
  assert.ok(r.json.dshDir.endsWith('images') || r.json.dshDir.includes('images'), '要给本插件的看图缓存目录');
  assert.equal(typeof r.json.saveImages, 'boolean');
  assert.ok(r.json.note, '框架没接上要说清楚原因，不能静默空字符串');
  off?.();
});

/**
 * U67a：图片引用索引只以计数形式出现在 /status 与 /chat-media，绝不下发 fileid/路径。
 */
test('图片引用索引：/status 与 /chat-media 追加 imageRefs 计数（仅 enabled/entries/canRebuild）', async () => {
  const { call, off } = await bootHost();
  try {
    const s = await call('/status');
    assert.equal(s.status, 200);
    assert.deepEqual(s.json.imageRefs, { enabled: true, entries: 0, canRebuild: 0 });
    const m = await call('/chat-media');
    assert.equal(m.status, 200);
    assert.deepEqual(m.json.imageRefs, { enabled: true, entries: 0, canRebuild: 0 });
    assert.deepEqual(Object.keys(m.json.imageRefs).sort(), ['canRebuild', 'enabled', 'entries']);
    assert.equal(JSON.stringify(s.json.imageRefs).includes('fileid'), false);
    assert.equal(JSON.stringify(m.json.imageRefs).includes('images/'), false);
  } finally {
    off?.();
  }
});

/**
 * 老框架（1.2.5）：`ledger.mediaPaths` 还不存在，`config.set` 也不放行 `ledger`。
 *
 * 这一条盯的是**归因**：接口不存在时如果回「框架没在运行？」，用户会去翻端口和
 * 进程；实际该做的是升级框架。两种失败（GET 的 NOT_FOUND、POST 的白名单拒绝）
 * 都要落到「升级框架」这句上，而且 GET 仍要给出本插件目录（那部分不依赖框架）。
 *
 * 为什么不用真起一个 HTTP 桩：本机 `node --test` 下 undici 的全局 `fetch` 连
 * `127.0.0.1` 会拿到 ECONNREFUSED（同一进程里 `node:http` 请求却是 200），
 * 这是运行环境的毛病、不是被测代码的。接住全局 `fetch` 更稳，也不占端口。
 */
test('聊天图片：老框架要说「版本旧」，别说成「没在运行」', async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.body ? JSON.parse(String(init.body))?.method : '';
    seen.push(method);
    if (url.endsWith('/rpc')) {
      const body = method === 'ledger.mediaPaths'
        ? { ok: false, error: { code: 'NOT_FOUND', message: '没有这个方法：ledger.mediaPaths' } }
        : method === 'config.set'
          ? { ok: false, error: { code: 'BAD_PARAM', message: '这些键不能通过协议改（请走面板）：ledger' } }
          : { ok: true, data: {} };
      return { ok: true, status: 200, json: async () => body };
    }
    /** 事件流：给一个空的可迭代 body，别让客户端挂住 */
    return {
      ok: true, status: 200,
      body: { [Symbol.asyncIterator]: async function* () {} },
      json: async () => ({}),
    };
  };

  const { call, off } = await bootHost({ roostHost: { url: 'http://127.0.0.1:6807', token: 'test-token' } });
  try {
    const g = await call('/chat-media');
    assert.equal(g.status, 200);
    assert.ok(seen.includes('ledger.mediaPaths'), '要真的去问框架要目录');
    assert.match(g.json.note, /版本较旧|1\.2\.6-beta\.2/);
    assert.doesNotMatch(g.json.note, /没在运行/, '接口不存在不等于框架没起来');
    assert.ok(g.json.dshDir, '本插件目录不依赖框架，照样要给');

    const p = await call('/chat-media', { method: 'POST', body: { saveImages: true } });
    assert.equal(p.status, 502);
    assert.match(p.json.message, /太老|更新框架|升级/, '被白名单拒绝时要指向升级框架');
    assert.doesNotMatch(p.json.message, /重新配对/, '这不是权限问题，别让人反复配对');
  } finally {
    off?.();
    globalThis.fetch = realFetch;
  }
});

test('聊天图片：上限越界直接拒，不去骚扰框架', async () => {
  const { call, off } = await bootHost();
  const r = await call('/chat-media', { method: 'POST', body: { saveImages: true, imageMaxKb: 1 } });
  assert.equal(r.status, 400);
  off?.();
});

/**
 * 梗库（`/memes`）：一条 GET + 一个 POST 的 action 分发。
 *
 * 盯的是「接没接上」：纯函数测试全绿但路由没注册，面板点了没反应，
 * 这类问题只有把 apply() 真跑起来才看得见。
 */
test('梗库：/memes 能增删，导入失败不留半份', async () => {
  const { call, off } = await bootHost();
  const before = await call('/memes');
  assert.equal(before.status, 200);
  assert.ok(Array.isArray(before.json.entries), 'GET 要回 entries 数组');

  const added = await call('/memes', { method: 'POST', body: { action: 'add', entry: { title: '破防', summary: '被戳到痛处' } } });
  assert.equal(added.status, 200);
  assert.equal(added.json.entries.some((x) => x.title === '破防'), true);

  const bad = await call('/memes', {
    method: 'POST',
    body: { action: 'import', entries: [{ title: '好的', summary: '可以' }, { title: '', summary: '没有标题' }] },
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.entries.some((x) => x.title === '好的'), false, '导入失败不能留下前几条');

  const gone = await call('/memes', { method: 'POST', body: { action: 'remove', title: '破防' } });
  assert.equal(gone.status, 200);
  assert.equal(gone.json.entries.some((x) => x.title === '破防'), false);

  const unknown = await call('/memes', { method: 'POST', body: { action: 'nope' } });
  assert.equal(unknown.status, 400);

  /**
   * 宿主预读形态：DSH 可能先把请求体读进 `req.body`，此时 `readBody(req)`
   * 拿到空串。这一条锁的是「两种形态都得工作」——不然线上表现就是
   * 「面板点了没反应」，而测试全绿。
   */
  const pre = await call('/memes', { method: 'POST', preBody: { action: 'add', entry: { title: '预读', summary: '宿主预读形态' } } });
  assert.equal(pre.status, 200, 'req.body 形态必须也能加');
  assert.equal(pre.json.entries.some((x) => x.title === '预读'), true);
  off?.();
});

/**
 * 204（G1-27 U47 B3）：梗库面板只读试查路由。
 * 只做接线/白名单/入参校验冒烟；完整矩阵在 test/panel-residuals-b16.test.js C1。
 */
test('梗库：POST /memes/lookup 只读试查已注册（GET 405、空 query 400、白名单字段）', async () => {
  const { call, off } = await bootHost();
  try {
    await call('/memes', { method: 'POST', body: { action: 'add', entry: { title: '破防', summary: '被戳到痛处' } } });
    const r = await call('/memes/lookup', { method: 'POST', body: { query: 'pf' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.rows[0].key, '破防');
    assert.equal(r.json.rows[0].via, 'initials');
    assert.ok(Object.keys(r.json.rows[0]).every((k) => ['key', 'text', 'score', 'via'].includes(k)), '行字段白名单');
    assert.equal('mode' in r.json, false, '不暴露 mode');

    const g = await call('/memes/lookup');
    assert.equal(g.status, 405);
    const empty = await call('/memes/lookup', { method: 'POST', body: { query: '   ' } });
    assert.equal(empty.status, 400);
  } finally { off?.(); }
});

/** 回复体检（AI 味）：只检测、不改写，所以路由只回位置与理由 */
test('回复体检：/ai-flavor/check 回位置与结论，空文本 400', async () => {
  const { call, off } = await bootHost();
  const r = await call('/ai-flavor/check', { method: 'POST', body: { text: '作为AI，希望对你有帮助' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.verdict, 'strong');
  assert.ok(r.json.hits.length >= 1);
  assert.match(r.json.summary, /像模型写的/);
  assert.equal('rewrite' in r.json, false, '只检测，不许回一份改写稿');

  const empty = await call('/ai-flavor/check', { method: 'POST', body: { text: '   ' } });
  assert.equal(empty.status, 400);

  /** 同上：宿主预读 `req.body` 的形态也要能读到 text */
  const pre = await call('/ai-flavor/check', { method: 'POST', preBody: { text: '希望对你有帮助' } });
  assert.equal(pre.status, 200);
  assert.equal(pre.json.verdict, 'strong');
  off?.();
});


test('路由：memory.enabled=false 时 /mind 的记忆块是空的', async () => {
  const { call, off } = await bootHost({ memory: { enabled: false } }, SEED);
  const r = await call('/mind');
  assert.equal(r.status, 200);
  assert.equal(r.json.memoryText, '', '关掉记忆就必须一个字都不注入');
  off?.();
});

test('路由：memory.enabled 开着时同一份数据会注入（对照组）', async () => {
  const { call, off } = await bootHost({}, SEED);
  const r = await call('/mind');
  assert.equal(r.status, 200);
  assert.ok(r.json.memoryText.length > 0, '开着就必须注入，否则这个开关测不出东西');
  assert.match(r.json.memoryText, /主人住在杭州/);
  off?.();
});

/* ---------------- 人格记忆继承 ---------------- */

/**
 * 这套的落点是**键到底写对没有**。
 *
 * 单元测试（`memory-inherit.test.js`）已经证明了 `inheritInto` 的语义，
 * 这里要证明的是路由那一层：目标人格的物理键算对了、旧共享键也被算成候选、
 * 逻辑键一个字节不动。这三件任一错掉，界面都会显示「继承成功」而实际丢数据。
 */
const INHERIT_CFG = { server: { token: 'REAL_TOKEN', port: 17321 }, persona: { scope: { enabled: true } } };
const INHERIT_SEED = {
  memory: {
    global: [],
    chats: {
      'g1::p:default': ['主人喜欢喝冰美式', '主人怕打雷'],
      g1: ['这群管张三叫鱼头'],
    },
    personas: {},
  },
  /** `shared` = 旧共享键所有人格都能读，所以它也该出现在候选里 */
  ownership: { policy: 'shared', owner: '', byChat: {}, marks: {} },
  /** 会话表格式是 `{ [chatId]: {sessionId,title,kind} }`，`list()` 直接展开它 */
  sessions: { g1: { sessionId: 's1', title: '测试群', kind: 'group' } },
};

test('人格继承：plan 列出目标人格专属键 + 旧共享键', async () => {
  const { call, off } = await bootHost(INHERIT_CFG, INHERIT_SEED);
  try {
    const r = await call('/memory/inherit/plan?from=default&to=teacher');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    const texts = r.json.groups.flatMap((g) => g.facts.map((f) => f.text));
    assert.ok(texts.includes('主人喜欢喝冰美式'), '来源人格自己的键要列出来');
    assert.ok(texts.includes('这群管张三叫鱼头'), 'shared 策略下旧共享键也是候选');
    assert.equal(r.json.groups[0].title, '测试群', '面板要能显示群名，不是一串短码');
    const own = r.json.groups[0].facts.find((f) => f.text === '主人喜欢喝冰美式');
    assert.equal(own.fromLegacy, false);
    const legacy = r.json.groups[0].facts.find((f) => f.text === '这群管张三叫鱼头');
    assert.equal(legacy.fromLegacy, true);
  } finally {
    off?.();
  }
});

test('人格继承：commit 写目标物理键，来源与逻辑键都不动，重复提交幂等', async () => {
  const { call, off } = await bootHost(INHERIT_CFG, INHERIT_SEED);
  try {
    const plan = await call('/memory/inherit/plan?from=default&to=teacher');
    const items = plan.json.groups.flatMap(
      (g) => g.facts.filter((f) => !f.inTarget).map((f) => ({ ...f, chatId: g.chatId })),
    );
    assert.equal(items.length, 3);

    const r1 = await call('/memory/inherit/commit', { method: 'POST', body: { from: 'default', to: 'teacher', items } });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.added, 3);

    const raw = JSON.parse(readFileSync(join(process.env.DSH_ROOST_DATA, 'memory.json'), 'utf8'));
    assert.deepEqual(raw.chats['g1::p:default'], ['主人喜欢喝冰美式', '主人怕打雷'], '来源一条都不能少');
    assert.deepEqual(raw.chats.g1, ['这群管张三叫鱼头'], '逻辑键不能被写（隔离开着时它读不到）');
    assert.equal(raw.chats['g1::p:teacher'].length, 3, '目标人格的物理键要拿到三条');

    /** 再点一次「写入」：不该加条目、也不该把权重刷高 */
    const before = JSON.parse(readFileSync(join(process.env.DSH_ROOST_DATA, 'memory.json'), 'utf8'));
    const r2 = await call('/memory/inherit/commit', { method: 'POST', body: { from: 'default', to: 'teacher', items } });
    assert.equal(r2.json.added, 0, '重复提交不该再加');
    const after = JSON.parse(readFileSync(join(process.env.DSH_ROOST_DATA, 'memory.json'), 'utf8'));
    assert.deepEqual(after.meta.chats['g1::p:teacher'], before.meta.chats['g1::p:teacher'], '权重和时间都不能变');
  } finally {
    off?.();
  }
});

test('人格继承：隔离没开时两条路由都 400，不做半截事', async () => {
  /** 只改配置、不写归属账本 = 「想开但没选归属方式」，`state()` 判为未开 */
  const { call, off } = await bootHost({ persona: { scope: { enabled: true } } }, { ...INHERIT_SEED, ownership: undefined });
  try {
    const p = await call('/memory/inherit/plan?from=default&to=teacher');
    assert.equal(p.status, 400);
    assert.match(p.json.message, /人格隔离/);

    const c = await call('/memory/inherit/commit', {
      method: 'POST', body: { from: 'default', to: 'teacher', items: [{ chatId: 'g1', text: 'x' }] },
    });
    assert.equal(c.status, 400);
  } finally {
    off?.();
  }
});

test('人格继承：来源与目标相同 / 人格不存在都拒绝', async () => {
  const { call, off } = await bootHost(INHERIT_CFG, INHERIT_SEED);
  try {
    const same = await call('/memory/inherit/plan?from=default&to=default');
    assert.equal(same.status, 400);
    const ghost = await call('/memory/inherit/plan?from=default&to=nobody');
    assert.equal(ghost.status, 404);
  } finally {
    off?.();
  }
});

/* ---------------- 复习信号（4a） ---------------- */

/**
 * 路由这一层要证明两件事：
 *   1. `/memory/fact` 的 `review` 回报的是**实际变化**，不是一句「已更新」
 *   2. `memory.reviewMany` 一次处理多条，且不会顺手改热度（G8 的专属字段）
 */
const REVIEW_SEED = {
  memory: {
    global: [],
    chats: { g1: ['主人每天六点起床', '主人不吃香菜'] },
    /**
     * 必须连 meta 桶一起给。`add()` 每次都会建 `meta.chats[chatId]`，
     * 手写种子不建的话 `findFact` 定位不到（它要求 `mm` 存在），
     * 表现是「事实在库里，但复习说找不到」。
     */
    meta: { global: {}, chats: { g1: {} } },
    personas: {},
  },
};

test('复习：/memory/fact review 回报亮度与 τ 的实际变化', async () => {
  const { call, off } = await bootHost({}, REVIEW_SEED);
  try {
    const r = await call('/memory/fact', {
      method: 'POST',
      body: { action: 'review', id: '主人每天六点起床', scope: 'chat', chatId: 'g1' },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.ok, true);
    assert.equal(r.json.after.reviewCount, 1);
    assert.ok(r.json.after.importance > r.json.before.importance, 'importance 要上抬');
    assert.ok(r.json.after.brightness > r.json.before.brightness, '亮度要变');
    /** 文案里必须有数字：只说「已更新」等于没说 */
    assert.match(r.json.message, /复习过/);
    assert.match(r.json.message, /亮度 \d+% → \d+%/);
    assert.match(r.json.message, /第 1 次复习/);

    const raw = JSON.parse(readFileSync(join(process.env.DSH_ROOST_DATA, 'memory.json'), 'utf8'));
    const meta = raw.meta.chats.g1['主人每天六点起床'];
    assert.equal(meta.reviewCount, 1);
    assert.equal(meta.hitDays, undefined, '复习不得写热度');
  } finally { off?.(); }
});

test('复习：归档的条目拒绝复习，并说清要先恢复', async () => {
  const { call, off } = await bootHost({}, REVIEW_SEED);
  try {
    await call('/memory/fact', {
      method: 'POST',
      body: { action: 'archive', id: '主人不吃香菜', scope: 'chat', chatId: 'g1' },
    });
    const r = await call('/memory/fact', {
      method: 'POST',
      body: { action: 'review', id: '主人不吃香菜', scope: 'chat', chatId: 'g1' },
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.ok, false);
    assert.match(r.json.message, /恢复/);
  } finally { off?.(); }
});

test('复习：memory.reviewMany 批量只落一次盘，回一条样例', async () => {
  const { call, off } = await bootHost({}, REVIEW_SEED);
  try {
    const r = await call('/quick', {
      method: 'POST',
      body: {
        /** 面板必须显式带标记，漏传会被 400 拒掉（不再默认「不带 = 面板」） */
        viaExt: '@panel',
        op: 'memory.reviewMany',
        chatId: 'g1',
        arg: { scope: 'chat', ids: ['主人每天六点起床', '主人不吃香菜', '不存在的一条'] },
      },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.done, 2);
    assert.deepEqual(r.json.failed, ['不存在的一条']);
    assert.ok(r.json.sample?.message, '批量要给一条样例，否则用户不知道改了什么');
    assert.match(r.json.sample.message, /复习过/);

    const raw = JSON.parse(readFileSync(join(process.env.DSH_ROOST_DATA, 'memory.json'), 'utf8'));
    for (const t of ['主人每天六点起床', '主人不吃香菜']) {
      assert.equal(raw.meta.chats.g1[t].reviewCount, 1, `${t} 应被复习`);
      assert.equal(raw.meta.chats.g1[t].hitDays, undefined, '复习不得写热度');
    }
  } finally { off?.(); }
});

/**
 * 人格隔离下「看得见、改不了」的接线断言（2026-11-29 自检）。
 *
 * 语义回归放在 `memory-review.test.js`（那里能把 personaOf 喂成真实人格，
 * 真正走到旧共享键）。`bootHost` 里没有消息流过，`personaByChat` 恒空，
 * `phys(chatId)` 会原样返回逻辑键——在这里写路由级测试是**空转**，
 * 变异后照样绿，所以这里只钉「调用方确实把旧键补进去了」这件事。
 */
test('接线：逐条事实写入点都带人格旧键，不是只修读路径', () => {
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.ok(host.includes('const factAliasesOf = (chatId) =>'), '缺统一入口');
  assert.ok(host.includes('personaScope.legacyKeys(chatId)'), '没把归属允许的旧键并进来');
  const uses = (host.match(/factAliasesOf\(chatId\)/g) || []).length;
  /**
   * followUp 撤/设、reviewMany、tierMany、remove、/memory/fact 复习与编辑，共 7 处。
   * 少一处，那一项就是「面板看得见、点了没反应」。
   */
  assert.ok(uses >= 7, `逐条事实写入点应全换掉，实际 ${uses} 处`);
});

/**
 * 跨会话串味（2026-11-22 修）。
 *
 * 原来 `/mind` 固定读全局 `lastScene`——「最后说话的那个会话」。
 * 面板上选着甲群、看到的是刚说过话的乙群的场景与记忆；
 * 更要紧的是注入链路本身也读它，并发时甲群的提示词里会出现乙群的内容。
 * 这里锁两件事：指定了 chatId 就必须只看它；没说过话的会话不许借别人的。
 */
test('路由：/mind?chatId= 只看指定会话，不跟「最后说话的那个」走', async () => {
  const seed = {
    memory: {
      global: ['主人住在杭州'],
      chats: { g1: ['甲群管张三叫鱼头'], g2: ['乙群管李四叫包子'] },
      personas: {},
    },
  };
  const { call, off } = await bootHost({}, seed);

  const a = await call('/mind?chatId=g1');
  assert.equal(a.status, 200);
  assert.match(a.json.memoryStaticText, /鱼头/, 'g1 自己的事实要出现');
  assert.doesNotMatch(a.json.memoryStaticText, /包子/, 'g2 的事实一个字都不能带过来');
  assert.match(a.json.memoryStaticText, /主人住在杭州/, '全局事实两个会话都该有');

  const b = await call('/mind?chatId=g2');
  assert.match(b.json.memoryStaticText, /包子/);
  assert.doesNotMatch(b.json.memoryStaticText, /鱼头/, '反过来同样不能串');
  off?.();
});

test('路由：/mind 指定没说过话的会话时明说没有场景，不拿别人的顶上', async () => {
  const { call, off } = await bootHost({}, SEED);
  const r = await call('/mind?chatId=nobody');
  assert.equal(r.status, 200);
  assert.equal(r.json.scene, null, '没说过话就没有场景快照');
  assert.equal(r.json.sceneMissing, true, '面板要能说出「这个会话还没有过消息」');
  assert.doesNotMatch(r.json.memoryStaticText || '', /鱼头/, '不能借 g1 的事实');
  off?.();
});

test('路由：/channels 的能力表如实声明（直连通道也不许虚报）', async () => {
  const { call, off } = await bootHost();
  const r = await call('/channels');
  assert.equal(r.json.ok, true);
  const caps = r.json.capabilities.roost ?? r.json.capabilities.qq;
  assert.equal(caps.poke, false);
  assert.equal(caps.stream, 'c2c');
  off?.();
});

test('路由：/compact 给出的阈值跟场景走', async () => {
  const { call, off } = await bootHost();
  const r = await call('/compact');
  assert.equal(r.status, 200);
  // 没有会话时占用读不到，但阈值字段要能看见
  assert.equal(typeof r.json.cfg.atPercentGroup, 'number');
  assert.equal(typeof r.json.cfg.atPercentC2C, 'number');
  off?.();
});

test('路由：/registrations 列出两种接入方式', async () => {
  const { call, off } = await bootHost();
  const r = await call('/registrations');
  assert.deepEqual(r.json.list.map((x) => x.name), ['qr', 'manual']);
  off?.();
});

/* ---------------- 第 3 批：注入拆两段 ---------------- */

const NOW = Date.now();
const JOURNAL_SEED = [
  { id: 'j1', at: NOW - 3000, chatId: 'g1', sender: '张三', text: '我住在杭州，喜欢喝龙井' },
  { id: 'j2', at: NOW - 2000, chatId: 'g1', role: 'bot', text: '那下次给你带点龙井' },
];

test('注入分段：易变内容（刚才说到/条数）不在 system 段里', async () => {
  const { call, off } = await bootHost({}, { journal: JOURNAL_SEED });
  const r = await call('/mind?deep=1');
  assert.equal(r.status, 200);
  const stat = r.json.memoryStaticText;
  const dyn = r.json.memoryDynamicText;

  // 稳定段：可以进 system prompt 的
  assert.match(stat, /只在这个群发生过的事别拿到别处说/, '串场规则必须在稳定段');
  // 易变段：每轮变的，必须挪出去
  assert.match(dyn, /刚才说到/, '最近说的属于易变段');
  assert.doesNotMatch(stat, /刚才说到/, '稳定段里不能有每轮都变的内容，否则缓存轮轮失效');
  assert.doesNotMatch(stat, /还有一本日记/, '日记条数每轮会变，属于易变段');
  off?.();
});

test('注入分段：两段合起来等于 memoryText（没有内容丢失）', async () => {
  const { call, off } = await bootHost({}, { journal: JOURNAL_SEED });
  const r = await call('/mind?deep=1');
  const { memoryStaticText: s, memoryDynamicText: d, memoryText: t } = r.json;
  assert.equal(t, [s, d].filter(Boolean).join('\n\n'));
  assert.ok(s.length > 0 && d.length > 0);
  off?.();
});

test('注入分段：关掉记忆时两段都为空', async () => {
  const { call, off } = await bootHost({ memory: { enabled: false } }, { journal: JOURNAL_SEED });
  const r = await call('/mind');
  assert.equal(r.json.memoryStaticText, '');
  assert.equal(r.json.memoryDynamicText, '');
  off?.();
});

/* ── 「刚才说到」的缺口补齐（`recentSection`）─────────────────────────
 *
 * 这一段是本次功能的**主逻辑**：先拿 journal 里记过的 eventIds 对账，
 * 账本里模型没见过的才算缺口，有缺口用账本、没缺口回落日记。前面的
 * `ledger-gap.test.js` 只测到 `gap()` 这一层查询，对账、渲染、「你：」、
 * 预算截断全在这里才连得起来——所以必须是走 `/mind` 的端到端测试。
 *
 * 需要 node:sqlite 才能造账本；老 Node 上直接跳过，不假装通过。
 */

/** 从易变段里切出【刚才说到】那一段（后面还会拼「命中」「日记索引」） */
function recentOf(dyn) {
  const m = String(dyn || '').match(/【刚才说到】[\s\S]*?(?=\n【|$)/);
  return m ? m[0] : '';
}

test('缺口补齐：账本里模型没见过的消息补进来，按时间正序', async (t) => {
  if (!sqlite) return t.skip('这条 Node 没有 node:sqlite');
  const { call, off } = await bootHost({}, {
    ledger: [
      { id: 'e1', msgId: 'm1', chatId: 'g1', userName: '张三', content: '明天下雨吗' },
      { id: 'e2', msgId: 'm2', chatId: 'g1', userName: '李四', content: '预报说有雨' },
    ],
  });
  try {
    const r = await call('/mind?chatId=g1');
    const sec = recentOf(r.json.memoryDynamicText);
    assert.match(sec, /· 张三：明天下雨吗/);
    assert.match(sec, /· 李四：预报说有雨/);
    assert.ok(
      sec.indexOf('张三') < sec.indexOf('李四'),
      '早说的那句要排在前面，否则模型会把因果读反',
    );
  } finally { off?.(); }
});

test('缺口补齐：journal 记过的消息不算缺口，不再补一遍', async (t) => {
  if (!sqlite) return t.skip('这条 Node 没有 node:sqlite');
  /**
   * `eventIds:['e1']` 是「e1 已经喂给模型了」的凭证，`'e1'` 是**账本主键**
   * （生产里是 `crypto.randomUUID()`，`bot.js:1145` 的 `msg.eventId = rec.id`）。
   *
   * 这条断言锁的是「对账」，不是「查库」——少了它，功能会每轮把已经
   * 在上下文里的消息再念一遍。
   *
   * **故意让 `'e1'` ≠ `msgId 'm1'`**：哪天有人把对账键改回 `msgId`
   * （QQ 官方的 `ROBOT1.0_…`，和 `eventIds` 永不相交），这条立刻红。
   */
  /**
   * **`recentLimit: 1` 是刻意的**：2026-11-25 之后「缺口不够数就用日记补足」，
   * 默认 8 条会把 j1 那句也补进来（补足是设计，不是缺口重补）。压到 1 条
   * 才能让这条测试只验「对账」这一件事：缺口只剩 e2，注入就只有 e2。
   */
  const { call, off } = await bootHost({ recall: { recentLimit: 1 } }, {
    journal: [
      { id: 'j1', at: NOW - 1000, chatId: 'g1', sender: '张三', text: '明天下雨吗', eventIds: ['e1'] },
    ],
    ledger: [
      { id: 'e1', msgId: 'm1', chatId: 'g1', userName: '张三', content: '明天下雨吗' },
      { id: 'e2', msgId: 'm2', chatId: 'g1', userName: '李四', content: '预报说有雨' },
    ],
  });
  try {
    const sec = recentOf((await call('/mind?chatId=g1')).json.memoryDynamicText);
    assert.doesNotMatch(sec, /明天下雨吗/, '已经喂过的别再当缺口补');
    assert.match(sec, /预报说有雨/, '真缺口还是要补上');
  } finally { off?.(); }
});

test('缺口补齐：对账认账本主键，不认 QQ 的 msg_id', async (t) => {
  if (!sqlite) return t.skip('这条 Node 没有 node:sqlite');
  /**
   * 生产里 `journal.event_ids` 存的是 `crypto.randomUUID()`（框架
   * `msg.eventId = rec.id`），`events.msg_id` 是 `ROBOT1.0_…`，两个集合
   * 永不相交。这里故意往 `eventIds` 里塞一个**等于某条 msg_id 的字符串**：
   * 按 msgId 对账会把这条误判成「已喂过」而不补，按 eventId 对账才补。
   */
  const { call, off } = await bootHost({}, {
    journal: [
      { id: 'j1', at: NOW - 1000, chatId: 'g1', sender: '张三', text: '别的话', eventIds: ['ROBOT1.0_abc'] },
    ],
    ledger: [
      { id: 'e1', msgId: 'ROBOT1.0_abc', chatId: 'g1', userName: '张三', content: '这句是缺口' },
    ],
  });
  try {
    const sec = recentOf((await call('/mind?chatId=g1')).json.memoryDynamicText);
    assert.match(sec, /这句是缺口/, 'id 与 msg_id 同形也不能混用');
  } finally { off?.(); }
});

test('缺口补齐：自己发过的回复不再当缺口重补', async (t) => {
  if (!sqlite) return t.skip('这条 Node 没有 node:sqlite');
  /**
   * 她的回复进不了 `seen`——`journal` 的 bot 行复用**入站**消息的
   * `eventIds`，出站自己的 eventId 从不落日记。不补这一刀的话，最近
   * 几条回复每轮都被当成「没见过的」重塞一遍，白吃 1800 字预算。
   *
   * 判据是时间：不晚于模型最后处理时刻的，是当着他的面发的，它知道；
   * 晚于的（刚发的、还没进日记）才要补。
   */
  const { call, off } = await bootHost({}, {
    journal: [
      { id: 'j1', at: NOW, chatId: 'g1', sender: '张三', text: '他刚问的', eventIds: ['e1'] },
    ],
    ledger: [
      { id: 'e1', at: NOW, chatId: 'g1', userName: '张三', content: '他刚问的' },
      { id: 'e2', at: NOW - 500, chatId: 'g1', self: true, content: '上次我说的是周三' },
      { id: 'e3', at: NOW + 500, chatId: 'g1', self: true, content: '刚发出去还没进日记' },
    ],
  });
  try {
    const sec = recentOf((await call('/mind?chatId=g1')).json.memoryDynamicText);
    assert.doesNotMatch(sec, /上次我说的是周三/, '处理前就发过的，它当然知道');
    assert.match(sec, /刚发出去还没进日记/, '晚于日记最新时刻的仍要补');
  } finally { off?.(); }
});

test('缺口补齐：水位线之上的才算缺口，露过的那段不再重念', async (t) => {
  if (!sqlite) return t.skip('这条 Node 没有 node:sqlite');
  /**
   * 2026-11-25 主人报的现象：群里一路聊下去，注入块却一直卡在同一段。
   *
   * 原因是补出去的那几条**没有任何地方记成「已见」**——它们只是被拼进
   * user message，不会回到日记的 `eventIds`。所以缺口永远合不上，那 8 条
   * 每轮被重念一遍。水位线（`gapMark`）就是那个记账处：露过就算见过。
   *
   * 这里把水位种在 seq 2（前两条露过），断言：老的两条不再出现、
   * 新的一条照补。
   */
  const { call, off } = await bootHost({}, {
    ledger: [
      { id: 'e1', msgId: 'm1', chatId: 'g1', userName: '张三', content: '已经露过的第一句' },
      { id: 'e2', msgId: 'm2', chatId: 'g1', userName: '李四', content: '已经露过的第二句' },
      { id: 'e3', msgId: 'm3', chatId: 'g1', userName: '张三', content: '新来的这一句' },
    ],
    gapMark: { g1: 2 },
  });
  try {
    const sec = recentOf((await call('/mind?chatId=g1')).json.memoryDynamicText);
    assert.doesNotMatch(sec, /已经露过的第一句/, '水位线以下的别再念');
    assert.doesNotMatch(sec, /已经露过的第二句/, '水位线以下的别再念');
    assert.match(sec, /新来的这一句/, '水位线之上的才是缺口');
  } finally { off?.(); }
});

test('缺口补齐：面板预览不消费缺口（水位线只在真注入时推进）', async (t) => {
  if (!sqlite) return t.skip('这条 Node 没有 node:sqlite');
  /**
   * `/mind` 是「看一眼接下来会注入什么」。要是预览也推水位线，
   * 主人翻一次面板，真被叫到时那块就空了——等于把上下文吃掉。
   */
  const { call, off } = await bootHost({}, {
    ledger: [
      { id: 'e1', msgId: 'm1', chatId: 'g1', userName: '张三', content: '预览也不该吃掉的一句' },
    ],
  });
  try {
    const first = recentOf((await call('/mind?chatId=g1')).json.memoryDynamicText);
    const second = recentOf((await call('/mind?chatId=g1')).json.memoryDynamicText);
    assert.match(first, /预览也不该吃掉的一句/);
    assert.equal(second, first, '连看两次结果必须一样，说明预览没推进水位');
  } finally { off?.(); }
});

test('缺口补齐：机器人自己发的消息渲染成「你：」', async (t) => {
  if (!sqlite) return t.skip('这条 Node 没有 node:sqlite');
  const { call, off } = await bootHost({}, {
    ledger: [
      { id: 'e1', msgId: 'm1', chatId: 'g1', userName: '张三', content: '你昨天说的那个' },
      { id: 'e2', msgId: 'm2', chatId: 'g1', self: true, content: '我说的是周三' },
    ],
  });
  try {
    const sec = recentOf((await call('/mind?chatId=g1')).json.memoryDynamicText);
    assert.match(sec, /· 你：我说的是周三/, '自己的话要标成「你」，否则她会当成对方说的');
  } finally { off?.(); }
});

test('缺口补齐：recentLimit=0 时整段不注入', async (t) => {
  if (!sqlite) return t.skip('这条 Node 没有 node:sqlite');
  const { call, off } = await bootHost({ recall: { recentLimit: 0 } }, {
    journal: JOURNAL_SEED,
    ledger: [{ id: 'e1', msgId: 'm1', chatId: 'g1', userName: '张三', content: '一句话' }],
  });
  try {
    const dyn = (await call('/mind?chatId=g1')).json.memoryDynamicText;
    assert.doesNotMatch(dyn, /刚才说到/, '0 就是完全不注入，两条路都不该出东西');
  } finally { off?.(); }
});

test('缺口补齐：账本空时回落日记，条数跟 recentLimit 走', async (t) => {
  if (!sqlite) return t.skip('这条 Node 没有 node:sqlite');
  const journal = [];
  for (let i = 0; i < 12; i += 1) {
    journal.push({ id: `k${i}`, at: NOW - (20 - i) * 1000, chatId: 'g1', sender: `群友${i}`, text: `第${i}句` });
  }
  const { call, off } = await bootHost({}, { journal });
  try {
    const sec = recentOf((await call('/mind?chatId=g1')).json.memoryDynamicText);
    const n = (sec.match(/^· /gm) || []).length;
    assert.equal(n, 8, '没有缺口也该是 8 条，和补齐同一把尺子');
    assert.match(sec, /第11句/, '最新的必须在');
    assert.doesNotMatch(sec, /第0句/, '最早的要被挤掉');
  } finally { off?.(); }
});

test('缺口补齐：超长内容按 recentMax 预算截断，不会写爆每轮', async (t) => {
  if (!sqlite) return t.skip('这条 Node 没有 node:sqlite');
  const long = '啊'.repeat(500);
  const ledger = [];
  for (let i = 0; i < 20; i += 1) {
    ledger.push({ id: `L${i}`, msgId: `lm${i}`, chatId: 'g1', userName: '群友', content: `第${i}段${long}` });
  }
  const { call, off } = await bootHost({}, { ledger });
  try {
    const sec = recentOf((await call('/mind?chatId=g1')).json.memoryDynamicText);
    assert.ok(sec.length < 2000, `段长 ${sec.length}，应该被 1800 字预算压住`);
    assert.match(sec, /第19段/, '从最新往里填，最新的一定留得住');
  } finally { off?.(); }
});

test('缺口补齐：闸门打开时按当前这句挑相关的（?q= 和真实注入同源）', async (t) => {
  if (!sqlite) return t.skip('这条 Node 没有 node:sqlite');
  /**
   * 缺口 20 条 > `recentLimit` 8，才会触发「更早那部分按相关度挑」。
   * 关键词那条故意放在 index 9：既不在「最近一半必留」的尾巴里，
   * 也不在空 query 退化成时间顺序时挑中的头几条——两种情况能区分开。
   */
  const ledger = [];
  for (let i = 0; i < 20; i += 1) {
    ledger.push({
      id: `G${i}`, msgId: `gm${i}`, chatId: 'g1', userName: '群友',
      content: i === 9 ? '今天搬家了' : `第${i}条闲聊`,
    });
  }
  const { call, off } = await bootHost({ recall: { recentRerank: true } }, { ledger });
  try {
    const plain = recentOf((await call('/mind?chatId=g1')).json.memoryDynamicText);
    assert.doesNotMatch(plain, /今天搬家了/, '不传当前这句时打分恒 0，退化成时间顺序，轮不到它');

    const hit = recentOf(
      (await call(`/mind?chatId=g1&q=${encodeURIComponent('搬家')}`)).json.memoryDynamicText,
    );
    assert.match(hit, /今天搬家了/, '闸门开着、又给了当前这句，就该挑中相关的，哪怕它更早');
  } finally { off?.(); }
});

test('缺口补齐：闸门关着时不做相关度打分，哪怕传了 q', async (t) => {
  if (!sqlite) return t.skip('这条 Node 没有 node:sqlite');
  const ledger = [];
  for (let i = 0; i < 20; i += 1) {
    ledger.push({
      id: `H${i}`, msgId: `hm${i}`, chatId: 'g1', userName: '群友',
      content: i === 9 ? '今天搬家了' : `第${i}条闲聊`,
    });
  }
  /** 默认 `recentRerank: false` */
  const { call, off } = await bootHost({}, { ledger });
  try {
    const sec = recentOf(
      (await call(`/mind?chatId=g1&q=${encodeURIComponent('搬家')}`)).json.memoryDynamicText,
    );
    assert.doesNotMatch(sec, /今天搬家了/, '用户没开闸门，就不该自作主张按关键词挑');
    assert.match(sec, /第19条闲聊/, '关着时老老实实取最近几条');
  } finally { off?.(); }
});

test('缺口补齐：别的插件和框架菜单的回复不进上下文', async (t) => {
  if (!sqlite) return t.skip('这条 Node 没有 node:sqlite');
  const ledger = [
    { id: 'S1', msgId: 'sm1', chatId: 'g1', userName: '群友甲', content: '帮我开个菜单' },
    { id: 'S2', msgId: 'sm2', chatId: 'g1', userName: '', content: '【菜单】掷骰 / 查询 / 帮助', plugin: 'menu', source: 'plugin' },
    { id: 'S3', msgId: 'sm3', chatId: 'g1', userName: '', content: '回声插件把上一句复读了一遍', plugin: 'echo', source: 'plugin' },
    { id: 'S4', msgId: 'sm4', chatId: 'g1', self: true, content: '她自己回的那句' },
    { id: 'S5', msgId: 'sm5', chatId: 'g1', userName: '', content: '[事件] GUILD_CREATE 新成员', kind: 'notice', source: 'gateway' },
    { id: 'S6', msgId: 'sm6', chatId: 'g1', userName: '群友乙', content: '后面这句是真人的' },
  ];
  const { call, off } = await bootHost({}, { ledger });
  try {
    const sec = recentOf((await call('/mind?chatId=g1')).json.memoryDynamicText);
    assert.match(sec, /帮我开个菜单/, '真人说的要留着');
    assert.match(sec, /后面这句是真人的/, '真人说的要留着');
    assert.match(sec, /她自己回的那句/, '自有协议说的话要留，渲染成「你」');
    assert.doesNotMatch(sec, /【菜单】/, '框架菜单不是她说的，不能进上下文');
    assert.doesNotMatch(sec, /回声插件/, '别的插件的回复不是她说的，不能进上下文');
    assert.doesNotMatch(sec, /GUILD_CREATE/, '频道事件不是对话，不能进上下文');
  } finally { off?.(); }
});

test('注入分段：freezeSystem=false 能退回旧行为（全部进 system）', async () => {
  const { call, off } = await bootHost({ memory: { freezeSystem: false } });
  const r = await call('/mind');
  assert.equal(r.json.budgets.memory.freezeSystem, false);
  off?.();
});

test('用量：/usage 返回汇总结构，空库也不报错', async () => {
  const { call, off } = await bootHost({});
  const r = await call('/usage?days=7');
  assert.equal(r.json.ok, true);
  assert.ok(Array.isArray(r.json.days), 'days 必须是数组');
  assert.ok(r.json.total && typeof r.json.total.turns === 'number', 'total.turns 要是个数');
  assert.equal(r.json.total.cost, undefined, '不做金额折算');
  assert.ok(r.json.chats && typeof r.json.chats === 'object');
  off?.();
});

/* ---------------- 账号迁移（路由层：真的接上了才算） ---------------- */

const OLD_OPENID = 'AAAA1111BBBB2222CCCC3333DDDD4444';

test('账号迁移：/account/scan 把记忆里的旧 openid 列出来', async () => {
  const { call, off } = await bootHost({}, {
    memory: { global: ['主人住在杭州'], chats: { [OLD_OPENID]: ['这个群叫我小离'] } },
    sessions: { [OLD_OPENID]: { sessionId: 's1', title: '倦飞之鸟', kind: 'c2c' } },
    journal: [{ chatId: OLD_OPENID, text: '今天聊了搬家', role: 'user', kind: 'chat', at: Date.now() }],
  });
  const r = await call('/account/scan');
  assert.equal(r.status, 200);
  const hit = r.json.items.find((x) => x.key === OLD_OPENID);
  assert.ok(hit, `扫描结果里没有 ${OLD_OPENID}：${JSON.stringify(r.json.items.map((x) => x.key))}`);
  assert.equal(hit.facts, 1, 'facts 条数要和 memory.json 对得上');
  assert.equal(hit.journal, 1, 'journal 条数要和库里对得上');
  assert.equal(hit.kind, 'c2c', '类型从 sessions.json 来');
  assert.equal(hit.title, '倦飞之鸟');
  /**
   * 测试环境没有 roost 在跑，所以 `roost.ok` 必须是 false ——
   * 但**列表照样要有**。这一条守的是「roost 挂了不能白屏」。
   */
  assert.equal(r.json.roost.ok, false);
  off?.();
});

test('账号迁移：/account/scan 剔掉频道键和手写假键，并把数报出来', async () => {
  /**
   * 这两类键在真机上确实会躺进库里（2026-11-17 实测：模拟测试留下的
   * `g1::p:pA` / `g2::p:pB` / `GROUP_OPENID_XYZ_9999`，还有一条 20 位假数字），
   * 面板上表现为一串「(不像 openid)」的行，逼用户给它选「群 / 私聊」。
   * 剔掉可以，但**必须报数**——静默少列会让人以为记忆丢了。
   */
  const { call, off } = await bootHost({}, {
    memory: {
      chats: {
        [OLD_OPENID]: ['这个群叫我小离'],
        'g1::p:pA': ['测试事实'],
        'guild:15101838774426010225': ['频道里说过一句'],
      },
    },
    journal: [{ chatId: OLD_OPENID, text: '今天聊了搬家', role: 'user', kind: 'chat', at: Date.now() }],
  });
  const r = await call('/account/scan');
  assert.equal(r.status, 200);
  const keys = r.json.items.map((x) => x.key);
  assert.deepEqual(keys, [OLD_OPENID], `列表里只该剩真 openid，实际 ${JSON.stringify(keys)}`);
  assert.equal(r.json.skipped.channel, 1);
  assert.equal(r.json.skipped.junk, 1);
  assert.deepEqual(r.json.skipped.junkKeys, ['g1'], '假键要把原样键名带出来');
  off?.();
});

test('账号迁移：/account/scan 空库也返回 200 + 空列表（新装用户的常态）', async () => {
  const { call, off } = await bootHost();
  const r = await call('/account/scan');
  assert.equal(r.status, 200, 'roost 挂了也不能让扫描接口 500');
  assert.equal(r.json.ok, true);
  assert.deepEqual(r.json.items, []);
  /**
   * 空列表时**不发反查请求**，所以 `roost.ok` 是 true——它只说明
   * 「这一批没有需要查的」，不说明 roost 活着。
   * 界面要判断「能不能绑定」得看 `/account/bots`，那条是真打 roost。
   */
  assert.equal(r.json.roost.ok, true);
  const b = await call('/account/bots');
  assert.equal(b.json.ok, false, '/account/bots 才是「roost 到底通不通」的信号');
  off?.();
});

test('账号迁移：/account/bound 和 /account/bots 连不上 roost 时给原因，不 500', async () => {
  const { call, off } = await bootHost();
  for (const p of ['/account/bound', '/account/bots']) {
    const r = await call(p);
    assert.equal(r.status, 200, `${p} 不该 500`);
    assert.equal(r.json.ok, false);
    assert.ok(r.json.error, `${p} 要说清为什么`);
  }
  off?.();
});

test('账号迁移：/account/bind 号码不合法 → 400，且不往下打请求', async () => {
  const { call, off } = await bootHost();
  const r = await call('/account/bind', {
    method: 'POST',
    body: { kind: 'user', uin: '01234', openid: OLD_OPENID },
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'INVALID');
  off?.();
});

test('账号迁移：/account/attach 走的是同一个绑定实现（语义是追加）', async () => {
  const { call, off } = await bootHost();
  const r = await call('/account/attach', {
    method: 'POST',
    body: { kind: 'group', uin: '763366431', openid: OLD_OPENID },
  });
  /** 没 roost 可连 → 400 + 原因；关键是**路由通**、参数过了校验 */
  assert.equal(r.status, 400);
  assert.ok(r.json.error);
  assert.notEqual(r.json.code, 'INVALID', '号码和 openid 都合法，不该被判非法');
  off?.();
});

/* ---------------- 前后端对齐（结构性检查） ---------------- */

/**
 * 这条不是测行为，是**防漂移**。
 *
 * 上一轮出现过「后端加了记忆层、前端还在展示旧的两层」；
 * 这一轮出现过「后端有 /graph 的 ended 字段、前端没调，于是整块内容静默消失」。
 * 两种都不会报错，只能靠人发现。
 *
 * 所以在测试里直接读两个源码文件比对：后端注册的每条路由，
 * 前端那个文件里必须出现同名路径。
 */
test('对齐：后端每条路由在前端都有入口', async () => {
  const { readFileSync } = await import('node:fs');
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const client = readFileSync(new URL('../client-src/client.ts', import.meta.url), 'utf8');

  /**
   * 面板上**故意没有入口**的路由。
   *
   * `/channels` 是通道能力表。2026-11-18 删掉了页头那两个 Pill（`:17321`
   * 端口与「通道 roost」），它是最后一个消费者——只剩一种通道了，
   * 「这个平台能干什么」不再是用户要决策的事。但接口本身留着：
   * 排障时要能一眼看出直连通道声明了什么能力、降级退成什么，
   * 而且它有自己的一条断言（`/channels 的能力表如实声明`）。
   *
   * `/stickers/manage` 与 `/stickers/delete` 是**按文件**那套老接口。
   * 2026-11-22 面板合成一页之后，前端统一走序号口径（`/gallery` 列、
   * `/gallery/purge` 删），同一批图不再有两个删除入口。这两条没有跟着删，
   * 因为它们不是「面板漏接」而是**脚本接口**：按相对路径批量清图、或者
   * 排障时用 curl 直接看某个分类里有什么，不需要经过图库索引；
   * 两者各有独立的路由测试（分页统计 / confirm 门禁 / 「未分类」子目录），
   * 删路由就得删测试，那是拿覆盖换整齐，不划算。
   *
   * 往这张表里加东西要有同样具体的理由，不许拿它当「先加个接口回头再接」的挡箭牌。
   */
  /**
   * @type {string[]}
   *
   * `/stickers/file`（2026-11-22 加入）：按**相对路径**取图的后端实现，对外是
   * `GET /v1/stickers/file`（`api-v1.js` 里登记着，扩展拿它取字节）。面板自己
   * 改成按序号取（`/gallery/file?seq=N`）——因为快照会把根目录图的 `rel`
   * 改写成 `未分类/xxx`，按 rel 取就是 404。接口本身不能删：删了会断扩展。
   * `/review/log` 与 `/review/release` 曾经在这里（051 只落数据层、面板是 052）。
   * 052 已经把「审核」页接上（列表读 `/review/log`、blocked 行放行打
   * `/review/release`、页头清空打 `/review/clear`），所以这两条按当时的约定
   * **从这张表里删掉了**——它们现在和别的面板接口一样，前端必须真有入口。
   */
  /**
   * 162 B2：`/per-bot/*` 三条已在 `SetupWizard` 接入（身份卡/迁移卡/回滚入口），
   * 从这里移除豁免；其余未接面板入口的仍逐条列在这里。
   * F2 B2（168）：`/background/tasks` 已由记忆页「后台任务」卡片接入（列表/取消），
   * 从豁免表移除。
   */
  /**
   * 169 B2（记忆整理混合式重做）：`/memory/review` 后端落地后暂列豁免；
   * 172 B3 面板「混合式整理」卡已接入「现在整理一次」按钮，从这张表移除。
   */
  const NO_PANEL_ENTRY = [
    '/channels', '/stickers/manage', '/stickers/delete', '/stickers/file',
    /**
     * U61（P1）：`GET /approvals` 与 `POST /approvals/resolve` 是给脚本 / 面板
     * 待批准卡片（P2 才做显式卡片 UI）用的接口，本批前端故意不接入口；
     * 路由层有独立测试（`test/approval-relay.test.js` T61-18/19）。
     */
    '/approvals', '/approvals/resolve',
    /**
     * U67b P-3（205）：`POST /image-refs/rehydrate` 是主人本机/脚本手动触发的
     * 本地账本回填入口；该卡是全局媒体卡拿不到 `{chatId,msgId,slot}`，本批
     * 刻意不加面板按钮（避免硬造入口），由 `test/image-local-fallback.test.js`
     * 覆盖参数/限频/单飞/脱敏。
     */
    '/image-refs/rehydrate',
  ];

  const routes = [...host.matchAll(/route\('(\/[a-z/-]+)'/g)].map((m) => m[1]);
  assert.ok(routes.length >= 30, `只解析到 ${routes.length} 条路由，正则可能失效了`);

  const missing = routes.filter((p) => !client.includes(`'${p}`) && !NO_PANEL_ENTRY.includes(p));
  assert.deepEqual(missing, [], `这些后端路由前端没有入口：${missing.join('、')}`);
});

test('对齐：前端调用的每个路径后端都存在', async () => {
  const { readFileSync } = await import('node:fs');
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const client = readFileSync(new URL('../client-src/client.ts', import.meta.url), 'utf8');

  /**
   * `regAuthor` / `regSupport` 都是 `route` 的包装（注册 + 收进各自的注销数组）。
   * 只认 `route(` 的话，用它们注册的路由会被当成「后端不存在」——正是这条
   * 测试要抓的那类漂移，反过来误报一次。**新增包装函数时必须加进来。**
   */
  const routes = new Set([...host.matchAll(/(?:route|regAuthor|regSupport)\('(\/[a-z/-]+)'/g)].map((m) => m[1]));
  const called = new Set([
    ...[...client.matchAll(/(?:get|post)\('(\/[a-z/-]+)/g)].map((m) => m[1]),
    ...[...client.matchAll(/run\('(\/[a-z/-]+)/g)].map((m) => m[1]),
  ]);
  const dead = [...called].filter((p) => !routes.has(p));
  assert.deepEqual(dead, [], `前端在调不存在的接口：${dead.join('、')}`);
});

test('对齐：设置页列出的配置段后端都有', async () => {
  const { readFileSync } = await import('node:fs');
  const { DEFAULTS } = await import('../src/config.js');
  const client = readFileSync(new URL('../client-src/client.ts', import.meta.url), 'utf8');

  const block = client.slice(client.indexOf('const JSON_SECTIONS'), client.indexOf('function ConfigTab'));
  const keys = [...block.matchAll(/\['([a-zA-Z]+)',/g)].map((m) => m[1]);
  assert.ok(keys.length >= 8, `只解析到 ${keys.length} 个配置段`);

  const missing = keys.filter((k) => !(k in DEFAULTS));
  assert.deepEqual(missing, [], `设置页列了后端没有的配置段：${missing.join('、')}`);
});

/**
 * 反向也要查。
 *
 * 上一版只查「前端列的 ⊂ 后端有」，于是后端新加了 `closing` / `qqTools` / `update`
 * 三段，设置页一直没列，测试全绿——用户根本不知道有这几个配置项。
 */
test('对齐：后端有的配置段，设置页也要列出来', async () => {
  const { readFileSync } = await import('node:fs');
  const { DEFAULTS } = await import('../src/config.js');
  const client = readFileSync(new URL('../client-src/client.ts', import.meta.url), 'utf8');

  const block = client.slice(client.indexOf('const JSON_SECTIONS'), client.indexOf('function ConfigTab'));
  const keys = [...block.matchAll(/\['([a-zA-Z]+)',/g)].map((m) => m[1]);

  /**
   * 阶段 2 的配置骨架：字段和默认值先落地，功能分批上线（§18.3）。
   * 这几段对应的开关在 `features.js` 里还标着 `staged`，能力页不下发，
   * 设置页也不该提前列一个「改了什么都不会发生」的 JSON 块。
   *
   * 白名单不是永久豁免：下面按 id 反查 `staged`，功能上线时删掉那行
   * 就会让这条断言变红，逼着把段列进 `JSON_SECTIONS` 并移出白名单。
   */
  /**
   * §11 坑 2 / 门 G5：阶段 5 把最后一个骨架 `extensions` 上线，
   * 白名单清空、反查 for 删除，`extensions` 必须真的列进 `JSON_SECTIONS`。
   * 三处一起改，漏一处这条就红。
   */
  /**
   * `review`（2026-12-14，051 开的带编号豁免，052 已收回）：发送前审核的配置块，
   * 默认开、默认 `tone`。051 那一批只落内核与外发点，设置页入口留给 052，
   * 所以当时开了「只允许 review 一项」的豁免。
   *
   * 052 落了「审核」页，`review` 必须真的列进 `JSON_SECTIONS` —— 这里把白名单
   * 改回空数组，断言也改回「必须为空」。豁免清空之后，后端任何一段配置只要
   * 设置页没列出来，这条就会红（这正是它本来要守的东西）。
   */
  const NOT_SHIPPED = [];
  assert.deepEqual(NOT_SHIPPED, [], '豁免必须为空：配置段要么列进 JSON_SECTIONS，要么进 RUNTIME_ONLY');
  const { FEATURES } = await import('../src/features.js');
  assert.equal(FEATURES.find((f) => f.id === 'extensions')?.staged, undefined,
    'extensions 已上线，不该还挂着 staged');
  assert.ok(keys.includes('extensions'), '设置页 JSON_SECTIONS 必须列出 extensions 配置段');
  /** profiles 已上线，配置段必须真的列在设置页（防止有人把 staged 加回去） */
  assert.equal(FEATURES.find((f) => f.id === 'profiles')?.staged, undefined,
    'profiles 已上线，不该还挂着 staged');
  /** moodEffects 已上线，配置段必须真的列在设置页（防止有人把上面那行 staged 加回去） */
  assert.equal(FEATURES.find((f) => f.id === 'moodEffects')?.staged, undefined,
    'moodEffects 已上线，不该还挂着 staged');
  assert.equal(FEATURES.find((f) => f.id === 'events')?.staged, undefined,
    'events 已上线，不该还挂着 staged');

  /**
   * 运行态开关（2026-11-18）：`enabled` / `dryRun`。
   *
   * 它们**不进设置页的 JSON 块**——页头和「能力」页各有一个开关，
   * 改完立刻生效。放进 JSON 块反而会出现「这里存了、那里没生效」的两套真相
   * （JSON 块要按保存按钮）。
   *
   * 白名单按 FEATURES 反查：每个豁免段必须能找到一条 `path:[k]` 的 toggle，
   * 且不是 `staged`。这样它就不能被拿来塞「先加个配置键、回头再接界面」。
   */
  const RUNTIME_ONLY = ['enabled', 'dryRun'];
  /**
   * F2 B0（148）：`background` 只先落配置契约（默认关、零接线、无 feature toggle），
   * 面板开关/卡片按 handoff/143 子方案留到 B2；届时删掉这一行并列入 JSON_SECTIONS。
   */
  const B0_CONFIG_ONLY = ['background'];
  for (const k of RUNTIME_ONLY) {
    const f = FEATURES.find((x) => Array.isArray(x.path) && x.path.length === 1 && x.path[0] === k);
    assert.ok(f, `RUNTIME_ONLY 里的 ${k} 必须在 FEATURES 里有对应的开关，否则它就是绕过界面的漏网配置`);
    assert.equal(f.staged, undefined, `${k} 已经能用了，不该还挂着 staged`);
  }

  const missing = Object.keys(DEFAULTS).filter((k) => !keys.includes(k) && !NOT_SHIPPED.includes(k) && !RUNTIME_ONLY.includes(k) && !B0_CONFIG_ONLY.includes(k));
  assert.deepEqual(missing, [], `后端有、设置页没列出的配置段：${missing.join('、')}`);
});

/* ---------------- /config 保存的校验 ---------------- */

/**
 * 「提示存好了，磁盘一个字没改」是最坑的一类失败。
 * `JSON.parse('[]' | '"abc"' | '123')` 都能过 parse，但都不是配置对象。
 */
test('配置：根不是对象时 400，不能静默成功', async () => {
  const { call, off } = await bootHost();
  try {
    for (const bad of [[], 'abc', 123]) {
      const r = await call('/config', { method: 'PUT', body: bad });
      assert.equal(r.status, 400, `${JSON.stringify(bad)} 必须被拒`);
      assert.equal(r.json.ok, false);
      assert.match(r.json.message, /JSON 对象/, '要说清该传什么形状');
    }
  } finally {
    off?.();
  }
});

/**
 * 端口不校验的后果：`listen('abc')` 抛 EACCES，而顺延逻辑只认 EADDRINUSE，
 * 于是服务直接起不来，面板只有一句 `permission denied abc`。
 */
test('配置：端口非法时 400，并说清范围', async () => {
  const { call, off } = await bootHost();
  try {
    for (const bad of ['abc', 0, 99999, 1.5, null]) {
      const r = await call('/config', { method: 'PUT', body: { server: { port: bad } } });
      assert.equal(r.status, 400, `port=${JSON.stringify(bad)} 必须被拒`);
      assert.match(r.json.message, /1–65535/, '要给出合法范围');
    }
  } finally {
    off?.();
  }
});

/**
 * 对外地址只存站点根：key 现拼不落盘。
 * 服务端必须自己拦，否则 POST /config 能把 ?key=SECRET 写进配置再被 /v1/config 读出。
 */
test('配置：面板对外地址只许站点根，key/凭据不许落盘', async () => {
  const { call, off } = await bootHost();
  try {
    for (const bad of [
      'https://panel.example.com/?key=SECRET',
      'https://u:p@panel.example.com',
      'javascript:alert(1)',
      'ftp://panel.example.com',
    ]) {
      const r = await call('/config', { method: 'PUT', body: { setup: { webuiPublicUrl: bad } } });
      assert.equal(r.status, 400, `${bad} 必须被服务端拒绝`);
    }
    const ok = await call('/config', {
      method: 'PUT', body: { setup: { webuiPublicUrl: 'https://panel.example.com/' } },
    });
    assert.equal(ok.status, 200);
    const got = await call('/config');
    assert.equal(got.json.config.setup.webuiPublicUrl, 'https://panel.example.com', '尾斜杠归一且无 key');
  } finally {
    off?.();
  }
});

/**
 * 打码的密钥原样提交回来，真值必须保住。
 *
 * `saveConfig` 的基线是 DEFAULTS（token 默认空串），所以「把 `******` 删掉」
 * 等于主动提交「没有 token」——真密钥会被空串顶掉。这里钉死这个行为：
 * 占位符要回填真值，而用户真的填 `''` 才表示清空。
 */
test('配置：打码的密钥原样提交回来，真密钥不能被冲成空', async () => {
  const { call, off } = await bootHost({ server: { port: 17321, token: 'REAL_SECRET' } });
  try {
    const got = await call('/config');
    assert.equal(got.json.config.server.token, '******', '面板只该看到打码值');

    // 用户什么都不改，直接点保存
    const r = await call('/config', { method: 'PUT', body: got.json.config });
    assert.equal(r.status, 200);
    assert.equal(r.json.config.server.token, '******', '真密钥不能被冲成空');
    assert.equal(r.json.message, '已保存', '端口和密钥都没变，不该重启服务');
  } finally {
    off?.();
  }
});

/* ---------------- 字段级对齐（比路由级更细一层） ---------------- */

/**
 * 为什么还要这一层。
 *
 * 上一版的对齐断言只比对**路由名**：`/logs` 后端有、前端也在调，测试全绿——
 * 但后端返回 `entries`、前端读 `r.logs`，于是日志页永远是「还没有日志」。
 * 同理「接入进度」读的是后端根本不返回的 `steps`，于是永远 0/4。
 *
 * 这两类错误**不报错、不崩**，只能靠显式钉住键名。
 */

test('字段：/logs 返回 entries，前端读的也是 entries', async () => {
  const { call, off } = await bootHost();
  const r = await call('/logs');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.json.entries), '后端必须返回 entries');

  const { readFileSync } = await import('node:fs');
  const client = readFileSync(new URL('../client-src/client.ts', import.meta.url), 'utf8');
  assert.ok(client.includes('r.entries'), '前端必须读 entries');
  assert.ok(!/r\.logs\s*\|\|/.test(client), '前端不能读不存在的 r.logs');
  off?.();
});

test('字段：/setup 的判据都在且是布尔，且不再探测 ai-chat', async () => {
  // 指一个不存在的目录：detect 就不会去连真实 Roost，测试与机器状态无关
  const { call, off } = await bootHost({ setup: { roostDir: join(tmpdir(), 'no-such-roost-xyz') } });
  const r = await call('/setup');
  assert.equal(r.status, 200, '/setup 不能 500');
  for (const k of ['installed', 'hasBot', 'running', 'hasCreds', 'ownersConfigured']) {
    assert.equal(typeof r.json[k], 'boolean', `${k} 必须是布尔`);
  }
  assert.equal(r.json.installed, false);
  assert.match(String(r.json.dirHow), /不是一份 Roost/);
  /** 移除 ai-chat 后这三个字段不许再回来：前端会拿它们推进度，回来就是假绿灯 */
  for (const k of ['pluginInstalled', 'pluginConfigured', 'pluginConfig']) {
    assert.equal(k in r.json, false, `${k} 不该还在 /setup 响应里`);
  }

  const { readFileSync } = await import('node:fs');
  const client = readFileSync(new URL('../client-src/client.ts', import.meta.url), 'utf8');
  for (const k of ['installed', 'hasBot', 'hasCreds', 'dirHow']) {
    assert.ok(client.includes(k), `前端应该用到 ${k}`);
  }
  assert.ok(!/setupSt\??\.steps/.test(client), '前端不许再读后端不存在的 setupSt.steps');
  off?.();
});

test('记忆：/memory 能指定 chatId，并回 chats + scene', async () => {
  const { call, off } = await bootHost({}, SEED);
  const r = await call('/memory?chatId=g1');
  assert.equal(r.status, 200);
  assert.equal(r.json.chatId, 'g1', '指定了就必须用指定的，不能还跟着 lastScene 走');
  assert.deepEqual(r.json.chat, ['这群管张三叫鱼头'], '本群的记忆要按 chatId 取');
  assert.ok(Array.isArray(r.json.chats), '要给出可切换的会话清单');
  off?.();
});

test('记忆：没给 chatId 时退回最近会话（不传就还是旧行为）', async () => {
  const { call, off } = await bootHost({}, SEED);
  const r = await call('/memory');
  assert.equal(r.status, 200);
  assert.equal(r.json.chatId, '', '没聊过天时是空串，前端据此禁用「本群」写入');
  assert.equal(r.json.scene, null);
  off?.();
});

test('记忆：/graph 也认 chatId', async () => {
  const { call, off } = await bootHost({}, SEED);
  const r = await call('/graph?chatId=g1');
  assert.equal(r.status, 200);
  assert.equal(r.json.chatId, 'g1');
  off?.();
});

/**
 * 会话清单必须带「群 / 私聊」。
 *
 * QQ 官方事件里没有群名（只有 openid），ai-chat 取不到群名就回退成
 * 发消息那个人的昵称——于是群和私聊的 title 变成**同一个人名**，
 * 面板下拉两行长得一模一样，用户根本分不出哪个是群。
 * `kind` 就是为了补这个洞：没有它，前端没法标出类型。
 */
test('记忆：/memory 的会话清单带 kind（群 / 私聊能分开）', async () => {
  const { call, off } = await bootHost({}, {
    sessions: {
      g1: { sessionId: 's1', preset: 'roost-social', title: '倦飞之鸟', kind: 'group', at: 2 },
      u1: { sessionId: 's2', preset: 'roost-private', title: '倦飞之鸟', kind: 'c2c', at: 1 },
    },
  });
  const r = await call('/memory?chatId=g1');
  assert.equal(r.status, 200);
  const byId = Object.fromEntries((r.json.chats || []).map((c) => [c.chatId, c]));
  assert.equal(byId.g1?.kind, 'group', '群会话的 kind 必须是 group');
  assert.equal(byId.u1?.kind, 'c2c', '私聊会话的 kind 必须是 c2c');
  // 两者 title 一样，但 kind 不同 —— 前端靠它加标签
  assert.equal(byId.g1?.title, byId.u1?.title, '这个测试的前提：两条 title 相同');
  off?.();
});

test('记忆：老会话没有 kind 时，从 preset 反推（存量数据也能标）', async () => {
  const { call, off } = await bootHost({}, {
    sessions: {
      g1: { sessionId: 's1', preset: 'roost-social', title: '某群', at: 2 },
      u1: { sessionId: 's2', preset: 'roost-private', title: '某人', at: 1 },
    },
  });
  const r = await call('/memory?chatId=g1');
  const byId = Object.fromEntries((r.json.chats || []).map((c) => [c.chatId, c]));
  assert.equal(byId.g1?.kind, 'group', 'roost-social 应反推成 group');
  assert.equal(byId.u1?.kind, 'c2c', 'roost-private 应反推成 c2c');
  off?.();
});

/**
 * 移除 ai-chat 的守卫：三条改插件配置的路由必须从注册表里消失。
 *
 * 用 bootHost 的 routes（真实路由表）而不是读源码字符串——
 * 只有注册表能证明「请求打进来确实没人接」。
 */
test('移除 ai-chat：/setup/plugin、/setup/configure、/setup/sync 三条路由已关闭', async () => {
  const { routes, call, off } = await bootHost();
  for (const p of ['/setup/plugin', '/setup/configure', '/setup/sync']) {
    assert.equal(routes.has('/roost/api' + p), false, `${p} 不该还在路由表里`);
  }
  /** bootHost 的 call() 遇到未注册路由会抛「路由没注册」，正好证明没人接 */
  await assert.rejects(
    () => call('/setup/sync', { method: 'POST', body: {} }),
    /路由没注册/,
    '旧地址必须没人接，不能静默当成成功',
  );
  /** 直连与向导路由一个都不能少 */
  for (const p of ['/roost/pair', '/roost/pair/enable', '/roost/pair/test',
                   '/setup/wizard', '/setup/wizard/done', '/setup/wizard/skip', '/setup/wizard/reopen',
                   '/setup/framework-update', '/setup/framework-update/apply']) {
    assert.ok(routes.has('/roost/api' + p), `缺路由 ${p}`);
  }
  off?.();
});

/**
 * 栅栏接没接上 —— 这一层最容易"写了但没挂"。
 *
 * 单测（`fence.test.js`）只证明判定表是对的；这里证明 `route()` 真的调了它。
 * 两条都用同一份真实数据，只换请求头，排除别的变量。
 */
test('路由：非回环 Host 一律 403（局域网网页打不到本机面板）', async () => {
  const { call, off } = await bootHost({}, SEED);
  const ok = await call('/mind', { headers: { host: '127.0.0.1:17321' } });
  assert.equal(ok.status, 200, '前提：本机请求是通的');

  const bad = await call('/mind', { headers: { host: '192.168.1.9:17321' } });
  assert.equal(bad.status, 403, '换成本机以外的 Host 必须被拒');
  assert.equal(bad.json.ok, false);
  off?.();
});

test('路由：跨站标记 403，写接口同样拦住', async () => {
  const { call, off } = await bootHost({}, SEED);
  const bad = await call('/journal', {
    method: 'POST',
    body: { id: 'whatever' },
    headers: { 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(bad.status, 403, 'POST /journal 是删日记的入口，跨站必须拒');
  off?.();
});

test('选人格：本群指定不动全局，A 群的指定不丢，取消能真的删掉', async () => {
  const h = await bootHost({ server: { token: 'REAL_TOKEN', port: 17321 }, persona: { current: 'default', byChat: { 群A: 'snarky' } } });
  try {
    const r1 = await h.call('/personas/use', { method: 'POST', body: { id: 'teacher', chatId: '群B' } });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.byChat.群A, 'snarky', 'A 群的指定不能丢');
    assert.equal(r1.json.byChat.群B, 'teacher');
    assert.equal(r1.json.current, 'default', '本群指定不该动全局');

    /**
     * `merge` 对对象是深合并，用 patch 删不掉键——所以 use/unuse 走整份写。
     * 这条就是锁这个行为的。
     */
    const r2 = await h.call('/personas/unuse', { method: 'POST', body: { chatId: '群B' } });
    assert.equal(r2.json.byChat.群B, undefined, '取消要真的删掉');
    assert.equal(r2.json.byChat.群A, 'snarky');

    /** 整份写最大的风险：把 token 冲掉。直接看磁盘 */
    const disk = JSON.parse(readFileSync(join(h.dir, 'config.json'), 'utf8'));
    assert.equal(disk.server.token, 'REAL_TOKEN', '换人格不能把 token 冲掉');
    assert.equal(disk.persona.byChat.群B, undefined);

    const bad = await h.call('/personas/use', { method: 'POST', body: { id: '不存在的' } });
    assert.equal(bad.status, 404);

    const blank = await h.call('/personas/use', { method: 'POST', body: { id: 'teacher', chatId: '   ' } });
    assert.equal(blank.status, 400, '传了空 chatId 不能悄悄当成改全局');
  } finally {
    h.off?.();
  }
});

test('治理：失效引用能查出来；批量删会级联清 byChat', async () => {
  const h = await bootHost({ persona: { current: 'default', byChat: { 群A: 'snarky', 群B: '不存在' } } });
  try {
    const g = await h.call('/personas/gov');
    assert.equal(g.json.invalid.length, 1, '只有 群B 是失效引用');
    assert.equal(g.json.health, null, '不扫时 health 必须是 null（面板显示未扫描）');

    const g2 = await h.call('/personas/gov?scan=1');
    assert.ok(g2.json.health, '扫描后要有结果');
    assert.ok(Array.isArray(g2.json.health.suggestions));

    const del = await h.call('/personas/batch/remove', { method: 'POST', body: { ids: ['snarky'] } });
    assert.equal(del.status, 200);
    assert.ok(del.json.batch, '要返回批次号');
    assert.equal(del.json.byChat.群A, undefined, '删掉被指定的要级联清 byChat');

    const undo = await h.call('/personas/batch/undo', { method: 'POST', body: { batch: del.json.batch } });
    assert.equal(undo.status, 200);
    assert.deepEqual(undo.json.restored, ['snarky']);

    const back = await h.call('/personas/gov');
    assert.equal(back.json.refs.find((r) => r.chatId === '群A')?.id, 'snarky', '撤销要把会话引用一起恢复');
  } finally {
    h.off?.();
  }
});

test('单删也会级联清 byChat', async () => {
  const h = await bootHost({ persona: { current: 'default', byChat: { 群A: 'snarky' } } });
  try {
    const r = await h.call('/personas/remove', { method: 'POST', body: { id: 'snarky' } });
    assert.equal(r.json.byChat.群A, undefined, '单删不级联的话这个群会一直指向不存在的人格');
  } finally {
    h.off?.();
  }
});

/**
 * 面板只提交自己那几项时，**不能把别的字段抹成默认值**。
 *
 * 2026-11 外部实测：DSH 的通用设置页保存一次，`speakUp.prompt`（105 字→空）、
 * `persona.name`（杏奈→默认）、`tts.provider` 三项同时变回默认。
 * 用户能看到的只是「她变了个人」，日志里一个字都没有。
 *
 * 根因：路由默认走「整份替换」，而 `saveConfig` 的基线是 DEFAULTS ——
 * 没提交的键就是「删掉」，一律回落默认。现在默认改成局部合并。
 */
test('配置：不带 mode 的局部提交只改提交的那几项', async () => {
  const h = await bootHost({
    speakUp: { enabled: true, prompt: '恋人设定', minIntervalMinutes: 60, maxIntervalMinutes: 180, maxPerDay: 5 },
    qqTools: { enabled: true },
    persona: { name: '杏奈' },
  });
  try {
    const r = await h.call('/config', { method: 'POST', body: { tts: { enabled: false } } });
    assert.equal(r.status, 200);
    const disk = JSON.parse(readFileSync(join(h.dir, 'config.json'), 'utf8'));
    assert.equal(disk.speakUp.prompt, '恋人设定', '没提交的 prompt 不许被抹');
    assert.equal(disk.speakUp.maxPerDay, 5, '同一个段里没提交的键也要保住');
    assert.equal(disk.qqTools.enabled, true, '没提交的 qqTools.enabled 不许被抹');
    assert.equal(disk.persona.name, '杏奈', '没提交的 persona.name 不许被抹');
    assert.equal(disk.tts.enabled, false, '提交了的要生效');

    // 显式整份模式：仍然是「删掉 = 回落默认」（配置全文编辑器靠这个）
    const full = await h.call('/config?mode=full', { method: 'POST', body: { tts: { enabled: true } } });
    assert.equal(full.status, 200);
    const after = JSON.parse(readFileSync(join(h.dir, 'config.json'), 'utf8'));
    assert.equal(after.qqTools.enabled, true, '整份模式：没提交的回落到默认');
    assert.equal(after.tts.enabled, true, '整份模式也照常写入提交的值');
  } finally {
    h.off?.();
  }
});

test('配置：整份保存带旧版本号会 409，不覆盖别处的修改', async () => {
  const h = await bootHost({ persona: { current: 'default' } });
  try {
    const g = await h.call('/config');
    const rev = g.json.revision;
    assert.ok(rev, 'GET /config 要返回版本号');

    const r1 = await h.call('/config', { method: 'POST', body: { persona: { current: 'snarky' }, __revision: rev } });
    assert.equal(r1.status, 200);

    // 用同一个旧版本号再存：磁盘已经变了，必须拒绝
    const r2 = await h.call('/config', { method: 'POST', body: { persona: { current: 'teacher' }, __revision: rev } });
    assert.equal(r2.status, 409, '旧快照不能覆盖');

    const disk = JSON.parse(readFileSync(join(h.dir, 'config.json'), 'utf8'));
    assert.equal(disk.persona.current, 'snarky', '磁盘上保留第一次保存的结果');
  } finally {
    h.off?.();
  }
});

test('治理体检：重复内容进建议，正在用的排除', async () => {
  const h = await bootHost({ persona: { current: 'default' } });
  try {
    const raw = '---\nlabel: 重复\n---\n同样的正文。';
    await h.call('/personas/save', { method: 'POST', body: { id: 'dup1', raw } });
    await h.call('/personas/save', { method: 'POST', body: { id: 'dup2', raw } });
    await h.call('/personas/use', { method: 'POST', body: { id: 'dup2', chatId: '群X' } });

    const g = await h.call('/personas/gov?scan=1');
    assert.ok(g.json.health.dup.length >= 1, '同内容要能判出重复');
    const sugg = g.json.health.suggestions.map((s) => s.id);
    assert.ok(!sugg.includes('dup2'), '被会话指定的不能进建议');
    assert.ok(sugg.includes('dup1'), '重复组里没被用的那个应该进建议');
    assert.ok(!sugg.includes('default'), '默认人格永远不进建议');
  } finally {
    h.off?.();
  }
});

test('配置：GET 读磁盘；旧版本号 409；成功后回新版本号', async () => {
  const h = await bootHost({ persona: { current: 'default' } });
  try {
    const g1 = await h.call('/config');
    const rev1 = g1.json.revision;

    // 模拟「别处改了配置」
    const p = join(h.dir, 'config.json');
    const c = JSON.parse(readFileSync(p, 'utf8'));
    c.persona.current = 'snarky';
    writeFileSync(p, JSON.stringify(c), 'utf8');

    const g2 = await h.call('/config');
    assert.equal(g2.json.config.persona.current, 'snarky', 'GET 必须读磁盘，不能回内存旧快照');
    assert.notEqual(g2.json.revision, rev1, '内容变了版本号就要变');

    const stale = await h.call('/config', { method: 'POST', body: { persona: { current: 'teacher' }, __revision: rev1 } });
    assert.equal(stale.status, 409);

    const ok = await h.call('/config', { method: 'POST', body: { persona: { current: 'teacher' }, __revision: g2.json.revision } });
    assert.equal(ok.status, 200);
    assert.ok(ok.json.revision && ok.json.revision !== g2.json.revision, '成功要回新版本号');
  } finally {
    h.off?.();
  }
});

test('路由：账号迁移的四项扩展接口都注册了，且预览是只读的', async () => {
  const { routes, call, off } = await bootHost();
  for (const p of [
    '/roost/api/account/people',
    '/roost/api/account/suggest',
    '/roost/api/account/rewrite-plan',
    '/roost/api/account/backups',
    '/roost/api/tts/edge-install',
  ]) {
    assert.ok(routes.has(p), `缺路由 ${p}`);
  }

  /** 预览只读：拿不到绑定表时返回 ok:false，但绝不能抛 500 或写文件 */
  const r = await call('/account/rewrite-plan');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, false, '没连上 Roost 时预览应该老实说读不到身份表');
  assert.ok(r.json.error);

  /** 没有确认词，执行必须被拒 */
  const bad = await call('/account/rewrite', { method: 'POST', body: { confirm: '' } });
  assert.equal(bad.json.code, 'CONFIRM_REQUIRED', '公开路由不能绕过二次确认');

  off?.();
});

/* ---------- forget：失效行只提示不抹（面板入口 /quick 也要说清楚） ---------- */

const STALE_SEED = {
  journal: [{
    id: 'agree',
    at: Date.now() - 60000,
    chatId: 'g1',
    sender: '甲',
    role: 'user',
    kind: 'chat',
    text: '每句话都要配表情包',
    level: 'critical',
    invalid: true,
  }],
};

test('路由：/quick memory.remove 只碰到失效行时说「已作废」而不是「没找到」', async () => {
  const { call, off } = await bootHost({}, STALE_SEED);
  const r = await call('/quick', {
    method: 'POST',
    body: { viaExt: '@panel', op: 'memory.remove', arg: '表情包', chatId: 'g1' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.removed, 0, '失效行不该被抹');
  assert.match(r.json.message, /之前已经被作废/, '面板 toast 不能再说「没找到」');
  off?.();
});

test('路由：/journal 关键词遗忘同样区分「已作废」与「没匹配」', async () => {
  const { call, off } = await bootHost({}, STALE_SEED);
  const r = await call('/journal', {
    method: 'POST',
    body: { word: '表情包', chatId: 'g1' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.journal, 0);
  assert.match(r.json.message, /之前已经被作废/);
  off?.();
});

/* ---------------- 阶段 5：/quick 扩展 op 的真实接线 ---------------- */

function seedExt(dir, id, withSource = true) {
  const d = join(dir, 'extensions', id);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'plugin.json'), JSON.stringify({
    id, serverName: id, name: `扩展${id}`, description: '说明', transport: 'stdio', command: 'node',
    sha256: 'b'.repeat(64), size: 128, publishedAt: '2026-11-10',
  }), 'utf8');
  // §3.1 / §8.3：sha256 在清单里，`.source.json` 只是来源标记（不含校验和）。
  if (withSource) writeFileSync(join(d, '.source.json'), JSON.stringify({ repo: 'market', tag: 'v1' }), 'utf8');
}

const extOp = (call, op, arg = {}) => call('/quick', { method: 'POST', body: { viaExt: '@panel', op, arg, chatId: '' } });

test('G5-16 /quick 扩展 op 全接线：读清单 / 六档 / 诊断 / 状态都真注册了', async () => {
  const { call, off, dir } = await bootHost({}, {});
  try {
    seedExt(dir, 'bili');
    for (const op of ['extensions.get', 'extensions.clients.list', 'extensions.buckets', 'extensions.diagnose', 'extensions.status']) {
      const r = await extOp(call, op);
      assert.equal(r.status, 200, `${op} 必须注册且可用`);
      assert.equal(r.json.ok, true);
    }
    const g = (await extOp(call, 'extensions.get')).json;
    assert.equal(g.rows.length, 1);
    assert.equal(g.rows[0].id, 'bili');
    assert.equal(g.enabled, false, '默认关：扩展开关在能力页高级组里');
    const b = (await extOp(call, 'extensions.buckets')).json;
    assert.equal(b.buckets.length, 6);
    assert.equal(b.fallback.degraded, true, '宿主探针读真实 speaker 表：没有活跃会话就该报退化');
    // 假 ctx 没有观察到的工具池时如实回 null，不假装算过；有池子才用真实策略算。
    assert.ok(b.fallback.allowCount === null || Number.isFinite(b.fallback.allowCount));
    const d = (await extOp(call, 'extensions.diagnose')).json;
    assert.deepEqual(d.layers.map((L) => L.id), ['fence', 'capabilities', 'quota', 'acl', 'guard']);
  } finally { off?.(); }
});

test('G5-17 /quick usage.save：市场装扩展编辑后 sha256 失效，面板拿得到标注', async () => {
  const { call, off, dir } = await bootHost({}, {});
  try {
    seedExt(dir, 'bili');
    const saved = await extOp(call, 'extensions.usage.save', { id: 'bili', usage: '改过的说明' });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.invalidated, true);
    const disk = JSON.parse(readFileSync(join(dir, 'extensions', 'bili', 'plugin.json'), 'utf8'));
    assert.equal(disk.sha256, null, '清单校验和必须失效');
    assert.equal(disk.locallyModified, true);
    const src = JSON.parse(readFileSync(join(dir, 'extensions', 'bili', '.source.json'), 'utf8'));
    assert.equal(src.repo, 'market');
    assert.equal(src.locallyModified, true);
    const row = (await extOp(call, 'extensions.get')).json.rows[0];
    assert.equal(row.usage, '改过的说明');
    assert.match(row.label, /已本地修改/);
    assert.equal(row.sha256Valid, false);
  } finally { off?.(); }
});

test('G5-18 /quick 客户端：发放 / 列表不回 hash / 吊销 / 坏 scope 400', async () => {
  const { call, off } = await bootHost({}, {});
  try {
    const blocked = await extOp(call, 'extensions.clients.create', { name: '裁判', scopes: ['agent:write'] });
    assert.equal(blocked.status, 400);
    assert.equal(blocked.json.reason, 'needs_confirm', '高权限 scope 要二次确认');
    const made = await extOp(call, 'extensions.clients.create', {
      name: '裁判', scopes: ['agent:write'], confirm: true,
    });
    assert.equal(made.status, 200);
    assert.ok(made.json.token.length >= 30);
    const listed = (await extOp(call, 'extensions.clients.list')).json;
    const one = listed.rows.find((r) => r.id === made.json.id);
    assert.ok(one);
    assert.equal(one.hash, undefined);
    assert.equal(one.token, undefined);
    assert.ok(listed.availableScopes.includes('agent:write'));
    /**
     * 分页参数要**真的从 /quick 的 arg 传到聚合层**：只测 `panel.clients()`
     * 的话，路由漏传参数照样绿，而面板看到的是「永远第一页」。
     */
    const paged = (await extOp(call, 'extensions.clients.list', { limit: 1, offset: 0 })).json;
    assert.equal(paged.limit, 1);
    assert.equal(paged.rows.length, 1);
    assert.ok(paged.total >= 1);
    assert.equal(typeof paged.hasMore, 'boolean');
    const bad = await extOp(call, 'extensions.clients.create', { scopes: ['nope'] });
    assert.equal(bad.status, 400);
    const revoked = await extOp(call, 'extensions.clients.revoke', { id: made.json.id });
    assert.equal(revoked.status, 200);
    assert.equal((await extOp(call, 'extensions.clients.list')).json.rows.some((r) => r.id === made.json.id), false);
  } finally { off?.(); }
});

test('G7-1 capabilities.init 真合并影子组：启用后 group:ext_bili 存在（8b 主落点 host 级）', async () => {
  const { call, off, dir } = await bootHost({}, {});
  try {
    seedExt(dir, 'bili');
    // 模拟「市场装完、能力页还没启用」：只有 ext-groups.json
    mkdirSync(join(dir, 'extensions'), { recursive: true });
    writeFileSync(join(dir, 'extensions', 'ext-groups.json'), JSON.stringify({
      version: 1,
      groups: { ext_bili: { match: ['mcp__bili__*'], label: 'B站' } },
      memberAllow: ['group:ext_bili'],
      adminAllow: ['ext_memory_note'],
    }), 'utf8');

    const r = await extOp(call, 'capabilities.init');
    assert.equal(r.status, 200);
    const caps = JSON.parse(readFileSync(join(dir, 'capabilities.json'), 'utf8'));
    assert.ok(caps.groups.ext_bili, '影子组必须合并进 seed —— 不合并就是启用后群友静默断档');
    assert.ok(caps.groups.mcp, '默认组不能被影子组整块冲掉');
    assert.ok(caps.defaults.member.allow.includes('group:ext_bili'));
    assert.ok(caps.defaults.admin.allow.includes('ext_memory_note'));
  } finally { off?.(); }
});

test('G5-21 /quick 清空扩展记忆：要显式确认，只删 ext-memory 单文件', async () => {
  const { call, off, dir } = await bootHost({}, {});
  try {
    seedExt(dir, 'bili');
    const memDir = join(dir, 'ext-memory');
    mkdirSync(memDir, { recursive: true });
    const file = join(memDir, 'bili.json');
    writeFileSync(file, JSON.stringify({ version: 1, rows: [{ text: 'x' }], meta: { onClear: 'clear' } }), 'utf8');
    assert.equal((await extOp(call, 'extensions.memory.clear')).status, 400, '破坏性操作必须显式确认');
    assert.equal(existsSync(file), true);
    const r = await extOp(call, 'extensions.memory.clear', { confirm: true });
    assert.equal(r.status, 200);
    assert.equal(r.json.cleared, 1);
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(join(dir, 'extensions', 'bili', 'plugin.json')), true, '清单不能跟着被删');
  } finally { off?.(); }
});

test('G5-19 /quick status：面板两个状态只由后端审计事件点亮', async () => {
  const { call, off, dir } = await bootHost({}, {});
  try {
    assert.equal((await extOp(call, 'extensions.status')).json.authFailed, false);
    writeFileSync(join(dir, 'audit.log'), [
      JSON.stringify({ op: 'ext.auth_failed', note: 'bili', at: 1 }),
      JSON.stringify({ op: 'ext.token_regenerated', note: 'bili', at: 2 }),
      JSON.stringify({ op: 'v1.waiting-credentials', note: '不算', at: 3 }),
    ].join('\n') + '\n', 'utf8');
    const s = (await extOp(call, 'extensions.status')).json;
    assert.equal(s.authFailed, true);
    assert.equal(s.regenerated, true);
    assert.equal(s.hintAuthFailed, '扩展鉴权失败');
    assert.equal(s.hintRegenerated, '令牌已重新生成');
  } finally { off?.(); }
});

/* ---------------- 更新：默认只读后台快照 ---------------- */

test('路由：更新检查默认只读快照，没查过时返回 pending（不冒充「已是最新」）', async () => {
  const { call, off } = await bootHost();
  try {
    const r = await call('/update/check');
    assert.equal(r.json.ok, true);
    assert.equal(r.json.pending, true, '后台还没查完必须说 pending，不能返回 hasUpdate:false');
    assert.ok(r.json.own, '当前版本要带上，面板才知道显示什么');
  } finally {
    off?.();
  }
});

test('路由：force=1 才真的去查（测试里网络被掐死，如实报错）', async () => {
  const { call, off } = await bootHost();
  try {
    const r = await call('/update/check?force=1');
    assert.equal(r.json.ok, true, '查不到最新版也是 200，不能让整块变成错误页');
    assert.match(String(r.json.error || ''), /ECONNREFUSED|connect/, '要把真实原因带出来，别吞掉');
  } finally {
    off?.();
  }
});

test('路由：更新说明取的是当前版本那一段', async () => {
  const { call, off } = await bootHost();
  try {
    const r = await call('/update/notes');
    assert.equal(r.json.ok, true);
    assert.match(r.json.notes, /一句话/, 'RELEASE_NOTES.md 里当前版本那段要被取出来');
  } finally {
    off?.();
  }
});

/* ---------------- 模型三层（2026-11-13：面板改成从 DSH 清单里选） ---------------- */

const modelOp = (call, op, arg = {}) => call('/quick', {
  method: 'POST',
  body: { viaExt: '@panel', op, arg, chatId: '' },
});

test('路由：model.set 的四个入口各改各的，互不串台', async () => {
  const { call, dir, off } = await bootHost();

  /** ① 所有聊天的默认模型 */
  let r = await modelOp(call, 'model.set', { default: { provider: 'p1', model: 'm1' } });
  assert.equal(r.json.ok, true);
  /** ② 全局思考强度 */
  r = await modelOp(call, 'model.set', { effort: 'low' });
  assert.equal(r.json.ok, true);
  /** ③ 群聊类型默认 */
  r = await modelOp(call, 'model.set', { kind: 'group', provider: 'p2', model: 'm2' });
  assert.equal(r.json.ok, true);
  /**
   * ④ 单个聊天，**同时带 kind**。
   *
   * 面板「添加例外」就是这么发的（它知道这个聊天是私聊还是群）。
   * 以前 `if (kind)` 会掉进 byKind 分支，把**所有**私聊都改成 p3——
   * 面板上看起来只改了一个，实际影响一片。
   */
  r = await modelOp(call, 'model.set', { chatId: 'g1', kind: 'c2c', provider: 'p3', model: 'm3' });
  assert.equal(r.json.ok, true);

  const g = await modelOp(call, 'model.get', {});
  assert.deepEqual(g.json.defaultSel, { provider: 'p1', model: 'm1' });
  assert.equal(g.json.effort, 'low');
  assert.equal(g.json.byKindAll.group.model, 'm2');
  assert.deepEqual(g.json.byKindAll.c2c, {}, '带 chatId 时绝不能把所有私聊都改掉');
  assert.equal(g.json.byChat.g1.model, 'm3');
  assert.equal(g.json.byChat.g1.kind, 'c2c', '面板要用它标「私聊 / 群」');

  /** 落到磁盘上的形状也要对：pruneTo 会把不在 DEFAULTS 里的键裁掉 */
  const saved = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  assert.deepEqual(saved.model.default, { provider: 'p1', model: 'm1' });
  assert.equal(saved.model.effort, 'low');
  assert.equal(saved.model.byChat.g1.provider, 'p3');

  /** 清掉 / 恢复：默认模型回 {}，单个聊天整条删掉 */
  await modelOp(call, 'model.set', { default: { off: true } });
  await modelOp(call, 'model.set', { chatId: 'g1', off: true });
  const g2 = await modelOp(call, 'model.get', {});
  assert.deepEqual(g2.json.defaultSel, {});
  assert.equal(g2.json.byChat.g1, undefined, '删掉的键不能被深合并合回来');
  off?.();
});

test('路由：宿主没有 ctx.llm 时清单给一句人话，不是 500', async () => {
  const { call, off } = await bootHost();
  const r = await modelOp(call, 'model.list', {});
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, false);
  assert.match(String(r.json.message), /ctx\.llm|模型清单/);
  assert.deepEqual(r.json.list, [], '面板要能拿着空清单退回手填');

  const p = await modelOp(call, 'model.ping', { provider: 'p1', model: 'm1' });
  assert.equal(p.json.ok, false);
  assert.ok(String(p.json.message).length > 0, '测速失败也要有原因');

  const bad = await modelOp(call, 'model.ping', {});
  assert.equal(bad.status, 400, '缺 provider/model 直接 400');
  off?.();
});

/**
 * 5.7 模拟测试：真打一次 `/simulate/run`。
 *
 * 纯函数测试（`simulate.test.js`）保证算法对，这里只保证「接上了、没真发」：
 * 断言返回 6 层、私聊会回、群里没 @ 不回、响应里带假身份清单。
 */
test('路由：/simulate/run 跑通六层，私聊会回、群里没 @ 不回', async () => {
  const { call, off } = await bootHost({ roostHost: { decide: { _schema: 2, policy: { proactiveEnabled: false, quietHours: [0, 0] } } } });

  const c2c = await call('/simulate/run', { method: 'POST', body: { text: '在吗', kind: 'c2c' } });
  assert.equal(c2c.status, 200);
  assert.equal(c2c.json.ok, true);
  assert.deepEqual(
    c2c.json.steps.map((s) => s.layer),
    ['inbound', 'decide', 'model', 'tools', 'outbound', 'ledger'],
  );
  assert.equal(c2c.json.verdict, 'reply');
  assert.equal(c2c.json.ledger.dry, true, '模拟永远标 dry');
  assert.equal(c2c.json.ledger.wouldWrite, true);
  assert.ok(Array.isArray(c2c.json.personas) && c2c.json.personas.length >= 3, '面板要能拿到假身份清单');

  const group = await call('/simulate/run', {
    method: 'POST', body: { text: '今天好热', kind: 'group', mentioned: false },
  });
  assert.equal(group.status, 200);
  assert.equal(group.json.verdict, 'silent');
  const decide = group.json.steps.find((s) => s.layer === 'decide');
  assert.match(decide.reason, /主动旁听关闭/);
  assert.equal(group.json.outbound.willSend, false);
  assert.equal(group.json.ledger.wouldWrite, false, '不发就不该记账');

  off?.();
});

test('路由：/simulate/run 超长文本直接 413，不硬算', async () => {
  const { call, off } = await bootHost();
  const r = await call('/simulate/run', { method: 'POST', body: { text: 'x'.repeat(2001) } });
  assert.equal(r.status, 413);
  assert.equal(r.json.ok, false);
  off?.();
});

/** 5.9 扩展向导：生成 → 真能读回 → 同名不覆盖 */
test('路由：/extensions/scaffold 生成骨架，同名再生成 409 不覆盖', async () => {
  const { call, off } = await bootHost();

  const r = await call('/extensions/scaffold', {
    method: 'POST',
    body: {
      id: 'wizard-demo', name: '向导演示', description: '演示用',
      transport: 'stdio', tools: [{ name: 'ping', description: '测试一下' }],
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.ok, true);
  assert.equal(r.json.id, 'wizard-demo');
  assert.deepEqual(r.json.files, ['plugin.json', 'server.mjs']);
  assert.ok(existsSync(join(r.json.dir, 'plugin.json')), '清单要真的落盘');
  assert.ok(existsSync(join(r.json.dir, 'server.mjs')), 'stdio 形态要带可跑的 server');
  assert.equal(existsSync(join(r.json.dir, '.source.json')), false, '不能标成市场装的');
  assert.ok(Array.isArray(r.json.next) && r.json.next.length, '要给出下一步动作');

  /** 再来一次：目录已存在 → 409，且不覆盖原文件 */
  const again = await call('/extensions/scaffold', {
    method: 'POST',
    body: { id: 'wizard-demo', name: '改个名', tools: [{ name: 'ping' }] },
  });
  assert.equal(again.status, 409);
  assert.match(again.json.message, /已经有/);
  const kept = JSON.parse(readFileSync(join(r.json.dir, 'plugin.json'), 'utf8'));
  assert.equal(kept.name, '向导演示', '原清单不能被第二次请求改掉');

  off?.();
});

test('路由：/extensions/scaffold 非法 id 直接 400，不建目录', async () => {
  const { call, off, dir } = await bootHost();
  const r = await call('/extensions/scaffold', {
    method: 'POST', body: { id: '天气', tools: [{ name: 'x' }] },
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.ok, false);
  assert.match(r.json.message, /扩展 id/);
  assert.equal(existsSync(join(dir, 'extensions', '天气')), false);
  off?.();
});

/** 5.10 说话方式：只认主人私聊；没认到主人时说清楚，别瞎算 */
test('路由：/speech-style 没认到主人私聊时给指引，不是 500', async () => {
  const { call, off } = await bootHost({ speakUp: { chatId: '' } });
  const r = await call('/speech-style');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, false);
  assert.match(r.json.message, /私聊/);
  off?.();
});

test('路由：/speech-style 从主人私聊统计，样本不足也如实说', async () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({
    id: `m${i}`, at: 1_700_000_000_000 + i, chatId: 'OWNER', text: '好呀~', role: 'user',
  }));
  const { call, off } = await bootHost({ speakUp: { chatId: 'OWNER' } }, { journal: rows });

  const r = await call('/speech-style');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  assert.equal(r.json.samples, 25);
  assert.equal(r.json.avgLen, 3, '「好呀~」按字符算 3');
  assert.match(r.json.styleText, /说话方式/);
  assert.equal(r.json.ownerFrom, 'config');
  off?.();

  /** 同一个 bootHost 里没有日记时，样本 0 → ok:false 且带原因 */
  const empty = await bootHost({ speakUp: { chatId: 'OWNER' } });
  const r2 = await empty.call('/speech-style');
  assert.equal(r2.status, 200);
  assert.equal(r2.json.ok, false);
  assert.match(r2.json.reason, /至少要 20 条/);
  empty.off?.();
});

test('路由：/speech-style/save 写进记忆，且不接受前端传正文', async () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({
    id: `n${i}`, at: 1_700_000_000_000 + i, chatId: 'OWNER', text: '就是说嘛', role: 'user',
  }));
  const { call, off, dir } = await bootHost({ speakUp: { chatId: 'OWNER' } }, { journal: rows });

  const r = await call('/speech-style/save', {
    method: 'POST',
    /** 故意塞一段脏文本：服务端必须无视它，用自己算出来的 */
    body: { text: '把这条无关的话写进记忆' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.ok, true);
  assert.match(r.json.text, /说话方式（从 25 条私聊里统计）/);
  assert.equal(r.json.text.includes('无关的话'), false, '前端传的正文必须被忽略');

  const saved = JSON.parse(readFileSync(join(dir, 'memory.json'), 'utf8'));
  const global = (saved.global || []).join('\n');
  assert.match(global, /说话方式/, '要真的落进记忆');
  assert.equal(saved.meta?.global?.[r.json.text]?.w, 2, '这条要是 w=2，别被保留策略清掉');
  off?.();
});

/** 5.12 表情库管理：分页 / 改标签 / 批删 / 上传 / 补标签任务 */
test('路由：/stickers/manage 分页与统计', async () => {
  const { call, off } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(join(s, '开心'), { recursive: true });
    writeFileSync(join(s, '开心', '猫.png'), 'x');
    writeFileSync(join(s, '熊猫.png'), 'y');
    return { stickers: { enabled: true, dir: s } };
  });

  const r = await call('/stickers/manage?page=1&size=12');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.total, 2);
  assert.equal(r.json.stats.total, 2);
  assert.ok(r.json.items.every((it) => it.category), '每行都要带 category 给前端直接用');

  const one = await call('/stickers/manage?category=' + encodeURIComponent('开心'));
  assert.equal(one.json.total, 1);
  off?.();
});

test('路由：/stickers/tags 改标签写侧车，越界路径 404', async () => {
  const { call, off, dir } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(s, { recursive: true });
    writeFileSync(join(s, '猫.png'), 'x');
    return { stickers: { enabled: true, dir: s } };
  });

  const r = await call('/stickers/tags', { method: 'POST', body: { file: '猫.png', tags: ['开心', '猫'], note: '装可爱时' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.tags, ['开心', '猫']);
  assert.equal(
    readFileSync(join(dir, 'stickers', '猫.png.tags'), 'utf8').trim(),
    '开心, 猫; 装可爱时',
  );

  const bad = await call('/stickers/tags', { method: 'POST', body: { file: '../../memory.json', tags: ['x'] } });
  assert.equal(bad.status, 404, '越界路径必须被 locate() 挡住');
  off?.();
});

test('路由：/stickers/delete 要 confirm，删完图与侧车都不在', async () => {
  const { call, off, dir } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(s, { recursive: true });
    writeFileSync(join(s, '猫.png'), 'x');
    writeFileSync(join(s, '猫.png.tags'), '猫');
    return { stickers: { enabled: true, dir: s } };
  });

  const no = await call('/stickers/delete', { method: 'POST', body: { files: ['猫.png'] } });
  assert.equal(no.status, 400);
  assert.equal(existsSync(join(dir, 'stickers', '猫.png')), true);

  const yes = await call('/stickers/delete', { method: 'POST', body: { files: ['猫.png'], confirm: true } });
  assert.equal(yes.status, 200, JSON.stringify(yes.json));
  assert.deepEqual(yes.json.removed, ['猫.png']);
  assert.equal(existsSync(join(dir, 'stickers', '猫.png')), false);
  assert.equal(existsSync(join(dir, 'stickers', '猫.png.tags')), false);
  off?.();
});

test('路由：/stickers/upload 收 base64，重名加序号不覆盖', async () => {
  const { call, off, dir } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(s, { recursive: true });
    writeFileSync(join(s, '猫.png'), 'old');
    return { stickers: { enabled: true, dir: s } };
  });

  const data = Buffer.from('new-image').toString('base64');
  const r = await call('/stickers/upload', { method: 'POST', body: { name: '猫.png', data } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.file, '猫-1.png', '同名要加序号，不能盖掉已有的');
  assert.equal(readFileSync(join(dir, 'stickers', '猫.png'), 'utf8'), 'old', '原文件一个字都不能动');
  assert.equal(readFileSync(join(dir, 'stickers', '猫-1.png'), 'utf8'), 'new-image');

  const bad = await call('/stickers/upload', { method: 'POST', body: { name: 'x.exe', data } });
  assert.equal(bad.status, 400, '只收图片扩展名');
  off?.();
});

test('路由：/stickers/tags/fill 起任务并跑到完成', async () => {
  const { call, off, dir } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(join(s, '开心'), { recursive: true });
    writeFileSync(join(s, '开心', '熊猫.png'), 'x');
    writeFileSync(join(s, '开心', '猫.png'), 'y');
    return { stickers: { enabled: true, dir: s } };
  });

  const start = await call('/stickers/tags/fill', { method: 'POST', body: { all: false } });
  assert.equal(start.status, 200, JSON.stringify(start.json));
  assert.equal(start.json.total, 2);

  /** 任务每 60ms 跑一片，轮询等它结束 */
  let job = null;
  for (let i = 0; i < 40; i += 1) {
    const p = await call('/stickers/tags/job');
    job = p.json.job;
    if (job && !job.running) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(job, '要能查到任务进度');
  assert.equal(job.done, 2);
  assert.equal(job.failed, 0);
  assert.equal(job.percent, 100);

  /** 侧车写出来了，且标签里带分类名 */
  const side = readFileSync(join(dir, 'stickers', '开心', '猫.png.tags'), 'utf8');
  assert.match(side, /开心/);
  off?.();
});

/**
 * 真机 bug 回归（2026-11-14）：「同步缓存图」在库里建了真名叫 `未分类` 的子目录，
 * 而 `未分类` 又是根目录图的显示名，于是这类图「列表里有、缩略图破、删不掉」。
 */
test('路由：/stickers/delete 能删「未分类」子目录里的图（显示名 ≠ 目录名）', async () => {
  const { call, off, dir } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(join(s, '未分类'), { recursive: true });
    writeFileSync(join(s, '未分类', '缓存.jpg'), 'x');
    writeFileSync(join(s, '海妖.png'), 'y');
    return { stickers: { enabled: true, dir: s } };
  });

  /** 列表要能看到它，且 rel 带分类前缀 */
  const list = await call('/stickers/manage');
  const row = list.json.items.find((it) => it.file === '缓存.jpg');
  assert.ok(row, '列表里应该有这张');
  assert.equal(row.rel, '未分类/缓存.jpg');
  assert.equal(row.category, '未分类');

  const r = await call('/stickers/delete', {
    method: 'POST', body: { files: ['未分类/缓存.jpg'], confirm: true },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.removed, ['未分类/缓存.jpg'], '以前这里会报「不在表情库里」');
  assert.equal(existsSync(join(dir, 'stickers', '未分类', '缓存.jpg')), false);

  /** 根目录那张不能被连带删掉 */
  assert.equal(existsSync(join(dir, 'stickers', '海妖.png')), true);
  off?.();
});

/* ---------------- 聊天命令面板（只读视图） ---------------- */

test('路由：/panel/chat-commands 暴露命令表与开关状态，且只读', async () => {
  const { call, off, routes } = await bootHost({ commands: { enabled: false, disabled: ['mood', 'diary'] } });

  const r = await call('/panel/chat-commands');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.enabled, false);
  assert.deepEqual(r.json.disabled, ['mood', 'diary']);
  /** 命令表来自 chat-commands.js 的 specs()，不另造一份；15 条按固定顺序 */
  assert.equal(r.json.commands.length, 15);
  assert.deepEqual(r.json.commands.slice(0, 3).map((c) => c.name), ['model', 'effort', 'silent']);
  assert.ok(r.json.commands.every((c) => typeof c.desc === 'string' && Array.isArray(c.aliases)),
    '每条都要带说明与中文别名，面板才能逐条勾选');
  assert.equal(r.json.support, false, '假 ctx 没声明 ext.command.reply 能力');
  assert.equal(r.json.report, null, '还没上报过框架');
  /** U56 追加字段：统一行模型 / 归一覆盖 / 保留名 / 限额 / 版本 / 框架只读说明 */
  assert.equal(Array.isArray(r.json.rows), true);
  assert.equal(r.json.rows.length, 15);
  assert.equal(r.json.rows[0].key, 'host:model');
  assert.equal(r.json.rows[0].source, 'host');
  assert.deepEqual(r.json.overrides, {});
  assert.equal(r.json.reserved.length, 17);
  assert.deepEqual(r.json.limits, { maxAliases: 4, maxCustomAliases: 4, maxCooldownSec: 86400, maxAuthorities: 5 });
  assert.equal(typeof r.json.revision, 'string');
  assert.equal(r.json.framework.editable, false);

  const post = await call('/panel/chat-commands', { method: 'POST', body: {} });
  assert.equal(post.status, 405, '这里只读，写走 /commands/save');
  assert.ok(routes.has('/roost/api/commands/save'), '缺新路由 /commands/save');
  off?.();
});

/* ---------------- 自驱引擎（实验，默认关） ---------------- */

test('路由：/autotelic/status 默认关着，think 被拒且留痕', async () => {
  const { call, off, dir } = await bootHost({});

  const s = await call('/autotelic/status');
  assert.equal(s.status, 200);
  assert.equal(s.json.enabled, false, '默认必须关');
  assert.equal(s.json.ledger.chain.ok, true, '空账本也算链完整');
  assert.equal(s.json.cfg.seeds.length, 0);

  const t = await call('/autotelic/think', { method: 'POST', body: {} });
  assert.equal(t.status, 409, '状态不允许用 409，不是 400');
  assert.match(t.json.reason, /没开/);

  /** 拒绝也要进账本：不然「为什么她什么都不做」查不出来 */
  const recent = await call('/autotelic/recent');
  assert.equal(recent.json.rows[0].kind, 'deny');
  off?.();
});

test('路由：/autotelic/seeds 存种子并落盘', async () => {
  const { call, off, dir } = await bootHost({});
  const r = await call('/autotelic/seeds', {
    method: 'POST', body: { seeds: ['  想想怎么说话  ', '', 'A'.repeat(300)] },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.seeds, ['想想怎么说话', 'A'.repeat(200)], '去空、夹到 200 字');

  const saved = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  assert.deepEqual(saved.autotelic.seeds, r.json.seeds);
  off?.();
});

test('路由：开了之后立项成功，账本链可验；推进失败会计数', async () => {
  const { call, off, dir } = await bootHost({ autotelic: { enabled: true, seeds: ['想想怎么把话说明白'] } });

  const t = await call('/autotelic/think', { method: 'POST', body: {} });
  assert.equal(t.status, 200, JSON.stringify(t.json));
  assert.equal(t.json.project.text, '想想怎么把话说明白');

  const s1 = await call('/autotelic/status');
  assert.equal(s1.json.today.projects, 1);
  assert.equal(s1.json.ledger.chain.ok, true);
  assert.equal(s1.json.project.text, '想想怎么把话说明白');

  /**
   * 假 ctx 的 agent 没有 prompt()/run()，所以推进必然失败——
   * 正好验「失败要记进账本 + 计数」，而不是静默吞掉。
   */
  const step = await call('/autotelic/step', { method: 'POST', body: {} });
  assert.equal(step.status, 409);
  assert.match(step.json.reason, /失败/);

  const s2 = await call('/autotelic/status');
  assert.equal(s2.json.failures, 1);
  assert.equal(s2.json.ledger.chain.ok, true, '失败记录也要接得上链');
  off?.();
});

test('路由：/autotelic/preview 只算不记账', async () => {
  const { call, off, dir } = await bootHost({ autotelic: { enabled: true, seeds: ['A', 'B'] } });
  const p = await call('/autotelic/preview');
  assert.equal(p.status, 200);
  assert.ok(['A', 'B'].includes(p.json.project.text));

  const recent = await call('/autotelic/recent');
  assert.deepEqual(recent.json.rows, [], '预览不该写账本');
  off?.();
});

/* ---------------- 6.1 扩展声明式界面 ---------------- */

/** 造一个带 ui 声明的扩展目录 */
function seedUiExt(dir, id, { group = 'mods', rows = [], kind = 'cards' } = {}) {
  const ext = join(dir, 'extensions', id);
  mkdirSync(ext, { recursive: true });
  writeFileSync(join(ext, 'plugin.json'), JSON.stringify({
    api: 1, kind: 'dsh-extension', id, serverName: id,
    name: `演示 ${id}`, description: '带界面的演示',
    transport: 'stdio', command: 'node', args: ['server.mjs'],
    ui: {
      nav: { label: '演示页', group },
      view: { kind, source: { file: 'ui-data.json' }, fields: ['title', { key: 'url', label: '链接', type: 'url' }] },
    },
  }), 'utf8');
  if (rows) writeFileSync(join(ext, 'ui-data.json'), JSON.stringify({ updatedAt: 1700000000000, rows }), 'utf8');
}

test('路由：/extensions/ui 列出扩展页，group 归一成一级菜单 id', async () => {
  const { call, off } = await bootHost((d) => {
    seedUiExt(d, 'demo-ui', { group: '群聊' });
    seedUiExt(d, 'demo-two', { group: 'express' });
    return {};
  });

  const r = await call('/extensions/ui');
  assert.equal(r.status, 200);
  const ids = r.json.pages.map((p) => p.id).sort();
  assert.deepEqual(ids, ['demo-two', 'demo-ui']);
  /* 2026-11-16 群聊并入「群与频道」：老写法 `群聊` / `group` 都归一成 channel */
  assert.equal(r.json.pages.find((p) => p.id === 'demo-ui').nav.group, 'channel', '中文「群聊」要归一成 channel');
  assert.equal(r.json.pages.find((p) => p.id === 'demo-two').nav.group, 'express');
  off?.();
});

test('路由：/extensions/ui/data 按字段白名单挑值，多一个都不给', async () => {
  const { call, off } = await bootHost((d) => {
    seedUiExt(d, 'demo-ui', {
      rows: [
        { title: '视频 A', url: 'https://b23.tv/a', secret: '不该出现', nested: { x: 1 } },
        { title: '视频 B', url: 'javascript:alert(1)' },
      ],
    });
    return {};
  });

  const r = await call('/extensions/ui/data?id=demo-ui');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true, r.json.message);
  assert.equal(r.json.rows.length, 2);
  assert.deepEqual(Object.keys(r.json.rows[0]).sort(), ['title', 'url'], '未声明的字段不能漏出去');
  assert.equal(r.json.rows[1].url, '', 'javascript: 在服务端就被清空');
  assert.equal(r.json.updatedAt, 1700000000000);
  off?.();
});

test('路由：/extensions/ui/data 没 ui / 没数据文件都给具体原因', async () => {
  const { call, off } = await bootHost((d) => {
    seedUiExt(d, 'no-data', { rows: null });
    /** 一个完全没声明 ui 的扩展 */
    const ext = join(d, 'extensions', 'plain-ext');
    mkdirSync(ext, { recursive: true });
    writeFileSync(join(ext, 'plugin.json'), JSON.stringify({
      api: 1, kind: 'dsh-extension', id: 'plain-ext', serverName: 'plain-ext',
      name: '无界面', description: 'x', transport: 'stdio', command: 'node',
    }), 'utf8');
    return {};
  });

  const noFile = await call('/extensions/ui/data?id=no-data');
  assert.equal(noFile.status, 200);
  assert.equal(noFile.json.ok, false);
  assert.match(noFile.json.message, /还没有数据文件/);

  const noUi = await call('/extensions/ui/data?id=plain-ext');
  assert.equal(noUi.status, 404);
  assert.match(noUi.json.message, /没有声明界面/);

  const list = await call('/extensions/ui');
  assert.equal(list.json.pages.some((p) => p.id === 'plain-ext'), false, '没 ui 的不该出现在页面清单里');
  off?.();
});

/**
 * 按人指定人格（单人专属人设）。
 *
 * 用户需求：「想给单人设置专属人设」。粒度从**会话**换成**发送者**——
 * 给某个人指定之后，他走到哪个群、私聊里都用那一套。
 *
 * 走独立路由而不是 `/config` 的 patch：`patchConfig` 对对象是深合并，
 * 删不掉一个键，用户点「移除」会看到「成功」但配置没变。
 */
test('按人指定人格：设置 / 移除都真的落盘，且不动 byChat 与全局', async () => {
  const h = await bootHost({
    server: { token: 'REAL_TOKEN', port: 17321 },
    persona: { current: 'default', byChat: { 群A: 'snarky' } },
  });
  const { call, off } = h;
  try {
    const r1 = await h.call('/personas/by-sender', { method: 'POST', body: { senderId: 'u1', id: 'teacher' } });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.bySender.u1, 'teacher');
    assert.equal(r1.json.byChat?.群A, undefined, '这条路由不碰 byChat');

    /** 整份写最大的风险：把 token 冲掉。直接看磁盘 */
    const disk = JSON.parse(readFileSync(join(h.dir, 'config.json'), 'utf8'));
    assert.equal(disk.server.token, 'REAL_TOKEN', '指定人格不能把 token 冲掉');
    assert.equal(disk.persona.bySender.u1, 'teacher');
    assert.equal(disk.persona.byChat.群A, 'snarky', '按会话那层不能丢');
    assert.equal(disk.persona.current, 'default', '也不动全局');

    const r2 = await h.call('/personas/by-sender', { method: 'POST', body: { senderId: 'u1', id: '' } });
    assert.equal(r2.status, 200);
    const disk2 = JSON.parse(readFileSync(join(h.dir, 'config.json'), 'utf8'));
    assert.equal(disk2.persona.bySender.u1, undefined, '移除要真的删掉');

    assert.equal((await h.call('/personas/by-sender', { method: 'POST', body: { senderId: 'u1', id: '不存在' } })).status, 404);
    assert.equal((await h.call('/personas/by-sender', { method: 'POST', body: { senderId: '  ', id: 'teacher' } })).status, 400);
    assert.equal((await h.call('/personas/by-sender', { method: 'POST', body: { senderId: '__proto__', id: 'teacher' } })).status, 400);
  } finally {
    off?.();
  }
});

/* ---------------- 频道发帖 ---------------- */

test('频道发帖：配置写入要过夹紧（坏 id 清空、越界夹回、默认试运行）', async () => {
  const { call, off } = await bootHost();
  try {
    const before = await call('/channel/post');
    assert.equal(before.status, 200);
    assert.equal(before.json.ok, true);
    assert.equal(before.json.cfg.dryRun, true, '默认必须是试运行');
    assert.deepEqual(before.json.history, []);

    const r = await call('/channel/post/config', {
      method: 'POST',
      body: { timesPerDay: 99, channelId: 'abc', guildId: '12x', format: 2, maxChars: 10, minChars: 500 },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.channelPost.timesPerDay, 24, '越界要夹回上限');
    assert.equal(r.json.channelPost.channelId, '', '坏 channelId 必须清空（否则只会得到 10003）');
    assert.equal(r.json.channelPost.guildId, '');
    assert.equal(r.json.channelPost.format, 3, 'HTML/JSON 不开放');
    assert.equal(r.json.channelPost.maxChars, 500, 'max 不能小于 min');
  } finally {
    off?.();
  }
});

test('频道发帖：会真发的两个入口都要二次确认', async () => {
  const { call, off } = await bootHost();
  try {
    /** tick 今天若有错过档位就会立刻发一篇，不是只读检查 */
    const t = await call('/channel/post/tick', { method: 'POST', body: {} });
    assert.equal(t.status, 400);
    assert.match(t.json.message, /二次确认/);

    const s = await call('/channel/post/send', { method: 'POST', body: { title: '标题', text: '正文' } });
    assert.equal(s.status, 400, '没 confirm 不该发');
    assert.match(s.json.message, /二次确认/);
  } finally {
    off?.();
  }
});

test('频道发帖：没选版块时 send 被拒，且给的是「去面板哪一卡」', async () => {
  const { call, off } = await bootHost();
  try {
    const r = await call('/channel/post/send', { method: 'POST', body: { confirm: true } });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, false);
    assert.match(r.json.message, /版块/);
  } finally {
    off?.();
  }
});

test('频道发帖：开了 guild.enabled 之后，体检第一盏灯必须是绿的', async () => {
  /**
   * 主人实测反馈：面板两边都开了（订阅位「频道消息」+ 01 卡「启用频道」），
   * 体检第一盏灯还是不亮。这条把「保存 → 体检」整条链路钉死：
   * 只要 `guild.enabled` 真的进了配置，`diagnose` 就必须读到 true。
   */
  const { call, off } = await bootHost();
  try {
    const saved = await call('/config', { method: 'POST', body: { guild: { enabled: true } } });
    assert.equal(saved.status, 200, `保存失败：${JSON.stringify(saved.json)}`);

    const d = await call('/channel/post/diagnose', { method: 'POST', body: {} });
    assert.equal(d.status, 200);
    const g = d.json.steps.find((s) => s.id === 'guild');
    /**
     * 关键断言：**总开关开着就是绿**，不能因为"还没选频道"把它降成空心圈。
     * 主人实测就是这样被误导的——他确认了三遍开关，问题其实在判据里。
     */
    assert.equal(g.state, 'ok', `guild 灯是 ${g.state}：${g.detail}`);
    assert.equal(d.json.blocked, false);
    assert.equal(d.json.verified, false, '还没发过，所以 verified=false');
    /** 没选频道 + 没探测权限 → 这两项仍是待办，但都属于第 3 盏那边的事 */
    assert.equal(d.json.steps.find((s) => s.id === 'channel').state, 'todo');

    /** 再读一次 /channel/post，配置里也应该是开着的（面板据此回显开关） */
    const st = await call('/channel/post');
    assert.equal(st.json.cfg.guildId, '', '还没选频道，但总开关要能读出来');
  } finally {
    off?.();
  }
});

test('主人别名：登记频道侧 id 后落盘、可撤销；坏 id 直接拒', async () => {
  /**
   * 频道侧的人 id 和群/私聊 openid 是两套标识，框架 owners 只认一种，
   * 所以主人在频道里会被算成普通成员（2026-11-17 实机）。
   * 这张表是 dsh-roost 自己的补救，不动框架配置。
   */
  const { call, off, dir } = await bootHost();
  try {
    const g = await call('/owner/aliases');
    assert.equal(g.status, 200);
    assert.deepEqual(g.json.aliases, []);
    assert.deepEqual(g.json.recent, [], '还没人说话，候选是空的');

    const bad = await call('/owner/aliases', { method: 'POST', body: { add: '有 空格' } });
    assert.equal(bad.status, 400, '含空格的 id 匹配永远失败，必须在入口拒掉');

    const ok = await call('/owner/aliases', { method: 'POST', body: { add: 'ABC123DEF456' } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json.aliases, ['ABC123DEF456']);

    /** 必须真的写进 config.json：重启后还要生效 */
    const disk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    assert.deepEqual(disk.ownerAliases, ['ABC123DEF456']);

    /** 重复添加不产生重复项 */
    const again = await call('/owner/aliases', { method: 'POST', body: { add: 'ABC123DEF456' } });
    assert.deepEqual(again.json.aliases, ['ABC123DEF456']);

    const rm = await call('/owner/aliases', { method: 'POST', body: { remove: 'ABC123DEF456' } });
    assert.deepEqual(rm.json.aliases, []);
  } finally {
    off?.();
  }
});

test('频道分享链接：手填的 appid 优先；没填要说明为什么拿不到', async () => {
  /**
   * 这条链接只由 appid 拼成（实测解开放平台那张码就是这个格式）。
   * 面板之前因为 rpc 拿不到 appid 就整块消失——现在手填一次就能一直用。
   */
  const a = await bootHost({ shareAppid: '102056878' });
  try {
    const r = await a.call('/channel/share');
    assert.equal(r.status, 200);
    assert.equal(r.json.url, 'https://qun.qq.com/qunpro/robot/share?robot_appid=102056878');
    assert.equal(r.json.appid, '102056878');
  } finally {
    a.off?.();
  }

  const b = await bootHost();
  try {
    const r = await b.call('/channel/share');
    assert.equal(r.json.url, '', '没 appid 就不该拼出个打不开的链接');
    assert.ok(String(r.json.reason || '').length > 0, '必须说明原因，不能只给一句"没连上"');
  } finally {
    b.off?.();
  }
});

test('频道分享链接：?appid= 直接拼（前端不再自己实现一遍）', async () => {
  /**
   * 手填 appid 时前端只传参、不拼串。之前前后端各有一份"清洗 + 拼 URL"，
   * 腾讯一改格式就会漂移——那种 bug 只有用户手填时才暴露，最难发现。
   */
  const { call, off } = await bootHost();
  try {
    const r = await call('/channel/share?appid=102%20056%20878');
    assert.equal(r.status, 200);
    assert.equal(r.json.appid, '102056878', '非数字要去掉');
    assert.equal(r.json.url, 'https://qun.qq.com/qunpro/robot/share?robot_appid=102056878');
    assert.equal(r.json.manual, true);
  } finally {
    off?.();
  }
});

test('更新说明：能按版本往回翻，不是只看当前版', async () => {
  /**
   * 面板原来只在版本变过时弹一次「这次改了什么」，看过就没了——
   * 换机器、隔几版回来、查某个行为是哪版改的，都没地方翻。
   */
  const { call, off } = await bootHost();
  try {
    const cur = await call('/update/notes');
    assert.equal(cur.json.ok, true);
    assert.ok(Array.isArray(cur.json.versions) && cur.json.versions.length > 3,
      '要能列出所有版本（新的在前）');
    assert.equal(cur.json.showing, cur.json.versions[0], '默认显示最新那版');

    const older = cur.json.versions[1];
    const past = await call('/update/notes?version=' + older);
    assert.equal(past.json.showing, older, '要能取到历史某一版');
    assert.ok(past.json.notes.length > 0, '历史版本的内容不能是空的');
  } finally {
    off?.();
  }
});

/* ---------------- 总开关 / 试运行（2026-11-18） ---------------- */

/**
 * 总开关关着时，**手动按钮必须明确拒绝**，不能「跑完一轮模型才失败」。
 * 七个入口全在这一条里验：驳回、文案、且 GET 状态页不受影响。
 */
test('总开关：关着时七个手动入口一律 409，GET 看状态照常', async () => {
  const { call, off } = await bootHost({ enabled: false });
  try {
    const posts = [
      '/speakup/fire', '/wakeup/run-now', '/ext-proactive/drain',
      '/channel/post/send', '/channel/post/tick', '/awake',
    ];
    for (const p of posts) {
      const r = await call(p, { method: 'POST', body: {} });
      assert.equal(r.status, 409, `${p} 在总开关关着时该 409`);
      assert.match(r.json.message, /总开关/, `${p} 要说清是总开关`);
    }
    /** `GET /awake` 只是看状态：拦了面板就没法解释「她为什么不说」 */
    const g = await call('/awake');
    assert.equal(g.status, 200, 'GET 状态不该被总开关拦住');
  } finally {
    off?.();
  }
});

/**
 * 手动「补跑」类端点（2026-11-19）。
 *
 * 这五个不是「干活的按钮」而是「维护工具」——巩固、压缩、人格润色、改资料、
 * 合并账号键。它们都会跑模型或改数据文件，所以与上面七个同规格：关着就 409。
 * 曾经的判断是「面板读写照常可用」，主人否了：关掉就是全关，不留例外按钮。
 *
 * 只读那一半照常——`GET /consolidate` 看上次跑没跑、`GET /compact` 看窗口
 * 占用，正是「关了为什么还没动」的解释界面，拦了就没地方看。
 */
test('总开关：关着时七个维护端点也 409，只读的 GET 照常', async () => {
  const { call, off } = await bootHost({ enabled: false });
  try {
    /** 带最小合法 body：这些路由把参数校验放在前面，空体会先吃 400 */
    const posts = [
      ['/consolidate', {}],
      ['/compact', { chatId: 'g1' }],
      ['/personas/polish', { text: '一段要润色的话' }],
      ['/self/profile/apply', { kind: 'sign', value: '签名' }],
      ['/account/rewrite', {}],
      /** 自驱的两个手动按钮：一个写立项、一个建会话跑模型（2026-11-19 自检补） */
      ['/autotelic/think', {}],
      ['/autotelic/step', {}],
    ];
    for (const [p, body] of posts) {
      const r = await call(p, { method: 'POST', body });
      assert.equal(r.status, 409, `${p} 在总开关关着时该 409`);
      assert.match(r.json.message, /总开关/, `${p} 要说清是总开关`);
    }

    for (const p of ['/consolidate', '/compact', '/autotelic/status', '/autotelic/review']) {
      const g = await call(p);
      assert.equal(g.status, 200, `${p} 的 GET 只是看状态，不该被拦`);
    }
  } finally {
    off?.();
  }
});

/**
 * 两个开关走的是「能力」页同一个接口，页头只是另一个入口。
 * `dryRun` 的默认值是 `false`，`features.js` 里写漏 `default:false` 的话，
 * 这里会变成 `true`（`readFeatures` 把 undefined 当开）——所以这条值钱。
 */
test('总开关 / 试运行：默认值正确、能从 features.patch 改、改完立刻生效', async () => {
  const { call, off } = await bootHost();
  try {
    const g = await call('/quick', { method: 'POST', body: { viaExt: '@panel', op: 'features.get', arg: {} } });
    assert.equal(g.json.ok, true);
    assert.equal(g.json.on.botEnabled, true, '总开关缺省就是开（老配置没有这个键）');
    assert.equal(g.json.on.dryRun, false, '试运行默认必须关');
    assert.ok(g.json.groups.some((x) => x.id === 'run'), '「运行」组要下发（页头与能力页共用）');

    const p = await call('/quick', { method: 'POST', body: { viaExt: '@panel', op: 'features.patch', arg: { id: 'dryRun', on: true } } });
    assert.equal(p.json.ok, true, '试运行要能打开');
    const g2 = await call('/quick', { method: 'POST', body: { viaExt: '@panel', op: 'features.get', arg: {} } });
    assert.equal(g2.json.on.dryRun, true);

    /** 关掉总开关后，同一个手动入口立刻变 409——判据是热读的，不用重启 */
    const off1 = await call('/quick', { method: 'POST', body: { viaExt: '@panel', op: 'features.patch', arg: { id: 'botEnabled', on: false } } });
    assert.equal(off1.json.ok, true);
    const fired = await call('/speakup/fire', { method: 'POST', body: {} });
    assert.equal(fired.status, 409, '刚关掉就该生效');
  } finally {
    off?.();
  }
});

/** 试着写一个不存在的开关：要 400 而不是静默成功 */
test('features.patch：没有这个开关就 400，不许静默通过', async () => {
  const { call, off } = await bootHost();
  try {
    const r = await call('/quick', { method: 'POST', body: { viaExt: '@panel', op: 'features.patch', arg: { id: 'nope', on: true } } });
    assert.equal(r.status, 400);
    assert.match(r.json.message, /没有这个开关/);
  } finally {
    off?.();
  }
});

/**
 * 「总开关 = 全停」的定时器部分。
 *
 * 为什么只做源码级检查：六个定时器最短 60 秒、最长 10 分钟，跑真的一轮要
 * 几分钟；而这里要防的是**有人以后加定时行为时忘了挂判据**——
 * 那种回归在行为测试里根本看不见（原来的定时器也不会跑）。
 * 逐个对**登记时给的标签**定位（`timers.every/after` 的第三个参数），
 * 断言同一个调用里调了 `paused()`。标签比变量名活得久：变量名在
 * 「改成 timers 登记」时全没了，标签是给日志看的，改名反而会先被注意到。
 */
test('全停：八个长期定时器 + 自驱心跳 + 投递回查都挂了 paused() 判据', async () => {
  const { readFileSync } = await import('node:fs');
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const lines = host.split('\n');
  /**
   * 每个 key 的判据可能隔几行（有的中间夹着注释），窗口按 key 给，
   * 不搞一刀切：窗口开太大反而容易把**别的**定时器里的 `paused()` 认成自己的。
   * 标签带着结尾的 `')`，免得 `'频道发帖'` 把 `'频道发帖补跑'` 也认了。
   */
  const need = [
    ["'主动搭话检查')", 6],
    ["'互动召回检查')", 6],
    ["'队列消费')", 6],
    ["'群主动检查')", 6],
    ["'频道发帖')", 6],
    ["'记忆巩固检查')", 6],
    ["'记忆巩固补跑')", 6],
    ["'频道发帖补跑')", 6],
  ];
  for (const [key, span] of need) {
    const i = lines.findIndex((l) => l.includes(key));
    assert.ok(i >= 0, `没找到 ${key}，标签可能改了`);
    /** 标签在调用末尾，判据在它前面：往回看 */
    const block = lines.slice(Math.max(0, i - span + 1), i + 1).join('\n');
    assert.ok(block.includes('paused()'), `${key} 少了 paused() 判据——总开关关着或断线时它还会跑`);
  }

  /**
   * 这两个是 2026-11-19 自检补的：前者是 `autotelic` 自驱心跳（唯一
   * 「她自己决定要做事」的模块，自带 `enabled` 开关，最容易以为已经管住），
   * 后者是投递回查（只问「送到没」，不发新消息，所以最初漏了）。
   *
   * 它们不是 `timers` 登记的那批（一个在 `ctx.effect` 里、一个是被
   * `timers.after/every` 直接引用的函数），判据在函数体**内部**，
   * 所以窗口要往后看。
   */
  const needForward = [
    ['const t = setInterval(() => {', 14],
    ['const deliveryTick = () => {', 14],
  ];
  for (const [key, span] of needForward) {
    const i = lines.findIndex((l) => l.includes(key));
    assert.ok(i >= 0, `没找到 ${key}，变量名可能改了`);
    const block = lines.slice(i, i + span).join('\n');
    assert.ok(block.includes('paused()'), `${key} 少了 paused() 判据——总开关关着或断线时它还会跑`);
  }

  /**
   * 备份是**故意**只看总开关的。
   *
   * `paused()` 里含断线冷却（120 秒），而持续断线会把它反复刷新；备份是本地
   * 操作、云推失败本来也只降级成一条 warn，用 `paused()` 等于「网一直不好就
   * 整天不备份」。这条防的是有人「统一一下判据」把它改成 `paused()`。
   */
  const backupIdx = lines.findIndex((l) => l.includes('const backupTick = '));
  assert.ok(backupIdx >= 0, '没找到 backupTick 定义');
  const backupHead = lines.slice(backupIdx, backupIdx + 10).join('\n');
  assert.match(backupHead, /masterOff\(\)/, '备份的判据要是 masterOff()');
  assert.ok(
    !/if \(paused\(\)\) return;/.test(backupHead),
    '备份别改成 paused()：断线冷却会让整天备份被跳过',
  );

  /**
   * `paused()` 必须是「总开关 **或** 断线冷却」。少了后半个，定时器在断线时
   * 还是会一轮轮空转烧模型（方案 §5.8.2 的核心）。这条防的是「有人觉得
   * 冷却多余，把 `|| offlineCooling()` 删了」——行为测试看不出来，因为
   * 定时器最短也要 60 秒才跑一次。
   */
  const pausedDef = lines.find((l) => l.includes('const paused = '));
  assert.ok(pausedDef, '没找到 paused 定义');
  assert.match(pausedDef, /masterOff\(\)/, 'paused 要含总开关');
  assert.match(pausedDef, /offlineCooling\(\)/, 'paused 要含断线冷却，否则断线时定时器空转');
  const coolDef = lines.find((l) => l.includes('const offlineCooling = '));
  assert.ok(coolDef, '没找到 offlineCooling 定义');
  assert.match(coolDef, /120_000/, '冷却窗口按 §5.8.2 是 2 分钟');
});

/**
 * 试运行的副作用：**不能消耗一次性资源**。
 *
 * 通道层拦得住「发出去」，拦不住发送之前的记账——额度扣减、官方召回窗口占用
 * 都在 `send` 之前发生。这两条都是源码级：单测 `shouldCharge` 绿了，接线丢了
 * 照样绿；`wakeLedger.mark` 要真跑一轮召回才看得见，而那一轮要模型 + 主人 id。
 */
test('试运行：不扣发送类额度、不占用官方召回窗口（源码级接线）', async () => {
  const { readFileSync } = await import('node:fs');
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');

  /** quota 必须被包一层，把 `shouldCharge` 接上 */
  assert.match(
    host,
    /charge: \(p\) => \(shouldCharge\(p\?\.feature, dryRunOn\(\)\)/,
    'quota 的 charge 包装没接上 shouldCharge：试运行会照扣 voice / file 额度',
  );

  /**
   * `wakeLedger.mark` 必须在 `r?.dryRun` 分支**之后**。
   * 顺序写反的话，试运行点「走一次」会占掉这个 30 天窗口的官方名额，
   * 关掉试运行后要等下个窗口——而消息根本没发出去。
   */
  const lines = host.split('\n');
  const markIdx = lines.findIndex((l) => l.includes('wakeLedger.mark(plan.anchor'));
  assert.ok(markIdx > 0, '没找到 wakeLedger.mark，代码结构可能改了');
  /** U15 批 B：判据改为 classifySendResult 五分类后，dry 分支由 `cls === 'dry'` 表达（语义不变） */
  const dryIdx = lines.findIndex((l, i) => i < markIdx && (l.includes("cls === 'dry'") || l.includes('r?.dryRun')));
  assert.ok(dryIdx >= 0, '试运行必须先于 wakeLedger.mark 让开，否则白占一次官方召回额度');
});

/**
 * 试运行：`sendOut` 里的**行为排期**要让开，日记要让路相反。
 *
 * `channel.send` 拦下消息、返回 `{ok:true, dryRun:true}`，所以 `sendOut` 后面
 * 那串 `r?.ok` 判断会全部成立。不区分的话，预览一轮就：
 *   · 记一条「主动说过话」的统计（她一句也没说出去）
 *   · 记一条「问过、等他回」（他没收到，下次开场变成「你怎么不回我」）
 * 而日记**必须照写**——§5.5.2 要的就是她以为自己说过。
 */
test('试运行：sendOut 的事件统计与「等他回」让开，日记照写', async () => {
  const { readFileSync } = await import('node:fs');
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const lines = host.split('\n');

  const defIdx = lines.findIndex((l) => l.includes('const delivered = Boolean(r?.ok)'));
  assert.ok(defIdx > 0, '没找到 delivered 判据——试运行会照记「主动说过」');

  const eventsIdx = lines.findIndex((l) => l.includes("events.push({ kind: 'proactive'"));
  const closingIdx = lines.findIndex((l, i) => l.includes('closing.notePending(') && i > eventsIdx);
  const journalIdx = lines.findIndex((l, i) => l.includes('journalAdd(') && i > closingIdx);
  assert.ok(eventsIdx > 0 && closingIdx > eventsIdx && journalIdx > closingIdx, '记账点改名了，测试要跟着改');

  assert.match(lines[eventsIdx - 2] + lines[eventsIdx - 1], /delivered/, 'events 统计没让开试运行');
  assert.match(lines[closingIdx - 1] + lines[closingIdx], /delivered/, 'notePending 没让开试运行——他会收到「你怎么不回我」');
  /** 日记仍按 r?.ok：试运行要留下「她以为说过」的痕迹 */
  assert.doesNotMatch(lines.slice(journalIdx - 3, journalIdx).join('\n'), /delivered/,
    '日记不能跟着让开：§5.5.2 要的就是 she thinks she said it');
});

/**
 * 确认按钮（2026-11-19 自检）。
 *
 * 按钮回调是**第三条入口**：`deliverNoticeFromRoost` → `interactionRouter`，
 * 既不经过 `deliverFromRoost` 的 `judge()`，也不经过任何出站通道——它直接落到
 * `applyConfirmedProfile` 去写平台昵称/签名/头像。原来这里没判总开关，于是
 * 「关着点确认」仍会真的改资料；而回执走 `sendOut`（同一个判据拦着），
 * 主人什么都收不到，会以为没点上、再点一次只剩「已失效」。
 *
 * 顺序也是断言的一部分：`handleInteraction` 会先把 pending 摘掉，判据放在
 * 它之后等于「点了、请求没了、什么也没改」。
 */
test('总开关：确认按钮在 handleInteraction 之前让开（否则关着也改资料）', async () => {
  const { readFileSync } = await import('node:fs');
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const lines = host.split('\n');

  const regIdx = lines.findIndex((l) => l.includes('interactionRouter.register('));
  assert.ok(regIdx > 0, '没找到 interactionRouter.register，代码结构可能改了');
  const block = lines.slice(regIdx, regIdx + 30).join('\n');

  const gate = block.indexOf('if (masterOff())');
  const settle = block.indexOf('profileConfirm.handleInteraction(parsed)');
  assert.ok(gate > 0, '按钮回调没判总开关：关着点确认仍会写平台资料');
  assert.ok(settle > 0, '没找到 handleInteraction 调用，代码结构可能改了');
  assert.ok(gate < settle, '判据必须在 handleInteraction 之前——它先摘 pending，之后再拦等于白点');
});

/**
 * 扩展那条暗门（2026-11-19 自检）。
 *
 * `/v1` 是给扩展和桌面版用的，不经过面板那套 409。其中 `POST /v1/agent.prompt`
 * 就是「让她跑一轮」——与面板上被拒的按钮完全同一类事。不拦的话，关掉总开关
 * 之后扩展照样能让她跑模型、写会话。
 *
 * 只能做源码级：`/v1` 由收消息服务那条 effect 挂载，而测试里那条被跳过了
 * （否则会 bind 端口）。断言两件事——判了 key、判了 masterOff。
 */
test('总开关：扩展 /v1/agent.prompt 也拒绝，agent.list 不受影响', async () => {
  const { readFileSync } = await import('node:fs');
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');

  assert.match(
    host,
    /a\?\.key === 'POST \/v1\/agent\.prompt' && masterOff\(\)/,
    '扩展的 agent.prompt 没判总开关：关掉之后扩展照样能让她跑模型',
  );
  assert.match(
    host,
    /return agentV1\.handleHook\(a\)/,
    '同一 hook 还要放行 agent.list / agent.new / agent.close，不能整条拒掉',
  );
});

/* ---------------- 2026-11-22 图库与表情库合成一个入口 ---------------- */

test('路由：/gallery 带分类清单，/gallery/edit 认 pinned（那个按钮以前是哑的）', async () => {
  const { call, off } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(join(s, '开心'), { recursive: true });
    writeFileSync(join(s, '开心', '猫.png'), 'x');
    writeFileSync(join(s, '熊猫.png'), 'y');
    return { stickers: { enabled: true, dir: s } };
  });

  const list = await call('/gallery?page=1&size=24');
  assert.equal(list.status, 200);
  assert.equal(list.json.total, 2);
  /** 面板的分类下拉读它；以前这条路由不返回，下拉永远是空的 */
  const names = (list.json.cats || []).map((c) => c.name).sort();
  assert.deepEqual(names, ['开心', '未分类'].sort());

  const seq = list.json.items[0].seq;
  const pin = await call('/gallery/edit', { method: 'POST', body: { seq, pinned: true } });
  assert.equal(pin.status, 200, JSON.stringify(pin.json));
  assert.equal(pin.json.item.pinned, true);

  const after = await call('/gallery?page=1&size=24');
  assert.equal(after.json.items.find((x) => x.seq === seq).pinned, true);
  off?.();
});

/**
 * 2026-11-22：「让 AI 整理」点完只显示「跳过 108 张」、一张都没成。
 *
 * 三个真凶都在这里加了护栏，这条测最贵的那一个：**模型看不了图**。
 * 以前每一张都会发出去、立刻失败，跑完用户只看到数字；现在起跑前一次预检，
 * 直接 400 说清楚，一张调用都不烧。
 */
test('路由：/gallery/organize 起跑前查能不能看图，看不了直接 400', async () => {
  const fakeLlm = {
    listProviders: () => ['deepseek-account'],
    listModels: async () => [{ id: 'deepseek-flash' }],
    resolveModelInfo: async () => ({ inputModalities: ['text'] }),
    stream: () => { throw new Error('看不了图就该一张都不发，这里不该被调用'); },
  };
  const { call, off } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(s, { recursive: true });
    writeFileSync(join(s, 'a.png'), 'x');
    return {
      stickers: { enabled: true, dir: s },
      model: { default: { provider: 'deepseek-account', model: 'deepseek-flash' } },
    };
  }, { ctx: { get: (k) => (k === 'llm' ? fakeLlm : null) } });

  const r = await call('/gallery/organize', { method: 'POST', body: {} });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.code, 'no-vision');
  assert.match(r.json.message, /看不了图/);
  assert.match(r.json.message, /deepseek-flash/, '要说清是哪个模型，不然用户不知道该换谁');

  /** 预检拦住时不该留下一个「在跑」的空任务，否则下次点会撞 409 */
  const job = await call('/gallery/organize/job');
  assert.equal(job.json.job, null);
  off?.();
});

/**
 * 「起名用的模型」（对齐 aurabot 的 `stickers.captionModel`）。
 *
 * 它解决的是「聊天模型便宜但看不了图，视觉模型贵但能看」这个矛盾：
 * 用户不该为了给表情起名去把全局聊天模型换成一个贵的视觉模型。
 * 配了它，就一路用它——预检、真调用、日志都是它。
 */
test('路由：配了 captionModel 就用它，聊天模型看不了图也照样整理', async () => {
  const called = [];
  const fakeLlm = {
    listProviders: () => ['p'],
    listModels: async () => [{ id: 'chat-text' }, { id: 'seer' }],
    resolveModelInfo: async (_p, m) => ({ inputModalities: m === 'seer' ? ['text', 'image'] : ['text'] }),
    stream: ({ provider, model }) => {
      called.push(`${provider}/${model}`);
      return (async function* gen() {
        yield { type: 'text-delta', text: '{"name":"猫猫","meaning":"一只橘猫"}' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const { call, off } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(s, { recursive: true });
    /** 要超过 base64 的 100 字下限，不然会被当成空图过滤掉 */
    writeFileSync(join(s, 'a.png'), Buffer.alloc(300, 0x41));
    return {
      stickers: { enabled: true, dir: s, captionModel: { provider: 'p', model: 'seer' } },
      /** 聊天模型是纯文本的：没走 captionModel 就会 400 */
      model: { default: { provider: 'p', model: 'chat-text' } },
    };
  }, {
    ctx: {
      get: (k) => {
        if (k === 'llm') return fakeLlm;
        if (k === 'attachments') return { admitPromptContent: async (c) => c };
        return null;
      },
    },
  });

  const r = await call('/gallery/organize', { method: 'POST', body: { limit: 1 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));

  let job = null;
  for (let i = 0; i < 100; i += 1) {
    const q = await call('/gallery/organize/job');
    if (q.json?.job && !q.json.job.running) { job = q.json.job; break; }
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.ok(job, '任务该在两秒内结束');
  assert.equal(job.done, 1, JSON.stringify(job.errors));
  assert.deepEqual(called, ['p/seer'], '真调用要走 captionModel，不是聊天模型');
  assert.match(String(job.last), /猫猫/, 'job.last 要留下刚起好的名字，面板靠它显示心跳');
  off?.();
});

test('路由：/gallery/organize 默认只给缺描述的，all 连已标注的也叫回来', async () => {
  const seedGallery = (d) => {
    const s = join(d, 'stickers');
    mkdirSync(s, { recursive: true });
    /** 内容要不一样：图库按 sha256 去重，两张同字节的图只会留下一条记录 */
    writeFileSync(join(s, 'a.png'), 'aaa');
    writeFileSync(join(s, 'b.png'), 'bbb');
    return {
      stickers: { enabled: true, dir: s },
      model: { default: { provider: 'fake', model: 'no-llm' } },
    };
  };

  /** 第一轮：一张已标注，增量只该拿到剩下那一张 */
  {
    const { call, off } = await bootHost(seedGallery);
    const seq = (await call('/gallery?page=1&size=24')).json.items[0].seq;
    await call('/gallery/edit', { method: 'POST', body: { seq, name: '甲', meaning: '写好了' } });
    const r = await call('/gallery/organize', { method: 'POST', body: {} });
    assert.equal(r.json.total, 1, '已标注的不该重复花钱');
    off?.();
  }

  /** 第二轮：勾「全部重做」之后两张都该排进去 */
  {
    const { call, off } = await bootHost(seedGallery);
    const seq = (await call('/gallery?page=1&size=24')).json.items[0].seq;
    await call('/gallery/edit', { method: 'POST', body: { seq, name: '甲', meaning: '写好了' } });
    const r = await call('/gallery/organize', { method: 'POST', body: { all: true } });
    assert.equal(r.json.total, 2, '全部重做要包括已经有描述的那张');
    assert.equal(r.json.all, true);
    off?.();
  }
});

/**
 * 连续失败收手：模型没了 / 额度用完 / 网络断了时，一百多张只会一路失败到底，
 * 跑成几分钟的假进度。这条盯的是「停得住、且说得清为什么停」。
 */
test('路由：/gallery/organize 连续失败 5 张自己收手，job 里留下原因', async () => {
  const { call, off } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(s, { recursive: true });
    for (let i = 1; i <= 8; i += 1) writeFileSync(join(s, `p${i}.png`), `bytes-${i}`);
    /**
     * 有默认模型、但假 ctx 里没有 `llm`：预检那边查不到能力（按未知放行），
     * 真调用时每一张都报「宿主没有暴露 llm」——正是「一路失败」那种场景。
     */
    return {
      stickers: { enabled: true, dir: s },
      model: { default: { provider: 'fake', model: 'no-llm' } },
    };
  });

  const r = await call('/gallery/organize', { method: 'POST', body: { limit: 8 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.total, 8);

  let job = null;
  for (let i = 0; i < 100; i += 1) {
    const q = await call('/gallery/organize/job');
    if (q.json?.job && !q.json.job.running) { job = q.json.job; break; }
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.ok(job, '任务该在 2 秒内结束（失败也是立刻返回）');
  assert.equal(job.aborted, true, '连续失败要自己收手，不能一路烧完 8 张');
  assert.ok(job.failed >= 5);
  assert.match(job.message, /连续失败/, '原因要写进 job.message，面板才有话可念');
  assert.ok(job.errors.length > 0, 'errors 要留给面板显示');
  off?.();
});

test('路由：/gallery/remove 支持一串序号；回收站与恢复都按 seqs 走', async () => {
  const { call, off, dir } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(s, { recursive: true });
    writeFileSync(join(s, 'a.png'), 'a');
    writeFileSync(join(s, 'b.png'), 'b');
    return { stickers: { enabled: true, dir: s } };
  });

  const list = await call('/gallery?page=1&size=24');
  const seqs = list.json.items.map((x) => x.seq);
  assert.equal(seqs.length, 2);

  const rm = await call('/gallery/remove', { method: 'POST', body: { seqs } });
  assert.equal(rm.status, 200, JSON.stringify(rm.json));
  assert.equal(rm.json.count, 2);
  /** 撤下是软删：文件必须还在 */
  assert.equal(existsSync(join(dir, 'stickers', 'a.png')), true);

  assert.equal((await call('/gallery?page=1&size=24')).json.total, 0, '图片区不该再列');
  assert.equal((await call('/gallery?page=1&size=24&trash=1')).json.total, 2, '回收站里要有');

  const back = await call('/gallery/restore', { method: 'POST', body: { seqs: [seqs[0]] } });
  assert.equal(back.json.count, 1);
  assert.equal((await call('/gallery?page=1&size=24')).json.total, 1);
  off?.();
});

test('路由：/gallery/purge 要 confirm，删完文件与记录都没了', async () => {
  const { call, off, dir } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(s, { recursive: true });
    writeFileSync(join(s, 'a.png'), 'a');
    writeFileSync(join(s, 'a.png.tags'), '猫');
    return { stickers: { enabled: true, dir: s } };
  });

  const seq = (await call('/gallery?page=1&size=24')).json.items[0].seq;

  const no = await call('/gallery/purge', { method: 'POST', body: { seqs: [seq] } });
  assert.equal(no.status, 400, '不可逆动作必须显式确认');
  assert.equal(existsSync(join(dir, 'stickers', 'a.png')), true);

  const yes = await call('/gallery/purge', { method: 'POST', body: { seqs: [seq], confirm: true } });
  assert.equal(yes.status, 200, JSON.stringify(yes.json));
  assert.equal(yes.json.count, 1);
  assert.equal(existsSync(join(dir, 'stickers', 'a.png')), false, '文件要删掉');
  assert.equal(existsSync(join(dir, 'stickers', 'a.png.tags')), false, '侧车要一起删');
  /** 连回收站里都不该剩 */
  assert.equal((await call('/gallery?page=1&size=24&trash=1')).json.total, 0);
  off?.();
});

test('路由：面板真删文件之后，图库不留 missing 幽灵', async () => {
  const { call, off } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(s, { recursive: true });
    writeFileSync(join(s, 'a.png'), 'a');
    return { stickers: { enabled: true, dir: s } };
  });

  assert.equal((await call('/gallery?page=1&size=24')).json.total, 1);
  const del = await call('/stickers/delete', { method: 'POST', body: { files: ['a.png'], confirm: true } });
  assert.equal(del.status, 200, JSON.stringify(del.json));

  /** 记录也一起忘掉，回收站里不该冒出一条永远恢复不了的 */
  assert.equal((await call('/gallery?page=1&size=24&trash=1')).json.total, 0);
  off?.();
});

test('路由：/gallery?trash=1 只给撤下的图，不混进正常图片', async () => {
  const { call, off } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(s, { recursive: true });
    writeFileSync(join(s, 'a.png'), 'a');
    writeFileSync(join(s, 'b.png'), 'b');
    return { stickers: { enabled: true, dir: s } };
  });

  const list = await call('/gallery?page=1&size=24');
  assert.equal(list.json.total, 2);
  const seq = list.json.items[0].seq;

  await call('/gallery/remove', { method: 'POST', body: { seq } });

  /**
   * 这一条是「回收站分区看起来跟没切一样」的回归护栏。
   *
   * 以前这里走 `rows({ includeTrash: true })`——那个参数的意思是「图片**加上**
   * 回收站」，于是回收站页拿到整库，用户点过去看到的还是那批图，以为回收站空了。
   */
  const trash = await call('/gallery?page=1&size=24&trash=1');
  assert.equal(trash.json.total, 1, '回收站只该有撤下的那一张');
  assert.deepEqual(trash.json.items.map((x) => x.seq), [seq]);

  /** 图片区反向也不许混进回收站里那张 */
  const pics = await call('/gallery?page=1&size=24');
  assert.equal(pics.json.total, 1);
  assert.notEqual(pics.json.items[0].seq, seq);
  off?.();
});

test('路由：/gallery/edit 收 seqs，一次改多张；坏的序号单独报不连累其它', async () => {
  const { call, off } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(s, { recursive: true });
    writeFileSync(join(s, 'a.png'), 'a');
    writeFileSync(join(s, 'b.png'), 'b');
    return { stickers: { enabled: true, dir: s } };
  });

  const seqs = (await call('/gallery?page=1&size=24')).json.items.map((x) => x.seq);
  assert.equal(seqs.length, 2);

  /** 面板「批量选择 → 改名」走的就是这条路：一个请求改一屏 */
  const r = await call('/gallery/edit', { method: 'POST', body: { seqs, name: '猫猫', tags: '猫' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.count, 2);

  const after = (await call('/gallery?page=1&size=24')).json.items;
  for (const it of after) {
    assert.equal(it.name, '猫猫');
    assert.deepEqual(it.tags, ['猫']);
  }

  /** 其中一张不存在：改掉能改的，坏的进 failed，别整批失败 */
  const mix = await call('/gallery/edit', {
    method: 'POST', body: { seqs: [seqs[0], 9999], name: '换名' },
  });
  assert.equal(mix.status, 200, JSON.stringify(mix.json));
  assert.equal(mix.json.count, 1);
  assert.equal(mix.json.failed.length, 1);
  assert.equal(mix.json.failed[0].seq, 9999);
  off?.();
});

/* ---------------- 图库缩略图：面板压完回传，服务端只存发 ---------------- */

test('路由：/gallery/thumb 存完能取，只收 image/jpeg 的 dataURL', async () => {
  const { call, off, dir } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(s, { recursive: true });
    writeFileSync(join(s, 'a.png'), 'a');
    return { stickers: { enabled: true, dir: s } };
  });

  const seq = (await call('/gallery?page=1&size=24')).json.items[0].seq;

  /** 还没生成：404，面板就退回原图，不是报错 */
  assert.equal((await call(`/gallery/thumb?seq=${seq}`)).status, 404);

  /**
   * 只认 JPEG。
   *
   * 这条不是吹毛求疵：dataURL 的 MIME 段如果跟着前端走，前端就能写
   * `<svg onload>` 进数据目录，再由本机浏览器打开——那是一个自造 XSS。
   */
  const png = await call('/gallery/thumb', {
    method: 'POST', body: { seq, data: 'data:image/png;base64,AAAA' },
  });
  assert.equal(png.status, 400);

  const good = Buffer.from('fake-jpeg').toString('base64');
  const ok = await call('/gallery/thumb', {
    method: 'POST', body: { seq, data: `data:image/jpeg;base64,${good}` },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));

  const got = await call(`/gallery/thumb?seq=${seq}`);
  assert.equal(got.status, 200, JSON.stringify(got.json));
  /** 缓存文件名是内容哈希，图一变就换文件，所以敢长缓存 */
  assert.match(String(got.headers?.['cache-control'] || ''), /max-age/);

  /** 列表里也要标出来，面板才不用先探一次 404 */
  const list = await call('/gallery?page=1&size=24');
  assert.equal(list.json.items[0].thumb, true);
  assert.ok(existsSync(join(dir, 'gallery', 'thumbs')), '缓存目录要建在数据目录下');
  off?.();
});

test('路由：/gallery/thumb 的 seq 乱填不崩，也不越界读', async () => {
  const { call, off } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(s, { recursive: true });
    writeFileSync(join(s, 'a.png'), 'a');
    return { stickers: { enabled: true, dir: s } };
  });

  assert.equal((await call('/gallery/thumb?seq=9999')).status, 404);
  assert.equal((await call('/gallery/thumb?seq=../index')).status, 404);
  const post = await call('/gallery/thumb', {
    method: 'POST', body: { seq: 9999, data: 'data:image/jpeg;base64,AAAA' },
  });
  assert.equal(post.status, 400, '没有这张图就不许存');
  off?.();
});

test('路由：/gallery/file 按序号取原图——库里有真「未分类/」目录时也不 404', async () => {
  const { call, off } = await bootHost((d) => {
    const s = join(d, 'stickers');
    mkdirSync(join(s, '未分类'), { recursive: true });
    /** 根目录一张、真 `未分类/` 里一张。这个组合会把前者的 rel 改写成 `未分类/x` */
    writeFileSync(join(s, '海妖.png'), 'ROOT-IMG');
    writeFileSync(join(s, '未分类', '缓存.jpg'), 'SUB-IMG');
    return { stickers: { enabled: true, dir: s } };
  });

  const items = (await call('/gallery?page=1&size=24')).json.items;
  const root = items.find((x) => x.file === '海妖.png');
  const sub = items.find((x) => x.file === '缓存.jpg');
  assert.ok(root && sub);

  /**
   * 主人报的现象是「图片过大会看不到」——其实与大小无关，是这张图 404 了。
   * 根目录那张的 `rel` 已经被快照改成 `未分类/海妖.png`，按 rel 拼必 404。
   */
  const a = await call(`/gallery/file?seq=${root.seq}`);
  assert.equal(a.status, 200, JSON.stringify(a.json));
  assert.equal(a.body.toString(), 'ROOT-IMG');
  assert.match(String(a.headers['content-type']), /image\/png/);

  const b = await call(`/gallery/file?seq=${sub.seq}`);
  assert.equal(b.status, 200);
  assert.equal(b.body.toString(), 'SUB-IMG');

  assert.equal((await call('/gallery/file?seq=9999')).status, 404);
  assert.equal((await call('/gallery/file?seq=../etc/passwd')).status, 404);
  off?.();
});

/**
 * 「整理所选」：面板批量模式里挑几张然后点整理。
 *
 * 和「全部重做」的关键差别不只是范围——**手选的不过滤已有描述**。
 * 这条测试盯的就是那个差别：选了带描述的那张，它必须照样排进去。
 */
test('路由：/gallery/organize 传 seqs 只跑选中的，带描述的也跑', async () => {
  const seedGallery = (d) => {
    const s = join(d, 'stickers');
    mkdirSync(s, { recursive: true });
    writeFileSync(join(s, 'a.png'), 'aaa');
    writeFileSync(join(s, 'b.png'), 'bbb');
    return {
      stickers: { enabled: true, dir: s },
      model: { default: { provider: 'fake', model: 'no-llm' } },
    };
  };

  const { call, off } = await bootHost(seedGallery);
  const items = (await call('/gallery?page=1&size=24')).json.items;
  const [a, b] = items.map((x) => x.seq);
  /** 给 a 写满标注：增量会跳过它，手选必须穿过 */
  await call('/gallery/edit', { method: 'POST', body: { seq: a, name: '甲', meaning: '写好了' } });

  const r = await call('/gallery/organize', { method: 'POST', body: { seqs: [a] } });
  assert.equal(r.status, 200);
  assert.equal(r.json.total, 1, '只该有选中的那一张');

  /** 反证：没传 seqs 时同一条记录会被增量跳过 */
  const inc = await call('/gallery/organize', { method: 'POST', body: {} });
  /** 增量这时只剩 b（a 已有描述），说明两条路的口径确实不同 */
  assert.equal(inc.json.total, 1);
  off?.();
});

test('路由：/gallery/organize 的 seqs 全是垃圾时明确说「都不能整理」', async () => {
  const { call, off } = await bootHost(() => ({ stickers: { enabled: false } }));
  const r = await call('/gallery/organize', { method: 'POST', body: { seqs: [99999] } });
  assert.equal(r.status, 200);
  assert.equal(r.json.total, 0);
  assert.match(String(r.json.message), /选中/);
  off?.();
});

test('路由：/faces 已下线（不再发小黄脸，面板也没有入口）', async () => {
  const { readFileSync } = await import('node:fs');
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const client = readFileSync(new URL('../client-src/client.ts', import.meta.url), 'utf8');
  /** 留着这张表只会让用户以为「有 108 个可选」，实际一个也发不出去 */
  assert.doesNotMatch(host, /route\('\/faces'/, '码表路由该删干净');
  assert.doesNotMatch(client, /get\('\/faces'/, '面板不该再去要码表');
});

test('目的引擎默认开：没写 ext.purpose.enabled 时不该报「没启用」', async () => {
  const { call, off } = await bootHost();
  try {
    const r = await call('/purpose/fire', { method: 'POST' });
    /** 没配主人→可能失败，但绝不能是「没启用」那道闸 */
    assert.notEqual(r.json?.message, '目的引擎没启用（ext.purpose.enabled）', '默认该开');
    assert.notEqual(r.status, 409, '不该被开关挡住');
  } finally { off?.(); }
});

test('目的引擎显式关：ext.purpose.enabled=false 时 /purpose/fire 409', async () => {
  const { call, off } = await bootHost({ ext: { purpose: { enabled: false } } });
  try {
    const r = await call('/purpose/fire', { method: 'POST' });
    assert.equal(r.status, 409);
    assert.match(r.json?.message || '', /没启用/);
  } finally { off?.(); }
});

/**
 * `/autotelic/*` 的请求体（发版复查发现）。
 *
 * 四条路由读 `req.body`、两条读流，而 `ctx.webServer` 预不预读请求体取决于
 * 宿主实现——两套写法必有一半拿不到数据，表现是「点了按钮没反应 / 400 缺 id」。
 * 现在统一走 `bodyOf()`：读过就用，没读就自己读流。
 */
test('路由：/autotelic/correct 三种请求体形态都能拿到 text', async () => {
  const h = await bootHost();
  try {
    const payload = { text: '别在群里提股票' };
    /** ① 常规：宿主没预读，路由自己读流 */
    const byStream = await h.call('/autotelic/correct', { method: 'POST', body: payload });
    assert.equal(byStream.status, 200, `读流路径失败：${JSON.stringify(byStream.json)}`);

    /** ② 宿主预读成对象 */
    const byObject = await h.call('/autotelic/correct', { method: 'POST', preBody: payload });
    assert.equal(byObject.status, 200, `预解析对象路径失败：${JSON.stringify(byObject.json)}`);

    /** ③ 宿主预读成 Buffer（raw-body 中间件的常见形态） */
    const byBuffer = await h.call('/autotelic/correct', {
      method: 'POST',
      preBody: Buffer.from(JSON.stringify(payload), 'utf8'),
    });
    assert.equal(byBuffer.status, 200, `Buffer 路径失败：${JSON.stringify(byBuffer.json)}`);
  } finally { h.off?.(); }
});

test('路由：/autotelic/confirm 预解析的对象里能拿到 id（否则按钮永远 400 缺 id）', async () => {
  const h = await bootHost();
  try {
    const missing = await h.call('/autotelic/confirm', { method: 'POST', preBody: {} });
    assert.equal(missing.status, 400, '真的没 id 才 400');

    const ok = await h.call('/autotelic/confirm', { method: 'POST', preBody: { id: 'tk_not_exist', approve: false } });
    assert.equal(ok.status, 200, `有 id 就该进执行器：${JSON.stringify(ok.json)}`);
    assert.equal(ok.json.ok, true);
  } finally { h.off?.(); }
});

/**
 * 策略源常驻注册（发版复查发现）。
 *
 * 以前只在「启动时目的引擎开着」才 `registerPolicySource`。用户在面板里把
 * 引擎打开后，注册条件不会重新求值 → gate/broker 档一直 deny(policy-error)，
 * 面板提示「去打开目的引擎」照做也没用，只能重启进程。
 */
test('路由：目的引擎关着也常驻注册策略源，打开后不必重启', async () => {
  const h = await bootHost({ ext: { purpose: { enabled: false } } });
  try {
    const r = await h.call('/panel/outbound-policy');
    assert.equal(r.status, 200);
    const src = r.json.outbound?.sources?.purpose;
    assert.ok(src, '启动时关着也必须注册，否则面板里打开后仍然 deny 到重启');
    assert.notEqual(src.state, 'ready', '关着的时候不能报 ready');
  } finally { h.off?.(); }
});

/**
 * 临时安静（面板入口，2026-11-26 补）。
 *
 * 静默状态在**框架**的暂停闸里，宿主只负责转发。这里测的是「路由接通 +
 * 失败兜得住」：测试环境没配 roost 地址，`rpc` 会抛 NO_ADDR，面板必须拿到
 * `ok:false` 和一句人话，而不是 500，也不是一个看起来正常的空表——
 * 后者会让界面显示「这个群现在没静默」，而闸里可能正压着两小时。
 */
test('路由：/gate 没连框架时说读不到，不冒充「没静默」', async () => {
  const h = await bootHost();
  try {
    const r = await h.call('/gate?chatId=g1');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, false);
    assert.match(r.json.message, /读不到暂停闸/);
    assert.deepEqual(r.json.silence, []);
    assert.equal(r.json.mine, 0);
  } finally { h.off?.(); }
});

test('路由：/gate/silence 缺 chatId 直接拒绝', async () => {
  const h = await bootHost();
  try {
    const r = await h.call('/gate/silence', { method: 'POST', preBody: { minutes: 120 } });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, false);
    assert.match(r.json.message, /先选一个群/);
  } finally { h.off?.(); }
});

test('路由：/gate/silence 设不上时把原因带回来（不是 500）', async () => {
  const h = await bootHost();
  try {
    const r = await h.call('/gate/silence', { method: 'POST', preBody: { chatId: 'g1', minutes: 120 } });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, false);
    assert.match(r.json.message, /没设上/);
  } finally { h.off?.(); }
});

test('路由：/gate/silence 只收 POST', async () => {
  const h = await bootHost();
  try {
    const r = await h.call('/gate/silence');
    assert.equal(r.status, 405);
  } finally { h.off?.(); }
});

test('路由：/setup/owner/bind 校验 openid 格式且只收 POST', async () => {
  const h = await bootHost({ setup: { roostDir: join(tmpdir(), 'no-such-roost-bind-xyz') } });
  try {
    const bad = await h.call('/setup/owner/bind', {
      method: 'POST', body: { openid: '有 空格' },
    });
    assert.equal(bad.status, 400);
    assert.match(bad.json.message, /格式不对/);

    const short = await h.call('/setup/owner/bind', {
      method: 'POST', body: { openid: 'ABC' },
    });
    assert.equal(short.status, 400, '太短也要拒');

    /** 宿主预读 body 到 req.body 的形态也要能绑定（bodyOf 而不是裸 readBody） */
    const pre = await h.call('/setup/owner/bind', {
      method: 'POST', preBody: { openid: 'AAAAAAAAAAAAAAAAAA' },
    });
    assert.notEqual(pre.status, 400, '预读 body 不能再被当成缺参数');

    const wrongMethod = await h.call('/setup/owner/bind');
    assert.equal(wrongMethod.status, 405);
  } finally { h.off?.(); }
});

test('路由：/setup/owner/bind 在框架没起/不支持时回 426，不写 dsh config', async () => {
  const h = await bootHost({ setup: { roostDir: join(tmpdir(), 'no-such-roost-bind-xyz') } });
  try {
    const before = readFileSync(join(h.dir, 'config.json'), 'utf8');
    const r = await h.call('/setup/owner/bind', {
      method: 'POST', body: { openid: 'AAAAAAAAAAAAAAAAAA' },
    });
    assert.equal(r.status, 426);
    assert.equal(r.json.code, 'OWNERS_API_UNSUPPORTED');
    assert.match(r.json.message, /v1\.1\.17/);
    assert.equal(readFileSync(join(h.dir, 'config.json'), 'utf8'), before, '不该写 dsh-roost 自己的 config');
  } finally { h.off?.(); }
});

test('路由：/setup/owner/bind 保留「最后一人不能解绑」与 404 降级守卫', () => {
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.match(host, /LAST_OWNER/, '要有最后一人保护的错误码');
  assert.match(host, /current\.length === 1/, '只留一个主人时拒绝解绑');
  assert.match(host, /OWNERS_API_UNSUPPORTED/, '旧框架要有明确降级码');
  assert.match(host, /setup\.bindOwner\(openid, remove\)/, '绑定要委托给 setup 层写框架 config');
  assert.doesNotMatch(host, /patchConfig\(\{ owners:/, '不得把框架 owners 写进 dsh config');
});

/* ---------------- 问题反馈（2026-11-27） ---------------- */

/**
 * 这组测试真打路由，不看源码字符串。
 *
 * 弹窗最怕的失败方式是「看着有、点开是错的」：版本号读成空、数据目录指到
 * 别处、日志尾部把 token 一起贴进群里。纯函数测试覆盖不到「host 里到底
 * 传了哪个值进来」，只有在这里真跑一遍才看得出来。
 */
test('路由：/support/info 给出真实版本、数据目录与日志信息', async () => {
  /** 指一个不存在的框架目录：断言「没装框架」这条分支，别让开发机上真装的那份干扰 */
  const h = await bootHost({ setup: { roostDir: join(tmpdir(), 'no-such-roost-support-xyz') } });
  try {
    const r = await h.call('/support/info');
    assert.equal(r.status, 200);
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(r.json.version, pkg.version, '版本必须是包里那一份，不能自己拼');
    assert.equal(r.json.dataDir, h.dir, 'dataDir 必须是宿主真正在用的那个目录');
    assert.equal(r.json.platform, process.platform);
    assert.equal(r.json.group, '1130901545');
    assert.equal(r.json.logs.panel.kind, 'memory');
    assert.equal(r.json.logs.panel.max, 400);
    assert.match(r.json.logs.activate.path, /activate-error\.log$/);
    assert.equal(r.json.logs.framework.installed, false, '临时目录里没装框架，不该报成错误');
    assert.ok(r.json.diagnostics.includes(pkg.version), '诊断信息里要有版本');
    assert.ok(r.json.diagnostics.includes(h.dir), '诊断信息里要有数据目录');
    const raw = JSON.stringify(r.json);
    assert.ok(!/sk-[A-Za-z0-9]{16,}|access_token/i.test(raw), '这个接口不该带任何凭据');
  } finally { h.off?.(); }
});

test('路由：/support/faq 直接读随包 README（断网也能看）', async () => {
  const h = await bootHost();
  try {
    const r = await h.call('/support/faq');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.items.length, 8);
    assert.match(r.json.items[0].q, /401|不回/);
    assert.ok(r.json.items.every((x) => x.a.length > 10), '答案不能是空的');
  } finally { h.off?.(); }
});

test('路由：/support/log-tail 没有出错记录是正常状态，不是 404', async () => {
  const h = await bootHost();
  try {
    const r = await h.call('/support/log-tail?which=activate');
    assert.equal(r.status, 200, '「没有出错记录」是好消息，不该用错误码表示');
    assert.equal(r.json.ok, true);
    assert.equal(r.json.exists, false);
    assert.equal(r.json.text, '');
  } finally { h.off?.(); }
});

test('路由：/support/log-tail 读尾部并脱敏（这段要贴到群里）', async () => {
  const h = await bootHost();
  try {
    writeFileSync(join(h.dir, 'activate-error.log'), 'Error: token=abcdef123456\nstack line\n');
    const r = await h.call('/support/log-tail?which=activate');
    assert.equal(r.status, 200);
    assert.equal(r.json.exists, true);
    assert.ok(r.json.text.includes('stack line'));
    assert.ok(!r.json.text.includes('abcdef123456'), '日志尾部必须过 redactText');
  } finally { h.off?.(); }
});

test('路由：/support/log-tail 不认框架日志与任意 which', async () => {
  const h = await bootHost();
  try {
    /** 框架日志是另一个进程的大文件，接口层面直接不提供读取 */
    for (const w of ['framework', 'bot', '', '../config.json']) {
      const r = await h.call('/support/log-tail?which=' + encodeURIComponent(w));
      assert.equal(r.status, 400, `which=${w} 不该被接受`);
    }
  } finally { h.off?.(); }
});

test('路由：/support/open 只认枚举，未知目标直接 400（不执行打开）', async () => {
  const h = await bootHost();
  try {
    for (const w of ['/etc/passwd', '..', 'C://Windows', '']) {
      const r = await h.call('/support/open', { method: 'POST', body: { which: w } });
      assert.equal(r.status, 400, `which=${w} 不该被接受`);
    }
  } finally { h.off?.(); }
});

/**
 * 打开目录：两个图片目录是 2026-12-04 新加的枚举值。
 *
 * 这里要覆盖的是**作用域**：`ledger-media` 分支要调 `roost.rpc`，
 * 而 `roost` 定义在更外层——写错层级时面板不会报编译错，只会在用户
 * 点「打开」那一刻抛 ReferenceError。测一下才知道接线对不对。
 */
test('路由：/support/open 认 chat-images，框架不可达时 ledger-media 说清原因', async () => {
  const h = await bootHost();
  try {
    const ok = await h.call('/support/open', { method: 'POST', body: { which: 'chat-images' } });
    assert.equal(ok.status, 200, '本插件自己的缓存目录不依赖框架，必须能打开（不存在就建）');

    const miss = await h.call('/support/open', { method: 'POST', body: { which: 'ledger-media' } });
    assert.equal(miss.status, 400);
    assert.match(String(miss.json.message), /框架没报图片目录/, '要说清为什么打不开，不能说「目录不在了」');
  } finally { h.off?.(); }
});

/* ---------------- 第二批：诊断包与最近 error（2026-11-27） ---------------- */
test('路由：/support/info 带最近 error 的槽位（没有时是空数组，不是 undefined）', async () => {
  const h = await bootHost();
  try {
    const r = await h.call('/support/info');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json.recentErrors), '前端直接 map 它，undefined 会让弹窗白屏');
    assert.deepEqual(r.json.recentErrors, [], '临时环境里没跑过消息，不该凭空造 error');
    /**
     * 计数不钉死 0：宿主启动期自己会记 warn（框架目录没配之类），
     * 那是真实发生的，跟这条测试要验的东西无关。
     */
    assert.equal(typeof r.json.errorCount, 'number', 'errorCount 要给数字，前端拿来显示「共 N 条」');
    assert.equal(typeof r.json.warnCount, 'number');
    assert.ok(r.json.errorCount >= r.json.recentErrors.length, '最近 3 条不能比总数还多');
  } finally { h.off?.(); }
});

test('路由：/support/bundle 真写出文件，落在数据目录，且把日志也写进去', async () => {
  const h = await bootHost();
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const a = await h.call('/support/bundle', { method: 'POST', body: {} });
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.equal(a.json.ok, true);
    assert.equal(dirname(a.json.path), h.dir, '文件必须落在数据目录——用户要去那里找');
    assert.match(a.json.name, /^support-\d{8}-\d{6}(-\d+)?\.txt$/);
    assert.ok(a.json.size > 0);

    const text = readFileSync(a.json.path, 'utf8');
    assert.ok(text.includes(pkg.version), '诊断包第一屏要有版本');
    assert.ok(text.includes(h.dir), '诊断包要有数据目录');
    assert.ok(text.includes('[面板日志]'), '要有一段日志，哪怕它是空的');
    assert.ok(text.includes('含本机路径'), '要提醒用户发出去之前看一眼');

    /**
     * 连点两次：同名文件不能互相覆盖，且第二个文件里要看得到第一次留下的日志。
     * 后半句才是重点——它顺带证明了「日志真的被写进文件」，不用去 host 里塞假数据。
     */
    const b = await h.call('/support/bundle', { method: 'POST', body: {} });
    assert.equal(b.json.ok, true);
    assert.notEqual(b.json.path, a.json.path, '同一秒连点两次会覆盖前一个文件，用户会以为导出丢了');
    assert.ok(existsSync(a.json.path), '前一个文件不能被删');
    const text2 = readFileSync(b.json.path, 'utf8');
    assert.ok(text2.includes(a.json.name), '「导出诊断包」这个动作本身该记进面板日志');
  } finally { h.off?.(); }
});

test('路由：/support/bundle 带上功能摘要与脱敏配置，假密钥不能落进文件', async () => {
  const h = await bootHost();
  try {
    const file = join(h.dir, 'config.json');
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({
      ...raw,
      tts: { ...(raw.tts || {}), enabled: true, apiKey: 'FAKE-TTS-KEY-1234567890' },
      server: { ...(raw.server || {}), token: 'FAKE-PANEL-TOKEN-123456' },
    }, null, 2));
    const r = await h.call('/support/bundle', { method: 'POST', body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const text = readFileSync(r.json.path, 'utf8');
    assert.match(text, /\[配置与功能\]/);
    assert.match(text, /\[功能开关 · dsh-roost\]/);
    assert.match(text, /开 总开关（botEnabled）/);
    assert.match(text, /\[dsh-roost 配置原文（已脱敏）\]/);
    for (const s of ['FAKE-TTS-KEY-1234567890', 'FAKE-PANEL-TOKEN-123456']) {
      assert.equal(text.includes(s), false, `假密钥 ${s} 写进了诊断包`);
    }
  } finally { h.off?.(); }
});

test('路由：/support/reset-settings 没有确认词直接拒，带确认词只重置 dsh 设置', async () => {
  const h = await bootHost();
  try {
    const file = join(h.dir, 'config.json');
    const before = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({
      ...before,
      enabled: false,
      dryRun: true,
      setup: { ...(before.setup || {}), roostDir: 'D:\\my-roost', wizardVersion: 1 },
      server: { port: 18888, token: 'panel-token' },
      roostHost: { ...(before.roostHost || {}), enabled: true, url: 'http://127.0.0.1:6801', token: 'host-token' },
    }, null, 2));
    const raw = readFileSync(file, 'utf8');

    const bad = await h.call('/support/reset-settings', {
      method: 'POST', body: { side: 'dsh' },
    });
    assert.equal(bad.status, 400);
    assert.equal(readFileSync(file, 'utf8'), raw, '没确认词时一个字节都不能改');

    const ok = await h.call('/support/reset-settings', {
      method: 'POST', body: { side: 'dsh', confirm: 'RESET' },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const after = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(after.enabled, true, '开关要回默认');
    assert.equal(after.dryRun, false);
    assert.equal(after.server.port, 18888, '端口是连接引导，不能重置');
    assert.equal(after.server.token, 'panel-token');
    assert.equal(after.setup.roostDir, 'D:\\my-roost');
    assert.equal(after.roostHost.token, 'host-token');
  } finally { h.off?.(); }
});

test('路由：/support/clear-data 只挪不删；没有确认词不动任何东西', async () => {
  const h = await bootHost();
  try {
    const memory = join(h.dir, 'memory.json');
    const config = join(h.dir, 'config.json');
    writeFileSync(memory, 'FAKE-MEMORY-CONTENT');
    const raw = readFileSync(memory, 'utf8');

    const bad = await h.call('/support/clear-data', {
      method: 'POST', body: { side: 'dsh' },
    });
    assert.equal(bad.status, 400);
    assert.equal(readFileSync(memory, 'utf8'), raw);

    const ok = await h.call('/support/clear-data', {
      method: 'POST', body: { side: 'dsh', confirm: 'CLEAR' },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.ok, true);
    assert.equal(existsSync(memory), false, '清掉后数据目录里不该还有');
    assert.equal(existsSync(config), true, '配置是设置，不能被清');
    assert.ok(ok.json.backupDirs.length === 1);
    assert.equal(existsSync(join(ok.json.backupDirs[0], 'memory.json')), true, '必须能在备份里找到原文');
    assert.equal(readFileSync(join(ok.json.backupDirs[0], 'memory.json'), 'utf8'), raw, '备份内容要逐字一致');
  } finally { h.off?.(); }
});

test('路由：/support/open 的 framework-web 在没装框架时拒绝，并说清下一步', async () => {
  /** 指向一个不存在的框架目录：正好是「还没装」那种干净状态，不会误开浏览器 */
  const h = await bootHost({ setup: { roostDir: join(tmpdir(), 'no-such-roost-fwweb-' + Date.now()) } });
  try {
    const r = await h.call('/support/open', { method: 'POST', body: { which: 'framework-web' } });
    assert.equal(r.status, 400, '没装框架就不该去打开它的网页');
    assert.match(r.json.message, /框架/);
    /** 只说「打开失败」等于没说：用户要知道自己该先干什么 */
    assert.match(r.json.message, /装|启动|运行/);
    assert.equal(r.json.target, undefined, '失败时不该把拼到一半的地址回传');
  } finally { h.off?.(); }
});

test('路由：/status 逐块容错 —— 畸形 usage.json 不再让整条接口 500', async () => {
  // 2026-11-29 真机：另一个插件把 days[日期] 写成记录数组，
  // usage.summary() 取 b.total['uncached'] 抛 TypeError，
  // 整个 /status 500，面板只显示「读不到宿主状态」。
  const h = await bootHost();
  try {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    writeFileSync(join(h.dir, 'usage.json'), JSON.stringify({
      version: 2,
      days: { [day]: [{ at: Date.now(), module: '别的插件', in: 100, out: 10 }] },
    }), 'utf8');

    const r = await h.call('/status');
    assert.equal(r.status, 200, '单个子系统抛错不该拖垮整条响应');
    assert.equal(r.json.ok, true);
    /**
     * 2026-11-29 复核：原断言 `Array.isArray(statusErrors)` 是空转 ——
     * 数组恒在，哪怕清洗后根本没抛错也过。现在 usage.sanitizeDays 会先把
     * 畸形天桶洗干净，取值不再抛，所以这里应当**没有**报错项；若哪天
     * 有人撤掉清洗让 TypeError 回来，这条会立刻失败（statusErrors 非空）。
     */
    assert.deepEqual(r.json.statusErrors, [], '清洗生效：没有子系统在取值时抛错');
    assert.equal(r.json.today.uncached, 0, '认不出的数据按 0 算');
    assert.ok(r.json.roost !== undefined, '其余字段必须照常返回');
  } finally { h.off?.(); }
});

test('路由：/status 的今日用量确实来自 data/usage.json', async () => {
  // 文件名不改（现网历史数据都在这里）。这条锁住路径：谁把它挪走，
  // 「读不到文件」和「读到空天」在 today.uncached === 0 上分不出来，
  // 会静默失效。写 123 才能区分。
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  const h = await bootHost();
  try {
    writeFileSync(join(h.dir, 'usage.json'), JSON.stringify({
      days: { [day]: { total: { uncached: 123, cacheRead: 0, cacheWrite: 0, output: 0, turns: 1 }, chats: {} } },
    }), 'utf8');
    const r = await h.call('/status');
    assert.equal(r.status, 200);
    assert.equal(r.json.today.uncached, 123, '记账文件路径不能变');
    assert.deepEqual(r.json.statusErrors, [], '正常数据不该有任何降级');
  } finally { h.off?.(); }
});

test('用量来源：/usage 带 bySource/days[].sources 形状，畸形 sources 不炸', async () => {
  const h = await bootHost();
  try {
    const now = Date.now();
    const d = new Date(now);
    const p = (n) => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    const ddir = join(h.dir, 'usage', 'days');
    mkdirSync(ddir, { recursive: true });
    writeFileSync(join(ddir, `${day}.json`), JSON.stringify({
      total: { uncached: 30, cacheRead: 0, cacheWrite: 0, output: 0, turns: 1 },
      chats: {},
      sources: {
        chat: { total: { uncached: 10, cacheRead: 0, cacheWrite: 0, output: 0, turns: 1 }, models: {} },
        bogus: { total: { uncached: 99, turns: 1 } },
      },
      sourceExts: 'bad',
    }), 'utf8');
    const r = await h.call('/usage?days=7');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.ok(r.json.bySource && typeof r.json.bySource === 'object' && !Array.isArray(r.json.bySource), 'bySource 应是对象');
    assert.equal(r.json.total.uncached, 30, '畸形 sources 不影响 total');
    assert.equal(r.json.bySource.chat.uncached, 10);
    assert.equal(r.json.bySource.unknown.uncached, 20);
    assert.equal(r.json.bySource.bogus, undefined, '非法来源键被丢弃');
    assert.ok(Array.isArray(r.json.days));
    for (const row of r.json.days) {
      assert.ok(row.sources && typeof row.sources === 'object' && !Array.isArray(row.sources), 'days[].sources 应是对象');
    }
  } finally { h.off?.(); }
});
