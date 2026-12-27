/**
 * 批23 · 238（232 U-02/U-04/U-05/U-06/U-07/U-10/U-15 + 可选 U-09/U-11/U-13/U-14）：
 * 面板 / 接口 / 文档文案一致性收口。
 *
 * 这些点位大多是「文案与控件/实现不一致」——逻辑测试抓不到，这里用源码/文档契约
 * 把正确措辞与关键语义钉住，防止再退回旧说法。
 *
 * 跑法：node --test test/b23-manual-api-polish.test.js
 */

import { readClientSource } from './client-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const CLIENT_TS = readClientSource('client-src/client.ts');
const HOST_TS = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
const FEATURES_TS = readFileSync(new URL('../ts-src/features.ts', import.meta.url), 'utf8');
const EXT_DOCS_TS = readFileSync(new URL('../ts-src/ext-docs.ts', import.meta.url), 'utf8');
const API_MD = readFileSync(new URL('../docs/API.md', import.meta.url), 'utf8');
const MANUAL = readFileSync(new URL('../docs/USER-MANUAL.md', import.meta.url), 'utf8');
const README = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

/** 取出包含 needle 的整行（找不到直接失败，避免切片静默为空） */
function lineOf(text, needle) {
  const i = text.indexOf(needle);
  assert.ok(i >= 0, `找不到包含「${needle}」的行`);
  const start = text.lastIndexOf('\n', i) + 1;
  const end = text.indexOf('\n', i);
  return text.slice(start, end < 0 ? text.length : end);
}

/* ------------------------------------------------------------------ U-02 */

test('U-02 面板旧 zip 警告条使用实际控件名，且按钮名在 BackupTab 源码里存在', () => {
  const line = lineOf(CLIENT_TS, '旧版整包备份（backups/*.zip）');
  assert.match(line, /导入备份（zip）/);
  assert.match(line, /用它恢复/);
  assert.doesNotMatch(line, /导入本地备份/);
  /** 守卫：提示里提到的按钮名必须真是面板上的控件字符串 */
  assert.ok(CLIENT_TS.includes("'导入备份（zip）'"), 'BackupTab 缺「导入备份（zip）」按钮');
  assert.ok(CLIENT_TS.includes("'用它恢复'"), 'BackupTab 缺「用它恢复」按钮');
});

test('U-02 host /backup/rollback 对 zip 名的附言使用实际控件名', () => {
  const line = lineOf(HOST_TS, '旧版整包备份（backups/*.zip）');
  assert.match(line, /导入备份（zip）/);
  assert.match(line, /用它恢复/);
  assert.doesNotMatch(line, /导入本地备份/);
});

test('U-02 手册老 zip 段指向第 01 节「导入备份（zip）」与第 03 节「用它恢复」', () => {
  const line = lineOf(MANUAL, '旧版整包备份（`backups/*.zip`）');
  assert.match(line, /第 01 节/);
  assert.match(line, /导入备份（zip）/);
  assert.match(line, /第 03 节/);
  assert.match(line, /用它恢复/);
  assert.doesNotMatch(line, /导入本地备份/);
});

test('U-02 源码/手册/生成物里不再出现不存在的控件名', () => {
  const stale = '导入本地' + '备份';
  for (const [name, text] of [
    ['client-src/client.ts', CLIENT_TS],
    ['ts-src/host.ts', HOST_TS],
    ['docs/USER-MANUAL.md', MANUAL],
    ['docs/API.md', API_MD],
  ]) {
    assert.equal(text.includes(stale), false, `${name} 仍含不存在的控件名「${stale}」`);
  }
});

/* ------------------------------------------------------------------ U-04 */

/* ------------------------------------------------------------------ U-05 */

test('U-05 /v1/history 文档（源与生成物）补齐 maxLimit / clampedTo / around 语义', () => {
  for (const [name, text] of [['ts-src/ext-docs.ts', EXT_DOCS_TS], ['docs/API.md', API_MD]]) {
    const row = lineOf(text, '只读历史消息（账本原文）');
    assert.match(row, /maxLimit/, `${name} 缺 maxLimit`);
    assert.match(row, /默认 500/, `${name} 缺默认 500`);
    assert.match(row, /1–2000/, `${name} 缺 1–2000`);
    assert.match(row, /clampedTo/, `${name} 缺 clampedTo`);
    assert.match(row, /仅在实际触发上限时/, `${name} 缺 clampedTo 触发条件`);
    assert.match(row, /around/, `${name} 缺 around`);
    assert.match(row, /before/, `${name} 缺 before`);
    assert.match(row, /after/, `${name} 缺 after`);
    assert.match(row, /默认 20/, `${name} 缺默认 20`);
    assert.match(row, /0–200/, `${name} 缺 0–200`);
    assert.match(row, /不带[^。；]*clampedTo/, `${name} 缺「单侧被夹不带 clampedTo」`);
    assert.match(row, /误报/, `${name} 缺 around 不再因无关 limit 误报`);
    assert.match(row, /重分配/, `${name} 缺总窗口按 maxLimit 重分配`);
  }
});

