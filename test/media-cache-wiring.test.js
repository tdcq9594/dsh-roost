/**
 * U14 入站媒体缓存接线测试（collectImages）：T3–T5、T10–T13、T19 与坏盘容错。
 *
 * 全部用临时 dataDir + 注入 fetch 桩，不打真网。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPayloadBuilder } from '../src/roost-payload.js';
import { createMediaCache } from '../src/media-cache.js';
import { dataDir, setActiveBotId } from '../src/config.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);

const cleanupDir = (d) => {
  try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* 系统回收 */ }
};

function freshDataDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-mcw-'));
  const prevEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prevEnv;
    cleanupDir(dir);
  });
  return dir;
}

const okRes = (buf, contentType = 'image/png') => ({
  ok: true,
  status: 200,
  headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? contentType : '') },
  arrayBuffer: async () => buf,
});
const failRes = (status = 404) => ({
  ok: false,
  status,
  headers: { get: () => '' },
  arrayBuffer: async () => Buffer.alloc(0),
});

const evtWith = (msgId, urls, extraAtts = []) => ({
  chat: { kind: 'group', chatId: 'g1' },
  sender: { openid: 'u1' },
  msgId,
  content: '看图',
  attachments: [
    ...urls.map((url) => ({ type: 'image', url, contentType: 'image/png' })),
    ...extraAtts,
  ],
});

const baseOpts = (fetchImpl, extra = {}) => ({
  rpc: async () => ({ bucket: 'member', level: '', role: '' }),
  vision: () => true,
  maxImages: 4,
  retryDelayMs: () => 0,
  fetchImpl,
  ...extra,
});

test('T3 端到端按 fid 命中：同 fileid 换 rkey 只下载一次，payload 与落盘照旧', async (t) => {
  const dir = freshDataDir(t);
  const cache = createMediaCache({ dir: join(dir, 'media-cache') });
  let fetches = 0;
  const build = createPayloadBuilder(baseOpts(async () => { fetches += 1; return okRes(PNG); }, { mediaCache: cache }));
  const base = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=EhX&spec=0&rkey=';
  const e1 = evtWith('M1', [`${base}OLD`]);
  const e2 = evtWith('M2', [`${base}NEW`]);
  const p1 = await build(e1, { send: async () => ({}) });
  const p2 = await build(e2, { send: async () => ({}) });
  assert.equal(fetches, 1, '第二次应命中缓存，不再下载');
  assert.equal(p1.images.length, 1);
  assert.equal(p2.images.length, 1);
  assert.deepEqual(p1.images[0].data, p2.images[0].data);
  assert.equal(p1.images[0].mediaType, 'image/png');
  assert.equal(p2.images[0].mediaType, 'image/png');
  // rendered 文案一致（仅消息 id 造成的落盘文件名不同；只归一文件名，不碰随机临时目录）
  const normName = (text, id) => text.replace(new RegExp(`qq-${id}-1\\.png`, 'g'), 'qq-M-1.png');
  assert.equal(
    normName(p1.rendered, 'M1'),
    normName(p2.rendered, 'M2'),
    'rendered 文案除文件名中的 msgId 外一致',
  );
  assert.match(p1.rendered, /已存到本地/);
  const files = readdirSync(join(dir, 'images')).filter((n) => n.startsWith('qq-')).sort();
  assert.deepEqual(files, ['qq-M1-1.png', 'qq-M2-1.png'], '两轮都照旧落盘 images/qq-*');
  assert.ok(cache.stats().hits >= 1);
});

test('T4 端到端按 URL 命中：同 URL 只下载一次；不同 fileId 同 URL 通过 url 别名命中', async (t) => {
  const dir = freshDataDir(t);
  const cache = createMediaCache({ dir: join(dir, 'media-cache') });
  let fetches = 0;
  const build = createPayloadBuilder(baseOpts(async () => { fetches += 1; return okRes(PNG); }, { mediaCache: cache }));
  const url = 'https://cdn.example.com/pic/a.png';
  const r1 = await build(evtWith('U1', [url]), { send: async () => ({}) });
  const r2 = await build(evtWith('U2', [url]), { send: async () => ({}) });
  assert.equal(fetches, 1, '同 URL 第二次命中');
  assert.deepEqual(r1.images[0].data, r2.images[0].data);

  // 不同 fileId、同一 URL：走 url 别名命中
  const evtA = {
    ...evtWith('U3', [url]),
    attachments: [{ type: 'image', url, fileId: 'F-A', contentType: 'image/png' }],
  };
  const evtB = {
    ...evtWith('U4', [url]),
    attachments: [{ type: 'image', url, fileId: 'F-B', contentType: 'image/png' }],
  };
  await build(evtA, { send: async () => ({}) });
  // 先前已有 url 键，A/B 都应直接命中
  assert.equal(fetches, 1, '带不同 fileId 但 URL 已缓存时同样命中');
  assert.equal((await build(evtB, { send: async () => ({}) })).images.length, 1);
  assert.equal(fetches, 1);
});

