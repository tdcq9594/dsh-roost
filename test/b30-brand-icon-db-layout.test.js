// 任务 266：两处品牌图标换鸟巢 + 「数据库（只读）」页布局与按钮可读性修复。
//
// 不引 jsdom：沿用 nav-tab-rename 的假 React 注入方式加载 client/client.js；
// 纯函数（dbColWidth / dbCellStyle / dbTableMinWidth）直接从模块导出上取。
// 源码切片断言一律先剥注释再匹配真实代码，避免注释里写一句旧字面量就骗过。

import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_JS = readFileSync(path.join(ROOT, 'client/client.js'), 'utf8');
const CLIENT_TS = readClientSource('client-src/client.ts');
const PKG = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

/** 剥掉 /* ... *\/ 块注释与整行 // 注释（不动字符串里的 URL 之类） */
function stripComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');
}
const TS_CODE = stripComments(CLIENT_TS);
const JS_CODE = stripComments(CLIENT_JS);

/** 只取内联 CSS（const CSS = `...`），同样先剥注释 */
function cssOf(src) {
  const start = src.indexOf('const CSS = `');
  assert.ok(start >= 0, '找不到内联 CSS 定义');
  const bodyStart = start + 'const CSS = `'.length;
  const end = src.indexOf('`\n', bodyStart);
  assert.ok(end > bodyStart, '找不到内联 CSS 结尾');
  return stripComments(src.slice(bodyStart, end));
}
const CSS = cssOf(CLIENT_TS);
const CSS_JS = cssOf(CLIENT_JS);

/* ---------------- 加载 client/client.js（假 React + 最小 window） ---------------- */

function loadClient() {
  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
    Fragment: 'fragment',
  };
  let mod = null;
  const win = {
    __ModuleLoader__: { load: (cfg) => { mod = cfg.factory((name) => (name === 'react' ? React : {})); } },
  };
  const store = {};
  globalThis.localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  };
  // eslint-disable-next-line no-new-func
  new Function('window', CLIENT_JS)(win);
  assert.ok(mod, 'client/client.js 未通过 __ModuleLoader__.load 导出模块');
  return mod;
}
const mod = loadClient();

/* ---------------- 测试夹具：官方鸟巢资源 ---------------- */

const MONO_PATHS = [
  'M92 153C170 94 331 86 412 146Q415 166 411 184C344 132 183 130 99 183Q93 170 92 153Z',
  'M20 139C8 127 24 108 37 119L56 137L69 116C78 101 99 114 89 130C48 195 113 232 303 233C246 247 190 260 144 274C81 263 30 238 30 205C30 189 39 176 47 169Q47 163 20 139Z',
  'M429 136C424 119 448 114 453 131L458 152L476 139C491 128 506 151 491 161L468 177Q496 205 463 234C411 283 187 308 112 371Q87 357 70 330C149 266 407 239 432 187Q436 174 429 136Z',
  'M37 253Q56 271 111 286Q79 299 60 314Q44 293 37 253ZM471 254C460 288 443 312 416 333Q353 328 295 308C363 292 440 277 471 254Z',
  'M131 382Q173 356 250 336C287 346 351 361 396 363C328 430 213 441 131 382Z',
];
/** D:/WorkBuddy/Roost-Nest/roost.svg 的 SHA256：icon.svg 必须逐字节同源，防手改画错 */
const ROOST_SVG_SHA256 = '52030506304ae927e78eeec2fe77e139b11cebbba404cebb2a962ab10aad331a';

/* ================================================================ */
/* A2：package.json 与 icon.svg                                       */
/* ================================================================ */

test('A2-1 package.json：顶层 icon / exports["./icon"] / files 含 icon.svg，发版后版本为 1.5.0', () => {
  assert.equal(PKG.icon, './icon.svg');
  assert.equal(PKG.exports['./icon'], './icon.svg');
  assert.ok(Array.isArray(PKG.files) && PKG.files.includes('icon.svg'), 'files 白名单必须含 icon.svg');
  assert.equal(PKG.version, '1.5.0', '合入 1.5.0 发版后版本应为 1.5.0');
});

test('A2-2 package.json：原有 exports 四个键一个不少，files 仍不含 sandbox-dsh 脚本', () => {
  assert.equal(PKG.exports['.'], './src/host.js');
  assert.equal(PKG.exports['./client'], './client/client.js');
  assert.equal(PKG.exports['./cordis.patch.yml'], './cordis.patch.yml');
  assert.equal(PKG.exports['./package.json'], './package.json');
  assert.equal(PKG.files.some((f) => String(f).includes('sandbox-dsh')), false);
});

