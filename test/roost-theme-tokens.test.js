/**
 * 098 · 翻唱扩展对齐（宿主侧）：
 *   D1 `accent='host'` 主题色解析 + 回退；
 *   D2 `--dsw-alias-*` 令牌快照 + 垫片前缀放行（值校验不变）；
 *   D3 已挂载期间主题快照变化重发；
 *   D4 `/v1/state` 脱敏 `targets`（不泄漏 openid / QQ 号）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { PAGE_SHIM } from '../src/ext-page-shim.js';
import { createExtApiHooks } from '../src/ext-api-hooks.js';

const TOKENS = [
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-label-tertiary',
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-l1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-border-secondary',
  '--dsw-alias-state-danger',
  '--dsw-alias-state-success',
  '--dsw-alias-button-primary-fill',
  '--dsw-alias-fill-secondary',
  '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-brand-primary',
  '--dsw-alias-label-primary-foreground',
  '--dsw-alias-markdown-code-block',
];

/** 从 client/client.js 里取模块导出（与 client-render.test.js 同法） */
function loadClient(React) {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  let mod = null;
  const win = {
    __ModuleLoader__: {
      load: (cfg) => {
        mod = cfg.factory((name) => (name === 'react' ? React : {}));
      },
    },
  };
  globalThis.localStorage = globalThis.localStorage || {
    getItem: () => null, setItem: () => {}, removeItem: () => {},
  };
  // eslint-disable-next-line no-new-func
  new Function('window', src)(win);
  return mod;
}

const baseReact = () => ({
  createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
  useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useRef: (v) => ({ current: v }),
  Fragment: 'fragment',
});

const DEFAULT_CARD_FILL = 'color-mix(in srgb,var(--accent) 4%,color-mix(in srgb,var(--dsw-alias-bg-l1, color-mix(in srgb,currentColor 5%,transparent)) 50%,transparent))';

function withDom(map, fn) {
  const savedDoc = globalThis.document;
  const savedGcs = globalThis.getComputedStyle;
  globalThis.document = { documentElement: {} };
  globalThis.getComputedStyle = () => ({ getPropertyValue: (name) => (name in map ? map[name] : '') });
  try { return fn(); }
  finally {
    globalThis.document = savedDoc;
    if (savedGcs === undefined) delete globalThis.getComputedStyle;
    else globalThis.getComputedStyle = savedGcs;
  }
}

