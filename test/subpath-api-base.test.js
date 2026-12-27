/**
 * 网关子路径部署：面板 API 基址 + 扩展页垫片前缀兼容
 * =================================================
 *
 * 根因：面板前端把 API 基址写死成根绝对路径 `/roost/api`；DSH 挂在网关子路径
 * （如 `/app/Harness/dsh/`）下时请求会逃出前缀打到网关根（404 HTML）。
 *
 * 两块各自钉行为：
 *   · 前端 `resolveApiBase()` 按 `document.baseURI` 解析（从 client-src/client.ts
 *     源码切片、用 typescript 转译后真执行，不复制实现）；
 *   · 扩展页垫片在带前缀的 pathname 下也认 `/roost/api/quick` 与 `/roost/api/ext-pages`
 *     （用与 ext-quick-guard 相同的沙箱真跑 PAGE_SHIM）。
 */

import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

import { PAGE_SHIM } from '../src/ext-page-shim.js';

const CLIENT_TS = readClientSource('client-src/client.ts');
const CLIENT_JS = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');

/* ---------------- A. 前端 API 基址 ---------------- */

/** 从源码里切出 resolveApiBase 定义（从 `const resolveApiBase` 到 `const API = resolveApiBase()` 之前） */
function extractResolverSource() {
  const start = CLIENT_TS.indexOf('const resolveApiBase');
  assert.ok(start >= 0, 'client-src/client.ts 里要定义 resolveApiBase');
  const end = CLIENT_TS.indexOf('const API = resolveApiBase()', start);
  assert.ok(end > start, 'client-src/client.ts 里 API 要由 resolveApiBase() 赋值');
  return CLIENT_TS.slice(start, end);
}

