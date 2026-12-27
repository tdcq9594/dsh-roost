/**
 * 008（002 §2.3 ⑦-1 + ⑦-2）：市场分页与更新失败态展示。
 *
 * 纯函数：marketPageSlice / marketPageNumbers / marketPageSummary /
 * describeUpdateReason / classifyUpdateResults（从 client/client.js 加载）。
 * 组件：ExtSettingsBlock 真实渲染，验证 30 条/页、上下分页条、筛选回第 1 页、
 * 列表变少页码回落、≤30 条不渲染分页条，以及批量更新结果四类展示与按钮。
 */

import { readClientSource } from './client-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const CLIENT_TS = readClientSource('client-src/client.ts');
const CLIENT_JS = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');

function loadClientPlain() {
  let mod = null;
  const win = {
    __ModuleLoader__: { load: (cfg) => { mod = cfg.factory(() => ({})); } },
  };
  // eslint-disable-next-line no-new-func
  new Function('window', CLIENT_JS)(win);
  return mod;
}

const pure = loadClientPlain();
const {
  MARKET_PAGE_SIZE, marketPageCount, marketPageClamp, marketPageSlice,
  marketPageNumbers, marketPageSummary, describeUpdateReason, classifyUpdateResults,
} = pure;

const rowsOf = (n) => Array.from({ length: n }, (_, i) => ({ id: `r${i}` }));

/* ------------------------------------------------------------------ *
 * 纯函数：分页
 * ------------------------------------------------------------------ */

test('P01 常量：默认每页 30 条', () => {
  assert.equal(MARKET_PAGE_SIZE, 30);
  assert.equal(pure.extHealthSnap({ ok: true, rows: [], loadErrors: [] }).rows.length, 0);
});

test('P02 分页切片：0 / 1 / 29 / 30 / 31 / 60 / 61 条的页数与切片', () => {
  assert.equal(marketPageCount(0), 1);
  assert.equal(marketPageCount(1), 1);
  assert.equal(marketPageCount(29), 1);
  assert.equal(marketPageCount(30), 1);
  assert.equal(marketPageCount(31), 2);
  assert.equal(marketPageCount(60), 2);
  assert.equal(marketPageCount(61), 3);

  assert.deepEqual(marketPageSlice([], 1), []);
  assert.deepEqual(marketPageSlice(rowsOf(1), 1).map((x) => x.id), ['r0']);
  assert.equal(marketPageSlice(rowsOf(29), 1).length, 29);
  assert.equal(marketPageSlice(rowsOf(30), 1).length, 30);
  assert.equal(marketPageSlice(rowsOf(31), 1).length, 30);
  assert.deepEqual(marketPageSlice(rowsOf(31), 2).map((x) => x.id), ['r30']);
  assert.equal(marketPageSlice(rowsOf(60), 2).length, 30);
  const p61 = marketPageSlice(rowsOf(61), 2);
  assert.equal(p61.length, 30);
  assert.equal(p61[0].id, 'r30');
  assert.equal(p61[29].id, 'r59');
  assert.deepEqual(marketPageSlice(rowsOf(61), 3).map((x) => x.id), ['r60']);
});

test('P03 页码越界 / 非法值自动 clamp', () => {
  assert.equal(marketPageClamp(0, 3), 1);
  assert.equal(marketPageClamp(-5, 3), 1);
  assert.equal(marketPageClamp(99, 3), 3);
  assert.equal(marketPageClamp('abc', 3), 1);
  assert.equal(marketPageClamp(2, 0), 1);
  assert.deepEqual(marketPageSlice(rowsOf(61), 99).map((x) => x.id), ['r60']);
  assert.deepEqual(marketPageSlice(rowsOf(61), 0).slice(0, 1).map((x) => x.id), ['r0']);
  assert.deepEqual(marketPageSlice(rowsOf(61), -3).length, 30);
  assert.equal(marketPageSlice(null, 2).length, 0);
  assert.equal(marketPageSlice(rowsOf(61), 2, 10).length, 10);
  assert.equal(marketPageSlice(rowsOf(61), 2, 10)[0].id, 'r10');
});