test('A2-3 icon.svg：存在、<256KiB、自包含无脚本，viewBox 与品牌源文件一致', () => {
  const file = path.join(ROOT, 'icon.svg');
  assert.equal(existsSync(file), true, 'icon.svg 必须存在');
  const size = statSync(file).size;
  assert.ok(size > 500 && size < 256 * 1024, `icon.svg 大小应在 (500, 256KiB)，实际 ${size}`);
  const svg = readFileSync(file, 'utf8');
  assert.ok(svg.includes('<svg'), '必须是 SVG');
  assert.ok(svg.includes('viewBox="0 0 512 512"'), 'viewBox 必须保持 0 0 512 512');
  for (const bad of ['<script', 'foreignObject', '<image', '<style', 'onload=', 'onerror=', 'onclick=', 'javascript:']) {
    assert.equal(svg.toLowerCase().includes(bad.toLowerCase()), false, `icon.svg 不得含 ${bad}`);
  }
});

test('A2-4 icon.svg：与 D:/WorkBuddy/Roost-Nest/roost.svg 逐字节一致（SHA256），彩色渐变 id 齐全', () => {
  const buf = readFileSync(path.join(ROOT, 'icon.svg'));
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  assert.equal(sha, ROOST_SVG_SHA256, 'icon.svg 必须是品牌源 roost.svg 的逐字节拷贝');
  const svg = buf.toString('utf8');
  for (const id of ['roost-bowl', 'roost-rim', 'roost-weave']) {
    assert.ok(svg.includes(`id="${id}"`), `缺少品牌渐变 id ${id}`);
  }
});

/* ================================================================ */
/* A1：侧栏 RoostIcon 单色鸟巢                                        */
/* ================================================================ */

test('A1-1 RoostIcon：根节点 svg 属性 16×16 / viewBox 512 / currentColor', () => {
  const tree = mod.RoostIcon();
  assert.equal(tree.type, 'svg');
  const p = tree.props;
  assert.equal(p.width, 16);
  assert.equal(p.height, 16);
  assert.equal(p.viewBox, '0 0 512 512');
  assert.equal(p.fill, 'currentColor');
  assert.equal(p['aria-hidden'], 'true');
  assert.equal(p.stroke, 'none');
});

test('A1-2 RoostIcon：5 条 path 与 brand/roost-mono.svg 的 d 逐条一致，不各自设 fill', () => {
  const tree = mod.RoostIcon();
  const paths = (tree.props.children || []).filter((c) => c && c.type === 'path');
  assert.equal(paths.length, 5, '鸟巢单色图标应为 5 条 path');
  assert.deepEqual(paths.map((c) => c.props.d), MONO_PATHS);
  for (const c of paths) {
    assert.equal(c.props.fill, undefined, 'path 不单独设 fill，继承 svg 的 currentColor');
    assert.equal(c.props.stroke, undefined, 'path 不单独设 stroke');
  }
});

test('A1-3 RoostIcon：变量名、导出与侧栏 slot 注册保持不变', () => {
  assert.equal(typeof mod.RoostIcon, 'function');
  assert.ok(JS_CODE.includes('exports.RoostIcon = RoostIcon'), '必须保留 exports.RoostIcon = RoostIcon');
  assert.ok(JS_CODE.includes("slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: () => 'Roost' }, RoostIcon)"),
    '侧栏 slot 仍注册 RoostIcon');
  const iconIdx = JS_CODE.indexOf('const RoostIcon =');
  assert.ok(iconIdx >= 0, '找不到 RoostIcon 定义');
  const iconSlice = JS_CODE.slice(iconIdx, JS_CODE.indexOf('/* ---------------- 挂载', iconIdx));
  assert.equal(iconSlice.includes("'0 0 16 16'"), false, 'RoostIcon 旧的 16×16 弧线图标定义应已替换');
  assert.equal(iconSlice.includes("h('circle'"), false, 'RoostIcon 旧圆点节点应已移除');
});

/* ================================================================ */
/* B1：roost-btn + roost-primary 组合规则                             */
/* ================================================================ */

test('B1-1 CSS：.roost-btn.roost-primary 位于 .roost-btn:not(:disabled) 之后，声明前景色与主色底', () => {
  const notDisabled = CSS.indexOf('.roost-btn:not(:disabled){color:var(--dsw-alias-label-primary,inherit)}');
  const combo = CSS.indexOf('.roost-btn.roost-primary{');
  assert.ok(notDisabled >= 0, '原 .roost-btn:not(:disabled) 主文字色规则应保留');
  assert.ok(combo > notDisabled, '.roost-btn.roost-primary 必须排在 .roost-btn:not(:disabled) 之后');
  const block = CSS.slice(combo, CSS.indexOf('}', combo));
  assert.ok(block.includes('background:var(--dsw-alias-button-primary-fill, var(--accent))'), '组合规则要声明 primary 底色');
  assert.ok(block.includes('color:var(--dsw-alias-label-primary-foreground, #fff)'), '组合规则要声明 primary 前景字色');
});

