/**
 * 193 · 批13 · U65-3 Token 用量图形化（7/30/90 + 来源/模型图 + summary.byModel）
 *
 * 覆盖 180 §3.4 九条：
 *   1. 范围切片/序列（90 天样本、非法输入安全为 0/空）
 *   2. 合计与命中率（四桶和、billed、与后端同值一位小数、分母 0→null、未定价不出 ¥）
 *   3. 构成切片（4 桶标签/值/占比、合计 0→—、旧 7 天口径回归）
 *   4. 来源汇总（多天累加/排序/unknown 残差/缺失→[]/8 标签/非法键忽略）
 *   5. 后端 summary.byModel（已定价+未定价/旧账本 ''/畸形 models/原型键安全/旧断言不改）
 *   6. 前端 usageModelShares（优先 byModel、回退 pricedOnly、''→未记录模型、top5+其它守恒）
 *   7. 渲染结构与空错态（范围按钮 aria-pressed、figure/usage-bars、details 表格、错误态、全零空态）
 *   8. 请求与 effect（概览挂载只发 1 次 /usage?days=90 + 1 次 /chats；切换范围不新增请求）
 *   9. 回归/无新依赖（host.ts 无新路由、package 零运行依赖、ext-docs:check 绿、client-render 绿）
 */
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createUsage } from '../src/usage.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* ---------------- 公共样本 ---------------- */

