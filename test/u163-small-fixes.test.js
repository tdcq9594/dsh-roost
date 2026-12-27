/**
 * 163 · 错漏小修合集（item 2 must 透传 / item 3 U30 残余 / item 4 C-06 文案）。
 *
 * 行为类用例直接 import 产物 `src/*.js`；接线类用例读 `ts-src/host.ts`
 * 源码（先经 TypeScript transpile 去注释）做下标/切片断言。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { createMerger } from '../src/roost-merge.js';
import { createTurnControl } from '../src/turn-control.js';
import { createPayloadBuilder } from '../src/roost-payload.js';
import * as payloadMod from '../src/roost-payload.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const readSrc = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const codeOf = (rel) => ts.transpileModule(readSrc(rel), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: true },
}).outputText;
const between = (src, a, b, label) => {
  const at = src.indexOf(a);
  assert.ok(at >= 0, `${label || ''} 找不到起始锚点：${a}`);
  const end = src.indexOf(b, at);
  assert.ok(end > at, `${label || ''} 找不到结束锚点：${b}`);
  return src.slice(at, end);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- item 2 · must 透传 ---------------- */

test('163-2a createMerger：batch.mode 取自末条只读 mode（must 可读，非 must 为空串），既有字段不变', async () => {
  const got = [];
  const m = createMerger({
    waitSec: 0.05, maxSec: 0.2, trackBusy: true, steerInGroup: true,
    onSteer: async (_id, b) => { got.push(b); return true; },
    onFlush: () => {},
  });
  try {
    m.add({ content: '第一条', chat: { chatId: 'g1', kind: 'group' } }, { force: true });
    assert.equal(got.length, 0, '第一条走 onFlush 置 busy');
    m.add({ content: '@你 在吗', chat: { chatId: 'g1', kind: 'group' }, mode: 'must' }, { force: true });
    await sleep(20);
    assert.equal(got.length, 1);
    assert.equal(got[0].mode, 'must', 'batch.mode 必须带出末条 mode');
    m.add({ content: '随便聊聊', chat: { chatId: 'g1', kind: 'group' } }, { force: true });
    await sleep(20);
    assert.equal(got.length, 2);
    assert.equal(got[1].mode, '', '非 must 不得伪造成 must');
    assert.equal(typeof got[1].text, 'string');
    assert.ok(Array.isArray(got[1].refs));
    assert.equal(typeof got[1].steerText, 'string');
    assert.equal(got[1].count, 1);
  } finally { m.dispose(); }
});

test('163-2b 透传闭环：merger 产出的 batch.mode 喂给 tryInterrupt——must 命中、非 must 拒绝、私聊放行', async () => {
  const batches = [];
  const m = createMerger({
    waitSec: 0.05, maxSec: 0.2, trackBusy: true, steerInGroup: true,
    onSteer: async (_id, b) => { batches.push(b); return true; },
    onFlush: () => {},
  });
  try {
    m.add({ content: '首条', chat: { chatId: 'g2', kind: 'group' } }, { force: true });
    m.add({ content: '@你 看下', chat: { chatId: 'g2', kind: 'group' }, mode: 'must' }, { force: true });
    m.add({ content: '路过', chat: { chatId: 'g2', kind: 'group' } }, { force: true });
    await sleep(30);
  } finally { m.dispose(); }
  assert.equal(batches.length, 2);
  const gate = (kind, mode) => {
    const tc = createTurnControl({});
    const key = kind === 'c2c' ? 'c9' : 'g9';
    tc.begin(key, { chatId: key, senderId: 'u1', bucket: 'member', kind });
    tc.setStage(key, 'model');
    return tc.tryInterrupt(key, { senderId: 'u2', bucket: 'member', mode });
  };
  assert.equal(gate('group', batches[0].mode).interrupted, true, 'must 命中门');
  assert.equal(gate('group', batches[1].mode).interrupted, false, '非 must 不命中');
  assert.equal(gate('c2c', batches[1].mode).interrupted, true, '私聊不受影响');
});

