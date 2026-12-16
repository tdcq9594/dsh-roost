// 088-1 / U54 批1：用量按来源聚合。
//
// 锁住：7 值来源枚举、缺省 chat 向后兼容、非法归 other（含原型键防护）、
// 旧数据残差归 unknown 且 Σ bySource === total、畸形 sources 清洗、
// 共享计量键顺序两轮各归各、recordOnce 不走 last 差值、写盘重启透传、按来源金额。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as usageMod from '../src/usage.js';

const { createUsage } = usageMod;

const u1 = (uncached = 100, cacheRead = 0, cacheWrite = 0, output = 50) => ({ uncached, cacheRead, cacheWrite, output });
const FIELDS = ['uncached', 'cacheRead', 'cacheWrite', 'output', 'turns'];

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roost-usage-src-'));
  const file = path.join(dir, 'usage.json');
  return { dir, file, u: createUsage({ file }) };
}

function localDay(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function dayFileOf(file, day = localDay()) {
  return path.join(path.dirname(file), 'usage', 'days', `${day}.json`);
}

function writeDayRaw(dir, day, raw) {
  const ddir = path.join(dir, 'usage', 'days');
  fs.mkdirSync(ddir, { recursive: true });
  fs.writeFileSync(path.join(ddir, `${day}.json`), JSON.stringify(raw), 'utf8');
}

/** 旧格式：单文件 usage.json（走迁移路径） */
function withLegacy(raw) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roost-usage-src-'));
  const file = path.join(dir, 'usage.json');
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8');
  const u = createUsage({ file });
  return { dir, file, u };
}

function sumBySource(s, field) {
  return Object.values(s.bySource || {}).reduce((n, v) => n + (v[field] || 0), 0);
}

test('0) USAGE_SOURCES 固定 7 值，不含 unknown', () => {
  assert.deepEqual(usageMod.USAGE_SOURCES, ['chat', 'review', 'system', 'proactive', 'background', 'ext-llm', 'other']);
  assert.equal(usageMod.USAGE_SOURCES.includes('unknown'), false);
});

test('1) 来源分离：chat 与 review 各归各桶，review 不进 chats，Σ===total', () => {
  const { u } = fresh();
  u.record({ chatId: 'g1', usage: u1(100, 900, 0, 50), source: 'chat' });
  u.record({ chatId: 'r1', usage: u1(200, 100, 0, 20), source: 'review' });
  const s = u.summary({ days: 1 });
  assert.ok(s.bySource && typeof s.bySource === 'object', 'summary 应含 bySource');
  assert.equal(s.bySource.chat.uncached, 100);
  assert.equal(s.bySource.review.uncached, 200);
  assert.equal(s.total.uncached, 300);
  for (const k of FIELDS) assert.equal(sumBySource(s, k), s.total[k], `Σ bySource.${k} 应等于 total.${k}`);
  assert.equal(s.bySource.chat.cacheHit, 90);
  assert.equal(s.chats.g1.uncached, 100);
  assert.equal(Object.prototype.hasOwnProperty.call(s.chats, 'r1'), false, '非 chat 来源不进会话榜');
  assert.equal(s.days[0].sources.chat.uncached, 100);
  assert.equal(s.days[0].sources.review.uncached, 200);
});

test('2) 缺省/空按 chat（旧调用兼容）；非法/原型键/数字归 other 且不污染原型', () => {
  const { u } = fresh();
  u.record({ chatId: 'g1', usage: u1(10) }); // 不传 source → chat
  u.record({ chatId: 'g2', usage: u1(20), source: '' }); // 空串 → chat
  u.record({ chatId: 'x1', usage: u1(30), source: '<script>' });
  u.record({ chatId: 'x2', usage: u1(40), source: '__proto__' });
  u.record({ chatId: 'x3', usage: u1(50), source: 123 });
  const s = u.summary({ days: 1 });
  assert.ok(s.bySource && typeof s.bySource === 'object', 'summary 应含 bySource');
  assert.equal(s.bySource.chat.uncached, 30, '缺省/空串归 chat');
  assert.equal(s.bySource.other.uncached, 120, '非法来源统统归 other');
  assert.deepEqual(Object.keys(s.bySource).sort(), ['chat', 'other']);
  assert.equal(Object.getPrototypeOf(s.bySource), Object.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(s.bySource, '__proto__'), false);
  assert.equal(({}).uncached, undefined, '不能污染 Object.prototype');
  assert.equal(s.chats.g1.uncached, 10);
  assert.equal(s.chats.g2.uncached, 20);
  for (const cid of ['x1', 'x2', 'x3']) {
    assert.equal(Object.prototype.hasOwnProperty.call(s.chats, cid), false, `${cid} 非 chat 不进 chats`);
  }
  assert.equal(s.total.uncached, 150);
});

