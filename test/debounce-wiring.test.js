import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { createMerger } from '../src/roost-merge.js';
import { createDebouncer } from '../src/debouncer-small.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const evt = (content, kind = 'c2c') => ({ content, chat: { chatId: 'c1', kind } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function harness(opts = {}) {
  const batches = [];
  const logs = [];
  const m = createMerger({
    waitSec: 0.05,
    maxSec: 0.5,
    checkCompleteness: true,
    incompleteWaitSec: 0.08,
    onFlush: (_id, b) => batches.push(b),
    log: (s) => logs.push(s),
    ...opts,
  });
  return { m, batches, logs };
}

test('031 模型判定没说完：force 分支延长，晚于基线窗口才 flush', async () => {
  const calls = [];
  const { m, batches } = harness({
    judgeFragment: async (text) => {
      calls.push(text);
      return { incomplete: true, source: 'model' };
    },
  });
  m.add(evt('今天好热'), { force: true });
  await sleep(25);
  assert.equal(batches.length, 0, '模型判没说完时不应立刻 flush');
  assert.deepEqual(calls, ['今天好热'], '普通文本应调用注入的模型判定');
  await sleep(100);
  assert.equal(batches.length, 1, '延长窗口到期后应 flush');
  assert.equal(batches[0].items.length, 1);
  m.dispose();
});

test('031 模型判定说完了：force 分支立即 flush', async () => {
  const { m, batches } = harness({
    judgeFragment: async () => ({ incomplete: false, source: 'model' }),
  });
  m.add(evt('今天好热'), { force: true });
  await sleep(25);
  assert.equal(batches.length, 1, '模型判完整应立刻放行');
  assert.equal(batches[0].items[0].content, '今天好热');
  m.dispose();
});

test('031 source=unavailable 回退规则：话头仍按规则延长、普通文本立即 flush', async () => {
  const calls = [];
  const { m, batches } = harness({
    judgeFragment: async (text) => {
      calls.push(text);
      return { incomplete: true, source: 'unavailable' };
    },
  });
  /** 规则话头：同步规则先命中，不调用模型，仍延长 */
  m.add(evt('哦对了'), { force: true });
  await sleep(25);
  assert.equal(batches.length, 0, '规则话头应延长');
  assert.equal(calls.length, 0, '规则已判没说完，不应再调模型');
  await sleep(100);
  assert.equal(batches.length, 1);

  /** 普通文本：模型不可用（即便 incomplete=true 来自回退）按完整放行，不卡人 */
  m.add(evt('今天好热'), { force: true });
  await sleep(25);
  assert.equal(batches.length, 2, 'unavailable 应按完整立即 flush');
  assert.deepEqual(calls, ['今天好热']);
  m.dispose();
});

test('031 判定抛错 / Promise 拒绝：不产生未处理拒绝，按完整立即 flush', async () => {
  const { m, batches } = harness({
    judgeFragment: () => {
      throw new Error('sync boom');
    },
  });
  m.add(evt('今天好热'), { force: true });
  await sleep(25);
  assert.equal(batches.length, 1, '同步抛错应立即放行');

  const { m: m2, batches: b2 } = harness({
    judgeFragment: async () => {
      throw new Error('async boom');
    },
  });
  m2.add(evt('今天好热'), { force: true });
  await sleep(25);
  assert.equal(b2.length, 1, '异步拒绝应立即放行');
  m.dispose();
  m2.dispose();
});

test('031 命令 / 斜杠 / 空白：不调用模型，立即 flush', async () => {
  const calls = [];
  const { m, batches } = harness({
    judgeFragment: async (text) => {
      calls.push(text);
      return { incomplete: true, source: 'model' };
    },
  });
  for (const text of ['/roll', '\\roll', '   ']) {
    m.add(evt(text), { force: true });
  }
  await sleep(25);
  assert.equal(calls.length, 0, '命令/斜杠/空白不得调用模型');
  assert.equal(batches.length, 3, '三条都应立即 flush');
  m.dispose();
});

test('031 竞态：await 期间新消息到达，旧判定失效，只 flush 最新批次一次且不丢消息', async () => {
  let resolveFirst;
  const first = new Promise((r) => { resolveFirst = r; });
  const { m, batches } = harness({
    judgeFragment: (text) => {
      if (text === '第一句') return first;
      return Promise.resolve({ incomplete: false, source: 'model' });
    },
  });
  m.add(evt('第一句'), { force: true });
  await sleep(10);
  assert.equal(batches.length, 0, '第一句还在等模型判定');
  /** 期间来了第二条 force 消息（完整）：应立即 flush 含两条的批次 */
  m.add(evt('第二句'), { force: true });
  await sleep(20);
  assert.equal(batches.length, 1, '应只 flush 一次');
  assert.equal(batches[0].items.length, 2, '两条消息都不能丢');
  /** 旧判定迟到返回 incomplete=true：不得再 flush，也不得延长新批 */
  resolveFirst({ incomplete: true, source: 'model' });
  await sleep(120);
  assert.equal(batches.length, 1, '迟到结果不得触发重复 flush');
  m.dispose();
});

