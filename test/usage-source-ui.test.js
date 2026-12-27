/**
 * 096 · 批4 · U54 批 1c（088-2b）：面板「按来源（近 7 天）」用量表（ContextTab 用量节）。
 *
 * 覆盖：
 *   T1. ContextTab 读取 `usageInfo.bySource`，用 `billedOf` 计算并降序排序；
 *   T2. 8 个来源中文标签在顶层 USAGE_SOURCE_LABELS 固定映射齐全（含 unknown → 未分来源（旧数据）），
 *       ContextTab 引用同一常量（193 提升为单一顶层常量）；
 *   T3. 无 bySource / 空表有兜底文案，且对非对象/数组/空对象有守卫不抛；
 *   T4. 金额列仅在 `cost.priced === true` 时显示（含 `toFixed(2)`）；
 *   T5. 未新增 fetch/get('/usage 调用（基线 2 处：概览 /usage?days=90 + loadCtx 一处 /usage?days=7）；
 *   T6. 产物 client/client.js 已重新生成并含 bySource / 标签 / 兜底；
 *   T7. 反向对照：删掉片段中的 bySource 后同一判据必须判 false。
 *
 * 源码切片前先经 TypeScript `transpileModule` 去注释，防止注释文字造成假阳性。
 * 跑法：node --test test/usage-source-ui.test.js
 */
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import ts from 'typescript';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

/** 去注释（TS 编译器负责：字符串 / 模板 / 正则里的 `//` 不会被误当注释） */
function codeOf(rel) {
  return ts.transpileModule(rel === 'client-src/client.ts' ? readClientSource(rel) : readFileSync(join(ROOT, rel), 'utf8'), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      removeComments: true,
    },
  }).outputText;
}

const SRC = codeOf('client-src/client.ts');
const OUT = codeOf('client/client.js');

/** ContextTab 函数体：从函数定义到下一个顶层常量 `CAP_BUCKETS` */
function contextTabOf(src) {
  const start = src.indexOf('function ContextTab(');
  assert.ok(start >= 0, '找不到 function ContextTab');
  const end = src.indexOf('const CAP_BUCKETS', start);
  assert.ok(end > start, '找不到 ContextTab 的结束锚点 const CAP_BUCKETS');
  return src.slice(start, end);
}

/** 顶层来源标签常量：从 `const USAGE_SOURCE_LABELS` 到 `const USAGE_RANGES`（193 提升后的新锚点） */
function labelsBlockOf(src) {
  const start = src.indexOf('const USAGE_SOURCE_LABELS');
  assert.ok(start >= 0, '找不到顶层 const USAGE_SOURCE_LABELS');
  const end = src.indexOf('const USAGE_RANGES', start);
  assert.ok(end > start, '找不到 USAGE_SOURCE_LABELS 的结束锚点 const USAGE_RANGES');
  return src.slice(start, end);
}

const CT = contextTabOf(SRC);
/** 用量节：从 `title: '用量'` 到 ContextTab 末尾 */
const USAGE = CT.slice(CT.indexOf("title: '用量'"));

const LABELS = [
  ['chat', '主对话'],
  ['review', '发送前审核'],
  ['system', '系统'],
  ['proactive', '主动'],
  ['background', '后台整理'],
  ['ext-llm', '扩展直调'],
  ['other', '其它'],
  ['unknown', '未分来源（旧数据）'],
];

