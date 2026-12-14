// 051 B2a：发送前审核（内核 + 六个外发点 + 配置 + 失败分档 + 观测数据层）。
//
// **全程不调模型**：`createReviewer` 的 `runTurn` 一律注入假实现；
// 接线类用例只读源码文本（照 `test/safety.test.js:222-231` 的做法）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  shouldSkip,
  diffGuard,
  localProofread,
  createReviewer,
  createReviewLog,
  createReviewRoutes,
  createReviewQueue,
  reviewLogAppend,
  REVIEW_LOG_MAX,
  LOCAL_DIM_BUSY,
} from '../src/review.js';
import { DEFAULTS, normalizeReview } from '../src/config.js';
import { QUOTA_DEFAULTS, QUOTA_LABELS, QUOTA_SUGGEST, QUOTA_WIRED } from '../src/quota.js';

/* ---------------- 工具 ---------------- */

/** 假模型：按 `script` 依次返回（函数可抛错 / 返回 Promise） */
function fakeTurn(...script) {
  const calls = [];
  const fn = async (prompt, opts) => {
    calls.push({ prompt, opts });
    const next = script.length > 1 ? script.shift() : script[0];
    if (typeof next === 'function') return await next(prompt, opts);
    return next;
  };
  fn.calls = calls;
  return fn;
}

const jsonFix = (text, dims = ['typo'], reason = '改了错字') => JSON.stringify({ verdict: 'fix', text, dims, reason });
const jsonPass = () => JSON.stringify({ verdict: 'pass', text: '', dims: [], reason: '没问题' });

function tmpDir() {
  const d = mkdtempSync(join(tmpdir(), 'roost-review-'));
  return d;
}

/* ---------------- T1 跳过判据 ---------------- */

test('T1 shouldSkip：纯表情/纯标点/太短/整条链接都不审，正常句子要审', () => {
  for (const s of ['嗯', '😂😂', '。。。', 'https://x.com/a', '@小明', '12345']) {
    assert.equal(shouldSkip(s), true, `${JSON.stringify(s)} 应该跳过`);
  }
  for (const s of ['今天天气不错', '好的我知道了', '在吗？你怎么看']) {
    assert.equal(shouldSkip(s), false, `${JSON.stringify(s)} 不该跳过`);
  }
});

/* ---------------- T2 proofread 命中 ---------------- */

test('T2 proofread：模型只改一个错字 → decision=fixed 且采用模型结果', () => {
  const runTurn = fakeTurn(jsonFix('今天天气很不错', ['typo']));
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'proofread' }) });
  return r.review({ text: '今天天气不很不错', scene: 'group', chatId: 'g1' }).then((out) => {
    assert.equal(out.decision, 'fixed');
    assert.equal(out.after, '今天天气很不错');
    assert.equal(out.mode, 'proofread');
    assert.deepEqual(out.dims, ['typo']);
  });
});

/* ---------------- T3 未配 mode 时走 tone ---------------- */

test('T3 未配 mode：回落到 tone（读 cfg 默认）', async () => {
  const runTurn = fakeTurn(jsonPass());
  const r = createReviewer({ runTurn, cfg: () => ({}) });
  const out = await r.review({ text: '这句话要发出去看看' });
  assert.equal(out.mode, 'tone');
  assert.ok(runTurn.calls[0].prompt.includes('可以调整语气'), '提示词要走 tone 那一档');
});

/* ---------------- T4/T5/T6 本地防误改 ---------------- */

test('T4 rewrite 改掉日期：回退原文，dims 含 unsafe_rewrite', async () => {
  const runTurn = fakeTurn(jsonFix('我们 12 月 15 日见', ['tone']));
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'rewrite' }) });
  const out = await r.review({ text: '我们 12 月 14 日见' });
  assert.equal(out.after, '我们 12 月 14 日见', '日期被改了就要回退');
  assert.equal(out.decision, 'fixed');
  assert.ok(out.dims.includes('unsafe_rewrite'));
  assert.match(out.reason, /回退/);
});

test('T5 rewrite 改掉链接：回退', async () => {
  const runTurn = fakeTurn(jsonFix('看这个 https://example.com/b', ['tone']));
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'rewrite' }) });
  const out = await r.review({ text: '看这个 https://example.com/a' });
  assert.equal(out.after, '看这个 https://example.com/a');
  assert.ok(out.dims.includes('unsafe_rewrite'));
});

