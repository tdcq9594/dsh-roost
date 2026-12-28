// 172 · 记忆整理混合式重做 B3（面板卡 + 手动整理按钮 + 文档）
//
// 盯住四件事：
//   1. 记忆页「混合式整理」卡真的画出来了，状态来自 GET /consolidate 的 review 字段；
//   2. 4 个开关与 3 个数字输入走既有 saveCfg({ memory: { review } })，只写 review、不冲其他键；
//   3. 「现在整理一次」只打一次 POST /memory/review（不带 dry、失败不自动重试），请求中禁用防重；
//   4. 记忆页既有卡片结构/编号不动，routes 的临时豁免已移除，文档覆盖全部配置键与回退口径。
//
// 客户端渲染测试要真跑 hook（useEffect 拉状态、setState 重渲染），
// 所以这里自带一个支持 effect + 保留 state 的极简 React 替身，不依赖 client-render.test.js。

import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ROOT = new URL('../', import.meta.url);
const read = (rel) => readFileSync(new URL(rel, ROOT), 'utf8');

const store = {};
globalThis.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v) },
  removeItem: (k) => { delete store[k] },
};

function makeReact() {
  const hooks = [];
  let cursor = 0;
  let effects = [];
  let cleanups = [];
  const prevDeps = new Map();
  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    useState: (init) => {
      const k = cursor++;
      if (!(k in hooks)) hooks[k] = typeof init === 'function' ? init() : init;
      return [hooks[k], (v) => { hooks[k] = typeof v === 'function' ? v(hooks[k]) : v; }];
    },
    useEffect: (fn, deps) => {
      const k = cursor++;
      effects.push({ k, fn, deps, prev: prevDeps.get(k) });
    },
    useCallback: (fn) => { cursor++; return fn; },
    useRef: (v) => { const k = cursor++; if (!(k in hooks)) hooks[k] = { current: v }; return hooks[k]; },
    Fragment: 'fragment',
  };
  return {
    React,
    rewind() { cursor = 0; },
    /** 模拟一次 commit：跑依赖变了的 effect（先跑上一轮 cleanup） */
    flush() {
      for (const c of cleanups) { try { c(); } catch {} }
      cleanups = [];
      for (const e of effects) {
        const changed = !e.prev || !e.deps || e.deps.length !== e.prev.length
          || e.deps.some((d, i) => d !== e.prev[i]);
        if (changed) {
          const off = e.fn();
          if (typeof off === 'function') cleanups.push(off);
        }
        prevDeps.set(e.k, e.deps);
      }
      effects = [];
    },
  };
}

function loadClient(react) {
  const src = read('client/client.js');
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

const tick = () => new Promise((r) => setImmediate(r));

const textOf = (node) => {
  if (node == null || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  const kids = node.props?.children;
  if (kids == null) return '';
  return Array.isArray(kids) ? kids.map(textOf).join('') : textOf(kids);
};

const walk = (node, fn) => {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, fn)); return; }
  fn(node);
  walk(node.props?.children, fn);
};

const findCard = (tree) => {
  let hit = null;
  walk(tree, (n) => { if (!hit && n.props && n.props.title === '混合式整理') hit = n; });
  return hit;
};

const inputsIn = (card) => {
  const out = [];
  walk(card, (n) => { if (n.type === 'input') out.push(n); });
  return out;
};

const findButton = (card, text) => {
  let hit = null;
  walk(card, (n) => {
    if (!hit && n.type === 'button' && textOf(n).includes(text)) hit = n;
  });
  return hit;
};

const reviewCfgFixture = (patch = {}) => ({
  enabled: true, tool: true, catchUp: true,
  dailyBatches: 12, maxLines: 80, maxChars: 6000,
  privateWindowHours: 2, groupWindowHours: 24,
  catchUpMinLines: 50, catchUpCooldownHours: 6, catchUpWindowHours: 24,
  toolCooldownMinutes: 10,
  shortTerm: { enabled: true, inject: true, hours: 2, chars: 150 },
  ...patch,
});