test('P04 省略号页码：总页 ≤6 全列；>6 分靠前 / 居中 / 靠后', () => {
  assert.deepEqual(marketPageNumbers(1, 1), [1]);
  assert.deepEqual(marketPageNumbers(1, 2), [1, 2]);
  assert.deepEqual(marketPageNumbers(4, 6), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(marketPageNumbers(1, 12), [1, 2, 3, 4, '…', 12]);
  assert.deepEqual(marketPageNumbers(3, 12), [1, 2, 3, 4, '…', 12]);
  assert.deepEqual(marketPageNumbers(4, 12), [1, '…', 3, 4, 5, '…', 12]);
  assert.deepEqual(marketPageNumbers(5, 12), [1, '…', 4, 5, 6, '…', 12]);
  assert.deepEqual(marketPageNumbers(7, 12), [1, '…', 6, 7, 8, '…', 12]);
  assert.deepEqual(marketPageNumbers(10, 12), [1, '…', 9, 10, 11, 12]);
  assert.deepEqual(marketPageNumbers(12, 12), [1, '…', 9, 10, 11, 12]);
  assert.deepEqual(marketPageNumbers(99, 12), [1, '…', 9, 10, 11, 12], '越界页码先 clamp');
  for (const tp of [7, 8, 20, 100]) {
    for (const p of [1, 2, Math.ceil(tp / 2), tp - 1, tp]) {
      const nums = marketPageNumbers(p, tp);
      assert.equal(nums.includes(p), true, `tp=${tp} p=${p} 当前页必须在页码里`);
      assert.equal(nums.includes(1), true, '第一页必须在');
      assert.equal(nums.includes(tp), true, '最后一页必须在');
    }
  }
});

test('P05 显示文案：第 x/y 页 · 显示 a–b / 共 M 条（空列表也给一致格式）', () => {
  assert.equal(marketPageSummary(0, 1, 30), '第 1/1 页 · 显示 0–0 / 共 0 条');
  assert.equal(marketPageSummary(1, 1, 30), '第 1/1 页 · 显示 1–1 / 共 1 条');
  assert.equal(marketPageSummary(30, 1, 30), '第 1/1 页 · 显示 1–30 / 共 30 条');
  assert.equal(marketPageSummary(61, 2, 30), '第 2/3 页 · 显示 31–60 / 共 61 条');
  assert.equal(marketPageSummary(61, 3, 30), '第 3/3 页 · 显示 61–61 / 共 61 条');
  assert.equal(marketPageSummary(61, 99, 30), '第 3/3 页 · 显示 61–61 / 共 61 条', '越界页码 clamp 后出文案');
});

/* ------------------------------------------------------------------ *
 * 纯函数：更新失败态分类
 * ------------------------------------------------------------------ */

test('U01 describeUpdateReason：reason → 中文归类（含 tier-confirm 与兜底）', () => {
  assert.equal(describeUpdateReason({ ok: false, reason: 'verify_failed', message: 'x' }), '清单校验未通过');
  assert.equal(describeUpdateReason({ ok: false, reason: 'needs_scope_confirm' }), '需权限确认');
  assert.equal(describeUpdateReason({ ok: false, reason: 'needs_tier_confirm' }), '需逐条确认');
  assert.equal(describeUpdateReason({ ok: false, reason: 'tier-confirm' }), '需逐条确认');
  assert.equal(describeUpdateReason({ ok: false, reason: 'needs_scope_confirm', skipped: 'tier-confirm' }), '需逐条确认');
  assert.equal(describeUpdateReason({ ok: false, confirm: 'type-name' }), '需逐条确认');
  assert.equal(describeUpdateReason({ ok: false, reason: 'gate_failed' }), '严格模式缺必填');
  assert.equal(describeUpdateReason({ ok: false, reason: 'strict_required' }), '严格模式缺必填');
  assert.equal(describeUpdateReason({ ok: false, reason: 'install_failed', message: '下载失败：连接被重置' }), '下载失败：连接被重置');
  assert.equal(describeUpdateReason({ ok: false, reason: 'weird' }), 'weird');
  assert.equal(describeUpdateReason({ ok: false }), '未更新');
  assert.equal(describeUpdateReason(null), '未更新');
});

test('U02 classifyUpdateResults：未更新四类映射 + 成功无警告不产生问题行', () => {
  const out = classifyUpdateResults([
    { id: 'v', name: '校验', ok: false, reason: 'verify_failed', message: 'x' },
    { id: 's', name: '权限', ok: false, reason: 'needs_scope_confirm' },
    { id: 't', name: '核心', ok: false, reason: 'needs_scope_confirm', skipped: 'tier-confirm', confirm: 'type-name' },
    { id: 'g', name: '严格', ok: false, reason: 'gate_failed' },
    { id: 'm', name: '其它', ok: false, reason: 'other', message: '炸了' },
    { id: 'ok', name: '正常', ok: true },
    { id: 'pin', name: '固定', ok: true, skipped: 'pin', reason: 'pinned-hold' },
  ], null);
  const byId = new Map(out.map((c) => [c.id, c]));
  assert.equal(out.length, 5, '成功且无警告、pin 跳过行都不进问题行');
  assert.equal(byId.get('v').kind, 'unupdated');
  assert.equal(byId.get('v').text, '清单校验未通过');
  assert.equal(byId.get('s').kind, 'unupdated');
  assert.equal(byId.get('s').text, '需权限确认');
  assert.equal(byId.get('t').kind, 'confirm');
  assert.equal(byId.get('t').text, '需逐条确认');
  assert.equal(byId.get('g').kind, 'unupdated');
  assert.equal(byId.get('g').text, '严格模式缺必填');
  assert.equal(byId.get('m').kind, 'unupdated');
  assert.equal(byId.get('m').text, '炸了');
  assert.equal(byId.has('ok'), false);
  assert.equal(byId.has('pin'), false);
});

test('U03 classifyUpdateResults：ok:true + warnings → warning 类（首条 + 条数）', () => {
  const out = classifyUpdateResults([
    { id: 'w1', name: '警告一', ok: true, warnings: ['受管块未写入：EACCES', '第二条'] },
    { id: 'w2', name: '警告二', ok: true, warnings: ['只有一条'] },
    { id: 'ok', name: '正常', ok: true, warnings: [] },
  ], null);
  assert.equal(out.length, 2);
  const w1 = out.find((c) => c.id === 'w1');
  assert.equal(w1.kind, 'warning');
  assert.ok(w1.text.includes('已更新，但有 2 项警告'), w1.text);
  assert.ok(w1.text.includes('受管块未写入：EACCES'), '要显示首条');
  const w2 = out.find((c) => c.id === 'w2');
  assert.equal(w2.kind, 'warning');
  assert.equal(w2.text, '已更新，但有 1 项警告：只有一条');
  assert.equal(out.some((c) => c.id === 'ok'), false, '成功且无警告不产生问题行');
});

test('U04 classifyUpdateResults：loadErrors 命中 / serviceState === broken → 加载预热失败', () => {
  const health = {
    loadErrors: [{ id: 'lb', phase: 'warm', reason: 'spawn ENOENT' }],
    rows: [
      { id: 'ls', serviceState: { state: 'broken', code: 'warm_failed', reason: '装载/预热失败' } },
      { id: 'ok', serviceState: { state: 'ok', reason: '本地静态检查通过' } },
      { id: 'other', serviceState: { state: 'unconfigured', code: 'config_missing', reason: '缺 1 项必填' } },
    ],
  };
  const out = classifyUpdateResults([
    { id: 'lb', name: '读错', ok: true },
    { id: 'ls', name: '服务坏', ok: true },
    { id: 'ok', name: '正常', ok: true },
    { id: 'not-updated', name: '没更新', ok: true },
  ], health);
  const byId = new Map(out.map((c) => [c.id, c]));
  assert.equal(out.length, 2, '只有本次更新成功的 id 且命中健康异常才进结果');
  assert.equal(byId.get('lb').kind, 'load_failed');
  assert.equal(byId.get('lb').text, '已更新，但加载/预热失败：spawn ENOENT');
  assert.equal(byId.get('ls').kind, 'load_failed');
  assert.equal(byId.get('ls').text, '已更新，但加载/预热失败：装载/预热失败');
  assert.equal(byId.has('ok'), false);
  assert.equal(byId.has('not-updated'), false, '健康表里非本次更新的 id 不误报');
  // 健康表里不存在的更新行 / 缺 health 都不误报
  assert.deepEqual(classifyUpdateResults([{ id: 'x', ok: true }], health), []);
  assert.deepEqual(classifyUpdateResults([{ id: 'x', ok: true }], null), []);
  assert.deepEqual(classifyUpdateResults(null, health), []);
});

test('U05 优先级：同一条既有加载失败又有 warnings → 归入 load_failed（并保留原行）', () => {
  const out = classifyUpdateResults(
    [{ id: 'b', name: '双坏', ok: true, warnings: ['受管块未写入'] }],
    { loadErrors: [{ id: 'b', reason: 'boom' }], rows: [] },
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'load_failed');
  assert.equal(out[0].text, '已更新，但加载/预热失败：boom');
});

/* ------------------------------------------------------------------ *
 * 组件渲染：真实加载 client/client.js + 假 React
 * ------------------------------------------------------------------ */

function makeInteractiveReact() {
  const hooks = [];
  let cursor = 0;
  let dirty = false;
  let pending = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  return {
    reset() { hooks.length = 0; cursor = 0; dirty = false; pending = []; },
    clearDirty() { dirty = false; },
    markDirty() { dirty = true; },
    get dirty() { return dirty; },
    beginRender() { cursor = 0; },
    takePending() { const p = pending; pending = []; return p; },
    async runEffect(k) { return hooks[k].fn(); },
    React: {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      useState: (init) => {
        const k = cursor++;
        if (!(k in hooks)) hooks[k] = { v: typeof init === 'function' ? init() : init };
        const slot = hooks[k];
        return [slot.v, (next) => {
          const val = typeof next === 'function' ? next(slot.v) : next;
          if (!Object.is(val, slot.v)) { slot.v = val; dirty = true; }
        }];
      },
      useEffect: (fn, deps) => {
        const k = cursor++;
        const prev = hooks[k];
        if (!prev || !same(deps, prev.deps)) { hooks[k] = { deps, fn }; pending.push(k); }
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

function loadClientForTest(react) {
  let mod = null;
  const win = {
    __ModuleLoader__: {
      load: (cfg) => { mod = cfg.factory((name) => (name === 'react' ? react : {})); },
    },
  };
  // eslint-disable-next-line no-new-func
  new Function('window', CLIENT_JS)(win);
  return mod;
}

async function renderSettled(rt, fn, waitMs = 0) {
  let tree = null;
  let waited = false;
  for (let i = 0; i < 60; i++) {
    rt.clearDirty();
    rt.beginRender();
    tree = fn();
    for (const k of rt.takePending()) {
      try { await rt.runEffect(k); } catch { /* 测试只看最终状态 */ }
    }
    await new Promise((r) => setTimeout(r, 0));
    if (!waited && waitMs) {
      waited = true;
      await new Promise((r) => setTimeout(r, waitMs));
      rt.markDirty();
    }
    if (!rt.dirty && (waited || !waitMs)) break;
  }
  return tree;
}

function walk(node, fn, seen = new Set()) {
  if (node == null || typeof node !== 'object') return;
  if (seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) { for (const n of node) walk(n, fn, seen); return; }
  if (typeof node.type !== 'string' && typeof node.type !== 'function') return;
  fn(node);
  const kids = node.props?.children;
  if (Array.isArray(kids)) { for (const k of kids) walk(k, fn, seen); return; }
  walk(kids, fn, seen);
}

const rawTextOf = (node) => {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(rawTextOf).join('');
  return rawTextOf(node.props?.children);
};
const findNodes = (tree, pred) => {
  const out = [];
  walk(tree, (n) => { if (pred(n)) out.push(n); });
  return out;
};
const findText = (tree, text) => findNodes(tree, (n) => rawTextOf(n).includes(text));

function marketRow(id, name, extra = {}) {
  return {
    id, name, description: '', version: '1.0.0', installed: false, foreign: false,
    updateAvailable: false, revoked: false, transport: 'stdio', category: '工具',
    tags: [], versions: [], risks: [], tierLabel: '', tierColor: '', pinned: false,
    ...extra,
  };
}

async function mountBlock({ marketRows = [], handler = null } = {}) {
  const rt = makeInteractiveReact();
  const mod = loadClientForTest(rt.React);
  assert.equal(typeof mod.ExtSettingsBlock, 'function', 'client 需导出 ExtSettingsBlock');
  const calls = [];
  const toasts = [];
  let rows = marketRows;
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    let body = null;
    try { body = init?.body ? JSON.parse(init.body) : null; } catch { /* 忽略 */ }
    calls.push({ url: u, body });
    const path = u.replace(/^https?:\/\/[^/]+/, '');
    let out = { ok: true };
    if (path.endsWith('/quick')) {
      const op = body?.op;
      /** handler 优先（测试要覆盖 extensions.get 的健康快照）；返回 undefined 走默认夹具 */
      const custom = typeof handler === 'function'
        ? handler({ op, arg: body?.arg || {}, body }) : undefined;
      if (custom !== undefined) out = await custom;
      else if (op === 'extensions.get') out = { ok: true, rows: [], loadErrors: [] };
      else if (op === 'extensions.market.source') out = { ok: true, source: 'github' };
      else if (op === 'extensions.market.list') {
        const list = typeof rows === 'function' ? rows(body?.arg || {}) : rows;
        out = { ok: true, rows: list, total: Array.isArray(list) ? list.length : 0, facets: { categories: [], tags: [] } };
      } else if (op === 'extensions.market.progress') out = { ok: true, phase: 'idle' };
    } else if (path.includes('/config')) {
      out = { ok: true, config: { extensions: {} } };
    } else if (path.includes('/status')) {
      out = { ok: true };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(out) };
  };
  const renderFn = () => mod.ExtSettingsBlock({
    toast: (m) => toasts.push(String(m)),
    part: 'market',
    reloadExtPages: async () => {},
  });
  const tree = await renderSettled(rt, renderFn, 350);
  const render = () => renderSettled(rt, renderFn, 0);
  const renderWait = (ms) => renderSettled(rt, renderFn, ms);
  const restore = () => { globalThis.fetch = prevFetch; };
  return {
    rt, mod, calls, toasts, tree, render, renderWait, restore,
    setRows: (next) => { rows = next; },
  };
}

const listCalls = (calls) => calls.filter((c) => c.body?.op === 'extensions.market.list');
const pagers = (tree) => findNodes(tree, (n) => n.type === 'nav'
  && typeof n.props?.className === 'string' && n.props.className.includes('ov-pager'));

async function clickNext(env, tree) {
  const nav = pagers(tree)[0];
  const next = findNodes(nav, (n) => n.type === 'button' && n.props?.['aria-label'] === '下一页')[0];
  assert.ok(next, '分页条缺「下一页」按钮');
  next.props.onClick();
  return env.render();
}

test('R01 61 条市场行：只渲染第 1 页 30 条，上下各一条分页条，文案/aria 正确且只请求一次', async () => {
  const marketRows = Array.from({ length: 61 }, (_, i) => marketRow(`pkg-${String(i + 1).padStart(3, '0')}`, `扩展${i + 1}`));
  const env = await mountBlock({ marketRows });
  try {
    const text = rawTextOf(env.tree);
    assert.ok(text.includes('第 1/3 页 · 显示 1–30 / 共 61 条'), `文案不对：${text.slice(0, 200)}`);
    const rowNodes = findNodes(env.tree, (n) => n.type === 'div'
      && typeof n.props?.className === 'string' && n.props.className === 'ext-row');
    assert.equal(rowNodes.length, 30, '第 1 页只渲染 30 条');
    assert.ok(text.includes('pkg-001'), '第 1 条应在');
    assert.equal(text.includes('pkg-031'), false, '第 31 条不该在第 1 页');
    const navs = pagers(env.tree);
    assert.equal(navs.length, 2, '上下各一条分页条');
    const labels = navs.map((n) => String(n.props?.['aria-label'] || ''));
    assert.ok(labels[0].includes('上方') && labels[1].includes('下方'), `上下 aria-label 要区分：${labels}`);
    for (const nav of navs) {
      const cur = findNodes(nav, (n) => n.props?.['aria-current'] === 'page');
      assert.equal(cur.length, 1, '当前页要有 aria-current="page"');
      assert.equal(rawTextOf(cur[0]), '1');
      assert.ok(findNodes(nav, (n) => n.props?.['aria-label'] === '上一页').length === 1, '缺上一页');
      assert.ok(findNodes(nav, (n) => n.props?.['aria-label'] === '下一页').length === 1, '缺下一页');
      assert.ok(findNodes(nav, (n) => rawTextOf(n) === '2').length === 1, '缺页码 2');
      assert.ok(findNodes(nav, (n) => rawTextOf(n) === '3').length === 1, '缺页码 3');
    }
    assert.equal(listCalls(env.calls).length, 1, '初次加载只拉一次列表');
  } finally { env.restore(); }
});

test('R02 点下一页 / 页码只换切片，不重新请求；末页与上一页边界正确', async () => {
  const marketRows = Array.from({ length: 61 }, (_, i) => marketRow(`pkg-${String(i + 1).padStart(3, '0')}`, `扩展${i + 1}`));
  const env = await mountBlock({ marketRows });
  try {
    const before = env.calls.length;
    let tree = await clickNext(env, env.tree);
    let text = rawTextOf(tree);
    assert.ok(text.includes('第 2/3 页 · 显示 31–60 / 共 61 条'), '翻到第 2 页文案');
    assert.ok(text.includes('pkg-031') && text.includes('pkg-060'), '第 2 页应含 31–60');
    assert.equal(text.includes('pkg-001'), false, '第 1 条不该出现在第 2 页');
    assert.equal(env.calls.length, before, '翻页不得重新请求');

    // 点页码 3
    const nav = pagers(tree)[0];
    const page3 = findNodes(nav, (n) => n.type === 'button' && n.props?.['aria-label'] === '第 3 页')[0];
    assert.ok(page3, '缺页码 3 按钮');
    page3.props.onClick();
    tree = await env.render();
    text = rawTextOf(tree);
    assert.ok(text.includes('第 3/3 页 · 显示 61–61 / 共 61 条'), '第 3 页文案');
    assert.ok(text.includes('pkg-061'));
    assert.equal(text.includes('pkg-060'), false);
    assert.equal(env.calls.length, before, '点页码也不重新请求');

    // 第 3 页下一页禁用；上一页回第 2 页
    const nav3 = pagers(tree)[0];
    const next3 = findNodes(nav3, (n) => n.props?.['aria-label'] === '下一页')[0];
    assert.equal(next3.props.disabled, true, '末页下一页应禁用');
    const prev3 = findNodes(nav3, (n) => n.props?.['aria-label'] === '上一页')[0];
    prev3.props.onClick();
    tree = await env.render();
    assert.ok(rawTextOf(tree).includes('第 2/3 页'));
    assert.equal(env.calls.length, before, '上一页同样不请求');
  } finally { env.restore(); }
});

test('R03 30 条 / 29 条 / 空列表都不渲染分页条（旧观感不变）', async () => {
  for (const n of [30, 29, 0]) {
    const marketRows = Array.from({ length: n }, (_, i) => marketRow(`pkg-${i}`, `扩展${i}`));
    const env = await mountBlock({ marketRows });
    try {
      assert.equal(pagers(env.tree).length, 0, `${n} 条时不该渲染分页条`);
      if (n === 0) {
        assert.ok(rawTextOf(env.tree).includes('市场里还没有扩展条目。'), '空列表保留原空态文案');
        assert.ok(rawTextOf(env.tree).includes('第 1/1 页 · 显示 0–0 / 共 0 条'));
      } else {
        assert.ok(rawTextOf(env.tree).includes(`第 1/1 页 · 显示 1–${n} / 共 ${n} 条`));
      }
    } finally { env.restore(); }
  }
});

test('R04 筛选条件变更 → 回到第 1 页（并照旧防抖重查）', async () => {
  const marketRows = Array.from({ length: 61 }, (_, i) => marketRow(`pkg-${String(i + 1).padStart(3, '0')}`, `扩展${i + 1}`));
  const env = await mountBlock({ marketRows });
  try {
    let tree = await clickNext(env, env.tree);
    assert.ok(rawTextOf(tree).includes('第 2/3 页'));
    const listBefore = listCalls(env.calls).length;
    const input = findNodes(tree, (n) => n.type === 'input'
      && String(n.props?.placeholder || '').startsWith('搜名字'))[0];
    assert.ok(input, '缺市场搜索框');
    input.props.onChange({ target: { value: 'zzz' } });
    tree = await env.renderWait(350);
    const text = rawTextOf(tree);
    assert.ok(text.includes('第 1/3 页'), `筛选变更后应回第 1 页：${text.slice(0, 180)}`);
    assert.ok(text.includes('pkg-001') && text.includes('pkg-030'));
    const lists = listCalls(env.calls);
    assert.ok(lists.length > listBefore, '筛选变更仍会重查列表');
    assert.equal(lists[lists.length - 1].body.arg.q, 'zzz');
  } finally { env.restore(); }
});

test('R05 列表数据变少（非筛选刷新）→ 页码自动 clamp 回落', async () => {
  const full = Array.from({ length: 61 }, (_, i) => marketRow(`pkg-${String(i + 1).padStart(3, '0')}`, `扩展${i + 1}`));
  const env = await mountBlock({ marketRows: full });
  try {
    let tree = env.tree;
    const nav = pagers(tree)[0];
    const page3 = findNodes(nav, (n) => n.type === 'button' && n.props?.['aria-label'] === '第 3 页')[0];
    page3.props.onClick();
    tree = await env.render();
    assert.ok(rawTextOf(tree).includes('第 3/3 页 · 显示 61–61 / 共 61 条'));
    // 「检查更新」内部 loadMarket(true) 只 clamp 不主动重置；让它返回 35 条 → 3 页变 2 页
    env.setRows(full.slice(0, 35));
    const checkBtn = findNodes(tree, (n) => n.type === 'button' && rawTextOf(n) === '检查更新')[0];
    assert.ok(checkBtn, '缺检查更新按钮');
    await checkBtn.props.onClick();
    tree = await env.render();
    const text = rawTextOf(tree);
    assert.ok(text.includes('第 2/2 页 · 显示 31–35 / 共 35 条'), `页码应自动 clamp 到第 2/2 页：${text.slice(0, 200)}`);
    assert.ok(text.includes('pkg-035'));
  } finally { env.restore(); }
});

test('R06 批量更新结果区四类展示 + 去配置/重试/单独确认入口', async () => {
  const marketRows = [marketRow('upd', '有更新', { installed: true, updateAvailable: true, version: '2.0.0' })];
  const results = [
    { id: 'v', name: '校验失败', ok: false, reason: 'verify_failed', message: '清单校验未通过详情' },
    { id: 's', name: '权限确认', ok: false, reason: 'needs_scope_confirm' },
    { id: 't', name: '核心扩展', ok: false, reason: 'needs_scope_confirm', skipped: 'tier-confirm', confirm: 'type-name' },
    { id: 'g', name: '严格缺项', ok: false, reason: 'gate_failed' },
    { id: 'w', name: '带警告', ok: true, warnings: ['受管块未写入：EACCES', '第二条'] },
    { id: 'lb', name: '读错扩展', ok: true },
    { id: 'ls', name: '状态坏扩展', ok: true },
    { id: 'ok', name: '成功静默', ok: true },
    { id: 'pin', name: '固定跳过', ok: true, skipped: 'pin', reason: 'pinned-hold' },
  ];
  const health = {
    ok: true,
    rows: [
      { id: 'ls', serviceState: { state: 'broken', code: 'warm_failed', reason: '装载/预热失败' } },
      { id: 'lb', serviceState: { state: 'ok' } },
    ],
    loadErrors: [{ id: 'lb', phase: 'warm', reason: 'spawn ENOENT' }],
  };
  const env = await mountBlock({
    marketRows,
    handler: ({ op, arg }) => {
      if (op === 'extensions.market.updateAll') return { ok: false, results, message: '更新 4 个，4 个没成功' };
      if (op === 'extensions.get') return health;
      if (op === 'extensions.config.get') {
        return {
          ok: true, id: arg.id, values: { threshold: 1 }, secretSet: {}, canEdit: true,
          spec: [{ key: 'threshold', label: '阈值', type: 'number' }],
        };
      }
      if (op === 'extensions.retry') return { ok: true, id: arg.id, waiting: true };
      return undefined;
    },
  });
  try {
    const link = findNodes(env.tree, (n) => typeof n.props?.label === 'string' && n.props.label.startsWith('全部更新'))[0];
    assert.ok(link, '缺「全部更新」入口');
    await link.props.onConfirm();
    let tree = await env.render();
    let text = rawTextOf(tree);
    for (const s of [
      '校验失败 · v · 清单校验未通过',
      '权限确认 · s · 需权限确认',
      '核心扩展 · t · 需逐条确认',
      '严格缺项 · g · 严格模式缺必填',
      '带警告 · w · 已更新，但有 2 项警告：受管块未写入：EACCES',
      '读错扩展 · lb · 已更新，但加载/预热失败：spawn ENOENT',
      '状态坏扩展 · ls · 已更新，但加载/预热失败：装载/预热失败',
    ]) {
      assert.ok(text.includes(s), `结果区缺：${s}`);
    }
    assert.equal(text.includes('成功静默 · ok'), false, '成功且无警告不摆进结果区');
    assert.equal(text.includes('固定跳过 · pin'), false, 'pin 跳过行不摆进结果区');
    const confirmBtn = findNodes(tree, (n) => n.type === 'button' && rawTextOf(n) === '单独确认');
    assert.equal(confirmBtn.length, 1, 'L3 需单独确认入口保留');
    const cfgBtns = findNodes(tree, (n) => n.type === 'button' && rawTextOf(n) === '去配置');
    assert.equal(cfgBtns.length, 2, '每个加载预热失败行都应有「去配置」');
    const retryBtns = findNodes(tree, (n) => n.type === 'button' && rawTextOf(n) === '重试');
    assert.equal(retryBtns.length, 2, '每个加载预热失败行都应有「重试」');

    await retryBtns[0].props.onClick();
    const retryCalls = env.calls.filter((c) => c.body?.op === 'extensions.retry');
    assert.equal(retryCalls.length, 1, '点重试应调用 extensions.retry');
    assert.ok(retryCalls[0].body.arg.id === 'lb' || retryCalls[0].body.arg.id === 'ls');

    await cfgBtns[0].props.onClick();
    tree = await env.render();
    const cfgCalls = env.calls.filter((c) => c.body?.op === 'extensions.config.get');
    assert.equal(cfgCalls.length, 1, '点去配置应调用 extensions.config.get');
    text = rawTextOf(tree);
    assert.ok(text.includes('设置 · '), '市场页也能就地展开设置表单');
    assert.ok(text.includes('阈值'), '配置表单字段已渲染');
  } finally { env.restore(); }
});

test('R07 更新成功无 warnings 且健康正常：不渲染结果区（保持静默 + toast 计数）', async () => {
  const marketRows = [marketRow('upd', '有更新', { installed: true, updateAvailable: true, version: '2.0.0' })];
  const env = await mountBlock({
    marketRows,
    handler: ({ op }) => {
      if (op === 'extensions.market.updateAll') {
        return { ok: true, results: [{ id: 'upd', name: '有更新', ok: true }], message: '已更新 1 个扩展' };
      }
      if (op === 'extensions.get') return { ok: true, rows: [{ id: 'upd', serviceState: { state: 'ok' } }], loadErrors: [] };
      return undefined;
    },
  });
  try {
    const link = findNodes(env.tree, (n) => typeof n.props?.label === 'string' && n.props.label.startsWith('全部更新'))[0];
    await link.props.onConfirm();
    const tree = await env.render();
    const text = rawTextOf(tree);
    assert.equal(text.includes('已更新，但'), false, '成功无警告不产生失败态文案');
    assert.equal(text.includes('上次批量更新结果'), false, '无问题行不渲染结果区');
    assert.ok(env.toasts.some((t) => t.includes('已更新 1 个扩展')), '保留 toast 成功计数');
  } finally { env.restore(); }
});

test('R08 源码/产物同步：分页与失败态关键接线都在 client.ts 与 client.js 里', () => {
  for (const [label, src] of [['client-src/client.ts', CLIENT_TS], ['client/client.js', CLIENT_JS]]) {
    assert.ok(src.includes("marketPager('top')"), `${label} 缺上方分页条`);
    assert.ok(src.includes("marketPager('bottom')"), `${label} 缺下方分页条`);
    assert.ok(src.includes('aria-current'), `${label} 缺 aria-current`);
    assert.ok(src.includes('setMarketPage(1)'), `${label} 缺筛选重置第 1 页`);
    assert.ok(src.includes('classifyUpdateResults'), `${label} 缺更新结果分类`);
    assert.ok(src.includes('extensions.retry'), `${label} 缺重试入口`);
  }
});

/* ------------------------------------------------------------------ *
 * 025：市场状态刷新（失败保留列表 / 3 秒清进度定时器共用一个句柄）
 * ------------------------------------------------------------------ */

test('F1 025：列表刷新失败保留旧列表与页码，只 toast 报错', async () => {
  const full = Array.from({ length: 61 }, (_, i) => marketRow(`pkg-${String(i + 1).padStart(3, '0')}`, `扩展${i + 1}`));
  let fail = false;
  const env = await mountBlock({
    marketRows: full,
    handler: ({ op }) => {
      if (op === 'extensions.market.list' && fail) return { ok: false, message: '索引拉取失败：模拟断网' };
      return undefined;
    },
  });
  try {
    let tree = env.tree;
    const nav = pagers(tree)[0];
    const page3 = findNodes(nav, (n) => n.type === 'button' && n.props?.['aria-label'] === '第 3 页')[0];
    assert.ok(page3, '缺页码 3 按钮');
    page3.props.onClick();
    tree = await env.render();
    assert.ok(rawTextOf(tree).includes('第 3/3 页 · 显示 61–61 / 共 61 条'));

    fail = true;
    const checkBtn = findNodes(tree, (n) => n.type === 'button' && rawTextOf(n) === '检查更新')[0];
    assert.ok(checkBtn, '缺检查更新按钮');
    await checkBtn.props.onClick();
    tree = await env.render();
    const text = rawTextOf(tree);
    assert.ok(text.includes('第 3/3 页 · 显示 61–61 / 共 61 条'), '失败不得清空列表或把页码打回第 1 页');
    assert.ok(text.includes('pkg-061'), '旧行应保留');
    assert.equal(text.includes('索引没拉到'), false, '已有列表时不得落成失败空态');
    assert.ok(env.toasts.some((t) => t.includes('索引拉取失败：模拟断网')), '失败要有 toast 提示');
  } finally { env.restore(); }
});

test('F2 025：首次加载就失败时仍展示错误空态并 toast', async () => {
  const env = await mountBlock({
    marketRows: [],
    handler: ({ op }) => {
      if (op === 'extensions.market.list') return { ok: false, message: '索引拉取失败：首次断网' };
      return undefined;
    },
  });
  try {
    const text = rawTextOf(env.tree);
    assert.ok(text.includes('索引没拉到'), '没有旧列表时仍应展示失败空态');
    assert.ok(env.toasts.some((t) => t.includes('索引拉取失败：首次断网')));
  } finally { env.restore(); }
});

function fakeProgressClearTimers() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const timers = new Map();
  let seq = 0;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms !== 3000) return realSetTimeout(fn, ms, ...args);
    const id = `fake-${++seq}`;
    timers.set(id, fn);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    if (typeof id === 'string' && timers.delete(id)) return;
    return realClearTimeout(id);
  };
  return {
    realSetTimeout,
    size: () => timers.size,
    advance: () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } },
    restore: () => { globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout; },
  };
}