test('163-2c host 接线：deliverFromRoost 把 verdict.mode 写成只读字段；onSteer 读 batch.mode', () => {
  const HOST = codeOf('ts-src/host.ts');
  const deliver = between(HOST, 'function deliverFromRoost(evt) {', 'async function deliverBatch(batch) {', 'deliverFromRoost');
  const dec = deliver.indexOf('roostDecider.check(evt)');
  assert.ok(dec >= 0, '缺 roostDecider.check(evt)');
  const attachModeAt = deliver.indexOf("attach('mode', verdictMode)");
  assert.ok(attachModeAt > dec, 'mode 必须在 verdict 之后挂到事件上');
  const addAt = deliver.indexOf('roostMerger.add(');
  assert.ok(addAt > attachModeAt, 'mode 必须在 roostMerger.add 之前挂上');
  const prop = deliver.slice(deliver.indexOf('const attach ='), addAt);
  assert.match(prop, /Object\.defineProperty\(queued, key,\s*\{[\s\S]*?writable:\s*false/, 'mode 必须只读（writable:false）');
  assert.match(prop, /enumerable:\s*false/, 'mode 非枚举');
  const seg = between(HOST, 'onSteer: async (chatId, batch) =>', 'onFlush: (_chatId, batch) =>', 'onSteer');
  assert.match(seg, /batch\?\.mode\s*\?\?/, 'onSteer 必须读 batch.mode');
  const bmAt = seg.indexOf('batch?.mode');
  const msgAt = seg.indexOf('batch?.msg?.mode');
  assert.ok(bmAt >= 0 && bmAt < msgAt, 'batch.mode 优先于旧 batch.msg.mode 兜底');
});

/* ---------------- item 3 · U30 残余（compressImages:false 全链不预处理） ---------------- */

test('163-3a skipInboundImagePrepare：不超限原样直通（GIF 不抽帧）、超限判 too-large、非法输入 unreadable', async () => {
  const fn = payloadMod.skipInboundImagePrepare;
  assert.equal(typeof fn, 'function', 'roost-payload 必须导出 skipInboundImagePrepare');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const gif = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(16)]);
  const a = await fn({ buf: png, mime: 'image/png', maxBytes: 1024 });
  assert.equal(a.ok, true);
  assert.equal(a.shrunk, false);
  assert.equal(a.parts.length, 1);
  assert.equal(a.parts[0].buf, png);
  assert.equal(a.parts[0].mediaType, 'image/png');
  assert.equal(a.parts[0].kind, 'whole');
  const g = await fn({ buf: gif, mime: 'image/gif', maxBytes: 1024 });
  assert.equal(g.ok, true);
  assert.equal(g.parts.length, 1, 'GIF 不得抽帧');
  assert.equal(g.parts[0].mediaType, 'image/gif');
  assert.equal(g.parts[0].buf, gif);
  assert.deepEqual(await fn({ buf: Buffer.alloc(2048), mime: 'image/png', maxBytes: 1024 }), { ok: false, reason: 'too-large' }, '超限不压缩不分段');
  assert.deepEqual(await fn({ buf: 'x', maxBytes: 1024 }), { ok: false, reason: 'unreadable' });
  assert.deepEqual(await fn({ buf: Buffer.alloc(0), maxBytes: 1024 }), { ok: false, reason: 'unreadable' });
});

