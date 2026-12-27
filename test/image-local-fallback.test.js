// 205 · U67b P-3/P-4：本地账本媒体回填（零网络）模块 + host 路由 + 文案求真。
// A1–A7 对应 task.md §C；修前红树缺模块/缺路由/缺 sha16 透传必红。
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';

import {
  findLocalImage, createLocalFallbackFetcher, LOCAL_FALLBACK_EXTS,
} from '../src/image-local-fallback.js';
import { createImageRefs } from '../src/image-refs.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const PNG2 = Buffer.concat([PNG, Buffer.from([0x11, 0x22, 0x33])]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 0x11)]);
const GIF = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(16, 0x22)]);
const WEBP = Buffer.concat([
  Buffer.from('RIFF', 'latin1'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBP', 'latin1'), Buffer.alloc(8, 0x33),
]);
const BMP = Buffer.concat([Buffer.from('BM', 'latin1'), Buffer.alloc(20, 0x44)]);

const sha16Of = (buf) => createHash('sha1').update(buf).digest('hex').slice(0, 16);
const keyOf = (chatId, msgId, slot) => createHash('sha256')
  .update(`ir1\0${chatId}\0${msgId}\0${slot}`).digest('hex').slice(0, 32);

/**
 * 测试全程不允许真联网：默认 fetch 一调就失败；
 * 只有路由成功/单飞用例临时换成只处理本机 127.0.0.1:6807 的 mock。
 */
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

function tempDir(t, prefix = 'roost-ilf-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {} });
  return dir;
}

function writeDayFile(mediaDir, day, name, buf) {
  const d = join(mediaDir, day);
  mkdirSync(d, { recursive: true });
  const p = join(d, name);
  writeFileSync(p, buf);
  return p;
}

/* ------------------------------------------------------------------ */
test('A1 本地查找：命中 mediaDir/<yyyymmdd>/<sha16>.png 并校验字节；五种扩展名均接受', (t) => {
  const mediaDir = tempDir(t);
  const sha = sha16Of(PNG);
  const expectPath = resolve(writeDayFile(mediaDir, '20261220', `${sha}.png`, PNG));
  const hit = findLocalImage({ sha16: sha, mediaDir });
  assert.equal(hit.ok, true);
  assert.deepEqual(hit.buf, PNG);
  assert.equal(resolve(hit.path), expectPath);

  assert.deepEqual([...LOCAL_FALLBACK_EXTS], ['png', 'jpg', 'jpeg', 'gif', 'webp']);
  for (const [ext, buf] of [['jpg', JPEG], ['jpeg', JPEG], ['gif', GIF], ['webp', WEBP]]) {
    const s = sha16Of(buf);
    writeDayFile(mediaDir, '20261219', `${s}.${ext}`, buf);
    const r = findLocalImage({ sha16: s, mediaDir });
    assert.equal(r.ok, true, `${ext} 应命中`);
    assert.deepEqual(r.buf, buf);
  }

  // 不支持的扩展名（bmp）或魔数与扩展名不符（.png 里是 BMP 字节）一律拒
  const bmpSha = sha16Of(BMP);
  writeDayFile(mediaDir, '20261220', `${bmpSha}.bmp`, BMP);
  assert.deepEqual(findLocalImage({ sha16: bmpSha, mediaDir }), { ok: false, reason: 'no-file' });
  writeDayFile(mediaDir, '20261220', `${bmpSha}.png`, BMP);
  assert.deepEqual(findLocalImage({ sha16: bmpSha, mediaDir }), { ok: false, reason: 'bad-image' });
});

/* ------------------------------------------------------------------ */
test('A2 失败矩阵：no-file/sha-mismatch/坏图/空文件/too-large/bad-params/unsupported，且不写不删', (t) => {
  const mediaDir = tempDir(t);
  const sha = sha16Of(PNG);
  const file = writeDayFile(mediaDir, '20261220', `${sha}.png`, PNG);
  const before = readdirSync(mediaDir).sort();

  // 无该 sha 的文件
  assert.deepEqual(findLocalImage({ sha16: sha16Of(PNG2), mediaDir }), { ok: false, reason: 'no-file' });

  // 该 sha 文件名下放了另一张合法图（哈希不符）→ sha-mismatch
  const mismatchSha = sha16Of(PNG2);
  writeDayFile(mediaDir, '20261220', `${mismatchSha}.png`, PNG);
  assert.deepEqual(findLocalImage({ sha16: mismatchSha, mediaDir }), { ok: false, reason: 'sha-mismatch' });

  // 非图文本 / 空文件 → bad-image
  const txt = Buffer.from('not an image at all');
  const txtSha = sha16Of(txt);
  writeDayFile(mediaDir, '20261220', `${txtSha}.png`, txt);
  assert.deepEqual(findLocalImage({ sha16: txtSha, mediaDir }), { ok: false, reason: 'bad-image' });
  const empty = Buffer.alloc(0);
  writeDayFile(mediaDir, '20261220', `${sha16Of(empty)}.png`, empty);
  assert.deepEqual(findLocalImage({ sha16: sha16Of(empty), mediaDir }), { ok: false, reason: 'bad-image' });

  // 超过 maxBytes → too-large（不读入内容）
  assert.deepEqual(findLocalImage({ sha16: sha, mediaDir, maxBytes: PNG.length - 1 }), { ok: false, reason: 'too-large' });
  assert.equal(findLocalImage({ sha16: sha, mediaDir, maxBytes: PNG.length }).ok, true);

  // 坏参数：sha16 严校验、maxBytes 非法、mediaDir 非绝对路径/缺失
  for (const bad of [
    { sha16: sha.toUpperCase(), mediaDir },
    { sha16: sha.slice(0, 15), mediaDir },
    { sha16: 'zzzzzzzzzzzzzzzz', mediaDir },
    { sha16: 123, mediaDir },
    { sha16: sha, mediaDir: 'relative/media' },
    { sha16: sha, mediaDir: '' },
    { sha16: sha, mediaDir: null },
    { sha16: sha, mediaDir, maxBytes: 0 },
    { sha16: sha, mediaDir, maxBytes: -1 },
    { sha16: sha, mediaDir, maxBytes: 1.5 },
    { sha16: sha, mediaDir, maxBytes: 'abc' },
  ]) {
    assert.deepEqual(findLocalImage(bad), { ok: false, reason: 'bad-params' }, JSON.stringify(bad));
  }

  // mediaDir 绝对但不存在 / 是文件 → unsupported
  assert.deepEqual(findLocalImage({ sha16: sha, mediaDir: join(mediaDir, 'missing') }), { ok: false, reason: 'unsupported' });
  const fileAsDir = join(mediaDir, 'not-a-dir');
  writeFileSync(fileAsDir, 'x');
  assert.deepEqual(findLocalImage({ sha16: sha, mediaDir: fileAsDir }), { ok: false, reason: 'unsupported' });

  // 全失败路径不写盘、不删文件
  assert.equal(existsSync(file), true);
  assert.ok(readdirSync(mediaDir).includes('20261220'));
  const dayAfter = readdirSync(join(mediaDir, '20261220')).sort();
  assert.ok(dayAfter.includes(`${sha}.png`));
  assert.equal(before.length >= 1, true);
});

/* ------------------------------------------------------------------ */
test('A3 符号链接/目录联接逃逸：不跟随链接、不读 mediaDir 外内容', (t) => {
  const outside = tempDir(t, 'roost-ilf-outside-');
  const sha = sha16Of(PNG);
  const outsideFile = join(outside, `${sha}.png`);
  writeFileSync(outsideFile, PNG); // 若被跟随会“看起来能命中”

  const mediaDir = tempDir(t, 'roost-ilf-media-');
  const dayDir = join(mediaDir, '20261220');
  mkdirSync(dayDir, { recursive: true });
  const link = join(dayDir, `${sha}.png`);
  let fileLinked = false;
  try {
    symlinkSync(outsideFile, link, 'file');
    fileLinked = true;
  } catch {
    // Windows 无符号链接权限时退用目录 junction 占同名路径（同样是链接，不能读）
    try {
      symlinkSync(outside, link, 'junction');
      fileLinked = true;
    } catch { /* 下面断言目录联接兜底 */ }
  }
  if (fileLinked) {
    const r = findLocalImage({ sha16: sha, mediaDir });
    assert.equal(r.ok, false, '文件链接绝不能被跟随');
    assert.equal('buf' in r, false);
    assert.equal(JSON.stringify(r).includes(outside), false);
  }

  // 日期目录本身是链接（指向 mediaDir 外、里面放着合法图）→ 整目录跳过
  const mediaDir2 = tempDir(t, 'roost-ilf-media2-');
  const outsideDay = join(outside, '20261220');
  mkdirSync(outsideDay, { recursive: true });
  writeFileSync(join(outsideDay, `${sha}.png`), PNG);
  let dayLinked = false;
  try {
    symlinkSync(outsideDay, join(mediaDir2, '20261220'), process.platform === 'win32' ? 'junction' : 'dir');
    dayLinked = true;
  } catch {
    try { symlinkSync(outsideDay, join(mediaDir2, '20261220'), 'dir'); dayLinked = true; } catch {}
  }
  if (!fileLinked && !dayLinked) {
    t.skip('当前环境既不能建文件符号链接也不能建目录 junctions');
    return;
  }
  if (dayLinked) {
    const r2 = findLocalImage({ sha16: sha, mediaDir: mediaDir2 });
    assert.equal(r2.ok, false, '日期目录链接不能被跟随');
    assert.equal('buf' in r2, false);
    assert.equal(JSON.stringify(r2).includes(outside), false);
  }
});

/* ------------------------------------------------------------------ */
test('A4 多日期同 sha：取目录名最新一份；最新日期内容不合规则则停止不回退旧日期', (t) => {
  const mediaDir = tempDir(t);
  const sha = sha16Of(PNG);
  const older = writeDayFile(mediaDir, '20261218', `${sha}.png`, PNG);
  const newer = writeDayFile(mediaDir, '20261220', `${sha}.png`, PNG);
  const hit = findLocalImage({ sha16: sha, mediaDir });
  assert.equal(hit.ok, true);
  assert.equal(resolve(hit.path), resolve(newer), '取日期最新一份');
  assert.notEqual(resolve(hit.path), resolve(older));

  // 非 8 位数字日期目录不参与
  const dir2 = tempDir(t);
  writeDayFile(dir2, '2026122', `${sha}.png`, PNG);
  assert.deepEqual(findLocalImage({ sha16: sha, mediaDir: dir2 }), { ok: false, reason: 'no-file' });

  // 最新日期放错内容（合法 PNG 但哈希不符）→ 按“最新为准”停止，不回退旧日期好文件
  writeFileSync(newer, PNG2);
  assert.deepEqual(findLocalImage({ sha16: sha, mediaDir }), { ok: false, reason: 'sha-mismatch' });
  assert.equal(existsSync(older), true, '旧日期文件保持不动');
});

/* ------------------------------------------------------------------ */
test('A5 降级：mediaPaths 抛错/旧框架/saveImages!==true/mediaDir 缺失 → unsupported，不抛、warn 仅 1 次且无敏感串', async (t) => {
  const sha = sha16Of(PNG);
  const args = { appid: '1020', fileid: 'FILEID_SECRET_ABCD1234', timeoutMs: 15000, sha16: sha };
  const secretDir = join(tempDir(t, 'roost-ilf-secret-dir-'), 'secret-media-dir');

  async function check(rpc, label) {
    const logs = [];
    const fetcher = createLocalFallbackFetcher({ rpc, log: (m) => logs.push(String(m)) });
    for (let i = 0; i < 3; i += 1) {
      const r = await fetcher(args);
      assert.deepEqual(r, { ok: false, reason: 'unsupported' }, label);
    }
    assert.equal(logs.length, 1, `${label}：多次失败只 warn 一次`);
    const joined = logs.join('\n');
    for (const s of ['FILEID_SECRET_ABCD1234', 'secret-media-dir', sha, '1020']) {
      assert.equal(joined.includes(s), false, `${label}：日志不得含 ${s}`);
    }
  }

  await check(async () => { throw new Error(`boom ${secretDir} FILEID_SECRET_ABCD1234`); }, 'RPC 抛错');
  await check(async () => { throw Object.assign(new Error('没有这个方法'), { code: 'NOT_FOUND' }); }, '旧框架无方法');
  await check(async () => ({ mediaDir: secretDir, saveImages: false }), 'saveImages=false');
  await check(async () => ({ saveImages: true }), 'mediaDir 缺失');
  await check(async () => ({ saveImages: true, mediaDir: '' }), 'mediaDir 空串');
  await check(async () => ({ saveImages: true, mediaDir: 'relative/media' }), 'mediaDir 非绝对');
  await check(async () => ({ saveImages: true, mediaDir: join(secretDir, 'gone') }), 'mediaDir 不存在');

  // 模块源码零网络、无定时器、不碰全局（静态护栏）
  const src = readFileSync(new URL('../ts-src/image-local-fallback.ts', import.meta.url), 'utf8');
  assert.equal(/\bfetch\s*\(/.test(src), false, '不得调用 fetch');
  assert.equal(/node:http|node:https|node:net/.test(src), false, '不得引入网络模块');
  assert.equal(/setTimeout|setInterval/.test(src), false, '不得使用定时器');
});

/* ------------------------------------------------------------------ */
test('A5b fetcher 成功：懒取 ledger.mediaPaths、mediaDir 60s 内存缓存、只回 buf 不泄漏路径', async (t) => {
  const mediaDir = tempDir(t, 'roost-ilf-cache-');
  const sha = sha16Of(PNG);
  writeDayFile(mediaDir, '20261220', `${sha}.png`, PNG);

  let now = 1000;
  let calls = 0;
  const logs = [];
  const seen = [];
  const fetcher = createLocalFallbackFetcher({
    rpc: async (method, params, opts) => {
      calls += 1;
      seen.push({ method, params, opts });
      return { data: { mediaDir, saveImages: true } }; // 兼容 {data} 包裹
    },
    log: (m) => logs.push(String(m)),
    now: () => now,
    cacheMs: 60_000,
  });

  const a = await fetcher({ appid: '1020', fileid: 'FILEID_SECRET', timeoutMs: 15000, sha16: sha });
  assert.equal(a.ok, true);
  assert.deepEqual(a.buf, PNG);
  assert.equal('path' in a, false, 'fetcher 不向 rehydrate 暴露本地路径字段');
  assert.equal(JSON.stringify(a).includes(mediaDir), false);
  assert.equal(calls, 1);
  assert.deepEqual(seen[0], { method: 'ledger.mediaPaths', params: {}, opts: { timeout: 4000 } });
  assert.equal(logs.length, 0);

  now = 30_000;
  await fetcher({ sha16: sha });
  assert.equal(calls, 1, '60s 内复用缓存 mediaDir');

  now = 61_002;
  await fetcher({ sha16: sha });
  assert.equal(calls, 2, '缓存过期后重新懒取');

  // 没有 rpc 注入也降级不抛
  const noRpc = createLocalFallbackFetcher({});
  assert.deepEqual(await noRpc({ sha16: sha }), { ok: false, reason: 'unsupported' });
});

/* ------------------------------------------------------------------ */
test('A7 rehydrate 把 ref.sha16 透传给 fetcher（197 兼容 + 新字段）', async (t) => {
  const data = tempDir(t);
  const sha = sha16Of(PNG);
  const refs = createImageRefs({
    dir: () => join(data, 'image-refs'),
    cfgOf: () => ({ roostHost: { imageRefs: { enabled: true } } }),
    now: () => Date.now(),
    log: () => {},
  });
  const rec = refs.record({
    chatId: 'c1', msgId: 'm1',
    images: [{ appid: '1020', fileid: 'FILEID_SECRET_ABCD1234', sha16: sha, slot: 1, src: 'self', path: 'images/qq-a-1.png' }],
  });
  assert.equal(rec.added, 1);
  const seen = [];
  const r = await refs.rehydrate({
    path: 'images/qq-a-1.png',
    fetcher: async (args) => { seen.push(args); return PNG; },
  });
  assert.equal(r.ok, true);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], {
    appid: '1020', fileid: 'FILEID_SECRET_ABCD1234', timeoutMs: 15000, sha16: sha,
  });
  assert.deepEqual(readFileSync(join(data, 'images', 'qq-a-1.png')), PNG);
});

