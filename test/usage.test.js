// 用量记账的单测。
//
// 这块最容易错的是「把累计读数当增量」——数字会指数膨胀，而面板上看起来
// 只是"有点高"，没人会怀疑。所以每条断言都在盯**差值**。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createUsage } from '../src/usage.js';

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roost-usage-'));
  return { dir, file: path.join(dir, 'usage.json'), u: createUsage({ file: path.join(dir, 'usage.json') }) };
}

const u1 = (uncached = 100, cacheRead = 900, cacheWrite = 0, output = 50) => ({ uncached, cacheRead, cacheWrite, output });

test('增量：第二次只记差值，不是把累计值再加一遍', () => {
  const { u } = fresh();
  u.record({ chatId: 'g1', usage: u1(100) });
  u.record({ chatId: 'g1', usage: u1(160) });
  const s = u.summary({ days: 1 });
  assert.equal(s.total.uncached, 160, '累计 100 + 增量 60');
  assert.equal(s.total.turns, 2);
});

test('压缩后累计归零：这一轮按全量记，不能变负', () => {
  const { u } = fresh();
  u.record({ chatId: 'g1', usage: u1(1000) });
  // 换了会话，累计从 0 重新开始
  u.record({ chatId: 'g1', usage: u1(30) });
  const s = u.summary({ days: 1 });
  assert.equal(s.total.uncached, 1030, '1000 + 30');
  assert.ok(s.total.uncached > 0);
});

test('读数全 0 时不记账（还没回报过 usage）', () => {
  const { u } = fresh();
  assert.equal(u.record({ chatId: 'g1', usage: u1(0, 0, 0, 0) }), false);
  assert.equal(u.summary({ days: 1 }).total.turns, 0);
});

test('按天分桶：按日历天补齐，没数据的天补零', () => {
  const { u } = fresh();
  const d1 = new Date('2026-10-30T10:00:00').getTime();
  const d2 = new Date('2026-10-31T10:00:00').getTime();
  u.record({ chatId: 'g1', at: d1, usage: u1(100) });
  u.record({ chatId: 'g1', at: d2, usage: u1(200) }); // 跨天：读数没归零，按增量 100

  const s = u.summary({ days: 7, now: d2 });
  assert.equal(s.days.length, 7, '固定 7 个日历天，不是"7 个有数据的天"');
  assert.equal(s.days.at(-1).day, '2026-10-31');
  const byDay = Object.fromEntries(s.days.map((d) => [d.day, d]));
  assert.equal(byDay['2026-10-30'].uncached, 100);
  assert.equal(byDay['2026-10-31'].uncached, 100);
  assert.equal(byDay['2026-10-29'].uncached, 0, '空白的天补零');
});

test('重启后不重复计数：读数要落盘', () => {
  const { file, u } = fresh();
  u.record({ chatId: 'g1', usage: u1(100) });
  // 模拟重启：同一个文件新实例，会话累计继续往上走
  const again = createUsage({ file });
  again.record({ chatId: 'g1', usage: u1(150) });
  assert.equal(again.summary({ days: 1 }).total.uncached, 150, '不能把 100 再记一遍');
});

test('读数没动 = 这一轮没调模型，不计轮数', () => {
  const { u } = fresh();
  u.record({ chatId: 'g1', usage: u1(100) });
  assert.equal(u.record({ chatId: 'g1', usage: u1(100) }), false);
  assert.equal(u.summary({ days: 1 }).total.turns, 1);
});

test('按会话汇总：谁最费一眼看出来', () => {
  const { u } = fresh();
  u.record({ chatId: 'small', usage: u1(100) });
  u.record({ chatId: 'big', usage: u1(5000) });
  const s = u.summary({ days: 1 });
  assert.equal(s.chats.big.uncached, 5000);
  assert.equal(s.chats.small.uncached, 100);
  assert.ok(s.chats.big.uncached > s.chats.small.uncached, '按 token 比大小');
});

test('命中率：三个计费桶之和做分母（和 compact 同一口径）', () => {
  const { u } = fresh();
  u.record({ chatId: 'g1', usage: u1(100, 900, 0) });
  const s = u.summary({ days: 1 });
  assert.equal(s.total.cacheHit, 90);
});

test('落盘后重新加载还在', () => {
  const { file, u } = fresh();
  u.record({ chatId: 'g1', usage: u1(123) });
  const again = createUsage({ file });
  assert.equal(again.summary({ days: 1 }).total.uncached, 123);
});

/* ---------------- 畸形天桶：宁可少一段历史，也不能整页 500 ---------------- */

/** 本地日历天的 `YYYY-MM-DD`（`summary()` 也是按本地日算的） */
function localDay(ts = Date.now()) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function withRaw(raw) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roost-usage-'));
  const file = path.join(dir, 'usage.json');
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8');
  const warns = [];
  const u = createUsage({ file, log: (m) => warns.push(m) });
  return { u, warns, file };
}

/**
 * 048：日文件路径。内容就是原来的 `days[那天]`，所以读出来的对象少一层
 * `.days[day]` —— 换的是读取位置，不是判断条件。
 */
function dayFile(file, day = localDay()) {
  return path.join(path.dirname(file), 'usage', 'days', `${day}.json`);
}