test('031 竞态：await 期间非 force 新消息到达，旧判定不得提前冲掉合并窗口', async (ctx) => {
  // 真实定时器在高负载下可能跨过 50 ms 窗口。只推进合并器时钟，判定仍用真实 Promise。
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1700000000000 });
  let resolveFirst;
  const first = new Promise((r) => { resolveFirst = r; });
  const { m, batches } = harness({
    waitSec: 0.05,
    judgeFragment: () => first,
  });
  ctx.after(() => m.dispose());
  m.add(evt('第一句'), { force: true });
  ctx.mock.timers.tick(10);
  m.add(evt('第二句'), { force: false });
  ctx.mock.timers.tick(20);
  assert.equal(batches.length, 0, '合并窗口未到不应 flush');
  resolveFirst({ incomplete: true, source: 'model' });
  await new Promise(resolve => setImmediate(resolve));
  ctx.mock.timers.tick(29);
  assert.equal(batches.length, 0, '旧判定不得把新批提前冲掉');
  ctx.mock.timers.tick(1);
  assert.equal(batches.length, 1, 'waitSec 到期合并 flush 一次');
  assert.equal(batches[0].items.length, 2, '两条都在同一批');
  ctx.mock.timers.tick(500);
  assert.equal(batches.length, 1, '迟到判定和硬上限不得重复触发');
});

test('031 硬上限：模型判没说完时仍受 maxSec 截断', async () => {
  const { m, batches } = harness({
    maxSec: 0.12,
    incompleteWaitSec: 0.5,
    judgeFragment: async () => ({ incomplete: true, source: 'model' }),
  });
  m.add(evt('今天好热'), { force: true });
  await sleep(50);
  assert.equal(batches.length, 0);
  await sleep(100);
  assert.equal(batches.length, 1, 'maxSec=120ms 到点必须放行');
  await sleep(150);
  assert.equal(batches.length, 1, '不会重复 flush');
  m.dispose();
});

test('031 软超时：模型判定卡住时不超过 incompleteWaitSec 放行', async () => {
  let late;
  const { m, batches } = harness({
    maxSec: 1,
    incompleteWaitSec: 0.08,
    judgeFragment: () => new Promise((r) => { late = r; }),
  });
  m.add(evt('今天好热'), { force: true });
  await sleep(25);
  assert.equal(batches.length, 0, '软超时前还在等');
  await sleep(100);
  assert.equal(batches.length, 1, '软超时到点应按完整放行');
  /** 迟到的「没说完」不得再延长 / 再 flush */
  late?.({ incomplete: true, source: 'model' });
  await sleep(120);
  assert.equal(batches.length, 1);
  m.dispose();
});

test('031 模型不可用（真实 debouncer 无数据目录）：普通回复立即放行，话头仍按规则延长', async () => {
  const debouncer = createDebouncer({ dataDir: () => '' });
  const { m, batches } = harness({ judgeFragment: (text) => debouncer.judge(text) });
  m.add(evt('今天好热'), { force: true });
  await sleep(25);
  assert.equal(batches.length, 1, '模型不可用不影响普通回复');
  m.add(evt('哦对了'), { force: true });
  await sleep(25);
  assert.equal(batches.length, 1, '话头仍按规则延长');
  await sleep(100);
  assert.equal(batches.length, 2);
  debouncer.dispose();
  m.dispose();
});

test('031 host 接线静态断言：createDebouncer 注入 + 按需 install + dispose + 状态字段', () => {
  const host = readFileSync(join(ROOT, 'ts-src/host.ts'), 'utf8');
  assert.ok(host.includes("import { createDebouncer } from './debouncer-small.js';"), '应引入 createDebouncer');
  assert.match(host, /const debouncer = createDebouncer\(\{\s*dataDir: \(\) => dataDir\(\),\s*log,[\s\S]*?offline: process\.env\.DSH_ROOST_DEBOUNCER_OFFLINE === '1',\s*\}\)/, '应注入 createDebouncer（含沙箱离线开关）');
  assert.match(host, /const judgeFragment = \(text\) => \{[\s\S]*?debouncer\.install\(\)[\s\S]*?return debouncer\.judge\(text\);/);
  assert.match(host, /const roostMerger = createMerger\(\{[\s\S]*?checkCompleteness: \(\) => true,[\s\S]*?incompleteWaitSec: 0\.8,\s*judgeFragment,/);
  assert.ok(host.includes('debouncer.dispose()'), '应有生命周期释放');
  assert.ok(host.includes('debouncer: debouncer.status()'), 'onnx.status 应带 debouncer 状态');
});
