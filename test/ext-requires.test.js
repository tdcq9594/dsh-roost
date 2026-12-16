/**
 * 076 · 批4 U52 扩展间依赖声明与校验
 *
 * 纯逻辑 T1–T7（normalizeRequires / satisfiesVersion / checkRequires / uninstallBlockers）
 * + 接线源码切片 T8–T10 + 行为回归 T11–T12。
 *
 * 跑法：node --test test/ext-requires.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  normalizeRequires,
  satisfiesVersion,
  checkRequires,
  uninstallBlockers,
} from '../src/ext-requires.js';
import { validateManifest, EXT_KIND } from '../src/ext-registry.js';

/** 剥掉块注释与行注释（保留换行），跳过字符串与转义——防「写进注释也算」 */
function stripComments(src) {
  let out = '';
  let i = 0;
  let state = 'code';
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; out += '  '; i += 2; continue; }
      if (ch === '/' && next === '*') { state = 'block'; out += '  '; i += 2; continue; }
      if (ch === "'") { state = 'single'; out += ch; i++; continue; }
      if (ch === '"') { state = 'double'; out += ch; i++; continue; }
      if (ch === '`') { state = 'template'; out += ch; i++; continue; }
      out += ch; i++; continue;
    }
    if (state === 'line') {
      out += ch === '\n' ? '\n' : ' ';
      if (ch === '\n') state = 'code';
      i++; continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; out += '  '; i += 2; continue; }
      out += ch === '\n' ? '\n' : ' ';
      i++; continue;
    }
    if (ch === '\\') { out += ch + (next ?? ''); i += 2; continue; }
    if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) state = 'code';
    out += ch; i++;
  }
  return out;
}

/** host.ts 里一个 2 空格缩进的 `function name(` 到下一个顶层 function 之前 */
function sliceHostFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) return '';
  const lineEnd = src.indexOf('\n', start);
  if (lineEnd < 0) return src.slice(start);
  const rest = src.slice(lineEnd + 1);
  const m = /\n  (?:function |\/\*\*)/.exec(rest);
  const end = m ? lineEnd + 1 + m.index : src.length;
  return src.slice(start, end);
}

/** host.ts 里一个 `case 'op':` 到下一个同缩进 case 之前（找不到返回空串） */
function sliceHostCase(src, name) {
  const needle = `case '${name}':`;
  const start = src.indexOf(needle);
  if (start < 0) return '';
  const rest = src.slice(start + 1);
  const m = /\n            case '/.exec(rest);
  const end = m ? start + 1 + m.index : src.length;
  return src.slice(start, end);
}

/** ts-src/ext-registry.ts 里 `export function validateManifest` 段 */
function sliceValidateManifest(src) {
  const start = src.indexOf('export function validateManifest(');
  if (start < 0) return '';
  const rest = src.slice(start + 1);
  const m = /\nexport function /.exec(rest);
  const end = m ? start + 1 + m.index : src.length;
  return src.slice(start, end);
}

const HOST_SRC = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
const REG_SRC = readFileSync(new URL('../ts-src/ext-registry.ts', import.meta.url), 'utf8');
const REQ_SRC = readFileSync(new URL('../ts-src/ext-requires.ts', import.meta.url), 'utf8');

/** T9 的接线判据（剥注释后；抽成函数供反向对照复用） */
function warmCheckOk(hostCode) {
  const sched = sliceHostFn(hostCode, 'scheduleExtWarm');
  if (!sched) return false;
  const checkAt = sched.indexOf('checkRequires(');
  const warmAt = sched.indexOf('warmInProcess(');
  if (checkAt < 0 || warmAt < 0 || checkAt > warmAt) return false;
  if (!sched.includes('extHealth.recordFail(')) return false;
  if (!sched.includes("'requires'")) return false;
  return true;
}

/** T10 的接线判据（剥注释后；抽成函数供反向对照复用） */
function removeGuardOk(hostCode) {
  const c = sliceHostCase(hostCode, 'extensions.market.remove');
  if (!c) return false;
  const guardAt = c.indexOf('uninstallBlockers(');
  const removeAt = c.indexOf('extMarket.remove(');
  if (guardAt < 0 || removeAt < 0 || guardAt > removeAt) return false;
  if (!c.includes('409') || !c.includes('required_by')) return false;
  if (!c.includes('dependents')) return false;
  return true;
}

