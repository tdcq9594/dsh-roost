/**
 * U50 批 2（面板 UI）：扩展市场 / 已装扩展「选择版本」弹窗 VersionModal。
 *
 *   node --test test/ext-version-ui.test.js
 *
 * 源码级契约断言：入口按钮、旧数据隐藏、version 透传（含敏感 scope 二次确认
 * 保留 version）、降级二次确认与文案、当前版本重装 force、不兼容/已撤回禁用。
 */

import { readClientSource } from './client-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const CLIENT = readClientSource('client-src/client.ts');
const BUILT = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');

const MARKET_START = CLIENT.indexOf('marketShown.map((x)');
const INSTALLED_START = CLIENT.indexOf('data.rows.map((x) => h(\'div\', { key: x.id, className: \'ext-row\' }', MARKET_START);
const MODAL_ANCHOR = CLIENT.indexOf('`选择版本 · ${versionFor.name}`');
const MODAL_START = MODAL_ANCHOR >= 0 ? CLIENT.lastIndexOf('versionFor\n          ? h(', MODAL_ANCHOR) : -1;
const MODAL = MODAL_START >= 0 ? CLIENT.slice(MODAL_START, CLIENT.indexOf('\n      )\n    }', MODAL_ANCHOR)) : '';
const DO_INSTALL_START = CLIENT.indexOf('const doVersionInstall');
const DO_INSTALL = DO_INSTALL_START >= 0
  ? CLIENT.slice(DO_INSTALL_START, CLIENT.indexOf('const versionEntryForInstalled', DO_INSTALL_START))
  : '';
const INSTALLED_ENTRY_START = CLIENT.indexOf('const versionEntryForInstalled');
const INSTALLED_ENTRY = INSTALLED_ENTRY_START >= 0
  ? CLIENT.slice(INSTALLED_ENTRY_START, CLIENT.indexOf('const confirmScopeAct', INSTALLED_ENTRY_START))
  : '';
const MARKET_ROW = MARKET_START >= 0 ? CLIENT.slice(MARKET_START, CLIENT.indexOf('/** 脚本段', MARKET_START)) : '';
const INSTALLED_ROW = INSTALLED_START >= 0
  ? CLIENT.slice(INSTALLED_START, CLIENT.indexOf("cfgFor === x.id && cfgData", INSTALLED_START))
  : '';

test('U1 入口：市场行与已装行都有「选择版本」按钮，打开同一 versionFor 弹窗', () => {
  assert.match(CLIENT, /const \[versionFor, setVersionFor\] = useState\(null\)/, '缺少 versionFor 状态');
  assert.ok((CLIENT.match(/'选择版本'/g) || []).length >= 2, '「选择版本」入口应同时出现在市场行与已装行');
  assert.ok(MARKET_ROW.includes('setVersionFor({'), '市场行按钮要 setVersionFor');
  assert.ok(MARKET_ROW.includes("'选择版本'"), '市场行缺「选择版本」按钮');
  assert.ok(INSTALLED_ROW.includes("'选择版本'"), '已装行缺「选择版本」按钮');
  assert.ok(INSTALLED_ROW.includes('setVersionFor(vf)'), '已装行按钮要 setVersionFor');
  assert.match(CLIENT, /VersionModal/, '弹窗应以 VersionModal 标识');
});

test('U2 市场行旧数据兼容：versions 缺失/空 或 installedVersion 缺失时不显示按钮', () => {
  const idx = MARKET_ROW.indexOf("'选择版本'");
  assert.ok(idx > 0, '找不到市场行「选择版本」按钮');
  const around = MARKET_ROW.slice(Math.max(0, idx - 1200), idx);
  assert.match(around, /!x\.revoked && Array\.isArray\(x\.versions\) && x\.versions\.length > 0/,
    '市场行按钮必须判断 !revoked 且 versions 非空');
  assert.match(around, /x\.versions\.length > 1 \|\| \(x\.installed && !!x\.installedVersion\)/,
    '单版本未装 / installedVersion 缺失时应隐藏按钮');
  assert.match(MARKET_ROW.slice(idx, idx + 500), /: null/,
    '按钮条件不满足时应渲染 null（静默退化）');
});