test('T5 同轮重复图去重 + 别名合并：顶层与引用图同 fileId 只下载一次、一条记录', async (t) => {
  const dir = freshDataDir(t);
  const cache = createMediaCache({ dir: join(dir, 'media-cache') });
  let fetches = 0;
  const build = createPayloadBuilder(baseOpts(async () => { fetches += 1; return okRes(PNG); }, { mediaCache: cache }));
  const urlQ = 'https://multimedia.nt.qq.com.cn/download?fileid=DUP&rkey=R2';
  const urlS = 'https://multimedia.nt.qq.com.cn/download?fileid=DUP&rkey=R1';
  const evt = {
    chat: { kind: 'group', chatId: 'g1' },
    sender: { openid: 'u1' },
    msgId: 'D1',
    content: '看这张',
    quoted: '引用图',
    elements: [{ type: 'quote', attachments: [{ type: 'image', url: urlQ, contentType: 'image/png' }] }],
    attachments: [{ type: 'image', url: urlS, contentType: 'image/png' }],
  };
  const p = await build(evt, { send: async () => ({}) });
  assert.equal(fetches, 1, '同一轮两张同 fileId 图只下载一次');
  assert.equal(p.images.length, 2);
  assert.deepEqual(p.images.map((x) => x.from), ['quote', 'self']);
  assert.deepEqual(p.images[0].data, p.images[1].data);
  const st = cache.stats();
  assert.equal(st.count, 1, '同一内容只占一条记录');
  assert.equal(st.totalBytes, PNG.length);
  assert.deepEqual(cache.get(['fid:DUP']), PNG);
  assert.deepEqual(cache.get([`url:${urlS}`]), PNG);
  assert.deepEqual(cache.get([`url:${urlQ}`]), PNG, '别名合并后两个 url 键都命中同一 blob');
  assert.equal(cache.stats().count, 1);
});

test('T10 显式关闭：不读不写不建目录、已有目录内容不变，热改下一轮生效', async (t) => {
  const dir = freshDataDir(t);
  const cacheDir = join(dir, 'media-cache');
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(join(cacheDir, 'sentinel.txt'), 'keep-me', 'utf8');
  const cache = createMediaCache({ dir: cacheDir });
  let gets = 0, puts = 0;
  const spy = {
    get: (k) => { gets += 1; return cache.get(k); },
    put: (k, b) => { puts += 1; return cache.put(k, b); },
  };
  let enabled = false;
  let fetches = 0;
  const build = createPayloadBuilder(baseOpts(
    async () => { fetches += 1; return okRes(PNG); },
    { mediaCache: spy, mediaCacheEnabled: () => enabled },
  ));
  const url = 'https://multimedia.nt.qq.com.cn/download?fileid=OFF1&rkey=R';
  await build(evtWith('O1', [url]), { send: async () => ({}) });
  await build(evtWith('O2', [url]), { send: async () => ({}) });
  assert.equal(fetches, 2, '关闭态每条消息都重新下载');
  assert.equal(gets, 0, '关闭态不得调用缓存 get');
  assert.equal(puts, 0, '关闭态不得调用缓存 put');
  assert.deepEqual(readdirSync(cacheDir), ['sentinel.txt'], '关闭态不建 blobs/index，不动已有文件');
  assert.equal(readFileSync(join(cacheDir, 'sentinel.txt'), 'utf8'), 'keep-me');

  // 热改开启：这一轮写入，下一轮命中
  enabled = true;
  await build(evtWith('O3', [url]), { send: async () => ({}) });
  assert.equal(fetches, 3);
  assert.equal(puts, 1);
  await build(evtWith('O4', [url]), { send: async () => ({}) });
  assert.equal(fetches, 3, '开启后第二轮命中，不再下载');
  assert.ok(gets >= 1);
  assert.equal(existsSync(join(cacheDir, 'index.json')), true);
  assert.equal(existsSync(join(cacheDir, 'sentinel.txt')), true, '已有用户文件不删');

  // 无 mediaCacheEnabled 时，由实例自身 enabled 判定
  let badCalled = 0;
  const offInst = {
    enabled: false,
    get: () => { badCalled += 1; throw new Error('should-not-get'); },
    put: () => { badCalled += 1; throw new Error('should-not-put'); },
  };
  const build2 = createPayloadBuilder(baseOpts(async () => okRes(PNG), { mediaCache: offInst }));
  const p2 = await build2(evtWith('O5', [url]), { send: async () => ({}) });
  assert.equal(badCalled, 0);
  assert.equal(p2.images.length, 1);
});