// ———————————————————— T1 normalizeRequires ————————————————————

test('T1a normalizeRequires：对象形状归一（range 保留、空串 / 星号照收）', () => {
  const r = normalizeRequires({ 'bili-helper': '>=1.0.0', douyin: '', other: '*' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.requires, { 'bili-helper': '>=1.0.0', douyin: '', other: '*' });
  assert.deepEqual(r.errors, []);
  const empty = normalizeRequires({});
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.requires, {});
  assert.deepEqual(empty.errors, []);
});

test('T1b normalizeRequires：数组形状等价于 { id: "*" }，空数组 ok', () => {
  const r = normalizeRequires(['bili-helper', 'douyin']);
  assert.equal(r.ok, true);
  assert.deepEqual(r.requires, { 'bili-helper': '*', douyin: '*' });
  const empty = normalizeRequires([]);
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.requires, {});
  assert.deepEqual(empty.errors, []);
});

test('T1c normalizeRequires：非法形状 / 坏 key / 自身依赖 / 非字符串 range 全拒', () => {
  for (const bad of [null, undefined, 42, 'bili', true]) {
    const r = normalizeRequires(bad);
    assert.equal(r.ok, false, `形状 ${String(bad)} 应拒绝`);
    assert.ok(r.errors.length > 0);
  }
  for (const badKey of ['Bili', 'a', 'bili_helper', 'bili/x', 'bili.x', 'a'.repeat(33), '']) {
    const r = normalizeRequires({ [badKey]: '*' });
    assert.equal(r.ok, false, `坏 key ${badKey} 应拒绝`);
    assert.ok(r.errors.length > 0);
  }
  assert.equal(normalizeRequires(['Bad_Id']).ok, false);
  assert.equal(normalizeRequires([123]).ok, false);
  const self = normalizeRequires({ bili: '*' }, 'bili');
  assert.equal(self.ok, false);
  assert.ok(self.errors.some((e) => e.includes('自身')));
  assert.equal(normalizeRequires(['bili'], 'bili').ok, false);
  for (const badRange of [1, null, true, { gte: '1.0.0' }, ['>=1.0.0']]) {
    const r = normalizeRequires({ douyin: badRange });
    assert.equal(r.ok, false, `非字符串 range ${JSON.stringify(badRange)} 应拒绝`);
    assert.ok(r.errors.length > 0);
  }
  // 语法合法与否由 satisfiesVersion 兜底，normalizeRequires 不拒收自由写法
  assert.equal(normalizeRequires({ douyin: '>= 1.0.0 || 2.x' }).ok, true);
});

// ———————————————————— T2 satisfiesVersion ————————————————————

test('T2a satisfiesVersion：* / 空 / x 任意通过；精确、v 前缀、缺位按 0', () => {
  for (const range of ['', '*', 'x', 'X']) {
    assert.equal(satisfiesVersion('1.2.3', range), true, `range=${range}`);
    assert.equal(satisfiesVersion('0.0.1', range), true, `range=${range}`);
  }
  assert.equal(satisfiesVersion('1.2.3', '1.2.3'), true);
  assert.equal(satisfiesVersion('1.2.3', 'v1.2.3'), true);
  assert.equal(satisfiesVersion('v1.2.3', '1.2.3'), true);
  assert.equal(satisfiesVersion('1.2', '1.2.0'), true, '缺位按 0');
  assert.equal(satisfiesVersion('1.2.3', '1.2.4'), false);
  assert.equal(satisfiesVersion('1.2.3', '=1.2.3'), true);
  assert.equal(satisfiesVersion('1.2.4', '=1.2.3'), false);
});

