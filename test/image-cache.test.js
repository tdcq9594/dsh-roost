/**
 * 聊天图片缓存：下载 → 落盘 → 7 天自动清。
 *
 * 这条链路是**移除 ai-chat 之后仍要独立成立**的：ai-chat 时代图片由它下载，
 * 直连之后由 `roost-payload.js` 的 `collectImages()` 自己抓 QQ 的 URL。
 * 这里用假 `fetchImpl` 把整条路跑通，证明它不依赖任何外部进程——
 * 真机上「别人发的图模型看不见」时，第一个要怀疑的就是这里断了。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, utimesSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPayloadBuilder, describeAttachments, isImageAttachment } from '../src/roost-payload.js';

/** 1×1 的合法 PNG：`guessMime` 靠文件头认格式，随便一段字节会被拒 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const cleanup = (dir) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* 系统回收 */ } };

/** 每次用独立的 dataDir，别碰用户真实目录 */
function freshDataDir() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-imgcache-'));
  process.env.DSH_ROOST_DATA = dir;
  return dir;
}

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

test('图片链路：下载 → 落盘 images/ → payload 带 base64，且清掉 7 天前的旧图', async () => {
  const dir = freshDataDir();
  try {
    const imgDir = join(dir, 'images');
    mkdirSync(imgDir, { recursive: true });

    /** 预置一张 8 天前的旧图：sweep 应该把它清掉（保留期 7 天） */
    const stale = join(imgDir, 'old.png');
    writeFileSync(stale, PNG);
    const eightDaysAgo = Date.now() / 1000 - 8 * 24 * 3600;
    utimesSync(stale, eightDaysAgo, eightDaysAgo);

    let fetches = 0;
    const build = createPayloadBuilder({
      rpc: async () => ({ bucket: 'member', level: '', role: '' }),
      vision: () => true,
      maxImages: () => 2,
      fetchImpl: async (url) => {
        fetches += 1;
        assert.match(url, /^http:\/\/img\.local\//, '必须直接抓附件里的 URL，不经过别的服务');
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'image/png' },
          arrayBuffer: async () => PNG,
        };
      },
    });

    const payload = await build(evtOf(2), { send: async () => ({}) });

    assert.equal(fetches, 2, '两张图各下载一次');
    assert.equal(existsSync(stale), false, '7 天前的旧图要被清掉');

    const files = readdirSync(imgDir).filter((n) => n.startsWith('qq-')).sort();
    assert.equal(files.length, 2, `落盘文件名要用消息 id：${files.join(',')}`);
    assert.deepEqual(files, ['qq-MSG1-1.png', 'qq-MSG1-2.png']);

    /** 内容要对得上（不是写了个空文件） */
    assert.equal(statSync(join(imgDir, files[0])).size, PNG.length);

    /** payload 里要带 base64 给模型看，文本里也要说明有几张图 */
    assert.equal(payload.images.length, 2);
    assert.equal(payload.images[0].mediaType, 'image/png');
    assert.equal(Buffer.from(payload.images[0].data, 'base64').length, PNG.length);
    assert.match(payload.rendered, /图/);
  } finally {
    cleanup(dir);
  }
});

test('图片链路：vision 关掉就一次都不下载，目录里不留任何东西', async () => {
  const dir = freshDataDir();
  try {
    let fetches = 0;
    const build = createPayloadBuilder({
      rpc: async () => ({ bucket: 'member' }),
      vision: () => false,
      maxImages: 4,
      fetchImpl: async () => { fetches += 1; return { ok: false }; },
    });

    const payload = await build(evtOf(3), { send: async () => ({}) });
    assert.equal(fetches, 0, '关了看图就不该产生任何下载');
    assert.deepEqual(payload.images, []);
    /** 目录可能根本没建——建了也不能有图 */
    const imgDir = join(dir, 'images');
    assert.equal(existsSync(imgDir) ? readdirSync(imgDir).length : 0, 0);
  } finally {
    cleanup(dir);
  }
});