test('T11 写入失败/读取异常不影响回复：put 抛错记警告、后续图照常、日志不泄露 URL', async (t) => {
  const dir = freshDataDir(t);
  const logs = [];
  const throwPut = {
    enabled: true,
    get: () => undefined,
    put: () => { throw new Error('put-boom'); },
  };
  let fetches = 0;
  const build = createPayloadBuilder(baseOpts(
    async () => { fetches += 1; return okRes(PNG); },
    { mediaCache: throwPut, log: (m) => logs.push(String(m)) },
  ));
  const u1 = 'https://cdn.example.com/1.png?token=SECRET_A';
  const u2 = 'https://cdn.example.com/2.png?token=SECRET_B';
  const p = await build(evtWith('E1', [u1, u2]), { send: async () => ({}) });
  assert.equal(fetches, 2);
  assert.equal(p.images.length, 2, '缓存写失败不能丢图');
  assert.equal(p.images.every((x) => x.data && !x.failed), true);
  assert.doesNotMatch(p.rendered, /没取到/);
  const joined = logs.join('\n');
  assert.match(joined, /put-boom/, '应有缓存写入失败警告');
  assert.equal(joined.includes('SECRET_A'), false, '日志不得打印 URL 参数');
  assert.equal(joined.includes('SECRET_B'), false);

  // get 抛错：按 miss 继续下载，仍不影响回复
  const logs2 = [];
  const throwGet = {
    enabled: true,
    get: () => { throw new Error('get-boom'); },
    put: () => false,
  };
  let fetches2 = 0;
  const build2 = createPayloadBuilder(baseOpts(
    async () => { fetches2 += 1; return okRes(PNG); },
    { mediaCache: throwGet, log: (m) => logs2.push(String(m)) },
  ));
  const p2 = await build2(evtWith('E2', [u1]), { send: async () => ({}) });
  assert.equal(fetches2, 1);
  assert.equal(p2.images.length, 1);
  assert.match(logs2.join('\n'), /get-boom/);
});

test('T12 只缓存受控图片字节：HTML/空响应/随机字节/404/文本 data URL/BMP 不写缓存，BMP 仍走 unsupported', async (t) => {
  const dir = freshDataDir(t);
  const cache = createMediaCache({ dir: join(dir, 'media-cache') });
  const BMP = Buffer.concat([Buffer.from('BM'), Buffer.alloc(20, 3)]);
  const dataUrl = `data:image/png;base64,${PNG.toString('base64')}`;
  const urls = [
    'https://cdn.example.com/html.png',
    'https://cdn.example.com/empty.png',
    'https://cdn.example.com/random.png',
    'https://cdn.example.com/real.png',
    'https://cdn.example.com/bmp.png',
    dataUrl,
    'https://cdn.example.com/missing.png',
  ];
  let fetches = 0;
  const build = createPayloadBuilder(baseOpts(async (url) => {
    fetches += 1;
    if (url === urls[0]) return okRes(Buffer.from('<html>not an image</html>'), 'text/html');
    if (url === urls[1]) return okRes(Buffer.alloc(0), 'image/png');
    if (url === urls[2]) return okRes(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), 'application/octet-stream');
    if (url === urls[3]) return okRes(PNG);
    if (url === urls[4]) return okRes(BMP, 'image/bmp');
    if (url === urls[5]) return okRes(PNG);
    return failRes(404);
  }, { mediaCache: cache, maxImages: 7, log: () => {} }));
  const p = await build(evtWith('C1', urls), { send: async () => ({}) });
  assert.equal(fetches, 7);
  // BMP 仍按旧行为进 unsupported；PNG 与 data URL 图正常；HTML/空/随机/404 无图
  const kinds = p.images.map((x) => ({ unsupported: !!x.unsupported, mediaType: x.mediaType }));
  assert.equal(kinds.some((k) => k.unsupported && k.mediaType === 'image/bmp'), true, 'BMP 保持 unsupported');
  const fed = p.images.filter((x) => x.data);
  assert.equal(fed.length, 2, '只有 PNG 与 data URL 图被喂模型');
  /** HTML/空响应/随机字节/404 各留一条失败占位，原始序号不前移 */
  const failed = p.images.filter((x) => x.failed);
  assert.deepEqual(failed.map((x) => x.index), [0, 1, 2, 6], '失败项按原始 index 留占位');
  assert.deepEqual(failed.map((x) => x.reason), ['error', 'error', 'error', 'error'], '确定性失败记 error');
  assert.deepEqual(failed.map((x) => x.data), [undefined, undefined, undefined, undefined], '失败项不带图数据');
  const st = cache.stats();
  assert.equal(st.count, 1, '只缓存真实 PNG 一张');
  assert.equal(st.totalBytes, PNG.length);
  const text = readFileSync(join(dir, 'media-cache', 'index.json'), 'utf8');
  assert.equal(text.includes('data:'), false, 'data URL 不建键');
  assert.equal(text.includes('real.png'), false, '不存原始 URL/文件名');
  assert.equal(text.includes('bmp'), false, 'BMP 不入缓存');
});