/* ------------------------------------------------------------------ */
/* host 路由夹具（不联网；只在测试内 mock 127.0.0.1:6807 的 RPC）       */
async function bootHost(t, cfgPatch = {}) {
  const dir = tempDir(t, 'roost-ilf-route-');
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfgPatch), 'utf8');
  process.env.DSH_ROOST_DATA = dir;
  const routes = new Map();
  const logs = [];
  const noop = () => () => {};
  const fakeCtx = {
    agents: { get: () => null, create: async () => ({ id: 'a1', ctx: { systemPrompt: { context: noop }, tools: {} } }), list: () => [] },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's1' }) },
    systemPrompt: { context: () => noop },
    webServer: {
      register: (r) => { routes.set(r.path, r.handler); return noop; },
    },
    config: {},
    logger: { info: () => {}, warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)), debug: () => {} },
    effect: (cb, label) => {
      if (String(label).includes('收消息服务')) return noop;
      const off = cb();
      return typeof off === 'function' ? off : noop;
    },
    on: () => noop,
  };
  const url = new URL('../src/host.js', import.meta.url);
  url.searchParams.set('t', `${Date.now()}-${Math.random()}`);
  const host = await import(url.href);
  const off = host.apply(fakeCtx);

  const call = async (path, { method = 'GET', body = null, headers = {} } = {}) => {
    const handler = routes.get('/roost/api' + path.split('?')[0]);
    if (!handler) throw new Error(`路由没注册：${path}`);
    const chunks = [];
    const resHeaders = {};
    const res = new Writable({
      write(chunk, enc, cb) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc)); cb(); },
    });
    const finished = new Promise((resolveDone) => { res.once('finish', resolveDone); res.once('close', resolveDone); });
    res.statusCode = 0;
    res.headers = resHeaders;
    res.setHeader = (k, v) => { resHeaders[String(k).toLowerCase()] = v; };
    res.writeHead = (code, hs) => {
      res.statusCode = Number(code) || res.statusCode;
      for (const [k, v] of Object.entries(hs || {})) resHeaders[String(k).toLowerCase()] = v;
      return res;
    };
    const req = {
      url: path,
      method,
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin', ...headers },
      [Symbol.asyncIterator]: async function* () {
        if (body !== null && body !== undefined) yield Buffer.from(JSON.stringify(body));
      },
    };
    await handler(req, res);
    let fallback = null;
    await Promise.race([finished, new Promise((r) => { fallback = setTimeout(r, 2000); })]);
    if (fallback) clearTimeout(fallback);
    const raw = Buffer.concat(chunks).toString('utf8');
    return { status: res.statusCode, json: raw ? JSON.parse(raw) : null, raw, headers: resHeaders };
  };
  return { dir, routes, call, off, logs };
}