const cfgFixture = (reviewPatch = {}, memoryPatch = {}) => ({
  memory: {
    enabled: true,
    freezeSystem: true,
    consolidateHour: 4,
    consolidateChat: 'consolidate',
    noUsers: [],
    review: reviewCfgFixture(reviewPatch),
    ...memoryPatch,
  },
  recall: {},
  chat: {},
  group: {},
});

const respond = (obj, status = 200) => ({
  status,
  text: async () => JSON.stringify(obj),
});

/** 挂一个假 fetch，按路径分发；记录每次调用 */
function stubFetch(handlers = {}) {
  const calls = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    const entry = { url: u, method, body: init.body };
    calls.push(entry);
    for (const [key, h] of Object.entries(handlers)) {
      if (u.includes(key)) return typeof h === 'function' ? h(entry) : h;
    }
    return respond({ ok: true });
  };
  return {
    calls,
    restore() { globalThis.fetch = prev; },
  };
}

const mount = (mod, rt, props = {}) => {
  const toastCalls = [];
  const saveCalls = [];
  const base = {
    mem: null,
    toast: (m) => { toastCalls.push(String(m)); },
    reload: () => {},
    quick: async () => ({ ok: true }),
    busy: false,
    onPickChat: () => {},
    setTab: () => {},
    config: cfgFixture(),
    saveCfg: async (patch) => {
      saveCalls.push(patch);
      return { ok: true, config: cfgFixture() };
    },
    feat: null,
    retention: null,
    reloadCaps: () => {},
    subHint: '',
    ...props,
  };
  const render = () => { rt.rewind(); return mod.MemoryTab(base); };
  return { base, render, toastCalls, saveCalls };
};

const CONSOLIDATE_OK = {
  ok: true,
  last: null,
  due: '',
  hour: 4,
  review: {
    enabled: true,
    usedToday: 3,
    dailyBatches: 12,
    last: { at: Date.now() - 5 * 60 * 1000, chatId: 'C_1', source: 'tool', ok: true, added: 2 },
    catchUpAt: Date.now() - 30 * 60 * 1000,
    badBatches: 0,
    shortTerm: { enabled: true, inject: true },
  },
};

/* ---------------- 1. 源码契约 ---------------- */