test('天桶是记录数组（别的插件的格式）：跳过该天，summary 不抛', () => {
  // 2026-11-29 真机：aurabot 把 days[日期] 写成 [{at, module, in, out}]，
  // summary() 取 b.total['uncached'] 直接 TypeError，/status 整页 500。
  const day = localDay();
  const { u, warns } = withRaw({
    version: 2,
    days: { [day]: [{ at: Date.now(), module: '刷抖音（后台）', in: 100, out: 10 }] },
  });
  const s = u.summary({ days: 1 });
  assert.equal(s.days.length, 1, '今天这一格仍要出现（图表不能少一根柱子）');
  assert.equal(s.total.uncached, 0, '不认识的数据按 0 算，不猜口径');
  assert.equal(s.total.turns, 0);
  assert.ok(warns.some((m) => m.includes('跳过')), '应留下一条 warn，不能静默丢数据');
});

test('天桶缺 total：同样跳过，不抛', () => {
  const day = localDay();
  const { u } = withRaw({ days: { [day]: { chats: { g1: { uncached: 10 } } } } });
  assert.equal(u.summary({ days: 1 }).total.uncached, 0);
});

test('桶里是字符串数字：归一成 number，不能变字符串拼接', () => {
  const day = localDay();
  const { u } = withRaw({
    days: { [day]: { total: { uncached: '100', cacheRead: '0', cacheWrite: '0', output: '5', turns: '1' }, chats: {} } },
  });
  const s = u.summary({ days: 1 });
  assert.equal(typeof s.total.uncached, 'number');
  assert.equal(s.total.uncached, 100);
  assert.equal(s.total.output, 5);
});

test('坏数据被清洗后重新落盘，日文件里不再有数组天桶', () => {
  const day = localDay();
  const { u, file } = withRaw({ days: { [day]: [{ at: Date.now() }] } });
  u.record({ chatId: 'g1', usage: u1(10) });
  /** 048：读当日文件（内容 = 原来的 days[day]），"数组必须被写回成干净对象"这条不变 */
  const saved = JSON.parse(fs.readFileSync(dayFile(file, day), 'utf8'));
  assert.equal(Array.isArray(saved), false, '数组会被写回成干净对象');
  assert.equal(saved.total.uncached, 10);
});

test('丢弃畸形天桶之前，先把原文件备份一份（048：迁移改名留档，原件内容一字不改）', () => {
  // 硬转口径不同的数据会把金额算错，所以不读；但直接扔掉就找不回来了。
  // 048 之后这条纪律更保守：整个旧账本**无条件**改名留档，畸形那几天原样躺在里面。
  const day = localDay();
  const { u, file } = withRaw({ days: { [day]: [{ at: Date.now(), module: '别的插件', in: 100 }] } });
  const dir = path.dirname(file);
  u.summary({ days: 1 }); // 触发 load → 迁移
  const backups = fs.readdirSync(dir).filter((n) => n.startsWith('usage.json.migrated-'));
  assert.equal(backups.length, 1, '应留一份原始副本');
  const raw = JSON.parse(fs.readFileSync(path.join(dir, backups[0]), 'utf8'));
  assert.ok(Array.isArray(raw.days[day]), '副本里是原始畸形数据，不能被清洗过');
});

test('正常数据不会产生备份文件', () => {
  const day = localDay();
  const { u, file } = withRaw({
    days: { [day]: { total: { uncached: 5, cacheRead: 0, cacheWrite: 0, output: 0, turns: 1 }, chats: {} } },
  });
  u.summary({ days: 1 });
  const backups = fs.readdirSync(path.dirname(file)).filter((n) => n.includes('.corrupt-'));
  assert.equal(backups.length, 0);
});

test('人格分桶：重启后再次记账，personas 累计值不被清洗掉', () => {
  // 2026-11-29 复核：sanitizeDays 重建天桶时漏带 personas，重启后第一次
  // save 就把人格用量洗成「只剩这次增量」。这里盯**磁盘上**的累计值
  // （048：磁盘上那份 = 当日文件 `usage/days/<天>.json`）。
  const { u, file } = fresh();
  u.record({ chatId: 'g1', personaId: 'p1', usage: u1(100, 0, 0, 50) });
  const again = createUsage({ file });
  again.record({ chatId: 'g1', personaId: 'p1', usage: u1(150, 0, 0, 70) });
  const saved = JSON.parse(fs.readFileSync(dayFile(file), 'utf8'));
  assert.deepEqual(saved.personas.p1,
    { uncached: 150, cacheRead: 0, cacheWrite: 0, output: 70, turns: 2 },
    '人格桶应是累计值，不是重启后的单次增量');
});

test('人格分桶：畸形 personas 项按 chats 同款清洗，不污染正常项', () => {
  const day = localDay();
  const { u, file } = withRaw({
    days: { [day]: {
      total: { uncached: 5, cacheRead: 0, cacheWrite: 0, output: 0, turns: 1 },
      chats: {},
      personas: { p1: { uncached: 9, turns: 1 }, bad: [1, 2, 3], nil: null },
    } },
  });
  u.summary({ days: 1 }); // 触发 load + 写回
  u.record({ chatId: 'g1', usage: u1(1) }); // 触发 save
  const ps = JSON.parse(fs.readFileSync(dayFile(file, day), 'utf8')).personas;
  assert.equal(ps.p1.uncached, 9, '正常人格桶保留');
  assert.equal(ps.bad, undefined, '数组项被丢掉');
  assert.equal(ps.nil, undefined, '空值项被丢掉');
});