/** 只服务本机假框架 RPC 的 fetch mock；返回调用记录 */
function mockRoostFetch(onRpc) {
  const calls = [];
  const fn = async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (!url.startsWith('http://127.0.0.1:6807')) throw new Error(`测试禁止联网：${url}`);
    if (url.endsWith('/rpc')) {
      const body = JSON.parse(String(init?.body || '{}'));
      const data = await onRpc(body.method, body.params, body, init);
      if (data && data.__error) {
        return { ok: true, status: 200, json: async () => ({ ok: false, error: data.__error }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, data: data ?? {} }) };
    }
    return {
      ok: true, status: 200,
      body: { [Symbol.asyncIterator]: async function* () {} },
      json: async () => ({}),
    };
  };
  fn.calls = calls;
  return fn;
}

async function seedImageRef(dir, { chatId, msgId, slot, sha16, path = 'images/restored.png', fileid = 'FILEID_LOCAL_SECRET_1234' }) {
  mkdirSync(join(dir, 'image-refs'), { recursive: true });
  const index = {
    v: 1,
    updatedAt: Date.now(),
    entries: {
      [keyOf(chatId, msgId, slot)]: {
        a: '1020', f: fileid, c: sha16, w: 1, h: 1, s: PNG.length,
        at: Date.now(), src: 'self', slot, p: path,
      },
    },
  };
  writeFileSync(join(dir, 'image-refs', 'index.json'), JSON.stringify(index), 'utf8');
  return join(dir, 'image-refs', 'index.json');
}

