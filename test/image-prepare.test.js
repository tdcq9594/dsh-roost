/**
 * 入站图片统一预处理（072 · U30）：GIF 优先抽帧 / 长图分段 / 普通图压缩 /
 * 单图失败隔离。
 *
 * 不依赖真实 ffmpeg：用注入的假 runner（写假输出）+ 注入 probe 尺寸函数。
 * 既有 `image-compress.test.js` 6 条保持零改动（`shrinkImage` 语义不变）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { prepareInboundImage } from '../src/image-compress.js';
import { createPayloadBuilder } from '../src/roost-payload.js';

const cleanup = (dir) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* 系统回收 */ } };
const freshDataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-imgprepare-'));
  process.env.DSH_ROOST_DATA = dir;
  return dir;
};

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

/** 构造一个块结构合法、能被 countGifFrames 数出 frames 帧的极小 GIF */
function gifBuf(frames = 4, w = 10, h = 10) {
  const parts = [Buffer.from('GIF89a', 'latin1')];
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(w, 0);
  lsd.writeUInt16LE(h, 2);
  parts.push(lsd);
  for (let i = 0; i < frames; i++) {
    parts.push(Buffer.from([0x2c]));
    const desc = Buffer.alloc(9);
    desc.writeUInt16LE(w, 4);
    desc.writeUInt16LE(h, 6);
    parts.push(desc);
    parts.push(Buffer.from([0x02, 0x02, 0x44, 0x01, 0x00]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

function makeRunner({ bytes = JPG, fail = false } = {}) {
  const calls = [];
  const run = async (exe, args) => {
    calls.push({ exe, args: [...args] });
    if (fail) throw new Error('fake ffmpeg failed');
    const out = args[args.length - 1];
    const data = typeof bytes === 'function' ? bytes(args, calls.length) : bytes;
    writeFileSync(out, data);
  };
  return { run, calls };
}

const evtOf = (n = 1, msgId = 'MSG1', ext = 'gif') => ({
  chat: { kind: 'group', chatId: 'g1' },
  sender: { openid: 'u1' },
  msgId,
  content: '看图',
  attachments: Array.from({ length: n }, (_, i) => ({
    type: 'image',
    url: `http://img.local/${i + 1}.${ext}`,
    contentType: 'image/png',
  })),
});

test('非 Buffer / 空字节：unreadable，不抛、不找 ffmpeg', async () => {
  let asked = 0;
  const ffmpeg = () => { asked += 1; return 'x'; };
  assert.deepEqual(await prepareInboundImage({ buf: 'not-a-buffer', ffmpeg }), { ok: false, reason: 'unreadable' });
  assert.deepEqual(await prepareInboundImage({ ffmpeg }), { ok: false, reason: 'unreadable' });
  assert.deepEqual(await prepareInboundImage({ buf: Buffer.alloc(0), ffmpeg }), { ok: false, reason: 'unreadable' });
  assert.equal(asked, 0);
});

test('普通图未超限：直通原图、shrunk false、完全不找 ffmpeg', async () => {
  let asked = 0;
  const r = await prepareInboundImage({
    buf: PNG,
    mime: 'image/png',
    maxBytes: 5 * 1024 * 1024,
    ffmpeg: () => { asked += 1; return 'should-not-be-called'; },
  });
  assert.equal(r.ok, true);
  assert.equal(r.shrunk, false);
  assert.equal(r.fromBytes, PNG.length);
  assert.equal(r.parts.length, 1);
  assert.equal(r.parts[0].kind, 'whole');
  assert.equal(r.parts[0].mediaType, 'image/png');
  assert.equal(r.parts[0].buf, PNG);
  assert.equal(asked, 0, '未超限的普通图必须零开销，不找 ffmpeg');

  const r2 = await prepareInboundImage({ buf: PNG, mime: '', maxBytes: 1024, ffmpeg: () => { asked += 1; return 'x'; } });
  assert.equal(r2.parts[0].mediaType, 'image/png', 'mime 缺省按 image/png');
  assert.equal(asked, 0);
});

test('普通图超限：走压缩路径产出 jpeg（shrunk true），临时目录干净清理', async () => {
  const big = Buffer.concat([PNG, Buffer.alloc(2048, 0xaa)]);
  const { run, calls } = makeRunner();
  let tempDir = '';
  const r = await prepareInboundImage({
    buf: big,
    mime: 'image/png',
    maxBytes: 1024,
    ffmpeg: () => 'fake-ffmpeg',
    run: async (exe, args) => {
      const input = args[args.indexOf('-i') + 1];
      if (!tempDir) tempDir = dirname(input);
      return await run(exe, args);
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.shrunk, true);
  assert.equal(r.fromBytes, big.length);
  assert.equal(r.parts.length, 1);
  assert.equal(r.parts[0].kind, 'whole');
  assert.equal(r.parts[0].mediaType, 'image/jpeg');
  assert.ok(Buffer.isBuffer(r.parts[0].buf) && r.parts[0].buf.length <= 1024);
  assert.ok(calls.length >= 1, '必须真的调用压缩 runner');
  assert.ok(calls[0].args.some((a) => String(a).includes("scale='min(1600,iw)':-2")));
  assert.equal(existsSync(tempDir), false, 'finally 必须清掉临时目录');
});

test('普通图超限且不可压：无 ffmpeg / runner 全失败 / ffmpeg 抛错 → 收敛 too-large 不抛', async () => {
  const big = Buffer.concat([PNG, Buffer.alloc(2048, 0xaa)]);
  const r1 = await prepareInboundImage({ buf: big, mime: 'image/png', maxBytes: 1024, ffmpeg: () => '' });
  assert.deepEqual(r1, { ok: false, reason: 'too-large' });

  const { run } = makeRunner({ fail: true });
  const r2 = await prepareInboundImage({ buf: big, mime: 'image/png', maxBytes: 1024, ffmpeg: () => 'fake', run });
  assert.deepEqual(r2, { ok: false, reason: 'too-large' });

  const r3 = await prepareInboundImage({
    buf: big,
    mime: 'image/png',
    maxBytes: 1024,
    ffmpeg: () => { throw new Error('no ffmpeg'); },
  });
  assert.deepEqual(r3, { ok: false, reason: 'too-large' });
});

test('GIF 优先抽帧：按字节头嗅探（mime 乱标 png 也认），产出单张 gif-frames', async () => {
  const gif = gifBuf(8, 20, 20);
  const { run, calls } = makeRunner({ bytes: Buffer.from([0xff, 0xd8, 1, 2, 3, 4]) });
  const r = await prepareInboundImage({
    buf: gif,
    mime: 'image/png', // QQ 网关统一标 png 的老坑
    maxBytes: 5 * 1024 * 1024,
    maxGifFrames: 4,
    ffmpeg: () => 'fake-ffmpeg',
    run,
  });
  assert.equal(r.ok, true);
  assert.equal(r.shrunk, true);
  assert.equal(r.fromBytes, gif.length);
  assert.equal(r.parts.length, 1, '抽帧拼图只产出一张');
  assert.equal(r.parts[0].kind, 'gif-frames');
  assert.equal(r.parts[0].mediaType, 'image/jpeg');
  assert.ok(r.parts[0].buf.length > 0);
  assert.ok(calls.length >= 1);
  const vf = String(calls[0].args[calls[0].args.indexOf('-vf') + 1]);
  assert.match(vf, /select='eq\(n\\,0\)\+/, '均匀抽帧：select 表达式');
  assert.match(vf, /tile=2x2/, '默认 4 帧拼 2x2 网格');
});

test('GIF 抽帧失败但原图 ≤ 上限：保留原 gif，宁可不抽也不能丢图', async () => {
  const gif = gifBuf(3, 10, 10);
  const { run } = makeRunner({ fail: true });
  const r = await prepareInboundImage({
    buf: gif,
    mime: 'image/gif',
    maxBytes: 5 * 1024 * 1024,
    ffmpeg: () => 'fake-ffmpeg',
    run,
  });
  assert.equal(r.ok, true);
  assert.equal(r.shrunk, false);
  assert.equal(r.parts.length, 1);
  assert.equal(r.parts[0].kind, 'whole');
  assert.equal(r.parts[0].mediaType, 'image/gif');
  assert.equal(r.parts[0].buf, gif);
});

test('GIF 退化：无 ffmpeg 时 ≤ 上限保留原 gif，超限 → too-large', async () => {
  const small = gifBuf(3, 10, 10);
  const r1 = await prepareInboundImage({ buf: small, mime: 'image/gif', maxBytes: 4096, ffmpeg: () => '' });
  assert.equal(r1.ok, true);
  assert.equal(r1.parts[0].buf, small);
  assert.equal(r1.parts[0].mediaType, 'image/gif');

  const bigGif = Buffer.concat([small, Buffer.alloc(8192, 0)]);
  const r2 = await prepareInboundImage({ buf: bigGif, mime: 'image/gif', maxBytes: 1024, ffmpeg: () => '' });
  assert.deepEqual(r2, { ok: false, reason: 'too-large' });

  const { run } = makeRunner({ fail: true });
  const r3 = await prepareInboundImage({ buf: bigGif, mime: '', maxBytes: 1024, ffmpeg: () => 'fake', run });
  assert.deepEqual(r3, { ok: false, reason: 'too-large' });
});

test('长图分段：超宽高比触发 crop 分段（封顶 maxLongParts），每段 ≤ 上限', async () => {
  const buf = Buffer.concat([PNG, Buffer.alloc(4096, 0x11)]);
  const { run, calls } = makeRunner({ bytes: Buffer.from([0xff, 0xd8, 9, 9]) });
  const r = await prepareInboundImage({
    buf,
    mime: 'image/png',
    maxBytes: 2048,
    ffmpeg: () => 'fake-ffmpeg',
    run,
    probe: () => ({ w: 1000, h: 9000 }),
    longSide: 2048,
    maxLongParts: 4,
  });
  assert.equal(r.ok, true);
  assert.equal(r.shrunk, true);
  assert.equal(r.parts.length, 4, 'ceil(9000/2048)=5 但封顶 maxLongParts=4');
  assert.equal(calls.length, 4);
  for (const p of r.parts) {
    assert.equal(p.kind, 'long-part');
    assert.equal(p.mediaType, 'image/jpeg');
    assert.ok(p.buf.length <= 2048);
  }
  const vfs = calls.map((c) => String(c.args[c.args.indexOf('-vf') + 1]));
  assert.ok(vfs[0].startsWith('crop=iw:2048:0:0'), `第一段从 0 开始切 2048：${vfs[0]}`);
  assert.ok(vfs[3].startsWith('crop=iw:2856:0:6144'), `最后一段合并收尾：${vfs[3]}`);
});

test('长图分段：未封顶时按 longSide 顺序切且不重复', async () => {
  const buf = Buffer.concat([PNG, Buffer.alloc(1024, 0x11)]);
  const { run, calls } = makeRunner();
  const r = await prepareInboundImage({
    buf,
    mime: 'image/png',
    maxBytes: 2048,
    ffmpeg: () => 'fake-ffmpeg',
    run,
    probe: () => ({ w: 800, h: 5000 }),
    longSide: 2048,
    maxLongParts: 4,
  });
  assert.equal(r.ok, true);
  assert.equal(r.parts.length, 3, 'ceil(5000/2048)=3');
  const vfs = calls.map((c) => String(c.args[c.args.indexOf('-vf') + 1]));
  assert.ok(vfs[0].startsWith('crop=iw:2048:0:0'));
  assert.ok(vfs[1].startsWith('crop=iw:2048:0:2048'));
  assert.ok(vfs[2].startsWith('crop=iw:904:0:4096'));
});

test('长图分段失败：回退旧路径（超限 → too-large；不超限 → 原图直通）', async () => {
  const { run: failRun } = makeRunner({ fail: true });
  const big = Buffer.concat([PNG, Buffer.alloc(2048, 0x11)]);
  const r1 = await prepareInboundImage({
    buf: big,
    mime: 'image/png',
    maxBytes: 1024,
    ffmpeg: () => 'fake-ffmpeg',
    run: failRun,
    probe: () => ({ w: 1000, h: 9000 }),
  });
  assert.deepEqual(r1, { ok: false, reason: 'too-large' });

  const small = Buffer.concat([PNG, Buffer.alloc(200, 0x11)]);
  const r2 = await prepareInboundImage({
    buf: small,
    mime: 'image/png',
    maxBytes: 4096,
    ffmpeg: () => 'fake-ffmpeg',
    run: failRun,
    probe: () => ({ w: 1000, h: 9000 }),
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.parts.length, 1);
  assert.equal(r2.parts[0].kind, 'whole');
  assert.equal(r2.parts[0].buf, small);
  assert.equal(r2.shrunk, false);
});

test('尺寸读不出 / probe 抛错：按普通图走，不切段不抛', async () => {
  const big = Buffer.concat([PNG, Buffer.alloc(2048, 0x11)]);
  const { run, calls } = makeRunner();
  const r = await prepareInboundImage({
    buf: big,
    mime: 'image/png',
    maxBytes: 1024,
    ffmpeg: () => 'fake-ffmpeg',
    run,
    probe: () => { throw new Error('bad header'); },
  });
  assert.equal(r.ok, true);
  assert.equal(r.parts.length, 1);
  assert.equal(r.parts[0].kind, 'whole');
  assert.equal(r.parts[0].mediaType, 'image/jpeg');
  assert.equal(calls.some((c) => c.args.some((a) => String(a).includes('crop='))), false);
});

test('collectImages 多段展开：每段 out.push（同 index/from/url，name 带 -pN），逐段落盘与回调', async () => {
  const dir = freshDataDir();
  try {
    const gif = gifBuf(4, 10, 10);
    const saved = [];
    let prepCalls = 0;
    const build = createPayloadBuilder({
      rpc: async () => ({ bucket: 'member' }),
      vision: () => true,
      maxImages: 4,
      fetchImpl: async () => ({
        ok: true, status: 200, headers: { get: () => 'image/png' }, arrayBuffer: async () => gif,
      }),
      onImageSaved: (o) => { saved.push(o.name); },
      prepareInboundImage: async ({ buf }) => {
        prepCalls += 1;
        assert.deepEqual(buf, gif);
        return {
          ok: true,
          shrunk: true,
          fromBytes: gif.length,
          parts: [
            { buf: PNG, mediaType: 'image/png', kind: 'long-part' },
            { buf: PNG, mediaType: 'image/png', kind: 'long-part' },
            { buf: PNG, mediaType: 'image/png', kind: 'long-part' },
          ],
        };
      },
    });
    const p = await build(evtOf(1, 'MSG9', 'gif'), { send: async () => ({}) });
    assert.equal(prepCalls, 1);
    assert.equal(p.images.length, 3);
    assert.deepEqual(p.images.map((x) => x.name), ['qq-MSG9-1-p1.png', 'qq-MSG9-1-p2.png', 'qq-MSG9-1-p3.png']);
    for (const img of p.images) {
      assert.equal(img.index, 0);
      assert.equal(img.from, 'self');
      assert.equal(img.url, 'http://img.local/1.gif');
      assert.equal(img.mediaType, 'image/png');
      assert.equal(Buffer.from(img.data, 'base64').length, PNG.length);
      assert.equal(existsSync(img.path), true, '每段都要单独落盘');
      assert.equal(readFileSync(img.path).length, PNG.length);
    }
    assert.deepEqual(saved, ['qq-MSG9-1-p1.png', 'qq-MSG9-1-p2.png', 'qq-MSG9-1-p3.png']);
    const files = readdirSync(join(dir, 'images')).filter((n) => n.startsWith('qq-')).sort();
    assert.equal(files.length, 3);
  } finally { cleanup(dir); }
});

test('collectImages 单图 ok:false：保持 too-large 占位且不重试，下一张照常', async () => {
  const dir = freshDataDir();
  try {
    const gif = gifBuf(3, 10, 10);
    let fetches = 0;
    let prepCalls = 0;
    const build = createPayloadBuilder({
      rpc: async () => ({ bucket: 'member' }),
      vision: () => true,
      maxImages: 4,
      retryDelayMs: () => 0,
      fetchImpl: async () => {
        fetches += 1;
        return { ok: true, status: 200, headers: { get: () => 'image/png' }, arrayBuffer: async () => gif };
      },
      prepareInboundImage: async () => {
        prepCalls += 1;
        if (prepCalls === 1) return { ok: false, reason: 'too-large' };
        return { ok: true, shrunk: true, fromBytes: gif.length, parts: [{ buf: PNG, mediaType: 'image/png', kind: 'who' }] };
      },
    });
    const p = await build(evtOf(2, 'MSG2', 'gif'), { send: async () => ({}) });
    assert.equal(fetches, 2, 'too-large 是确定性失败，不能重试');
    assert.equal(p.images.length, 2);
    assert.equal(p.images[0].failed, true);
    assert.equal(p.images[0].reason, 'too-large');
    assert.equal(p.images[0].index, 0);
    assert.equal(p.images[1].failed, undefined);
    assert.equal(p.images[1].index, 1);
    assert.match(p.images[1].name, /^qq-MSG2-2\.png$/);
  } finally { cleanup(dir); }
});

test('collectImages 单图预处理抛异常隔离：第一张抛错不影响第二张出结果', async () => {
  const dir = freshDataDir();
  try {
    const gif = gifBuf(3, 10, 10);
    const logs = [];
    let fetches = 0;
    let prepCalls = 0;
    const build = createPayloadBuilder({
      rpc: async () => ({ bucket: 'member' }),
      vision: () => true,
      maxImages: 4,
      retryDelayMs: () => 0,
      log: (m) => logs.push(String(m)),
      fetchImpl: async () => {
        fetches += 1;
        return { ok: true, status: 200, headers: { get: () => 'image/png' }, arrayBuffer: async () => gif };
      },
      prepareInboundImage: async () => {
        prepCalls += 1;
        if (prepCalls === 1) throw new Error('boom-prepare');
        return { ok: true, shrunk: false, fromBytes: gif.length, parts: [{ buf: PNG, mediaType: 'image/png', kind: 'whole' }] };
      },
    });
    const p = await build(evtOf(2, 'MSG3', 'gif'), { send: async () => ({}) });
    assert.equal(fetches, 2, '预处理异常不触发下载重试');
    assert.equal(prepCalls, 2, '第二张必须继续预处理');
    assert.equal(p.images.length, 2);
    assert.equal(p.images[0].failed, true);
    assert.equal(p.images[0].reason, 'error');
    assert.equal(p.images[1].failed, undefined);
    assert.equal(p.images[1].index, 1);
    assert.equal(existsSync(p.images[1].path), true);
    assert.match(logs.join('\n'), /图片预处理出错.*boom-prepare/);
  } finally { cleanup(dir); }
});

test('collectImages 多段引用图：quotedUrls 仍算已附上且同 url 去重', async () => {
  const dir = freshDataDir();
  try {
    const gif = gifBuf(3, 10, 10);
    const url = 'http://img.local/quoted.gif';
    const evt = {
      chat: { kind: 'group', chatId: 'g1' },
      sender: { openid: 'u1' },
      msgId: 'MSG4',
      content: '看这张',
      quoted: '引用图',
      elements: [{ type: 'quote', attachments: [{ type: 'image', url, contentType: 'image/gif' }] }],
    };
    const build = createPayloadBuilder({
      rpc: async () => ({ bucket: 'member' }),
      vision: () => true,
      maxImages: 4,
      fetchImpl: async () => ({
        ok: true, status: 200, headers: { get: () => 'image/gif' }, arrayBuffer: async () => gif,
      }),
      prepareInboundImage: async () => ({
        ok: true,
        shrunk: true,
        fromBytes: gif.length,
        parts: [
          { buf: PNG, mediaType: 'image/png', kind: 'long-part' },
          { buf: PNG, mediaType: 'image/png', kind: 'long-part' },
        ],
      }),
    });
    const p = await build(evt, { send: async () => ({}) });
    assert.equal(p.images.length, 2);
    assert.deepEqual(p.images.map((x) => x.from), ['quote', 'quote']);
    assert.deepEqual(p.quotedImageUrls, [url], '多段同 url 只记一次，但要算已附上');
    assert.deepEqual(p.images.map((x) => x.name), ['qq-MSG4-1-p1.png', 'qq-MSG4-1-p2.png']);
  } finally { cleanup(dir); }
});

test('源码切片：prepareInboundImage 全 catch 收敛 + finally 清理临时目录', () => {
  const src = readFileSync(new URL('../ts-src/image-compress.ts', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const start = src.indexOf('export async function prepareInboundImage');
  assert.ok(start >= 0, '必须导出统一入口 prepareInboundImage');
  const seg = src.slice(start);
  assert.match(seg, /reason:\s*'unreadable'/);
  assert.match(seg, /mkdtempSync\(join\(tmpdir\(\), 'roost-img-'\)\)/);
  assert.match(seg, /finally\s*\{[\s\S]*cleanup\(\);/);
  assert.match(seg, /rmSync\(d,\s*\{\s*recursive:\s*true,\s*force:\s*true/);
  assert.match(seg, /catch\s*\{\s*\n\s*return\s*\{\s*ok:\s*false,\s*reason:\s*'too-large'\s*\};/, '最外层必须把异常收敛成 ok:false');
  assert.match(seg, /kind:\s*'gif-frames'/, 'GIF 抽帧分支');
  assert.match(seg, /kind:\s*'long-part'/, '长图分段分支');
});

test('源码切片：collectImages 每图 try/catch 隔离 + 多段 push 循环 + 不直接 await shrinkImage', () => {
  const raw = readFileSync(new URL('../ts-src/roost-payload.ts', import.meta.url), 'utf8');
  const src = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const start = src.indexOf('async function collectImages');
  assert.ok(start >= 0);
  const end = src.indexOf('return out;', start);
  assert.ok(end > start);
  const seg = src.slice(start, end);
  assert.match(seg, /defaultPrepareInboundImage/, '默认消费统一入口');
  assert.match(seg, /prepareInboundImage/, '可注入预处理入口');
  assert.match(seg, /图片预处理出错[\s\S]*reason:\s*'error'/, '单图异常隔离记 failed:error');
  assert.match(seg, /for\s*\(let p = 0; p < pieces\.length; p\+\+\)/, '多段展开 push 循环');
  assert.match(seg, /const suffix = multi \? `-p\$\{p \+ 1\}` : '';/, '多段 name 后缀 -pN');
  assert.match(seg, /out\.push\(\{\s*data:\s*pbuf\.toString\('base64'\)/, '每段单独 out.push');
  assert.doesNotMatch(seg, /await\s+shrinkImage\s*\(/, '不再直接调用 shrinkImage（只作为委托传给统一入口）');
});
