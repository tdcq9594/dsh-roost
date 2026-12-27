/**
 * 任务 043 回归：入站图片失败占位与原始索引编号（036 补口 + #239 P2-3）。
 *
 * 覆盖：
 *   · 第 1 张重试耗尽失败、第 2 张成功 → 失败占位保留原序号，端到端转述标签为【图2】；
 *   · 404 首轮确定性失败 → 占位 reason:'error'，日志不误报「已重试 3 次」；
 *   · 引用图 + 自身图混排 → 标签按原始 index 编号，与数组顺序无关；
 *   · 引用图失败被占位 → dropped.indices 用原始编号，只送自身图；
 *   · createPayloadBuilder 端到端 → payload.images 的 index/from 与转述标签对应；
 *   · 同一原始图多段共享编号、多段部分成功不重复补占位。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPayloadBuilder, describeAttachments } from '../src/roost-payload.js';
import { transcribeChatImages } from '../src/host.js';

/** 1×1 的合法 PNG（补足尾部字节让 base64 > 100 字符，满足转述层 validVision 下限） */
const PNG = Buffer.concat([
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
  Buffer.alloc(64),
]);

/** 引入 host.js 会走真实 fetch 的默认值，统一打桩避免误联网 */
const savedFetch = globalThis.fetch;
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);
test.after(() => { globalThis.fetch = savedFetch; });

const cleanup = (dir) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* 系统回收 */ } };
function freshDataDir() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-043-'));
  process.env.DSH_ROOST_DATA = dir;
  return dir;
}

const okRes = (buf = PNG, type = 'image/png') => ({
  ok: true, status: 200,
  headers: { get: () => type },
  arrayBuffer: async () => buf,
});

const evtOf = (n = 1, msgId = 'MSG1') => ({
  chat: { kind: 'group', chatId: 'g1' },
  sender: { openid: 'u1' },
  msgId,
  content: '看图',
  attachments: Array.from({ length: n }, (_, i) => ({
    type: 'image',
    url: `http://img.local/${i + 1}.png`,
    contentType: 'image/png',
  })),
});

function harness(fetchImpl, extra = {}) {
  const dir = freshDataDir();
  const logs = [];
  const build = createPayloadBuilder({
    rpc: async () => ({ bucket: 'member' }),
    vision: () => true,
    maxImages: 4,
    fetchImpl,
    retryDelayMs: () => 0,
    log: (m) => logs.push(String(m)),
    ...extra,
  });
  return { dir, logs, build };
}

const img = (ch, extra = {}) => ({ data: ch.repeat(160), mediaType: 'image/png', name: `${ch}.png`, ...extra });

test('043-1 第 1 张重试耗尽失败、第 2 张成功：失败占位保留原序号，转述标签为【图2】', async () => {
  const h = harness(async (url) => {
    if (url.endsWith('1.png')) throw new Error('ECONNRESET');
    return okRes();
  });
  try {
    const evt = evtOf(2);
    const p = await h.build(evt, { send: async () => ({}) });
    assert.equal(p.images.length, 2, '失败的第 1 张也要留占位');
    assert.deepEqual(p.images.map((x) => x.index), [0, 1]);
    assert.equal(p.images[0].index, 0);
    assert.equal(p.images[0].from, 'self');
    assert.equal(p.images[0].failed, true);
    assert.equal(p.images[0].reason, 'download', '重试耗尽记 download');
    assert.equal(p.images[0].data, undefined, '失败项不能被当图片喂给模型');
    assert.equal(p.images[1].index, 1, '成功图保留原始序号');
    assert.ok(p.images[1].data, '成功图照旧带 base64');
    assert.equal(p.images[1].failed, undefined);

    const notes = describeAttachments(evt, p.images);
    assert.match(notes[0], /没取到/, '第 1 条说明是没取到');
    assert.match(notes[1], /能看到内容|已存到本地/, '第 2 条说明已取到');

    /** 端到端衔接 036：成功图标签保留原始序号【图2】 */
    const seen = [];
    const r = await transcribeChatImages({
      visionModel: { provider: 'p', model: 'm' },
      vision: true,
      images: p.images,
      llmVision: async (body) => { seen.push(body); return { ok: true, text: '【图2】猫' }; },
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].images.length, 1, '只把成功图送给看图模型');
    assert.equal(seen[0].images[0].label, '【图2】', '成功图保留原始序号');
    assert.deepEqual(r.viewed, [2]);
    assert.deepEqual(r.dropped.indices, [1]);
    assert.ok(r.block.includes('另有 1 张未看'));
    assert.ok(r.block.includes('图片下载或预处理失败 1 张'));
    assert.ok(r.block.includes('未看的原始序号：【图1】'));
  } finally { cleanup(h.dir); }
});