test('172-T1 面板卡源码：记忆页含「混合式整理」卡、4 开关/3 数字、状态读取与手动整理按钮', () => {
  const src = readClientSource('client-src/client.ts');
  const start = src.indexOf('function MemoryTab(');
  const end = src.indexOf('function starScoreOf(');
  assert.ok(start > 0 && end > start, '找不到 MemoryTab 边界');
  const mem = src.slice(start, end);

  assert.ok(mem.includes("'混合式整理'"), '记忆页要有「混合式整理」卡');
  assert.ok(mem.includes('memory?.review'), '配置读 memory.review');
  for (const key of ['saveRv({ enabled:', 'saveRv({ tool:', 'saveRv({ catchUp:', 'shortTerm: { inject:']) {
    assert.ok(mem.includes(key), `面板卡要覆盖开关 ${key}`);
  }
  assert.ok(mem.includes('dailyBatches') && mem.includes('catchUpCooldownHours') && mem.includes('catchUpMinLines'),
    '三个数字输入键都要在');
  assert.match(mem, /get\('\/consolidate'\)/, '状态读取走既有 GET /consolidate');
  assert.match(mem, /post\('\/memory\/review'/, '手动整理走 POST /memory/review');
  assert.match(mem, /saveCfg\(\{\s*memory:\s*\{\s*review:/, '开关/数字走 saveCfg 只写 memory.review');
  assert.ok(mem.includes('现在整理一次'), '要有「现在整理一次」按钮');
  assert.ok(!/post\('\/memory\/review',\s*\{[^}]*dry/.test(mem), '手动整理不能自动带 dry');

  /** 产物与源码同步（B3 改了 client-src 必须 build:ts 重编译） */
  const built = read('client/client.js');
  assert.ok(built.includes("'/memory/review'"), 'client.js 产物里要有 POST /memory/review 调用');
  assert.ok(built.includes("'混合式整理'"), 'client.js 产物里要有「混合式整理」卡');
});

/* ---------------- 2. 渲染与状态 ---------------- */

test('172-T2 状态渲染：GET /consolidate.review → 今日已用/上限、最近一次、补漏时间、短期印象', async () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const f = stubFetch({ '/consolidate': respond(CONSOLIDATE_OK) });
  try {
    const m = mount(mod, rt);
    let tree = m.render();
    rt.flush();
    await tick();
    tree = m.render();
    const card = findCard(tree);
    assert.ok(card, '记忆页要渲染出「混合式整理」卡');
    assert.equal(card.props.title, '混合式整理');
    const txt = textOf(card);
    for (const must of [
      '今日已用 3 / 12', '最近一次', '来源', '工具', '新增/更新 2 条',
      '补漏', '短期印象', '现在整理一次',
    ]) {
      assert.ok(txt.includes(must), `状态卡缺少「${must}」：${txt.slice(0, 400)}`);
    }
    assert.ok(f.calls.some((c) => c.url.includes('/consolidate') && c.method === 'GET'),
      '挂载后应自动 GET /consolidate 读状态');
    assert.ok(!f.calls.some((c) => c.url.includes('/memory/review')), '只读状态不能触发整理');
  } finally { f.restore(); }
});

test('172-T3 状态降级：缺字段 / 接口失败 / 配置缺 memory.review 都不崩且给出说明', async () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);

  // 接口失败
  let f = stubFetch({ '/consolidate': respond({ ok: false, message: '状态读不到' }) });
  try {
    const m = mount(mod, rt);
    m.render(); rt.flush(); await tick();
    const txt = textOf(m.render());
    assert.ok(txt.includes('读不到整理状态'), '失败要有降级说明');
    assert.ok(txt.includes('状态读不到'), '失败原因要显示出来');
    assert.ok(txt.includes('现在整理一次'), '状态读失败不影响手动整理按钮');
  } finally { f.restore(); }

  // review 字段缺字段（老后端/半截状态）
  rt.rewind();
  const rt2 = makeReact();
  const mod2 = loadClient(rt2.React);
  f = stubFetch({ '/consolidate': respond({ ok: true, review: {} }) });
  try {
    const m = mount(mod2, rt2, { config: {} });
    m.render(); rt2.flush(); await tick();
    const tree2 = m.render();
    assert.ok(findCard(tree2), '缺配置也要渲染卡片');
    assert.ok(textOf(findCard(tree2)).includes('今日已用'), '缺字段按默认展示，不崩');
  } finally { f.restore(); }
});

/* ---------------- 3. 开关与数字：saveCfg 合并只写 review ---------------- */

test('172-T4 开关：4 个 checkbox 各自只改 memory.review 对应键，保留其他 review/memory 键', async () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const f = stubFetch({ '/consolidate': respond(CONSOLIDATE_OK) });
  try {
    const m = mount(mod, rt, {
      config: cfgFixture({ maxLines: 66, toolCooldownMinutes: 7 }),
    });
    m.render(); rt.flush(); await tick();
    const card = findCard(m.render());
    const boxes = inputsIn(card).filter((n) => n.props.type === 'checkbox');
    assert.equal(boxes.length, 4, '应有 4 个开关：enabled/tool/catchUp/shortTerm.inject');
    const labelOf = (input) => {
      let t = '';
      walk(card, (n) => { if (!t && n.type === 'label' && (n.props.children || []).includes?.(input)) t = textOf(n); });
      return t;
    };
    const pick = (needle) => boxes.find((b) => labelOf(b).includes(needle));
    const cases = [
      ['对话中整理', { enabled: false }],
      ['工具', { tool: false }],
      ['补漏', { catchUp: false }],
      ['短期印象', { shortTerm: { inject: false } }],
    ];
    for (const [needle, expect] of cases) {
      const box = pick(needle);
      assert.ok(box, `找不到「${needle}」开关`);
      assert.equal(box.props.checked, true, `「${needle}」默认应为开`);
      m.saveCalls.length = 0;
      box.props.onChange({ target: { checked: false } });
      await tick();
      assert.equal(m.saveCalls.length, 1, `「${needle}」改动应只保存一次`);
      const patch = m.saveCalls[0];
      assert.deepEqual(Object.keys(patch), ['memory'], '只写 memory 段');
      assert.deepEqual(Object.keys(patch.memory), ['review'], 'memory 段只写 review，不覆盖其他 memory 键');
      const rv = patch.memory.review;
      assert.ok(rv.maxLines === 66 && rv.toolCooldownMinutes === 7, 'review 其他字段不能被覆盖');
      if (expect.shortTerm) {
        assert.equal(rv.shortTerm.inject, false, 'shortTerm.inject 要改到');
        assert.equal(rv.shortTerm.enabled, true, 'shortTerm.enabled 不能被顺手改掉');
        assert.equal(rv.shortTerm.hours, 2, 'shortTerm 其他字段要保留');
      } else {
        const [k, v] = Object.entries(expect)[0];
        assert.equal(rv[k], v, `${k} 要改成 ${v}`);
      }
      for (const keep of ['enabled', 'tool', 'catchUp', 'dailyBatches', 'maxLines', 'catchUpCooldownHours', 'catchUpMinLines']) {
        if (keep in expect) continue;
        assert.ok(keep in rv, `review.${keep} 应保留`);
      }
    }
    assert.ok(m.toastCalls.some((t) => t.includes('已保存')), '保存成功要有提示');
  } finally { f.restore(); }
});

test('172-T5 数字输入：min/max 属性与失焦 clamp（0–100 / 1–48 / 5–160），非法输入不落盘', async () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const f = stubFetch({ '/consolidate': respond(CONSOLIDATE_OK) });
  try {
    const m = mount(mod, rt);
    m.render(); rt.flush(); await tick();
    const card = findCard(m.render());
    const nums = inputsIn(card).filter((n) => n.props.type === 'number');
    assert.equal(nums.length, 3, '应有 3 个数字输入：dailyBatches / catchUpCooldownHours / catchUpMinLines');
    const byAttr = (min, max) => nums.find((n) => String(n.props.min) === min && String(n.props.max) === max);
    const dBatches = byAttr('0', '100');
    const cdHours = byAttr('1', '48');
    const minLines = byAttr('5', '160');
    assert.ok(dBatches && cdHours && minLines, '三个数字输入的 min/max 范围要对');

    const blur = async (input, value) => {
      m.saveCalls.length = 0;
      m.toastCalls.length = 0;
      input.props.onBlur({ target: { value } });
      await tick();
    };

    await blur(dBatches, '200');
    assert.equal(m.saveCalls.at(-1)?.memory?.review?.dailyBatches, 100, 'dailyBatches 超上限夹到 100');
    await blur(dBatches, '-5');
    assert.equal(m.saveCalls.at(-1)?.memory?.review?.dailyBatches, 0, 'dailyBatches 低于下限夹到 0');
    await blur(dBatches, '');
    assert.equal(m.saveCalls.length, 0, '空值不保存');
    assert.ok(m.toastCalls.some((t) => t.includes('0–100')), '非法输入要提示范围');
    await blur(dBatches, 'abc');
    assert.equal(m.saveCalls.length, 0, '非数字不保存');

    await blur(cdHours, '99');
    assert.equal(m.saveCalls.at(-1)?.memory?.review?.catchUpCooldownHours, 48, '冷却超上限夹到 48');
    await blur(cdHours, '0');
    assert.equal(m.saveCalls.at(-1)?.memory?.review?.catchUpCooldownHours, 1, '冷却低于下限夹到 1');

    await blur(minLines, '2');
    assert.equal(m.saveCalls.at(-1)?.memory?.review?.catchUpMinLines, 5, '阈值低于下限夹到 5');
    await blur(minLines, '999');
    assert.equal(m.saveCalls.at(-1)?.memory?.review?.catchUpMinLines, 160, '阈值超上限夹到 160');
  } finally { f.restore(); }
});