test('图片链路：下载失败/非图片都不影响这一轮，消息照样进模型', async () => {
  const dir = freshDataDir();
  try {
    const build = createPayloadBuilder({
      rpc: async () => ({ bucket: 'member' }),
      vision: () => true,
      maxImages: 4,
      fetchImpl: async (url) => {
        /** 第一张 404，第二张返回 HTML（不是图），第三张正常 */
        if (url.endsWith('1.png')) return { ok: false, status: 404, headers: { get: () => '' } };
        if (url.endsWith('2.png')) {
          return { ok: true, status: 200, headers: { get: () => 'text/html' }, arrayBuffer: async () => Buffer.from('<html>') };
        }
        return { ok: true, status: 200, headers: { get: () => 'image/png' }, arrayBuffer: async () => PNG };
      },
    });

    const payload = await build(evtOf(3), { send: async () => ({}) });
    assert.equal(payload.text, '看图', '图片全挂也不能把正文弄丢');
    assert.equal(payload.images.length, 3, '失败的两张也要留占位，原始序号不能前移');
    assert.deepEqual(payload.images.map((x) => x.index), [0, 1, 2], '占位与成功图按原始顺序排列');
    assert.equal(payload.images[0].failed, true, '404 首轮确定性失败要留 failed 占位');
    assert.equal(payload.images[0].reason, 'error', '确定性失败不进「已重试」统计');
    assert.equal(payload.images[0].data, undefined, '失败项不能被当图片喂给模型');
    assert.equal(payload.images[1].failed, true, '非图片 MIME 要留 failed 占位');
    assert.equal(payload.images[1].reason, 'error');
    assert.equal(payload.images[1].data, undefined, '非图片项不能被当图片喂给模型');
    assert.equal(payload.images[2].failed, undefined, '第三张是唯一成功图');
    assert.ok(payload.images[2].data, '成功图照旧带 base64');
    assert.equal(readdirSync(join(dir, 'images')).filter((n) => n.startsWith('qq-')).length, 1);
  } finally {
    cleanup(dir);
  }
});

/**
 * 2026-11-14 真机：主人发了一张图，模型回「发来一张图，但没取到——可以让对方重发」。
 * 事后用同一个 URL 实测 HTTP 200 / 313888 字节，配置 vision:true，本机复现也能取到，
 * 所以是**偶发下载失败**，而旧代码每张图只 fetch 一次、失败即跳过，没有重试。
 * 下面钉住「可恢复错误重试 / 确定性错误不重试」这条边界。
 */
function retryHarness(fetchImpl, { vision = true, maxImageMB = 5 } = {}) {
  const dir = freshDataDir();
  const logs = [];
  const build = createPayloadBuilder({
    rpc: async () => ({ bucket: 'member' }),
    vision: () => vision,
    maxImages: 4,
    maxImageMB,
    fetchImpl,
    log: (m) => logs.push(String(m)),
    retryDelayMs: () => 0,
  });
  return { dir, logs, build };
}

const okRes = (buf = PNG, type = 'image/png') => ({
  ok: true, status: 200,
  headers: { get: () => type },
  arrayBuffer: async () => buf,
});

test('网络抖动：第一次连接被重置，第二次成功，图照样进模型', async () => {
  let fetches = 0;
  const h = retryHarness(async () => {
    fetches += 1;
    if (fetches === 1) throw new Error('fetch failed / ECONNRESET');
    return okRes();
  });
  try {
    const p = await h.build(evtOf(1), { send: async () => ({}) });
    assert.equal(fetches, 2, '第一次失败要重试一次');
    assert.equal(p.images.length, 1, '重试成功就不能再说「没取到」');
    assert.match(h.logs.join('\n'), /稍后重试/, '失败要留可查的日志');
    assert.doesNotMatch(p.rendered, /没取到/);
  } finally { cleanup(h.dir); }
});

test('HTTP 5xx 重试，404 / 403 不重试（链接过期重试也没用）', async () => {
  let calls503 = 0;
  const h503 = retryHarness(async () => {
    calls503 += 1;
    return calls503 === 1
      ? { ok: false, status: 503, headers: { get: () => '' } }
      : okRes();
  });
  try {
    const p = await h503.build(evtOf(1), { send: async () => ({}) });
    assert.equal(calls503, 2);
    assert.equal(p.images.length, 1);
  } finally { cleanup(h503.dir); }

  let calls404 = 0;
  const h404 = retryHarness(async () => {
    calls404 += 1;
    return { ok: false, status: 404, headers: { get: () => '' } };
  });
  try {
    await h404.build(evtOf(1), { send: async () => ({}) });
    assert.equal(calls404, 1, '404 是确定性失败，不该白等两轮');
  } finally { cleanup(h404.dir); }
});