test('163-3b payload builder 注入 skipInboundImagePrepare：小 GIF 原样直通、超限图 too-large 占位', async () => {
  const fn = payloadMod.skipInboundImagePrepare;
  assert.equal(typeof fn, 'function', 'roost-payload 必须导出 skipInboundImagePrepare');
  const dir = mkdtempSync(join(tmpdir(), 'roost-163-img-'));
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  try {
    const gif = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(16)]);
    const bigPng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(1024 * 1024 + 64)]);
    let prep = 0;
    const build = createPayloadBuilder({
      rpc: async () => ({ bucket: 'member' }),
      vision: () => true,
      maxImages: 4,
      maxImageMB: 1,
      retryDelayMs: () => 0,
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        headers: { get: () => 'image/png' },
        arrayBuffer: async () => (String(url).includes('big') ? bigPng : gif),
      }),
      prepareInboundImage: async (args) => { prep += 1; return await fn(args); },
    });
    const p = await build({
      chat: { kind: 'group', chatId: 'g1' }, sender: { openid: 'u1' }, msgId: 'MG1', content: '看图',
      attachments: [{ type: 'image', url: 'http://img.local/1.gif', contentType: 'image/png' }],
    }, { send: async () => ({}) });
    assert.equal(prep, 1);
    assert.equal(p.images.length, 1);
    assert.equal(p.images[0].mediaType, 'image/gif');
    assert.equal(p.images[0].failed, undefined);
    assert.equal(p.images[0].data, gif.toString('base64'), '原 GIF 字节直通，不抽帧');

    const p2 = await build({
      chat: { kind: 'group', chatId: 'g1' }, sender: { openid: 'u1' }, msgId: 'MG2', content: '大图',
      attachments: [{ type: 'image', url: 'http://img.local/big.png', contentType: 'image/png' }],
    }, { send: async () => ({}) });
    assert.equal(prep, 2);
    assert.equal(p2.images.length, 1);
    assert.equal(p2.images[0].failed, true);
    assert.equal(p2.images[0].reason, 'too-large', '关闭压缩时超限不压、不分段');
  } finally {
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

test('163-3c host 接线：createPayloadBuilder 注入 prepareInboundImage，compressImages:false 走不预处理直通', () => {
  const HOST = codeOf('ts-src/host.ts');
  assert.match(HOST, /import\s*\{[^}]*\bprepareInboundImage\b[^}]*\}\s*from\s*'\.\/image-compress\.js'/, 'host 需从 image-compress 导入 prepareInboundImage');
  assert.match(HOST, /import\s*\{[^}]*\bskipInboundImagePrepare\b[^}]*\}\s*from\s*'\.\/roost-payload\.js'/, 'host 需从 roost-payload 导入 skipInboundImagePrepare');
  const callAt = HOST.indexOf('const buildFromRoost = createPayloadBuilder({');
  const idx = HOST.indexOf('prepareInboundImage:', callAt);
  assert.ok(callAt >= 0 && idx > callAt, 'createPayloadBuilder 需注入 prepareInboundImage');
  const seg = HOST.slice(idx, idx + 500);
  const guardAt = seg.indexOf('cfg.roostHost?.compressImages === false');
  const skipAt = seg.indexOf('skipInboundImagePrepare');
  const callDomAt = seg.indexOf('await prepareInboundImage(');
  assert.ok(guardAt >= 0, '注入的预处理必须守 compressImages 开关');
  assert.ok(skipAt > guardAt, '关闭态返回 skipInboundImagePrepare（不预处理直通）');
  assert.ok(callDomAt > skipAt, '默认态仍走 prepareInboundImage');
});

/* ---------------- item 4 · C-06 文案 ---------------- */

test('163-4 C-06 文案：ext-market-pkg-cache 断言消息与标题/现行实现一致', () => {
  const src = readSrc('test/ext-market-pkg-cache.test.js');
  const lines = src.split(/\r?\n/);
  assert.ok(lines[248] && lines[248].includes('installInner 结束时清一次（保护本次那份）'), ':249 标题需为 installInner 口径');
  assert.ok(lines[281] && lines[281].includes("'installInner 结束时清一次（保护本次那份）'"), `:282 断言消息应为新文案，实际：${lines[281]}`);
  assert.ok(!src.includes('install 入口必须调一次 sweepPkg'), '旧文案不得残留');
});
