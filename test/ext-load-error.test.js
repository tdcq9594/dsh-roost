/**
 * 074 · 批4 U51 扩展装载失败可见 + 可恢复
 * 纯逻辑 T1–T5 + 重试判定 T8 + 接线源码切片 T6/T7
 */

import { readClientSource } from './client-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createExtHealth, retryDecision } from '../src/ext-health.js';
import { OP_SCOPE } from '../src/ext-quick-scopes.js';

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

/** client.ts 里一个 4 空格缩进的 `function name(` 到下一个同缩进 function 之前 */
function sliceClientFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) return '';
  const lineEnd = src.indexOf('\n', start);
  if (lineEnd < 0) return src.slice(start);
  const rest = src.slice(lineEnd + 1);
  const m = /\n    function /.exec(rest);
  const end = m ? lineEnd + 1 + m.index : src.length;
  return src.slice(start, end);
}

/** T6 的接线判据（抽成纯函数供反向对照复用） */
function hostWiringOk(src) {
  const sched = sliceHostFn(src, 'scheduleExtWarm');
  if (!sched) return false;
  const thenAt = sched.indexOf('.then((r) =>');
  const catchAt = sched.indexOf('.catch((e) =>');
  if (thenAt < 0 || catchAt < 0 || catchAt < thenAt) return false;
  const thenPart = sched.slice(thenAt, catchAt);
  const catchPart = sched.slice(catchAt);
  if (!thenPart.includes('extHealth.recordOk(')) return false;
  if (!thenPart.includes('extHealth.recordFail(')) return false;
  if (!catchPart.includes('extHealth.recordFail(')) return false;
  if ((sched.match(/extHealth\.recordFail\(/g) || []).length < 2) return false;

  const getCase = sliceHostCase(src, 'extensions.get');
  const statusCase = sliceHostCase(src, 'extensions.status');
  const retryCase = sliceHostCase(src, 'extensions.retry');
  if (!getCase.includes('loadErrors') || !getCase.includes('extHealth.list()')) return false;
  if (!statusCase.includes('loadErrors') || !statusCase.includes('extHealth.list()')) return false;
  if (!retryCase.includes('warmFailedAt.delete(')) return false;
  if (!retryCase.includes('extHealth.clear(')) return false;
  if (!retryCase.includes('scheduleExtWarm(')) return false;
  return true;
}

/** T7 的接线判据（抽成纯函数供反向对照复用） */
function clientWiringOk(src) {
  const block = sliceClientFn(src, 'ExtSettingsBlock');
  if (!block) return false;
  if (!block.includes('loadErrors')) return false;
  if (!block.includes("EXT_POST('extensions.retry'")) return false;
  if (!block.includes('retryExtWarm(')) return false;
  return true;
}

test('T1 createExtHealth 初始 list() 为空、size() 为 0', () => {
  const h = createExtHealth({ now: () => 1000 });
  assert.deepEqual(h.list(), []);
  assert.equal(h.size(), 0);
  assert.equal(h.get('bili'), null);
});

test('T2 recordFail 默认 phase=warm，get 字段齐全；list 按 id 字典序', () => {
  const h = createExtHealth({ now: () => 12345 });
  h.recordFail('zeta', '入口文件超过上限');
  h.recordFail('bili', '入口文件超过上限');
  assert.deepEqual(h.get('bili'), { id: 'bili', at: 12345, phase: 'warm', reason: '入口文件超过上限' });
  assert.equal(h.size(), 2);
  assert.deepEqual(h.list().map((x) => x.id), ['bili', 'zeta'], 'list 必须按 id 字典序');
});

test('T3 同 id 再 recordFail 覆盖为最新；now() 可注入，at 跟着变', () => {
  let t = 1000;
  const h = createExtHealth({ now: () => t });
  h.recordFail('bili', '第一次失败', 'import');
  assert.deepEqual(h.get('bili'), { id: 'bili', at: 1000, phase: 'import', reason: '第一次失败' });
  t = 5000;
  h.recordFail('bili', '第二次失败');
  assert.equal(h.size(), 1, '同 id 覆盖，不得新增条目');
  assert.deepEqual(h.get('bili'), { id: 'bili', at: 5000, phase: 'warm', reason: '第二次失败' });
});

test('T4 recordOk / clear 删除；空与空白 id 被忽略；超长 reason 截到 300；空 reason 归「未知错误」', () => {
  const h = createExtHealth({ now: () => 1 });
  h.recordFail('bili', 'x');
  h.recordOk('bili');
  assert.equal(h.get('bili'), null);
  assert.equal(h.size(), 0);

  h.recordFail('demo', 'y');
  h.clear('demo');
  assert.equal(h.get('demo'), null);

  h.recordFail('', '空 id 忽略');
  h.recordFail('   ', '空白 id 忽略');
  h.recordFail(null, 'null 忽略');
  assert.equal(h.size(), 0);

  const long = 'a'.repeat(450);
  h.recordFail('long', long);
  const e = h.get('long');
  assert.equal(e.reason.length, 300, 'reason 必须截到 300 字');
  assert.equal(e.reason, long.slice(0, 300));

  h.recordFail('blank', '   ');
  assert.equal(h.get('blank').reason, '未知错误');
});

test('T5 实例隔离：两个 createExtHealth() 互不影响', () => {
  const a = createExtHealth({ now: () => 10 });
  const b = createExtHealth({ now: () => 20 });
  a.recordFail('bili', '坏了');
  assert.equal(a.size(), 1);
  assert.equal(b.size(), 0, '另一个实例不得看到失败记录');
  assert.equal(b.get('bili'), null);
  b.recordFail('demo', '也坏了');
  assert.deepEqual(a.list().map((x) => x.id), ['bili']);
  assert.deepEqual(b.list().map((x) => x.id), ['demo']);
});

test('T6 host.ts 接线切片：失败/异常两分支 recordFail、成功 recordOk；get/status 带 loadErrors；retry 三 token', () => {
  const raw = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const host = stripComments(raw);

  const sched = sliceHostFn(host, 'scheduleExtWarm');
  assert.ok(sched.includes('extHealth.recordOk('), 'scheduleExtWarm 成功分支必须 recordOk');
  const failCount = (sched.match(/extHealth\.recordFail\(/g) || []).length;
  assert.ok(failCount >= 2, `scheduleExtWarm 的失败分支与 catch 分支都要 recordFail（实际 ${failCount} 处）`);
  const thenAt = sched.indexOf('.then((r) =>');
  const catchAt = sched.indexOf('.catch((e) =>');
  assert.ok(thenAt >= 0 && catchAt > thenAt, 'scheduleExtWarm 必须保留 .then / .catch 两分支');
  assert.ok(sched.slice(thenAt, catchAt).includes('extHealth.recordFail('), '.then 失败分支必须 recordFail');
  assert.ok(sched.slice(catchAt).includes('extHealth.recordFail('), '.catch 分支必须 recordFail');

  const getCase = sliceHostCase(host, 'extensions.get');
  assert.ok(getCase.includes('loadErrors: extHealth.list()'), 'extensions.get 顶层必须带 loadErrors');
  const statusCase = sliceHostCase(host, 'extensions.status');
  assert.ok(statusCase.includes('loadErrors: extHealth.list()'), 'extensions.status 必须带 loadErrors');
  assert.ok(statusCase.includes('extPanel.status()'), 'extensions.status 原有字段不得丢');

  const retryCase = sliceHostCase(host, 'extensions.retry');
  assert.ok(retryCase.includes('warmFailedAt.delete('), 'extensions.retry 必须清退避窗口');
  assert.ok(retryCase.includes('extHealth.clear('), 'extensions.retry 必须清旧失败记录');
  assert.ok(retryCase.includes('scheduleExtWarm('), 'extensions.retry 必须重踢预热');
  assert.ok(hostWiringOk(host), 'host 接线判据必须为真');

  /** 反向对照：删掉所有 recordFail 调用的假片段必须判 false */
  const noFail = host.replace(/extHealth\.recordFail\(/g, 'noopRecordFail(');
  assert.equal(hostWiringOk(noFail), false, '删掉 recordFail 后判据必须为 false');
  const noRetry = host.replace(/scheduleExtWarm\(/g, 'noopSchedule(');
  assert.equal(hostWiringOk(noRetry), false, '删掉 scheduleExtWarm 后判据必须为 false');
});

test('T7 client.ts 接线切片：已装扩展页同组件含 loadErrors 与 extensions.retry', () => {
  const raw = readClientSource('client-src/client.ts');
  const client = stripComments(raw);

  const block = sliceClientFn(client, 'ExtSettingsBlock');
  assert.ok(block.includes('loadErrors'), 'ExtSettingsBlock 必须读 data.loadErrors');
  assert.ok(block.includes("EXT_POST('extensions.retry'"), 'ExtSettingsBlock 必须调 extensions.retry');
  assert.ok(block.includes('retryExtWarm('), '重试按钮必须接到 retryExtWarm');
  assert.ok(clientWiringOk(client), 'client 接线判据必须为真');

  /** 反向对照：删掉 extensions.retry 调用的假片段必须判 false */
  const noRetry = client.replace(/extensions\.retry/g, 'extensions.noop');
  assert.equal(clientWiringOk(noRetry), false, '删掉 extensions.retry 后判据必须为 false');
});

test('T8 retryDecision 三档纯判定 + host 路由三处分支 token', () => {
  assert.deepEqual(retryDecision({ id: 'bili', known: false, warming: false }),
    { ok: false, status: 404, reason: 'not_found' });
  assert.deepEqual(retryDecision({ id: '  ', known: true, warming: false }),
    { ok: false, status: 404, reason: 'not_found' });
  assert.deepEqual(retryDecision({ id: 'bili', known: true, warming: false }),
    { ok: true, status: 200, waiting: true, kick: true });
  assert.deepEqual(retryDecision({ id: 'bili', known: true, warming: true }),
    { ok: true, status: 200, waiting: true, kick: false });

  const host = stripComments(readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8'));
  const retryCase = sliceHostCase(host, 'extensions.retry');
  assert.ok(retryCase.includes('not_found'), 'extensions.retry 必须有 not_found 分支');
  assert.ok(retryCase.includes('404'), 'extensions.retry 找不到必须 404');
  assert.ok(retryCase.includes('waiting: true'), 'extensions.retry 正常/在途分支必须回 waiting:true');
  assert.ok(retryCase.includes('decision.kick'), 'extensions.retry 必须按在途判定决定是否重踢');
  assert.ok(retryCase.includes('scheduleExtWarm('), 'extensions.retry 正常分支必须调 scheduleExtWarm');
  assert.ok(Object.prototype.hasOwnProperty.call(OP_SCOPE, 'extensions.retry'),
    'extensions.retry 必须登记进 /quick op 表（否则 ext-quick-scopes 覆盖面测试红）');
});