test('T2b satisfiesVersion：>= <= > < = 与多比较符 AND', () => {
  assert.equal(satisfiesVersion('1.0.0', '>=1.0.0'), true);
  assert.equal(satisfiesVersion('0.9.9', '>=1.0.0'), false);
  assert.equal(satisfiesVersion('2.0.0', '<=2.0.0'), true);
  assert.equal(satisfiesVersion('2.0.1', '<=2.0.0'), false);
  assert.equal(satisfiesVersion('2.0.0', '>2.0.0'), false);
  assert.equal(satisfiesVersion('2.0.1', '>2.0.0'), true);
  assert.equal(satisfiesVersion('1.9.9', '<2.0.0'), true);
  assert.equal(satisfiesVersion('2.0.0', '<2.0.0'), false);
  assert.equal(satisfiesVersion('1.5.0', '>=1.0.0 <2.0.0'), true);
  assert.equal(satisfiesVersion('1.0.0', '>=1.0.0 <2.0.0'), true);
  assert.equal(satisfiesVersion('2.0.0', '>=1.0.0 <2.0.0'), false);
  assert.equal(satisfiesVersion('0.9.9', '>=1.0.0 <2.0.0'), false);
  assert.equal(satisfiesVersion('1.5.0', '>= 1.0.0 < 2.0.0'), true, '运算符与版本间可有空格');
});

test('T2c satisfiesVersion：^ 与 ~ 各档边界', () => {
  // ^1.2.3 → >=1.2.3 <2.0.0
  assert.equal(satisfiesVersion('1.2.3', '^1.2.3'), true);
  assert.equal(satisfiesVersion('1.9.9', '^1.2.3'), true);
  assert.equal(satisfiesVersion('2.0.0', '^1.2.3'), false);
  assert.equal(satisfiesVersion('1.2.2', '^1.2.3'), false);
  // ^0.2.3 → >=0.2.3 <0.3.0（锁次号）
  assert.equal(satisfiesVersion('0.2.3', '^0.2.3'), true);
  assert.equal(satisfiesVersion('0.2.9', '^0.2.3'), true);
  assert.equal(satisfiesVersion('0.3.0', '^0.2.3'), false);
  // ^0.0.3 → >=0.0.3 <0.0.4（锁补丁号）
  assert.equal(satisfiesVersion('0.0.3', '^0.0.3'), true);
  assert.equal(satisfiesVersion('0.0.4', '^0.0.3'), false);
  // ^0.0 → >=0.0.0 <0.1.0；^0 → >=0.0.0 <1.0.0
  assert.equal(satisfiesVersion('0.0.9', '^0.0'), true);
  assert.equal(satisfiesVersion('0.1.0', '^0.0'), false);
  assert.equal(satisfiesVersion('0.9.0', '^0'), true);
  assert.equal(satisfiesVersion('1.0.0', '^0'), false);
  // ~1.2.3 → >=1.2.3 <1.3.0（锁次号、补丁可升）
  assert.equal(satisfiesVersion('1.2.3', '~1.2.3'), true);
  assert.equal(satisfiesVersion('1.2.9', '~1.2.3'), true);
  assert.equal(satisfiesVersion('1.3.0', '~1.2.3'), false);
  assert.equal(satisfiesVersion('1.2.2', '~1.2.3'), false);
  // ~1.2 → >=1.2.0 <1.3.0
  assert.equal(satisfiesVersion('1.2.5', '~1.2'), true);
  assert.equal(satisfiesVersion('1.3.0', '~1.2'), false);
});

test('T2d satisfiesVersion：非法版本 / 乱写 range → false；1.x 与 || 容忍', () => {
  for (const badVer of ['', 'abc', '1.2.3.4', '1..2', '1.2.x', '1.2.3-beta', null, undefined, 123]) {
    assert.equal(satisfiesVersion(badVer, '>=1.0.0'), false, `坏版本 ${String(badVer)}`);
  }
  for (const badRange of ['abc', '>>1.0.0', '>=', '1.2.3.4', '>=1.0.0 <', '~', '^', '>=1.0.0 2.0.0']) {
    assert.equal(satisfiesVersion('1.5.0', badRange), false, `乱写 range=${badRange}`);
  }
  assert.equal(satisfiesVersion('1.5.0', '1.x'), true);
  assert.equal(satisfiesVersion('2.0.0', '1.x'), false);
  assert.equal(satisfiesVersion('1.2.9', '1.2.x'), true);
  assert.equal(satisfiesVersion('1.3.0', '1.2.x'), false);
  assert.equal(satisfiesVersion('0.5.0', '<0.6.0 || >=1.0.0'), true);
  assert.equal(satisfiesVersion('1.5.0', '<0.6.0 || >=1.0.0'), true);
  assert.equal(satisfiesVersion('0.8.0', '<0.6.0 || >=1.0.0'), false);
});