const BUCKETS = ['uncached', 'cacheRead', 'cacheWrite', 'output'];
const dayStr = (i) => {
  const d = new Date(2026, 0, 1 + i);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
function sampleUsage(n = 90) {
  const days = [];
  for (let i = 0; i < n; i++) {
    days.push({
      day: dayStr(i),
      uncached: (i + 1) * 10,
      cacheRead: (i + 1) * 90,
      cacheWrite: i % 3 === 0 ? 5 : 0,
      output: (i + 1) * 2,
      turns: i + 1,
      cost: { yuan: (i + 1) * 0.25, priced: true, unpricedTokens: 0, byModel: {} },
      sources: i % 2 === 0
        ? { chat: { uncached: (i + 1) * 10, cacheRead: (i + 1) * 90, cacheWrite: 0, output: (i + 1) * 2, turns: i + 1 } }
        : { chat: { uncached: 10, cacheRead: 20, cacheWrite: 0, output: 5, turns: 1 } },
    });
  }
  return {
    ok: true,
    days,
    total: { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, turns: 0 },
    byModel: {
      'deepseek-v4-pro': { uncached: 100, cacheRead: 900, cacheWrite: 0, output: 50, tokens: 1050 },
      'mystery-model': { uncached: 200, cacheRead: 0, cacheWrite: 0, output: 0, tokens: 200 },
    },
    cost: { yuan: 1, priced: true, unpricedTokens: 200, byModel: { 'deepseek-v4-pro': { yuan: 1, tokens: 1050 } } },
  };
}

/** 加载编译产物 client/client.js（同 client-render 夹具） */
function makeReact() {
  const hooks = [];
  let cursor = 0;
  let dirty = false;
  let pending = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  return {
    reset() { hooks.length = 0; cursor = 0; dirty = false; pending = []; },
    begin() { cursor = 0; },
    get dirty() { return dirty; },
    clearDirty() { dirty = false; },
    takePending() { const p = pending; pending = []; return p; },
    runEffect(k) { return hooks[k].fn(); },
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

const store = {};
globalThis.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
};
const realFetch = globalThis.fetch;

function loadClient(react) {
  const src = read('client/client.js');
  let mod = null;
  const win = {
    __ModuleLoader__: {
      load: (cfg) => { mod = cfg.factory((name) => (name === 'react' ? react : {})); },
    },
  };
  // eslint-disable-next-line no-new-func
  new Function('window', src)(win);
  return mod;
}

/** 只展开无状态的 Usage* 组件；其余函数组件保持不透明、但继续向下展开 children（不碰 hooks） */
function expandUsage(node) {
  if (node == null || node === false || node === true) return null;
  if (typeof node === 'string' || typeof node === 'number') return node;
  if (Array.isArray(node)) return node.map(expandUsage);
  if (typeof node.type === 'function') {
    const name = node.type.name || '';
    if (/^Usage/.test(name)) return expandUsage(node.type(node.props || {}));
    return { ...node, props: { ...node.props, children: expandUsage(node.props?.children) } };
  }
  return { ...node, props: { ...node.props, children: expandUsage(node.props?.children) } };
}
function walk(node, fn) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, fn)); return; }
  fn(node);
  walk(node.props?.children, fn);
}
function findAll(tree, pred) {
  const out = [];
  walk(tree, (n) => { if (pred(n)) out.push(n); });
  return out;
}
function textOf(node) {
  if (node == null || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  const kids = node.props?.children;
  return kids == null ? '' : (Array.isArray(kids) ? kids.map(textOf).join('') : textOf(kids));
}

/** 挂载 OverviewTab 并跑 effect/重渲染；返回树与请求记录 */
async function mountOverview(mod, rt, usageBody, { chatsBody = { ok: true, chats: [] }, fail = false } = {}) {
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (fail) throw new Error('网络坏了');
    const body = u.includes('/usage?') ? usageBody : chatsBody;
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const props = {
    st: null, setupSt: null, statusErr: '', toast: () => {}, reload: () => {}, busy: false, onGo: () => {}, logs: null,
  };
  let raw = mod.OverviewTab(props);
  for (let round = 0; round < 4; round++) {
    const pend = rt.takePending();
    for (const k of pend) rt.runEffect(k);
    if (pend.length) await new Promise((r) => setTimeout(r, 15));
    if (rt.dirty) {
      rt.clearDirty();
      rt.begin();
      raw = mod.OverviewTab(props);
    } else if (!pend.length) break;
  }
  /** 重渲染并真的执行依赖变了的 effect（否则「切换范围重拉」这种缺陷测不出来） */
  const rerender = async () => {
    let cur = raw;
    for (let round = 0; round < 4; round++) {
      rt.clearDirty();
      rt.begin();
      cur = mod.OverviewTab(props);
      const pend = rt.takePending();
      for (const k of pend) rt.runEffect(k);
      if (pend.length) await new Promise((r) => setTimeout(r, 15));
      if (!rt.dirty && !pend.length) break;
    }
    if (rt.dirty) {
      rt.clearDirty();
      rt.begin();
      cur = mod.OverviewTab(props);
    }
    return expandUsage(cur);
  };
  return { tree: expandUsage(raw), calls, rerender };
}

/* ---------------- 1. 范围切片与序列 ---------------- */

test('T1 范围切片/序列：90 天样本切 7/30/90，顺序/长度/首末正确，非法输入安全为 0/空', () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  assert.deepEqual(mod.USAGE_RANGES, [7, 30, 90]);
  const u = sampleUsage(90);

  const d7 = mod.usageSliceDays(u, 7);
  const d30 = mod.usageSliceDays(u, 30);
  const d90 = mod.usageSliceDays(u, 90);
  assert.equal(d7.length, 7);
  assert.equal(d30.length, 30);
  assert.equal(d90.length, 90);
  assert.equal(d7[0].day, dayStr(83), '7 天切片应从第 84 天开始');
  assert.equal(d7.at(-1).day, dayStr(89), '最后一天是样本末尾');
  assert.equal(d30[0].day, dayStr(60));
  assert.equal(d90[0].day, dayStr(0));
  assert.deepEqual(d90.map((d) => d.day), d90.map((d) => d.day).slice().sort(), '顺序保持日历顺序');

  assert.deepEqual(mod.usageSliceDays(null, 7), []);
  assert.deepEqual(mod.usageSliceDays(undefined, 30), []);
  assert.deepEqual(mod.usageSliceDays({}, 7), []);
  assert.deepEqual(mod.usageSliceDays({ days: 'nope' }, 7), []);
  assert.deepEqual(mod.usageSliceDays({ days: [null, 3, 'x', [1], { day: 'ok' }] }, 7).length, 1, '非对象天桶忽略');
  assert.equal(mod.usageSliceDays(u, 999).length, 7, '非法范围回退 7');

  const s = mod.usageSeriesOf({ days: [
    { day: '2026-01-01', uncached: 'bad', cacheRead: -5, cacheWrite: Infinity, output: null, turns: -3 },
    { day: '2026-01-02', uncached: 10, cacheRead: 20, cacheWrite: 3, output: 4, turns: 2, cost: { yuan: 1.2, priced: true } },
    { day: '2026-01-03' },
  ] }, 7);
  assert.equal(s.length, 3);
  assert.equal(s[0].total, 0);
  assert.equal(s[0].turns, 0);
  assert.equal(s[0].costPriced, false);
  assert.equal(s[0].costYuan, null);
  assert.equal(s[1].total, 37);
  assert.equal(s[1].costYuan, 1.2);
  assert.equal(s[2].total, 0, '空天补 0');
  assert.deepEqual(mod.usageSeriesOf(null, 7), []);
});

