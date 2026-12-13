// 046 记忆页切会话竞态：迟到的响应不许覆盖最后一次选择。
//
// 现象（不是理论风险）：
//   · `loadMemory` 拉 `/memory` `/graph` `/closing`，回来就无条件 `setMem(...)`；
//   · `openPerson` 拉 `/person`，回来就无条件 `setDetail(...)`。
// 先选 A（在飞）→ 再选 B（B 先回、页面正确）→ A 迟到：
//   成功 → 页面退回 A；失败 → `setMem(null)`，把 B 的画布清空（比显示旧数据更糟）。
//
// 复用 `test/client-effects.test.js` 的**会重渲染假 React** 与 fetch 桩骨架：
// 状态一变就重跑渲染、重跑依赖变了的 effect，才测得到「谁最后落地」。
// 这里额外把 fetch 做成**可挂起**的（返回 Promise 由用例手动放行），
// 否则本地桩全是即时返回，乱序根本复现不出来。
//
// 注意：`npm test` 跑的是编译产物 `client/client.js`，改完 `client-src/client.ts`
// 必须 `npm run build:ts`，否则测的还是旧代码。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/* ---------------- 会重渲染的假 React（抄自 client-effects.test.js） ---------------- */

function makeReact() {
  const hooks = [];
  let cursor = 0;
  let dirty = false;
  let pending = [];

  const same = (a, b) => a && b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

  return {
    reset() {
      hooks.length = 0;
      cursor = 0;
      dirty = false;
      pending = [];
    },
    get dirty() {
      return dirty;
    },
    clearDirty() {
      dirty = false;
    },
    takePending() {
      const p = pending;
      pending = [];
      return p;
    },
    beginRender() {
      cursor = 0;
    },
    markDirty() {
      dirty = true;
    },
    runEffect(k) {
      return hooks[k].fn();
    },
    hooks,
    React: {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      useState: (init) => {
        const k = cursor++;
        if (!(k in hooks)) hooks[k] = { v: typeof init === 'function' ? init() : init };
        const slot = hooks[k];
        return [
          slot.v,
          (next) => {
            const val = typeof next === 'function' ? next(slot.v) : next;
            if (!Object.is(val, slot.v)) {
              slot.v = val;
              dirty = true;
            }
          },
        ];
      },
      useEffect: (fn, deps) => {
        const k = cursor++;
        const prev = hooks[k];
        if (!prev || !same(deps, prev.deps)) {
          hooks[k] = { deps, fn };
          pending.push(k);
        }
      },
      useCallback: (fn, deps) => {
        const k = cursor++;
        const prev = hooks[k];
        if (prev && same(deps, prev.deps)) return prev.fn;
        hooks[k] = { deps, fn };
        return fn;
      },
      useRef: (v) => {
        const k = cursor++;
        if (!(k in hooks)) hooks[k] = { current: v };
        return hooks[k];
      },
      Fragment: 'fragment',
    },
  };
}

/* ---------------- 环境桩 ---------------- */

const store = {};
globalThis.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => {
    store[k] = String(v);
  },
};

/** 挂起一个应答：用例拿到 release，自己决定什么时候、用什么内容放行 */
function hold() {
  let release;
  const promise = new Promise((res) => {
    release = res;
  });
  return { promise, release };
}

let calls = [];
/**
 * 在飞请求数：初始加载要等它们全部落地。
 *
 * 每个「面板会话」换一个新计数器：上一个用例故意挂起、断言失败时没放行的请求
 * 不该把下一个用例的初始加载一起拖住（否则红的原因变成「没收敛」而不是真断言）。
 */
let activeOf = { n: 0 };
/**
 * 当前应答器：`(key, path) => body | Promise<body>`。
 * 返回 Promise 即挂起；测试按需放行，制造乱序。
 */
let responder = () => ({ ok: true });

