/**
 * 039 · 1.7 心情历史：`mood.json` 里新增 `history`（三维 + 原因，200 条上限）。
 *
 * 三条硬规则（都是「不这么写就会坏」的）：
 *   · `decay()` **不记历史**——它每个 `get()` 都跑，记进去 200 条一天就满；
 *   · `touched()` 的冷却判断**在记历史之前**——冷却期内连 `updatedAt` 都不动；
 *   · 老文件没有 `history` 键时**不写这个键**——升级不该让 `mood.json` 变字节。
 *
 * 跑法：node --test test/mood-history.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-mood-hist-'));
  process.env.DSH_ROOST_DATA = dir;
  return {
    dir,
    file: () => join(dir, 'mood.json'),
    done: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch { /* Windows 上偶发 ENOTEMPTY，与被测代码无关 */ }
    },
  };
}

const realNow = Date.now;
let offset = 0;
const jump = (ms) => { offset += ms; Date.now = () => realNow() + offset; };
const restoreClock = () => { offset = 0; Date.now = realNow; };

const MIN = 60_000;
const HOUR = 60 * MIN;

/** 盘上有几条历史（基线也能读——没有键就是 0） */
function fileHistoryLen(file) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(raw?.history) ? raw.history.length : 0;
  } catch {
    return 0;
  }
}

/* ---------------- T5 ---------------- */

test('T5 feedback 之后 history() 多一条，字段齐全', async () => {
  const { dir, done } = fresh();
  const { createMood } = await import('../src/mood.js');
  try {
    const m = createMood();
    assert.equal(typeof m.history, 'function', 'history() 不存在（1.7 还没实现）');
    assert.deepEqual(m.history(), [], '新部署没有历史');
    m.feedback('like');
    const h = m.history();
    assert.equal(h.length, 1);
    const row = h[0];
    assert.ok(Number.isFinite(row.at) && row.at > 0, 'at 要有值');
    for (const k of ['valence', 'energy', 'sociability']) {
      assert.ok(Number.isFinite(row[k]), `${k} 要是数字：${row[k]}`);
    }
    assert.equal(row.reason, '被夸了');
    /** 认不出来的反馈不改数值，也不该留历史 */
    m.feedback('随便什么');
    assert.equal(m.history().length, 1, '认不出来的反馈不该记历史');
  } finally {
    done();
  }
});

/* ---------------- T6 ---------------- */

test('T6 touched 冷却期内不追加，冷却期外追加', async () => {
  const { dir, done } = fresh();
  const { createMood } = await import('../src/mood.js');
  try {
    const m = createMood();
    m.touched();
    const base = m.history().length;
    assert.equal(base, 1, '第一次 touched 该记一条');
    /** 冷却期（5 分钟）内连来三条：一条都不该多 */
    m.touched();
    m.touched();
    m.touched();
    assert.equal(m.history().length, base, '冷却期内不该追加历史');
    /** 走出冷却再说话：要追加 */
    jump(6 * MIN);
    m.touched();
    assert.equal(m.history().length, base + 1, '冷却期外要追加一条');
  } finally {
    restoreClock();
    done();
  }
});

/* ---------------- T7 ---------------- */

test('T7 连续 250 次记录只剩 200 条，且保留的是最新的', async () => {
  const { dir, file, done } = fresh();
  const { createMood } = await import('../src/mood.js');
  try {
    const m = createMood();
    for (let i = 0; i < 250; i++) {
      jump(1000);
      m.set({ valence: (i % 20) / 20 });
    }
    const h = m.history();
    assert.equal(h.length, 200, `内存里该只剩 200 条：${h.length}`);
    assert.ok(h[0].at >= h[h.length - 1].at, 'history() 要倒序（新→旧）');
    /** 保留的是最新的：倒序首条 = 盘上升序末条 = 最后一次写入的时间 */
    const raw = JSON.parse(readFileSync(file(), 'utf8'));
    assert.equal(raw.history.length, 200, `盘上也只有 200 条：${raw.history.length}`);
    assert.equal(raw.history[raw.history.length - 1].at, h[0].at, '盘上末条 = 最新那条');
    for (let i = 1; i < raw.history.length; i++) {
      assert.ok(raw.history[i - 1].at <= raw.history[i].at, '盘上按 at 升序');
    }
  } finally {
    restoreClock();
    done();
  }
});

/* ---------------- T8（守卫） ---------------- */

test('T8 老文件（无 history 键）读一遍不写盘，字节不变', async () => {
  const { dir, file, done } = fresh();
  const { createMood } = await import('../src/mood.js');
  try {
    const old = JSON.stringify({
      valence: 0.2, energy: 0.6, sociability: 0.6, updatedAt: realNow(), reasonAt: 0, reason: '',
    });
    writeFileSync(file(), old, 'utf8');
    const m = createMood();
    assert.deepEqual(m.history(), [], '老文件没有历史');
    m.get();
    m.text();
    assert.equal(readFileSync(file(), 'utf8'), old, '没有历史时 mood.json 一个字节都不该变');
  } finally {
    done();
  }
});

/* ---------------- T9（守卫） ---------------- */

test('T9 decay 不产生历史：连调 10 次 get() 盘上还是 0 条', async () => {
  const { dir, file, done } = fresh();
  const { createMood } = await import('../src/mood.js');
  try {
    const m = createMood();
    m.set({ energy: 0.9 });
    const afterSet = fileHistoryLen(file());
    for (let i = 0; i < 10; i++) {
      jump(2 * HOUR);
      m.get();
    }
    assert.equal(fileHistoryLen(file()), afterSet, '衰减不该往历史里写东西');
  } finally {
    restoreClock();
    done();
  }
});

/* ---------------- 清空 ---------------- */

test('T11 clearHistory 清历史但不动当前心情', async () => {
  const { dir, file, done } = fresh();
  const { createMood } = await import('../src/mood.js');
  try {
    const m = createMood();
    m.set({ valence: 0.7 });
    assert.equal(m.history().length, 1);
    const before = m.get();
    m.clearHistory();
    assert.deepEqual(m.history(), []);
    const after = m.get();
    assert.equal(after.valence, before.valence, '当前心情不该被清掉');
    /** 空历史不写键：文件里连 history 都不该有 */
    const raw = JSON.parse(readFileSync(file(), 'utf8'));
    assert.equal(raw.history, undefined, '空历史不该留 history 键');
  } finally {
    done();
  }
});