/* ---------------- 2. 合计与命中率 ---------------- */

test('T2 合计与命中率：四桶和/billed/一位小数与后端同值/分母 0→null/未定价不出 ¥', () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const days = [
    { day: 'a', uncached: 100, cacheRead: 900, cacheWrite: 50, output: 25, turns: 2,
      cost: { yuan: 1.236, priced: true, unpricedTokens: 7 } },
    { day: 'b', uncached: 10, cacheRead: 0, cacheWrite: 0, output: 5, turns: 1,
      cost: { yuan: 0.4, priced: true, unpricedTokens: 3 } },
  ];
  const t = mod.usageTotalsOf(days);
  assert.equal(t.total, 100 + 900 + 50 + 25 + 10 + 5);
  assert.equal(t.turns, 3);
  assert.equal(t.billed, 100 + 900 + 50 + 10);
  assert.equal(t.cacheHit, 84.9, '900 / 1060 = 84.9（一位小数，与后端同口径）');
  assert.equal(t.costPriced, true);
  assert.equal(t.costYuan, 1.64);
  assert.equal(t.unpricedTokens, 10);

  // 与后端 summary().total.cacheHit 同值
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roost-uc-hit-'));
  const u = createUsage({ file: path.join(dir, 'usage.json') });
  u.record({ chatId: 'g1', usage: { uncached: 100, cacheRead: 900, cacheWrite: 50, output: 25 } });
  const sum = u.summary({ days: 1 });
  assert.equal(mod.usageTotalsOf(sum.days).cacheHit, sum.total.cacheHit, '前端命中率必须与后端 total.cacheHit 同值');

  const zero = mod.usageTotalsOf([{ uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, turns: 0 }]);
  assert.equal(zero.cacheHit, null, '分母 0 → null');
  const unpriced = mod.usageTotalsOf([{ uncached: 1, cost: { yuan: 0, priced: false, unpricedTokens: 12 } }]);
  assert.equal(unpriced.costPriced, false);
  assert.equal(unpriced.costYuan, null, '未定价不出 ¥（null 而非 0）');
  assert.equal(unpriced.unpricedTokens, 12);
  assert.deepEqual(mod.usageTotalsOf(null), {
    total: 0, turns: 0, billed: 0, cacheHit: null, costYuan: null, costPriced: false, unpricedTokens: 0,
  });
});

/* ---------------- 3. 构成切片 ---------------- */

test('T3 构成切片：4 桶标签/值/占比/配色；合计 0 显 —；旧 7 天口径回归一致', () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const u = sampleUsage(90);
  const last7 = u.days.slice(-7);
  const slices = mod.usageSlices(last7);
  assert.deepEqual(slices.map((s) => s.key), ['uncached', 'cacheRead', 'cacheWrite', 'output']);
  assert.deepEqual(slices.map((s) => s.label), ['未缓存输入', '缓存读取', '缓存写入', '模型输出']);
  assert.deepEqual(slices.map((s) => s.color), ['#3b82f6', '#14b8a6', '#f59e0b', '#8b5cf6']);
  const sums = {
    uncached: last7.reduce((a, d) => a + d.uncached, 0),
    cacheRead: last7.reduce((a, d) => a + d.cacheRead, 0),
    cacheWrite: last7.reduce((a, d) => a + d.cacheWrite, 0),
    output: last7.reduce((a, d) => a + d.output, 0),
  };
  for (const s of slices) assert.equal(s.value, sums[s.key], `旧 7 天口径 ${s.key} 值一致`);
  const total = mod.usageTotalsOf(last7).total;
  assert.equal(slices.reduce((a, s) => a + s.value, 0), total, '四桶之和 = total');
  assert.equal(slices.find((s) => s.key === 'cacheRead').pct, `${(sums.cacheRead / total * 100).toFixed(1)}%`);

  const zero = mod.usageSlices([]);
  assert.equal(zero.length, 4);
  assert.ok(zero.every((s) => s.value === 0 && s.pct === '—'), '合计 0 时占比显 —');
});