test('043-2 404 首轮确定性失败：占位 reason 为 error，不误报「已重试 3 次」', async () => {
  let calls = 0;
  const h = harness(async () => {
    calls += 1;
    return { ok: false, status: 404, headers: { get: () => '' } };
  });
  try {
    const p = await h.build(evtOf(1), { send: async () => ({}) });
    assert.equal(calls, 1, '404 不重试');
    assert.equal(p.images.length, 1);
    assert.equal(p.images[0].index, 0);
    assert.equal(p.images[0].failed, true);
    assert.equal(p.images[0].reason, 'error', '确定性失败记 error');
    assert.equal(p.images[0].data, undefined);
    const logText = h.logs.join('\n');
    assert.match(logText, /1\/1 张图没取到/);
    assert.doesNotMatch(logText, /已重试 3 次/, '确定性失败不能混进「已重试」统计');
  } finally { cleanup(h.dir); }
});

test('043-3 引用图 + 自身图混排：标签按原始 index 编号，与数组顺序无关', async () => {
  const seen = [];
  const r = await transcribeChatImages({
    visionModel: { provider: 'p', model: 'm' },
    vision: true,
    /** 模拟 cands = [...quoteCands, ...selfCands]，self 只有 1 张、quote index=1 */
    images: [
      { data: 'Q'.repeat(160), mediaType: 'image/png', from: 'quote', index: 1 },
      { data: 'S'.repeat(160), mediaType: 'image/png', from: 'self', index: 0 },
    ],
    llmVision: async (body) => { seen.push(body); return { ok: true, text: '【图1】自身图\n【图2】引用图' }; },
  });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].images.map((x) => x.label), ['【图2】', '【图1】'], '数组第 0 位是引用图，但标签按原始 index 是【图2】');
  assert.deepEqual(seen[0].images.map((x) => x.data.slice(0, 1)), ['Q', 'S']);
  assert.deepEqual([...r.viewed].sort((a, b) => a - b), [1, 2], '两张都被看到，原始编号 1/2');
});

test('043-4 引用图失败被占位：只送自身图【图1】，dropped.indices 用原始编号【图2】', async () => {
  const seen = [];
  const r = await transcribeChatImages({
    visionModel: { provider: 'p', model: 'm' },
    vision: true,
    images: [
      { from: 'quote', index: 1, url: 'http://img.local/quoted.png', failed: true, reason: 'download' },
      { data: 'S'.repeat(160), mediaType: 'image/png', from: 'self', index: 0, url: 'http://img.local/self1.png' },
    ],
    llmVision: async (body) => { seen.push(body); return { ok: true, text: '【图1】自身图' }; },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].images.length, 1, '失败占位不送看图模型');
  assert.equal(seen[0].images[0].label, '【图1】');
  assert.deepEqual(r.viewed, [1]);
  assert.deepEqual(r.dropped.indices, [2], '引用图原始 index=1 → 序号【图2】');
  assert.equal(r.dropped.failed, 1);
  assert.ok(r.block.includes('未看的原始序号：【图2】'));
});

const quoteEvt = () => ({
  chat: { kind: 'group', chatId: 'g1' },
  sender: { openid: 'u1' },
  msgId: 'MSGQ',
  content: '这是啥',
  quoted: '看看这个',
  elements: [{
    type: 'quote',
    attachments: [{ type: 'image', url: 'http://img.local/quoted.png', filename: 'q.png', contentType: 'image/png' }],
  }],
  attachments: [{ type: 'image', url: 'http://img.local/self1.png', contentType: 'image/png' }],
});