/* ------------------------------------------------------------------ */
test('A1 路由全链路：本地账本回填写回 images/<p>（字节/sha/0600 一致），响应仅 {ok:true}', async (t) => {
  const mediaDir = tempDir(t, 'roost-ilf-ledger-');
  const sha = sha16Of(PNG);
  writeDayFile(mediaDir, '20261220', `${sha}.png`, PNG);

  const realFetch = globalThis.fetch;
  const rpcCalls = [];
  globalThis.fetch = mockRoostFetch(async (method) => {
    rpcCalls.push(method);
    if (method === 'ledger.mediaPaths') return { mediaDir, saveImages: true };
    return {};
  });
  const h = await bootHost(t, { roostHost: { url: 'http://127.0.0.1:6807', token: 'test-token' } });
  try {
    assert.equal(h.routes.has('/roost/api/image-refs/rehydrate'), true, '新路由应注册');
    const chatId = 'CHAT_SECRET_LOCAL_1';
    const msgId = 'MSG_SECRET_LOCAL_1';
    const idxFile = await seedImageRef(h.dir, { chatId, msgId, slot: 1, sha16: sha });
    const beforeIndex = readFileSync(idxFile, 'utf8');
    const target = join(h.dir, 'images', 'restored.png');
    assert.equal(existsSync(target), false, '起点无本地 images 文件');

    const r = await h.call('/image-refs/rehydrate', {
      method: 'POST',
      body: { chatId, msgId, slot: 1 },
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true });
    assert.equal(r.raw, '{"ok":true}', '响应只允许 {ok:true}');
    assert.equal(existsSync(target), true, '写回 images/<p>');
    assert.deepEqual(readFileSync(target), PNG);
    assert.equal(sha16Of(readFileSync(target)), sha);
    if (process.platform !== 'win32') assert.equal(statSync(target).mode & 0o777, 0o600);
    assert.equal(readFileSync(idxFile, 'utf8'), beforeIndex, '不写索引条目变更');
    assert.equal(rpcCalls.filter((m) => m === 'ledger.mediaPaths').length, 1, '懒取目录一次');

    const everything = `${r.raw}\n${h.logs.join('\n')}`;
    for (const secret of [chatId, msgId, 'FILEID_LOCAL_SECRET_1234', 'images/restored.png', mediaDir]) {
      assert.equal(everything.includes(secret), false, `响应/日志不得泄露 ${secret}`);
    }
    assert.equal(globalThis.fetch.calls.every((u) => u.startsWith('http://127.0.0.1:6807')), true, '零外网请求');
  } finally {
    h.off?.();
    globalThis.fetch = realFetch;
  }
});

