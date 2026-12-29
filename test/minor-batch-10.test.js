// 176 · 批10 小修合集（174 面板卡 12 拉取条件 + 173 版式/注释 nit）
//
// 盯住四件事：
//   ① 卡 12「最近 5 条任务」挂载即拉 GET /tasks，不再等 `pageTab === 'all'`；
//      首次挂载（默认 single 页签）就发请求、失败静默为空、卸载后不 setState；
//   ② `sendOut` 的 `noteSent` 块缩进与周围 `if` 对齐（纯版式，ts-src 与产物一致）；
//   ③ 注释不再写死「1.6 再移除」，统一为「后续版本再移除」（ts-src 与产物一致）；
//   ④ 版本为 1.5.3（发版后同步），RELEASE_NOTES.md 顶部为 v1.5.3。
//
// 行为测试沿用 memory-review-panel.test.js 的 React 替身思路：真跑 hook（effect + 保留 state），
// client.js 通过 `__ModuleLoader__` 加载，fetch 由 globalThis.fetch 打桩。

import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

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
  const state = { setCalls: 0, afterUnmountSetCalls: 0, unmounted: false };
  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    useState: (init) => {
      const k = cursor++;
      if (!(k in hooks)) hooks[k] = typeof init === 'function' ? init() : init;
      return [hooks[k], (v) => {
        state.setCalls += 1;
        if (state.unmounted) state.afterUnmountSetCalls += 1;
        hooks[k] = typeof v === 'function' ? v(hooks[k]) : v;
      }];
    },
    useEffect: (fn, deps) => {
      const k = cursor++;
      effects.push({ k, fn, deps, prev: prevDeps.get(k) });
    },
    useCallback: (fn) => { cursor++; return fn; },
    useRef: (v) => { const k = cursor++; if (!(k in hooks)) hooks[k] = { current: v }; return hooks[k]; },
    Fragment: 'fragment',
  };
  const rt = {
    React,
    state,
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
    /** 模拟卸载：只跑本轮的 cleanup（不重跑 effect） */
    unmount() {
      state.unmounted = true;
      for (const c of cleanups) { try { c(); } catch {} }
      cleanups = [];
      effects = [];
    },
  };
  return rt;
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
const settle = async (n = 6) => { for (let i = 0; i < n; i += 1) await tick(); };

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

const findCardByTitle = (tree, title) => {
  let hit = null;
  walk(tree, (n) => { if (!hit && n.props && n.props.title === title) hit = n; });
  return hit;
};

const respond = (obj, status = 200) => ({
  status,
  text: async () => JSON.stringify(obj),
});

/** 挂假 fetch：按路径分发并记录调用；'/tasks' 可传函数（可返回挂起 promise） */
function stubFetch(tasksHandler) {
  const calls = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    calls.push({ url: u, method });
    if (u.includes('/tasks')) {
      if (typeof tasksHandler === 'function') return tasksHandler(u, init);
      if (tasksHandler instanceof Error) throw tasksHandler;
      return respond(tasksHandler ?? { ok: true, active: 0, rows: [] });
    }
    return respond({ ok: true });
  };
  return { calls, restore() { globalThis.fetch = prev; } };
}

const groupProps = () => ({
  config: { chat: {}, group: {}, roostHost: { decide: {}, merge: {} }, qqTools: {}, recall: {} },
  saveCfg: async () => ({ ok: true }),
  saveAll: async () => ({ ok: true }),
  toast: () => {},
  setTab: () => {},
  chats: [],
  decisions: null,
  loadDecisions: () => {},
  subHint: null,
});

const CARD_TITLE = '后台任务';