/** 转译成可执行 JS，返回一个工厂（末尾 `return resolveApiBase`） */
const RESOLVER_JS = ts.transpileModule(
  extractResolverSource() + '\n;return resolveApiBase();',
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

/** 带 document 参数执行（document 可以是 undefined / 假对象） */
function resolveWith(doc) {
  // eslint-disable-next-line no-new-func
  const factory = new Function('document', RESOLVER_JS);
  return factory(doc);
}

/** 完全没有 document 全局（模拟 client-render 的 Node 夹具） */
function resolveWithoutDocument() {
  const has = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const saved = globalThis.document;
  try {
    delete globalThis.document;
    // eslint-disable-next-line no-new-func
    const factory = new Function(RESOLVER_JS);
    return factory();
  } finally {
    if (has) globalThis.document = saved;
  }
}

test('T1 前端基址：根路径部署解析为 /roost/api', () => {
  assert.equal(resolveWith({ baseURI: 'http://127.0.0.1:13080/' }), '/roost/api');
  assert.equal(resolveWith({ baseURI: 'http://127.0.0.1:13080/?token=abc' }), '/roost/api');
});

test('T2 前端基址：网关子路径部署跟随前缀', () => {
  assert.equal(
    resolveWith({ baseURI: 'https://nas.example:5667/app/Harness/dsh/' }),
    '/app/Harness/dsh/roost/api',
  );
});

test('T3 前端基址：about:blank / about:srcdoc 等非 http(s) 回退 /roost/api', () => {
  for (const baseURI of ['about:blank', 'about:srcdoc', 'file:///C:/x/index.html', 'data:text/html,hi']) {
    assert.equal(resolveWith({ baseURI }), '/roost/api', `${baseURI} 应回退`);
  }
});

test('T4 前端基址：无 document / baseURI 缺失或非法不抛错，回退 /roost/api', () => {
  assert.equal(resolveWithoutDocument(), '/roost/api', 'document 不存在时不抛错');
  assert.equal(resolveWith(undefined), '/roost/api', 'document 为 undefined 时不抛错');
  for (const baseURI of [undefined, null, '', 123, {}, true, 'not a url', 'https://[bad']) {
    assert.equal(resolveWith({ baseURI }), '/roost/api', `baseURI=${String(baseURI)} 应回退`);
  }
});

test('T5 前端基址：源码与产物结构（API 由 resolveApiBase() 赋值，无其它硬编码拼接）', () => {
  assert.match(CLIENT_TS, /const API = resolveApiBase\(\)/);
  assert.match(CLIENT_TS, /const resolveApiBase = \(\) => \{/);
  const resolverSrc = extractResolverSource();
  assert.match(resolverSrc, /typeof document !== 'undefined'/, 'resolveApiBase 里要有 document 存在性守卫');
  assert.match(resolverSrc, /document\.baseURI/);

  /** 去掉 resolveApiBase 定义与注释后，源码里不应再有硬编码的 '/roost/api' 字符串 */
  const start = CLIENT_TS.indexOf('const resolveApiBase');
  const end = CLIENT_TS.indexOf('const API = resolveApiBase()', start);
  const withoutResolver = CLIENT_TS.slice(0, start) + CLIENT_TS.slice(end);
  const stripped = withoutResolver
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  assert.equal(/['"`]\/roost\/api/.test(stripped), false, '除回退常量外不许硬编码 /roost/api');

  /** 产物（build:ts 生成）含对应函数与赋值 */
  assert.match(CLIENT_JS, /const resolveApiBase = \(\) => \{/);
  assert.match(CLIENT_JS, /const API = resolveApiBase\(\);/);
});

test('回归守卫：无 document 环境下按 client-render 同款方式加载 client/client.js 不抛错', () => {
  const ReactStub = {
    createElement: () => null,
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
    Fragment: 'fragment',
  };
  const has = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const saved = globalThis.document;
  try {
    delete globalThis.document;
    let loaded = false;
    const win = {
      __ModuleLoader__: {
        load: (cfg) => {
          loaded = true;
          cfg.factory((name) => (name === 'react' ? ReactStub : {}));
        },
      },
    };
    // eslint-disable-next-line no-new-func
    assert.doesNotThrow(() => new Function('window', CLIENT_JS)(win), '无 document 加载产物不能炸');
    assert.equal(loaded, true, '模块加载器要被调用到');
  } finally {
    if (has) globalThis.document = saved;
  }
});

/* ---------------- B. 扩展页垫片 ---------------- */

const SHIM_CODE = PAGE_SHIM.replace(/^<script>/, '').replace(/<\/script>$/, '');

/** 在沙箱里真跑垫片；父窗口回信让 call() 的 Promise 正常收尾（不留 20s 定时器） */
function runShim({ href, search, withXhr = false }) {
  const posted = [];
  const listeners = [];
  const origCalls = [];
  const win = {
    addEventListener: (type, fn) => {
      if (type === 'message') listeners.push(fn);
    },
    fetch: async (u) => {
      origCalls.push(String(u));
      return new Response('{"raw":1}', { status: 200 });
    },
  };
  const fakeParent = {
    postMessage: (m) => {
      posted.push(m);
      setTimeout(() => {
        for (const fn of listeners) {
          fn({ data: { type: 'roost:reply', id: m.id, ok: true, status: 200, body: { ok: true } } });
        }
      }, 0);
    },
  };
  let XHR;
  if (withXhr) {
    XHR = function FakeXHR() { this.opened = null; };
    XHR.prototype.open = function (method, u) { this.opened = [method, u]; };
  }
  const loc = {
    href,
    search: search !== undefined ? search : (href.includes('?') ? '?' + href.split('?')[1] : ''),
  };
  // eslint-disable-next-line no-new-func
  new Function(
    'window', 'parent', 'location', 'Response', 'setTimeout', 'clearTimeout',
    'URL', 'URLSearchParams', 'XMLHttpRequest', 'Promise', SHIM_CODE,
  )(
    win, fakeParent, loc, Response, setTimeout, clearTimeout,
    URL, URLSearchParams, XHR, Promise,
  );
  return { win, posted, origCalls, XHR };
}

const SUB_HREF = 'https://nas/app/Harness/dsh/roost/api/ext-pages?id=bili';

test('T6 垫片：子路径页面下 /app/.../roost/api/quick 仍转 postMessage，不调原 fetch', async () => {
  const s = runShim({ href: SUB_HREF, search: '?id=bili' });
  const r = await s.win.fetch('/app/Harness/dsh/roost/api/quick', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'groups.list', arg: { q: 1 } }),
  });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  assert.equal(s.origCalls.length, 0, 'quick 不应走原 fetch');
  assert.equal(s.posted.length, 1, '应 postMessage 给父窗口');
  assert.equal(s.posted[0].type, 'roost:quick');
  assert.equal(s.posted[0].op, 'groups.list');
  assert.deepEqual(s.posted[0].arg, { q: 1 });
});

test('T7 垫片：子路径页面下 /app/.../roost/api/ext-pages 的 id 仍被 pinSelf', async () => {
  const s = runShim({ href: SUB_HREF, search: '?id=bili' });
  await s.win.fetch('/app/Harness/dsh/roost/api/ext-pages?id=other&file=a.json');
  assert.equal(s.origCalls.length, 1, 'ext-pages 仍走原 fetch');
  assert.equal(s.posted.length, 0, '不该被转成 postMessage');
  const got = s.origCalls[0];
  assert.match(got, /\/app\/Harness\/dsh\/roost\/api\/ext-pages/);
  const u = new URL(got, 'https://nas');
  assert.equal(u.searchParams.get('id'), 'bili', '别人的 id 要被换掉');
  assert.equal(u.searchParams.get('file'), 'a.json');
});

test('T8 垫片：边界保护——/foo/xroost/api/quick 与 /roost/api/quickx 不命中', async () => {
  const s = runShim({ href: SUB_HREF, search: '?id=bili' });
  const init = { method: 'POST', body: JSON.stringify({ op: 'evil', arg: {} }) };
  await s.win.fetch('/foo/xroost/api/quick', init);
  await s.win.fetch('http://x/roost/api/quickx', init);
  assert.equal(s.posted.length, 0, '不命中时不许转 postMessage');
  assert.equal(s.origCalls.length, 2, '应原样走原 fetch');
  assert.equal(s.origCalls[0], '/foo/xroost/api/quick');
  assert.equal(s.origCalls[1], 'http://x/roost/api/quickx');
});

test('T9 垫片：XHR open 在子路径 /app/.../roost/api/ext-pages 下也被 pinSelf', () => {
  const s = runShim({ href: SUB_HREF, search: '?id=bili', withXhr: true });
  const xhr = new s.XHR();
  xhr.open('GET', '/app/Harness/dsh/roost/api/ext-pages?id=other&file=a.json');
  assert.ok(xhr.opened, 'XHR.open 应被调用');
  const got = xhr.opened[1];
  assert.match(got, /\/app\/Harness\/dsh\/roost\/api\/ext-pages/);
  const u = new URL(got, 'https://nas');
  assert.equal(u.searchParams.get('id'), 'bili', 'XHR 也要把 id 钉成自己');
  assert.equal(u.searchParams.get('file'), 'a.json');
});
