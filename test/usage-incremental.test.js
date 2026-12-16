// 048：用量账本按天增量落盘（不再每轮重写整本）。
//
// 主线只有一条：**一轮记账的写盘量不能随历史天数增长**。所以第 1 条真的去量字节，
// 而不是"看着像增量"就签字。其余几条锁住拆文件本身新引入的失败面：
// 只写当天、重启不重复计也不丢历史、迁移幂等、坏日文件不炸面板、裁剪、写顺序。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { createUsage } from '../src/usage.js';

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'roost-usage-inc-'));

/** 本地日历天的 `YYYY-MM-DD`（`summary()` / `record()` 都按本地日算） */
function localDay(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const usageFileOf = (dir) => path.join(dir, 'usage.json');
const daysDirOf = (dir) => path.join(dir, 'usage', 'days');
const dayFileOf = (dir, day) => path.join(daysDirOf(dir), `${day}.json`);
const lastFileOf = (dir) => path.join(dir, 'usage', 'last.json');
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

const u1 = (uncached = 100, cacheRead = 900, cacheWrite = 0, output = 50) => ({ uncached, cacheRead, cacheWrite, output });

/**
 * 仿真实形状造一天：total / chats / personas / models 四层都有。
 * 大小按现网量级来（8 个会话 × 2 个模型 × 2 档），不然「1 天 vs 365 天」量不出差距。
 */
function bucketOf(i) {
  const chats = {};
  for (let c = 0; c < 8; c++) {
    chats[`group-${(i * 7 + c) % 23}`] = {
      uncached: 9000 + c * 111, cacheRead: 41000 + c * 97, cacheWrite: 700, output: 640, turns: 9,
    };
  }
  const total = { uncached: 72000, cacheRead: 328000, cacheWrite: 5600, output: 5120, turns: 72 };
  const models = {};
  for (const m of ['deepseek-flash', 'deepseek-pro']) {
    models[m] = { idle: { ...total }, peak: { ...total, uncached: 1000 } };
  }
  return {
    total, chats, models,
    personas: { lazycat: { uncached: 1200, cacheRead: 8800, cacheWrite: 0, output: 210, turns: 2 } },
  };
}

/**
 * 造一本 N 天的**旧格式**账本（升级前的单文件 `usage.json`），返回日期列表（旧→新）。
 *
 * 为什么种旧格式而不是新布局：用户手里就是这一份单文件，这才是 048 要处理的
 * 真实起点，也是「修前必红」唯一能量出差距的地方——拿新布局去种，旧实现整个
 * 读不到，它会写一个空账本，"1 天 vs 365 天"就变成两边都只有几百字节的假绿。
 */
function seedLedger(dir, n, now = Date.now()) {
  const days = {};
  const list = [];
  for (let i = n - 1; i >= 0; i--) {
    const day = localDay(now - i * 86400000);
    list.push(day);
    days[day] = bucketOf(i);
  }
  fs.writeFileSync(usageFileOf(dir), JSON.stringify({ version: 2, days, last: {} }, null, 2), 'utf8');
  return list;
}

/** 强制走一次迁移（新实现的首个 load 会做），让日文件先落到盘上 */
function migrateNow(dir, extra = {}) {
  createUsage({ file: usageFileOf(dir), ...extra }).summary({ days: 1 });
}

/**
 * 量一轮 `record()` 的真实写盘量：对 `fs.writeFileSync` 打桩计数。
 *
 * 计数点在 `atomic.ts` 的 tmp 写入上——`writeJsonAtomic` 最终就是一次
 * `writeFileSync(tmp, 序列化后的整份内容)`，所以这里拿到的字节数就是
 * **真正落盘的字节数**，不是"文件大小变了多少"那种间接值。
 */
function measureRound(dir) {
  const u = createUsage({ file: usageFileOf(dir) });
  u.summary({ days: 1 }); // 预热：把 load / 建索引 / 迁移都排除在测量之外
  const orig = fs.writeFileSync;
  const parts = [];
  fs.writeFileSync = function (f, data, ...rest) {
    parts.push({ file: path.basename(String(f)), bytes: Buffer.byteLength(String(data)) });
    return orig.call(fs, f, data, ...rest);
  };
  const t0 = process.hrtime.bigint();
  try {
    u.record({ chatId: 'g1', usage: u1(1000, 2000, 300, 400) });
  } finally {
    fs.writeFileSync = orig;
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { bytes: parts.reduce((s, p) => s + p.bytes, 0), parts, ms, n: parts.length };
}

/** 目录里所有日文件的「内容哈希 + mtime」快照 */
function snapshotDays(dir, days) {
  const out = {};
  for (const d of days) {
    const f = dayFileOf(dir, d);
    const buf = fs.readFileSync(f);
    out[d] = {
      hash: createHash('sha256').update(buf).digest('hex'),
      mtimeMs: fs.statSync(f).mtimeMs,
    };
  }
  return out;
}

/* ---------------- 1. 主线：写入量与历史天数无关 ---------------- */

test('1) 一轮的写盘量与历史天数无关：1 天 vs 365 天都 < 32 KB 且相差 ≤ 3 倍', () => {
  const oneDir = mkTmp();
  const manyDir = mkTmp();
  seedLedger(oneDir, 1);
  seedLedger(manyDir, 365);

  const one = measureRound(oneDir);
  const many = measureRound(manyDir);

  console.log(`[048] 1 天账本：一轮写 ${one.bytes} B（${one.parts.map((p) => `${p.file}=${p.bytes}B`).join(' + ')}），${one.ms.toFixed(2)} ms`);
  console.log(`[048] 365 天账本：一轮写 ${many.bytes} B（${many.parts.map((p) => `${p.file}=${p.bytes}B`).join(' + ')}），${many.ms.toFixed(2)} ms`);

  assert.equal(one.n > 0 && many.n > 0, true, '必须真写盘（打桩没拦住 = 测了个寂寞）');
  assert.ok(one.bytes < 32 * 1024, `1 天账本一轮应 < 32 KB，实际 ${one.bytes}`);
  assert.ok(many.bytes < 32 * 1024, `365 天账本一轮应 < 32 KB，实际 ${many.bytes}`);
  const ratio = Math.max(one.bytes, many.bytes) / Math.max(1, Math.min(one.bytes, many.bytes));
  assert.ok(ratio <= 3, `两者相差不超过 3 倍，实际 ${ratio.toFixed(2)} 倍`);
});

/* ---------------- 2. 只写当天 ---------------- */

test('2) 只写当天：其它日文件的内容哈希与 mtime 都不变', () => {
  const dir = mkTmp();
  const days = seedLedger(dir, 10);
  const today = localDay();
  const u = createUsage({ file: usageFileOf(dir) });
  u.summary({ days: 1 }); // 先把索引建好，测量只覆盖 record()

  const before = snapshotDays(dir, days);
  assert.equal(u.record({ chatId: 'g1', usage: u1(1000) }), true);
  const after = snapshotDays(dir, days);

  for (const d of days) {
    if (d === today) continue;
    assert.equal(after[d].hash, before[d].hash, `${d} 的内容不应被这一轮碰到`);
    assert.equal(after[d].mtimeMs, before[d].mtimeMs, `${d} 的 mtime 不应变（说明没重写过）`);
  }
  assert.notEqual(after[today].hash, before[today].hash, '当天那一份必须变——否则测的是「什么都没写」');
});

/* ---------------- 3/4. 重启：不重复计、不丢历史 ---------------- */

test('3) 重启不重复计：同一份盘、同一会话的累计读数再记一次，当日桶不增长', () => {
  const dir = mkTmp();
  const file = usageFileOf(dir);
  const u = createUsage({ file });
  u.record({ chatId: 'g1', usage: u1(100, 900, 0, 50) });

  const again = createUsage({ file });
  assert.equal(again.record({ chatId: 'g1', usage: u1(100, 900, 0, 50) }), false, '累计没动 = 没有增量，不该记');
  const s = again.summary({ days: 1 });
  assert.equal(s.total.uncached, 100, '不能把 100 再记一遍');
  assert.equal(s.total.turns, 1);
});

test('4) 重启不丢历史：新实例读到与旧实例一致的 365 天总量', () => {
  const dir = mkTmp();
  const file = usageFileOf(dir);
  const u = createUsage({ file });
  const base = new Date('2026-09-10T12:00:00').getTime();
  u.record({ chatId: 'g1', at: base, usage: u1(100, 0, 0, 0) });
  u.record({ chatId: 'g1', at: base + 86400000, usage: u1(300, 0, 0, 0) });
  u.record({ chatId: 'g2', at: base + 2 * 86400000, usage: u1(500, 0, 0, 0) });
  const old = u.summary({ days: 365, now: base + 2 * 86400000 });

  const again = createUsage({ file });
  const fresh = again.summary({ days: 365, now: base + 2 * 86400000 });
  assert.deepEqual(fresh.total, old.total, '总量必须一致（拆文件不能把历史弄丢）');
  assert.deepEqual(fresh.chats, old.chats);
  assert.deepEqual(fresh.days.map((d) => d.day), old.days.map((d) => d.day));
  assert.equal(fresh.total.uncached, 800, '100 + 200（g1 跨天增量）+ 500（g2 首记全量）');
});

/* ---------------- 5. 迁移 ---------------- */

test('5) 迁移：旧 usage.json → 日文件 + last.json，原件改名留档且内容一字不差；再启动不再迁', () => {
  const dir = mkTmp();
  const d1 = '2026-12-11';
  const d2 = '2026-12-12';
  const legacy = {
    version: 2,
    days: {
      [d1]: { total: { uncached: 111, cacheRead: 222, cacheWrite: 0, output: 33, turns: 3 }, chats: { g1: { uncached: 111, cacheRead: 222, cacheWrite: 0, output: 33, turns: 3 } } },
      [d2]: { total: { uncached: 444, cacheRead: 0, cacheWrite: 0, output: 55, turns: 1 }, chats: {} },
    },
    last: { g1: { uncached: 111, cacheRead: 222, cacheWrite: 0, output: 33 } },
  };
  fs.writeFileSync(usageFileOf(dir), JSON.stringify(legacy, null, 2), 'utf8');
  const original = fs.readFileSync(usageFileOf(dir), 'utf8');

  const u = createUsage({ file: usageFileOf(dir) });
  const s = u.summary({ days: 365, now: new Date('2026-12-12T20:00:00').getTime() });
  assert.equal(s.total.uncached, 555, '迁移后历史照常进汇总');
  assert.equal(s.total.turns, 4);

  const names = fs.readdirSync(daysDirOf(dir)).sort();
  assert.deepEqual(names, [`${d1}.json`, `${d2}.json`], '两天各一份日文件');
  assert.equal(readJson(dayFileOf(dir, d1)).total.uncached, 111);
  assert.equal(readJson(dayFileOf(dir, d2)).total.uncached, 444);
  assert.deepEqual(readJson(lastFileOf(dir)).g1, { uncached: 111, cacheRead: 222, cacheWrite: 0, output: 33 }, 'last 单独一份');

  const migrated = fs.readdirSync(dir).filter((n) => n.startsWith('usage.json.migrated-'));
  assert.equal(migrated.length, 1, '旧账本改名留档，而不是删掉');
  assert.equal(fs.readFileSync(path.join(dir, migrated[0]), 'utf8'), original, '原件的字节必须一字不差');
  /**
   * **原件必须搬走**，不是「另存一份、原文件留在原地」。
   * 留在原地的话，下次启动照样能看到「旧账本还在」，等于每次开机都迁一遍——
   * 幂等全靠这一条。只数 `.migrated-` 的**个数**抓不住「每次覆盖同名副本」的写法
   * （两次启动常落在同一秒，戳一样），所以这里直接盯旧文件还在不在。
   */
  assert.equal(fs.existsSync(usageFileOf(dir)), false, '旧账本必须被搬走，不能留在原地');

  // 再启动一次：旧文件已经不在了，绝不能再迁一遍
  const beforeAgain = snapshotDays(dir, [d1, d2]);
  const lastBefore = fs.readFileSync(lastFileOf(dir), 'utf8');
  const again = createUsage({ file: usageFileOf(dir) });
  again.summary({ days: 365, now: new Date('2026-12-12T20:00:00').getTime() });
  const twice = fs.readdirSync(dir).filter((n) => n.startsWith('usage.json.migrated-'));
  assert.equal(twice.length, 1, '第二次启动不得再产生 .migrated- 副本');
  assert.deepEqual(snapshotDays(dir, [d1, d2]), beforeAgain, '第二次启动不得重写日文件（说明没重迁）');
  assert.equal(fs.readFileSync(lastFileOf(dir), 'utf8'), lastBefore, 'last.json 也不该被重写');
});

/* ---------------- 6. 坏日文件 ---------------- */

test('6) 坏日文件：该天按空返回、留 corrupt 副本、其它天照常，summary 不抛', () => {
  const dir = mkTmp();
  const days = seedLedger(dir, 3);
  migrateNow(dir); // 先迁成日文件（真实故障形态：某一天的日文件被别的插件写成记录数组）
  const bad = days[1];
  fs.writeFileSync(dayFileOf(dir, bad), JSON.stringify([{ at: 1, module: '别的插件', in: 100 }]), 'utf8');
  const warns = [];
  const u = createUsage({ file: usageFileOf(dir), log: (m) => warns.push(m) });

  const s = u.summary({ days: 3 });
  assert.equal(s.days.length, 3, '三格都在（图表不能少柱子）');
  const byDay = Object.fromEntries(s.days.map((d) => [d.day, d]));
  assert.equal(byDay[bad].uncached, 0, '认不出的那天按 0 算，不猜口径');
  assert.ok(byDay[days[2]].uncached > 0, '其它天必须照常读到');
  assert.equal(s.total.uncached, byDay[days[0]].uncached + byDay[days[2]].uncached, '坏天按 0 计，不污染总量');

  const copies = fs.readdirSync(daysDirOf(dir)).filter((n) => n.startsWith(`${bad}.json.corrupt-`));
  assert.equal(copies.length, 1, '临丢弃前必须留一份原文副本');
  assert.ok(Array.isArray(readJson(path.join(daysDirOf(dir), copies[0]))), '副本里是原始畸形数据');
  assert.ok(warns.some((m) => m.includes('跳过')), '要留一条 warn，不能静默丢数据');

  // 再汇总一次不该再复制一份（一个进程一天最多留一份）
  u.summary({ days: 3 });
  assert.equal(fs.readdirSync(daysDirOf(dir)).filter((n) => n.includes('.corrupt-')).length, 1);
});

/* ---------------- 7. 裁剪 ---------------- */

test('7) 裁剪：keepDays=5 时写一轮，盘上只剩最新 5 个日文件', () => {
  const dir = mkTmp();
  const days = seedLedger(dir, 8);
  const u = createUsage({ file: usageFileOf(dir), keepDays: 5 });
  u.record({ chatId: 'g1', usage: u1(1000) });

  const left = fs.readdirSync(daysDirOf(dir)).filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort();
  assert.deepEqual(left, days.slice(-5).map((d) => `${d}.json`), '只留最新 5 天');
  // 索引也要跟着裁：被删掉的天不能再被 summary 读到
  const s = u.summary({ days: 8 });
  assert.equal(s.total.turns, 5 * 72 + 1, '旧三天的轮数不再计入（5 天 × 72 轮 + 本轮 1）');
});

/* ---------------- 8. 写顺序 ---------------- */

test('8) 写顺序：第二次写（日文件）失败时，last 已是新值、日文件还是旧值 —— 宁可少记不多记', () => {
  const dir = mkTmp();
  const file = usageFileOf(dir);
  const today = localDay();
  const u = createUsage({ file });
  u.record({ chatId: 'g1', usage: u1(100) }); // 盘上已有：日文件 100，last 100

  const orig = fs.writeFileSync;
  let n = 0;
  fs.writeFileSync = function (f, data, ...rest) {
    n += 1;
    if (n === 2) throw new Error('模拟写到一半进程被杀');
    return orig.call(fs, f, data, ...rest);
  };
  const warns = [];
  const killed = createUsage({ file, log: (m) => warns.push(m) });
  let ret;
  try {
    ret = killed.record({ chatId: 'g1', usage: u1(150, 900, 0, 50) });
  } finally {
    fs.writeFileSync = orig;
  }
  assert.equal(n, 2, '必须是「先 last 再 day」，共两次写');
  assert.equal(ret, true, '内存里这一轮是记上了的');
  assert.equal(readJson(lastFileOf(dir)).g1.uncached, 150, 'last 先落盘：已是新读数');
  assert.equal(readJson(dayFileOf(dir, today)).total.uncached, 100, '日文件仍是旧值：这一轮数字丢了');
  assert.ok(warns.some((m) => m.includes('落盘失败')), '落盘失败要留日志');
});

/* ---------------- 9. _reset ---------------- */

test('9) _reset() 之后重新记录：从盘上重新加载，既不重复挂载也不丢', () => {
  const dir = mkTmp();
  const file = usageFileOf(dir);
  const u = createUsage({ file });
  u.record({ chatId: 'g1', usage: u1(500) });
  u.record({ chatId: 'g2', usage: u1(700) });
  assert.equal(u.summary({ days: 1 }).total.uncached, 1200);

  u._reset();
  assert.equal(u.summary({ days: 1 }).total.uncached, 1200, '重新加载后数据还在，且没有翻倍');
  // 读数也要重新读回来：否则重启后的第一次记录会把会话累计再记一遍
  assert.equal(u.record({ chatId: 'g1', usage: u1(500) }), false, '累计没动 = 无增量');
  assert.equal(u.summary({ days: 1 }).total.uncached, 1200);
  // 再往上涨才有增量
  assert.equal(u.record({ chatId: 'g1', usage: u1(520) }), true);
  assert.equal(u.summary({ days: 1 }).total.uncached, 1220);
});

/* ---------------- 10/11. 088-1 来源维度：带 sources 落盘仍受控 ---------------- */

test('10) 带 sources/sourceExts 的一轮：写盘量仍 < 32 KB，只写当天，裁剪保留来源', () => {
  const manyDir = mkTmp();
  seedLedger(manyDir, 365);
  const many = measureRound(manyDir); // 不传 source 也写 sources.chat（缺省按 chat）
  console.log(`[088-1] 365 天账本带 sources 一轮写 ${many.bytes} B（${many.parts.map((p) => `${p.file}=${p.bytes}B`).join(' + ')}）`);
  assert.ok(many.bytes < 32 * 1024, `带 sources 一轮应 < 32 KB，实际 ${many.bytes}`);
  const todaySaved = readJson(dayFileOf(manyDir, localDay()));
  assert.ok(todaySaved.sources && todaySaved.sources.chat, '当天日文件应带 sources.chat');
  assert.equal(todaySaved.sources.chat.total.uncached, 1000);

  // 只写当天：其它日文件哈希/mtime 不变，且写的是带来源的当天
  const dir = mkTmp();
  const days = seedLedger(dir, 10);
  const u = createUsage({ file: usageFileOf(dir) });
  u.summary({ days: 1 });
  const before = snapshotDays(dir, days);
  assert.equal(u.record({ chatId: 'r1', source: 'review', extId: 'ext-a', model: 'deepseek-chat', usage: u1(200) }), true);
  const after = snapshotDays(dir, days);
  for (const d of days) {
    if (d === localDay()) continue;
    assert.equal(after[d].hash, before[d].hash, `${d} 内容不应变`);
    assert.equal(after[d].mtimeMs, before[d].mtimeMs, `${d} mtime 不应变`);
  }
  const saved = readJson(dayFileOf(dir, localDay()));
  assert.equal(saved.sources.review.total.uncached, 200);
  assert.equal(saved.sourceExts['ext-a'].uncached, 200);
  assert.equal(saved.chats.r1, undefined, 'review 不进 chats');

  // 裁剪保留 sources
  const cutDir = mkTmp();
  seedLedger(cutDir, 8);
  const cut = createUsage({ file: usageFileOf(cutDir), keepDays: 5 });
  cut.record({ chatId: 'g1', source: 'system', usage: u1(100) });
  const left = fs.readdirSync(daysDirOf(cutDir)).filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort();
  assert.equal(left.length, 5, '只留最新 5 天');
  const s = cut.summary({ days: 8 });
  assert.ok(s.bySource && s.bySource.system, '裁剪后来源仍在');
  assert.equal(s.bySource.system.uncached, 100);
});

test('11) 旧格式日文件汇总归 unknown（不迁移不猜来源）', () => {
  const dir = mkTmp();
  seedLedger(dir, 3);
  migrateNow(dir);
  const u = createUsage({ file: usageFileOf(dir) });
  const s = u.summary({ days: 3 });
  assert.ok(s.bySource && typeof s.bySource === 'object', 'summary 应含 bySource');
  assert.deepEqual(Object.keys(s.bySource), ['unknown']);
  for (const k of ['uncached', 'cacheRead', 'cacheWrite', 'output', 'turns']) {
    assert.equal(s.bySource.unknown[k], s.total[k], `unknown.${k} === total.${k}`);
  }
});