test('T6 rewrite 把 @小明 改成 @小红：回退', async () => {
  const runTurn = fakeTurn(jsonFix('@小红 你看下这个', ['tone']));
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'rewrite' }) });
  const out = await r.review({ text: '@小明 你看下这个' });
  assert.equal(out.after, '@小明 你看下这个');
  assert.ok(out.dims.includes('unsafe_rewrite'));
});

test('diffGuard 直测：数字/链接/@ 集合变了都不许，措辞改动允许', () => {
  assert.equal(diffGuard('有 3 个', '有 4 个').ok, false);
  assert.equal(diffGuard('看 https://a.com/x', '看 https://a.com/y').ok, false);
  assert.equal(diffGuard('@小明 好', '@小红 好').ok, false);
  assert.equal(diffGuard('今天有点忙', '今天挺忙的').ok, true);
  /** rewrite 档允许大幅重排，长度那条不判 */
  assert.equal(diffGuard('这是一段很长的话，要说清楚一件事', '短版', 'rewrite').ok, true);
  assert.equal(diffGuard('这是一段很长的话，要说清楚一件事', '短版', 'tone').ok, false);
});

/* ---------------- T7/T8 proofread 与 tone 的失败分档 ---------------- */

test('T7 proofread 模型抛错：走本地兜底照发（fallback，不阻塞）', async () => {
  const runTurn = fakeTurn(() => { throw new Error('上游 502'); });
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'proofread' }) });
  const out = await r.review({ text: '他迫不急待的想走' });
  assert.equal(out.decision, 'fallback');
  assert.equal(out.after, '他迫不及待的想走', '兜底表要把「迫不急待」改掉');
  assert.match(out.reason, /model_error/);
});

test('T8 tone 模型抛错：blocked，reason 含 model_error', async () => {
  const runTurn = fakeTurn(() => { throw new Error('上游 502'); });
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'tone' }) });
  const out = await r.review({ text: '这句话要发出去看看' });
  assert.equal(out.decision, 'blocked');
  assert.match(out.reason, /model_error/);
  assert.equal(out.after, '这句话要发出去看看', '拦下时 after 就是原文（不发而已）');
});

/* ---------------- T9 超时 ---------------- */

test('T9 tone 超时：blocked，reason 含 timeout', async () => {
  /** 永不 resolve；`timeoutMs` 下限是 1000，所以这条会真等 1 秒 */
  const runTurn = () => new Promise(() => {});
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'tone', timeoutMs: 1000 }) });
  const out = await r.review({ text: '这句话要发出去看看' });
  assert.equal(out.decision, 'blocked');
  assert.match(out.reason, /timeout/);
});

/* ---------------- T10 非 JSON ---------------- */

test('T10 模型返回非 JSON：blocked，reason 含 bad_json', async () => {
  const runTurn = fakeTurn('好的，我改好了');
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'tone' }) });
  const out = await r.review({ text: '这句话要发出去看看' });
  assert.equal(out.decision, 'blocked');
  assert.match(out.reason, /bad_json/);
});

test('T10b 前后带一句话也能抠出 JSON（不因此误判 bad_json）', async () => {
  const runTurn = fakeTurn(`好的，改完了：${jsonFix('今天天气很不错')}`);
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'tone' }) });
  const out = await r.review({ text: '今天天气不很不错' });
  assert.equal(out.decision, 'fixed');
  assert.equal(out.after, '今天天气很不错');
});

/* ---------------- T11 按场景关 ---------------- */

test('T11 scopes.group=false：群聊直接跳过，runTurn 一次都没调', async () => {
  const runTurn = fakeTurn(jsonPass());
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'tone', scopes: { group: false } }) });
  const out = await r.review({ text: '这句话要发出去看看', scene: 'group' });
  assert.equal(out.decision, 'skipped');
  assert.equal(runTurn.calls.length, 0);
  /** 私聊没被关，照审 */
  const ok = await r.review({ text: '这句话要发出去看看', scene: 'c2c' });
  assert.equal(ok.decision, 'pass');
  assert.equal(runTurn.calls.length, 1);
});

/* ---------------- T12 配额超限降级直发 ---------------- */