test('U3 已装行旧数据兼容：需找到 market 行、versions>1、非 foreign 且有 installedVersion', () => {
  assert.ok(INSTALLED_ENTRY, '缺少 versionEntryForInstalled');
  assert.match(INSTALLED_ENTRY, /if \(x\.foreign\) return null/, '手写扩展不显示选择版本');
  assert.match(INSTALLED_ENTRY, /market\.rows\.find\(\(r\) => r && r\.id === x\.id\)/,
    '已装行按 id 在 market.rows 里找对应行（不新增请求）');
  assert.match(INSTALLED_ENTRY, /if \(!mrow \|\| !Array\.isArray\(mrow\.versions\)\) return null/,
    '找不到 market 行或旧后端无 versions 时静默隐藏');
  assert.match(INSTALLED_ENTRY, /mrow\.installedVersion \|\| x\.version/,
    'installedVersion 取 market 行，缺失回退 x.version');
  assert.match(INSTALLED_ENTRY, /mrow\.versions\.length <= 1 \|\| !installedVersion\) return null/,
    '单版本或 installedVersion 缺失时隐藏');
});

test('U4 version 透传：市场安装动作带 version，且敏感 scope 确认后仍保留 version', () => {
  assert.match(DO_INSTALL, /marketAct\('extensions\.market\.install', versionFor\.id, \{ version, \.\.\.extra \}\)/,
    'doVersionInstall 必须把 version 放进 marketAct 的 extra');
  /** marketAct 把 extra 原样存入 scopeAsk，confirmScopeAct 再展开 ask.extra 重发 */
  assert.match(CLIENT, /setScopeAsk\(\{\n\s*op, id,[\s\S]{0,400}?\bextra,/, 'scopeAsk 必须保留 extra');
  assert.match(CLIENT, /EXT_POST\(ask\.op, \{\n\s*id: ask\.id, confirmScopes: true,\n\s*\.\.\.\(ask\.extra \|\| \{\}\),/,
    '确认权限后重发必须展开 ask.extra（含 version）');
});

test('U5 弹窗列表标记：最新 / 已装 / 已撤回 / 不兼容原因 / releasedAt', () => {
  assert.ok(MODAL, '找不到 VersionModal 正文');
  assert.match(MODAL, /vlist\[0\]\?\.version === v\.version/, '最新判定按 versions[0]');
  assert.match(MODAL, /'最新'/, '缺「最新」标记');
  assert.match(MODAL, /'已装'/, '缺「已装」标记');
  assert.match(MODAL, /'已撤回'/, '缺「已撤回」标记');
  assert.match(MODAL, /不兼容：需宿主 ≥ \$\{v\.minHost\}/, '不兼容原因要显示 minHost 门槛');
  assert.match(MODAL, /v\.releasedAt/, 'releasedAt 有值要展示');
  assert.match(MODAL, /v\.compatible === false/, '兼容判定读 compatible === false');
  assert.match(MODAL, /v\.revoked === true/, '撤回判定读 revoked === true');
});

test('U6 不兼容 / 已撤回项禁用并写明原因', () => {
  assert.ok(MODAL, '找不到 VersionModal 正文');
  assert.match(MODAL, /revoked \|\| incompatible\s*\n\s*\? h\('button', \{\s*\n\s*type: 'button', className: 'roost-btn', disabled: true,\s*\n\s*title: reason \|\| '不可安装',/,
    '不兼容 / 已撤回项按钮必须 disabled 并带原因 title');
});

test('U7 当前已装版本项：「重装」+ 强制重装二次确认 + force:true', () => {
  assert.ok(MODAL, '找不到 VersionModal 正文');
  assert.match(MODAL, /const isCurrent = !!installedVer && v\.version === installedVer/, '当前版本判定按 installedVersion');
  assert.match(MODAL, /label: '重装',\s*\n\s*confirmLabel: '确认强制重装（覆盖当前版本）'/,
    '当前版本必须重装并二次确认（文案含强制重装）');
  assert.match(MODAL, /doVersionInstall\(v\.version, \{ force: true \}\)/, '重装动作带 force:true');
});

test('U8 降级项：按 installedVersion 下标判断降级，二次确认且含降级风险文案', () => {
  assert.ok(MODAL, '找不到 VersionModal 正文');
  assert.match(MODAL, /const downgrade = !!installedVer && instIdx >= 0 && i > instIdx/,
    '降级用 versions 顺序与 installedVersion 下标判断');
  assert.match(MODAL, /const instIdx = vlist\.findIndex\(\(v\) => v\.version === installedVer\)/,
    'installedVersion 下标在版本表里定位');
  assert.ok(MODAL.includes('降级：将替换当前目录、保留 config.json，可能缺新功能'),
    '必须包含固定降级警示文案');
  assert.match(MODAL, /: downgrade\s*\n\s*\? h\(ConfirmLink, \{\s*\n\s*label: '切换到此版本',\s*\n\s*confirmLabel: '降级：将替换当前目录、保留 config\.json，可能缺新功能'/,
    '降级项必须走二次确认且确认文案含「降级」与风险提示');
  assert.match(MODAL, /onConfirm: \(\) => doVersionInstall\(v\.version\)/, '降级确认后按所选 version 安装');
});

test('U9 普通旧版本/其他版本：安装此版本 / 切换到此版本 直接带 version 安装', () => {
  assert.ok(MODAL, '找不到 VersionModal 正文');
  assert.match(MODAL, /installedVer \? '切换到此版本' : '安装此版本'/, '未装/已装按钮文案区分');
  assert.match(MODAL, /onClick: \(\) => doVersionInstall\(v\.version\),/, '非降级项点击直接带 version 安装');
});

test('U10 关闭与结果处理：遮罩/底部关闭，成功才关闭弹窗，失败保留弹窗', () => {
  assert.ok(MODAL, '找不到 VersionModal 正文');
  assert.match(MODAL, /onClick: \(\) => \{ if \(marketBusy !== versionFor\.id\) setVersionFor\(null\) \}/,
    '遮罩点击关闭（忙时不可关）');
  assert.ok((MODAL.match(/setVersionFor\(null\)/g) || []).length >= 3, '遮罩 / 头部 / 底部至少三处关闭');
  assert.match(MODAL, /'关闭'/, '底部需有「关闭」按钮');
  assert.ok(DO_INSTALL, '缺少 doVersionInstall');
  assert.match(DO_INSTALL, /if \(r\?\.ok === true[\s\S]{0,200}?setVersionFor\(null\)/,
    '仅在成功后关闭弹窗');
  assert.match(DO_INSTALL, /needs_scope_confirm/, '转权限确认弹窗时关闭版本弹窗');
});

test('U11 不新增请求/API：弹窗只复用 marketAct，不直接 fetch/EXT_POST/post/get', () => {
  assert.ok(MODAL, '找不到 VersionModal 正文');
  assert.doesNotMatch(MODAL, /\bfetch\s*\(/, 'VersionModal 不得新增 fetch');
  assert.doesNotMatch(MODAL, /\bEXT_POST\s*\(/, 'VersionModal 不得直接调 EXT_POST');
  assert.doesNotMatch(MODAL, /\b(?:get|post)\s*\(/, 'VersionModal 不得新增 get/post 请求');
  assert.doesNotMatch(DO_INSTALL, /\b(?:fetch|EXT_POST|post|get)\s*\(/, 'doVersionInstall 只走 marketAct');
  assert.match(DO_INSTALL, /marketAct\(/, 'doVersionInstall 复用 marketAct');
});

test('U12 build 产物同步：client/client.js 也含选择版本入口 / 降级文案 / version 透传', () => {
  assert.ok(BUILT.includes('选择版本'), 'client.js 缺「选择版本」');
  assert.ok(BUILT.includes('降级：将替换当前目录、保留 config.json，可能缺新功能'), 'client.js 缺降级文案');
  assert.ok(BUILT.includes('确认强制重装'), 'client.js 缺强制重装确认');
  assert.match(BUILT, /\{ version, \.\.\.extra \}|version: version/, 'client.js 缺 version 透传');
});