/* ---------------- 4. 「现在整理一次」 ---------------- */

test('172-T6 按钮成功：POST /memory/review 一次、请求中禁用防重、toast 概要并刷新状态', async () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  let resolvePost;
  const pending = new Promise((r) => { resolvePost = r; });
  let consolidateCount = 0;
  const f = stubFetch({
    '/consolidate': () => { consolidateCount++; return respond(CONSOLIDATE_OK); },
    '/memory/review': () => pending,
  });
  try {
    const m = mount(mod, rt);
    m.render(); rt.flush(); await tick();
    let card = findCard(m.render());
    let btn = findButton(card, '现在整理一次');
    assert.ok(btn, '要有「现在整理一次」按钮');
    assert.equal(btn.props.disabled, false, '条件满足时按钮可用');

    // 连点两次（同一帧，验证 ref 防重 + 禁用）
    btn.props.onClick();
    btn.props.onClick();
    await tick();
    const posts = f.calls.filter((c) => c.url.includes('/memory/review'));
    assert.equal(posts.length, 1, '连点只应发一次 POST');
    assert.equal(posts[0].method, 'POST');
    assert.equal(posts[0].body, '{}', '请求体不带 dry，也不带别的字段');

    card = findCard(m.render());
    btn = findButton(card, '整理中');
    assert.ok(btn, '请求中按钮文案要变成「整理中…」');
    assert.equal(btn.props.disabled, true, '请求中按钮要禁用');

    resolvePost(respond({
      ok: true, added: 2, updated: 1, profiles: 1, chat: true, shortTerm: false,
      relations: 0, count: 5, message: '整理好了：新增 2 条事实、更新 1 条、档案 1 条',
    }));
    await tick(); await tick();
    assert.ok(m.toastCalls.some((t) => t.includes('新增 2 条事实') && t.includes('更新 1 条') && t.includes('档案 1 条')),
      `成功 toast 要含概要，实际：${JSON.stringify(m.toastCalls)}`);
    assert.ok(consolidateCount >= 2, '整理完成后要重拉 /consolidate 刷新状态');

    card = findCard(m.render());
    btn = findButton(card, '现在整理一次');
    assert.equal(btn.props.disabled, false, '完成后按钮恢复可用');
  } finally { f.restore(); }
});