// ———————————————————— T3 / T4 checkRequires ————————————————————

test('T3 checkRequires：无 requires 返回 []；全部满足返回 []；Map 与数组都支持', () => {
  const legacy = { id: 'aa', version: '1.0.0' };
  assert.deepEqual(checkRequires({ id: 'aa', manifest: legacy, installed: [] }), []);
  assert.deepEqual(checkRequires({ id: 'aa', manifest: { id: 'aa', requires: {} }, installed: [] }), []);

  const manifest = { id: 'aa', requires: { bb: '^1.0.0', cc: '*' } };
  const arr = [
    { id: 'aa', version: '2.0.0', enabled: true, requires: manifest.requires },
    { id: 'bb', version: '1.4.0', enabled: true },
    { id: 'cc', version: '0.0.1', enabled: true },
  ];
  assert.deepEqual(checkRequires({ id: 'aa', manifest, installed: arr }), []);
  const map = new Map([
    ['bb', { version: '1.4.0', enabled: true }],
    ['cc', { version: '0.0.1' }],
  ]);
  assert.deepEqual(checkRequires({ id: 'aa', manifest, installed: map }), []);
});

test('T4 checkRequires：missing / disabled / version 三档（含边界）', () => {
  const manifest = { id: 'aa', requires: { bb: '>=1.2.0 <2.0.0' } };
  const missing = checkRequires({ id: 'aa', manifest, installed: [{ id: 'cc', version: '1.0.0' }] });
  assert.equal(missing.length, 1);
  assert.equal(missing[0].kind, 'missing');
  assert.equal(missing[0].id, 'aa');
  assert.match(missing[0].message, /bb/);

  const disabled = checkRequires({
    id: 'aa',
    manifest,
    installed: [{ id: 'bb', version: '1.5.0', enabled: false }],
  });
  assert.equal(disabled.length, 1);
  assert.equal(disabled[0].kind, 'disabled');
  assert.match(disabled[0].message, /禁用/);

  const lowBound = checkRequires({
    id: 'aa',
    manifest,
    installed: [{ id: 'bb', version: '1.2.0', enabled: true }],
  });
  assert.deepEqual(lowBound, []);
  const tooLow = checkRequires({
    id: 'aa',
    manifest,
    installed: [{ id: 'bb', version: '1.1.9', enabled: true }],
  });
  assert.equal(tooLow.length, 1);
  assert.equal(tooLow[0].kind, 'version');
  const tooHigh = checkRequires({
    id: 'aa',
    manifest,
    installed: [{ id: 'bb', version: '2.0.0', enabled: true }],
  });
  assert.equal(tooHigh.length, 1);
  assert.equal(tooHigh[0].kind, 'version');

  // requires 缺省时从 manifest.requires 取，version 缺省从 manifest.version 取
  const viaManifest = checkRequires({
    id: 'aa',
    manifest: { id: 'aa', requires: { bb: '^1.0.0' } },
    installed: [{ id: 'bb', manifest: { id: 'bb', version: '1.0.0' } }],
  });
  assert.deepEqual(viaManifest, []);

  // 多条依赖同时报
  const multi = checkRequires({
    id: 'aa',
    manifest: { id: 'aa', requires: { bb: '^1.0.0', cc: '*', dd: '*' } },
    installed: [
      { id: 'bb', version: '1.0.0', enabled: false },
      { id: 'cc', version: '1.0.0', enabled: true },
    ],
  });
  const kinds = multi.map((x) => x.kind).sort();
  assert.deepEqual(kinds, ['disabled', 'missing']);
});

// ———————————————————— T5 循环依赖 ————————————————————

test('T5a checkRequires：A↔B 双向环 → cycle，path 首尾同 id', () => {
  const installed = [
    { id: 'aa', version: '1.0.0', requires: { bb: '*' } },
    { id: 'bb', version: '1.0.0', requires: { aa: '*' } },
  ];
  const issues = checkRequires({ id: 'aa', manifest: { id: 'aa', requires: { bb: '*' } }, installed });
  const cyc = issues.filter((x) => x.kind === 'cycle');
  assert.equal(cyc.length, 1);
  assert.equal(Array.isArray(cyc[0].path), true);
  assert.equal(cyc[0].path[0], 'aa');
  assert.equal(cyc[0].path[cyc[0].path.length - 1], 'aa');
  assert.deepEqual(cyc[0].path, ['aa', 'bb', 'aa']);
  assert.ok(cyc[0].message.includes('→'));
});