/* ------------------------------------------------------------------ */
/* ① 卡 12 拉取条件：源码 + 产物契约                                  */
/* ------------------------------------------------------------------ */
test('176-① 卡 12 拉取源码契约：去掉 pageTab 早退、effect 依赖为 []、注释同步、产物同步', () => {
  const src = readClientSource('client-src/client.ts');
  const at = src.indexOf('const [taskRows, setTaskRows]');
  assert.ok(at > 0, 'client.ts 必须保留 taskRows 状态');
  const region = src.slice(Math.max(0, at - 420), at + 520);
  assert.equal(/pageTab\s*!==\s*['"]all['"]/.test(region), false, '卡 12 拉取不得再按 pageTab 早退');
  assert.equal(/get\('\/tasks'\)/.test(region), true, '仍走 GET /tasks');
  assert.match(region, /\.catch\(\(\) => \{ if \(alive\) setTaskRows\(\[\]\) \}\)/, '失败仍静默置空');
  assert.match(region, /\}, \[\]\)/, '挂载即拉一次：useEffect 依赖为 []');
  assert.equal(/只在「所有群默认」页签可见时拉/.test(region), false, '旧注释（仅 all 页签拉）必须同步改掉');
  assert.ok(region.includes('挂载'), '新注释说明挂载即拉');

  const built = read('client/client.js');
  const bAt = built.indexOf('const [taskRows, setTaskRows]');
  assert.ok(bAt > 0, 'client.js 产物必须已重建（含 taskRows）');
  const bRegion = built.slice(bAt, bAt + 520);
  assert.equal(/pageTab\s*!==\s*['"]all['"]/.test(bRegion), false, '产物里也不得再有 pageTab 早退');
  assert.match(bRegion, /\}, \[\]\)/, '产物 effect 依赖为 []');
});

/* ------------------------------------------------------------------ */
/* ② 卡 12 行为：默认 single 页签首次挂载即拉、摘要渲染               */
/* ------------------------------------------------------------------ */
test('176-② 卡 12 行为：默认页签首次挂载即 GET /tasks，摘要渲染出最近 5 条', async () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const rows = [
    { id: 'task-aaaaaa-123456', state: 'running' },
    { id: 'task-bbbbbb-abcdef', state: 'done' },
  ];
  const f = stubFetch({ ok: true, active: 1, rows });
  try {
    rt.rewind();
    mod.GroupChatTab(groupProps());
    rt.flush();
    await settle();
    rt.rewind();
    const tree = mod.GroupChatTab(groupProps());

    const taskCalls = f.calls.filter((c) => c.url.includes('/tasks'));
    assert.equal(taskCalls.length, 1, '首次挂载应发一次 GET /tasks（不依赖 pageTab=all）');
    assert.equal(taskCalls[0].method, 'GET');

    // 默认页签仍是 single（证明不是靠切到 all 才拉）
    let allTab = null;
    walk(tree, (n) => {
      if (!allTab && n.type === 'button' && textOf(n).includes('所有群默认')) allTab = n;
    });
    assert.ok(allTab, '应渲染出「所有群默认」页签按钮');
    assert.equal(allTab.props['data-on'], '0', '默认应停在 single 页签');

    const card = findCardByTitle(tree, CARD_TITLE);
    assert.ok(card, '应渲染出「后台任务」卡 12');
    const txt = textOf(card);
    assert.ok(txt.includes('123456 running'), `摘要应含首条任务 id 后 6 位与状态：${txt}`);
    assert.ok(txt.includes('abcdef done'), `摘要应含次条任务 id 后 6 位与状态：${txt}`);
  } finally {
    f.restore();
  }
});

/* ------------------------------------------------------------------ */
/* ③ 卡 12 行为：失败静默为空 + 卸载后不 setState                     */
/* ------------------------------------------------------------------ */
test('176-③ 卡 12 行为：/tasks 失败静默落到暂无，不抛错', async () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const f = stubFetch(new Error('ECONNREFUSED'));
  try {
    rt.rewind();
    mod.GroupChatTab(groupProps());
    rt.flush();
    await settle();
    rt.rewind();
    const tree = mod.GroupChatTab(groupProps());
    assert.equal(f.calls.filter((c) => c.url.includes('/tasks')).length, 1, '失败路径也要先发过请求');
    const card = findCardByTitle(tree, CARD_TITLE);
    assert.ok(card, '卡 12 仍在');
    assert.ok(textOf(card).includes('暂无'), '失败应静默显示暂无');
  } finally {
    f.restore();
  }
});