test('172-T7 无内容：added/updated/profiles 全 0 时提示「没有需要整理的新发言」', async () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const f = stubFetch({
    '/consolidate': respond(CONSOLIDATE_OK),
    '/memory/review': respond({
      ok: true, added: 0, updated: 0, profiles: 0, chat: false, shortTerm: false,
      relations: 0, count: 0, message: '没有需要整理的新发言',
    }),
  });
  try {
    const m = mount(mod, rt);
    m.render(); rt.flush(); await tick();
    const btn = findButton(findCard(m.render()), '现在整理一次');
    btn.props.onClick();
    await tick(); await tick();
    assert.ok(m.toastCalls.some((t) => t.includes('没有需要整理的新发言')),
      `无内容 toast 不对：${JSON.stringify(m.toastCalls)}`);
  } finally { f.restore(); }
});

test('172-T8 失败提示：后端 message 原样展示，且不自动带 dry 重试/不二次请求', async () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const f = stubFetch({
    '/consolidate': respond(CONSOLIDATE_OK),
    '/memory/review': respond({ ok: false, message: '今天的整理次数用完了', reason: 'budget' }),
  });
  try {
    const m = mount(mod, rt);
    m.render(); rt.flush(); await tick();
    findButton(findCard(m.render()), '现在整理一次').props.onClick();
    await tick(); await tick();
    assert.ok(m.toastCalls.some((t) => t.includes('今天的整理次数用完了')),
      `失败要展示后端 message：${JSON.stringify(m.toastCalls)}`);
    const posts = f.calls.filter((c) => c.url.includes('/memory/review'));
    assert.equal(posts.length, 1, '失败后不能自动重试');
    assert.ok(posts.every((c) => !String(c.body).includes('dry')), '不能自动带 dry 重试');

    // 总开关关着：409 的 message 也要展示
    const f2 = stubFetch({
      '/consolidate': respond(CONSOLIDATE_OK),
      '/memory/review': respond({ ok: false, message: '总开关关着，先打开再手动触发' }, 409),
    });
    try {
      const m2 = mount(mod, rt, {});
      rt.rewind();
      m2.render(); rt.flush(); await tick();
      findButton(findCard(m2.render()), '现在整理一次').props.onClick();
      await tick(); await tick();
      assert.ok(m2.toastCalls.some((t) => t.includes('总开关关着')),
        `409 message 要展示：${JSON.stringify(m2.toastCalls)}`);
    } finally { f2.restore(); }
  } finally { f.restore(); }
});

