// 好感度内核（B1a / 043）的单元测试。
//
// 两件事要分开验：
//   · **数值模型**——`asymptoticFactor` 的三段、`applyDelta` 的「向外才阻尼」，
//     这是从 aurabot v2 逐字抄来的那段，抄错一个接点就等于换了一套手感；
//   · **存储**——独立 `affinity.json`、钳制只写在 `save()`、200 人按 lastAt 淘汰、
//     坏数据降级不抛。
//
// 模块用**动态 import** 取：基线树里 `src/affinity.js` 还不存在，
// 静态 import 会让整份文件加载失败，把「关闭时仍剥离」这类守卫用例一起拖红
// （039 踩过这个坑）。动态 import 拿到 null 就在各自用例里断言失败，
// 红得干净、也不影响别的用例跑。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 基线树上返回 null（模块还没有），断言里用 `assert.ok(mod)` 变成干净的红 */
async function load() {
  try {
    return await import('../src/affinity.js');
  } catch {
    return null;
  }
}

function tempFile(name = 'affinity.json') {
  const dir = mkdtempSync(join(tmpdir(), 'roost-affinity-'));
  return { file: join(dir, name), dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 浮点比较：数值模型里到处是 0.1 的整数倍，别用 === */
const near = (a, b, eps = 1e-9) => Math.abs(Number(a) - Number(b)) <= eps;

test('clampScore：越界截断、保留 1 位小数、非数值回落默认值', async () => {
  const m = await load();
  assert.ok(m, 'src/affinity.js 还不存在（好感度内核未实现）');

  assert.equal(m.clampScore(200), 100, '上界夹到 100');
  assert.equal(m.clampScore(-200), -100, '下界夹到 -100');
  assert.equal(m.clampScore(61.26), 61.3, '保留 1 位小数');
  assert.equal(m.clampScore(60), 60);
  assert.equal(m.clampScore('72.5'), 72.5, '数字字符串照收');
  assert.equal(m.clampScore(NaN), m.AFFINITY_DEFAULT, 'NaN 回落默认值');
  assert.equal(m.clampScore('abc'), m.AFFINITY_DEFAULT);
  assert.equal(m.clampScore(undefined), m.AFFINITY_DEFAULT);
  assert.equal(m.clampScore(null, 30), 30, '自定义 fallback');
});

test('asymptoticFactor：三段 + 70 / 90 两个接点', async () => {
  const m = await load();
  assert.ok(m, 'src/affinity.js 还不存在');

  // 第一段：<= 70 不阻尼
  assert.equal(m.asymptoticFactor(0), 1);
  assert.equal(m.asymptoticFactor(70), 1, '70 是接点，仍为 1');
  // 第二段：70~90 线性降到 0.25
  assert.ok(near(m.asymptoticFactor(80), 0.625), `80 应为 0.625，实得 ${m.asymptoticFactor(80)}`);
  assert.ok(near(m.asymptoticFactor(71), 0.9625), '71 = 1 - 0.75*(1/20)');
  assert.ok(near(m.asymptoticFactor(89.9), 0.25375), '89.9 贴近 0.25 但还没到');
  // 第三段：>= 90 幂函数
  assert.ok(near(m.asymptoticFactor(90), 0.25), '90 是接点，与第二段末端连续');
  assert.ok(near(m.asymptoticFactor(95), 0.25 * Math.pow(0.5, 1.6)), '95 = 0.25*((100-95)/10)^1.6');
  assert.equal(m.asymptoticFactor(100), 0, '顶格时完全推不动');
});

test('applyDelta：向外阻尼、向内不阻尼、大 delta 走多步', async () => {
  const m = await load();
  assert.ok(m, 'src/affinity.js 还不存在');

  const up = m.applyDelta(60, 3);
  assert.equal(up.from, 60);
  assert.equal(up.to, 63, '中间区段一步一分，不打折');
  assert.equal(up.delta, 3);
  assert.equal(up.rawDelta, 3);

  // 95 往上推 15：每步都按当前分位算阻尼，实际涨不到 1.5
  const damped = m.applyDelta(95, 15);
  assert.equal(damped.from, 95);
  assert.ok(damped.delta > 0, '还是涨了，只是涨得很少');
  assert.ok(damped.delta <= 1.5, `95 往上推 15 应 <= 1.5，实得 ${damped.delta}`);
  assert.equal(damped.rawDelta, 15, 'rawDelta 原样保留，面板要显示「模型想推 15」');

  // 95 往下降 15：v2 的规则是「向外才阻尼」，往中间走不阻尼
  const down = m.applyDelta(95, -15);
  assert.equal(down.to, 80, '往中间回落不阻尼，一次降满 15');
  assert.equal(down.delta, -15);

  // 负区对称：-95 继续往下推要阻尼，往回收不阻尼
  const negOut = m.applyDelta(-95, -15);
  assert.ok(negOut.delta >= -1.5, `-95 继续往下推应 >= -1.5，实得 ${negOut.delta}`);
  const negIn = m.applyDelta(-95, 15);
  assert.equal(negIn.to, -80, '负区往中间走同样不阻尼');

  // 0 与非法输入
  assert.deepEqual(
    { ...m.applyDelta(50, 0) },
    { from: 50, to: 50, delta: 0, rawDelta: 0 },
  );
  assert.equal(m.applyDelta(50, 'x').delta, 0, '非数值 delta 不动分');

  // 大 delta 走多步：一步一分，不是一次到位
  const big = m.applyDelta(0, 30);
  assert.equal(big.to, 30, '0 起步全程不阻尼，30 分走 30 步正好到 30');
});

test('labelOf：九档边界（90/75/55/30/0/-30/-70/-90）', async () => {
  const m = await load();
  assert.ok(m, 'src/affinity.js 还不存在');

  const cases = [
    [100, '挚爱'], [90, '挚爱'], [89.9, '亲近'],
    [75, '亲近'], [74.9, '友善'], [55, '友善'], [54.9, '熟识'],
    [30, '熟识'], [29.9, '冷淡'], [0, '冷淡'], [-0.1, '反感'],
    [-30, '反感'], [-30.1, '讨厌'], [-70, '讨厌'], [-70.1, '厌恶'],
    [-90, '厌恶'], [-90.1, '极度排斥'], [-100, '极度排斥'],
  ];
  for (const [score, want] of cases) {
    assert.equal(m.labelOf(score), want, `${score} 应为「${want}」`);
  }
  assert.equal(m.labelOf('abc'), '友善', '非数值按默认 60 算（友善）');
});

test('levelsOf：九档区间连续、首尾贴住 -100 / 100', async () => {
  const m = await load();
  assert.ok(m, 'src/affinity.js 还不存在');

  const lv = m.levelsOf();
  assert.equal(lv.length, 9, '九档');
  assert.equal(lv[0].min, -100, '最低档从 -100 起');
  assert.equal(lv[lv.length - 1].max, 100, '最高档到 100 止');
  for (let i = 1; i < lv.length; i++) {
    assert.equal(lv[i].min, lv[i - 1].max, `第 ${i} 档的 min 要接住上一档的 max`);
  }
  // 区间口径与 labelOf 必须一致，否则面板画出来的档位和实际注入的标签会对不上
  for (const row of lv) {
    const mid = row.min + (row.max - row.min) / 2;
    if (mid > row.min) assert.equal(m.labelOf(mid), row.name, `${mid} 落在「${row.name}」区间内`);
  }
});

test('createAffinity：get / nudge / set / list / clear 的基本账', async () => {
  const m = await load();
  assert.ok(m, 'src/affinity.js 还不存在');

  const t = tempFile();
  try {
    const a = m.createAffinity({ file: t.file, now: () => 1000, log: () => {} });

    assert.deepEqual(
      { ...a.get('u1') },
      { score: 60, label: '友善', events: [] },
      '没记过的人按默认 60 读，不落盘也不建行',
    );
    assert.equal(a.get('u1', 'owner').score, 85, '主人首次是 85');

    const r = a.nudge('u1', 3, '被夸了', 'g1');
    assert.equal(r.ok, true);
    assert.equal(r.to, 63);
    assert.equal(r.label, '友善');
    assert.equal(r.event.reason, '被夸了');
    assert.equal(r.event.chatId, 'g1');
    assert.equal(r.event.from, 60);
    assert.equal(r.event.to, 63);
    assert.equal(r.event.delta, 3);
    assert.equal(r.event.rawDelta, 3);
    assert.equal(r.event.at, 1000, '事件时间取注入的 now()');

    const got = a.get('u1');
    assert.equal(got.score, 63);
    assert.equal(got.events.length, 1);

    // 落盘：独立文件、indent 0、键是 openid
    const raw = JSON.parse(readFileSync(t.file, 'utf8'));
    const row = (raw.people ?? []).find((x) => x.key === 'u1');
    assert.ok(row, 'affinity.json 里按 key 存');
    assert.equal(row.score, 63);
    assert.equal(row.hits, 1);
    assert.equal(row.lastReason, '被夸了');
    assert.ok(!readFileSync(t.file, 'utf8').includes('\n  '), 'indent 0，与 profiles.json 同风格');

    // set 是覆盖式，不走阻尼
    const s = a.set('u1', 92, '面板手改');
    assert.equal(s.ok, true);
    assert.equal(s.to, 92);
    assert.equal(s.label, '挚爱');
    assert.equal(a.get('u1').score, 92);

    // 越界由 save() 的 clampScore 收口
    a.set('u2', 500, '手滑');
    assert.equal(a.get('u2').score, 100, '写盘前截断到 100');
    const disk = JSON.parse(readFileSync(t.file, 'utf8'));
    assert.equal((disk.people ?? []).find((x) => x.key === 'u2').score, 100, '盘上也是 100');

    const list = a.list();
    assert.equal(list.length, 2);
    assert.ok(list.every((x) => x.label && typeof x.lastAt === 'number'), 'list 每行都带 label / lastAt');
    assert.equal(list[0].key, 'u2', '按 lastAt 倒序（同毫秒时后写的在前）');

    assert.deepEqual(a.clear('u1'), { ok: true, removed: 1 });
    assert.equal(a.get('u1').score, 60, '清掉的人回到默认值');
    assert.deepEqual(a.clear(), { ok: true, removed: 1 }, '不带参数清全部');
    assert.equal(a.list().length, 0);
  } finally {
    t.cleanup();
  }
});

test('createAffinity：200 人上限按 lastAt 淘汰最旧的，并留日志', async () => {
  const m = await load();
  assert.ok(m, 'src/affinity.js 还不存在');

  const t = tempFile();
  const logs = [];
  let clock = 1_000_000;
  try {
    const a = m.createAffinity({ file: t.file, now: () => clock, log: (s) => logs.push(String(s)) });
    assert.equal(m.AFFINITY_MAX_PEOPLE, 200, '上限就是 200 人');

    for (let i = 0; i < 200; i++) {
      clock += 1000;
      a.nudge(`u${i}`, 1, '路过', 'g1');
    }
    assert.equal(a.list().length, 200, '正好装满');

    // 最旧的是 u0：再写一个人，它该被挤掉
    clock += 1000;
    a.nudge('newbie', 1, '新人', 'g1');
    const keys = a.list().map((x) => x.key);
    assert.equal(keys.length, 200, '仍然 200 人');
    assert.ok(!keys.includes('u0'), 'lastAt 最旧的 u0 被淘汰');
    assert.ok(keys.includes('newbie'), '新来的在');
    assert.ok(logs.some((s) => s.includes('u0')), `淘汰要留一行日志（不静默丢），实得 ${JSON.stringify(logs.slice(-2))}`);

    const disk = JSON.parse(readFileSync(t.file, 'utf8'));
    assert.equal((disk.people ?? []).length, 200, '盘上也是 200');
  } finally {
    t.cleanup();
  }
});

test('createAffinity：读盘容错——非对象 / score 非数值 / events 非数组一律降级不抛', async () => {
  const m = await load();
  assert.ok(m, 'src/affinity.js 还不存在');

  const t = tempFile();
  try {
    const bad = {
      people: [
        null,
        'not-a-row',
        { key: '', score: 50 },
        { key: 'good', score: 70, events: [{ at: 1, to: 70 }] },
        { key: 'junkScore', score: 'abc', events: [] },
        { key: 'junkEvents', score: 40, events: 'nope' },
      ],
    };
    writeFileSync(t.file, JSON.stringify(bad), 'utf8');

    const a = m.createAffinity({ file: t.file, now: () => 5, log: () => {} });
    const list = a.list();
    assert.deepEqual(list.map((x) => x.key).sort(), ['good', 'junkEvents', 'junkScore'], '只留下有 key 的行');
    assert.equal(a.get('good').score, 70);
    assert.equal(a.get('good').events.length, 1);
    assert.equal(a.get('junkScore').score, 60, 'score 非数值回落默认值');
    assert.deepEqual(a.get('junkEvents').events, [], 'events 非数组降级为空数组');

    // 文件整个不是对象也不能抛
    writeFileSync(t.file, '"broken"', 'utf8');
    const b = m.createAffinity({ file: t.file, now: () => 5, log: () => {} });
    assert.equal(b.list().length, 0);
    assert.equal(b.get('anyone').score, 60);
  } finally {
    t.cleanup();
  }
});

test('createAffinity：历史条数封顶 AFFINITY_HISTORY，只留最近 100 条', async () => {
  const m = await load();
  assert.ok(m, 'src/affinity.js 还不存在');

  const t = tempFile();
  let clock = 0;
  try {
    const a = m.createAffinity({ file: t.file, now: () => (clock += 1), log: () => {} });
    /** 一上一下地推：一直 +1 会顶到 100，之后每次都是「推不动」，事件就不写了 */
    for (let i = 0; i < 120; i++) a.nudge('u1', i % 2 ? 1 : -1, `第 ${i} 次`, 'g1');
    const ev = a.get('u1').events;
    assert.equal(ev.length, m.AFFINITY_HISTORY, '只留 100 条');
    assert.equal(ev[ev.length - 1].reason, '第 119 次', '留的是最近的');
    const disk = JSON.parse(readFileSync(t.file, 'utf8'));
    assert.equal(disk.people[0].events.length, 100, '盘上同样封顶');
  } finally {
    t.cleanup();
  }
});

test('注入行：一人一行、按人取分；043 的配置段默认值齐备', async () => {
  const m = await load();
  assert.ok(m, 'src/affinity.js 还不存在');

  const t = tempFile();
  try {
    const a = m.createAffinity({ file: t.file, now: () => 7, log: () => {} });
    a.nudge('u2', 5, '帮了大忙', 'g1');
    assert.equal(a.injectText('u1'), '好感 60（友善）', '没记过的人给默认分');
    assert.equal(a.injectText('u2'), '好感 65（友善）', '记过的人给自己的分');
    assert.equal(a.injectText('u2', 'owner'), '好感 65（友善）', '有记录时档位不影响读数');
    assert.equal(a.injectText('u9', 'owner'), '好感 85（亲近）', '主人首次是 85');
    assert.ok(!a.injectText('u1').includes('\n'), '只给一行，不是全表');
  } finally {
    t.cleanup();
  }

  /**
   * 配置段必须真的在 `DEFAULTS` 里：`saveConfig` 用 `pruneTo(DEFAULTS)` 裁键，
   * 漏了它 = 面板存得上、重载就没了（`config.ts` 里反复强调过这条）。
   */
  const { DEFAULTS } = await import('../src/config.js');
  const c = DEFAULTS.affinity;
  assert.ok(c, 'DEFAULTS 里必须有 affinity 段');
  assert.equal(c.enabled, true, '默认开（模型不写标记就一个分都不会变）');
  assert.equal(c.inject, true, '注入默认开');
  assert.equal(c.initial, 60);
  assert.equal(c.ownerInitial, 85);
  assert.equal(c.min, -100);
  assert.equal(c.max, 100);
  assert.equal(c.maxStep, 15, '与解析层写死的 ±15 硬上限保持一致');
  assert.equal(c.decay.enabled, false, '衰减 044 才做，这一版默认关');
});