test('D1 host：accent=host 解析宿主 --dsw-alias-brand-primary，card-fill 合法且非空', () => {
  const mod = loadClient(baseReact());
  const host = mod.ACCENT_PRESETS.find((a) => a.id === 'host');
  assert.equal(host.dark, '', 'host 预设本身是空串（修复前发过去空值）');

  const vars = withDom({ '--dsw-alias-brand-primary': '  #7c3aed  ' }, () => mod.extThemeVarsOf(host, DEFAULT_CARD_FILL));
  assert.equal(vars['--accent'], '#7c3aed', '要取宿主实际强调色并 trim');
  assert.equal(vars['--accent-light'], vars['--accent'], '无浅色变体 token 时与主色同值');
  assert.ok(vars['--card-fill'] && vars['--card-fill'] !== '', 'card-fill 不能是空串');
  assert.equal(vars['--card-fill'].includes('var(--accent)'), false, 'card-fill 里的 var(--accent) 要换成实际色');
  assert.match(vars['--card-fill'], /color-mix\(in srgb,#7c3aed 4%/, '解析出的实际色要拼进合法 color-mix');
  assert.doesNotMatch(vars['--card-fill'], /color-mix\(in srgb,\s*4%/, '不能出现空 token 的非法 color-mix');
});

test('D1 回退：没有 document / getComputedStyle 或取值抛错时用 #2563eb，不抛异常', () => {
  const mod = loadClient(baseReact());
  const host = mod.ACCENT_PRESETS.find((a) => a.id === 'host');
  const savedDoc = globalThis.document;
  const savedGcs = globalThis.getComputedStyle;
  try {
    delete globalThis.document;
    delete globalThis.getComputedStyle;
    const noDom = mod.extThemeVarsOf(host, DEFAULT_CARD_FILL);
    assert.equal(noDom['--accent'], '#2563eb', '无 DOM 夹具回退宿主 CSS 兜底同源色');
    assert.equal(noDom['--accent-light'], '#2563eb');
    assert.match(noDom['--card-fill'], /color-mix\(in srgb,#2563eb 4%/);

    globalThis.document = { documentElement: {} };
    globalThis.getComputedStyle = () => { throw new Error('boom'); };
    const threw = mod.extThemeVarsOf(host, DEFAULT_CARD_FILL);
    assert.equal(threw['--accent'], '#2563eb', 'getComputedStyle 抛错也要回退不抛');
  } finally {
    globalThis.document = savedDoc;
    if (savedGcs === undefined) delete globalThis.getComputedStyle;
    else globalThis.getComputedStyle = savedGcs;
  }
});

test('D1 预设：非 host 预设仍用自己的 dark/light，card-fill 用 dark 替换', () => {
  const mod = loadClient(baseReact());
  const blue = mod.ACCENT_PRESETS.find((a) => a.id === 'blue');
  const vars = withDom({ '--dsw-alias-brand-primary': '#000000' }, () => mod.extThemeVarsOf(blue, DEFAULT_CARD_FILL));
  assert.equal(vars['--accent'], '#4c8dff');
  assert.equal(vars['--accent-light'], '#2563eb');
  assert.match(vars['--card-fill'], /color-mix\(in srgb,#4c8dff 4%/);
  assert.equal(vars['--card-fill'].includes('var(--accent)'), false);
});

test('D2 快照：15 个 --dsw-alias-* 令牌非空才发送、值 trim；空 token 不发送', () => {
  const mod = loadClient(baseReact());
  assert.deepEqual([...mod.EXT_THEME_TOKENS], TOKENS, '令牌清单要与任务书 15 个一致');

  const map = { '--dsw-alias-brand-primary': '#123456' };
  TOKENS.forEach((name, i) => {
    if (name !== '--dsw-alias-brand-primary') map[name] = `  token-${i}  `;
  });
  const host = mod.ACCENT_PRESETS.find((a) => a.id === 'host');
  const full = withDom(map, () => mod.extThemeVarsOf(host, DEFAULT_CARD_FILL));
  for (const name of TOKENS) {
    assert.ok(Object.hasOwn(full, name), `缺少令牌 ${name}`);
    assert.ok(String(full[name]).trim().length > 0, `${name} 值不能为空`);
    assert.equal(full[name], full[name].trim(), `${name} 要去掉首尾空白`);
  }
  assert.equal(full['--dsw-alias-brand-primary'], '#123456');
  assert.equal(full['--dsw-alias-label-primary'], 'token-0');

  const partial = withDom({ '--dsw-alias-label-primary': ' #abcdef ', '--dsw-alias-bg-base': '   ' },
    () => mod.extThemeVarsOf(host, DEFAULT_CARD_FILL));
  assert.equal(partial['--dsw-alias-label-primary'], '#abcdef');
  assert.equal(Object.hasOwn(partial, '--dsw-alias-bg-base'), false, '空白值不能发送，防覆盖扩展页兜底');
  assert.equal(Object.hasOwn(partial, '--dsw-alias-label-secondary'), false, '未取到的 token 不发');
});

/** 真跑一遍垫片脚本，返回可触发的 message 监听器 */
function shimHarness() {
  const code = PAGE_SHIM.replace(/^<script>/, '').replace(/<\/script>$/, '');
  const listeners = [];
  const setCalls = [];
  const classes = [];
  const win = {
    addEventListener: (t, fn) => { if (t === 'message') listeners.push(fn); },
    document: {
      documentElement: {
        style: { setProperty: (k, v) => setCalls.push([k, v]) },
        classList: { add: (c) => classes.push(c) },
      },
    },
  };
  const parentWin = { postMessage: () => {} };
  // eslint-disable-next-line no-new-func
  new Function('window', 'parent', 'location', 'Response', 'setTimeout', 'clearTimeout', 'URL', 'URLSearchParams', 'XMLHttpRequest', 'Promise', code)(
    win, parentWin,
    { href: 'http://p/roost/api/ext-pages?id=demo&file=page.html', search: '?id=demo' },
    Response, setTimeout, clearTimeout, URL, URLSearchParams, undefined, Promise,
  );
  return { fire: (data, source = parentWin) => { for (const fn of listeners) fn({ data, source }); }, setCalls, classes };
}

test('D2 垫片：按 --dsw-alias- 前缀放行，保留原 3 键，危险值与未知键仍拒', () => {
  const h = shimHarness();
  h.fire({
    type: 'roost:theme',
    vars: {
      '--accent': '#7c3aed',
      '--accent-light': '#7c3aed',
      '--card-fill': 'color-mix(in srgb,#7c3aed 4%,transparent)',
      '--dsw-alias-label-primary': 'rgb(250, 250, 250)',
      '--dsw-alias-bg-base': 'color-mix(in srgb, #101014 92%, transparent)',
      '--dsw-alias-state-danger': 'red;background:url(http://evil)',
      '--dsw-alias-state-success': 'url(http://evil)',
      '--dsw-alias-label-secondary': '<script>',
      '--dsw-alias-label-tertiary': 'a}b',
      '--dsw-alias-fake': 'red',
      '--evil': '#000',
      '--accent2': '#000',
    },
  });
  const keys = h.setCalls.map(([k]) => k);
  assert.deepEqual(keys, [
    '--accent', '--accent-light', '--card-fill',
    '--dsw-alias-label-primary', '--dsw-alias-bg-base', '--dsw-alias-fake',
  ], '原 3 键 + --dsw-alias- 前缀放行；危险值与非白名单键一个都不写');
  assert.deepEqual(h.setCalls.find(([k]) => k === '--dsw-alias-label-primary'), ['--dsw-alias-label-primary', 'rgb(250, 250, 250)'],
    'rgb(...) 逗号括号要放行');
  assert.match(h.setCalls.find(([k]) => k === '--dsw-alias-bg-base')[1], /^color-mix\(in srgb, #101014 92%, transparent\)$/, 'color-mix(...) 嵌套括号要放行');
  assert.deepEqual(h.classes, ['roost-themed'], 'applied > 0 才加 roost-themed');
});

test('D2 垫片：全部值非法时不加 roost-themed 类', () => {
  const h = shimHarness();
  h.fire({ type: 'roost:theme', vars: { '--accent': 'url(http://evil)', '--dsw-alias-bg-base': 'a;b' } });
  assert.deepEqual(h.setCalls, []);
  assert.deepEqual(h.classes, [], '一个都没写进去就不能打标');
});

test('D4 /v1/state：owner 存在时返回脱敏 targets，不泄漏 openid / QQ 号', async () => {
  const secret = 'OPENID_SECRET_998877';
  const hooks = createExtApiHooks({
    setupOf: () => ({ roostOwner: () => secret, ownersConfigured: true }),
    moodOf: () => ({ valence: 0.2 }),
    moodTextOf: () => '平静',
    lastBucketOf: () => 'owner',
  });
  const r = await hooks.state();
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.targets, [{ label: '主人私聊', target: 'owner' }]);
  assert.equal(r.body.bindings.roostOwner, true, '既有字段保持不变');
  assert.equal(typeof r.body.bindings.ownersConfigured, 'boolean');
  assert.match(r.body.lastBucketNote, /不代表本请求的身份/);
  const json = JSON.stringify(r.body);
  assert.equal(json.includes(secret), false, '响应里绝不能出现 openid');
  assert.equal(json.includes('uin'), false, '也不能出现 uin');
});

test('D4 /v1/state：没配主人 / 取主人抛错时 targets 为 []', async () => {
  const empty = createExtApiHooks({
    setupOf: () => ({ roostOwner: () => '', ownersConfigured: false }),
    moodOf: () => ({}), moodTextOf: () => '', lastBucketOf: () => '',
  });
  const r1 = await empty.state();
  assert.equal(r1.status, 200);
  assert.deepEqual(r1.body.targets, []);
  assert.equal(r1.body.bindings.roostOwner, false);

  const boom = createExtApiHooks({
    setupOf: () => ({ roostOwner: () => { throw new Error('not ready'); }, ownersConfigured: true }),
    moodOf: () => ({}), moodTextOf: () => '', lastBucketOf: () => '',
  });
  const r2 = await boom.state();
  assert.deepEqual(r2.body.targets, [], '未就绪不能抛，给空目标列表');
});

test('D3 ExtUiPage：已挂载期间主题快照变化才重发 roost:theme，首挂载与重复对象不重复发', () => {
  const hooks = [];
  const refs = [];
  let cursor = 0;
  let effects = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    useState: (init) => {
      const k = cursor++;
      if (!(k in hooks)) hooks[k] = typeof init === 'function' ? init() : init;
      return [hooks[k], (v) => { hooks[k] = v; }];
    },
    useEffect: (fn, deps) => { const k = cursor++; effects.push({ k, fn, deps }); },
    useCallback: (fn) => { cursor++; return fn; },
    useRef: (v) => {
      const k = cursor++;
      if (!(k in hooks)) { hooks[k] = { current: v }; refs.push(hooks[k]); }
      return hooks[k];
    },
    Fragment: 'fragment',
  };
  const mod = loadClient(React);
  assert.equal(typeof mod.ExtUiPage, 'function', 'ExtUiPage 要可测');
  const render = (themeVars) => {
    cursor = 0;
    effects = [];
    mod.ExtUiPage({ id: 'demo', toast: () => {}, themeVars });
    return effects.find((e) => Array.isArray(e.deps) && typeof e.deps[0] === 'string' && e.deps[0].startsWith('{'));
  };
  const sent = [];
  refs.length = 0;
  const varsA = { '--accent': '#111111', '--card-fill': 'transparent' };
  let eff = render(varsA);
  assert.ok(eff, '应有以主题快照 key 为依赖的 effect');
  assert.deepEqual(eff.deps, [JSON.stringify(varsA)]);
  /** 首挂载：交给 iframe onLoad，effect 不重发 */
  eff.fn();
  refs[0].current = { contentWindow: { postMessage: (m, target) => sent.push([m, target]) } };
  assert.equal(sent.length, 0, '首挂载不重复发送');

  const varsB = { '--accent': '#222222', '--card-fill': 'transparent' };
  eff = render(varsB);
  eff.fn();
  assert.equal(sent.length, 1, '主题快照变化要重发一次');
  assert.deepEqual(sent[0], [{ type: 'roost:theme', vars: varsB }, '*']);

  /** 父组件重渲染会造新对象，但内容相同：不该重发 */
  eff = render({ '--accent': '#222222', '--card-fill': 'transparent' });
  eff.fn();
  assert.equal(sent.length, 1, '快照内容相同（新对象身份）不重复发');

  eff = render({ '--accent': '#333333', '--card-fill': 'transparent' });
  eff.fn();
  assert.equal(sent.length, 2, '再次变化继续重发');
  assert.equal(sent[1][0].vars['--accent'], '#333333');
});