test('172-T9 可用条件：review.enabled / tool / memory.enabled 任一关掉，按钮禁用并说明原因', async () => {
  const cases = [
    ['review.enabled=false', cfgFixture({ enabled: false })],
    ['review.tool=false', cfgFixture({ tool: false })],
    ['memory.enabled=false', cfgFixture({}, { enabled: false })],
  ];
  for (const [label, cfg] of cases) {
    const rt = makeReact();
    const mod = loadClient(rt.React);
    const f = stubFetch({ '/consolidate': respond(CONSOLIDATE_OK) });
    try {
      const m = mount(mod, rt, { config: cfg });
      m.render(); rt.flush(); await tick();
      const card = findCard(m.render());
      const btn = findButton(card, '现在整理一次');
      assert.ok(btn, `${label}：按钮仍应可见（带禁用说明）`);
      assert.equal(btn.props.disabled, true, `${label}：按钮应禁用`);
      assert.ok(textOf(card).includes('需要'), `${label}：要写明禁用原因`);
    } finally { f.restore(); }
  }
});

/* ---------------- 5. 既有结构 / 路由豁免 / 文档 ---------------- */

test('172-T10 记忆页既有结构未破坏：4 段卡片数仍 [5,5,3,4]，编号 01–07 不动', () => {
  // 用与 client-render 同口径的「展开函数组件」静态替身数卡片
  const hooks = [];
  let i = 0;
  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    useState: (init) => {
      const k = i++;
      if (!(k in hooks)) hooks[k] = typeof init === 'function' ? init() : init;
      return [hooks[k], () => {}];
    },
    useEffect: () => { i++ },
    useCallback: (fn) => { i++; return fn },
    useRef: (v) => { const k = i++; if (!(k in hooks)) hooks[k] = { current: v }; return hooks[k]; },
    Fragment: 'fragment',
  };
  const mod = loadClient(React);
  const reset = () => { i = 0; hooks.length = 0; };
  const expand = (node) => {
    if (node == null || node === false || node === true) return null;
    if (typeof node === 'string' || typeof node === 'number') return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === 'function') {
      reset();
      return expand(node.type(node.props || {}));
    }
    return { ...node, props: { ...node.props, children: expand(node.props?.children) } };
  };
  const panes = (node) => {
    const out = [];
    ;(function w(n) {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) return n.forEach(w);
      if (String(n.props?.className || '').includes('roost-pane')) { out.push(n); return; }
      w(n.props?.children);
    })(node);
    return out;
  };
  const secsOf = (node) => {
    const out = [];
    ;(function w(n) {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) return n.forEach(w);
      if (String(n.props?.className || '').includes('roost-sec')) {
        const kids = Array.isArray(n.props.children) ? n.props.children : [];
        const head = kids.find((c) => String(c?.props?.className || '').includes('roost-sec-h'));
        const hk = Array.isArray(head?.props?.children) ? head.props.children : [];
        const t = hk.find((c) => String(c?.props?.className || '').includes('roost-sec-t'));
        out.push({ n: '', title: textOf(t) });
        return;
      }
      w(n.props?.children);
    })(node);
    return out;
  };

  reset();
  const tree = expand(mod.MemoryTab({
    mem: null, toast: () => {}, reload: () => {}, quick: async () => ({ ok: true }),
    busy: false, onPickChat: () => {}, setTab: () => {},
    config: cfgFixture(), saveCfg: async () => ({ ok: true }), feat: null, retention: null,
  }));
  const counts = panes(tree).map((p) => secsOf(expand(p)).length);
  assert.deepEqual(counts, [5, 5, 3, 4], '记忆页各段卡片数不能因新卡而变（新卡嵌在「按人不记与巩固」里）');
  assert.equal(counts.reduce((a, b) => a + b, 0), 17, '记忆页 17 张卡一张都不能少');

  // 新卡挂在「按人不记与巩固」这一节里，不抢编号
  const titles = secsOf(tree).map((s) => s.title);
  assert.ok(titles.includes('按人不记与巩固'), '原「按人不记与巩固」节还在');
  assert.ok(textOf(tree).includes('混合式整理'), '「混合式整理」卡要渲染出来');
});

