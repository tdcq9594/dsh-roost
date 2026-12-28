/**
 * 039 · 1.3 记忆场景维度：`sceneOf` / `scenesOf` / `sceneStats`，
 * 外加一条**守卫**：既有 `sourceStats` 的输出一个字节都不许变。
 *
 * 为什么是「场景」不是「platform」：`journal` 表没有 platform / channel 列，
 * 编一个出来就是假数据；真实可得的是 `chat_id` 前缀（`group:` / `c2c:` / `guild:`）。
 *
 * 跑法：node --test test/scene-stats.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * `sourceStats` 静态导入（改前就有），新增导出走**动态导入**——
 * 否则在基线上「导出不存在」会让整个文件加载失败，
 * 把本来就该绿的 T3 守卫一起拖红。
 */
import { sourceStats } from '../src/source-stats.js';

const mod = () => import('../src/source-stats.js');

/* ---------------- T1 ---------------- */

test('T1 sceneOf：guild 必须先判，不能落进群聊', async () => {
  const { sceneOf } = await mod();
  assert.equal(typeof sceneOf, 'function', 'sceneOf 不存在（1.3 还没实现）');
  assert.equal(sceneOf('group:123'), 'group');
  assert.equal(sceneOf('c2c:123:openid'), 'c2c');
  /** 关键：`'guild:9'.startsWith('group:')` 是 false，但写成 includes 就会被吞 */
  assert.equal(sceneOf('guild:9'), 'guild');
  assert.equal(sceneOf('guild:9:ch:7'), 'guild');
  assert.equal(sceneOf('x'), 'unknown');
  assert.equal(sceneOf(''), 'unknown');
  assert.equal(sceneOf(null), 'unknown');
  assert.equal(sceneOf(undefined), 'unknown');
});

/* ---------------- T2 ---------------- */

test('T2 sceneStats：混合数据四行计数正确，total 合计 = 4', async () => {
  const { sceneStats } = await mod();
  assert.equal(typeof sceneStats, 'function', 'sceneStats 不存在（1.3 还没实现）');
  const journals = [
    { chatId: 'group:g1', kind: 'chat', role: 'user', text: '群里一句' },
    { chatId: 'group:g1', kind: 'chat', role: 'bot', text: '群里回一句' },
    { chatId: 'c2c:1:abc', kind: 'chat', role: 'user', text: '私聊一句' },
    { chatId: 'guild:9', kind: 'chat', role: 'user', text: '频道一句' },
  ];
  const out = sceneStats({ journals });
  const by = (s) => out.find((x) => x.scene === s) || {};
  assert.equal(by('group').episodes, 2);
  assert.equal(by('c2c').episodes, 1);
  assert.equal(by('guild').episodes, 1);
  assert.equal(by('group').label, '群聊');
  assert.equal(by('c2c').label, '私聊');
  assert.equal(by('guild').label, '频道');
  assert.equal(out.reduce((a, x) => a + x.total, 0), 4, 'total 合计应等于 4 条');
  /** 没数据的场景不产生行（与 sourceStats 同口径，不造 0 条空行） */
  assert.ok(!out.some((x) => x.scene === 'unknown'), '没有未知来源就不该有未知行');
});

test('T2b sceneStats：扩展记忆没有会话 → 落 unknown；摘要单独计', async () => {
  const { sceneStats } = await mod();
  const out = sceneStats({
    extRows: [{ extId: 'bili', rows: [{ text: '看了个视频', src: 'ext:bili' }] }],
    journals: [{ chatId: 'group:1', kind: 'digest', role: 'digest', text: '那天摘要' }],
  });
  const by = (s) => out.find((x) => x.scene === s) || {};
  assert.equal(by('unknown').extFacts, 1, '扩展记忆没有 chatId，只能算未知');
  assert.equal(by('group').digest, 1);
  assert.equal(out.reduce((a, x) => a + x.total, 0), 2);
});

/* ---------------- T3（关键守卫：改前就该绿） ---------------- */

test('T3 守卫：sourceStats 输出逐字节不变（只是新增维度，没动既有口径）', () => {
  const extRows = [
    { extId: 'bili', rows: [{ text: '看了个视频', src: 'ext:bili' }, { text: '又看一个', src: 'ext:bili' }] },
    { extId: 'song', rows: [{ text: '唱了首歌' }] },
    { extId: 'blank', rows: [{ text: '   ' }, null] },
  ];
  const journals = [
    { chatId: 'group:1', kind: 'chat', role: 'user', text: '聊了什么' },
    { chatId: 'group:1', kind: 'chat', role: 'bot', text: '回了什么' },
    { chatId: 'group:1', kind: 'digest', role: 'digest', text: '那天的摘要' },
    { chatId: 'c2c:1:a', kind: 'chat', role: 'user', text: '  ' },
  ];

  const a = sourceStats({ extRows, journals });
  const b = sourceStats({ extRows, journals });
  assert.deepEqual(a, b, '同样输入跑两遍必须同结果（纯函数）');

  /** 逐字节钉死改前的形态：字段集合与每个值都不许动 */
  assert.deepEqual(a, [
    { source: 'ext:bili', label: 'bili', extFacts: 2, episodes: 0, digest: 0, total: 2 },
    { source: 'ext:song', label: 'song', extFacts: 1, episodes: 0, digest: 0, total: 1 },
    { source: 'unknown', label: '来源未知', extFacts: 0, episodes: 2, digest: 1, total: 3 },
  ]);
  assert.deepEqual(
    Object.keys(a[0]),
    ['source', 'label', 'extFacts', 'episodes', 'digest', 'total'],
    '字段集合与顺序都不许变',
  );
  /** 序列化形态也钉一次：面板与既有测试读的就是它 */
  assert.equal(
    JSON.stringify(a),
    '[{"source":"ext:bili","label":"bili","extFacts":2,"episodes":0,"digest":0,"total":2},'
    + '{"source":"ext:song","label":"song","extFacts":1,"episodes":0,"digest":0,"total":1},'
    + '{"source":"unknown","label":"来源未知","extFacts":0,"episodes":2,"digest":1,"total":3}]',
  );
});
/**
 * 039 · 1.3 接线测试：`stats.sources` 真的返回 `scenes`，且场景失败不拖垮来源统计。
 *
 * 三条要钉的：
 *   · `scenes` 与 `sources` **并存**（既有字段一个字节都没动）；
 *   · `journal.listChat('', 0)` 的 `0` = 不限条数（传 500 会漏旧记录）；
 *   · 读 journal 失败时仍 `ok:true` + `scenes: []`，不能让整块来源统计失败。
 */