/* ---------------- 4. 来源汇总 ---------------- */

test('T4 来源汇总：多天累加/降序/unknown 残差/缺失→[]/8 标签/非法键忽略', () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const labels = mod.USAGE_SOURCE_LABELS;
  assert.deepEqual(Object.keys(labels), ['chat', 'review', 'system', 'proactive', 'background', 'ext-llm', 'other', 'unknown']);
  assert.equal(labels.chat, '主对话');
  assert.equal(labels.review, '发送前审核');
  assert.equal(labels.system, '系统');
  assert.equal(labels.proactive, '主动');
  assert.equal(labels.background, '后台整理');
  assert.equal(labels['ext-llm'], '扩展直调');
  assert.equal(labels.other, '其它');
  assert.equal(labels.unknown, '未分来源（旧数据）');

  const days = [
    { uncached: 100, cacheRead: 0, cacheWrite: 0, output: 0, turns: 1,
      sources: {
        chat: { uncached: 60, cacheRead: 0, cacheWrite: 0, output: 0, turns: 1 },
        review: { uncached: 10, cacheRead: 0, cacheWrite: 0, output: 0, turns: 1 },
        bogus: { uncached: 999, turns: 1 },
      } },
    { uncached: 50, cacheRead: 10, cacheWrite: 0, output: 0, turns: 1,
      sources: {
        chat: { uncached: 20, cacheRead: 10, cacheWrite: 0, output: 0, turns: 1 },
        system: { uncached: 5, cacheRead: 0, cacheWrite: 0, output: 0, turns: 1 },
      } },
  ];
  const shares = mod.usageSourceShares(days);
  assert.deepEqual(shares.map((s) => s.key), ['chat', 'unknown', 'review', 'system'], '按 token 降序');
  assert.equal(shares.find((s) => s.key === 'chat').tokens, 90, '多天累加');
  assert.equal(shares.find((s) => s.key === 'review').tokens, 10);
  assert.equal(shares.find((s) => s.key === 'system').tokens, 5);
  assert.equal(shares.find((s) => s.key === 'unknown').tokens, 160 - 90 - 10 - 5, '残差 = total − Σ sources');
  assert.equal(shares.some((s) => s.key === 'bogus'), false, '非法来源键忽略');
  const total = 160;
  assert.equal(shares.reduce((a, s) => a + s.tokens, 0), total, '各来源合计守恒 = total');
  assert.equal(shares[0].label, '主对话');
  assert.equal(shares.find((s) => s.key === 'unknown').label, '未分来源（旧数据）');

  assert.deepEqual(mod.usageSourceShares([{ uncached: 100, output: 5 }]), [], 'sources 缺失/旧数据 → []');
  assert.deepEqual(mod.usageSourceShares([{ uncached: 10, sources: { bogus: { uncached: 10 } } }]), [], '只有非法键 → []');
  assert.deepEqual(mod.usageSourceShares(null), []);
});

/* ---------------- 5. 后端 summary.byModel ---------------- */