test('172-T11 routes 临时豁免已移除，前端真有 /memory/review 入口', () => {
  const routesTest = read('test/routes.test.js');
  const m = routesTest.match(/const NO_PANEL_ENTRY = \[([\s\S]*?)\];/);
  assert.ok(m, '找不到 NO_PANEL_ENTRY 数组');
  assert.ok(!m[1].includes("'/memory/review'"), "NO_PANEL_ENTRY 不能再豁免 '/memory/review'");
  assert.ok(!routesTest.includes('面板按钮按任务书留到 B3'), '169 的临时说明注释要同步清掉');
  const built = read('client/client.js');
  assert.ok(built.includes("'/memory/review'"), '面板要真的调用 POST /memory/review');
  assert.ok(built.includes("'/consolidate'"), '面板要真的读取 GET /consolidate');
});

test('172-T12 文档守护：手册与 README 覆盖混合式整理全部配置键/默认值/回退口径，发版版本为 1.5.1', () => {
  const manual = read('docs/USER-MANUAL.md');
  const readme = read('README.md');
  for (const must of [
    '混合式整理',
    'memory.review.enabled',
    'memory.review.tool',
    'memory.review.catchUp',
    'memory.review.dailyBatches',
    'memory.review.maxLines',
    'memory.review.maxChars',
    'memory.review.privateWindowHours',
    'memory.review.groupWindowHours',
    'memory.review.catchUpMinLines',
    'memory.review.catchUpCooldownHours',
    'memory.review.catchUpWindowHours',
    'memory.review.toolCooldownMinutes',
    'memory.review.shortTerm.enabled',
    'memory.review.shortTerm.inject',
    'memory.review.shortTerm.hours',
    'memory.review.shortTerm.chars',
    'memory_review',
    '15 分钟',
    '6 小时',
    '12 批',
    '50 行',
    'shortTerm',
    'U43',
    'enabled=false',
    '不会自动补写',
    '现在整理一次',
  ]) {
    assert.ok(manual.includes(must), `USER-MANUAL 缺少「${must}」`);
  }
  for (const must of ['混合式整理', 'memory_review', '对话中按需整理']) {
    assert.ok(readme.includes(must), `README 缺少「${must}」`);
  }
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.version, '1.5.1', '发版后版本应为 1.5.1');
});