test('T5b checkRequires：A→B→C→A 三节点环 → cycle，path 首尾同 id', () => {
  const installed = [
    { id: 'aa', requires: { bb: '*' } },
    { id: 'bb', requires: { cc: '*' } },
    { id: 'cc', requires: { aa: '*' } },
  ];
  const issues = checkRequires({ id: 'aa', manifest: { id: 'aa', requires: { bb: '*' } }, installed });
  const cyc = issues.filter((x) => x.kind === 'cycle');
  assert.equal(cyc.length, 1);
  assert.deepEqual(cyc[0].path, ['aa', 'bb', 'cc', 'aa']);
  assert.equal(cyc[0].path[0], cyc[0].path[cyc[0].path.length - 1]);
});

test('T5c checkRequires：经由当前扩展可达的纯环也报；无环不误报', () => {
  // aa → bb，bb ↔ cc（纯环在其它扩展之间，但经由 aa 可达）
  const installed = [
    { id: 'aa', requires: { bb: '*' } },
    { id: 'bb', requires: { cc: '*' } },
    { id: 'cc', requires: { bb: '*' } },
  ];
  const issues = checkRequires({ id: 'aa', manifest: { id: 'aa', requires: { bb: '*' } }, installed });
  const cyc = issues.filter((x) => x.kind === 'cycle');
  assert.equal(cyc.length, 1);
  assert.equal(cyc[0].path[0], cyc[0].path[cyc[0].path.length - 1]);
  assert.deepEqual(cyc[0].path, ['bb', 'cc', 'bb']);

  // 菱形无环 aa → bb/cc → dd：不误报
  const dag = [
    { id: 'aa', requires: { bb: '*', cc: '*' } },
    { id: 'bb', requires: { dd: '*' } },
    { id: 'cc', requires: { dd: '*' } },
    { id: 'dd' },
  ];
  const ok = checkRequires({ id: 'aa', manifest: { id: 'aa', requires: { bb: '*', cc: '*' } }, installed: dag });
  assert.equal(ok.filter((x) => x.kind === 'cycle').length, 0);
  assert.deepEqual(ok, []);
});

// ———————————————————— T6 uninstallBlockers ————————————————————

test('T6 uninstallBlockers：直接依赖被拦、间接口径一致（只列直接）、无关与自身不列、被禁用也算', () => {
  const installed = [
    { id: 'xx', version: '1.0.0', enabled: true },
    { id: 'bb', version: '1.0.0', enabled: true, requires: { xx: '^1.0.0', zz: '*' } },
    { id: 'cc', version: '1.0.0', enabled: false, requires: ['xx'] },
    { id: 'aa', version: '1.0.0', enabled: true, requires: { bb: '*' } },
    { id: 'dd', version: '1.0.0', enabled: true, requires: { zz: '*' } },
  ];
  const blocked = uninstallBlockers({ id: 'xx', installed });
  // 直接依赖 xx 的：bb（对象形态）与 cc（数组形态、且被禁用仍算）；aa 是间接（依赖 bb）不计入（本模块口径=直接依赖）
  assert.deepEqual(blocked, ['bb', 'cc']);
  assert.equal(blocked.includes('xx'), false, '不含自身');
  assert.equal(blocked.includes('dd'), false, '无关扩展不列');
  // 依赖从 installed 条目的 manifest.requires 取也认
  const viaManifest = uninstallBlockers({
    id: 'xx',
    installed: [{ id: 'ee', manifest: { id: 'ee', requires: { xx: '*' } } }],
  });
  assert.deepEqual(viaManifest, ['ee']);
  // Map 形态同样支持
  const viaMap = uninstallBlockers({
    id: 'xx',
    installed: new Map([['ff', { requires: { xx: '*' } }], ['gg', { requires: {} }]]),
  });
  assert.deepEqual(viaMap, ['ff']);
  // 没人依赖 → []
  assert.deepEqual(uninstallBlockers({ id: 'zz', installed }), ['bb', 'dd']);
  assert.deepEqual(uninstallBlockers({ id: 'nobody', installed }), []);
});

