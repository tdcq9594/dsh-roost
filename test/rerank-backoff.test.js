/**
 * 任务 038 · 1.2：重排失败退避（local / vector 各自独立，成功清零）。
 *
 * 为什么单独一份文件：`test/rerank.test.js` 的既有断言一条都不许改
 * （重排默认关、优先级、回落这些结论靠它们锁着），新用例另起一份。
 *
 * 三条用例的分工：
 *   T4  退避生效——local 抛错一次后，退避期内**不再调** `localReranker.score`，
 *       并能从返回值看见「还剩多久」；顺带钉住默认值与配置键；
 *   T4b 退避跟着**实例**走——换一个 localReranker（模型重载 / 新桩）立刻重试，
 *       否则同一进程里先失败的实例会把后一个正常实例一起压住；
 *   T5  两种模式独立——local 退避中，vector 仍然要尝试，不互相拖累；
 *   T6  退避到期——重新尝试一次；**成功后必须清掉退避**（只 set 不 delete
 *       会让一次抖动永久降级，这条就是防它）。
 *
 * 时间全部用注入的 `now` 推进，不睡真时间。
 *
 * 跑法：node --test test/rerank-backoff.test.js
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * 用具名空间导入而不是具名导入：`RERANK_BACKOFF_DEFAULT_MIN` 是本任务新增的导出，
 * 具名导入在改前的树上会直接链接失败，把整份用例连坐成 error；
 * 走命名空间则只有「断言默认值」那一条红，其余守卫用例仍能给出真实信号。
 */
import * as rerank from '../src/rerank.js';

const { rerankHits, RERANK_DEFAULTS } = rerank;

const NOW = Date.UTC(2026, 11, 13, 0, 0, 0);
const MIN = 60_000;

const HITS = [
  { id: 'a', text: '今天搬家了', at: NOW },
  { id: 'b', text: '猫粮买错了牌子', at: NOW },
];

/** 只写关心的那几项，其余走 RERANK_DEFAULTS */
const cfg = (o = {}) => ({ recall: { rerank: { enabled: true, useVector: false, ...o } } });

const brokenLocal = (counter) => ({
  ready: () => true,
  score: async () => { counter.n += 1; throw new Error('模型没装好 / onnx 加载失败'); },
});

// ---------------------------------------------------------------- T4 退避生效

test('T4 退避：local 抛错一次后，退避期内不再调 localReranker.score', async () => {
  const calls = { n: 0 };
  const local = brokenLocal(calls);

  const first = await rerankHits('搬家', HITS, { cfg: cfg({ useLocal: true }), localReranker: local, now: NOW });
  assert.equal(first.mode, 'rule', '失败要回落规则，别让召回整轮失败');
  assert.equal(calls.n, 1, '第一次必须真的试过一次');

  /** 1 分钟后再召回：还在退避期内，一次都不许再试 */
  const second = await rerankHits('搬家', HITS, { cfg: cfg({ useLocal: true }), localReranker: local, now: NOW + 1 * MIN });
  assert.equal(calls.n, 1,
    `退避期内不许再调 score（实际累计 ${calls.n} 次）——每一轮都白付一次失败开销`);
  assert.equal(second.mode, 'rule', '退避中直接走下一优先级');

  /** 可见性：返回里要能读出「还剩多久」，面板/日志才有东西可说 */
  assert.ok(second.backoff && second.backoff.local > 0,
    `返回值要带剩余毫秒（实际 ${JSON.stringify(second.backoff)}）`);
  assert.equal(second.backoff.local, 4 * MIN, '第 1 分钟时还剩 4 分钟');
  assert.equal(second.backoff.vector, undefined, 'vector 没失败过，不许出现');

  /** 默认值与配置键：5 分钟，且能在 RERANK_DEFAULTS 里读到 */
  assert.equal(RERANK_DEFAULTS.backoffMin, 5, '默认退避 5 分钟');
  assert.equal(rerank.RERANK_BACKOFF_DEFAULT_MIN, 5, '常量与默认值同源');
});

// ---------------------------------------------------------------- T4b 实例隔离

