/**
 * U55 批 3：面板「插件过滤」页签（源码切片 + 产物同步 + 渲染冒烟）
 *
 * 跑法：node --test test/plugin-filter-page-ui.test.js
 */

import { readClientSource } from './client-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readClientSource('client-src/client.ts');
const BUILT = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');

function sliceBetween(src, from, to) {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点：${from}`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `找不到终点：${to}`);
  return src.slice(a, b);
}

function componentBlock(src) {
  return sliceBetween(src, 'function PluginFiltersTab(', 'function MemesTab(');
}

test('页签与导航：plugin-filters「插件过滤」进 TABS / NAV_GROUPS.mods / 渲染分支（源码 + 产物）', () => {
  for (const [label, src] of [['client.ts', SRC], ['client.js', BUILT]]) {
    assert.ok(src.includes("['plugin-filters', '插件过滤']"), `${label} TABS 缺 plugin-filters`);
    assert.ok(src.includes("tabs: ['ext', 'ext-market', 'ext-api', 'commands', 'plugin-filters']"), `${label} NAV_GROUPS 扩展组缺 plugin-filters`);
    assert.ok(src.includes("tab === 'plugin-filters' ? h(PluginFiltersTab, { toast }) : null"), `${label} 渲染分支缺 PluginFiltersTab`);
  }
});

test('PluginFiltersTab：读插件列表、生成/校验/保存/清空路径齐全，请求走 req/get/post（不裸 fetch）', () => {
  const block = componentBlock(SRC);
  assert.ok(block.includes("get('/panel/plugin-filters/plugins')"), '刷新要读插件列表接口');
  assert.ok(block.includes("'/panel/plugin-filters/generate'"), '生成要打 /panel/plugin-filters/generate');
  assert.ok(block.includes("post('/panel/plugin-filters/check'"), 'dry-run 要打 POST /panel/plugin-filters/check');
  assert.ok(block.includes("'/panel/plugin-filters/save'"), '确认启用要打 /panel/plugin-filters/save');
  assert.ok(block.includes("'/panel/plugin-filters'"), '清空要打 DELETE /panel/plugin-filters');
  assert.equal(/\bfetch\s*\(/.test(block), false, '组件不得走裸 fetch（要走带 API 前缀的 req/get/post）');
  assert.equal(block.includes('body.actor'), false, '前端不得依赖 body.actor');
});

test('确认前不保存：PUT / save 只出现在 confirmSave 一处，生成/校验流程不含保存请求', () => {
  const block = componentBlock(SRC);
  assert.equal((block.match(/\/panel\/plugin-filters\/save/g) || []).length, 1, 'save 路径只应出现一次');
  assert.equal((block.match(/'PUT'/g) || []).length, 1, 'PUT 只应出现一次（确认启用）');
  const between = sliceBetween(block, 'const runGenerate = async', 'const confirmSave = async');
  assert.equal(between.includes('plugin-filters/save'), false, '生成/校验/样例阶段不得发保存请求');
  assert.equal(between.includes("'PUT'"), false, '生成/校验/样例阶段不得发 PUT');
  const confirm = sliceBetween(block, 'const confirmSave = async', 'const clearFilter = async');
  assert.ok(confirm.includes("'/panel/plugin-filters/save'") && confirm.includes("'PUT'"), '确认启用才发 PUT save');
});

test('候选展示 / 默认 3 条样例 / 重新生成 / 确认启用 / 清空 / dry-run 文案齐全', () => {
  const block = componentBlock(SRC);
  for (const word of [
    '插件过滤', '无', '已启用', '无效', '自然语言描述', '生成', '取消', '重新生成',
    '候选展示', '模型原始输出', '归一化表达式', '中文解释', '确认启用', '清空',
    'dry-run 样例表', '添加样例', '删除', '试跑样例（dry-run）', '默认 3 条',
    '总预算约 30 秒', '超时', '不会保存',
  ]) {
    assert.ok(block.includes(word), `页面缺文案/控件「${word}」`);
  }
  for (const sampleName of ['群聊普通成员', '私聊主人', '群命令']) {
    assert.ok(block.includes(sampleName), `默认样例缺「${sampleName}」`);
  }
  assert.ok(block.includes('samples.map((s, idx)'), 'dry-run 样例表要按样例数组渲染');
  assert.ok(block.includes('addSample') && block.includes('removeSample'), '样例要可增删');
});

test('426 升级提示：识别 framework_too_old / httpStatus 426 并禁用操作；文案无密钥', () => {
  const block = componentBlock(SRC);
  assert.ok(block.includes('framework_too_old'), '要识别 framework_too_old');
  assert.ok(block.includes('httpStatus === 426'), '要识别 HTTP 426');
  assert.ok(block.includes('框架版本过低（需 ≥ 1.2.6-beta.2）'), '要展示升级提示文案');
  assert.ok(block.includes('升级提示'), '升级提示区要可见');
  assert.ok(block.includes('AbortController') && block.includes('取消'), '生成等待态要可取消');
  assert.equal(/accessKey|apiKey|secret/i.test(block), false, '页面组件不得引用密钥字段');
});

test('渲染冒烟：plugin-filters 页签空数据不炸，导航与页面骨架可见', () => {
  const store = {};
  globalThis.localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
  };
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
        useRef: (v) => { const k = i++; if (!(k in hooks)) hooks[k] = { current: v }; return hooks[k]; },
        Fragment: 'fragment',
      },
    };
  }
  function loadClient(react) {
    let mod = null;
    const win = { __ModuleLoader__: { load: (cfg) => { mod = cfg.factory((name) => (name === 'react' ? react : {})); } } };
    // eslint-disable-next-line no-new-func
    new Function('window', BUILT)(win);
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
  const rt = makeReact();
  const mod = loadClient(rt.React);
  assert.equal(typeof mod.RoostPage, 'function');
  store['roost.tab'] = 'plugin-filters';
  rt.reset();
  const tree = expand(mod.RoostPage(), rt);
  const txt = textOf(tree);
  assert.ok(txt.includes('插件过滤'), '导航里要有「插件过滤」');
  assert.ok(txt.includes('自然语言描述'), '页面缺自然语言输入');
  assert.ok(txt.includes('dry-run 样例表'), '页面缺 dry-run 样例表');
  assert.ok(txt.includes('添加样例'), '页面缺添加样例按钮');
  assert.ok(txt.includes('读取中…'), '初始加载态要可见');
  assert.ok(txt.includes('清空'), '页面缺清空按钮');
});