function tmpUsage() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roost-uc-byModel-'));
  const file = path.join(dir, 'usage.json');
  return { dir, file, u: createUsage({ file }) };
}
function localDay(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function writeDay(dir, day, raw) {
  const ddir = path.join(dir, 'usage', 'days');
  fs.mkdirSync(ddir, { recursive: true });
  fs.writeFileSync(path.join(ddir, `${day}.json`), typeof raw === 'string' ? raw : JSON.stringify(raw), 'utf8');
}

test('T5 后端 summary.byModel：已定价+未定价分别累计、旧账本落 \'\'、畸形 models 不抛、原型键安全', () => {
  const { u } = tmpUsage();
  const now = Date.now();
  u.record({ chatId: 'g1', at: now, model: 'deepseek-v4-pro', usage: { uncached: 100, cacheRead: 200, cacheWrite: 10, output: 30 } });
  u.record({ chatId: 'g2', at: now, model: 'mystery-x', usage: { uncached: 200, cacheRead: 0, cacheWrite: 0, output: 50 } });
  const s = u.summary({ days: 1, now });
  assert.ok(s.byModel && typeof s.byModel === 'object', 'summary 应含 byModel');
  assert.deepEqual(s.byModel['deepseek-v4-pro'], { uncached: 100, cacheRead: 200, cacheWrite: 10, output: 30, tokens: 340 });
  assert.deepEqual(s.byModel['mystery-x'], { uncached: 200, cacheRead: 0, cacheWrite: 0, output: 50, tokens: 250 },
    '未定价模型 token 照样全量累计');
  const totalTok = s.total.uncached + s.total.cacheRead + s.total.cacheWrite + s.total.output;
  assert.equal(Object.values(s.byModel).reduce((a, m) => a + m.tokens, 0), totalTok, 'byModel 合计 = total 四桶和');
  assert.equal(s.cost.unpricedTokens, 250, '未定价 token 仍进 cost.unpricedTokens');
  // 既有字段保持
  assert.ok(Array.isArray(s.days));
  assert.ok(s.bySource && typeof s.bySource === 'object');
  assert.equal(typeof s.total.cacheHit, 'number');

  // 旧账本（无 models）：全天落 '' = 未记录模型
  const old = tmpUsage();
  const day = localDay();
  writeDay(old.dir, day, {
    total: { uncached: 11, cacheRead: 22, cacheWrite: 3, output: 44, turns: 2 },
    chats: { g1: { uncached: 11, cacheRead: 22, cacheWrite: 3, output: 44, turns: 2 } },
  });
  const so = createUsage({ file: old.file }).summary({ days: 1 });
  assert.deepEqual(Object.keys(so.byModel), ['']);
  assert.deepEqual(so.byModel[''], { uncached: 11, cacheRead: 22, cacheWrite: 3, output: 44, tokens: 80 });

  // 畸形 models：不抛、合法项照常
  const bad = tmpUsage();
  writeDay(bad.dir, day, {
    total: { uncached: 5, cacheRead: 0, cacheWrite: 0, output: 0, turns: 1 },
    models: { bad: null, weird: 'abc', arr: [1, 2], nested: { idle: { uncached: 'x', output: -4 } }, ok: { idle: { uncached: 5, output: 0 } } },
  });
  const sb = createUsage({ file: bad.file }).summary({ days: 1 });
  assert.deepEqual(sb.byModel.ok, { uncached: 5, cacheRead: 0, cacheWrite: 0, output: 0, tokens: 5 });
  assert.equal('bad' in sb.byModel, false);
  assert.equal('weird' in sb.byModel, false);
  assert.equal('arr' in sb.byModel, false);
  assert.equal('nested' in sb.byModel, false, '全 0/非法值不产生条目');

  // 原型键：raw 日文件含 __proto__ / constructor 模型名
  const proto = tmpUsage();
  const models = Object.create(null);
  models['__proto__'] = { idle: { uncached: 7, cacheRead: 0, cacheWrite: 0, output: 0, turns: 1 } };
  models['constructor'] = { idle: { uncached: 8, cacheRead: 0, cacheWrite: 0, output: 0, turns: 1 } };
  writeDay(proto.dir, day, JSON.stringify({
    total: { uncached: 15, cacheRead: 0, cacheWrite: 0, output: 0, turns: 2 },
    models,
  }));
  const sp = createUsage({ file: proto.file }).summary({ days: 1 });
  assert.equal(Object.getPrototypeOf(sp.byModel), Object.prototype, 'byModel 仍是普通对象（无原型污染）');
  assert.equal(Object.prototype.hasOwnProperty.call(sp.byModel, '__proto__'), true, '__proto__ 应作为自有键出现');
  assert.equal(Object.prototype.hasOwnProperty.call(sp.byModel, 'constructor'), true, 'constructor 应作为自有键出现');
  assert.equal(sp.byModel['__proto__'].tokens, 7);
  assert.equal(sp.byModel['constructor'].tokens, 8);
  assert.equal(({}).uncached, undefined, '不能污染 Object.prototype');
  assert.equal(Object.keys(sp.byModel).sort().join(','), '__proto__,constructor');

  // record() 写 __proto__ 模型名也不污染
  const rec = tmpUsage();
  rec.u.record({ chatId: 'gx', at: now, model: '__proto__', usage: { uncached: 3, output: 4 } });
  const sr = rec.u.summary({ days: 1, now });
  assert.equal(Object.prototype.hasOwnProperty.call(sr.byModel, '__proto__'), true);
  assert.equal(sr.byModel['__proto__'].tokens, 7);
  assert.equal(({}).uncached, undefined);
});

/* ---------------- 6. 前端 usageModelShares ---------------- */

test('T6 usageModelShares：优先 byModel、回退 cost.byModel 标 pricedOnly、\'\'→未记录模型、top5+其它守恒', () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);

  // byModel 优先，且与 cost.byModel 并存时仍按全量 token 算份额
  const u = sampleUsage(7);
  const shares = mod.usageModelShares(u);
  assert.equal(shares.pricedOnly, false, '有 byModel 不走旧账本回退');
  assert.deepEqual(shares.map((s) => s.key), ['deepseek-v4-pro', 'mystery-model']);
  assert.equal(shares[0].tokens, 1050);
  assert.equal(shares[0].yuan, 1, '已定价模型合并 cost.byModel 的金额');
  assert.equal(shares[1].yuan, null, '未定价模型无金额');
  assert.equal(shares[0].pct, '84.0%');
  assert.equal(shares.reduce((a, s) => a + s.tokens, 0), 1250);

  // '' → 未记录模型
  const withEmpty = mod.usageModelShares({ byModel: { '': { uncached: 10, cacheRead: 0, cacheWrite: 0, output: 0, tokens: 10 }, m: { tokens: 5 } } });
  assert.equal(withEmpty.find((s) => s.key === '').label, '未记录模型');

  // 无 byModel → 回退 cost.byModel 并 pricedOnly=true
  const fallback = mod.usageModelShares({ cost: { priced: true, byModel: {
    a: { yuan: 1.5, tokens: 1000 }, b: { yuan: 0.5, tokens: 500 }, c: { yuan: 0.1, tokens: 100 },
  } } });
  assert.equal(fallback.pricedOnly, true, '旧账本只有 cost.byModel 时必须标 pricedOnly');
  assert.deepEqual(fallback.map((s) => s.key), ['a', 'b', 'c']);
  assert.equal(fallback[0].yuan, 1.5);
  assert.equal(fallback[0].pct, '62.5%');
  assert.equal(fallback.reduce((a, s) => a + s.tokens, 0), 1600);

  // top5 + 其它守恒
  const many = {};
  const toks = [100, 90, 80, 70, 60, 50, 40, 30];
  toks.forEach((t, i) => { many[`m${i}`] = { tokens: t, yuan: i < 2 ? i + 1 : 0 }; });
  const top = mod.usageModelShares({ byModel: many, cost: { byModel: { m0: { yuan: 1, tokens: 100 }, m1: { yuan: 2, tokens: 90 } } } });
  assert.equal(top.length, 6, '前 5 + 其它');
  assert.equal(top.at(-1).key, '__other__');
  assert.equal(top.at(-1).label, '其它');
  assert.equal(top.slice(0, 5).reduce((a, s) => a + s.tokens, 0), 400);
  assert.equal(top.at(-1).tokens, 120, '其它 = 50+40+30');
  assert.equal(top.reduce((a, s) => a + s.tokens, 0), toks.reduce((a, b) => a + b, 0), '守恒：总和 = 全量');

  // 空
  const empty = mod.usageModelShares(null);
  assert.equal(empty.length, 0);
  assert.equal(empty.pricedOnly, false);
});