test('payload 端到端超 maxFileBytes 不写缓存但仍正常交给模型', async (t) => {
  const dir = freshDataDir(t);
  const cache = createMediaCache({ dir: join(dir, 'media-cache'), maxFileBytes: 100 });
  const bigPng = Buffer.concat([PNG, Buffer.alloc(200, 0x11)]);
  let fetches = 0;
  const build = createPayloadBuilder(baseOpts(async () => { fetches += 1; return okRes(bigPng); }, { mediaCache: cache }));
  const p = await build(evtWith('SZ1', ['https://cdn.example.com/big.png']), { send: async () => ({}) });
  assert.equal(fetches, 1);
  assert.equal(p.images.length, 1);
  assert.equal(Buffer.from(p.images[0].data, 'base64').length, bigPng.length);
  assert.equal(cache.stats().count, 0);
  assert.equal(existsSync(join(dir, 'media-cache', 'blobs')) ? readdirSync(join(dir, 'media-cache', 'blobs')).length : 0, 0);
});

test('T13 per-bot 隔离：dir 跟随 activeBotId、切换后重新加载、images 也走注入的 dataDir', async (t) => {
  const root = freshDataDir(t);
  setActiveBotId('');
  t.after(() => setActiveBotId(''));
  const cache = createMediaCache({ dir: () => join(dataDir(), 'media-cache') });
  let fetches = 0;
  const build = createPayloadBuilder(baseOpts(async () => { fetches += 1; return okRes(PNG); }, {
    mediaCache: cache,
    mediaCacheEnabled: () => true,
    dataDir: () => dataDir(),
  }));
  const url = 'https://multimedia.nt.qq.com.cn/download?fileid=Q9&rkey=R';
  setActiveBotId('q1');
  const q1Dir = join(root, 'bots', 'q1');
  assert.equal(join(dataDir(), 'media-cache'), join(q1Dir, 'media-cache'));
  await build(evtWith('B1', [url]), { send: async () => ({}) });
  await build(evtWith('B2', [url]), { send: async () => ({}) });
  assert.equal(fetches, 1, 'q1 同一文件第二轮命中');
  assert.equal(existsSync(join(q1Dir, 'media-cache', 'index.json')), true);
  assert.equal(existsSync(join(q1Dir, 'images', 'qq-B1-1.png')), true, 'payload images 也跟随注入的 per-bot dataDir');
  assert.equal(existsSync(join(root, 'media-cache')), false, '未设 botId 的根目录不应被 q1 写入');
  assert.equal(existsSync(join(root, 'bots', 'media-cache')), false, '不能把 media-cache 当 botId 传 dataDir');

  setActiveBotId('q2');
  await build(evtWith('B3', [url]), { send: async () => ({}) });
  assert.equal(fetches, 2, 'q2 不能命中 q1 的缓存');
  await build(evtWith('B4', [url]), { send: async () => ({}) });
  assert.equal(fetches, 2, 'q2 自己第二轮命中');
  assert.equal(existsSync(join(root, 'bots', 'q2', 'media-cache', 'index.json')), true);

  setActiveBotId('q1');
  await build(evtWith('B5', [url]), { send: async () => ({}) });
  assert.equal(fetches, 2, '切回 q1 应重新加载 q1 索引并命中');

  setActiveBotId('');
  await build(evtWith('B6', [url]), { send: async () => ({}) });
  assert.equal(fetches, 3, '未设 botId 用根目录独立缓存');
  assert.equal(existsSync(join(root, 'media-cache', 'index.json')), true);
});