test('T12 配额超限：quota_exceeded + after=before（直发），runTurn 未被调', async () => {
  const runTurn = fakeTurn(jsonPass());
  const r = createReviewer({
    runTurn,
    cfg: () => ({ mode: 'tone' }),
    quota: { charge: () => ({ ok: false, used: 300, max: 300 }) },
  });
  const out = await r.review({ text: '这句话要发出去看看' });
  assert.equal(out.decision, 'quota_exceeded');
  assert.equal(out.after, '这句话要发出去看看');
  assert.equal(runTurn.calls.length, 0);
});

/* ---------------- T13 humanAuthored 降级 ---------------- */

test('T13 humanAuthored=true：配置是 rewrite 也走 proofread', async () => {
  const runTurn = fakeTurn(jsonFix('主人自己写的这句话'));
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'rewrite' }) });
  const out = await r.review({ text: '主人自己写错的这句话', humanAuthored: true });
  assert.equal(out.mode, 'proofread');
  assert.ok(runTurn.calls[0].prompt.includes('只改错别字'), '提示词要是 proofread 那一档');
});

/* ---------------- T14 超长 ---------------- */

test('T14 输入超过 maxInputChars：skipped + too_long，不调模型', async () => {
  const runTurn = fakeTurn(jsonPass());
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'tone', maxInputChars: 2000 }) });
  const out = await r.review({ text: '字'.repeat(2500) });
  assert.equal(out.decision, 'skipped');
  assert.match(out.reason, /too_long/);
  assert.equal(runTurn.calls.length, 0);
});

/* ---------------- T15 连续失败降级 ---------------- */

test('T15 连续 3 次 tone 失败 + passthrough：第 3 次起直发并标 degraded', async () => {
  const runTurn = fakeTurn(() => { throw new Error('boom'); });
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'tone', onRepeatedFailure: 'passthrough' }) });
  const a = await r.review({ text: '第一条要发出去的话' });
  const b = await r.review({ text: '第二条要发出去的话' });
  const c = await r.review({ text: '第三条要发出去的话' });
  const d = await r.review({ text: '第四条要发出去的话' });
  assert.equal(a.decision, 'blocked');
  assert.equal(b.decision, 'blocked');
  assert.equal(c.decision, 'pass', '第 3 次起降级直发');
  assert.equal(d.decision, 'pass');
  assert.equal(d.degraded, true, '第 4 条要标 degraded');
  assert.equal(d.after, '第四条要发出去的话');
});

test('T15b 默认 onRepeatedFailure=block：连续失败仍然拦，不自行放行', async () => {
  const runTurn = fakeTurn(() => { throw new Error('boom'); });
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'tone' }) });
  for (let i = 0; i < 4; i++) {
    const out = await r.review({ text: `第 ${i} 条要发出去的话` });
    assert.equal(out.decision, 'blocked', '默认档不许 fail-open');
  }
});

/* ---------------- T16 接线计数（只读源码） ---------------- */