// ———————————————————— T7 入参异常不抛 ————————————————————

test('T7 入参异常（null / 缺字段 / 非数组）一律不抛，返回空结果', () => {
  assert.deepEqual(checkRequires(), []);
  assert.deepEqual(checkRequires(null), []);
  assert.deepEqual(checkRequires({}), []);
  assert.deepEqual(checkRequires({ id: 'aa' }), []);
  assert.deepEqual(checkRequires({ id: 'aa', manifest: {} }), []);
  assert.deepEqual(checkRequires({ id: 'aa', manifest: null, installed: null }), []);
  const noInstalled = checkRequires({ id: 'aa', manifest: { id: 'aa', requires: { bb: '*' } } });
  assert.equal(noInstalled.length, 1);
  assert.equal(noInstalled[0].kind, 'missing');
  const weirdInstalled = checkRequires({
    id: 'aa',
    manifest: { id: 'aa', requires: { bb: '*' } },
    installed: 'not-an-array',
  });
  assert.equal(weirdInstalled.length, 1);
  assert.equal(weirdInstalled[0].kind, 'missing');

  assert.deepEqual(uninstallBlockers(), []);
  assert.deepEqual(uninstallBlockers(null), []);
  assert.deepEqual(uninstallBlockers({}), []);
  assert.deepEqual(uninstallBlockers({ id: 'xx' }), []);
  assert.deepEqual(uninstallBlockers({ id: 'xx', installed: null }), []);
  assert.deepEqual(uninstallBlockers({ id: 'xx', installed: 42 }), []);

  assert.equal(normalizeRequires(null).ok, false);
  assert.equal(normalizeRequires(undefined).ok, false);
  assert.equal(satisfiesVersion(null, null), false);
  assert.equal(satisfiesVersion(undefined, undefined), false);
});

// ———————————————————— T8–T10 源码切片接线 ————————————————————