test('坏盘容错：缓存目录被普通文件占位时 payload 仍正常取图、不抛异常', async (t) => {
  const dir = freshDataDir(t);
  const blocker = join(dir, 'blocked');
  writeFileSync(blocker, 'not-a-dir', 'utf8');
  const cache = createMediaCache({ dir: join(blocker, 'media-cache') });
  let fetches = 0;
  const build = createPayloadBuilder(baseOpts(async () => { fetches += 1; return okRes(PNG); }, {
    mediaCache: cache,
    log: () => {},
  }));
  const p = await build(evtWith('BD1', ['https://cdn.example.com/ok.png']), { send: async () => ({}) });
  assert.equal(fetches, 1);
  assert.equal(p.images.length, 1);
  assert.equal(Buffer.from(p.images[0].data, 'base64').length, PNG.length);
  assert.equal(existsSync(join(dir, 'images', 'qq-BD1-1.png')), true);
});

test('T19 稳定性对照：缓存开/关两种模式的 images/rendered/落盘/回调/失败日志逐项一致，开态下载次数更少', async (t) => {
  const offDir = freshDataDir(t);
  const dirOff = offDir;
  /** 再建一个独立根给「开」模式（同一测试里临时改 env，两个 builder 交替跑） */
  const onDir = mkdtempSync(join(tmpdir(), 'roost-mcw-on-'));
  t.after(() => cleanupDir(onDir));

  const u1 = 'https://multimedia.nt.qq.com.cn/download?fileid=S1&rkey=R';
  const u2 = 'https://cdn.example.com/s2.jpg';
  const uBad = 'https://cdn.example.com/not-found.png';
  const mkEvt = (id) => evtWith(id, [u1, u2, uBad]);

  const stub = (counter) => async (url) => {
    counter.n += 1;
    if (url === u1) return okRes(PNG);
    if (url === u2) return okRes(JPEG, 'image/jpeg');
    return failRes(404);
  };

  const run = async (dir, withCache) => {
    const counter = { n: 0 };
    const logs = [];
    const saved = [];
    const cache = withCache ? createMediaCache({ dir: join(dir, 'media-cache') }) : null;
    const build = createPayloadBuilder(baseOpts(stub(counter), {
      mediaCache: cache,
      log: (m) => logs.push(String(m)),
      onImageSaved: (o) => { saved.push(o.name); },
      maxImages: 3,
    }));
    const rounds = [];
    for (const id of ['S1', 'S2']) {
      const p = await build(mkEvt(id), { send: async () => ({}) });
      rounds.push(p);
    }
    return { counter, logs, saved, rounds, dir };
  };

  /** 关模式 env=offDir */
  process.env.DSH_ROOST_DATA = offDir;
  const off = await run(dirOff, false);
  process.env.DSH_ROOST_DATA = onDir;
  const on = await run(onDir, true);
  /** 还原 env 给 after 清理（freshDataDir 的 after 负责恢复） */
  process.env.DSH_ROOST_DATA = dirOff;

  assert.equal(off.counter.n, 6, '关模式两轮各下载 3 张（含失败那张）');
  assert.equal(on.counter.n, 4, '开模式第二轮命中 2 张，只重试失败那张');
  assert.ok(on.counter.n <= off.counter.n);

  const norm = (p, dir) => ({
    rendered: String(p.rendered).split(dir).join('<DATA>'),
    images: p.images.map((x) => ({
      index: x.index,
      from: x.from,
      name: x.name,
      mediaType: x.mediaType,
      data: x.data,
      url: x.url,
      failed: x.failed || false,
      path: String(x.path || '').split(dir).join('<DATA>'),
    })),
    quotedImageUrls: p.quotedImageUrls,
  });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(norm(on.rounds[i], onDir), norm(off.rounds[i], dirOff), `第 ${i + 1} 轮 payload 应一致`);
  }
  assert.deepEqual(on.saved, off.saved, 'onImageSaved 回调次数与文件名一致');
  assert.deepEqual(on.logs, off.logs, '失败/重试日志一致（命中不新增日志）');
  const namesOff = readdirSync(join(dirOff, 'images')).filter((n) => n.startsWith('qq-')).sort();
  const namesOn = readdirSync(join(onDir, 'images')).filter((n) => n.startsWith('qq-')).sort();
  assert.deepEqual(namesOn, namesOff, 'images/ 落盘文件名与数量一致');
  assert.equal(namesOn.length, 4, '每轮 2 张成功图 × 2 轮');
});