test('043-5 端到端 createPayloadBuilder：引用图/自身图 index 与转述标签对应（成功 / 引用图失败）', async () => {
  /** 引用图 + 自身图都成功：payload 里 quote(index=1) 在数组前、self(index=0) 在后 */
  const h1 = harness(async () => okRes());
  try {
    const p = await h1.build(quoteEvt(), { send: async () => ({}) });
    assert.equal(p.images.length, 2);
    assert.deepEqual(p.images.map((x) => [x.from, x.index]), [['quote', 1], ['self', 0]]);
    /** image-refs slot = index + 1：self → 1、quote → 2（与 image-refs.test.js T11 一致） */
    assert.deepEqual(p.images.map((x) => x.index + 1), [2, 1]);
    const seen = [];
    await transcribeChatImages({
      visionModel: { provider: 'p', model: 'm' },
      vision: true,
      images: p.images,
      llmVision: async (body) => { seen.push(body); return { ok: true, text: '看图结果' }; },
    });
    assert.deepEqual(seen[0].images.map((x) => x.label), ['【图2】', '【图1】']);
  } finally { cleanup(h1.dir); }

  /** 引用图 404 失败：占位 index=1，自身图 index=0 标【图1】 */
  const h2 = harness(async (url) => (
    url.endsWith('quoted.png')
      ? { ok: false, status: 404, headers: { get: () => '' } }
      : okRes()
  ));
  try {
    const p = await h2.build(quoteEvt(), { send: async () => ({}) });
    assert.equal(p.images.length, 2, '引用图失败也留占位');
    assert.deepEqual(p.images.map((x) => [x.from, x.index, Boolean(x.failed)]), [['quote', 1, true], ['self', 0, false]]);
    assert.equal(p.images[0].reason, 'error');
    assert.equal(p.images[0].data, undefined);
    assert.deepEqual(p.quotedImageUrls, [], '失败引用图不进附上列表');
    const seen = [];
    const r = await transcribeChatImages({
      visionModel: { provider: 'p', model: 'm' },
      vision: true,
      images: p.images,
      llmVision: async (body) => { seen.push(body); return { ok: true, text: '【图1】自身图' }; },
    });
    assert.equal(seen[0].images.length, 1);
    assert.equal(seen[0].images[0].label, '【图1】');
    assert.deepEqual(r.dropped.indices, [2]);
    assert.ok(r.block.includes('未看的原始序号：【图2】'));
  } finally { cleanup(h2.dir); }
});

test('043-6 同一原始图多段共享编号；多段部分成功不重复补占位', async () => {
  /** 多段成功：同 index=1 的两段共享【图2】，viewed 去重 */
  const seen = [];
  const r = await transcribeChatImages({
    visionModel: { provider: 'p', model: 'm' },
    vision: true,
    images: [img('A', { index: 1, from: 'self' }), img('B', { index: 1, from: 'self' })],
    llmVision: async (body) => { seen.push(body); return { ok: true, text: '【图2】长图' }; },
  });
  assert.deepEqual(seen[0].images.map((x) => x.label), ['【图2】', '【图2】'], '多段共享同一原始编号');
  assert.deepEqual(r.viewed, [2], 'viewed 按原始编号去重');

  /** 多段部分成功：第 1 段有效、第 2 段空 → 已有成功段，不再补失败占位 */
  const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(32)]);
  const h = harness(async () => okRes(gif, 'image/gif'), {
    prepareInboundImage: async () => ({
      ok: true,
      shrunk: false,
      parts: [
        { buf: PNG, mediaType: 'image/png', kind: 'long-part' },
        { buf: Buffer.alloc(0), mediaType: 'image/png', kind: 'long-part' },
      ],
    }),
  });
  try {
    const p = await h.build(evtOf(1), { send: async () => ({}) });
    assert.equal(p.images.length, 1, '多段部分成功不重复补占位');
    assert.equal(p.images[0].index, 0);
    assert.equal(p.images[0].failed, undefined);
    assert.ok(p.images[0].data);
    assert.match(h.logs.join('\n'), /1\/1 张图没取到/);
  } finally { cleanup(h.dir); }
});