/* ---------------- 7. 渲染结构与空/错态 ---------------- */

test('T7 渲染结构：范围组 3 按钮 aria-pressed、figure/usage-bars、details 表格每日行、空/错/全零态无 NaN', async () => {
  try {
    const rt = makeReact();
    const mod = loadClient(rt.React);

    // 先测 usage=null 初始态（不跑 effect）不抛且显示读取中
    const freshRt = makeReact();
    const freshMod = loadClient(freshRt.React);
    let initial;
    assert.doesNotThrow(() => {
      freshRt.begin();
      initial = expandUsage(freshMod.OverviewTab({
        st: null, setupSt: null, statusErr: '', toast: () => {}, reload: () => {}, busy: false, onGo: () => {}, logs: null,
      }));
    });
    assert.ok(textOf(initial).includes('读取中…'), 'usage=null 时显示读取中且不抛');

    // 90 天样本：挂载后检查结构
    const { tree, calls, rerender } = await mountOverview(mod, rt, sampleUsage(90));
    const rangeGroups = findAll(tree, (n) => n.props?.role === 'group' && n.props?.['aria-label'] === '用量时间范围');
    assert.equal(rangeGroups.length, 1, '应有一个范围组 role=group aria-label="用量时间范围"');
    const btns = findAll(rangeGroups[0], (n) => n.type === 'button');
    assert.equal(btns.length, 3, '范围按钮 3 个（7/30/90）');
    assert.deepEqual(btns.map((b) => textOf(b)), ['7 天', '30 天', '90 天']);
    assert.deepEqual(btns.map((b) => b.props['aria-pressed']), ['true', 'false', 'false'], '默认 7 天 aria-pressed');

    const figures = findAll(tree, (n) => n.type === 'figure');
    assert.ok(figures.length >= 4, '趋势/构成/来源/模型四个 figure');
    assert.ok(figures.every((f) => typeof f.props?.['aria-label'] === 'string' && f.props['aria-label'].length > 0), '每个 figure 有 aria-label');
    assert.ok(findAll(tree, (n) => n.props?.className === 'usage-bars').length === 1, '趋势柱容器 usage-bars 存在');
    assert.ok(findAll(tree, (n) => n.props?.role === 'img' && typeof n.props?.['aria-label'] === 'string').length >= 7, '每根柱 role=img + aria-label');

    const details = findAll(tree, (n) => n.type === 'details');
    assert.ok(details.length >= 1, '应有 details 数据表回退');
    const rowCount = (d) => findAll(d, (n) => n.type === 'tr').length - 1;
    assert.equal(rowCount(details[0]), 7, '默认 7 天表格含 7 行每日数据');

    // 切到 30 天：纯本地切片，表格变 30 行，不发新请求
    const callsBefore = calls.length;
    const btn30 = btns.find((b) => textOf(b) === '30 天');
    btn30.props.onClick();
    const tree30 = await rerender();
    const ranges30 = findAll(tree30, (n) => n.props?.role === 'group' && n.props?.['aria-label'] === '用量时间范围');
    assert.deepEqual(findAll(ranges30[0], (n) => n.type === 'button').map((b) => b.props['aria-pressed']), ['false', 'true', 'false']);
    assert.equal(rowCount(findAll(tree30, (n) => n.type === 'details')[0]), 30, '切 30 天后表格 30 行');
    assert.equal(calls.length, callsBefore, '切换范围不得新增请求');
    assert.ok(textOf(tree).includes('未记录模型') === false);

    const txt = textOf(tree);
    assert.ok(!/NaN|undefined|Infinity/.test(txt), '正常数据文本不得出现 NaN/undefined/Infinity');

    // 错误态：ok:false / 抛出 → 用量暂时读不到（刷新重试），不再无限读取中
    const errRt = makeReact();
    const errMod = loadClient(errRt.React);
    const err = await mountOverview(errMod, errRt, { ok: false, message: '坏了' });
    const errTxt = textOf(err.tree);
    assert.ok(errTxt.includes('用量暂时读不到（刷新重试）'), '失败要显示错误态文案');
    assert.ok((errTxt.match(/用量暂时读不到（刷新重试）/g) || []).length >= 4, '趋势/构成/来源/模型都进入错误态，而非停在读取中');
    assert.equal(err.calls.length, 2, '失败也只发一轮请求（不循环重试）');

    // 全零：各图各自空态，文本无 NaN/undefined/Infinity
    const zeroRt = makeReact();
    const zeroMod = loadClient(zeroRt.React);
    const zeroUsage = {
      ok: true,
      days: Array.from({ length: 90 }, (_, i) => ({
        day: dayStr(i), uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, turns: 0,
        cost: { yuan: 0, priced: false, unpricedTokens: 0, byModel: {} }, sources: {},
      })),
      byModel: {}, cost: { yuan: 0, priced: false, unpricedTokens: 0, byModel: {} },
    };
    const zero = await mountOverview(zeroMod, zeroRt, zeroUsage);
    const zeroTxt = textOf(zero.tree);
    assert.ok(zeroTxt.includes('这段时间还没有用量'), '趋势/构成各有空态');
    assert.ok(zeroTxt.includes('旧记录没有来源明细'), '来源空态');
    assert.ok(zeroTxt.includes('这段时间还没有模型用量'), '模型空态');
    assert.ok(!/NaN|undefined|Infinity/.test(zeroTxt), '全零文本不得出现 NaN/undefined/Infinity');
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ---------------- 8. 请求与 effect ---------------- */

test('T8 请求与 effect：概览挂载只发 1 次 /usage?days=90 + 1 次 /chats，切换范围/重渲染不新增', async () => {
  try {
    const rt = makeReact();
    const mod = loadClient(rt.React);
    const { tree, calls, rerender } = await mountOverview(mod, rt, sampleUsage(90));
    const usageCalls = calls.filter((u) => u.includes('/usage'));
    const chatCalls = calls.filter((u) => u.includes('/chats'));
    assert.equal(usageCalls.length, 1, '只发 1 次 /usage 请求');
    assert.ok(usageCalls[0].endsWith('/usage?days=90'), `概览必须拉 90 天，实际 ${usageCalls[0]}`);
    assert.equal(chatCalls.length, 1, '只发 1 次 /chats 请求');
    assert.equal(calls.length, 2, '概览挂载总共只有 2 个请求');

    // 切 90 天（两次状态变化）仍不新增请求
    const btns = findAll(findAll(tree, (n) => n.props?.['aria-label'] === '用量时间范围')[0], (n) => n.type === 'button');
    btns.find((b) => textOf(b) === '90 天').props.onClick();
    const t1 = await rerender();
    assert.equal(calls.length, 2, '切 90 天不发请求');
    const btns1 = findAll(findAll(t1, (n) => n.props?.['aria-label'] === '用量时间范围')[0], (n) => n.type === 'button');
    btns1.find((b) => textOf(b) === '7 天').props.onClick();
    await rerender();
    assert.equal(calls.length, 2, '切回 7 天不发请求');

    // 源码约束：只有一个 /usage?days=90 与一个 /usage?days=7（ContextTab），无其它 days
    const src = readClientSource('client-src/client.ts');
    assert.equal((src.match(/get\('\/usage/g) || []).length, 2, "get('/usage 仍 2 处");
    assert.equal((src.match(/\/usage\?days=90/g) || []).length, 1);
    assert.equal((src.match(/\/usage\?days=7/g) || []).length, 1);
    assert.equal((src.match(/\/usage\?days=(?!90'|7')/g) || []).length, 0, '不得新增其它 days 参数');
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ---------------- 9. 回归 / 无新依赖 ---------------- */

test('T9 回归/无新依赖：host.ts 无新路由、package 零运行依赖、ext-docs:check 绿、client-render 绿', () => {
  const host = read('ts-src/host.ts');
  assert.equal((host.match(/route\('\/usage'/g) || []).length, 1, '/usage 路由仍只有 1 处');
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.version, '1.5.2', '发版后版本应为 1.5.2');
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0, '不得新增运行依赖');
  assert.deepEqual(Object.keys(pkg.devDependencies || {}).sort(), ['@types/node', 'esbuild', 'typescript']);

  const docs = spawnSync(process.execPath, [path.join('scripts', 'build-ext-docs.mjs'), '--check'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(docs.status, 0, `ext-docs:check 应通过：${docs.stderr || docs.stdout}`);

  assert.ok(read('client/client.js').includes('USAGE_SOURCE_LABELS'), '产物已同步标签常量');
  const render = spawnSync(process.execPath, ['--test', path.join('test', 'client-render.test.js')], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(render.status, 0, `client-render.test.js 应全绿：${render.stderr || render.stdout}`);
});