/** 面板契约判据（T1–T4 的核心；T7 用同一判据对删字段片段做反向对照） */
function panelContract(src) {
  const hasBySource = /usageInfo\?\.bySource/.test(src)
    && /typeof usageInfo\.bySource === 'object'/.test(src)
    && /!Array\.isArray\(usageInfo\.bySource\)/.test(src);
  const usesBilled = /billedOf\(v\)/.test(src) && /\.sort\(/.test(src);
  const hasLabels = /USAGE_SOURCE_LABELS\[key\]\s*\|\|\s*key/.test(src);
  const hasFallback = src.includes('暂无按来源明细（旧记录未分来源）')
    && /Object\.keys\(bySrc\)\.length === 0/.test(src);
  const hasPriced = /cost\.priced === true/.test(src) && /toFixed\(2\)/.test(src);
  return hasBySource && usesBilled && hasLabels && hasFallback && hasPriced;
}

test('T1 ContextTab 用量节读 usageInfo.bySource，并用 billedOf 降序排序', () => {
  assert.match(CT, /usageInfo\?\.bySource/, 'ContextTab 没有读取 usageInfo.bySource');
  assert.match(CT, /typeof usageInfo\.bySource === 'object'/, '缺少对象类型守卫');
  assert.match(CT, /!Array\.isArray\(usageInfo\.bySource\)/, '缺少数组排除守卫');
  assert.match(CT, /billed:\s*billedOf\(v\)/, '没有用既有 billedOf 计算每条来源的计费 token');
  assert.match(CT, /\.sort\(\(a,\s*b\)\s*=>\s*\(b\.billed\s*-\s*a\.billed\)\s*\|\|\s*\(a\.i\s*-\s*b\.i\)\)/,
    '没有按 billedOf 降序且同值按原键序稳定排序');
  assert.match(USAGE, /billedOf\(ut\)/, '占比分母应取近 7 天 total 的 billedOf');
});

test('T2 8 个来源中文标签映射齐全且固定（顶层常量 + ContextTab 同源）', () => {
  const block = labelsBlockOf(SRC);
  for (const [key, label] of LABELS) {
    const escKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(block, new RegExp(`['"]?${escKey}['"]?:\\s*'${label.replace(/[()（）]/g, '\\$&')}'`),
      `顶层 USAGE_SOURCE_LABELS 缺少来源标签映射 ${key} → ${label}`);
  }
  assert.match(CT, /USAGE_SOURCE_LABELS\[key\]\s*\|\|\s*key/, 'ContextTab 必须引用顶层常量且未知来源键原样显示');
  assert.doesNotMatch(CT, /const SRC_LABELS/, 'ContextTab 内不得再保留第二份标签表');
});

test('T3 无 bySource / 空表有兜底文案且不抛', () => {
  assert.match(CT, /!bySrc\s*\|\|\s*Object\.keys\(bySrc\)\.length === 0/, '缺少无/空 bySource 守卫');
  assert.match(USAGE, /暂无按来源明细（旧记录未分来源）/, '缺少兜底文案');
  assert.match(USAGE, /!usageInfo\s*\?[\s\S]*?还没有用量数据/, '既有 !usageInfo 空态分支仍在，不得打崩整节');
});

test('T4 金额仅在 cost.priced === true 时显示（toFixed(2)）', () => {
  assert.match(CT, /v\?\.cost && v\.cost\.priced === true/, '缺少 priced === true 判断');
  assert.match(CT, /srcShowCost\s*=\s*srcEntries\.some\(\(\{ v \}\) => v\?\.cost && v\.cost\.priced === true\)/,
    '金额列存在性应仅由有价来源决定');
  assert.match(CT, /¥\$\{Number\(v\.cost\.yuan \|\| 0\)\.toFixed\(2\)\}/, '金额格式应为 ¥ + toFixed(2)');
  assert.match(CT, /'金额'/, '缺少金额列头');
});

test('T5 未新增 /usage 请求（基线 2 处：概览 days=90 + loadCtx days=7）', () => {
  const getUsage = SRC.match(/get\('\/usage/g) || [];
  assert.equal(getUsage.length, 2, `get('/usage 调用数应为基线 2（概览 days=90 + loadCtx days=7），实际 ${getUsage.length}`);
  assert.equal((SRC.match(/get\('\/usage\?days=90'\)/g) || []).length, 1, '概览必须只保留一处 /usage?days=90（7/30/90 本地切片，切换不重拉）');
  const days7 = SRC.match(/\/usage\?days=7/g) || [];
  assert.equal(days7.length, 1, `/usage?days=7 应只有 loadCtx 一处，实际 ${days7.length}`);
  assert.equal((SRC.match(/get\('\/usage\?days=7'\)/g) || []).length, 1, 'loadCtx 的 /usage?days=7 调用必须保留');
  assert.equal((SRC.match(/\/usage\?days=(?!90'|7')/g) || []).length, 0, '不得新增其它 days 参数的 /usage 请求');
  assert.doesNotMatch(CT, /fetch\(|get\('\/usage/, 'ContextTab 内不得新增 fetch/get 请求');
});

test('T6 产物 client/client.js 已重新生成并含 bySource / 标签 / 兜底', () => {
  assert.match(OUT, /usageInfo\?\.bySource/, '产物缺少 usageInfo.bySource 读取');
  assert.ok(OUT.includes('按来源（近 7 天）'), '产物缺少「按来源（近 7 天）」标题');
  assert.ok(OUT.includes('暂无按来源明细（旧记录未分来源）'), '产物缺少兜底文案');
  for (const [, label] of LABELS) {
    assert.ok(OUT.includes(label), `产物缺少来源标签 ${label}`);
  }
  assert.match(OUT, /cost\.priced === true/, '产物缺少 priced 判据');
  assert.match(OUT, /toFixed\(2\)/, '产物缺少金额格式');
  const outCT = contextTabOf(OUT);
  assert.ok(panelContract(outCT), '产物 ContextTab 未满足面板契约（源码与产物不同步？）');
});

test('T7 反向对照：删去片段中的 bySource 后判据必须为 false', () => {
  assert.equal(panelContract(CT), true, '当前源码 ContextTab 应满足面板契约');
  const withoutBySource = CT.replace(/bySource/g, 'removed');
  assert.equal(panelContract(withoutBySource), false, '删去 bySource 后判据仍为 true（判据无鉴别力）');
});
