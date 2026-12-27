/**
 * U56：面板「指令管理」页签（源码切片 + 渲染冒烟）
 *
 * 跑法：node --test test/commands-page-ui.test.js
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

test('页签与导航：commands「指令管理」进 TABS 与「扩展」组（源码 + 产物）', () => {
  assert.ok(SRC.includes("['commands', '指令管理']"), 'TABS 缺 commands 页签');
  assert.ok(SRC.includes("tabs: ['ext', 'ext-market', 'ext-api', 'commands', 'plugin-filters']"), 'NAV_GROUPS 扩展组缺 commands/plugin-filters');
  assert.ok(SRC.includes("tab === 'commands' ? h(CommandsTab, { toast }) : null"), 'RoostPage 没渲染 CommandsTab');
  assert.ok(BUILT.includes("['commands', '指令管理']"), 'client.js 产物未同步（要跑 build:ts）');
  assert.ok(BUILT.includes("'/commands/save'"), 'client.js 产物缺 /commands/save 调用');
});

test('CommandsTab：读 GET /panel/chat-commands、写 POST /commands/save，列表/徽章/弹窗齐全', () => {
  const block = sliceBetween(SRC, 'function CommandsTab(', 'function ConfigTab(');
  assert.ok(block.includes("get('/panel/chat-commands')"), '刷新要读只读视图接口');
  assert.ok(block.includes("post('/commands/save'"), '保存要打 POST /commands/save');
  assert.ok(block.includes('revision: view?.revision'), '保存要带乐观锁 revision');
  assert.ok(block.includes('key: editing.key') && block.includes('override'), '保存要带 key 与 override');
  for (const word of ['指令清单', '框架插件命令（只读）', '可在此改别名、禁用触发名、冷却与权限覆盖', '权限只能收紧']) {
    assert.ok(block.includes(word), `页面说明缺「${word}」`);
  }
  // 列表行徽章/字段
  for (const field of ['row.declaredAliases', 'row.customAliases', 'row.disabledNames', 'row.cooldownSec', 'row.authorities', 'row.effectiveDisabled', 'row.hidden', 'row.declaredGate']) {
    assert.ok(block.includes(field), `行渲染缺 ${field}`);
  }
  assert.ok(block.includes("row.source === 'host' ? 'DSH 内置'"), '来源徽章');
  assert.ok(block.includes('禁用 ${row.disabledNames'), '禁用名徽章');
  assert.ok(block.includes('冷却 ${row.cooldownSec}s'), '冷却徽章');
  assert.ok(block.includes('权限 ${'), '权限徽章');
  // 编辑器字段与默认/草稿
  for (const label of ['自定义别名', '禁用触发名', '冷却（秒）', '允许的权限档', '有未保存的改动', '还原草稿', '恢复默认（删除覆盖）', '取消', '保存']) {
    assert.ok(block.includes(label), `编辑器缺「${label}」`);
  }
  assert.ok(block.includes('reset: true'), '恢复默认要传 reset:true');
  assert.ok(block.includes("draftErr"), '要有草稿错误提示状态');
});

test('CommandsTab：409/404 分支 toast，renamed/rejected 在保存后提示', () => {
  const block = sliceBetween(SRC, 'function CommandsTab(', 'function ConfigTab(');
  assert.ok(/httpStatus === 409/.test(block), '要单独处理 409 revision 冲突');
  assert.ok(/httpStatus === 404/.test(block), '要单独处理 404 未知命令');
  assert.ok(block.includes('report?.renamed') && block.includes('report?.rejected'), '要展示框架回执 renamed/rejected');
  assert.ok(block.includes('框架改了名：') && block.includes('没装上：'), '提示文案要可读');
  assert.ok(block.includes('await loadView()'), '保存/冲突后重新读视图刷新 revision');
});

test('设置页 CommandCard：改为摘要 + 跳转「指令管理」，不再逐条勾选；ConfigTab 传入 setTab', () => {
  const card = sliceBetween(SRC, 'function CommandCard(', 'function CommandsTab(');
  assert.ok(card.includes("get('/panel/chat-commands')"), '摘要仍从只读接口取数');
  assert.ok(card.includes("setTab && setTab('commands')"), '要能跳到指令管理页');
  assert.ok(card.includes('指令管理') && card.includes('这里只显示摘要'), '卡片文案要说明已迁页');
  assert.ok(card.includes('框架改了名') && card.includes('没装上'), '摘要保留框架回执可见');
  assert.equal(card.includes('saveCfg({ commands:'), false, '逐条勾选与旧 saveCfg 写入迁出设置卡');
  assert.ok(SRC.includes('h(CommandCard, { config, saveCfg, toast, setTab })'), 'ConfigTab 调用要传 setTab');
  assert.ok(BUILT.includes('h(CommandCard, { config, saveCfg, toast, setTab })'), 'client.js 产物要同步');
});

/* ---------------- 渲染冒烟：用极简 React 替身跑 RoostPage ---------------- */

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
  const win = {
    __ModuleLoader__: { load: (cfg) => { mod = cfg.factory((name) => (name === 'react' ? react : {})); } },
  };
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

function findButton(node, label, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const n of node) findButton(n, label, out); return out; }
  if (node.type === 'button' && textOf(node).includes(label)) out.push(node);
  findButton(node.props?.children, label, out);
  return out;
}

test('渲染：commands 页签空数据不炸，展示清单/只读区/保留名；设置卡按钮可跳转', () => {
  const store = {};
  globalThis.localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
  };
  const rt = makeReact();
  const mod = loadClient(rt.React);
  assert.equal(typeof mod.RoostPage, 'function');

  store['roost.tab'] = 'commands';
  rt.reset();
  const tree = expand(mod.RoostPage(), rt);
  const txt = textOf(tree);
  assert.ok(txt.includes('指令管理'), '导航里要有「指令管理」');
  assert.ok(txt.includes('指令清单'), '页面分节缺失');
  assert.ok(txt.includes('框架插件命令（只读）'), '只读说明区缺失');
  assert.ok(txt.includes('保留名'), '未列出框架内核保留名');
  assert.ok(txt.includes('读取中…'), '初始加载态要可见');
  assert.ok(txt.includes('宿主指令已开') || txt.includes('宿主指令关着'), '缺全局开关状态');

  // 设置页摘要卡的跳转按钮会调用 setTab('commands')
  const cfgTree = expand(mod.ConfigTab({
    config: {}, save: () => {}, saveCfg: () => {}, toast: () => {},
    stickers: null, setupSt: null, reload: () => {},
    setTab: (id) => { globalThis.__jump = id; },
  }), rt);
  const btn = findButton(cfgTree, '指令管理')[0];
  assert.ok(btn, '设置卡要有「指令管理」跳转按钮');
  btn.props.onClick();
  assert.equal(globalThis.__jump, 'commands');
});