/* ------------------------------------------------------------------ */
test('A6 路由鉴权/参数白名单：403、405、非法参数 400、禁用 disabled、no-ref、未知字段拒绝', async (t) => {
  // 403：非回环 Host（route() 既有栅栏）
  const h0 = await bootHost(t);
  try {
    const bad403 = await h0.call('/image-refs/rehydrate', {
      method: 'POST', body: { chatId: 'c', msgId: 'm', slot: 1 }, headers: { host: '192.168.1.9:17321' },
    });
    assert.equal(bad403.status, 403);
    const cross403 = await h0.call('/image-refs/rehydrate', {
      method: 'POST', body: { chatId: 'c', msgId: 'm', slot: 1 }, headers: { 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(cross403.status, 403);
    const opaque403 = await h0.call('/image-refs/rehydrate', {
      method: 'POST', body: { chatId: 'c', msgId: 'm', slot: 1 }, headers: { origin: 'null' },
    });
    assert.equal(opaque403.status, 403);

    const wrongMethod = await h0.call('/image-refs/rehydrate', { method: 'GET' });
    assert.equal(wrongMethod.status, 405);
    assert.deepEqual(wrongMethod.json, { ok: false, reason: 'method-not-allowed' });

    const badBodies = [
      {}, null, [],
      { chatId: 'c', msgId: 'm' },
      { chatId: 'c', msgId: 'm', slot: 0 },
      { chatId: 'c', msgId: 'm', slot: 1001 },
      { chatId: 'c', msgId: 'm', slot: 1.5 },
      { chatId: 'c', msgId: 'm', slot: 'abc' },
      { chatId: 'c', msgId: 'm', slot: '1 ' },
      { chatId: '', msgId: 'm', slot: 1 },
      { chatId: '   ', msgId: 'm', slot: 1 },
      { chatId: 'c', msgId: '', slot: 1 },
      { chatId: 'c'.repeat(201), msgId: 'm', slot: 1 },
      { chatId: 'c', msgId: 'm'.repeat(201), slot: 1 },
      { chatId: 'c', msgId: 'm', slot: 1, path: 'images/x.png' },
      { chatId: 'c', msgId: 'm', slot: 1, url: 'https://example.com/x.png' },
      { chatId: 'c', msgId: 'm', slot: 1, fileid: 'f' },
      { chatId: 'c', msgId: 'm', slot: 1, appid: '1020' },
      { chatId: 'c', msgId: 'm', slot: 1, name: 'images/x.png' },
    ];
    for (const body of badBodies) {
      const r = await h0.call('/image-refs/rehydrate', { method: 'POST', body });
      assert.equal(r.status, 400, `应 400：${JSON.stringify(body)}`);
      assert.deepEqual(r.json, { ok: false, reason: 'bad-params' });
    }

    // 合法参数但无索引条目 → no-ref（HTTP 200，仅 ok/reason）
    const noRef = await h0.call('/image-refs/rehydrate', {
      method: 'POST', body: { chatId: 'CHAT_SECRET_NOREF', msgId: 'MSG_SECRET_NOREF', slot: 1 },
    });
    assert.equal(noRef.status, 200);
    assert.deepEqual(noRef.json, { ok: false, reason: 'no-ref' });
    assert.equal(noRef.raw.includes('CHAT_SECRET_NOREF'), false);
    assert.equal(noRef.raw.includes('MSG_SECRET_NOREF'), false);
    assert.equal(existsSync(join(h0.dir, 'image-refs')), false, 'no-ref 不建索引目录');
  } finally {
    h0.off?.();
  }

  // disabled：先判开关，返回 disabled，不碰目录、不发 RPC
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls += 1; throw new Error('disabled 不应发起请求'); };
  const h1 = await bootHost(t, { roostHost: { imageRefs: { enabled: false } } });
  try {
    const r = await h1.call('/image-refs/rehydrate', {
      method: 'POST', body: { chatId: 'c', msgId: 'm', slot: 1 },
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: false, reason: 'disabled' });
    assert.equal(existsSync(join(h1.dir, 'image-refs')), false, '禁用不建目录');
    assert.equal(existsSync(join(h1.dir, 'images')), false, '禁用不碰图片目录');
    assert.equal(fetchCalls, 0, '禁用零网络');
  } finally {
    h1.off?.();
    globalThis.fetch = realFetch;
  }
});

/* ------------------------------------------------------------------ */
test('A6 路由：索引命中但条目没有合法本地路径 p → no-ref，不写盘、不泄漏键', async (t) => {
  const h = await bootHost(t);
  try {
    const chatId = 'CHAT_NOP_1';
    const msgId = 'MSG_NOP_1';
    await seedImageRef(h.dir, { chatId, msgId, slot: 1, sha16: sha16Of(PNG), path: '' });
    const r = await h.call('/image-refs/rehydrate', { method: 'POST', body: { chatId, msgId, slot: 1 } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: false, reason: 'no-ref' });
    assert.equal(r.raw.includes(chatId), false);
    assert.equal(r.raw.includes(msgId), false);
    assert.equal(r.raw.includes('FILEID_LOCAL_SECRET_1234'), false);
    assert.equal(existsSync(join(h.dir, 'images')), false, '无合法路径不写图');
  } finally {
    h.off?.();
  }
});

/* ------------------------------------------------------------------ */
test('A6 并发同 path single-flight：RPC/取回只跑一次，两个请求都 ok', async (t) => {
  const mediaDir = tempDir(t, 'roost-ilf-sf-ledger-');
  const sha = sha16Of(PNG);
  writeDayFile(mediaDir, '20261220', `${sha}.png`, PNG);

  const realFetch = globalThis.fetch;
  let rpcCalls = 0;
  globalThis.fetch = mockRoostFetch(async (method) => {
    if (method === 'ledger.mediaPaths') {
      rpcCalls += 1;
      await new Promise((r) => setTimeout(r, 80));
      return { mediaDir, saveImages: true };
    }
    return {};
  });
  const h = await bootHost(t, { roostHost: { url: 'http://127.0.0.1:6807', token: 'test-token' } });
  try {
    const chatId = 'CHAT_SF_1';
    const msgId = 'MSG_SF_1';
    await seedImageRef(h.dir, { chatId, msgId, slot: 1, sha16: sha, path: 'images/sf.png' });
    const body = { chatId, msgId, slot: 1 };
    const [a, b] = await Promise.all([
      h.call('/image-refs/rehydrate', { method: 'POST', body }),
      h.call('/image-refs/rehydrate', { method: 'POST', body }),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.deepEqual(a.json, { ok: true });
    assert.deepEqual(b.json, { ok: true });
    assert.equal(rpcCalls, 1, '同 path 并发只触发一次取回');
    assert.deepEqual(readFileSync(join(h.dir, 'images', 'sf.png')), PNG);
  } finally {
    h.off?.();
    globalThis.fetch = realFetch;
  }
});

/* ------------------------------------------------------------------ */
test('A6 限频：非法参数不耗令牌；第 3 次合法请求触发 429 rate-limited', async (t) => {
  const h = await bootHost(t);
  try {
    for (let i = 0; i < 4; i += 1) {
      const bad = await h.call('/image-refs/rehydrate', {
        method: 'POST', body: { chatId: 'c', msgId: 'm', slot: 0 },
      });
      assert.equal(bad.status, 400);
    }
    const body = { chatId: 'CHAT_RL_1', msgId: 'MSG_RL_1', slot: 1 };
    for (let i = 0; i < 2; i += 1) {
      const r = await h.call('/image-refs/rehydrate', { method: 'POST', body });
      assert.equal(r.status, 200, `前两次应放行（第 ${i + 1} 次）`);
      assert.deepEqual(r.json, { ok: false, reason: 'no-ref' });
    }
    const third = await h.call('/image-refs/rehydrate', { method: 'POST', body });
    assert.equal(third.status, 429);
    assert.deepEqual(third.json, { ok: false, reason: 'rate-limited' });
    assert.equal(third.raw.includes('CHAT_RL_1'), false);
  } finally {
    h.off?.();
  }
});

/* ------------------------------------------------------------------ */
test('A7 P-4 文案求真：面板不再声称“可重建”，手册补本地回填（零网络/非远程重建）', () => {
  const client = readClientSource('client-src/client.ts');
  const built = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  for (const s of [client, built]) {
    assert.equal(/可重建 \$\{/.test(s), false, '不得再显示“可重建 N 条”');
    assert.equal(/可重建 [0-9M]/.test(s), false);
    assert.ok(s.includes('引用字段完整'), '应改为准确的字段完整口径');
    assert.ok(s.includes('过期后不保证可找回'), '应说明过期不保证找回');
    assert.ok(s.includes('已关闭'), '关闭态应有明确口径');
    assert.equal(s.includes('/image-refs/rehydrate'), false, '全局媒体卡不硬造触发按钮');
  }
  const manual = readFileSync(new URL('../docs/USER-MANUAL.md', import.meta.url), 'utf8');
  assert.ok(manual.includes('本地账本回填（可选，零网络）'));
  assert.ok(manual.includes('ledger.saveImages=true'));
  assert.ok(manual.includes('POST /image-refs/rehydrate'));
  assert.ok(manual.includes('不联网'));
  assert.ok(manual.includes('不是 rkey 过期后的远程重建'));
  assert.ok(manual.includes('响应只含'));
  assert.equal(manual.includes('（可重建 M 条'), false, '手册不得保留旧误导文案');
});
