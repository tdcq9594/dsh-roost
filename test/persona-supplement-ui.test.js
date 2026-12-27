/**
 * U40 批 B · 人格「现场教学」面板路由 + 客户端只读小节单测。
 *
 * 路由用真 host（temp dataDir，不写真实 personas/）；client 用源码/产物切片。
 */
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { createPersonaSupplementStore } from '../src/persona-supplement.js';

const noop = () => () => {};
const src = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

/** 避免 host 启动时的网络探测打到真实地址（同 routes.test.js） */
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

async function bootHost(seedFn) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-sup-ui-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ persona: { current: 'default' } }), 'utf8');
  if (seedFn) seedFn(dir);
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
        routes.set(r.path, r);
        return noop;
      },
    },
    config: {},
    logger: { info: () => {}, warn: (m) => logs.push(m), error: (m) => logs.push(m), debug: () => {} },
    effect: (cb, label) => {
      if (String(label).includes('收消息服务')) return noop;
      const off = cb();
      return typeof off === 'function' ? off : noop;
    },
    on: () => noop,
  };

  const url = new URL('../src/host.js', import.meta.url);
  url.searchParams.set('t', String(Date.now()) + Math.random());
  const host = await import(url.href);
  const off = host.apply(fakeCtx);

  const call = async (path, { method = 'GET', body = null, headers = {}, peer = undefined } = {}) => {
    const route = routes.get('/roost/api' + path.split('?')[0]);
    if (!route) throw new Error(`路由没注册：${path}`);
    let raw = '';
    let statusCode = 0;
    const resHeaders = {};
    const res = {
      set statusCode(v) { statusCode = Number(v) || statusCode; },
      get statusCode() { return statusCode; },
      headers: resHeaders,
      setHeader(k, v) { resHeaders[String(k).toLowerCase()] = v; },
      writeHead(code, hs) {
        statusCode = Number(code) || statusCode;
        for (const [k, v] of Object.entries(hs || {})) resHeaders[String(k).toLowerCase()] = v;
        return res;
      },
      end(s) { raw = s == null ? '' : String(s); },
    };
    const req = {
      url: path,
      method,
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin', ...headers },
      [Symbol.asyncIterator]: async function* () {
        if (body !== null) yield Buffer.from(JSON.stringify(body));
      },
    };
    await Promise.resolve(route.handler(req, res, peer));
    let json = null;
    try { json = raw ? JSON.parse(raw) : null; } catch {}
    return { status: statusCode, json, raw };
  };

  const close = () => {
    try { off?.(); } catch {}
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  };
  return { dir, call, routes, logs, close };
}

const readAudit = (dir) => {
  const f = join(dir, 'audit.log');
  if (!existsSync(f)) return [];
  return readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
};
const supFile = (dir, id) => join(dir, 'personas', '.supplements', `${id}.md`);
const groupFile = (dir, id, chatId) => join(
  dir, 'personas', '.supplements', id, 'groups',
  `${createHash('sha256').update(chatId, 'utf8').digest('hex')}.md`,
);

/* ---------------- 路由：GET ---------------- */

test('GET /personas/supplement：空补全返回空串/空数组（不是 404）；非法 id 按 /personas/read 口径 400/404', async () => {
  const h = await bootHost();
  try {
    const empty = await h.call('/personas/supplement?id=default');
    assert.equal(empty.status, 200);
    assert.equal(empty.json.ok, true);
    assert.equal(empty.json.id, 'default');
    assert.equal(empty.json.supplement, '');
    assert.equal(empty.json.group, '');
    assert.deepEqual(empty.json.lines, { persona: [], group: [] });

    const noId = await h.call('/personas/supplement');
    assert.equal(noId.status, 400);
    assert.equal(noId.json.ok, false);

    const unsafe = await h.call('/personas/supplement?id=' + encodeURIComponent('../default'));
    assert.equal(unsafe.status, 400, '路径穿越 id 必须拒');
    assert.equal(unsafe.json.ok, false);

    const missing = await h.call('/personas/supplement?id=no-such-persona');
    assert.equal(missing.status, 404);
    assert.equal(missing.json.ok, false);
  } finally { h.close(); }
});