test('B1-2 CSS：组合按钮 hover 保持主色底（不刷成 --hover），仅 brightness 提亮', () => {
  const hoverStart = CSS.indexOf('.roost-btn.roost-primary:hover:not(:disabled){');
  assert.ok(hoverStart >= 0, '缺少 .roost-btn.roost-primary:hover:not(:disabled) 规则');
  const block = CSS.slice(hoverStart, CSS.indexOf('}', hoverStart));
  assert.ok(block.includes('background:var(--dsw-alias-button-primary-fill, var(--accent))'), 'hover 仍是主色底');
  assert.ok(block.includes('filter:brightness(1.08)'), 'hover 用 brightness 提亮');
  assert.equal(block.includes('var(--hover)'), false, 'hover 不得被刷成 --hover 浅灰');
  assert.ok(CSS.includes('.roost-btn:hover:not(:disabled){background:var(--hover)}'), '普通 .roost-btn 的 hover 规则保留');
});

test('B1-3 CSS：组合按钮 disabled 统一透明度并保留前景色；单独 .roost-primary 规则仍在', () => {
  const disStart = CSS.indexOf('.roost-btn.roost-primary:disabled{');
  assert.ok(disStart >= 0, '缺少 .roost-btn.roost-primary:disabled');
  const dis = CSS.slice(disStart, CSS.indexOf('}', disStart));
  assert.ok(dis.includes('color:var(--dsw-alias-label-primary-foreground, #fff)'));
  assert.ok(dis.includes('background:var(--dsw-alias-button-primary-fill, var(--accent))'));
  assert.match(dis, /opacity:\.5[5-9]|opacity:\.6/, 'disabled 透明度应统一在 0.5–0.6');
  const solo = CSS.indexOf('.roost-primary{');
  assert.ok(solo >= 0, '必须保留单独的 .roost-primary 规则（供 className === roost-primary 的按钮）');
  const soloBlock = CSS.slice(solo, CSS.indexOf('}', solo));
  assert.ok(soloBlock.includes('color:var(--dsw-alias-label-primary-foreground, #fff)'));
  assert.ok(CSS.includes('.roost-primary:hover:not(:disabled){filter:brightness(1.08);transform:translateY(-1px)}'),
    '单独 .roost-primary 的 hover 行为保持不变');
});

/* ================================================================ */
/* B2 / B4：表下拉与筛选栏                                            */
/* ================================================================ */

test('B2-1 表下拉：wrapperStyle 定宽 220 且内层按钮 width:100%，外层/内层同宽', () => {
  const i = TS_CODE.indexOf('h(Dropdown, {');
  assert.ok(i >= 0, 'DbTab 中应保留 h(Dropdown, ...)');
  const slice = TS_CODE.slice(i, TS_CODE.indexOf('inDb.map', i));
  assert.ok(slice.includes("wrapperStyle: { width: 220, maxWidth: '100%', flex: '0 1 220' }"),
    '表下拉应传 wrapperStyle 220 宽 / 可收缩');
  assert.ok(CSS.includes('.ov-filter.db-lib-bar .roost-dropdown-btn{width:100%;box-sizing:border-box}'),
    '库切换行的下拉按钮必须 width:100% 与外层同宽');
  assert.ok(CSS.includes('.ov-filter .roost-input{width:auto}'), '全局 .ov-filter .roost-input 规则保留');
});

test('B4-1 筛选栏：专用 db-filter-bar 类与各控件宽度规则齐全，不改全局 .ov-filter', () => {
  assert.ok(TS_CODE.includes("className: 'ov-filter db-filter-bar'"), '第二行筛选栏要带 db-filter-bar');
  assert.ok(TS_CODE.includes("className: 'roost-input db-date'"), '日期框带 db-date');
  assert.ok(TS_CODE.includes("className: 'roost-input db-chat-id'"), 'chat_id 框带 db-chat-id');
  assert.ok(TS_CODE.includes("className: 'roost-input db-kind'"), 'kind 框带 db-kind');
  assert.ok(CSS.includes('.db-filter-bar .roost-input.ov-search{flex:1 1 160px;min-width:120px}'));
  assert.ok(CSS.includes('.db-filter-bar .db-date{flex:none;width:142px}'));
  assert.ok(CSS.includes('.db-filter-bar .db-chat-id{flex:1 1 180px;min-width:140px}'));
  assert.ok(CSS.includes('.db-filter-bar .db-kind{flex:0 1 110px;min-width:90px}'));
  assert.ok(CSS.includes('.db-filter-bar .roost-btn{flex:none}'));
});