test('3) 旧格式日文件（无 sources）：total 不变，全量归 bySource.unknown，命中率/金额零值', () => {
  const day = localDay();
  const { u } = withLegacy({
    version: 2,
    days: {
      [day]: {
        total: { uncached: 111, cacheRead: 22, cacheWrite: 3, output: 44, turns: 4 },
        chats: { g1: { uncached: 111, cacheRead: 22, cacheWrite: 3, output: 44, turns: 4 } },
      },
    },
    last: {},
  });
  const s = u.summary({ days: 1 });
  assert.ok(s.bySource && typeof s.bySource === 'object', 'summary 应含 bySource');
  assert.deepEqual(Object.keys(s.bySource), ['unknown']);
  assert.equal(s.total.uncached, 111);
  assert.equal(s.total.turns, 4);
  for (const k of FIELDS) {
    assert.equal(s.bySource.unknown[k], s.total[k], `unknown.${k} === total.${k}`);
    assert.equal(sumBySource(s, k), s.total[k]);
  }
  assert.equal(s.bySource.unknown.cacheHit, 16.2);
  assert.deepEqual(s.bySource.unknown.cost, { yuan: 0, priced: false, unpricedTokens: 0 });
  assert.deepEqual(s.days[0].sources, {});
  assert.equal(s.chats.g1.uncached, 111, '旧 chats 汇总保持不变');
});

test('4) 残差：sources.chat 只占 total 一半，另一半落 unknown，不双计', () => {
  const now = Date.now();
  const day = localDay(now);
  const { dir, file } = fresh();
  writeDayRaw(dir, day, {
    total: { uncached: 100, cacheRead: 40, cacheWrite: 0, output: 20, turns: 2 },
    chats: { g1: { uncached: 100, cacheRead: 40, cacheWrite: 0, output: 20, turns: 2 } },
    sources: {
      chat: {
        total: { uncached: 50, cacheRead: 20, cacheWrite: 0, output: 10, turns: 1 },
        models: { 'deepseek-chat': { idle: { uncached: 50, cacheRead: 20, cacheWrite: 0, output: 10, turns: 1 } } },
      },
    },
  });
  const u = createUsage({ file });
  const s = u.summary({ days: 1, now });
  assert.ok(s.bySource && typeof s.bySource === 'object', 'summary 应含 bySource');
  assert.equal(s.bySource.chat.uncached, 50);
  assert.equal(s.bySource.chat.turns, 1);
  assert.equal(s.bySource.unknown.uncached, 50);
  assert.equal(s.bySource.unknown.cacheRead, 20);
  assert.equal(s.bySource.unknown.output, 10);
  assert.equal(s.bySource.unknown.turns, 1);
  assert.equal(s.total.uncached, 100, 'total 保持 100，不能把残差再加到 total');
  for (const k of FIELDS) {
    assert.equal(sumBySource(s, k), s.total[k], `Σ bySource.${k}===total.${k}（不双计）`);
    assert.equal(s.bySource.chat[k] + s.bySource.unknown[k], s.total[k]);
  }
});