test('GET /personas/supplement：返回全局补全行；给了 chatId 才读该群补全，不给不泄漏群内容', async () => {
  const h = await bootHost((dir) => {
    const store = createPersonaSupplementStore({ dataDir: dir });
    store.apply({ personaId: 'default', action: 'append', content: '不要用「好的呢」，改成「嗯」' });
    store.apply({ personaId: 'default', action: 'append', content: '有人提考试时不说加油' });
    store.apply({ personaId: 'default', scope: 'group', chatId: 'g1', action: 'append', content: '在本群不提分数' });
  });
  try {
    const g = await h.call('/personas/supplement?id=default');
    assert.equal(g.status, 200);
    assert.equal(g.json.supplement, '不要用「好的呢」，改成「嗯」\n有人提考试时不说加油');
    assert.deepEqual(g.json.lines.persona, ['不要用「好的呢」，改成「嗯」', '有人提考试时不说加油']);
    assert.equal(g.json.group, '', '没给 chatId 不返回群补全');
    assert.deepEqual(g.json.lines.group, []);

    const withChat = await h.call('/personas/supplement?id=default&chatId=g1');
    assert.equal(withChat.status, 200);
    assert.equal(withChat.json.group, '在本群不提分数');
    assert.deepEqual(withChat.json.lines.group, ['在本群不提分数']);
    assert.deepEqual(withChat.json.lines.persona, ['不要用「好的呢」，改成「嗯」', '有人提考试时不说加油']);

    const otherChat = await h.call('/personas/supplement?id=default&chatId=g2');
    assert.equal(otherChat.json.group, '', '别的群看不到 g1 的补全');
    assert.deepEqual(otherChat.json.lines.group, []);
  } finally { h.close(); }
});

/* ---------------- 路由：remove ---------------- */