const installButtonOf = (tree) => findNodes(tree, (n) => n.type === 'button' && rawTextOf(n) === '安装')[0];

test('F3 025：上一轮残留的 3 秒清进度定时器不会误清新一轮进度', async () => {
  const fake = fakeProgressClearTimers();
  let hold = null;
  let installCalls = 0;
  let release = null;
  let pendingB = null;
  const env = await mountBlock({
    marketRows: [marketRow('pkg-1', '扩展1')],
    handler: ({ op }) => {
      if (op === 'extensions.market.install') {
        installCalls++;
        return hold || { ok: true, id: 'pkg-1', message: '已安装' };
      }
      if (op === 'extensions.market.progress') {
        return { ok: true, phase: 'download', percent: 35, label: '下载扩展包', id: 'pkg-1', message: '更新中' };
      }
      return undefined;
    },
  });
  try {
    let installBtn = installButtonOf(env.tree);
    assert.ok(installBtn, '缺安装按钮');
    await installBtn.props.onClick();
    let tree = await env.render();
    assert.equal(fake.size(), 1, '动作结束后应排一个 3 秒清进度定时器');

    hold = new Promise((r) => {
      release = () => { hold = null; r({ ok: true, id: 'pkg-1', message: '已安装' }); };
    });
    installBtn = installButtonOf(tree);
    assert.ok(installBtn, '第二轮应还能找到安装按钮');
    pendingB = installBtn.props.onClick();
    await new Promise((r) => fake.realSetTimeout(r, 0));
    tree = await env.render();
    assert.equal(installCalls, 2);
    assert.equal(fake.size(), 0, 'startProgress 必须清掉上一轮残留的 3 秒定时器');

    await new Promise((r) => fake.realSetTimeout(r, 450));
    tree = await env.render();
    assert.ok(rawTextOf(tree).includes('下载扩展包'), '第二轮轮询应已拿到进度');
    fake.advance();
    tree = await env.render();
    assert.ok(rawTextOf(tree).includes('下载扩展包'), '残留定时器不得误清新进度');

    release();
    await pendingB;
    await env.render();
    assert.equal(fake.size(), 1, '第二轮结束后排自己的 3 秒定时器');
  } finally {
    if (release) release();
    if (pendingB) { try { await pendingB; } catch { /* 忽略 */ } }
    fake.restore();
    env.restore();
  }
});

test('F4 025：4 处清进度定时器都走同一句柄，startProgress 与卸载清理都在', () => {
  for (const [label, src] of [['client-src/client.ts', CLIENT_TS], ['client/client.js', CLIENT_JS]]) {
    assert.equal(src.includes('setTimeout(() => setMarketProgress(null), 3000)'), false, `${label} 仍有未跟踪的 3 秒定时器`);
    assert.ok(src.includes('progressClearTimer'), `${label} 缺共用句柄`);
    assert.ok(src.includes('clearMarketProgressTimer'), `${label} 缺清理函数`);
    assert.ok(src.includes('scheduleMarketProgressClear'), `${label} 缺统一排程`);
  }
});
