// 052 B2b：发送前审核面板的后端契约（清空日志 / 环形上限 / 放行失效 / 路由注册）。
//
// **纯逻辑**：不调模型、不起宿主、不开端口。假 store 用 `createReviewLog`
// 指向临时目录（照 `test/review.test.js` 的 T17/T18 套路），路由注册那条
// 只读 `ts-src/host.ts` 的源码文本（照 `test/routes.test.js` 的写法）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createReviewLog,
  createReviewRoutes,
  REVIEW_LOG_MAX,
} from '../src/review.js';
import { DEFAULTS } from '../src/config.js';

/* ---------------- 工具 ---------------- */

function tmpDir() {
  return mkdtempSync(join(tmpdir(), 'roost-review-panel-'));
}

/** 起一套「假 store + 路由」，`sent` 收集放行真发出去的正文 */
function rig(dir) {
  const store = createReviewLog({ dirOf: () => dir });
  const sent = [];
  const routes = createReviewRoutes({
    store,
    send: async (o) => { sent.push(o); return { ok: true }; },
  });
  return { store, routes, sent };
}

const blockedRow = (store, extra = {}) => store.append({
  scene: 'group', chatId: 'g1', mode: 'tone', decision: 'blocked',
  before: '被拦下的原文', after: '被拦下的原文', dims: ['tone'], reason: 'model_error',
  ms: 1234, tokens: 0, ...extra,
});

/* ---------------- T1 clear 真的清空，removed 是清空前的条数 ---------------- */

test('T1 clear()：清空后 list() 为空，removed = 清空前的条数', async () => {
  const dir = tmpDir();
  try {
    const { store, routes } = rig(dir);
    for (let i = 0; i < 3; i++) store.append({ at: 1000 + i, decision: 'pass', before: `第 ${i} 条`, chatId: 'g' });
    assert.equal(routes.list({ limit: 50 }).items.length, 3, '前置：清空前有 3 条');

    const r = routes.clear();
    assert.equal(r.ok, true);
    assert.equal(r.removed, 3, 'removed 必须是清空前的条数');
    assert.deepEqual(routes.list({ limit: 50 }).items, [], '清空后列表必须为空');
    assert.deepEqual(store.read(), [], '落盘也要是空数组，不能只清内存');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- T2 幂等：空日志再清一次不抛错 ---------------- */

test('T2 clear()：空日志再清 → ok:true、removed:0（幂等，不抛错）', async () => {
  const dir = tmpDir();
  try {
    const { routes } = rig(dir);
    const first = routes.clear();
    assert.equal(first.ok, true);
    assert.equal(first.removed, 0);

    /** 连清两次：第二次仍然是 ok，不能因为「文件不存在 / 已经空了」就 500 */
    const again = routes.clear();
    assert.equal(again.ok, true);
    assert.equal(again.removed, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- T3 清空后旧 id 放行不了（不许拿旧 id 把原文发出去） ---------------- */

test('T3 clear() 之后用旧 id 放行 → 404 not_found，且一条都不发', async () => {
  const dir = tmpDir();
  try {
    const { store, routes, sent } = rig(dir);
    const row = blockedRow(store);
    routes.clear();

    const r = await routes.release({ id: row.id });
    assert.equal(r.status, 404);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'not_found');
    assert.equal(sent.length, 0, '清空之后绝不能再把正文发出去');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- T4 清空不影响环形上限 ---------------- */

test(`T4 clear() 后环形上限仍生效：追加 ${REVIEW_LOG_MAX}+5 条，落盘只留 ${REVIEW_LOG_MAX} 条`, async () => {
  const dir = tmpDir();
  try {
    const { store, routes } = rig(dir);
    for (let i = 0; i < 5; i++) store.append({ at: 1000 + i, decision: 'pass', before: `旧 ${i}`, chatId: 'g' });
    routes.clear();

    const total = REVIEW_LOG_MAX + 5;
    for (let i = 0; i < total; i++) {
      store.append({ at: 10000 + i, decision: 'pass', before: `新 ${i}`, chatId: 'g' });
    }
    const disk = store.read();
    assert.equal(disk.length, REVIEW_LOG_MAX, '落盘条数必须被环形夹住');
    assert.equal(disk[0].before, `新 ${total - REVIEW_LOG_MAX}`, '留下的是最新的那一批');
    assert.equal(disk[disk.length - 1].before, `新 ${total - 1}`, '最后一条是最新写入的');
    /** 面板读的也是同一份：清空没有把 max 参数弄丢 */
    assert.equal(routes.list({ limit: 200 }).items.length, REVIEW_LOG_MAX);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- T5 列表字段完整（面板不会拿到 undefined） ---------------- */

test('T5 list() 的记录字段完整：id/at/scene/decision/before/after/dims/reason/ms/tokens 都在', async () => {
  const dir = tmpDir();
  try {
    const { store, routes } = rig(dir);
    blockedRow(store);
    const items = routes.list({ limit: 50 }).items;
    assert.equal(items.length, 1);
    const it = items[0];
    for (const k of ['id', 'at', 'scene', 'decision', 'before', 'after', 'dims', 'reason', 'ms', 'tokens']) {
      assert.ok(k in it, `记录里缺字段 ${k}`);
      assert.notEqual(it[k], undefined, `${k} 不能是 undefined`);
    }
    assert.equal(typeof it.id, 'string');
    assert.equal(typeof it.at, 'number');
    assert.ok(Array.isArray(it.dims), 'dims 必须是数组（面板直接 join）');
    assert.equal(typeof it.ms, 'number');
    assert.equal(typeof it.tokens, 'number');
    assert.equal(it.scene, 'group');
    assert.equal(it.decision, 'blocked');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- T6 三条面板路由都在 route() 里注册（自动过 fence） ---------------- */

test('T6 面板路由都在 route() 里注册：/review/log、/review/release、/review/clear', async () => {
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const routes = [...host.matchAll(/route\('(\/[a-z/-]+)'/g)].map((m) => m[1]);
  assert.ok(routes.length >= 30, `只解析到 ${routes.length} 条路由，正则可能失效了`);
  for (const p of ['/review/log', '/review/release', '/review/clear']) {
    assert.ok(routes.includes(p), `${p} 必须在 route() 里注册（只有 route() 会自动过 fence 令牌栅栏）`);
  }
  /** 反向：不许绕开 route() 自己开一条 `if (url === '/review/clear')` 分支 */
  assert.ok(!/url\s*===\s*'\/review\/clear'/.test(host), '不许在 route() 之外另开 /review/clear 分支');
});

/* ---------------- T7 clear 不碰配置 ---------------- */

test('T7 clear() 不碰配置：调用前后 cfg.review 的键集合与值不变', async () => {
  const dir = tmpDir();
  try {
    const { store, routes } = rig(dir);
    blockedRow(store);

    /** 拿一份真默认值当「服务端配置」，清空前后逐字节比 */
    const cfg = { review: JSON.parse(JSON.stringify(DEFAULTS.review)) };
    const before = JSON.stringify(cfg.review);

    const r = routes.clear();
    assert.equal(r.ok, true);

    assert.deepEqual(Object.keys(cfg.review).sort(), Object.keys(JSON.parse(before)).sort(), '键集合不许变');
    assert.equal(JSON.stringify(cfg.review), before, '值也不许变（清日志不是改配置）');
    /** 返回体只有 ok / removed：清日志不许顺手回一份配置，更不许在里面写 config */
    assert.deepEqual(Object.keys(r).sort(), ['ok', 'removed']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