test('T4b 退避跟着实例走：换一个 localReranker 立刻重试', async () => {
  const bad = { n: 0 };
  const broken = brokenLocal(bad);
  const first = await rerankHits('搬家', HITS, { cfg: cfg({ useLocal: true }), localReranker: broken, now: NOW });
  assert.equal(first.mode, 'rule');
  assert.equal(bad.n, 1);

  /** 模型重载 / 用户换了端点 = 新实例，就是一次新的机会 */
  let good = 0;
  const healthy = {
    ready: () => true,
    score: async (q, texts) => { good += 1; return texts.map(() => 0.5); },
  };
  const out = await rerankHits('搬家', HITS, { cfg: cfg({ useLocal: true }), localReranker: healthy, now: NOW + 1 * MIN });
  assert.equal(out.mode, 'local', '换实例不该被上一个实例的失败牵连（否则模型重载后仍静默降级）');
  assert.equal(good, 1);
  assert.equal(out.backoff, undefined, '成功就不该带退避');
});

// ---------------------------------------------------------------- T5 两种模式独立

test('T5 两种模式独立：local 失败（或退避中），vector 仍然尝试', async () => {
  const calls = { n: 0 };
  const local = brokenLocal(calls);
  await rerankHits('搬家', HITS, { cfg: cfg({ useLocal: true, useVector: false }), localReranker: local, now: NOW });
  assert.equal(calls.n, 1);

  /**
   * 第二次两种都开。这里**不断言 local 试没试**——那是 T4 的事；
   * 本条只管一件事：local 挂掉不该把向量一起拖下水。
   */
  let vecCalls = 0;
  const embedder = {
    enabled: () => true,
    one: async () => { vecCalls += 1; return [1, 0]; },
    many: async (texts) => texts.map(() => [1, 0]),
  };
  const out = await rerankHits('搬家', HITS, {
    cfg: cfg({ useLocal: true, useVector: true }), localReranker: local, embedder, now: NOW + 1 * MIN,
  });

  assert.equal(vecCalls, 1, 'local 挂了，向量必须照常尝试');
  assert.equal(out.mode, 'vector', 'local 退避不该把向量一起拖下水');
  assert.equal(out.backoff?.vector, undefined, '向量这次成功了，不该出现它的退避');
});

// ---------------------------------------------------------------- T6 到期重试 + 清零

test('T6 退避到期：重新尝试一次，成功后清空退避', async () => {
  let n = 0;
  const local = {
    ready: () => true,
    score: async (q, texts) => {
      n += 1;
      if (n === 1) throw new Error('第一次抖了一下');
      return texts.map(() => 0.9);
    },
  };

  const first = await rerankHits('搬家', HITS, { cfg: cfg({ useLocal: true }), localReranker: local, now: NOW });
  assert.equal(first.mode, 'rule', '第一次失败回落规则');
  assert.equal(n, 1);

  /** 退避到期（5 分钟 + 1 毫秒）：必须重新试一次 */
  const back = await rerankHits('搬家', HITS, {
    cfg: cfg({ useLocal: true }), localReranker: local, now: NOW + 5 * MIN + 1,
  });
  assert.equal(n, 2, '退避到期必须重新尝试一次');
  assert.equal(back.mode, 'local', '这一次成功了，就该用本地重排');
  assert.equal(back.backoff, undefined,
    `成功后必须清掉退避（实际 ${JSON.stringify(back.backoff)}）——只 set 不 delete 会让一次抖动永久降级`);

  /**
   * 内部状态直查，放在**下一次调用之前**：退避判断按时间戳做，过期但没删掉的
   * 条目在行为上看不出来，只能从表里看见——而它正是「忘了 delete」的唯一痕迹。
   *
   * 改前的树上没有这个诊断出口（连退避都没有，等价于空表），所以缺了就跳过，
   * 让 T6 在基线上仍是一条「守卫」用例。
   */
  if (typeof rerank.rerankBackoffSnapshot === 'function') {
    assert.deepEqual(rerank.rerankBackoffSnapshot(), [],
      '成功后必须清掉退避条目——只 set 不 delete 会让表越攒越多，并掩盖成功分支没走到');
  }

  /** 再隔一轮：清过就是清过了，不许残留 */
  const again = await rerankHits('搬家', HITS, {
    cfg: cfg({ useLocal: true }), localReranker: local, now: NOW + 6 * MIN,
  });
  assert.equal(again.mode, 'local');
  assert.equal(n, 3, '清掉之后每轮都该正常走本地');
  assert.equal(again.backoff, undefined);
});