test('T16 接线：host.ts 四处、channel-post / ext-api-hooks 各至少一处', () => {
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const post = readFileSync(new URL('../ts-src/channel-post.ts', import.meta.url), 'utf8');
  const hooks = readFileSync(new URL('../ts-src/ext-api-hooks.ts', import.meta.url), 'utf8');

  const inHost = (host.match(/reviewer\.review\(/g) || []).length;
  assert.ok(inHost >= 4, `host.ts 里 reviewer.review( 至少 4 处，实际 ${inHost}`);
  assert.ok((post.match(/reviewer\.review\(/g) || []).length >= 1, 'channel-post.ts 要接');
  assert.ok((hooks.match(/reviewer\.review\(/g) || []).length >= 1, 'ext-api-hooks.ts 要接');

  /** 顺序红线：主回复那条送审的必须是 `guardOutbound` 的产物（leak-guard 在前） */
  assert.ok(
    host.includes('text: guardOutbound(reply, chat)'),
    '主回复要审 guardOutbound 之后的那份正文',
  );
  assert.equal(
    /postReply\(payload,\s*guardOutbound\(reply, chat\)/.test(host),
    false,
    '旧的「guardOutbound 后直接 postReply」必须已经换成审核 → postReply',
  );
  /** 审核轮必须 noTools */
  assert.ok(host.includes('noTools: true'), '审核轮要用 restrictTurnTools 的 noTools');
  assert.ok(host.includes('审核轮工具限制没落地'), '限制没落地要放弃这一轮');
});

/* ---------------- T17 release ---------------- */

test('T17 /review/release：把 blocked 的原文真发出去，且幂等', async () => {
  const dir = tmpDir();
  try {
    const store = createReviewLog({ dirOf: () => dir });
    const row = store.append({
      scene: 'group', chatId: 'g1', mode: 'tone', decision: 'blocked',
      before: '被拦下的原文', after: '被拦下的原文', dims: [], reason: 'model_error',
    });
    const sent = [];
    const routes = createReviewRoutes({ store, send: async (o) => { sent.push(o); return { ok: true }; } });

    const first = await routes.release({ id: row.id });
    assert.equal(first.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, '被拦下的原文');
    assert.equal(sent[0].target, 'g1');
    assert.equal(sent[0].scene, 'group');
    assert.equal(store.get(row.id).decision, 'released');

    const again = await routes.release({ id: row.id });
    assert.equal(again.ok, false, '放行过的不能再发一遍');
    assert.equal(sent.length, 1, '第二次不许再发');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T17b release：非 blocked / 不存在 / 没目标 都不发', async () => {
  const dir = tmpDir();
  try {
    const store = createReviewLog({ dirOf: () => dir });
    const sent = [];
    const routes = createReviewRoutes({ store, send: async (o) => { sent.push(o); return { ok: true }; } });
    const pass = store.append({ scene: 'c2c', chatId: 'u1', decision: 'pass', before: 'x', after: 'x' });
    assert.equal((await routes.release({ id: pass.id })).ok, false);
    assert.equal((await routes.release({ id: 'nope' })).ok, false);
    const noTarget = store.append({ scene: 'c2c', chatId: '', decision: 'blocked', before: 'x', after: 'x' });
    const r = await routes.release({ id: noTarget.id });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no_target');
    assert.equal(sent.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T17c GET /review/log：按时间倒序、limit 生效', async () => {
  const dir = tmpDir();
  try {
    const store = createReviewLog({ dirOf: () => dir });
    for (let i = 0; i < 5; i++) store.append({ at: 1000 + i, decision: 'blocked', before: `第 ${i} 条`, chatId: 'g' });
    const routes = createReviewRoutes({ store, send: async () => ({ ok: true }) });
    const r = routes.list({ limit: 3 });
    assert.equal(r.items.length, 3);
    assert.equal(r.items[0].before, '第 4 条', '新的在前');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- T18 环形上限 ---------------- */

test('T18 环形 200：写 205 条只剩 200，最旧 5 条被淘汰', async () => {
  const dir = tmpDir();
  try {
    const store = createReviewLog({ dirOf: () => dir });
    for (let i = 0; i < 205; i++) {
      store.append({ at: i, decision: 'blocked', before: `第 ${i} 条`, chatId: 'g' });
    }
    const all = store.read();
    assert.equal(all.length, REVIEW_LOG_MAX);
    assert.equal(all[0].before, '第 5 条', '最旧 5 条要被淘汰');
    assert.equal(all[all.length - 1].before, '第 204 条');
    /** 纯函数口径也钉一下（不依赖落盘） */
    let list = [];
    for (let i = 0; i < 205; i++) list = reviewLogAppend(list, { i }, 200);
    assert.equal(list.length, 200);
    assert.equal(list[0].i, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- 配置与配额（本批新增块） ---------------- */

test('配置：review 默认开、默认 tone，且 normalize 兜住手写坏值', () => {
  assert.equal(DEFAULTS.review.enabled, true, '默认必须开');
  assert.equal(DEFAULTS.review.mode, 'tone');
  assert.equal(DEFAULTS.review.onRepeatedFailure, 'block');
  assert.equal(DEFAULTS.review.model, '');
  assert.deepEqual(DEFAULTS.review.scopes, { group: true, c2c: true, guild: true, proactive: true });

  const n = normalizeReview({ enabled: 'false', mode: 'proofreader', timeoutMs: 99999, maxInputChars: 5, scopes: { group: false } });
  assert.equal(n.enabled, false, '字符串 false 要判成关');
  assert.equal(n.mode, 'tone', '非法 mode 回 tone');
  assert.equal(n.timeoutMs, 30000, '夹到上限');
  assert.equal(n.maxInputChars, 200, '夹到下限');
  assert.equal(n.scopes.group, false);
  assert.equal(n.scopes.guild, true, '缺键按 true');

  const n2 = normalizeReview({ onRepeatedFailure: 'PASSTHROUGH' });
  assert.equal(n2.onRepeatedFailure, 'block', '认不出的一律回 block，不许 fail-open');
  assert.equal(normalizeReview({}).enabled, true);
});

test('配额：review 项三项齐全，且默认不限（升级后行为不变）', () => {
  assert.ok(QUOTA_DEFAULTS.review, '要有默认额度项');
  assert.equal(QUOTA_DEFAULTS.review.max, -1, '默认不限');
  assert.equal(QUOTA_DEFAULTS.review.per, 'chat');
  assert.equal(QUOTA_LABELS.review, '发送前审核');
  assert.equal(QUOTA_WIRED.review, true, '接了调用点才标 true');
  assert.equal(typeof QUOTA_SUGGEST.review, 'number');
});

/* ---------------- 兜底表本身 ---------------- */

test('localProofread：错别字与重复标点能修，数字/链接/@ 不动', () => {
  assert.equal(localProofread('他迫不急待的走了'), '他迫不及待的走了');
  assert.equal(localProofread('好！！'), '好！');
  assert.equal(localProofread('真的吗???'), '真的吗？');
  const keep = '12 月 14 日见 @小明 https://x.com/a';
  assert.equal(localProofread(keep), keep, '兜底不许动数字/链接/@');
});

test('日志落盘：before/after 截断到 1000 字', async () => {
  const dir = tmpDir();
  try {
    const store = createReviewLog({ dirOf: () => dir });
    const row = store.append({ decision: 'blocked', before: '字'.repeat(3000), after: '字'.repeat(3000) });
    assert.equal(row.before.length, 1001, '1000 字 + 一个省略号');
    assert.ok(existsSync(join(dir, 'review-log.json')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ================================================================== *
 * 051b：排队与忙态（`busy` 属资源类失败，任何档位都不许 blocked）
 *
 * 退回项：所有审核共用 `system:review` 一个会话，`turns.run` 对同一会话
 * 并发是**抛 `busy` 不是排队**；`tone` 档把 `busy` 当 `model_error` 拦下，
 * 那条回复就被静默吞掉。裁定 A+B：先排队（有上限），等不到就按忙直发。
 * ================================================================== */

/**
 * 把队列接成 `host.ts` 里 `reviewTurn` 的形状：
 * `acquire(max(200, timeoutMs/2))` → 跑 → `finally` 放门。
 *
 * 这里复刻的是**三行接线**，被测的是真队列（`createReviewQueue`）与真分档
 * （`createReviewer`）——队列埋在 `host.ts` 的闭包里，测试根本触达不到。
 */
function queuedTurn(queue, turn) {
  return async (prompt, opts = {}) => {
    const timeoutMs = Number(opts?.timeoutMs) > 0 ? Number(opts.timeoutMs) : 4000;
    const release = await queue.acquire(Math.max(200, Math.floor(timeoutMs / 2)));
    try {
      return await turn(prompt, opts);
    } finally {
      release();
    }
  };
}

test('T19 busy 三档都 skipped：REVIEW_BUSY / kind:busy 两种形状都不许 blocked', async () => {
  const shapes = [
    ['code:REVIEW_BUSY', () => Object.assign(new Error('审核排队超时'), { code: 'REVIEW_BUSY' })],
    ['kind:busy', () => Object.assign(new Error('这个会话上一轮还没结束'), { kind: 'busy' })],
  ];
  const before = '这句话要发出去看看，别被吞掉';

  for (const [label, mk] of shapes) {
    for (const mode of ['tone', 'rewrite', 'proofread']) {
      const runTurn = fakeTurn(() => { throw mk(); });
      const r = createReviewer({ runTurn, cfg: () => ({ mode }) });
      const out = await r.review({ text: before, scene: 'group', chatId: 'g1' });

      assert.equal(out.decision, 'skipped', `${label}/${mode} 要 skipped，实际 ${out.decision}`);
      assert.notEqual(out.decision, 'blocked', `${label}/${mode} 绝不许 blocked`);
      assert.deepEqual(out.dims, ['busy'], `${label}/${mode} dims 只有 busy`);
      assert.ok(out.dims.includes(LOCAL_DIM_BUSY));
      assert.equal(out.after, before, `${label}/${mode} 直发就是原文`);
      assert.equal(out.reason, 'busy');
      assert.equal(out.mode, mode, '档位不能被改掉');
    }
  }

  /** `proofread` 也不许再走本地兜底：没审就是没审，别假装审过 */
  const r = createReviewer({
    runTurn: fakeTurn(() => { throw Object.assign(new Error('忙'), { kind: 'busy' }); }),
    cfg: () => ({ mode: 'proofread' }),
  });
  const out = await r.review({ text: '他迫不急待的想走' });
  assert.equal(out.decision, 'skipped');
  assert.equal(out.after, '他迫不急待的想走', '不许偷偷改错字冒充审过');

  /** busy 是资源类失败，**不许**计入连续失败：之后真模型错仍要拦下 */
  const busyOnce = () => { throw Object.assign(new Error('忙'), { kind: 'busy' }); };
  const mixed = createReviewer({
    runTurn: fakeTurn(busyOnce, busyOnce, busyOnce, busyOnce, () => { throw new Error('上游 502'); }),
    cfg: () => ({ mode: 'tone', onRepeatedFailure: 'passthrough' }),
  });
  for (let i = 0; i < 4; i++) {
    const b = await mixed.review({ text: `第 ${i} 条要发出去的话`, scene: 'group' });
    assert.equal(b.decision, 'skipped', 'busy 不占失败次数');
  }
  const real = await mixed.review({ text: '模型真错的这一条', scene: 'group' });
  assert.equal(real.decision, 'blocked', '真失败仍要拦下（busy 不该把降级提前）');
  assert.match(real.reason, /model_error/);
});

test('T19b 排队有上限：第一轮占住 5 秒，第二轮约 500ms 就放弃并 skipped', async () => {
  const queue = createReviewQueue();
  const hang = () => new Promise((res) => {
    const t = setTimeout(() => res(jsonPass()), 5000);
    /** 不让这条 5 秒的定时器拖住整个测试进程（它只是「占住执行权」） */
    t.unref?.();
  });
  const runTurn = queuedTurn(queue, async (prompt) => (
    String(prompt).includes('慢的那一条') ? await hang() : jsonPass()
  ));
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'tone', timeoutMs: 1000 }) });

  const slow = r.review({ text: '这是慢的那一条要发出去的话', scene: 'group', chatId: 'g1' });
  /** 让第一条先拿到执行权：第二条才是「排队」，不是「先到先得」 */
  await new Promise((res) => setTimeout(res, 50));

  const startedAt = Date.now();
  const fast = await r.review({ text: '这是快的那一条要发出去的话', scene: 'group', chatId: 'g2' });
  const waited = Date.now() - startedAt;

  assert.equal(fast.decision, 'skipped', '等不到执行权要按忙直发，不能 blocked');
  assert.equal(fast.reason, 'busy');
  assert.deepEqual(fast.dims, ['busy']);
  assert.equal(fast.after, '这是快的那一条要发出去的话');
  assert.ok(waited < 900, `等待上限是 timeoutMs/2（≈500ms），实际等了 ${waited}ms`);

  /** 第一轮自己仍按**真超时**处理——这条是 T9 的同向守卫，不是 busy */
  const slowOut = await slow;
  assert.equal(slowOut.decision, 'blocked');
  assert.match(slowOut.reason, /timeout/);

  /** 接线：队列必须真的挂在 `host.ts` 的 `reviewTurn` 上（不是测试里自己排的队） */
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.ok(host.includes('createReviewQueue'), 'host.ts 要建一条串行队列');
  assert.ok(host.includes('reviewQueue.acquire('), 'reviewTurn 要真的去排队');
  assert.ok(host.includes('REVIEW_BUSY'), '等不到执行权要按 REVIEW_BUSY 交回去');
});

test('T20 并发两条：都不 blocked，且第二条在第一条之后才拿到执行权', async () => {
  const queue = createReviewQueue();
  const order = [];
  let seq = 0;
  const runTurn = queuedTurn(queue, async (prompt) => {
    const n = ++seq;
    order.push(`start:${n}`);
    const fixed = String(prompt).includes('第一条') ? '第一条要发出去的话呀' : '第二条要发出去的话呀';
    /** 第一条故意慢 200 ms：队列坏了就会看到 start:1 / start:2 / end:1 */
    if (n === 1) await new Promise((res) => setTimeout(res, 200));
    order.push(`end:${n}`);
    return jsonFix(fixed, ['tone'], '调了语气');
  });
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'tone', timeoutMs: 4000 }) });

  const [a, b] = await Promise.all([
    r.review({ text: '第一条要发出去的话', scene: 'group', chatId: 'g1' }),
    r.review({ text: '第二条要发出去的话', scene: 'group', chatId: 'g1' }),
  ]);

  assert.notEqual(a.decision, 'blocked', '并发时第一条不许被吞');
  assert.notEqual(b.decision, 'blocked', '并发时第二条不许被吞');
  assert.equal(a.decision, 'fixed');
  assert.equal(b.decision, 'fixed');
  assert.equal(a.after, '第一条要发出去的话呀');
  assert.equal(b.after, '第二条要发出去的话呀');
  assert.deepEqual(order, ['start:1', 'end:1', 'start:2', 'end:2'], '串行：第二条在第一条收尾之后才开始');
});

/* ================================================================== *
 * 051c：超时预算不含排队时间
 *
 * 051b 把审核轮改成串行队列后，超时定时器仍从「调 `runTurn`」起算，而
 * `reviewTurn` 的 `acquire()` 排在 `turns.run` 之前 → **排队时间白吃模型
 * 预算**：「排队近 2 s + 模型 2.5 s」撞破 4 s → `timeout` → 默认 `tone` 档
 * `blocked` → 那条话谁也没收到。
 *
 * 修法：显式参数 `waitsForStart`（默认 `false`＝调用即起算，保既有用例；
 * `host.ts` 建 reviewer 时传 `true`），`onStart()` 一到才开始算模型预算。
 * ================================================================== */

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/**
 * `queuedTurn` 的 051c 变体：拿到执行权之后**报一声 `onStart`**
 * （照 `host.ts` 的 `reviewTurn` 接线加一行）。
 *
 * 不动 `queuedTurn` 本身：T19b / T20 走的是「不提供 `onStart` 的旧契约」，
 * 那是本任务的回归守卫，一行都不许改。
 */
function queuedTurnWithStart(queue, turn) {
  return async (prompt, opts = {}) => {
    const timeoutMs = Number(opts?.timeoutMs) > 0 ? Number(opts.timeoutMs) : 4000;
    const release = await queue.acquire(Math.max(200, Math.floor(timeoutMs / 2)));
    try {
      opts?.onStart?.();
      return await turn(prompt, opts);
    } finally {
      release();
    }
  };
}

test('T21 排队不吃模型预算：waitsForStart 双模式对照', async () => {
  const first = '第一条要发出去的话';
  const second = '第二条要发出去的话';

  /**
   * 同一份脚本跑两种模式：
   * · 第一条占住 **400 ms**；
   * · 第二条排队 ≈400 ms，模型自身再跑 **800 ms** → 从调用算起 1200 ms；
   * · `timeoutMs = 1000`（配置下限）。
   * 于是「排队算不算进预算」正好是这条用例的分水岭。
   */
  const script = () => async (prompt) => {
    if (String(prompt).includes('第二条')) {
      await sleep(800);
      return jsonFix('第二条要发出去的话呀', ['tone'], '调了语气');
    }
    await sleep(400);
    return jsonFix('第一条要发出去的话呀', ['tone'], '调了语气');
  };

  const runPair = async (waitsForStart) => {
    const queue = createReviewQueue();
    const r = createReviewer({
      runTurn: queuedTurnWithStart(queue, script()),
      cfg: () => ({ mode: 'tone', timeoutMs: 1000 }),
      waitsForStart,
    });
    const p1 = r.review({ text: first, scene: 'group', chatId: 'g1' });
    /** 让第一条先拿到执行权：第二条才是「排队」，不是「先到先得」 */
    await sleep(50);
    const r2 = await r.review({ text: second, scene: 'group', chatId: 'g2' });
    const r1 = await p1;
    return { r1, r2 };
  };

  /** ① 新语义：预算从拿到执行权起算 → 排队那 400 ms 不算，800 ms < 1000 ms */
  const a = await runPair(true);
  assert.notEqual(a.r1.decision, 'blocked', '第一条不许被吞');
  assert.notEqual(a.r2.decision, 'blocked', `排队不该吃模型预算，实际 ${a.r2.decision}/${a.r2.reason}`);
  assert.equal(a.r2.decision, 'fixed');
  assert.equal(a.r2.after, '第二条要发出去的话呀', 'after 要是审后文本');

  /** ② 旧语义（同一脚本）：预算从调用起算 → 1200 ms 撞破 1000 ms → blocked */
  const b = await runPair(false);
  assert.equal(
    b.r2.decision, 'blocked',
    '不传 waitsForStart 时必须还是旧行为，否则这条断言没测到「起算点」',
  );
  assert.match(b.r2.reason, /timeout/);
  assert.equal(b.r2.after, second, '拦下时 after 是原文');
});

test('T22 兜底不悬挂：onStart 永不调用 → 约 timeoutMs*2 后 blocked + timeout', async () => {
  /** 提供 `onStart` 但**永不调用**、promise 也永不 resolve（模拟调用方自己 bug） */
  const runTurn = () => new Promise(() => {});
  const r = createReviewer({
    runTurn,
    cfg: () => ({ mode: 'tone', timeoutMs: 1000 }),
    waitsForStart: true,
  });

  /**
   * **必须自带 watchdog**：改坏了是「测试挂死」而不是红，那比漏测更糟。
   * 6000 ms 到点走 `assert.fail`，race 才有红可报；正常路径在 `finally` 里
   * 把这个定时器清掉，不拖测试进程。
   */
  let wdTimer = null;
  const watchdog = new Promise((res) => { wdTimer = setTimeout(res, 6000); })
    .then(() => assert.fail('兜底没触发，审核悬死（T22 watchdog）'));

  const t0 = Date.now();
  let out;
  try {
    out = await Promise.race([r.review({ text: '这句话要发出去看看' }), watchdog]);
  } finally {
    if (wdTimer) clearTimeout(wdTimer);
  }
  const ms = Date.now() - t0;

  assert.equal(out.decision, 'blocked');
  assert.match(out.reason, /timeout/);
  assert.ok(ms >= 1500, `兜底是 timeoutMs*2（≈2000 ms），实际 ${ms} ms 就结束了`);
});

test('T23 源码：onStart 在 turns.run 紧前、review.ts 用 AbortController', () => {
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const review = readFileSync(new URL('../ts-src/review.ts', import.meta.url), 'utf8');

  /** 只看 `reviewTurn` 这一段：`host.ts` 别处还有大量 `turns.run(` */
  const from = host.indexOf('async function reviewTurn(');
  assert.ok(from > 0, 'host.ts 里找不到 reviewTurn');
  const next = host.indexOf('\n  async function ', from + 10);
  const body = host.slice(from, next > 0 ? next : from + 4000);

  const iStart = body.indexOf('onStart?.()');
  const iRun = body.indexOf('turns.run(');
  assert.ok(iStart > 0, 'reviewTurn 要真的调 onStart');
  assert.ok(iRun > 0, 'reviewTurn 里找不到 turns.run');
  assert.ok(iStart < iRun, 'onStart 必须在 turns.run 之前：放到之后预算还是从排队起算');

  assert.ok(review.includes('AbortController'), 'review.ts 要改用 AbortController');
  assert.equal(
    review.includes('AbortSignal.timeout'), false,
    '那个 timeout 工厂创建即起算，必须清掉（注释里也不许留）',
  );
  assert.ok(review.includes('waitsForStart'), '起算点要由显式参数决定');
  /**
   * 接线那半也要守：`review.ts` 有了参数但 `host.ts` 不声明 `true`，
   * 整个修复在真机上等于没做（T21/T22 都直接构造 reviewer，看不出这个洞）。
   */
  assert.ok(
    /waitsForStart:\s*true/.test(host),
    'host.ts 建 reviewer 时必须声明 waitsForStart: true',
  );
});