test('连续失败到上限就停：不会无限重试拖住这一轮消息', async () => {
  let fetches = 0;
  const h = retryHarness(async () => {
    fetches += 1;
    throw new Error('socket hang up');
  });
  try {
    const p = await h.build(evtOf(1), { send: async () => ({}) });
    assert.equal(fetches, 3, '最多 3 次');
    assert.equal(p.images.length, 1, '重试耗尽仍失败也要留占位');
    assert.equal(p.images[0].index, 0);
    assert.equal(p.images[0].failed, true);
    assert.equal(p.images[0].reason, 'download', '经过重试仍失败记 download，仍计入「已重试 3 次」');
    assert.equal(p.images[0].data, undefined, '失败项不能被当图片喂给模型');
    assert.match(describeAttachments(evtOf(1), p.images).join(''), /没取到/, '仍要给模型一句人话说明');
    assert.match(h.logs.join('\n'), /1\/1 张图没取到（其中 1 张已重试 3 次）/, '把失败张数写进日志，别甩锅给用户重发');
  } finally { cleanup(h.dir); }
});

test('确定性失败不重试：非图片格式 / 超大文件只请求一次', async () => {
  let html = 0;
  const h1 = retryHarness(async () => {
    html += 1;
    return okRes(Buffer.from('<html>not an image</html>'), 'text/html');
  });
  try {
    const p = await h1.build(evtOf(1), { send: async () => ({}) });
    assert.equal(html, 1);
    assert.equal(p.images.length, 1, '非图片格式也要留 failed 占位');
    assert.equal(p.images[0].failed, true);
    assert.equal(p.images[0].reason, 'error', '确定性失败不进「已重试」统计');
    assert.equal(p.images[0].data, undefined, '非图片项不能被当图片喂给模型');
    assert.doesNotMatch(h1.logs.join('\n'), /已重试 3 次/, '确定性失败别误报成重试过');
  } finally { cleanup(h1.dir); }

  let big = 0;
  const h2 = retryHarness(async () => {
    big += 1;
    return okRes(Buffer.alloc(3 * 1024 * 1024, 0xff));
  }, { maxImageMB: 2 });
  try {
    const p = await h2.build(evtOf(1), { send: async () => ({}) });
    assert.equal(big, 1, '3MB 的图每次都一样大，重试没有意义');
    /** 留一条失败占位：describeAttachments 才能告诉模型「太大」，而不是「没取到」 */
    assert.equal(p.images.length, 1);
    assert.equal(p.images[0].reason, 'too-large');
    assert.equal(p.images[0].limitKB, 2048, '上限要跟着配置走，不是写死');
  } finally { cleanup(h2.dir); }
});

test('读图上限默认 5MB：3MB 的图不需要压缩，直接喂给模型', async () => {
  let shrinkCalls = 0;
  const h = retryHarness(async () => okRes(Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024)])));
  try {
    const build = createPayloadBuilder({
      rpc: async () => ({ bucket: 'member' }),
      vision: () => true,
      fetchImpl: async () => ({
        ok: true, status: 200, headers: { get: () => 'image/png' },
        arrayBuffer: async () => Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024)]),
      }),
      shrinkImage: async () => { shrinkCalls += 1; return null; },
    });
    const p = await build(evtOf(1), { send: async () => ({}) });
    assert.equal(shrinkCalls, 0, '3MB 没超过默认 5MB，不该走压缩');
    assert.equal(p.images.length, 1);
    assert.equal(p.images[0].failed, undefined);
  } finally { cleanup(h.dir); }
});

test('多张图各自独立重试：一张抖动不影响另一张', async () => {
  const seen = [];
  const h = retryHarness(async (url) => {
    seen.push(url);
    if (url.endsWith('1.png') && seen.filter((x) => x.endsWith('1.png')).length === 1) {
      throw new Error('ETIMEDOUT');
    }
    return okRes();
  });
  try {
    const p = await h.build(evtOf(2), { send: async () => ({}) });
    assert.equal(p.images.length, 2);
    assert.deepEqual(p.images.map((x) => x.index), [0, 1], 'index 要跟 describeAttachments 的计数对齐');
    assert.equal(p.rendered.includes('没取到'), false);
  } finally { cleanup(h.dir); }
});

