// 批25 · 249：图库整理缩略图阈值死区 + 尺寸文案按错误分档 + streak 并发封顶。
//
// 死区：base64 长度 = 4 * ceil(n / 3)，MAX_B64 = 400_000 对应原图 300,000 字节。
// 前端 THUMB_MIN 以前是 700 * 1024，原图 300,001 ~ 716,800 字节既超上限又不生缩略图，
// 整理永远报「图太大」。这里把阈值 / 常量 / 文案 / 计数全部钉死，防再次漂移。

import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 用命名空间导入而不是具名导入：这样在基线红树（还没导出 MAX_B64 / VISION_MAX_BYTES /
 * 这两个纯函数）上，本文件也能整体加载并逐条跑出红/绿，而不是在 import 阶段就整文件挂掉。
 */
import * as gallery from '../src/gallery-organize.js';
import * as extLlm from '../src/ext-llm.js';

const {
  MAX_B64, VISION_MAX_BYTES, imageForVision, createOrganizeJob, isImageSizeError, streakHintFor,
} = gallery;
const EXT_LLM_MAX_B64 = extLlm.MAX_B64;

const CLIENT_TS = readClientSource('client-src/client.ts');
const CLIENT_JS = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');

/** 读源码里的 const 数值常量（去掉数字分隔符后按十进制算） */
function constNumber(text, name) {
  const line = text.split('\n').find((l) => l.includes('const ' + name + ' ='));
  assert.ok(line, '找不到 const ' + name);
  const expr = line.slice(line.indexOf('=', line.indexOf('const ' + name)) + 1).replace(/;.*$/, '').trim();
  assert.match(expr, /^[0-9_ +*()\/.-]+$/, name + ' 只应是纯数字算式：' + expr);
  const v = Function('"use strict"; return (' + expr.replace(/_/g, '') + ');')();
  assert.equal(typeof v, 'number');
  return v;
}

function tmpDir() {
  return mkdtempSync(join(tmpdir(), 'roost-b25-gallery-'));
}

function imagePath(dir, name, bytes) {
  const p = join(dir, name);
  writeFileSync(p, Buffer.alloc(bytes, 7));
  return p;
}

const SIZE_MSG = '图太大（base64 683KB，上限 400KB）——这是图片尺寸问题，不是模型能力问题；打开一次图库页会自动生成缩略图，之后就能整理了';

test('阈值契约：client-src 与产物 client.js 的 THUMB_MIN 都是精确 300_000（不是 700KiB / 300KiB）', () => {
  assert.equal(constNumber(CLIENT_TS, 'THUMB_MIN'), 300_000);
  assert.equal(constNumber(CLIENT_JS, 'THUMB_MIN'), 300_000);
  const line = CLIENT_TS.split('\n').find((l) => l.includes('const THUMB_MIN ='));
  assert.equal(line.includes('1024'), false, '不得写成 300 * 1024（会留 300,001~307,199 死区）');
  assert.equal(line.includes('700'), false, '不得回到 700 * 1024');
});

test('常量对齐：ext-llm 与 gallery-organize 的 MAX_B64 同为 400_000，VISION_MAX_BYTES=300_000 且 THUMB_MIN 不大于它', () => {
  assert.equal(MAX_B64, 400_000);
  assert.equal(EXT_LLM_MAX_B64, MAX_B64);
  assert.equal(VISION_MAX_BYTES, 300_000);
  const thumbMin = constNumber(CLIENT_TS, 'THUMB_MIN');
  assert.ok(thumbMin <= VISION_MAX_BYTES, '阈值高于安全上限就会留死区');
  assert.ok(thumbMin >= 300_000, '阈值必须覆盖到 300,000 字节');
});

test('算术边界：300,000B 的 base64 恰好 400,000 字符不超限，300,001B 变 400,004 字符超限', () => {
  assert.equal(Buffer.alloc(300_000).toString('base64').length, 400_000);
  assert.equal(Buffer.alloc(300_001).toString('base64').length, 400_004);
  assert.ok(Buffer.alloc(300_000).toString('base64').length <= MAX_B64, '300,000B 应能直接送模型');
  assert.ok(Buffer.alloc(300_001).toString('base64').length > MAX_B64, '300,001B 正是死区起点，必须进缩略图队列');
  assert.equal(VISION_MAX_BYTES, 300_000, '安全上限必须等于「base64 仍不超限」的最大原图字节数');
});