test('POST /personas/supplement/remove：删一行后 GET 与盘上 .supplements/<id>.md 同步，历史追加 remove 记录', async () => {
  const h = await bootHost((dir) => {
    const store = createPersonaSupplementStore({ dataDir: dir });
    store.apply({ personaId: 'default', action: 'append', content: '规则一' });
    store.apply({ personaId: 'default', action: 'append', content: '规则二' });
  });
  try {
    const r = await h.call('/personas/supplement/remove', {
      method: 'POST',
      body: { id: 'default', scope: 'persona', line: '规则一' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.removed, true);
    assert.equal(r.json.supplement, '规则二');

    const disk = readFileSync(supFile(h.dir, 'default'), 'utf8');
    assert.equal(disk, '规则二\n', '盘上文件要同步删掉这一行');

    const g = await h.call('/personas/supplement?id=default');
    assert.equal(g.json.supplement, '规则二');
    assert.deepEqual(g.json.lines.persona, ['规则二']);

    const hist = JSON.parse(readFileSync(join(h.dir, 'personas', '.supplements-history.json'), 'utf8'));
    assert.equal(hist.length, 3, '两次 append + 一次 remove');
    const last = hist[hist.length - 1];
    assert.equal(last.action, 'remove');
    assert.equal(last.scope, 'persona');
    assert.equal(last.personaId, 'default');
    assert.equal(last.before, '规则一\n规则二');
    assert.equal(last.after, '规则二');
  } finally { h.close(); }
});

test('POST /personas/supplement/remove：不存在的行 404 明确文案且不改文件；缺 line / 非法 scope 400', async () => {
  const h = await bootHost((dir) => {
    const store = createPersonaSupplementStore({ dataDir: dir });
    store.apply({ personaId: 'default', action: 'append', content: '规则一' });
  });
  try {
    const before = readFileSync(supFile(h.dir, 'default'), 'utf8');
    const miss = await h.call('/personas/supplement/remove', {
      method: 'POST',
      body: { id: 'default', scope: 'persona', line: '不存在的规则' },
    });
    assert.equal(miss.status, 404);
    assert.equal(miss.json.ok, false);
    assert.match(miss.json.message, /找不到/);
    assert.equal(readFileSync(supFile(h.dir, 'default'), 'utf8'), before, '拒绝时文件不变');

    const noLine = await h.call('/personas/supplement/remove', {
      method: 'POST', body: { id: 'default', scope: 'persona', line: '   ' },
    });
    assert.equal(noLine.status, 400);

    const badScope = await h.call('/personas/supplement/remove', {
      method: 'POST', body: { id: 'default', scope: 'global', line: '规则一' },
    });
    assert.equal(badScope.status, 400);

    const noChat = await h.call('/personas/supplement/remove', {
      method: 'POST', body: { id: 'default', scope: 'group', line: '规则一' },
    });
    assert.equal(noChat.status, 400, '群补全必须带 chatId');

    const noPersona = await h.call('/personas/supplement/remove', {
      method: 'POST', body: { id: 'no-such-persona', scope: 'persona', line: '规则一' },
    });
    assert.equal(noPersona.status, 404);
  } finally { h.close(); }
});

test('POST /personas/supplement/remove：写盘失败回 500（不静默成功）', async () => {
  const h = await bootHost((dir) => {
    const store = createPersonaSupplementStore({ dataDir: dir });
    store.apply({ personaId: 'default', action: 'append', content: '规则一' });
    /** 把历史文件换成目录，pushHistory 的原子写会抛错 */
    rmSync(join(dir, 'personas', '.supplements-history.json'), { force: true });
    mkdirSync(join(dir, 'personas', '.supplements-history.json'), { recursive: true });
  });
  try {
    const r = await h.call('/personas/supplement/remove', {
      method: 'POST',
      body: { id: 'default', scope: 'persona', line: '规则一' },
    });
    assert.equal(r.status, 500);
    assert.equal(r.json.ok, false);
    assert.match(r.json.message, /失败/);
    assert.equal(readFileSync(supFile(h.dir, 'default'), 'utf8'), '规则一\n', '写盘失败时补全文件不应被改动');
  } finally { h.close(); }
});

/* ---------------- 路由：undo ---------------- */

test('POST /personas/supplement/undo：恢复刚删掉的行并返回恢复后文本；无记录 404', async () => {
  const h = await bootHost((dir) => {
    const store = createPersonaSupplementStore({ dataDir: dir });
    store.apply({ personaId: 'default', action: 'append', content: '规则一' });
    store.apply({ personaId: 'default', action: 'append', content: '规则二' });
  });
  try {
    const rm = await h.call('/personas/supplement/remove', {
      method: 'POST', body: { id: 'default', scope: 'persona', line: '规则一' },
    });
    assert.equal(rm.status, 200);

    const un = await h.call('/personas/supplement/undo', {
      method: 'POST', body: { id: 'default', scope: 'persona' },
    });
    assert.equal(un.status, 200);
    assert.equal(un.json.ok, true);
    assert.equal(un.json.restored, true);
    assert.equal(un.json.text, '规则一\n规则二');
    assert.equal(un.json.supplement, '规则一\n规则二');

    const disk = readFileSync(supFile(h.dir, 'default'), 'utf8');
    assert.equal(disk, '规则一\n规则二\n');

    const g = await h.call('/personas/supplement?id=default');
    assert.deepEqual(g.json.lines.persona, ['规则一', '规则二']);

    /** 连续 undo：再撤一次回到第二条 append 之前 */
    const twice = await h.call('/personas/supplement/undo', {
      method: 'POST', body: { id: 'default', scope: 'persona' },
    });
    assert.equal(twice.status, 200);
    assert.equal(twice.json.text, '规则一');

    /** 没有任何历史的另一个人格 → 明确 404 */
    const none = await h.call('/personas/supplement/undo', {
      method: 'POST', body: { id: 'teacher', scope: 'persona' },
    });
    assert.equal(none.status, 404);
    assert.equal(none.json.ok, false);
  } finally { h.close(); }
});

test('群补全 scope=group（带 chatId）：remove 只改该群文件、不动全局；undo 只恢复该群', async () => {
  const h = await bootHost((dir) => {
    const store = createPersonaSupplementStore({ dataDir: dir });
    store.apply({ personaId: 'default', action: 'append', content: '全局规则' });
    store.apply({ personaId: 'default', scope: 'group', chatId: 'g1', action: 'append', content: '本群规则一' });
    store.apply({ personaId: 'default', scope: 'group', chatId: 'g1', action: 'append', content: '本群规则二' });
    store.apply({ personaId: 'default', scope: 'group', chatId: 'g2', action: 'append', content: '二群规则' });
  });
  try {
    const rm = await h.call('/personas/supplement/remove', {
      method: 'POST', body: { id: 'default', scope: 'group', chatId: 'g1', line: '本群规则一' },
    });
    assert.equal(rm.status, 200);
    assert.equal(rm.json.removed, true);
    assert.equal(rm.json.group, '本群规则二');
    assert.equal(rm.json.supplement, '全局规则', '删群规则不能动全局');

    assert.equal(readFileSync(groupFile(h.dir, 'default', 'g1'), 'utf8'), '本群规则二\n');
    assert.equal(readFileSync(groupFile(h.dir, 'default', 'g2'), 'utf8'), '二群规则\n', '别的群不受影响');
    assert.equal(readFileSync(supFile(h.dir, 'default'), 'utf8'), '全局规则\n');

    const g = await h.call('/personas/supplement?id=default&chatId=g1');
    assert.equal(g.json.group, '本群规则二');
    assert.deepEqual(g.json.lines.group, ['本群规则二']);

    const un = await h.call('/personas/supplement/undo', {
      method: 'POST', body: { id: 'default', scope: 'group', chatId: 'g1' },
    });
    assert.equal(un.status, 200);
    assert.equal(un.json.text, '本群规则一\n本群规则二');
    assert.equal(readFileSync(groupFile(h.dir, 'default', 'g1'), 'utf8'), '本群规则一\n本群规则二\n');

    const noChatUndo = await h.call('/personas/supplement/undo', {
      method: 'POST', body: { id: 'default', scope: 'group' },
    });
    assert.equal(noChatUndo.status, 400);
  } finally { h.close(); }
});

/* ---------------- 审计 / 栅栏 ---------------- */

test('审计：成功与失败都写 audit，op 区分 get/remove/undo，整份 audit.log 不含规则正文', async () => {
  const secret = '这是一条绝不能进审计的规则正文';
  const h = await bootHost((dir) => {
    const store = createPersonaSupplementStore({ dataDir: dir });
    store.apply({ personaId: 'default', action: 'append', content: secret });
  });
  try {
    const okGet = await h.call('/personas/supplement?id=default');
    assert.equal(okGet.status, 200);
    const badGet = await h.call('/personas/supplement?id=no-such');
    assert.equal(badGet.status, 404);
    const okRm = await h.call('/personas/supplement/remove', {
      method: 'POST', body: { id: 'default', scope: 'persona', line: secret },
    });
    assert.equal(okRm.status, 200);
    const missRm = await h.call('/personas/supplement/remove', {
      method: 'POST', body: { id: 'default', scope: 'persona', line: secret },
    });
    assert.equal(missRm.status, 404);
    const okUndo = await h.call('/personas/supplement/undo', {
      method: 'POST', body: { id: 'default', scope: 'persona' },
    });
    assert.equal(okUndo.status, 200);
    const badUndo = await h.call('/personas/supplement/undo', {
      method: 'POST', body: { id: 'teacher', scope: 'persona' },
    });
    assert.equal(badUndo.status, 404);

    const raw = readFileSync(join(h.dir, 'audit.log'), 'utf8');
    assert.equal(raw.includes(secret), false, '审计日志不能含规则正文');
    const rows = readAudit(h.dir);
    const ops = rows.map((r) => r.op);
    assert.ok(ops.includes('persona.supplement.get'));
    assert.ok(ops.includes('persona.supplement.remove'));
    assert.ok(ops.includes('persona.supplement.undo'));
    const notes = rows.map((r) => String(r.note || ''));
    assert.ok(notes.some((n) => /^ok /.test(n)), '成功要记 ok');
    assert.ok(notes.some((n) => /^fail /.test(n)), '失败要记 fail');
    assert.ok(notes.every((n) => !n.includes(secret)));
    for (const r of rows) {
      assert.ok(Object.keys(r).every((k) => ['at', 'op', 'chatId', 'peer', 'peerId', 'note'].includes(k)));
    }
  } finally { h.close(); }
});

test('鉴权：既有 route() 栅栏拦非 owner——旧宿主跨站/非回环 Host 403，新宿主非 owner Peer 403', async () => {
  const h = await bootHost((dir) => {
    const store = createPersonaSupplementStore({ dataDir: dir });
    store.apply({ personaId: 'default', action: 'append', content: '规则一' });
  });
  try {
    const before = readFileSync(supFile(h.dir, 'default'), 'utf8');

    const oldForeign = await h.call('/personas/supplement?id=default', {
      headers: { host: 'evil.example.com' },
    });
    assert.equal(oldForeign.status, 403, '非回环 Host 必须被拒');

    const newMember = await h.call('/personas/supplement/remove', {
      method: 'POST',
      body: { id: 'default', scope: 'persona', line: '规则一' },
      peer: { id: 'p-member', principal: { kind: 'member' } },
    });
    assert.equal(newMember.status, 403, '非 owner Peer 必须被拒');
    assert.equal(readFileSync(supFile(h.dir, 'default'), 'utf8'), before, '被拒请求不得改文件');
    assert.equal(existsSync(join(h.dir, 'audit.log')), false, '被栅栏拦下的请求不进 handler，不写审计');
  } finally { h.close(); }
});

/* ---------------- 客户端 / 产物切片 ---------------- */

test('客户端切片：编辑弹窗有只读小节「已教规则（补全）」、三条路由调用，且无自由编辑输入框', () => {
  const client = readClientSource('client-src/client.ts');
  assert.ok(client.includes('已教规则（补全）'), '缺只读小节标题');
  assert.ok(client.includes("get('/personas/supplement?id='"), '进入编辑要拉补全');
  assert.ok(client.includes("post('/personas/supplement/remove'"), '缺删掉按钮调用');
  assert.ok(client.includes("post('/personas/supplement/undo'"), '缺撤销最近一次调用');
  assert.ok(client.includes('还没有教过规则'), '空列表要有提示');
  assert.ok(client.includes('删掉'), '每行要有删掉按钮');
  assert.ok(client.includes('撤销最近一次'), '底部要有撤销按钮');

  /** 无 editId 不请求：loadSupplement 开头有空 id 守卫，effect 只在 editId 变化时调用 */
  assert.match(client, /if \(!id\) \{[\s\S]{0,120}return/);
  assert.match(client, /useEffect\(\(\) => \{ loadSupplement\(editId\) \}, \[editId, loadSupplement\]\)/);

  /** 只读小节里不得出现自由编辑输入框（textarea / input / contentEditable） */
  const iStart = client.indexOf('U40 批 B：已教规则（补全）只读小节');
  assert.ok(iStart > 0, '找不到只读小节注释锚点');
  const block = client.slice(iStart, client.indexOf("'撤销最近一次')", iStart) + 200);
  assert.equal(/<textarea|['"]textarea['"]|createElement\(['"]textarea/.test(block), false, '不得新增 textarea');
  assert.equal(/<input|['"]input['"]|contentEditable/.test(block), false, '不得新增输入框');
  assert.equal(/onChange\s*:/.test(block), false, '只读小节不应有 onChange 编辑回调');
});

test('产物切片：client/client.js 与 src/host.js 已同步；未新增 /v1 路由', () => {
  const clientJs = src('client/client.js');
  assert.ok(clientJs.includes('已教规则（补全）'));
  assert.ok(clientJs.includes('/personas/supplement/remove'));
  assert.ok(clientJs.includes('/personas/supplement/undo'));

  const hostJs = src('src/host.js');
  assert.match(hostJs, /'\/personas\/supplement'/);
  assert.match(hostJs, /'\/personas\/supplement\/remove'/);
  assert.match(hostJs, /'\/personas\/supplement\/undo'/);

  const hostTs = src('ts-src/host.ts');
  assert.equal(/\/v1\/personas\/supplement/.test(hostTs), false, '不得在 /v1 新增路由');
});