test('5) 畸形 sources/sourceExts：不抛、total 保留、非法项丢弃、合法项归一落盘', () => {
  const now = Date.now();
  const dayA = localDay(now - 86400000);
  const dayB = localDay(now);
  const { dir, file } = fresh();
  writeDayRaw(dir, dayA, {
    total: { uncached: 10, cacheRead: 0, cacheWrite: 0, output: 0, turns: 2 },
    chats: {},
    sources: [1, 2, 3],
    sourceExts: 'oops',
  });
  writeDayRaw(dir, dayB, {
    total: { uncached: 100, cacheRead: 10, cacheWrite: 0, output: 20, turns: 5 },
    chats: {},
    sources: {
      chat: {
        total: { uncached: 20, cacheRead: '5', cacheWrite: 0, output: 2, turns: 1 },
        models: { 'deepseek-chat': { idle: { uncached: 20, cacheRead: 5, cacheWrite: 0, output: 2, turns: 1 } } },
      },
      review: 'not-object',
      bogus: { total: { uncached: 999, turns: 1 } },
      ['__proto__']: { total: { uncached: 777, turns: 1 } },
    },
    sourceExts: {
      good_ext: { uncached: 5, cacheRead: 0, cacheWrite: 0, output: 0, turns: 1 },
      ['bad id']: { uncached: 1, turns: 1 },
      ['x'.repeat(41)]: { uncached: 2, turns: 1 },
      bad: 'oops',
      constructor: { uncached: 3, cacheRead: 0, cacheWrite: 0, output: 0, turns: 1 },
    },
  });
  const u = createUsage({ file });
  const s = u.summary({ days: 2, now });
  assert.ok(s.bySource && typeof s.bySource === 'object', 'summary 应含 bySource');
  assert.equal(s.total.uncached, 110, '两天 total 都保留');
  assert.equal(s.bySource.chat.uncached, 20);
  assert.equal(s.bySource.unknown.uncached, 90, 'dayB 残差 80 + dayA 全部 10');
  assert.equal(Object.prototype.hasOwnProperty.call(s.bySource, 'bogus'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(s.bySource, '__proto__'), false);
  assert.equal(Object.getPrototypeOf(s.bySource), Object.prototype);
  for (const k of FIELDS) assert.equal(sumBySource(s, k), s.total[k]);

  u.record({ chatId: 'n1', usage: u1(7, 0, 0, 1), source: 'system' });
  const saved = JSON.parse(fs.readFileSync(dayFileOf(file, dayB), 'utf8'));
  assert.deepEqual(Object.keys(saved.sources).sort(), ['chat', 'system']);
  assert.equal(typeof saved.sources.chat.total.cacheRead, 'number', '字符串数字应归一为 number');
  assert.equal(saved.sources.chat.total.cacheRead, 5);
  assert.equal(Object.prototype.hasOwnProperty.call(saved.sources, '__proto__'), false);
  assert.deepEqual(Object.keys(saved.sourceExts).sort(), ['constructor', 'good_ext']);
  assert.equal(saved.sourceExts.good_ext.uncached, 5);
  assert.equal(saved.sourceExts.constructor.uncached, 3);
  assert.equal(saved.sourceExts['bad id'], undefined);
});

test('6) 共享计量键顺序两轮：同 chatId 先 chat 后 proactive，各自增量归各自来源', () => {
  const { u } = fresh();
  u.record({ chatId: 'owner', source: 'chat', usage: u1(100, 0, 0, 0) });
  u.record({ chatId: 'owner', source: 'proactive', usage: u1(250, 0, 0, 0) });
  let s = u.summary({ days: 1 });
  assert.ok(s.bySource && typeof s.bySource === 'object', 'summary 应含 bySource');
  assert.equal(s.bySource.chat.uncached, 100);
  assert.equal(s.bySource.proactive.uncached, 150, '差值为 150，按增量归 proactive');
  assert.equal(s.total.uncached, 250, '总量只加一次');
  assert.equal(s.total.turns, 2);
  assert.equal(s.chats.owner.uncached, 100, 'chats 只记 chat 来源的增量');

  u.record({ chatId: 'owner', source: 'chat', usage: u1(300, 0, 0, 0) });
  s = u.summary({ days: 1 });
  assert.equal(s.bySource.chat.uncached, 150, 'chat 后续增量 50 继续归 chat');
  assert.equal(s.bySource.proactive.uncached, 150);
  assert.equal(s.total.uncached, 300);
  assert.equal(s.chats.owner.uncached, 150);
  for (const k of FIELDS) assert.equal(sumBySource(s, k), s.total[k]);
});

test('7) recordOnce：连续两次不同量全量计各自来源（不走 last 差值），不写 chats/personas/顶层 models', () => {
  const { u, file } = fresh();
  assert.equal(typeof u.recordOnce, 'function', '应提供 recordOnce');
  assert.equal(u.recordOnce({ source: 'ext-llm', extId: 'bili', model: 'deepseek-chat', usage: u1(1200, 300, 0, 80) }), true);
  assert.equal(u.recordOnce({ source: 'ext-llm', extId: 'bili', model: 'deepseek-chat', usage: u1(50, 0, 0, 10) }), true);
  let s = u.summary({ days: 1 });
  assert.ok(s.bySource && typeof s.bySource === 'object', 'summary 应含 bySource');
  assert.equal(s.bySource['ext-llm'].uncached, 1250, '两次全量相加，不做差值');
  assert.equal(s.bySource['ext-llm'].cacheRead, 300);
  assert.equal(s.bySource['ext-llm'].output, 90);
  assert.equal(s.bySource['ext-llm'].turns, 2);
  assert.equal(s.total.uncached, 1250);
  assert.deepEqual(s.chats, {}, 'recordOnce 不写 chats');
  assert.equal(s.days[0].sources['ext-llm'].uncached, 1250);

  assert.equal(u.recordOnce({ source: 'ext-llm', usage: { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 } }), false);
  assert.equal(u.recordOnce({ source: 'ext-llm', usage: { uncached: -5, cacheRead: 0, cacheWrite: 0, output: 0 } }), false);
  assert.equal(u.recordOnce({ source: 'ext-llm' }), false);

  assert.equal(u.recordOnce({ model: 'm', usage: u1(5, 0, 0, 0) }), true, '缺省 source 的 recordOnce → other');
  s = u.summary({ days: 1 });
  assert.equal(s.bySource.other.uncached, 5);
  assert.equal(s.bySource['ext-llm'].uncached, 1250);
  assert.equal(s.total.uncached, 1255);
  assert.equal(s.total.turns, 3);
  for (const k of FIELDS) assert.equal(sumBySource(s, k), s.total[k]);

  const saved = JSON.parse(fs.readFileSync(dayFileOf(file), 'utf8'));
  assert.equal(saved.sources['ext-llm'].models['deepseek-chat'].idle.uncached, 1250);
  assert.equal(saved.sourceExts.bili.uncached, 1250);
  assert.equal(saved.sourceExts.bili.turns, 2);
  assert.equal(saved.models, undefined, 'recordOnce 不写顶层 models');
  assert.equal(saved.personas, undefined, 'recordOnce 不写 personas');
});

test('8) 写盘/重启：sources 与 sourceExts 经 sanitizeDays 透传，新实例仍读到 bySource 与扩展桶', () => {
  const { u, file } = fresh();
  u.record({ chatId: 'g1', source: 'chat', model: 'deepseek-chat', usage: u1(100, 0, 0, 0) });
  u.record({ chatId: 'g2', source: 'review', extId: 'ext-a', model: 'deepseek-chat', usage: u1(200, 0, 0, 0) });

  const again = createUsage({ file });
  again.record({ chatId: 'g3', source: 'system', extId: 'ext-a', model: 'deepseek-chat', usage: u1(50, 0, 0, 0) });
  const s = again.summary({ days: 1 });
  assert.ok(s.bySource && typeof s.bySource === 'object', '重启后 summary 应含 bySource');
  assert.equal(s.bySource.chat.uncached, 100);
  assert.equal(s.bySource.review.uncached, 200, '重启后来源桶不被清洗掉');
  assert.equal(s.bySource.system.uncached, 50);
  assert.equal(s.total.uncached, 350);

  const saved = JSON.parse(fs.readFileSync(dayFileOf(file), 'utf8'));
  assert.equal(saved.sourceExts['ext-a'].uncached, 250, 'sourceExts 跨重启累计 200+50');
  assert.equal(saved.sourceExts['ext-a'].turns, 2);
  assert.equal(saved.sources.review.total.uncached, 200);
});

test('9) 金额/命中率：两来源各带模型按来源算 cost，unknown 无模型数据为零且 cacheHit=null', () => {
  const now = Date.now();
  const today = localDay(now);
  const yesterday = localDay(now - 86400000);
  const { file } = withLegacy({
    version: 2,
    days: {
      [yesterday]: {
        /** 旧数据只有轮数、无 token：unknown 桶 billed=0 → cacheHit 应为 null */
        total: { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0, turns: 1 },
        chats: {},
      },
    },
    last: {},
  });
  const u = createUsage({ file });
  u.record({ chatId: 'g1', source: 'chat', model: 'deepseek-chat', usage: u1(400000, 600000, 0, 0) });
  u.record({ chatId: 'r1', source: 'review', model: 'deepseek-chat', usage: u1(200000, 800000, 0, 0) });
  const s = u.summary({ days: 2, now });
  assert.ok(s.bySource && typeof s.bySource === 'object', 'summary 应含 bySource');
  assert.equal(s.bySource.chat.cacheHit, 60);
  assert.equal(s.bySource.review.cacheHit, 80);
  assert.equal(s.bySource.chat.cost.priced, true);
  assert.equal(s.bySource.chat.cost.yuan, 0.41);
  assert.equal(s.bySource.chat.cost.unpricedTokens, 0);
  assert.equal(s.bySource.review.cost.yuan, 0.22);
  assert.deepEqual(s.bySource.unknown.cost, { yuan: 0, priced: false, unpricedTokens: 0 });
  assert.equal(s.bySource.unknown.cacheHit, null, 'unknown 无计费 token（billed=0）→ null');
  assert.equal(s.total.cost, undefined, 'total.cost 仍为 undefined');
  assert.equal(s.cost.yuan, 0.63, '顶层金额口径不变（chat 0.41 + review 0.22）');
  assert.equal(s.days[1].day, today);
  assert.equal(s.days[1].sources.chat.uncached, 400000);
  assert.deepEqual(s.days[0].sources, {}, '旧数据那天无来源桶');
  for (const k of FIELDS) assert.equal(sumBySource(s, k), s.total[k]);
});

test('10) 空库：bySource 为 {}，days[].sources 均为 {}', () => {
  const { u } = fresh();
  const s = u.summary({ days: 2 });
  assert.ok(s.bySource && typeof s.bySource === 'object', 'summary 应含 bySource');
  assert.deepEqual(s.bySource, {});
  assert.equal(s.days.length, 2);
  for (const d of s.days) assert.deepEqual(d.sources, {});
  assert.equal(s.total.turns, 0);
});