test('T8 源码切片：validateManifest 段含 normalizeRequires / requires；ext-requires 不反向 import ext-registry', () => {
  const regCode = stripComments(REG_SRC);
  const seg = sliceValidateManifest(regCode);
  assert.ok(seg.length > 0, '必须能切到 validateManifest 段');
  assert.ok(seg.includes('normalizeRequires('), 'validateManifest 必须调 normalizeRequires');
  assert.ok(seg.includes('requires'), 'validateManifest 必须出现 requires');
  assert.ok(seg.includes('m.requires'), '必须只对 m.requires 做校验');
  assert.ok(seg.includes('requires：'), '错误前缀必须是 requires：');

  // 反向对照：删掉 normalizeRequires 调用后判 false
  const broken = seg.replace(/normalizeRequires\(/g, 'noCheck(');
  assert.equal(broken.includes('normalizeRequires('), false);

  // 防循环依赖：ext-requires.ts 不许 import ext-registry
  const reqCode = stripComments(REQ_SRC);
  assert.equal(/from\s+['"]\.\/ext-registry/.test(reqCode), false, 'ext-requires 不许反向 import ext-registry');
  assert.equal(/from\s+['"]\.\/ext-registry/.test(REG_SRC), false);
  assert.ok(/from\s+['"]\.\/ext-requires\.js['"]/.test(REG_SRC), 'ext-registry 必须从 ext-requires 导入');
});

test('T9 源码切片：scheduleExtWarm 段内 checkRequires 在 warmInProcess( 之前且 extHealth.recordFail 在', () => {
  const code = stripComments(HOST_SRC);
  assert.equal(warmCheckOk(code), true, 'scheduleExtWarm 必须接 checkRequires');
  const sched = sliceHostFn(code, 'scheduleExtWarm');
  assert.ok(sched.includes('checkRequires('));
  assert.ok(sched.includes('extHealth.recordFail('));
  assert.ok(sched.indexOf('checkRequires(') < sched.indexOf('warmInProcess('));
  // 反向对照：删掉 checkRequires 的假片段判 false
  const fake = code.replace(/checkRequires\(/g, 'noopCheck(');
  assert.equal(warmCheckOk(fake), false, '删掉 checkRequires 必须判 false');
  // 反向对照：把 checkRequires 挪到 warmInProcess 之后也判 false
  const inverted = "function scheduleExtWarm(ext) {\n    warmInProcess({ id: ext.id });\n    const r = checkRequires({ id: ext.id });\n    extHealth.recordFail(id, 'x', 'requires');\n  }";
  assert.equal(warmCheckOk(inverted), false, '顺序颠倒必须判 false');
});

test('T10 源码切片：extensions.market.remove 段内 uninstallBlockers 在 extMarket.remove( 之前且含 409/required_by', () => {
  const code = stripComments(HOST_SRC);
  assert.equal(removeGuardOk(code), true, 'extensions.market.remove 必须接 uninstallBlockers');
  const seg = sliceHostCase(code, 'extensions.market.remove');
  assert.ok(seg.includes('uninstallBlockers('));
  assert.ok(seg.includes('409'));
  assert.ok(seg.includes('required_by'));
  assert.ok(seg.indexOf('uninstallBlockers(') < seg.indexOf('extMarket.remove('));
  // 反向对照：把 uninstallBlockers 删掉判 false
  const noGuard = code.replace(/uninstallBlockers\(/g, 'noGuard(');
  assert.equal(removeGuardOk(noGuard), false, '删掉 uninstallBlockers 必须判 false');
  // 反向对照：整段删掉判 false
  assert.equal(removeGuardOk(code.replace(seg, '')), false);
});

// ———————————————————— T11–T12 行为回归 ————————————————————

function baseManifest(id = 'bili', over = {}) {
  return {
    api: 1,
    kind: EXT_KIND,
    id,
    name: '刷 B 站',
    description: '读取 B 站动态与视频信息',
    version: '1.0.0',
    transport: 'stdio',
    command: 'node',
    args: ['./server.mjs'],
    serverName: id,
    ...over,
  };
}

test('T11 validateManifest 行为：合法 requires 通过并保留原样，非法 requires 拒绝且带 requires：前缀', () => {
  const good = validateManifest(baseManifest('bili', { requires: { douyin: '^1.0.0', 'bili-helper': '*' } }));
  assert.equal(good.ok, true);
  assert.deepEqual(good.manifest.requires, { douyin: '^1.0.0', 'bili-helper': '*' });

  const goodArr = validateManifest(baseManifest('bili', { requires: ['douyin'] }));
  assert.equal(goodArr.ok, true);
  assert.deepEqual(goodArr.manifest.requires, ['douyin']);

  const badShape = validateManifest(baseManifest('bili', { requires: 'douyin' }));
  assert.equal(badShape.ok, false);
  assert.ok(badShape.errors.some((e) => e.startsWith('requires：')));

  const badNum = validateManifest(baseManifest('bili', { requires: { douyin: 1 } }));
  assert.equal(badNum.ok, false);
  assert.ok(badNum.errors.some((e) => e.startsWith('requires：')));

  const badKey = validateManifest(baseManifest('bili', { requires: { Bad_Key: '*' } }));
  assert.equal(badKey.ok, false);
  assert.ok(badKey.errors.some((e) => e.startsWith('requires：')));

  const self = validateManifest(baseManifest('bili', { requires: { bili: '*' } }));
  assert.equal(self.ok, false);
  assert.ok(self.errors.some((e) => e.startsWith('requires：') && e.includes('自身')));

  // 传进来的原始对象不被改写（规范化结果不写回清单）
  const raw = baseManifest('bili', { requires: { douyin: '*' } });
  validateManifest(raw);
  assert.deepEqual(raw.requires, { douyin: '*' });
});

test('T12 回归：未声明 requires 的老扩展清单校验零变化（ok 且不多出 requires 键）', () => {
  const legacy = validateManifest(baseManifest());
  assert.equal(legacy.ok, true);
  assert.deepEqual(legacy.errors, []);
  assert.equal(Object.hasOwn(legacy.manifest, 'requires'), false);
  const badLegacy = validateManifest(baseManifest('bili', { name: '' }));
  assert.equal(badLegacy.ok, false);
  assert.ok(badLegacy.errors.some((e) => e.includes('name')));
});