/* ================================================================ */
/* B3：表格 fixed 布局纯函数与源码                                    */
/* ================================================================ */

test('B3-1 dbColWidth：短列按约定宽度，长文本列返回 null（不设 col 宽）', () => {
  assert.equal(mod.dbColWidth('id'), 128);
  assert.equal(mod.dbColWidth('chat_id'), 120);
  for (const k of ['at', 'first_seen', 'last_seen', 'last_hit', 'valid_from', 'valid_to', 'keep_until', 'last_access', 'invalid_at']) {
    assert.equal(mod.dbColWidth(k), 104, `${k} 应 104`);
  }
  assert.equal(mod.dbColWidth('day'), 94);
  assert.equal(mod.dbColWidth('role'), 60);
  for (const k of ['kind', 'level', 'status']) assert.equal(mod.dbColWidth(k), 76, `${k} 应 76`);
  for (const k of ['sender', 'name', 'key']) assert.equal(mod.dbColWidth(k), 100, `${k} 应 100`);
  assert.equal(mod.dbColWidth('mystery_col'), 110, '未知短列默认 110');
  for (const k of ['text', 'digest', 'evidence', 'why', 'aliases_json']) {
    assert.equal(mod.dbColWidth(k), null, `长文本列 ${k} 不设 col 宽`);
  }
});

test('B3-2 dbCellStyle：非长列 nowrap + ellipsis，长列 3 行 line-clamp 且不是 nowrap', () => {
  const short = mod.dbCellStyle('id');
  assert.equal(short.whiteSpace, 'nowrap');
  assert.equal(short.overflow, 'hidden');
  assert.equal(short.textOverflow, 'ellipsis');
  assert.equal(short.WebkitLineClamp, undefined);
  const long = mod.dbCellStyle('text');
  assert.notEqual(long.whiteSpace, 'nowrap');
  assert.equal(long.whiteSpace, 'normal');
  assert.equal(long.overflowWrap, 'anywhere');
  assert.equal(long.wordBreak, 'break-word');
  assert.equal(long.lineHeight, 1.5);
  assert.equal(long.display, '-webkit-box');
  assert.equal(long.WebkitLineClamp, 3);
  assert.equal(long.WebkitBoxOrient, 'vertical');
  assert.equal(long.overflow, 'hidden');
  assert.equal(long.textOverflow, undefined);
});

test('B3-3 dbTableMinWidth：长文本列按 260 保底，纯短列为列宽之和', () => {
  const journal = ['id', 'at', 'day', 'chat_id', 'sender', 'role', 'kind', 'text'];
  assert.equal(mod.dbTableMinWidth(journal), 128 + 104 + 94 + 120 + 100 + 60 + 76 + 260);
  assert.equal(mod.dbTableMinWidth(['id', 'role']), 128 + 60);
  assert.equal(mod.dbTableMinWidth(['id', 'digest', 'evidence']), 128 + 260 + 260);
  assert.equal(mod.dbTableMinWidth([]), 0);
});

test('B3-4 源码：table 使用 tableLayout fixed + minWidth + colgroup，th 背景不用硬编码 #fff', () => {
  const tableIdx = TS_CODE.indexOf("h('table', {", TS_CODE.indexOf('const detailView ='));
  assert.ok(tableIdx >= 0, '找不到 DbTab 内的 table 渲染');
  const tableSlice = TS_CODE.slice(tableIdx, TS_CODE.indexOf("h('thead'", tableIdx));
  assert.ok(tableSlice.includes("tableLayout: 'fixed'"), 'table 必须 tableLayout: fixed');
  assert.ok(tableSlice.includes("width: '100%'"), 'table width 100%');
  assert.ok(tableSlice.includes('minWidth: tableMinWidth'), 'table minWidth 由列宽累加得出');
  assert.ok(tableSlice.includes("borderCollapse: 'collapse'"), 'borderCollapse 保留');
  assert.ok(tableSlice.includes("fontSize: 12"), 'fontSize 保留');
  assert.ok(tableSlice.includes("h('colgroup'"), '必须有 colgroup');
  assert.ok(tableSlice.includes("h('col', { key: c.key, style: w ? { width: w } : undefined })"), 'col 按 dbColWidth 设宽，长列为 undefined');

  const headIdx = TS_CODE.indexOf('const head = {');
  const headSlice = TS_CODE.slice(headIdx, TS_CODE.indexOf('const cellOf', headIdx));
  assert.ok(headSlice.includes("background: 'var(--dsw-alias-bg-l1, var(--surface))'"), '表头背景不写死 #fff');
  assert.equal(headSlice.includes('#fff'), false, '表头样式不得含硬编码 #fff');
  assert.ok(headSlice.includes("position: 'sticky'") && headSlice.includes('top: 0') && headSlice.includes('zIndex: 1'));
  assert.ok(headSlice.includes("textOverflow: 'ellipsis'") && headSlice.includes("whiteSpace: 'nowrap'"));
});