const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const p = String(url).replace(/^https?:\/\/[^/]+/, '');
  calls.push(p.split('?')[0]);
  const live = activeOf;
  live.n++;
  const key = p.replace(/^\/roost\/api/, '').split('?')[0];
  const body = await responder(key, p);
  return {
    ok: true,
    status: 200,
    text: async () => {
      live.n--;
      return JSON.stringify(body);
    },
  };
};
test.after(() => {
  globalThis.fetch = realFetch;
});

/** 把 client.js 灌进当前上下文（同 client-effects.test.js） */
function loadClient(react) {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  let mod = null;
  const win = {
    __ModuleLoader__: {
      load: (cfg) => {
        mod = cfg.factory((name) => (name === 'react' ? react : {}));
      },
    },
  };
  // eslint-disable-next-line no-new-func
  new Function('window', src)(win);
  return mod;
}

const tick = () => new Promise((r) => setTimeout(r, 0));
/** 让所有已放行的 Promise 链走完（不需要等挂起的那几个） */
async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i++) await tick();
}

/* ---------------- 夹具 ---------------- */

const CHATS = [
  { chatId: 'A', name: '群A' },
  { chatId: 'B', name: '群B' },
  { chatId: 'C', name: '群C' },
];

const chatOf = (path) => {
  const q = path.split('?')[1] || '';
  return new URLSearchParams(q).get('chatId') || '';
};
const memBody = (chatId) => ({ ok: true, chatId, facts: [{ text: 'FACT-' + chatId }], diary: [], graph: {} });

/** 默认应答：与 client-effects 的 CANNED 同形，/memory 按 chatId 回各自的内容 */
function canned(key, path) {
  if (key === '/chats') return { ok: true, chats: CHATS };
  if (key === '/memory') return memBody(chatOf(path));
  if (key === '/graph') return { ok: true, stats: {}, entities: [], edges: [], ended: [] };
  if (key === '/closing') return { ok: true, items: [] };
  if (key === '/config') return { ok: true, config: { server: {}, persona: { current: 'default' } } };
  return { ok: true };
}

/** 一个「面板会话」：同一份 hooks，可以连续渲染 */
function makePage() {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  rt.reset();
  calls = [];
  activeOf = { n: 0 };
  return { rt, mod, renders: 0 };
}

function beginRender(ctx) {
  ctx.rt.clearDirty();
  ctx.rt.beginRender();
  ctx.renders++;
  return ctx.mod.RoostPage();
}

async function runPendingEffects(ctx) {
  for (const k of ctx.rt.takePending()) {
    try {
      await ctx.rt.runEffect(k);
    } catch {
      /* effect 里出错不该让测试挂：这里只关心落地顺序 */
    }
  }
}

/** 跑到「稳定 + 没有在飞请求」（只在初始加载、无挂起时用） */
async function drain(ctx, tree) {
  let guard = 0;
  let cur = tree;
  for (;;) {
    await runPendingEffects(ctx);
    if (!ctx.rt.dirty && activeOf.n === 0) break;
    if (guard++ > 200) throw new Error('渲染/请求没有收敛（疑似自激）');
    if (ctx.rt.dirty) cur = beginRender(ctx);
    else await tick();
  }
  await tick();
  return cur;
}

