/**
 * 204 · G1-27 面板残余合集（批16）
 *
 * A（U58）：serviceBadgeOf 拼 hint（≤160 码点）+ broken 行「重试」按钮（复用现有刷新，零新路由）
 * B（U40）：补全面板「当前人格 / 本群」视角切换 + replace/clear 内联二次确认（确认前零请求）
 * C（U47 B3）：梗库面板只读「试查」+ owner-only 只读路由 POST /memes/lookup（响应白名单）
 *
 * 跑法：node --test test/panel-residuals-b16.test.js（需先 npm run build:ts）
 */
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import ts from 'typescript';

import { createPersonaSupplementStore } from '../src/persona-supplement.js';

const noop = () => () => {};
const ROOT = new URL('..', import.meta.url);
const src = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

/* ------------------------------------------------------------------ *
 * 公共夹具：真 host（temp dataDir，不碰真实数据目录）
 * ------------------------------------------------------------------ */

async function bootHost(seedFn) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-b16-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ persona: { current: 'default' } }), 'utf8');
  if (seedFn) seedFn(dir);
  process.env.DSH_ROOST_DATA = dir;

  const routes = new Map();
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
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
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

  const call = async (path, { method = 'GET', body = null, peer = { id: 'test-owner', principal: { kind: 'owner' } } } = {}) => {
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
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin' },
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
  return { dir, call, routes, close };
}

/* ------------------------------------------------------------------ *
 * 公共夹具：会重渲染 / 跑 effect 的假 React（不引 jsdom）
 * ------------------------------------------------------------------ */

function makeReact() {
  const hooks = [];
  let cursor = 0;
  let dirty = false;
  let pending = [];
  const same = (a, b) => Array.isArray(a) && Array.isArray(b)
    && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

  return {
    reset() { hooks.length = 0; cursor = 0; dirty = false; pending = []; },
    rewind() { cursor = 0; dirty = false; },
    get dirty() { return dirty; },
    takeEffects() { const p = pending; pending = []; return p; },
    React: {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      useState: (init) => {
        const k = cursor++;
        if (!(k in hooks)) hooks[k] = { kind: 'state', v: typeof init === 'function' ? init() : init };
        const slot = hooks[k];
        return [slot.v, (next) => {
          const val = typeof next === 'function' ? next(slot.v) : next;
          if (!Object.is(val, slot.v)) { slot.v = val; dirty = true; }
        }];
      },
      useEffect: (fn, deps) => {
        const k = cursor++;
        const prev = hooks[k];
        const shouldRun = !prev || !Array.isArray(deps) || !same(prev.deps, deps);
        if (shouldRun) {
          if (prev && typeof prev.cleanup === 'function') { try { prev.cleanup(); } catch {} }
          const slot = { kind: 'effect', deps, fn, cleanup: null };
          hooks[k] = slot;
          pending.push(slot);
        }
      },
      useCallback: (fn, deps) => {
        const k = cursor++;
        const prev = hooks[k];
        if (prev && prev.kind === 'cb' && same(prev.deps, deps)) return prev.fn;
        hooks[k] = { kind: 'cb', deps, fn };
        return fn;
      },
      useMemo: (fn, deps) => {
        const k = cursor++;
        const prev = hooks[k];
        if (prev && prev.kind === 'memo' && same(prev.deps, deps)) return prev.v;
        const v = fn();
        hooks[k] = { kind: 'memo', deps, v };
        return v;
      },
      useRef: (v) => {
        const k = cursor++;
        if (!(k in hooks)) hooks[k] = { kind: 'ref', current: v };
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

function loadClient(react) {
  const code = src('client/client.js');
  let mod = null;
  const win = {
    __ModuleLoader__: {
      load: (cfg) => { mod = cfg.factory((name) => (name === 'react' ? react : {})); },
    },
  };
  // eslint-disable-next-line no-new-func
  new Function('window', code)(win);
  return mod;
}

const flush = async () => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
};

async function settle(rt, renderFn, max = 14) {
  rt.rewind();
  let tree = renderFn();
  for (let i = 0; i < max; i += 1) {
    const effs = rt.takeEffects();
    for (const slot of effs) {
      try {
        const c = slot.fn();
        slot.cleanup = typeof c === 'function' ? c : null;
      } catch { /* 测试夹具里吞掉组件副作用异常，交给断言抓 */ }
    }
    await flush();
    if (!rt.dirty && effs.length === 0) break;
    rt.rewind();
    tree = renderFn();
  }
  return tree;
}

async function rerender(rt, renderFn) {
  rt.rewind();
  return renderFn();
}

function walk(node, fn) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, fn)); return; }
  fn(node);
  walk(node.props?.children, fn);
}

function textOf(node) {
  if (node == null || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node.props?.children);
}

function nodesOf(tree, pred) {
  const out = [];
  walk(tree, (n) => { if (pred(n)) out.push(n); });
  return out;
}

const buttonsByText = (tree, label) => nodesOf(tree,
  (n) => n.type === 'button' && textOf(n).trim() === label);

function installFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    let body = null;
    try { body = init.body ? JSON.parse(init.body) : null; } catch {}
    const rec = { url: String(url), method, body };
    calls.push(rec);
    const data = await handler(rec);
    return { status: Number(data?.__status) || 200, text: async () => JSON.stringify(data ?? {}) };
  };
  return calls;
}

const apiPathOf = (url) => {
  const s = String(url);
  const i = s.indexOf('/roost/api');
  const p = i >= 0 ? s.slice(i + '/roost/api'.length) : s;
  return p.split('?')[0];
};

function hasTextOrTitle(tree, needle) {
  let hit = false;
  walk(tree, (n) => {
    if (hit) return;
    if (textOf(n).includes(needle) || String(n.props?.title || '').includes(needle)) hit = true;
  });
  return hit;
}

/* ================================================================== *
 * A · U58 hint tooltip + broken 行重试
 * ================================================================== */

function sliceClientFn(source, name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) return '';
  const lineEnd = source.indexOf('\n', start);
  if (lineEnd < 0) return source.slice(start);
  const rest = source.slice(lineEnd + 1);
  const m = /\n    function /.exec(rest);
  const end = m ? lineEnd + 1 + m.index : source.length;
  return source.slice(start, end);
}

function loadServiceBadgeOf() {
  const fnSrc = sliceClientFn(readClientSource('client-src/client.ts'), 'serviceBadgeOf');
  const js = ts.transpileModule(fnSrc, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  // eslint-disable-next-line no-new-func
  return new Function(js + '\nreturn serviceBadgeOf;')();
}

test('A1 serviceBadgeOf：hint 拼入 title（reason · hint / 仅 hint）、≤160 码点截断、空/非字符串与旧输出逐字一致', () => {
  const badge = loadServiceBadgeOf();

  const withBoth = badge({ state: 'broken', code: 'crash', reason: '脚本崩溃', hint: '点「重试」；再次失败请查看日志' });
  assert.equal(withBoth.title, '脚本崩溃 · 点「重试」；再次失败请查看日志');
  assert.equal(withBoth.text, '故障（崩溃）', '可见文本不变');
  assert.equal(withBoth.color, 'var(--bad)', '颜色不变');
  assert.equal(withBoth.cfgLink, false, 'cfgLink 语义不变');

  const hintOnly = badge({ state: 'broken', code: 'hang', reason: '', hint: '检查是否死循环' });
  assert.equal(hintOnly.title, '检查是否死循环', 'reason 空时只留 hint');

  const noHint = badge({ state: 'disabled', code: '', reason: '被停用', hint: '' });
  assert.deepEqual(noHint, { text: '已停用', color: 'var(--muted, #888)', title: '被停用', cfgLink: false });

  const nonString = badge({ state: 'unknown', code: '', reason: '还没测', hint: 42 });
  assert.deepEqual(nonString, { text: '未检测', color: 'var(--muted, #888)', title: '还没测', cfgLink: false });
  const nullHint = badge({ state: 'broken', code: '', reason: '故障', hint: null });
  assert.equal(nullHint.title, '故障');

  const unconfigured = badge({
    state: 'unconfigured', code: 'config_missing', reason: '缺 2 项必填：令牌、城市', hint: '去「设置」补齐必填项',
  });
  assert.equal(unconfigured.text, '没配 · 缺 2 项', '短文本仍从 reason 解析');
  assert.equal(unconfigured.cfgLink, true);
  assert.equal(unconfigured.title, '缺 2 项必填：令牌、城市 · 去「设置」补齐必填项');

  assert.equal(badge({ state: 'ok', code: 'ok', reason: '本地静态检查通过', hint: '无' }), null, 'ok 仍不画');

  const long = badge({
    state: 'broken', code: 'crash',
    reason: '原'.repeat(120), hint: '提'.repeat(200),
  });
  const cps = Array.from(long.title);
  assert.ok(cps.length <= 160, `title 总长须 ≤160 码点，实际 ${cps.length}`);
  assert.ok(long.title.startsWith('原'.repeat(120)), '截断保留前缀');
  assert.ok(long.title.endsWith('…'), '截断以省略号收尾');

  const emoji = badge({ state: 'broken', code: '', reason: '', hint: '😀'.repeat(170) });
  assert.equal(Array.from(emoji.title).length, 160, '按码点而不是 UTF-16 单元截断');
});

test('A2 broken 行显示「重试」并触发当前页刷新，非 broken 无按钮；失败有 toast；零新路由', async () => {
  const clientSrc = readClientSource('client-src/client.ts');
  const block = sliceClientFn(clientSrc, 'ExtSettingsBlock');
  assert.ok(block.includes('svc.state === \'broken\''), '按 broken 判定渲染重试');
  assert.ok(block.includes('retryService(`ext:${x.id}`)'), '已装行重试复用 retryService');
  assert.ok(block.includes('retryService(`script:${x.id}`)'), '脚本行重试复用 retryService');
  assert.ok(block.includes('disabled: svcRetrying['), '点击期间禁用防重');
  assert.match(block, /const retryService = async \(key\) => \{[\s\S]*?await load\(\)[\s\S]*?loadMarket\(true, marketFilters\(\)\)[\s\S]*?toast\(/,
    'retryService 复用 load/loadMarket 且失败 toast');
  assert.equal(clientSrc.includes('/extensions/retry/service'), false, '不新增刷新路由');

  const rt = makeReact();
  const mod = loadClient(rt.React);
  let hold = null;
  let extGetCount = 0;
  const calls = installFetch(async (rec) => {
    const path = apiPathOf(rec.url);
    if (path === '/quick' && rec.body?.op === 'extensions.get') {
      extGetCount += 1;
      if (hold) await hold;
      return {
        ok: true, enabled: true, status: {},
        rows: [
          {
            id: 'bad1', name: '坏扩展', usage: '', bytes: 10, chars: 10, cap: 200,
            foreign: false, scopes: [],
            serviceState: { state: 'broken', code: 'crash', reason: '脚本崩溃', hint: '点「重试」；再次失败请查看日志' },
            configStatus: { ok: true },
          },
          {
            id: 'good1', name: '好扩展', usage: '', bytes: 10, chars: 10, cap: 200,
            foreign: false, scopes: [],
            serviceState: { state: 'ok', code: 'ok', reason: '', hint: '' },
            configStatus: { ok: true },
          },
        ],
        problems: [], loadErrors: [],
      };
    }
    if (path === '/quick' && rec.body?.op === 'extensions.market.source') return { ok: true, source: 'github', customUrl: '' };
    if (path === '/config') return { ok: true, config: { extensions: {} } };
    if (path === '/status') return { ok: true };
    return { ok: true };
  });
  const toasts = [];
  const render = () => mod.ExtSettingsBlock({ toast: (m) => toasts.push(String(m)), part: 'installed', reloadExtPages: () => {} });
  const tree = await settle(rt, render);

  const txt = textOf(tree);
  assert.ok(txt.includes('坏扩展'), '坏扩展行要渲染');
  assert.ok(txt.includes('故障（崩溃）'), 'broken 徽章文本');
  const retryBtns = buttonsByText(tree, '重试');
  assert.equal(retryBtns.length, 1, '只有 broken 行有重试按钮（非 broken 无）');
  const dots = nodesOf(tree, (n) => n.props?.className === 'roost-warn-dot');
  assert.equal(dots[0].props.title, '脚本崩溃 · 点「重试」；再次失败请查看日志', '渲染 title 带 hint');

  const before = extGetCount;
  let release;
  hold = new Promise((r) => { release = r; });
  retryBtns[0].props.onClick();
  await flush();
  let mid = await rerender(rt, render);
  const midBtn = buttonsByText(mid, '重试中…')[0];
  assert.ok(midBtn, '点击期间按钮显示重试中');
  assert.equal(midBtn.props.disabled, true, '点击期间禁用防重');
  assert.equal(extGetCount, before + 1, '点击重试会重新拉取 extensions.get');

  hold = null;
  release();
  await flush();
  await settle(rt, render);
  assert.ok(buttonsByText(await rerender(rt, render), '重试').length >= 1, '完成后恢复可点');
  assert.ok(calls.some((c) => apiPathOf(c.url) === '/quick' && c.body?.op === 'extensions.get'), '确实走了现有扩展列表接口');
  assert.equal(calls.some((c) => /retry\/service/.test(c.url)), false, '没有新刷新路由');

  /** 失败 toast：下一次 extensions.get 返回 ok:false，点击重试应 toast 服务端 message */
  let failNext = true;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const path = apiPathOf(url);
    let body = null;
    try { body = init.body ? JSON.parse(init.body) : null; } catch {}
    calls.push({ url: String(url), method: String(init.method || 'GET').toUpperCase(), body });
    if (path === '/quick' && body?.op === 'extensions.get' && failNext) {
      failNext = false;
      return { status: 200, text: async () => JSON.stringify({ ok: false, message: '刷新炸了' }) };
    }
    if (path === '/quick' && body?.op === 'extensions.get') {
      return {
        status: 200,
        text: async () => JSON.stringify({
          ok: true, enabled: true, status: {}, problems: [], loadErrors: [],
          rows: [{
            id: 'bad1', name: '坏扩展', usage: '', bytes: 10, chars: 10, cap: 200,
            foreign: false, scopes: [],
            serviceState: { state: 'broken', code: 'crash', reason: '脚本崩溃', hint: '' },
            configStatus: { ok: true },
          }],
        }),
      };
    }
    if (path === '/quick' && body?.op === 'extensions.market.source') {
      return { status: 200, text: async () => JSON.stringify({ ok: true, source: 'github', customUrl: '' }) };
    }
    if (path === '/config') return { status: 200, text: async () => JSON.stringify({ ok: true, config: { extensions: {} } }) };
    return { status: 200, text: async () => JSON.stringify({ ok: true }) };
  };
  try {
    const treeNow = await settle(rt, render);
    const btnNow = buttonsByText(treeNow, '重试')[0];
    assert.ok(btnNow, '仍可点重试');
    await btnNow.props.onClick();
    await flush();
    await settle(rt, render);
    assert.ok(toasts.includes('刷新炸了'), '失败时 toast 服务端 message');
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.ok(block.includes("if (r?.ok === false) { toast(r.message || '刷新失败'); return }"), '失败回 toast');
  assert.ok(block.includes("toast('刷新失败：' + (e?.message || e))"), '异常也 toast');
});

/* ================================================================== *
 * B · U40 群补全视角 + replace/clear 二次确认
 * ================================================================== */

test('B1 补全视角纯函数：无 chatId 不显示「本群」、私聊/不明禁用并说明、group 请求带 scope+chatId、persona 保持原参数', () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  assert.equal(typeof mod.supplementScopeView, 'function', '缺 supplementScopeView 导出');
  assert.equal(typeof mod.supplementScopeTitle, 'function', '缺 supplementScopeTitle 导出');
  assert.equal(typeof mod.supplementWriteBody, 'function', '缺 supplementWriteBody 导出');
  assert.equal(typeof mod.supplementConfirmText, 'function', '缺 supplementConfirmText 导出');

  assert.deepEqual(mod.supplementScopeView({ chatId: '', chatKind: '' }), {
    showSwitch: false, groupEnabled: false, groupReason: '当前没有会话上下文', label: '当前人格',
  });
  const grp = mod.supplementScopeView({ chatId: 'g1', chatKind: 'group' });
  assert.equal(grp.showSwitch, true);
  assert.equal(grp.groupEnabled, true);
  const c2c = mod.supplementScopeView({ chatId: 'u1', chatKind: 'c2c' });
  assert.equal(c2c.groupEnabled, false);
  assert.match(c2c.groupReason, /私聊/);
  const unknown = mod.supplementScopeView({ chatId: 'x1', chatKind: '' });
  assert.equal(unknown.groupEnabled, false);
  assert.match(unknown.groupReason, /类型不明/);

  assert.equal(mod.supplementScopeTitle('persona'), '已教规则（补全）');
  assert.equal(mod.supplementScopeTitle('group'), '本群的补全');

  assert.deepEqual(
    mod.supplementWriteBody({ action: 'remove', id: 'default', scope: 'persona', chatId: 'g1', line: '规则一' }),
    { id: 'default', scope: 'persona', line: '规则一' },
    'persona 删除保持原参数，不带 chatId',
  );
  assert.deepEqual(
    mod.supplementWriteBody({ action: 'remove', id: 'default', scope: 'group', chatId: 'g1', line: '规则一' }),
    { id: 'default', scope: 'group', chatId: 'g1', line: '规则一' },
  );
  assert.deepEqual(
    mod.supplementWriteBody({ action: 'undo', id: 'default', scope: 'persona', chatId: 'g1' }),
    { id: 'default', scope: 'persona' },
  );
  assert.deepEqual(
    mod.supplementWriteBody({ action: 'undo', id: 'default', scope: 'group', chatId: 'g1' }),
    { id: 'default', scope: 'group', chatId: 'g1' },
  );
  assert.deepEqual(
    mod.supplementWriteBody({ action: 'replace', id: 'default', scope: 'persona', chatId: 'g1', content: '新规则' }),
    { id: 'default', scope: 'persona', action: 'replace', content: '新规则' },
    'persona 替换不误伤本群',
  );
  assert.deepEqual(
    mod.supplementWriteBody({ action: 'clear', id: 'default', scope: 'group', chatId: 'g1', content: 'x' }),
    { id: 'default', scope: 'group', chatId: 'g1', action: 'clear' },
    'group 清空只带 group scope + chatId，不带 content',
  );

  const clientSrc = readClientSource('client-src/client.ts');
  const her = sliceClientFn(clientSrc, 'HerTab');
  assert.ok(her.includes("'/personas/supplement?id=' + encodeURIComponent(id) + '&chatId=' + encodeURIComponent(cid)"),
    '本群视角 GET 带 chatId');
  assert.ok(her.includes("supplementScopeTitle(supScope)"), '标题随视角变化');
  assert.ok(her.includes("switchSupScope('persona')") && her.includes("switchSupScope('group')"), '两个视角切换入口');
  assert.ok(her.includes('本群的补全'), '群视角文案明确');
  assert.ok(her.includes('supScope === \'group\''), '按视角分支');
  assert.match(her, /supScopeView\.showSwitch[\s\S]{0,900}本群/, '无 chatId 不渲染切换（showSwitch=false）');
});

test('B2 假 DOM：切「本群」请求带 chatId；清空/替换点击先亮确认条零请求，取消零请求，确认恰一次且只动当前 scope', async () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const calls = installFetch(async (rec) => {
    const path = apiPathOf(rec.url);
    const method = rec.method;
    if (path === '/personas/repo') return { ok: true, personas: [], pending: 0, gate: { ok: true } };
    if (path === '/persona/scope') return { ok: true, enabled: false, policy: '', owner: '', byChat: {} };
    if (path === '/personas/read') return { ok: true, raw: '---\nname: 默认\n---\n正文' };
    if (path === '/personas/refs/list') return { ok: true, images: [] };
    if (path === '/persona/stability') return { ok: true, score: null };
    if (path === '/personas/supplement' && method === 'GET') {
      if (rec.url.includes('chatId=g1')) {
        return { ok: true, supplement: '规则一', group: '群规一', lines: { persona: ['规则一'], group: ['群规一'] } };
      }
      return { ok: true, supplement: '规则一', group: '', lines: { persona: ['规则一'], group: [] } };
    }
    if (path === '/personas/supplement' && method === 'POST') {
      const msg = rec.body?.action === 'clear' ? '已清空本群的补全。' : '已替换当前人格的补全。';
      return { ok: true, message: msg, supplement: '', group: '', lines: { persona: [], group: [] } };
    }
    return { ok: true };
  });
  const toasts = [];
  const props = {
    config: { persona: { current: 'default' } },
    personas: {
      ok: true, current: 'default', byChat: {}, usage: {},
      personas: [{ id: 'default', label: '默认', name: '默认', tags: [], chars: 10 }],
    },
    mem: { chatId: 'g1', personaOverride: '', authz: null },
    chats: [{ chatId: 'g1', kind: 'group', title: '测试群' }],
    toast: (m) => toasts.push(String(m)),
    save: async () => ({ ok: true }), reload: async () => {}, quick: null, feat: null,
    reloadCaps: async () => {}, busy: false,
    repoSeed: { ok: true, personas: [], pending: 0, gate: { ok: true } },
  };
  const render = () => mod.HerTab(props);
  let tree = await settle(rt, render);

  const editBtn = buttonsByText(tree, '编辑')[0];
  assert.ok(editBtn, '人格列表要有「编辑」入口');
  await editBtn.props.onClick();
  await flush();
  tree = await settle(rt, render);
  let txt = textOf(tree);
  assert.ok(txt.includes('已教规则（补全）'), '默认当前人格视角标题');
  assert.ok(txt.includes('规则一'), '全局补全行');
  assert.ok(buttonsByText(tree, '当前人格').length === 1 && buttonsByText(tree, '本群').length === 1, '有群上下文时显示两个视角');
  const groupGet0 = calls.filter((c) => apiPathOf(c.url) === '/personas/supplement' && c.method === 'GET');
  assert.ok(groupGet0.some((c) => !c.url.includes('chatId=')), '默认 persona 请求不带 chatId');

  // 切到本群
  buttonsByText(tree, '本群')[0].props.onClick();
  await flush();
  tree = await settle(rt, render);
  txt = textOf(tree);
  assert.ok(txt.includes('本群的补全'), '群视角标题明确');
  assert.ok(txt.includes('群规一'), '展示本群补全');
  assert.ok(calls.some((c) => apiPathOf(c.url) === '/personas/supplement' && c.method === 'GET' && c.url.includes('chatId=g1')),
    '群视角 GET 带 chatId');

  const postSup = () => calls.filter((c) => apiPathOf(c.url) === '/personas/supplement' && c.method === 'POST');
  const clearBtn = () => buttonsByText(tree, '清空').find((b) => String(b.props.className || '').includes('danger'));
  assert.ok(clearBtn(), '有清空入口');

  // 点清空：只亮确认条，零 POST
  clearBtn().props.onClick();
  tree = await rerender(rt, render);
  txt = textOf(tree);
  assert.ok(txt.includes('确认清空') && txt.includes('取消'), '内联确认条出现');
  assert.ok(txt.includes('将清空本群'), '确认文案说明清空范围');
  assert.equal(postSup().length, 0, '确认前不得发 POST');

  // 取消：零请求
  buttonsByText(tree, '取消')[0].props.onClick();
  tree = await rerender(rt, render);
  assert.equal(textOf(tree).includes('确认清空'), false, '取消后确认条消失');
  assert.equal(postSup().length, 0, '取消零请求');

  // 再点清空并确认：恰一次 POST，scope group + chatId
  clearBtn().props.onClick();
  tree = await rerender(rt, render);
  await buttonsByText(tree, '确认清空')[0].props.onClick();
  await flush();
  tree = await settle(rt, render);
  assert.equal(postSup().length, 1, '确认后恰一次 POST');
  assert.deepEqual(postSup()[0].body, { id: 'default', scope: 'group', chatId: 'g1', action: 'clear' });
  assert.ok(toasts.some((m) => m.includes('已清空本群的补全')), '成功 toast');

  // 切回当前人格：GET 恢复原参数（不带 chatId）
  buttonsByText(tree, '当前人格')[0].props.onClick();
  await flush();
  tree = await settle(rt, render);
  const lastGet = calls.filter((c) => apiPathOf(c.url) === '/personas/supplement' && c.method === 'GET').at(-1);
  assert.equal(lastGet.url.includes('chatId='), false, '切回 persona 恢复原参数');
  assert.ok(textOf(tree).includes('已教规则（补全）'));

  // 替换：先确认零请求，取消零请求，确认恰一次且 scope persona 不带 chatId
  const ta = nodesOf(tree, (n) => n.type === 'textarea'
    && String(n.props?.placeholder || '').includes('整份替换内容'))[0];
  assert.ok(ta, '有整份替换输入框');
  ta.props.onChange({ target: { value: '新规则A' } });
  tree = await rerender(rt, render);
  const replaceBtn = buttonsByText(tree, '替换')[0];
  assert.ok(replaceBtn, '有替换入口');
  replaceBtn.props.onClick();
  tree = await rerender(rt, render);
  assert.ok(textOf(tree).includes('确认替换'), '替换也要二次确认');
  assert.equal(postSup().length, 1, '替换确认前不发 POST');
  buttonsByText(tree, '取消')[0].props.onClick();
  tree = await rerender(rt, render);
  assert.equal(postSup().length, 1, '替换取消零请求');

  buttonsByText(tree, '替换')[0].props.onClick();
  tree = await rerender(rt, render);
  await buttonsByText(tree, '确认替换')[0].props.onClick();
  await flush();
  tree = await settle(rt, render);
  assert.equal(postSup().length, 2, '替换确认后恰一次 POST');
  assert.deepEqual(postSup()[1].body, {
    id: 'default', scope: 'persona', action: 'replace', content: '新规则A',
  });
  assert.equal('chatId' in postSup()[1].body, false, 'persona 替换不误伤本群');
});

test('B3 host 路由：POST /personas/supplement 的 replace/clear 复用 store.apply，只动所选 scope、审计不含正文、非 owner 403', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-b16-b3-'));
  try {
    mkdirSync(join(dir, 'personas'), { recursive: true });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ persona: { current: 'default' } }), 'utf8');
    const store0 = createPersonaSupplementStore({ dataDir: dir });
    store0.apply({ personaId: 'default', scope: 'persona', action: 'append', content: '全局规则' });
    store0.apply({ personaId: 'default', scope: 'group', chatId: 'g1', action: 'append', content: '本群规则' });
    process.env.DSH_ROOST_DATA = dir;
    // 直接用 bootHost 同型夹具（避免重复 seed 目录）
    const h = await (async () => {
      const routes = new Map();
      const fakeCtx = {
        agents: { get: () => null, create: async () => ({ id: 'a1', ctx: { systemPrompt: { context: noop }, tools: {} } }), list: () => [] },
        sessions: { get: () => null, list: () => [], create: () => ({ id: 's1' }) },
        systemPrompt: { context: () => noop },
        webServer: { register: (r) => { routes.set(r.path, r); return noop; } },
        config: {},
        logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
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
      const call = async (path, { method = 'GET', body = null, peer = { id: 'test-owner', principal: { kind: 'owner' } } } = {}) => {
        const route = routes.get('/roost/api' + path.split('?')[0]);
        if (!route) throw new Error(`路由没注册：${path}`);
        let raw = '';
        let statusCode = 0;
        const res = {
          set statusCode(v) { statusCode = Number(v) || statusCode; },
          get statusCode() { return statusCode; },
          headers: {},
          setHeader() {},
          writeHead(code) { statusCode = Number(code) || statusCode; return res; },
          end(s) { raw = s == null ? '' : String(s); },
        };
        const req = {
          url: path, method,
          headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin' },
          [Symbol.asyncIterator]: async function* () { if (body !== null) yield Buffer.from(JSON.stringify(body)); },
        };
        await Promise.resolve(route.handler(req, res, peer));
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch {}
        return { status: statusCode, json };
      };
      return { call, close: () => { try { off?.(); } catch {} } };
    })();

    const gFile = join(dir, 'personas', '.supplements', 'default', 'groups',
      `${createHash('sha256').update('g1', 'utf8').digest('hex')}.md`);
    const pFile = join(dir, 'personas', '.supplements', 'default.md');

    const badAction = await h.call('/personas/supplement', { method: 'POST', body: { id: 'default', action: 'nope' } });
    assert.equal(badAction.status, 400);
    const emptyReplace = await h.call('/personas/supplement', { method: 'POST', body: { id: 'default', action: 'replace', content: '  ' } });
    assert.equal(emptyReplace.status, 400, '空 replace 拒绝');
    const noChat = await h.call('/personas/supplement', { method: 'POST', body: { id: 'default', action: 'clear', scope: 'group' } });
    assert.equal(noChat.status, 400, '群清空缺 chatId 拒绝');

    const rep = await h.call('/personas/supplement', {
      method: 'POST', body: { id: 'default', scope: 'persona', action: 'replace', content: '新全局A\n新全局B' },
    });
    assert.equal(rep.status, 200);
    assert.equal(rep.json.ok, true);
    assert.equal(rep.json.changed, true);
    assert.equal(readFileSync(pFile, 'utf8'), '新全局A\n新全局B\n', 'persona replace 写盘');
    assert.equal(readFileSync(gFile, 'utf8'), '本群规则\n', 'persona replace 不误伤群补全');

    const clr = await h.call('/personas/supplement', {
      method: 'POST', body: { id: 'default', scope: 'group', chatId: 'g1', action: 'clear' },
    });
    assert.equal(clr.status, 200);
    assert.equal(clr.json.ok, true);
    assert.equal(existsSync(gFile), false, 'group clear 删掉该群文件');
    assert.equal(readFileSync(pFile, 'utf8'), '新全局A\n新全局B\n', 'group clear 不误伤全局补全');

    const got = await h.call('/personas/supplement?id=default');
    assert.equal(got.status, 200);
    assert.equal(got.json.supplement, '新全局A\n新全局B', 'GET 契约不变');

    const denied = await h.call('/personas/supplement', {
      method: 'POST', body: { id: 'default', scope: 'persona', action: 'clear' },
      peer: { id: 'p-member', principal: { kind: 'member' } },
    });
    assert.equal(denied.status, 403, '非 owner 必须被拒');
    assert.equal(readFileSync(pFile, 'utf8'), '新全局A\n新全局B\n', '被拒请求不改文件');

    const auditRaw = readFileSync(join(dir, 'audit.log'), 'utf8');
    assert.ok(auditRaw.includes('persona.supplement.replace') && auditRaw.includes('persona.supplement.clear'), '审计记录动作');
    assert.equal(auditRaw.includes('新全局A'), false, '审计不含规则正文');
    h.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

/* ================================================================== *
 * C · U47 B3 梗库面板只读「试查」
 * ================================================================== */

const MEMES_SEED = {
  version: 1,
  entries: [
    { title: '破防', aliases: ['破防了'], summary: '被戳到痛处或情绪被击穿' },
    { title: '破防了', aliases: [], summary: '真的破防了' },
    { title: '真的破防了', aliases: [], summary: '程度更深' },
    { title: '超级破防', aliases: [], summary: '非常破防' },
    { title: '破防现场', aliases: [], summary: '现场破防' },
    { title: '破防啊', aliases: [], summary: '感叹破防' },
    { title: '笑死我了', aliases: ['xswl'], summary: '很好笑' },
  ],
};

test('C1 POST /memes/lookup：正常命中/拼音/limit 默认与上限/非法 400/无副作用/不占模型配额/响应白名单', async () => {
  const h = await bootHost((dir) => {
    writeFileSync(join(dir, 'memes.json'), JSON.stringify(MEMES_SEED), 'utf8');
  });
  try {
    const before = readFileSync(join(h.dir, 'memes.json'), 'utf8');
    const auditBefore = existsSync(join(h.dir, 'audit.log')) ? readFileSync(join(h.dir, 'audit.log'), 'utf8') : null;

    const exact = await h.call('/memes/lookup', { method: 'POST', body: { query: '破防' } });
    assert.equal(exact.status, 200);
    assert.equal(exact.json.ok, true);
    assert.ok(exact.json.rows.length >= 1 && exact.json.rows.length <= 3, '默认 limit 3');
    assert.equal(exact.json.rows[0].key, '破防');
    assert.equal(exact.json.rows[0].text, '被戳到痛处或情绪被击穿');
    assert.equal(exact.json.rows[0].via, 'exact');
    assert.equal(exact.json.rows[0].score, 102);
    assert.deepEqual(Object.keys(exact.json).sort(), ['ok', 'rows'], '顶层只回白名单');
    for (const row of exact.json.rows) {
      assert.ok(Object.keys(row).every((k) => ['key', 'text', 'score', 'via'].includes(k)), '行字段只回白名单');
      assert.equal(typeof row.key, 'string');
      assert.equal(typeof row.score, 'number');
      assert.equal(typeof row.via, 'string');
    }
    assert.equal(JSON.stringify(exact.json).includes('aliases'), false, '不泄露别名/内部对象');
    assert.equal(JSON.stringify(exact.json).includes('summary'), false, '不暴露内部字段名');
    assert.equal('mode' in exact.json, false, '不暴露 mode');

    const py = await h.call('/memes/lookup', { method: 'POST', body: { query: 'pf' } });
    assert.equal(py.status, 200);
    assert.equal(py.json.rows[0].key, '破防');
    assert.equal(py.json.rows[0].via, 'initials', '拼音首字母口径与 lookup_meme 一致');

    const lim1 = await h.call('/memes/lookup', { method: 'POST', body: { query: '破防', limit: 1 } });
    assert.equal(lim1.json.rows.length, 1, 'limit=1');
    const limBig = await h.call('/memes/lookup', { method: 'POST', body: { query: '破防', limit: 99 } });
    assert.ok(limBig.json.rows.length <= 5, 'limit 上限 5');
    assert.equal(limBig.json.rows.length, 5, 'limit 超过 5 夹到 5');

    const miss = await h.call('/memes/lookup', { method: 'POST', body: { query: '完全不存在zzz' } });
    assert.equal(miss.status, 200);
    assert.deepEqual(miss.json.rows, [], '零命中返回空数组');

    const get405 = await h.call('/memes/lookup');
    assert.equal(get405.status, 405);
    const noQuery = await h.call('/memes/lookup', { method: 'POST', body: {} });
    assert.equal(noQuery.status, 400);
    const blank = await h.call('/memes/lookup', { method: 'POST', body: { query: '   ' } });
    assert.equal(blank.status, 400);
    const nonStr = await h.call('/memes/lookup', { method: 'POST', body: { query: 123 } });
    assert.equal(nonStr.status, 400);
    const tooLong = await h.call('/memes/lookup', { method: 'POST', body: { query: '破'.repeat(121) } });
    assert.equal(tooLong.status, 400);
    const badLimit = await h.call('/memes/lookup', { method: 'POST', body: { query: '破防', limit: 'abc' } });
    assert.equal(badLimit.status, 400);

    const denied = await h.call('/memes/lookup', {
      method: 'POST', body: { query: '破防' }, peer: { id: 'p-member', principal: { kind: 'member' } },
    });
    assert.equal(denied.status, 403, 'owner-only');

    // 连续多次查询不触发模型每轮 3 次配额
    for (let i = 0; i < 6; i += 1) {
      const r = await h.call('/memes/lookup', { method: 'POST', body: { query: '破防' } });
      assert.equal(r.status, 200, `第 ${i + 1} 次仍可查（不占模型配额）`);
    }

    assert.equal(readFileSync(join(h.dir, 'memes.json'), 'utf8'), before, '只读：不改 memes.json');
    const auditAfter = existsSync(join(h.dir, 'audit.log')) ? readFileSync(join(h.dir, 'audit.log'), 'utf8') : null;
    assert.equal(auditAfter, auditBefore, '只读：不写审计/状态');

    const tools = src('ts-src/tools.ts');
    assert.equal(tools.includes('/memes/lookup'), false, '不把任何东西加进模型工具清单');
  } finally { h.close(); }
});

test('C2 MemesTab 只读试查区：输入框/按钮/结果区；空输入不发请求；不调写接口；源码无新增模型工具', async () => {
  const clientSrc = readClientSource('client-src/client.ts');
  const memesTab = sliceClientFn(clientSrc, 'MemesTab');
  assert.ok(memesTab.includes("post('/memes/lookup'"), '试查调用只读路由');
  assert.ok(memesTab.includes('试查（只读）'), '有试查区');
  assert.ok(memesTab.includes('输入一句话或拼音首字母'), '有输入框');
  assert.ok(memesTab.includes('命中方式') || memesTab.includes('LOOKUP_VIA'), '展示命中方式');
  assert.ok(memesTab.includes('分'), '展示分数');
  const runSrc = memesTab.slice(memesTab.indexOf('const runLookup'), memesTab.indexOf('const load ='));
  assert.ok(runSrc.length > 0, '找到 runLookup');
  assert.equal(runSrc.includes("post('/memes'"), false, '试查不调写接口');
  assert.equal(runSrc.includes('act('), false, '试查不调写动作');
  assert.match(runSrc, /if \(!query\) \{ setLookupRows\(null\); return \}/, '空输入不发请求并清空结果');

  const rt = makeReact();
  const mod = loadClient(rt.React);
  const calls = installFetch(async (rec) => {
    const path = apiPathOf(rec.url);
    if (path === '/memes' && rec.method === 'GET') {
      return { ok: true, entries: MEMES_SEED.entries, limits: { maxEntries: 2000, title: 48, summary: 400 } };
    }
    if (path === '/memes/lookup' && rec.method === 'POST') {
      return { ok: true, rows: [{ key: '破防', text: '被戳到痛处或情绪被击穿', score: 102, via: 'exact' }] };
    }
    return { ok: true };
  });
  const toasts = [];
  const render = () => mod.MemesTab({ toast: (m) => toasts.push(String(m)) });
  let tree = await settle(rt, render);
  let txt = textOf(tree);
  assert.ok(hasTextOrTitle(tree, '试查（只读）'), '试查区已渲染');
  assert.ok(txt.includes('破防'), '词条列表照常渲染');

  const input = nodesOf(tree, (n) => n.type === 'input'
    && String(n.props?.placeholder || '').includes('输入一句话或拼音首字母'))[0];
  assert.ok(input, '试查输入框');
  input.props.onChange({ target: { value: '破防' } });
  tree = await rerender(rt, render);
  const btn = buttonsByText(tree, '试查')[0];
  assert.ok(btn, '试查按钮');
  await btn.props.onClick();
  await flush();
  tree = await settle(rt, render);
  txt = textOf(tree);
  const lookups = calls.filter((c) => apiPathOf(c.url) === '/memes/lookup');
  assert.equal(lookups.length, 1, '一次试查发一次请求');
  assert.deepEqual(lookups[0].body, { query: '破防', limit: 3 });
  assert.ok(txt.includes('字面（完全）'), '展示命中方式');
  assert.ok(txt.includes('102 分'), '展示分数');
  assert.ok(txt.includes('被戳到痛处或情绪被击穿'), '展示词条文本');
  assert.ok(txt.includes('命中 1 条'), '展示命中数量');
  const writes = calls.filter((c) => apiPathOf(c.url) === '/memes' && c.method !== 'GET');
  assert.equal(writes.length, 0, '试查全程不调写接口');

  // 空输入：不发请求并清空结果
  nodesOf(tree, (n) => n.type === 'input'
    && String(n.props?.placeholder || '').includes('输入一句话或拼音首字母'))[0]
    .props.onChange({ target: { value: '   ' } });
  tree = await rerender(rt, render);
  const btn2 = buttonsByText(tree, '试查')[0];
  await btn2.props.onClick();
  await flush();
  tree = await rerender(rt, render);
  assert.equal(calls.filter((c) => apiPathOf(c.url) === '/memes/lookup').length, 1, '空输入不发请求');
  assert.equal(textOf(tree).includes('命中 1 条'), false, '空输入清空结果');
  assert.equal(textOf(tree).includes('102 分'), false, '结果区已清空');
});