test('176-④ 卡 12 行为：卸载后迟到的 /tasks 响应不再 setState', async () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const f = stubFetch(() => pending);
  try {
    rt.rewind();
    mod.GroupChatTab(groupProps());
    rt.flush();
    await settle(2);
    const callsBefore = rt.state.setCalls;
    rt.unmount();
    release(respond({ ok: true, active: 1, rows: [{ id: 'task-zzzzzz-999999', state: 'running' }] }));
    await settle();
    assert.equal(f.calls.filter((c) => c.url.includes('/tasks')).length, 1, '卸载前应已发出 /tasks');
    assert.equal(rt.state.afterUnmountSetCalls, 0, '卸载后不得再 setState');
    assert.equal(rt.state.setCalls, callsBefore, '卸载后不应有任何状态写入');
  } finally {
    f.restore();
  }
});

/* ------------------------------------------------------------------ */
/* ⑤ sendOut noteSent 块缩进对齐（纯版式）                            */
/* ------------------------------------------------------------------ */
const noteSentIndentCheck = (label, text, unit) => {
  const lines = text.split('\n');
  const idx = lines.findIndex((l) => l.includes('if (r?.ok && r.id && !r.pending && r.dryRun !== true) {'));
  assert.ok(idx > 0, `${label}：找不到 noteSent 的 if 块`);
  const indentOf = (l) => l.length - l.trimStart().length;
  // tsc 产物会把单行 `else if (r?.ok) noteNetOk();` 拆成两行；两种形态都认
  const prev = lines[idx - 1];
  let base;
  if (/^\s*else if \(r\?\.ok\)\s*\{?\s*noteNetOk\(\);\s*\}?\s*$/.test(prev)) {
    base = indentOf(prev);
  } else {
    assert.equal(prev.trim(), 'noteNetOk();', `${label}：前一行应为 else if (r?.ok) noteNetOk();（或 tsc 拆行形态）`);
    assert.match(lines[idx - 2], /^\s*else if \(r\?\.ok\)\s*\{?$/, `${label}：再前一行应为 else if (r?.ok)`);
    base = indentOf(lines[idx - 2]);
  }
  const ifInd = indentOf(lines[idx]);
  assert.equal(ifInd, base, `${label}：noteSent 的 if 必须与周围 if 同层（基准 ${base} 空格，实为 ${ifInd}）`);
  assert.ok(lines[idx].startsWith(' '.repeat(base) + 'if (r?.ok && r.id'), `${label}：if 行只允许缩进差异`);
  // 收集到本块结束（同层右花括号）
  let end = -1;
  for (let i = idx + 1; i < lines.length; i += 1) {
    if (indentOf(lines[i]) === base && lines[i].trim() === '}') { end = i; break; }
  }
  assert.ok(end > idx, `${label}：找不到 noteSent 块的结束行`);
  const block = lines.slice(idx, end + 1);
  assert.equal(indentOf(block[1]), base + unit, `${label}：块内 try 应相对 if 缩进 1 级`);
  assert.ok(block[1].trim().startsWith('try {'), `${label}：块内首行应为 try`);
  const outLine = block.find((l) => l.includes('outActions.noteSent?.('));
  assert.ok(outLine, `${label}：块内应有 outActions.noteSent 调用`);
  assert.equal(indentOf(outLine), base + unit * 2, `${label}：outActions 应相对 if 缩进 2 级`);
  const idLine = block.find((l) => l.includes('id: String(r.id),'));
  assert.ok(idLine, `${label}：块内应有 id 字段`);
  assert.equal(indentOf(idLine), base + unit * 3, `${label}：字段应相对 if 缩进 3 级`);
  // catch 与 try 对齐（tsc 可能把 `} catch` 拆成两行）
  const catchIdx = block.findIndex((l) => l.includes('} catch {') || l.trim().startsWith('catch {'));
  assert.ok(catchIdx > 0, `${label}：块内应有 catch`);
  const catchIndent = block[catchIdx].trim().startsWith('catch {') ? indentOf(block[catchIdx - 1]) : indentOf(block[catchIdx]);
  assert.equal(catchIndent, base + unit, `${label}：catch 应与 try 对齐`);
  for (const l of block) {
    if (!l.trim()) continue;
    const indent = indentOf(l);
    assert.ok(indent >= base && indent <= base + unit * 3 && (indent - base) % unit === 0,
      `${label}：块内出现异常缩进（${indent}，基准 ${base}）：${l}`);
  }
  // 逻辑内容不变：字段齐全
  const joined = block.join('\n');
  for (const frag of ["noteSent?.(String(payload?.target || '')", 'id: String(r.id),', 'kind: String(', 'at: Date.now(),', 'text: String(', 'source: String(']) {
    assert.ok(joined.includes(frag), `${label}：noteSent 块缺字段 ${frag}`);
  }
};

test('176-⑤ host noteSent 块缩进对齐：ts-src 与产物一致，逻辑字段不变', () => {
  noteSentIndentCheck('ts-src/host.ts', read('ts-src/host.ts'), 2);
  noteSentIndentCheck('src/host.js', read('src/host.js'), 4);
  // 产物无功能 diff：去掉空白后 ts-src 与产物中该块语句序列一致
  const stmts = (text) => {
    const lines = text.split('\n');
    const idx = lines.findIndex((l) => l.includes('if (r?.ok && r.id && !r.pending && r.dryRun !== true) {'));
    const base = lines[idx].length - lines[idx].trimStart().length;
    const out = [];
    for (let i = idx; i < lines.length; i += 1) {
      if (i > idx && lines[i].length - lines[i].trimStart().length === base && lines[i].trim() === '}') { out.push('}'); break; }
      out.push(lines[i].trim());
    }
    return out.join(' ').replace(/\s+/g, ' ');
  };
  assert.equal(stmts(read('src/host.js')), stmts(read('ts-src/host.ts')), 'ts-src 与产物块内语句应一致');
});

/* ------------------------------------------------------------------ */
/* ⑥ 注释措辞：去掉「1.6 再移除」                                     */
/* ------------------------------------------------------------------ */
test('176-⑥ 注释不再写「1.6 再移除」：apply-markers / interrupt-policy 及产物均改「后续版本再移除」', () => {
  for (const rel of ['ts-src/apply-markers.ts', 'ts-src/interrupt-policy.ts', 'src/apply-markers.js', 'src/interrupt-policy.js']) {
    const txt = read(rel);
    assert.equal(txt.includes('1.6 再移除'), false, `${rel} 不得再出现「1.6 再移除」`);
    assert.ok(txt.includes('后续版本再移除'), `${rel} 应写「后续版本再移除」`);
  }
  // apply-markers 的退役说明仍在
  const am = read('ts-src/apply-markers.ts');
  assert.ok(am.includes('仅兼容剥离，语义已退役（后续版本再移除）'), 'apply-markers 退役注释保留且改措辞');
  // interrupt-policy 两处（顶部说明 + stripInterruptibleTags 文档）
  const ip = read('ts-src/interrupt-policy.ts');
  assert.equal((ip.match(/后续版本再移除/g) || []).length, 2, 'interrupt-policy 两处注释都应改写');
});

/* ------------------------------------------------------------------ */
/* ⑦ 版本为 1.5.3、RELEASE_NOTES.md 顶部为 v1.5.3                     */
/* ------------------------------------------------------------------ */
test('176-⑦ 版本为 1.5.3，RELEASE_NOTES.md 顶部为 v1.5.3', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.version, '1.5.3', '发版后版本应为 1.5.3');
  const notes = read('RELEASE_NOTES.md');
  const sha = createHash('sha256').update(readFileSync(new URL('RELEASE_NOTES.md', ROOT))).digest('hex');
  assert.equal(sha, 'cc1450ca31226c8ac22db43f8f4a7aa9026987d089d8a98eab58f1f26481dd5c', 'RELEASE_NOTES.md 应与 1.5.3 发版收口文件逐字节一致');
  assert.ok(notes.startsWith('## v1.5.3'), '顶部应为 v1.5.3');
});
