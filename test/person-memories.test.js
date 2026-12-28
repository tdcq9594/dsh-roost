/**
 * U45 批 B1 · 人物墙补闭环 + 「关于此人的记忆」分页。
 *
 * 真 host 路由（临时 dataDir，不起真服务）+ 客户端源码/渲染断言；
 * 对应子方案 §5 测试 1–9（另附纯函数 2 条）。
 */
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJournal } from '../src/journal.js';
import { freePort } from './free-port-helper.js';

const noop = () => () => {};
const logFn = () => {};

async function boot({ profiles, memory, persons, journalRows = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-pm-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const cleanups = [];
  writeFileSync(join(data, 'config.json'), JSON.stringify({
    server: { port: await freePort() },
    ownerAliases: ['owner1'],
    memory: { enabled: true },
    profiles: { enabled: true },
  }), 'utf8');
  writeFileSync(join(data, 'profiles.json'), JSON.stringify(profiles ?? [
    { key: 'u123', name: '小明', impression: '爱打球', tips: '聊球话多', at: 1, hits: 2 },
  ]), 'utf8');
  if (memory) writeFileSync(join(data, 'memory.json'), JSON.stringify(memory), 'utf8');
  if (persons) writeFileSync(join(data, 'persons.json'), JSON.stringify(persons), 'utf8');
  if (journalRows.length) {
    const j = createJournal({ file: join(data, 'journal.sqlite'), log: logFn });
    for (const r of journalRows) j.add(r);
    j.close();
  }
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
  const host = await import(`../src/host.js?pm=${Date.now()}-${Math.random()}`);
  host.apply(ctx);
  const call = async (path, body, method = 'POST') => {
    const res = {
      statusCode: 0, headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      end(s) { try { this.body = JSON.parse(s); } catch { this.body = s; } },
    };
    const req = {
      method, url: path, headers: { host: '127.0.0.1:8933' },
      async *[Symbol.asyncIterator]() { if (body) yield JSON.stringify(body); },
    };
    const key = path.split('?')[0];
    const h = routes.get(path) || routes.get(key);
    assert.ok(h, `路由没注册：${path}`);
    await h(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    return res.body;
  };
  return {
    data,
    call,
    get: (path) => call(path, null, 'GET'),
    quick: (op, arg) => call('/roost/api/quick', { viaExt: '@panel', op, arg }),
    read: (name) => JSON.parse(readFileSync(join(data, name), 'utf8')),
    done: () => {
      for (const c of cleanups) { try { c(); } catch {} }
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

/* ---------------- 客户端渲染替身（同 people-notes-tags.test.js） ---------------- */
function makeReact() {
  const hooks = [];
  let i = 0;
  return {
    reset() { i = 0; hooks.length = 0; },
    React: {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      useState: (init) => {
        const k = i++;
        if (!(k in hooks)) hooks[k] = typeof init === 'function' ? init() : init;
        return [hooks[k], (v) => { hooks[k] = v; }];
      },
      useEffect: () => { i++; },
      useCallback: (fn) => { i++; return fn; },
      useRef: (v) => {
        const k = i++;
        if (!(k in hooks)) hooks[k] = { current: v };
        return hooks[k];
      },
      Fragment: 'fragment',
    },
  };
}

function loadClient(react) {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  let mod = null;
  const win = {
    __ModuleLoader__: {
      load: (cfg) => { mod = cfg.factory((name) => (name === 'react' ? react : {})); },
    },
  };
  globalThis.__roostClientWindow = win;
  // eslint-disable-next-line no-new-func
  new Function('window', src)(win);
  return mod;
}

function expand(node, rt) {
  if (node == null || node === false || node === true) return null;
  if (typeof node === 'string' || typeof node === 'number') return node;
  if (Array.isArray(node)) return node.map((n) => expand(n, rt));
  if (typeof node.type === 'function') {
    rt.reset();
    return expand(node.type(node.props || {}), rt);
  }
  return { ...node, props: { ...node.props, children: expand(node.props?.children, rt) } };
}

function textOf(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  const kids = node.props?.children;
  return kids ? (Array.isArray(kids) ? kids.map(textOf).join('') : textOf(kids)) : '';
}

function numsOf(node) {
  const out = [];
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (String(n.props?.className || '').includes('roost-sec')) {
      const kids = Array.isArray(n.props?.children) ? n.props.children : [];
      const head = kids.find((c) => String(c?.props?.className || '').includes('roost-sec-h'));
      const hk = Array.isArray(head?.props?.children) ? head.props.children : [];
      const num = hk.find((c) => String(c?.props?.className || '').includes('roost-sec-n'));
      const numTxt = textOf(num);
      if (numTxt) out.push(numTxt);
      return;
    }
    walk(n.props?.children);
  })(node);
  return out;
}

const store = {};
globalThis.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
};

/* ---------------- 测试 1：/person 补 person.notes ---------------- */

test('T1 /person 返回 person.notes（写后备注可见，空串兜底）', async () => {
  const b = await boot({
    profiles: [
      { key: 'u123', name: '小明', impression: '爱打球', at: 1, hits: 1 },
      { key: 'u456', name: '小红', impression: '爱看书', at: 2, hits: 1 },
    ],
  });
  try {
    let r = await b.get('/roost/api/person?key=u123');
    assert.equal(r.ok, true, r.message);
    assert.equal(r.person.notes, '', '没有备注时给空串兜底');

    const w = await b.quick('persona.edit', { key: 'u123', patch: { notes: '这人是同事，别聊工作' } });
    assert.equal(w.ok, true, w.message);
    r = await b.get('/roost/api/person?key=u123');
    assert.equal(r.person.notes, '这人是同事，别聊工作', '写入后备注要能从详情读回');
    assert.equal(r.person.impression, '爱打球', '其它字段不动');
  } finally { b.done(); }
});

/* ---------------- 测试 2：编辑只提交 diff patch，不丢其它字段 ---------------- */

test('T2 仅改 tips 的 diff patch 保存后 style/persona/addresses 原样保留', async () => {
  const b = await boot({
    profiles: [{
      key: 'u123', name: '小明', impression: '爱打球', tips: '聊球话多',
      style: '说话直', persona: '急性子',
      addresses: { '*': '小明', 'group:G1': '老王' }, at: 1, hits: 2,
    }],
  });
  try {
    const r = await b.quick('persona.edit', { key: 'u123', patch: { tips: '别催他' } });
    assert.equal(r.ok, true, r.message);
    const row = b.read('profiles.json')[0];
    assert.equal(row.tips, '别催他');
    assert.equal(row.style, '说话直', 'style 不能丢');
    assert.equal(row.persona, '急性子', 'persona 不能丢');
    assert.deepEqual(row.addresses, { '*': '小明', 'group:G1': '老王' }, '本群称呼不能丢');

    const src = readClientSource('client-src/client.ts');
    const js = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
    assert.ok(src.includes('patch: diff') && js.includes('patch: diff'), '客户端只提交与初值有差异的字段');
    assert.ok(!src.includes("quick('persona.edit', { key, patch })"), '不再把整包 editForm 当 patch 提交');
  } finally { b.done(); }
});

/* ---------------- 测试 3：startEdit 读详情、详情未就绪先拉 ---------------- */

test('T3 startEdit 改读详情 detail.person（未就绪先拉 /person），不读墙列表行', () => {
  const src = readClientSource('client-src/client.ts');
  const js = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  for (const code of [src, js]) {
    assert.ok(code.includes('let person = detail?.person || null'), 'startEdit 数据源是详情');
    assert.ok(code.includes("get('/person?key=' + encodeURIComponent(want)"), '详情未就绪先拉一次');
    assert.ok(code.includes("address: addrMap['*'] || person?.alias || ''"), '初值从详情 person 取');
    assert.ok(!code.includes("const addrMap = p?.addresses && typeof p.addresses === 'object' ? p.addresses : {}"),
      '不能再把墙列表行 p 当数据源');
    assert.ok(code.includes('const { address, addressScope, addressLocal, ...patch } = editForm'));
    assert.ok(code.includes('if (addrChanged)'), '通用称呼只在变化时调用 persona.address');
    assert.ok(code.includes('if (localChanged)'), '本群称呼只在变化时调用 persona.address');
  }
});

/* ---------------- 测试 4：/memory profiles 全量 + 全字段 ---------------- */

test('T4 /memory profiles 超过 20 人仍全量，且含 notes/style/persona/addresses/nicknames/openid', async () => {
  const profiles = Array.from({ length: 25 }, (_, i) => ({
    key: 'p' + (i + 1), name: '人' + (i + 1), alias: '别名' + (i + 1),
    impression: '印象' + i, tips: '相处' + i, dislikes: '',
    tags: i === 0 ? ['同事'] : [],
    at: 1000 + i, hits: 1,
    notes: i === 0 ? '备注-同事' : ('备注' + (i + 1)),
    style: '风格' + i, persona: '性格' + i,
    addresses: { '*': '叫' + (i + 1) },
    nicknames: { G1: ['昵称' + (i + 1)] },
    openid: 'oid' + (i + 1),
  }));
  const b = await boot({ profiles });
  try {
    const r = await b.get('/roost/api/memory?chatId=G1');
    assert.equal(r.ok, true, r.message);
    assert.equal(r.profiles.length, 25, '不能再截到 20 人（档案上限 50）');
    const p1 = r.profiles.find((x) => x.key === 'p1');
    assert.ok(p1, '第 1 行要在');
    assert.equal(p1.notes, '备注-同事');
    assert.equal(p1.style, '风格0');
    assert.equal(p1.persona, '性格0');
    assert.deepEqual(p1.addresses, { '*': '叫1' });
    assert.deepEqual(p1.nicknames, { G1: ['昵称1'] });
    assert.equal(p1.openid, 'oid1');
    for (const row of r.profiles) {
      for (const k of ['key', 'name', 'alias', 'impression', 'tips', 'dislikes', 'tags', 'noMemory', 'at',
        'notes', 'style', 'persona', 'addresses', 'nicknames', 'openid']) {
        assert.ok(k in row, `profiles 行缺字段 ${k}`);
      }
    }
  } finally { b.done(); }
});

/* ---------------- 测试 5：墙搜索备注能命中 ---------------- */

test('T5 /memory 列表行带 notes，filterPeople 搜备注能命中', async () => {
  const b = await boot({
    profiles: [
      { key: 'u1', name: '小明', alias: '明明', tags: ['同事'], notes: '这人是同事，别聊工作', at: 1, hits: 1 },
      { key: 'u2', name: '小红', tags: ['球友'], notes: '半夜爱发图', at: 2, hits: 1 },
    ],
  });
  try {
    const r = await b.get('/roost/api/memory?chatId=G1');
    assert.equal(r.ok, true, r.message);
    assert.equal(r.profiles.find((x) => x.key === 'u1')?.notes, '这人是同事，别聊工作');
    const rt = makeReact();
    const { filterPeople } = loadClient(rt.React);
    assert.deepEqual(filterPeople(r.profiles, { q: '同事' }).map((x) => x.name), ['小明']);
    assert.deepEqual(filterPeople(r.profiles, { q: '发图' }).map((x) => x.name), ['小红']);
  } finally { b.done(); }
});

/* ---------------- 测试 6：memories 分页与参数 clamp ---------------- */

test('T6 /person?memLimit&memOffset 分页：不重不漏、hasMore 正确、越界/非法 clamp', async () => {
  const journalRows = [1, 2, 3, 4, 5].map((i) => ({
    id: 'j' + i, at: 1000 * i, chatId: 'G1', sender: 'u123', role: 'user', text: '小明第' + i + '条',
  }));
  const b = await boot({ journalRows });
  try {
    const p1 = await b.get('/roost/api/person?key=u123&chatId=G1&memLimit=2&memOffset=0');
    assert.equal(p1.ok, true, p1.message);
    assert.equal(p1.memories.total, 5);
    assert.equal(p1.memories.list.length, 2);
    assert.equal(p1.memories.hasMore, true);
    assert.equal(p1.memories.offset, 0);
    assert.equal(p1.memories.limit, 2);
    assert.deepEqual(p1.memories.list.map((x) => x.id), ['j5', 'j4'], '按 at DESC');

    const p2 = await b.get('/roost/api/person?key=u123&chatId=G1&memLimit=2&memOffset=2');
    assert.deepEqual(p2.memories.list.map((x) => x.id), ['j3', 'j2']);
    assert.equal(p2.memories.hasMore, true);

    const p3 = await b.get('/roost/api/person?key=u123&chatId=G1&memLimit=2&memOffset=4');
    assert.deepEqual(p3.memories.list.map((x) => x.id), ['j1']);
    assert.equal(p3.memories.hasMore, false);

    const all = [...p1.memories.list, ...p2.memories.list, ...p3.memories.list].map((x) => x.id);
    assert.equal(new Set(all).size, 5, '翻页不重复不丢');

    const c1 = await b.get('/roost/api/person?key=u123&chatId=G1&memLimit=0&memOffset=-3');
    assert.equal(c1.memories.limit, 1, 'memLimit=0 clamp 到 1');
    assert.equal(c1.memories.offset, 0, '负 offset clamp 到 0');
    const c2 = await b.get('/roost/api/person?key=u123&chatId=G1&memLimit=999');
    assert.equal(c2.memories.limit, 100, 'memLimit 上限 clamp 100');
    const c3 = await b.get('/roost/api/person?key=u123&chatId=G1&memLimit=abc&memOffset=xyz');
    assert.equal(c3.memories.limit, 20, '非法 memLimit 回落默认 20');
    assert.equal(c3.memories.offset, 0, '非法 memOffset 回落默认 0');

    const noKey = await b.get('/roost/api/person?key=');
    assert.equal(noKey.ok, false, '空 key 保持 200 风格 {ok:false}');
  } finally { b.done(); }
});

/* ---------------- 测试 7：来源合并 / about 精确命中 / 不 touch / 遗忘过滤 ---------------- */

test('T7 memories 合并日记与 about 命中 facts：speaker 不参与、不 touch、已遗忘者不出现', async () => {
  const memory = {
    schemaVersion: 3,
    global: ['小明在准备考试', '小明喜欢篮球', '无关事实', '关于主人'],
    chats: { G1: ['本群小明约了周末打球'] },
    meta: {
      global: {
        小明在准备考试: { w: 1, at: 2000, about: 'u123', src: { speaker: '别人' } },
        小明喜欢篮球: { w: 1, at: 2600, src: { speaker: '小明' } },
        无关事实: { w: 1, at: 2700, about: 'other' },
        关于主人: { w: 1, at: 2100, about: '@U123' },
      },
      chats: { G1: { 本群小明约了周末打球: { w: 1, at: 2500, src: { speaker: '小明' } } } },
    },
  };
  const persons = {
    schemaVersion: 1,
    persons: {
      u123: { id: 'u123', qq: '', names: ['小明'], aliases: ['明明'], noMemory: false, forgetVersion: 0, at: 1 },
    },
  };
  const journalRows = [
    { id: 'j1', at: 3000, chatId: 'G1', sender: 'u123', role: 'user', text: 'u123 说的' },
    { id: 'j2', at: 3500, chatId: 'G2', sender: '小明', role: 'user', text: '小明跨群说的' },
    { id: 'j3', at: 4000, chatId: 'G1', sender: '别人', role: 'user', text: '别人说的' },
    { id: 'j4', at: 3200, chatId: 'G3', sender: '明明', role: 'user', text: '别名说的' },
  ];
  const b = await boot({ memory, persons, journalRows });
  try {
    const r = await b.get('/roost/api/person?key=u123&chatId=G1');
    assert.equal(r.ok, true, r.message);
    const list = r.memories.list;
    const texts = list.map((x) => x.text);
    assert.ok(texts.includes('小明在准备考试'), 'about 精确命中的全局事实要进');
    assert.ok(texts.includes('关于主人'), 'about 归一化（@/大小写）后命中也算');
    assert.ok(texts.includes('本群小明约了周末打球'), '当前会话层事实要进');
    assert.ok(texts.includes('u123 说的'));
    assert.ok(texts.includes('小明跨群说的'), '跨会话 sender=name 命中');
    assert.ok(texts.includes('别名说的'), 'persons.aliases 命中');
    assert.ok(!texts.includes('小明喜欢篮球'), '只有 src.speaker 不算 about 命中');
    assert.ok(!texts.includes('无关事实'), '别人的 about 不混进来');
    assert.ok(!texts.includes('别人说的'), 'sender 不命中不进来');
    assert.equal(r.memories.total, 6);
    const ats = list.map((x) => x.at);
    assert.deepEqual(ats, [...ats].sort((a, c) => c - a), '按 at DESC');
    assert.equal(new Set(list.map((x) => x.id)).size, list.length, 'id 不重复');

    /** 只读不 touch：日记 access 计数不变 */
    const j = createJournal({ file: join(b.data, 'journal.sqlite'), log: logFn });
    try {
      const row = j.get('j1');
      assert.equal(row.accessed, 0, '点开详情不算「被想起」（accessed 不变）');
      assert.equal(row.lastAccess, 0);
    } finally { j.close(); }

    /** 已遗忘者不出现（unlink：facts 被 visible 过滤、日记被 invalidate） */
    const f = await b.quick('persona.noMemory', { key: 'u123', enabled: true });
    assert.equal(f.ok, true, f.message);
    const after = await b.get('/roost/api/person?key=u123&chatId=G1');
    assert.equal(after.memories.total, 0, '遗忘后关于此人的记忆不再出现');
    assert.deepEqual(after.memories.list, []);
  } finally { b.done(); }
});

/* ---------------- 测试 8：旧字段回归 ---------------- */

test('T8 /person 旧字段形状与条数不变（mentions ≤8 / said ≤10 / edges 等），person 旧字段齐全', async () => {
  const journalRows = Array.from({ length: 12 }, (_, i) => ({
    id: 'r' + (i + 1), at: 1000 + i * 100, chatId: 'G1', sender: 'u123', role: 'user', text: '小明今天第' + (i + 1) + '次说话',
  }));
  const b = await boot({
    journalRows,
    profiles: [{ key: 'u123', name: '小明', impression: '爱打球', at: 1, hits: 1 }],
  });
  try {
    const r = await b.get('/roost/api/person?key=u123&chatId=G1');
    assert.equal(r.ok, true, r.message);
    assert.ok(Array.isArray(r.mentions) && r.mentions.length <= 8, 'mentions 仍首 8');
    assert.ok(Array.isArray(r.said) && r.said.length <= 10, 'said 仍首 10');
    assert.ok(Array.isArray(r.edges) && Array.isArray(r.ended));
    for (const k of ['key', 'name', 'alias', 'addresses', 'nicknames', 'openid', 'impression', 'style',
      'persona', 'tips', 'dislikes', 'notes', 'tags', 'noMemory', 'interactions', 'at', 'lastAt']) {
      assert.ok(k in r.person, `person 缺旧字段 ${k}`);
    }
    assert.equal(typeof r.person.interactions, 'number');
    assert.ok(r.memories && Array.isArray(r.memories.list), '顶层 memories 分页块存在');
    for (const k of ['list', 'total', 'hasMore', 'offset', 'limit']) {
      assert.ok(k in r.memories, `memories 缺字段 ${k}`);
    }
  } finally { b.done(); }
});

/* ---------------- 测试 9：面板分页展示与红线 ---------------- */

test('T9 客户端详情显示「共 N 条」与「加载更多」、节号 01–06、无 /person/notes 字面量', () => {
  const src = readClientSource('client-src/client.ts');
  const js = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  for (const code of [src, js]) {
    assert.ok(code.includes('共 ${Number(memBlock?.total) || 0} 条'), '要显示共 N 条');
    assert.ok(code.includes('加载更多'), 'hasMore 时出「加载更多」');
    assert.ok(code.includes('memOffset='), '按 offset 翻页');
    assert.ok(code.includes('memLimit='), '按 memLimit 翻页');
    assert.ok(code.includes('onClick: loadMoreMemories'));
    assert.ok(code.includes('list: [...(cur.list || []), ...(next.list || [])]'), '点击后按 offset 追加');
    assert.ok(code.includes('truncated'), 'truncated 轻提示');
    assert.ok(!code.includes('/person/notes'), '客户端不得出现 /person/notes 字面量');
  }
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const mem = {
    chatId: 'G1',
    profiles: [{ name: '阿岚', impression: '爱在半夜发图', tips: '别催她睡' }],
    events: [],
    graph: { stats: { entities: 0, edges: 0, ended: 0, episodes: 0 }, edges: [] },
    chats: [], scene: null,
  };
  const tree = expand(mod.PeopleTab({
    mem, toast: () => {}, reload: () => {}, quick: async () => ({ ok: true }),
    busy: false, setTab: () => {},
  }), rt);
  assert.deepEqual(numsOf(tree), ['01', '02', '03', '04', '05', '06'], '分页不新增节号');
  assert.ok(textOf(tree).includes('人物墙（1）'));
});

/* ---------------- 纯函数（附加） ---------------- */

test('T10 纯函数 listPersonMemories：合并排序去重、speaker 不参与、扫描上限 truncated', async () => {
  const { listPersonMemories } = await import('../src/person-memories.js');
  const res = listPersonMemories({
    key: 'u1',
    identities: ['小明'],
    facts: {
      global: [
        { id: 'f1', at: 300, text: '关于', about: '@U1' },
        { id: 'f2', at: 900, text: 'speaker 不算', about: '', speaker: '小明' },
      ],
      chat: [{ id: 'f3', at: 200, text: '本群' }],
    },
    journalRows: [
      { id: 'j1', at: 500, sender: '小明', text: '日记' },
      { id: 'j1', at: 500, sender: '小明', text: '重复 id' },
      { id: 'j2', at: 100, sender: '别人', text: '无关' },
    ],
    limit: 2,
    offset: 0,
  });
  assert.equal(res.total, 3);
  assert.deepEqual(res.list.map((x) => x.id), ['j1', 'f1']);
  assert.equal(res.hasMore, true);

  const cap = listPersonMemories({
    key: 'u1',
    identities: ['小明'],
    journalRows: Array.from({ length: 5 }, (_, i) => ({ id: 'k' + i, at: i, sender: '小明', text: 't' + i })),
    limit: 2,
    journalCap: 3,
  });
  assert.equal(cap.truncated, true);
  assert.equal(cap.total, 3);
});

test('T11 纯函数 normalizeMemPaging：默认值、clamp、非法回落', async () => {
  const { normalizeMemPaging } = await import('../src/person-memories.js');
  assert.deepEqual(normalizeMemPaging(null, null), { limit: 20, offset: 0 });
  assert.deepEqual(normalizeMemPaging('', ''), { limit: 20, offset: 0 });
  assert.deepEqual(normalizeMemPaging('0', '-5'), { limit: 1, offset: 0 });
  assert.deepEqual(normalizeMemPaging('999', '12'), { limit: 100, offset: 12 });
  assert.deepEqual(normalizeMemPaging('abc', 'xyz'), { limit: 20, offset: 0 });
  assert.deepEqual(normalizeMemPaging('2', '3'), { limit: 2, offset: 3 });
});