test('B3-5 源码：td 带 title 悬停全文；详情行 colSpan 全文用 cell 不被 clamp 污染', () => {
  const tdIdx = TS_CODE.indexOf('return h(\'td\', {', TS_CODE.indexOf("h('tbody'"));
  assert.ok(tdIdx >= 0, '找不到 tbody 内的 td 渲染');
  const tdSlice = TS_CODE.slice(tdIdx, TS_CODE.indexOf('})),', tdIdx));
  assert.ok(tdSlice.includes('style: long ? { ...cell, overflow: \'hidden\' } : cellOf(c.key)'), '非长列仍用 cellOf，长列 td 用基础 cell');
  assert.ok(tdSlice.includes('title: text ? text : undefined'), '非空才设 title，悬停看完整内容');
  assert.ok(TS_CODE.includes('const text = textOfCell(r, c.key)'));

  const detailIdx = TS_CODE.indexOf("h('tr', { key: r.id + ':detail' }");
  assert.ok(detailIdx >= 0, '缺少详情展开行');
  const detailSlice = TS_CODE.slice(detailIdx, detailIdx + 420);
  assert.ok(detailSlice.includes('colSpan: COLS.length'), '详情行 colSpan 应为 COLS.length');
  assert.ok(detailSlice.includes('style: { ...cell, background:'), '详情行用基础 cell（非 cellOf）');
  assert.equal(detailSlice.includes('cellOf('), false, '详情行不得套 cellOf 的 ellipsis/clamp');
  const detailView = TS_CODE.slice(TS_CODE.indexOf('const detailView ='), detailIdx);
  assert.ok(detailView.includes("whiteSpace: 'pre-wrap'"), '详情全文保持 pre-wrap');
});

test('B3-6 文案：顶部说明改为真实口径「最多显示 3 行」，表头标签仍保留前 200 字', () => {
  assert.ok(TS_CODE.includes('列表里正文最多显示 3 行，点开一行看全文。'), '顶部说明要同步为 3 行口径');
  assert.equal(TS_CODE.includes('列表里正文只显示前 200 字'), false, '旧口径文案应已替换');
  assert.ok(TS_CODE.includes("text: '正文（前 200 字）'"), '表头列名保持原样');
});

test('B3-7 编译产物 client/client.js 与源码同步：新 CSS 规则与 512 视图图标都在产物里', () => {
  assert.ok(CSS_JS.includes('.roost-btn.roost-primary{'), '产物缺 .roost-btn.roost-primary 规则');
  assert.ok(CSS_JS.includes('.db-filter-bar .db-date{flex:none;width:142px}'), '产物缺筛选栏 CSS');
  assert.ok(JS_CODE.includes("tableLayout: 'fixed'"), '产物缺 tableLayout fixed');
  assert.ok(JS_CODE.includes("viewBox: '0 0 512 512'"), '产物缺 512 视图 RoostIcon');
  assert.ok(JS_CODE.includes('exports.dbColWidth = dbColWidth'), '产物缺纯函数导出');
});

test('B3-8 长文本 clamp 挂内层 div：td 保持 table-cell（不套 cellOf），内层 div 用 dbCellStyle', () => {
  assert.ok(TS_CODE.includes('const long = dbIsLongCol(c.key)'), '单元格渲染应先判 dbIsLongCol');
  assert.ok(TS_CODE.includes('style: long ? { ...cell, overflow: \'hidden\' } : cellOf(c.key)'),
    '长列 td 用基础 cell + overflow:hidden，不套带 -webkit-box 的 cellOf');
  assert.ok(TS_CODE.includes("long && text ? h('div', { style: dbLongTextStyle() }, text) : text"),
    '长列非空文本应渲染内层 div 承载 clamp');
  assert.equal(mod.dbLongTextStyle().padding, undefined, '内层 div 的 clamp 样式不得带 padding（否则第 4 行漏进 padding 区）');
});