/* ------------------------------------------------------------------ U-06 */

test('U-06 手册严格模式按路径写清闸位置、gate_failed 与 install 注入', () => {
  const i = MANUAL.indexOf('- **严格模式（`extensions.strictRequired`）');
  assert.ok(i >= 0, '找不到严格模式条目');
  const line = MANUAL.slice(i, MANUAL.indexOf('\n', i));
  assert.match(line, /enableGate/);
  assert.match(line, /源码直装/);
  assert.match(line, /下载/);
  assert.match(line, /之后判定/);
  assert.match(line, /gate_failed/);
  assert.match(line, /install\(id, opts\)/);
  assert.match(line, /注入/);
  assert.match(line, /strict_required/);
  assert.match(line, /strict-required/);
  assert.doesNotMatch(line, /闸拒绝时不下载/);
});

/* ------------------------------------------------------------------ U-07 */

test('U-07 手册补授权清理失败的降级路径与手动核对项', () => {
  const i = MANUAL.indexOf('恢复或历史回滚成功后，授权面会被重置');
  assert.ok(i >= 0, '找不到授权重置段');
  const end = MANUAL.indexOf('\n\n', i);
  const para = MANUAL.slice(i, end < 0 ? undefined : end);
  assert.match(para, /授权清理失败/);
  assert.match(para, /回滚后授权清理失败/);
  assert.match(para, /不会出现/);
  assert.match(para, /ownerAliases/);
  assert.match(para, /permissions/);
  assert.match(para, /api-clients/);
  assert.match(para, /persona-ownership/);
});

/* ------------------------------------------------------------------ U-10 */

test('U-10 清数据面板文案覆盖新白名单类别', () => {
  const line = lineOf(CLIENT_TS, '记忆 / 日志 / 图库');
  assert.match(line, /群印象/);
  assert.match(line, /自驱/);
  assert.match(line, /后台任务/);
  assert.match(line, /backups/);
  assert.match(line, /不直接删/);
});

/* ------------------------------------------------------------------ U-15 */

test('U-15 手册不再写「功能开关 11 项」，改为 43 项并说明按页面拆分', () => {
  assert.equal(MANUAL.includes('11 项'), false, '手册仍有「11 项」');
  const l157 = lineOf(MANUAL, '- **功能开关**：');
  assert.match(l157, /43 项/);
  assert.match(l157, /按页面拆分/);
  assert.match(l157, /权限页只做指路/);
  const l365 = lineOf(MANUAL, '| **权限** |');
  assert.match(l365, /43 项/);
  assert.match(l365, /按页面拆分|权限页/);
  const l1408 = lineOf(MANUAL, 'features.js');
  assert.match(l1408, /43 项/);
  assert.match(l1408, /按页面拆分|权限页只做指路/);
});

/* ------------------------------------------------------------ 可选组 */

test('U-09 群印象卡与手册说明混合式整理来源与「开启」不覆盖全局关闭', () => {
  const card = lineOf(CLIENT_TS, '她对每个群的印象');
  assert.match(card, /对话中自动整理开启时/);
  assert.match(card, /全局/);
  const m77 = lineOf(MANUAL, '- **群印象与按群自动整理**');
  assert.match(m77, /全局自动整理/);
  assert.match(m77, /不生成/);
});

test('U-11 源码直装被严格模式拒绝走专用提示并展开设置', () => {
  const i = CLIENT_TS.indexOf('const sourceInstallAct = async');
  assert.ok(i >= 0, '找不到 sourceInstallAct');
  const block = CLIENT_TS.slice(i, i + 2500);
  assert.match(block, /r\?\.reason === 'strict_required'/);
  assert.match(block, /openCfg/);
});

test('U-13 备份页 legacyZips 刷新失败时清空，不保留陈旧提示', () => {
  const i = CLIENT_TS.indexOf('const refreshSnapshots = async');
  assert.ok(i >= 0, '找不到 refreshSnapshots');
  const j = CLIENT_TS.indexOf('return () => { gone = true }', i);
  assert.ok(j > i, '找不到首屏 effect 结束标记');
  const block = CLIENT_TS.slice(i, j);
  const cleared = block.split('setLegacyZips(null)').length - 1;
  assert.ok(cleared >= 2, `refreshSnapshots 与首屏加载的失败路径都要清 legacyZips（实际 ${cleared} 处）`);
});

test('U-14 群印象清空 toast 区分 ok:false', () => {
  const i = CLIENT_TS.indexOf("quick('chatprofile.clear'");
  assert.ok(i >= 0, '找不到 chatprofile.clear 调用');
  const block = CLIENT_TS.slice(i, i + 500);
  assert.match(block, /r\?\.ok === false/);
});

/* ------------------------------------------------------------ README */

test('README 功能表含「轻量代发决断」「按群自动整理」', () => {
  assert.match(README, /\|\s*🧪\s*轻量代发决断/);
  assert.match(README, /\|\s*[^|]*按群自动整理/);
});