test('imageForVision：300,000B 原图无缩略图可读，300,001B 就抛「图太大」（maxB64 判定仍是 >）', () => {
  const dir = tmpDir();
  try {
    const ok = imagePath(dir, 'ok.png', 300_000);
    const r = imageForVision(ok, 'ok.png', { maxB64: MAX_B64 });
    assert.equal(r.data.length, 400_000);
    assert.equal(r.thumb, false);
    assert.equal(r.mediaType, 'image/png');

    const edge = imagePath(dir, 'edge.png', 300_001);
    assert.throws(() => imageForVision(edge, 'edge.png', { maxB64: MAX_B64 }), /图太大/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('imageForVision：约 500KB 原图无缩略图仍抛尺寸错，文案含大小/上限/缩略图指引且不劝换模型', () => {
  const dir = tmpDir();
  try {
    const big = imagePath(dir, 'big.jpg', 500 * 1024);
    let err = null;
    try { imageForVision(big, 'big.jpg', { maxB64: MAX_B64 }); } catch (e) { err = e; }
    assert.ok(err, '500KB 原图必须报错，保持既有行为');
    const msg = String(err.message);
    assert.match(msg, /^图太大（base64 683KB，上限 400KB）/);
    assert.match(msg, /打开一次图库页会自动生成缩略图/);
    assert.match(msg, /这是图片尺寸问题，不是模型能力问题/);
    assert.equal(msg.includes('换一个能看图的模型'), false, '尺寸错不该建议换模型');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('imageForVision：有合法缩略图（>1024B）时优先用缩略图，原图 500KB 也不抛', () => {
  const dir = tmpDir();
  try {
    const big = imagePath(dir, 'big.png', 500 * 1024);
    const thumb = join(dir, 'big-thumb.jpg');
    const tb = Buffer.alloc(4096, 2);
    writeFileSync(thumb, tb);
    const r = imageForVision(big, 'big.png', { maxB64: MAX_B64, thumbPath: thumb });
    assert.equal(r.thumb, true);
    assert.equal(r.mediaType, 'image/jpeg');
    assert.equal(r.data.length, tb.toString('base64').length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('imageForVision：缩略图为空/过小（≤1024B）不算数，退回原图仍抛尺寸错', () => {
  const dir = tmpDir();
  try {
    const big = imagePath(dir, 'big.png', 500 * 1024);
    const empty = join(dir, 'empty.jpg');
    writeFileSync(empty, Buffer.alloc(0));
    assert.throws(() => imageForVision(big, 'big.png', { maxB64: MAX_B64, thumbPath: empty }), /图太大/);
    const small = join(dir, 'small.jpg');
    writeFileSync(small, Buffer.alloc(1024, 1));
    assert.throws(() => imageForVision(big, 'big.png', { maxB64: MAX_B64, thumbPath: small }), /图太大/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isImageSizeError / streakHintFor：尺寸错不劝换模型，其它错保留换模型建议', () => {
  const sizeErr = new Error(SIZE_MSG);
  const otherErr = new Error('宿主没有暴露 llm（DSH 版本太旧或模型服务没就绪）');
  assert.equal(isImageSizeError(sizeErr), true);
  assert.equal(isImageSizeError(SIZE_MSG), true);
  assert.equal(isImageSizeError(otherErr), false);
  assert.equal(isImageSizeError(new Error('当前模型（x）不支持图片输入，换一个能看图的模型')), false);
  assert.equal(isImageSizeError(undefined), false);

  const sh = streakHintFor(sizeErr);
  assert.equal(sh.includes('换一个能看图的模型'), false, '尺寸错不能劝用户换模型');
  assert.match(sh, /缩略图|换小一点的图/, '要给出尺寸侧的可操作指引');
  assert.match(streakHintFor(otherErr), /换一个能看图的模型再试/);
});

test('任务中止：最后一条是尺寸错时不出现「换一个能看图的模型」，改用尺寸指引，原始 reason 不改', async () => {
  const job = createOrganizeJob({
    items: Array.from({ length: 10 }, (_, i) => ({ seq: i + 1, file: 'p' + (i + 1) + '.png' })),
    worker: async () => { throw new Error(SIZE_MSG); },
    apply: () => {},
    concurrency: 1,
    maxStreak: 3,
  });
  await job.start();
  const p = job.progress();
  assert.equal(p.aborted, true);
  assert.equal(p.failed, 3);
  assert.match(p.message, /连续失败 3 张/);
  assert.equal(p.message.includes('换一个能看图的模型'), false);
  assert.match(p.message, /缩略图|换小一点的图/);
  assert.equal(p.errors[0].reason, SIZE_MSG, 'state.errors 保留原始错误文案');
});

test('任务中止：非尺寸错（模型不支持图片）中止文案仍给出「换一个能看图的模型再试」', async () => {
  const job = createOrganizeJob({
    items: Array.from({ length: 10 }, (_, i) => ({ seq: i + 1 })),
    worker: async () => { throw new Error('当前模型（deepseek-flash）不支持图片输入'); },
    apply: () => {},
    concurrency: 1,
    maxStreak: 2,
  });
  await job.start();
  const p = job.progress();
  assert.equal(p.aborted, true);
  assert.match(p.message, /连续失败 2 张/);
  assert.match(p.message, /换一个能看图的模型再试/);
});

test('并发 streak：两个在途任务同时失败时中止文案是「连续失败 5 张」不是 6，failed 按真实处理数计且 percent 自洽', async () => {
  const seen = [];
  const logs = [];
  const total = 12;
  const job = createOrganizeJob({
    items: Array.from({ length: total }, (_, i) => ({ seq: i + 1, file: 'p' + (i + 1) + '.png' })),
    worker: async (it) => {
      seen.push(it.seq);
      /** 可控延迟：两路在同一个定时器阶段先后失败，确保同时有 2 张在途 */
      await new Promise((r) => setTimeout(r, 10));
      throw new Error('图太大（第' + it.seq + '张）');
    },
    apply: () => {},
    log: (m) => logs.push(m),
    concurrency: 2,
  });
  await job.start();
  const p = job.progress();
  assert.equal(p.aborted, true);
  assert.equal(seen.length, 6, '并发 2：到第 5 张时另一路已在途，最多处理 6 张');
  assert.equal(p.failed, 6, '两路在途都真实失败了，failed 如实记 2 张（不丢已处理项）');
  assert.equal(p.done, 0);
  assert.equal(p.percent, Math.round(((p.done + p.failed) / p.total) * 100), 'percent 必须与 done+failed 口径自洽');
  assert.match(p.message, /连续失败 5 张/);
  assert.equal(/连续失败\s*6\s*张/.test(p.message), false, '不能出现「连续失败 6 张」');
  assert.match(p.message, /图太大（第5张）/, '中止文案保留先触发上限那一张的原因');
  assert.equal(p.message.includes('第6张'), false, '后到的在途失败不能二次覆盖中止文案');
  assert.equal(p.message.includes('换一个能看图的模型'), false);
  assert.equal(logs.filter((m) => m.includes('图库整理中止')).length, 1, '中止日志只打一次');
  assert.ok(p.errors.length <= 5);
});

test('并发 streak：maxStreak=3 时同样封顶为「连续失败 3 张」，在途第 4 张只记 failed 不改文案', async () => {
  const logs = [];
  const job = createOrganizeJob({
    items: Array.from({ length: 10 }, (_, i) => ({ seq: i + 1 })),
    worker: async (it) => {
      await new Promise((r) => setTimeout(r, 10));
      throw new Error('图太大（第' + it.seq + '张）');
    },
    apply: () => {},
    log: (m) => logs.push(m),
    concurrency: 2,
    maxStreak: 3,
  });
  await job.start();
  const p = job.progress();
  assert.equal(p.aborted, true);
  assert.equal(p.failed, 4);
  assert.match(p.message, /连续失败 3 张/);
  assert.equal(p.message.includes('连续失败 4'), false);
  assert.match(p.message, /第3张/);
  assert.equal(p.message.includes('第4张'), false);
  assert.equal(logs.filter((m) => m.includes('图库整理中止')).length, 1);
  assert.equal(p.percent, Math.round(((p.done + p.failed) / p.total) * 100));
});
