// 044 · 好感度衰减（`affinity.decay`）的验收测试。
//
// 四件事各自一条用例，全部围绕「同一份盘、不同时间点」：
//   T4 关着是纯 no-op（不写盘、不动 decayedAt）；开了 31 天掉 step，到 floor 停住；
//   T5 幂等——同一天跑两次只掉一次，**重启（新实例读同一份盘）后仍只掉一次**；
//   T6 衰减不改 `lastAt`（它决定 200 人淘汰顺序，动它等于换一批人被挤掉）；
//   T7 `tiers` 按 min 从高到低命中第一条；`rules` 空/非法回退 `linear` 且日志有说明。
//
// 模块用动态 import：基线树里 `decayTick` 还没有，取到 `undefined` 时用例红在
// 「接口不存在」，而不是整份文件链不上。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DAY = 86_400_000;

async function loadAffinity() {
  try {
    return await import('../src/affinity.js');
  } catch {
    return null;
  }
}

function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-affinity-decay-'));
  return { file: join(dir, 'affinity.json'), dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const diskOf = (file) => JSON.parse(readFileSync(file, 'utf8'));

/** 默认开、衰减关的配置；用例里按需改 */
const baseCfg = (decay = {}) => ({ enabled: true, decay: { enabled: false, mode: 'linear', idleDays: 30, step: 1, floor: 30, rules: [], ...decay } });

/* ================================================================== */
/* T4 开关与幅度                                                        */
/* ================================================================== */

test('T4 衰减关：decayTick 不写盘也不动 decayedAt；开：31 天掉 step，到 floor 停住', async () => {
  const m = await loadAffinity();
  assert.ok(m, 'src/affinity.js 不存在');
  assert.ok(typeof m.createAffinity === 'function', 'affinity 实例要存在');

  const t = tempFile();
  let clock = 1_700_000_000_000;
  try {
    const cfg = baseCfg();
    const a = m.createAffinity({ file: t.file, now: () => clock, log: () => {}, cfgOf: () => cfg });
    assert.ok(typeof a.decayTick === 'function', '实例要暴露 decayTick（定时器里现读开关，不许动态建/删定时器）');

    a.nudge('u1', -20, '说话冲', 'g1'); // 60 → 40
    assert.equal(a.get('u1').score, 40);

    /** 关着：纯 no-op */
    const before = readFileSync(t.file, 'utf8');
    clock += 31 * DAY;
    const r0 = a.decayTick();
    assert.equal(r0.changed, 0, '关着不掉分');
    assert.equal(readFileSync(t.file, 'utf8'), before, '关着不写盘（连 decayedAt 都不动）');
    assert.equal(diskOf(t.file).decayedAt ?? 0, 0, 'decayedAt 仍是 0');
    assert.equal(a.get('u1').score, 40);

    /** 开着：idle 31 天 → 掉 1 步 */
    cfg.decay.enabled = true;
    const r1 = a.decayTick();
    assert.equal(r1.changed, 1, 'u1 掉了一档');
    assert.equal(a.get('u1').score, 39, '超过 idleDays 1 整天 → 掉 step=1');
    assert.equal(diskOf(t.file).people.find((x) => x.key === 'u1').score, 39, '真掉过分才写盘');

    /** 一天一步，掉到 floor 停住，永不穿底 */
    for (let i = 0; i < 20; i++) {
      clock += DAY;
      a.decayTick();
    }
    assert.equal(a.get('u1').score, 30, 'floor=30 停住');
    clock += 100 * DAY;
    assert.equal(a.decayTick().changed, 0, '到底之后再跑什么都不发生');
    assert.equal(a.get('u1').score, 30, '不穿底（负分是「讨厌」，不是「衰减漏了」）');
  } finally {
    t.cleanup();
  }
});

/* ================================================================== */
/* T5 幂等                                                              */
/* ================================================================== */

test('T5 幂等：同一天连跑两次只掉一次；新实例读同一份盘也只掉一次', async () => {
  const m = await loadAffinity();
  assert.ok(m, 'src/affinity.js 不存在');

  const t = tempFile();
  let clock = 1_700_000_000_000;
  try {
    const cfg = baseCfg({ enabled: true });
    const a = m.createAffinity({ file: t.file, now: () => clock, log: () => {}, cfgOf: () => cfg });
    a.nudge('u1', -20, '说话冲', 'g1'); // 40

    clock += 31 * DAY;
    assert.equal(a.decayTick().changed, 1);
    assert.equal(a.get('u1').score, 39);

    /** 同一天第二、三次：整日数没涨，一分都不该再掉 */
    for (let i = 0; i < 3; i++) {
      assert.equal(a.decayTick().changed, 0, `同一天第 ${i + 2} 次不该再扣`);
    }
    assert.equal(a.get('u1').score, 39, '同一天跑多少次都只掉一次');

    /**
     * **重启后仍不双扣**：`decayedAt` 落盘，新实例读同一份盘重算时
     * 能对上「这一档已经扣过了」。
     */
    const b = m.createAffinity({ file: t.file, now: () => clock, log: () => {}, cfgOf: () => cfg });
    assert.equal(b.decayTick().changed, 0, '新实例同一天不该再扣');
    assert.equal(b.get('u1').score, 39);

    /** 再过一天才该继续掉 */
    clock += DAY;
    assert.equal(b.decayTick().changed, 1, '跨过整天边界才继续衰减');
    assert.equal(b.get('u1').score, 38);
  } finally {
    t.cleanup();
  }
});

/* ================================================================== */
/* T6 lastAt 不许被改写                                                 */
/* ================================================================== */

test('T6 衰减不改 lastAt：200 人的淘汰顺序不变', async () => {
  const m = await loadAffinity();
  assert.ok(m, 'src/affinity.js 不存在');

  const t = tempFile();
  let clock = 1_700_000_000_000;
  try {
    const cfg = baseCfg({ enabled: true });
    const a = m.createAffinity({ file: t.file, now: () => clock, log: () => {}, cfgOf: () => cfg });
    a.nudge('old', -20, '很久以前', 'g1');
    const oldAt = a.list().find((x) => x.key === 'old').lastAt;
    clock += 10 * DAY;
    a.nudge('fresh', -20, '刚聊过', 'g1');

    clock += 31 * DAY;
    assert.equal(a.decayTick().changed, 2, '两个人都过期了');
    const rows = a.list();
    const oldRow = rows.find((x) => x.key === 'old');
    assert.equal(oldRow.lastAt, oldAt, 'lastAt 是「最后一次互动」，衰减不是互动');
    assert.equal(diskOf(t.file).people.find((x) => x.key === 'old').lastAt, oldAt, '盘上也不能被改写');
    /** 顺序仍按 lastAt：fresh 在后写、但 lastAt 更晚，所以排前面 */
    assert.equal(rows[0].key, 'fresh', '淘汰顺序（lastAt）不能被衰减打乱');
  } finally {
    t.cleanup();
  }
});

/* ================================================================== */
/* T7 tiers / 非法兜底                                                  */
/* ================================================================== */

test('T7 tiers：按 min 从高到低命中第一条；rules 空或非法回退 linear 并留日志', async () => {
  const m = await loadAffinity();
  assert.ok(m, 'src/affinity.js 不存在');

  const t = tempFile();
  let clock = 1_700_000_000_000;
  const logs = [];
  try {
    /** 「越亲近越宽容」：高分的人 10 天没聊才掉，且掉得慢 */
    const cfg = baseCfg({
      enabled: true,
      mode: 'tiers',
      rules: [
        { min: 0, max: 70, idleDays: 30, step: 1, floor: 30 },
        /**
         * 这一档的 floor 要 **≥ min**：档位是按**当前分**匹配的，
         * floor 落在下一档里等于「掉出本档后换用下一档的规则」——
         * 面板上看着是「掉到 60 就停」，实际会一路掉到下一档的 floor。
         */
        { min: 70, max: 100, idleDays: 10, step: 2, floor: 70 },
      ],
    });
    const a = m.createAffinity({ file: t.file, now: () => clock, log: (s) => logs.push(String(s)), cfgOf: () => cfg });
    a.set('close', 85);
    a.set('far', 45);

    clock += 11 * DAY;
    const r = a.decayTick();
    assert.equal(a.get('close').score, 83, '高分命中 [70,100] 那条：11 天 → 掉 2');
    assert.equal(a.get('far').score, 45, '低分那条要 30 天，11 天还不够');
    assert.equal(r.changed, 1);

    /** 掉到该档 floor（70）停住，且不会掉进下一档 */
    for (let i = 0; i < 40; i++) {
      clock += DAY;
      a.decayTick();
    }
    assert.equal(a.get('close').score, 70, 'tiers 各自的 floor 生效');
    assert.equal(a.get('far').score, 30, '低分那条按自己的 floor=30 停住');

    /** rules 空 → 回退 linear（不是「不衰减」），并在日志里说明 */
    logs.length = 0;
    cfg.decay.rules = [];
    const r2 = a.decayTick();
    assert.equal(r2.mode, 'linear', '返回实际用的模式，面板/日志才说得清');
    assert.ok(logs.some((s) => s.includes('linear')), `回退要留一行说明，实得 ${JSON.stringify(logs)}`);

    /** rules 全是非法项 → 同样按 linear 兜底，不抛 */
    logs.length = 0;
    cfg.decay.rules = [{ min: 'x', max: null, idleDays: 'y' }, null];
    const r3 = a.decayTick();
    assert.equal(r3.mode, 'linear', '非法 tiers 规则不能把功能弄哑');
    assert.ok(logs.some((s) => s.includes('linear')), '同样要留说明');
  } finally {
    t.cleanup();
  }
});