const noop = () => {};

/**
 * @param {{journal?: 'ok'|'broken'}} opts
 *   `broken`：把 journal 的库文件占成一个目录，`open()` 必失败——
 *   验证的是「读不到 journal 也要出结果」这个对外契约。
 */
async function boot({ journal = 'ok' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-scene-wire-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const cleanups = [];

  writeFileSync(join(data, 'config.json'), JSON.stringify({ server: { port: 17351 }, memory: {} }), 'utf8');
  writeFileSync(join(data, 'memory.json'), JSON.stringify({ global: [], chats: {}, meta: { global: {}, chats: {} }, personas: {}, authz: {} }), 'utf8');
  mkdirSync(join(data, 'ext-memory'), { recursive: true });
  writeFileSync(join(data, 'ext-memory', 'bili.json'), JSON.stringify({
    version: 1,
    rows: [{ text: '看了个视频', src: 'ext:bili', w: 1, at: 1000, until: 0, expiredBy: '' }],
    meta: {},
  }), 'utf8');

  if (journal === 'ok') {
    /** 用真 journal 模块落几条，让场景维度有真数据可判 */
    const { createJournal } = await import('../src/journal.js');
    const j = createJournal({ file: join(data, 'journal.sqlite') });
    j.add({ chatId: 'group:g1', text: '群里说的', kind: 'chat', role: 'user' });
    j.add({ chatId: 'group:g1', text: '群里回的', kind: 'chat', role: 'bot' });
    j.add({ chatId: 'c2c:1:abc', text: '私聊说的', kind: 'chat', role: 'user' });
    j.add({ chatId: 'guild:9', text: '频道说的', kind: 'chat', role: 'user' });
    try { j.close(); } catch { /* 关不掉不影响断言 */ }
  } else {
    /** 目录占位：sqlite 打不开 → journal 自己会回落成空，宿主这边也不许炸 */
    mkdirSync(join(data, 'journal.sqlite'), { recursive: true });
  }

  const routes = new Map();
  const ctx = {
    agents: { get: () => null, list: () => [], create: async () => ({ id: 'a', ctx: {} }) },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: () => noop },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
    config: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    effect: (cb) => { if (typeof cb === 'function') { const off = cb(); if (typeof off === 'function') cleanups.push(off); } return noop; },
    on: () => noop,
    dataDir: data,
    dir,
  };
  const host = await import(`../src/host.js?scene=${Date.now()}-${Math.random()}`);
  host.apply(ctx);

  const quick = async (op, arg) => {
    const res = { statusCode: 0, headers: {}, setHeader() {}, end(s) { this.body = JSON.parse(s); } };
    const req = {
      method: 'POST',
      url: '/roost/api/quick',
      headers: { host: '127.0.0.1:8931' },
      async *[Symbol.asyncIterator]() { yield JSON.stringify({ viaExt: '@panel', op, arg }); },
    };
    await routes.get('/roost/api/quick')(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    return res.body;
  };

  return {
    quick, data,
    done: () => {
      for (const c of cleanups) { try { c(); } catch {} }
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test('T4 stats.sources 返回 scenes，且 sources 仍然在', async (t) => {
  const b = await boot();
  t.after(b.done);
  const r = await b.quick('stats.sources', {});
  assert.equal(r.ok, true, r.message);
  /** 既有字段一个都不能少 */
  assert.ok(Array.isArray(r.sources), 'sources 不见了');
  assert.ok(r.sources.some((x) => x.source === 'ext:bili'), '既有来源分组还在');
  /** 新字段 */
  assert.ok(Array.isArray(r.scenes), 'scenes 不存在（1.3 还没接线）');
  const by = (s) => r.scenes.find((x) => x.scene === s) || {};
  assert.equal(by('group').episodes, 2, '两条群聊');
  assert.equal(by('c2c').episodes, 1, '一条私聊');
  assert.equal(by('guild').episodes, 1, '一条频道');
  assert.equal(by('unknown').extFacts, 1, '扩展记忆没有会话 → 未知');
  assert.equal(r.scenes.reduce((a, x) => a + x.total, 0), 5, '合计 = 4 条日记 + 1 条扩展');
});

test('T4b journal 读不到时仍 ok:true 且 scenes 是数组（不连累来源统计）', async (t) => {
  const b = await boot({ journal: 'broken' });
  t.after(b.done);
  const r = await b.quick('stats.sources', {});
  assert.equal(r.ok, true, `场景失败不该让整块失败：${r.message}`);
  assert.ok(Array.isArray(r.scenes), 'scenes 必须还是数组');
  assert.ok(Array.isArray(r.sources), 'sources 必须还在');
  assert.ok(r.sources.some((x) => x.source === 'ext:bili'), '扩展来源照常统计');
});