test('超大图：压缩成功就照常喂给模型，日志说明压到多大', async () => {
  const dir = freshDataDir();
  try {
    const big = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]);
    let called = 0;
    const logs = [];
    const build = createPayloadBuilder({
      rpc: async () => ({ bucket: 'member' }),
      vision: () => true,
      fetchImpl: async () => ({
        ok: true, status: 200, headers: { get: () => 'image/png' }, arrayBuffer: async () => big,
      }),
      log: (m) => logs.push(m),
      maxImageMB: 2,
      shrinkImage: async ({ buf }) => {
        called += 1;
        assert.equal(buf.length, big.length);
        return { buf: PNG, mediaType: 'image/png', shrunk: true };
      },
    });
    const p = await build(evtOf(1), { send: async () => ({}) });
    assert.equal(called, 1, '超限才调压缩，且只调一次');
    assert.equal(p.images.length, 1);
    assert.equal(p.images[0].mediaType, 'image/png');
    assert.equal(p.rendered.includes('没取到'), false);
    assert.match(logs.join('\n'), /已压到/);
  } finally { cleanup(dir); }
});

test('超大图压不下来：模型看到的是「太大」，不是笼统的「没取到」', async () => {
  const dir = freshDataDir();
  try {
    const big = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]);
    const logs = [];
    const build = createPayloadBuilder({
      rpc: async () => ({ bucket: 'member' }),
      vision: () => true,
      fetchImpl: async () => ({
        ok: true, status: 200, headers: { get: () => 'image/png' }, arrayBuffer: async () => big,
      }),
      log: (m) => logs.push(m),
      maxImageMB: 2,
      shrinkImage: async () => null,
    });
    const p = await build(evtOf(1), { send: async () => ({}) });
    assert.equal(p.images.length, 1, '留一条失败占位，describeAttachments 才配得上序号');
    assert.equal(p.images[0].failed, true);
    assert.equal(p.images[0].data, undefined, '失败项不能被当图片喂给模型');
    assert.match(p.rendered, /超过 2048KB 上限没能读取/);
    assert.match(logs.join('\n'), /超限是确定性失败，不重试/);
  } finally { cleanup(dir); }
});

test('附件判定：图片与「以文件形式发的图」都算，压缩包不算', () => {
  assert.equal(isImageAttachment({ type: 'image', url: 'u' }), true);
  assert.equal(isImageAttachment({ type: 'file', url: 'u', filename: 'a.PNG' }), true);
  assert.equal(isImageAttachment({ type: 'file', url: 'u', filename: 'a.zip' }), false);
  /** 没 url 的一律不下载：没有地址就抓不到 */
  assert.equal(isImageAttachment({ type: 'image', url: '' }), false);
});

/**
 * 序号对齐（发版复查发现）：`collectImages` 会跳过没有 url 的图，但
 * `describeAttachments` 以前按附件位置自增序号，于是第二张起全部错位——
 * 模型看到的是上一张的说明。
 */
test('没有 url 的图不占序号：后面的图不会错位', async () => {
  const h = retryHarness(async () => okRes());
  try {
    const evt = evtOf(0);
    evt.attachments = [
      { type: 'image', url: '', contentType: 'image/png' },
      { type: 'image', url: 'http://img.local/ok.png', contentType: 'image/png' },
    ];
    const p = await h.build(evt, { send: async () => ({}) });
    assert.equal(p.images.length, 1, '只有带 url 的那张会下载');
    const notes = describeAttachments(evt, p.images);
    assert.equal(notes.length, 2);
    assert.match(notes[1], /已存到本地|能看到内容/, '第二张真下载到了，不能被说成没取到');
  } finally { cleanup(h.dir); }
});

test('maxImages=0 是「这一轮不看图」，别报成没取到', async () => {
  const dir = freshDataDir();
  try {
    const build = createPayloadBuilder({
      rpc: async () => ({ bucket: 'member' }),
      vision: () => true,
      maxImages: 0,
      fetchImpl: async () => { throw new Error('不该下载'); },
    });
    const p = await build(evtOf(2), { send: async () => ({}) });
    /** payload.images 永远给数组（下游按数组用），'off' 只体现在渲染出来的说明里 */
    assert.deepEqual(p.images, []);
    assert.match(p.rendered, /没开看图/, '关掉看图要说清楚，而不是「没取到」');
  } finally { cleanup(dir); }
});