/** 找 RoostPage 传给页签的 `onPickChat`（就是记忆页下拉里那个切会话函数） */
function pickerOf(tree) {
  let fn = null;
  (function walk(n) {
    if (fn || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (typeof n.props?.onPickChat === 'function') {
      fn = n.props.onPickChat;
      return;
    }
    walk(n.props?.children);
  })(tree);
  return fn;
}

/** 读 mem 那块 state（成功写入后才有 `closing` / `facts` 这一对） */
function memOf(ctx) {
  const slot = ctx.rt.hooks.find((h) => h && h.v && typeof h.v === 'object'
    && !Array.isArray(h.v) && 'facts' in h.v && 'closing' in h.v);
  return slot ? slot.v : undefined;
}

async function bootMemory() {
  responder = canned;
  store['roost.tab'] = 'memory';
  const ctx = makePage();
  await drain(ctx, beginRender(ctx));
  return ctx;
}

/* ---------------- 用例 1：A→B 成功覆盖 ---------------- */

test('乱序成功：A 迟到不许把已经显示的 B 覆盖掉', async () => {
  const ctx = await bootMemory();
  const pick = pickerOf(beginRender(ctx));
  assert.equal(typeof pick, 'function', '记忆页要能拿到切会话的入口');

  const gateA = hold();
  responder = (key, path) => {
    if (key === '/memory' && chatOf(path) === 'A') return gateA.promise;
    return canned(key, path);
  };

  pick('A');
  await tick();
  pick('B');
  await settle();
  assert.equal(memOf(ctx)?.chatId, 'B', '前置条件：B 已经落地并显示');

  /** A 迟到且成功——基线会把它写回来 */
  gateA.release(memBody('A'));
  await settle();
  assert.equal(memOf(ctx)?.chatId, 'B', '迟到的 A 覆盖了 B（页面退回上一个会话）');
  assert.equal(memOf(ctx)?.facts?.[0]?.text, 'FACT-B');
});

/* ---------------- 用例 2：A→B 失败覆盖（本次核心） ---------------- */

test('乱序失败：A 迟到且失败时，不许 setMem(null) 清空 B', async () => {
  const ctx = await bootMemory();
  const pick = pickerOf(beginRender(ctx));
  assert.equal(typeof pick, 'function');

  const gateA = hold();
  responder = (key, path) => {
    if (key === '/memory' && chatOf(path) === 'A') return gateA.promise;
    return canned(key, path);
  };

  pick('A');
  await tick();
  pick('B');
  await settle();
  assert.equal(memOf(ctx)?.chatId, 'B', '前置条件：B 已经落地');

  gateA.release({ ok: false, message: '假的失败' });
  await settle();

  const mem = memOf(ctx);
  assert.ok(mem != null, '迟到的失败把 B 的画面清空了（用户会以为记忆丢了）');
  assert.ok(mem && typeof mem === 'object', 'mem 必须仍是 B 的那份对象');
  assert.equal(mem?.chatId, 'B', '失败出口没判号：B 被清掉了');
});

/* ---------------- 用例 3：连续三次切换，只认最后一次 ---------------- */

test('三次切换乱序放行（C→A→B）：只认 C', async () => {
  const ctx = await bootMemory();
  const pick = pickerOf(beginRender(ctx));

  const gates = { A: hold(), B: hold(), C: hold() };
  responder = (key, path) => {
    if (key === '/memory' && gates[chatOf(path)]) return gates[chatOf(path)].promise;
    return canned(key, path);
  };

  pick('A');
  await tick();
  pick('B');
  await tick();
  pick('C');
  await settle();

  gates.C.release(memBody('C'));
  await settle();
  assert.equal(memOf(ctx)?.chatId, 'C', '最后点的 C 先到，当然显示 C');

  gates.A.release(memBody('A'));
  await settle();
  assert.equal(memOf(ctx)?.chatId, 'C', '最老的 A 迟到，不许覆盖 C');

  gates.B.release(memBody('B'));
  await settle();
  assert.equal(memOf(ctx)?.chatId, 'C', '中间的 B 迟到，也不许覆盖 C');
});

/* ---------------- 用例 4：同名重复点击（守卫，基线也应绿） ---------------- */

test('连点两次 B：允许两次请求，最终状态一致、渲染有上限', async () => {
  const ctx = await bootMemory();
  const pick = pickerOf(beginRender(ctx));

  calls = [];
  const before = ctx.renders;
  responder = canned;

  pick('B');
  pick('B');
  await settle();
  /** 把状态变化走完（真实浏览器里每次 setState 都会重渲染） */
  let guard = 0;
  while (ctx.rt.dirty && guard++ < 20) {
    await drain(ctx, beginRender(ctx));
  }

  assert.equal(memOf(ctx)?.chatId, 'B', '最终必须稳定在 B');
  assert.equal(calls.filter((x) => x === '/roost/api/memory').length, 2,
    '连点两次允许发两次请求（不做客户端去重）');
  assert.ok(ctx.renders - before <= 4,
    `两次点击渲染了 ${ctx.renders - before} 次，超过上限说明 setMem 在抖`);
});

/* ---------------- 用例 5：openPerson 乱序 ---------------- */

test('人物详情乱序：先点 X 后点 Y，X 迟到不许覆盖 Y', async () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  rt.reset();

  const mem = {
    chatId: 'G1',
    profiles: [{ name: '小X', key: 'x1' }, { name: '小Y', key: 'y1' }],
    events: [],
    graph: { stats: { entities: 0, edges: 0, ended: 0, episodes: 0 }, edges: [] },
    chatProfiles: [],
  };
  const props = {
    mem,
    toast: () => {},
    reload: () => {},
    quick: async () => ({ ok: true }),
    busy: false,
    setTab: () => {},
    feat: null,
    reloadCaps: () => {},
  };

  rt.beginRender();
  const tree = mod.PeopleTab(props);

  const itemOf = (name) => {
    let el = null;
    (function walk(n) {
      if (el || !n || typeof n !== 'object') return;
      if (Array.isArray(n)) return n.forEach(walk);
      if (String(n.props?.className || '').includes('roost-item') && textOf(n).includes(name)) {
        el = n;
        return;
      }
      walk(n.props?.children);
    })(tree);
    return el;
  };

  const xEl = itemOf('小X');
  const yEl = itemOf('小Y');
  assert.ok(xEl && typeof xEl.props.onClick === 'function', '人物墙上要能点开小X');
  assert.ok(yEl && typeof yEl.props.onClick === 'function', '人物墙上要能点开小Y');

  const gates = { x1: hold(), y1: hold() };
  responder = (key, path) => {
    if (key === '/person') {
      const id = new URLSearchParams(path.split('?')[1] || '').get('key');
      if (gates[id]) return gates[id].promise;
    }
    return canned(key, path);
  };

  xEl.props.onClick();
  assert.equal(detailOf(rt), null, '点开第一个人时先清屏（这一步属于本次点击）');
  await tick();
  yEl.props.onClick();
  await settle();

  gates.y1.release({ ok: true, person: { name: '小Y' } });
  await settle();
  assert.equal(detailName(rt), '小Y', 'Y 先回来，详情显示 Y');

  gates.x1.release({ ok: true, person: { name: '小X' } });
  await settle();
  assert.equal(detailName(rt), '小Y', 'X 迟到覆盖了 Y 的详情');
});

/** 详情那块 state：成功写入后形如 `{ ok, person: {...} }` */
function detailOf(rt) {
  const slot = rt.hooks.find((h) => h && h.v && typeof h.v === 'object' && !Array.isArray(h.v)
    && 'person' in h.v);
  return slot ? slot.v : null;
}
function detailName(rt) {
  return detailOf(rt)?.person?.name || null;
}

function textOf(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  const kids = node.props?.children;
  return kids ? (Array.isArray(kids) ? kids.map(textOf).join('') : textOf(kids)) : '';
}

/* ---------------- 用例 6：守卫——修改没有引入重复拉取 ---------------- */

test('正常单次加载仍只发 3 个请求（/memory /graph /closing）', async () => {
  const ctx = await bootMemory();
  const n = (k) => calls.filter((x) => x === k).length;
  assert.equal(n('/roost/api/memory'), 1, '/memory 只该拉一次');
  assert.equal(n('/roost/api/graph'), 1, '/graph 只该拉一次');
  assert.equal(n('/roost/api/closing'), 1, '/closing 只该拉一次');
  assert.equal(memOf(ctx)?.chatId, '', '首屏没选会话时不带 chatId');
});
