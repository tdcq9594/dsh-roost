/**
 * U41 批 A · 人格参考图宿主接线测试（temp dataDir，不起真服务、不写真实 personas/）。
 * 覆盖 H1–H3、H5（保存/删除路由 + 删人格级联）、B1–B3（备份/归属）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';

import { createPersonaRefs, MAX_REF_BYTES } from '../src/persona-refs.js';
import { createBackup, stageRestore, shouldSkip } from '../src/backup.js';
import { dataDir, setActiveBotId } from '../src/config.js';

const noop = () => () => {};

/** 避免 host 启动时的网络探测打到真实地址（同 routes.test.js） */
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pngOf = (tag = 'a') => Buffer.concat([PNG_HEAD, Buffer.from(`IHDR-${tag}`, 'utf8')]);
const dataUrlOf = (mime, buf) => `data:${mime};base64,${buf.toString('base64')}`;

const PERSONA_MD = '---\nname: 默认\n---\n\n## 性格\n温和\n';

async function bootHost(seedFn) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-refs-host-'));
  mkdirSync(join(dir, 'personas'), { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ persona: { current: 'default' } }), 'utf8');
  writeFileSync(join(dir, 'personas', 'default.md'), PERSONA_MD, 'utf8');
  if (seedFn) seedFn(dir);
  process.env.DSH_ROOST_DATA = dir;

  const routes = new Map();
  const logs = [];
  const fakeCtx = {
    agents: {
      get: () => null,
      create: async () => ({ id: 'a1', ctx: { systemPrompt: { context: noop }, tools: {} } }),
      list: () => [],
    },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's1' }) },
    systemPrompt: { context: () => noop },
    webServer: {
      register: (r) => {
        routes.set(r.path, r);
        return noop;
      },
    },
    config: {},
    logger: { info: () => {}, warn: (m) => logs.push(m), error: (m) => logs.push(m), debug: () => {} },
    effect: (cb, label) => {
      if (String(label).includes('收消息服务')) return noop;
      const off = cb();
      return typeof off === 'function' ? off : noop;
    },
    on: () => noop,
  };

  const url = new URL('../src/host.js', import.meta.url);
  url.searchParams.set('t', String(Date.now()) + Math.random());
  const host = await import(url.href);
  const off = host.apply(fakeCtx);

  const call = async (path, { method = 'GET', body = null, headers = {}, peer = { id: 'test-owner', principal: { kind: 'owner' } } } = {}) => {
    const route = routes.get('/roost/api' + path.split('?')[0]);
    if (!route) throw new Error(`路由没注册：${path}`);
    const chunks = [];
    const resHeaders = {};
    const res = new Writable({
      write(chunk, enc, cb) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc));
        cb();
      },
    });
    const finished = new Promise((resolve) => {
      res.once('finish', resolve);
      res.once('close', resolve);
    });
    let statusCode = 0;
    res.statusCode = 0;
    res.headers = resHeaders;
    res.setHeader = (k, v) => { resHeaders[String(k).toLowerCase()] = v; };
    res.writeHead = (code, hs) => {
      statusCode = Number(code) || statusCode;
      res.statusCode = statusCode;
      for (const [k, v] of Object.entries(hs || {})) resHeaders[String(k).toLowerCase()] = v;
      return res;
    };
    const req = {
      url: path,
      method,
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin', ...headers },
      [Symbol.asyncIterator]: async function* () {
        if (body !== null) yield Buffer.from(JSON.stringify(body));
      },
    };
    await Promise.resolve(route.handler(req, res, peer));
    let fallback = null;
    await Promise.race([
      finished,
      new Promise((r) => { fallback = setTimeout(r, 2000); }),
    ]);
    if (fallback) clearTimeout(fallback);
    const raw = Buffer.concat(chunks);
    let json = null;
    if (String(resHeaders['content-type'] || '').includes('json') && raw.length) {
      try { json = JSON.parse(raw.toString('utf8')); } catch {}
    }
    return { status: res.statusCode, json, body: raw, headers: resHeaders };
  };

  const close = () => {
    try { off?.(); } catch {}
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  };
  return { dir, call, routes, logs, close };
}

const readAudit = (dir) => {
  const f = join(dir, 'audit.log');
  if (!existsSync(f)) return [];
  return readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
};
const refDir = (dir, id) => join(dir, 'personas', '.refs', id);

async function uploadVia(h, id, buf, note) {
  const r = await h.call('/personas/refs/upload', {
    method: 'POST',
    body: { id, data: dataUrlOf('image/png', buf), ...(note !== undefined ? { note } : {}) },
  });
  assert.equal(r.status, 200, `上传失败：${JSON.stringify(r.json)}`);
  assert.equal(r.json.ok, true);
  return r.json;
}

test('H1 五条 /personas/refs/* 路由经 route() 注册且走面板栅栏（auth required，不跳过 fence）', async () => {
  const h = await bootHost();
  try {
    const paths = [
      '/roost/api/personas/refs/list',
      '/roost/api/personas/refs/upload',
      '/roost/api/personas/refs/save',
      '/roost/api/personas/refs/delete',
      '/roost/api/personas/refs/file',
    ];
    for (const p of paths) {
      const route = h.routes.get(p);
      assert.ok(route, `缺路由 ${p}`);
      assert.equal(typeof route.handler, 'function', `${p} handler 必须是函数`);
      assert.equal(route.auth, 'required', `${p} 必须声明 auth:'required'（由宿主完成准入）`);
    }
    const ok = await h.call('/personas/refs/list?id=default');
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, { ok: true, images: [] });
  } finally { h.close(); }
});

test('H2 upload 路由 dataURL 校验：非 dataURL / 非白名单 mime / 解码 >5MB 拒；合法上传返回脱敏列表 + audit', async () => {
  const h = await bootHost();
  try {
    const png = pngOf('h2');
    const cases = [
      ['非 dataURL', { id: 'default', data: 'hello' }, 400],
      ['非白名单 mime（gif）', { id: 'default', data: 'data:image/gif;base64,R0lGODlh' }, 400],
      ['非白名单 mime（svg）', { id: 'default', data: dataUrlOf('image/svg+xml', Buffer.from('<svg/>')) }, 400],
      ['缺 id', { data: dataUrlOf('image/png', png) }, 400],
      ['非法 id', { id: '../default', data: dataUrlOf('image/png', png) }, 400],
    ];
    for (const [name, body, code] of cases) {
      const r = await h.call('/personas/refs/upload', { method: 'POST', body });
      assert.equal(r.status, code, `${name} 应 ${code}，实际 ${r.status}`);
      assert.equal(r.json.ok, false, `${name} 必须失败`);
    }
    const missing = await h.call('/personas/refs/upload', {
      method: 'POST', body: { id: 'no-such', data: dataUrlOf('image/png', png) },
    });
    assert.equal(missing.status, 404);

    /** 解码后 >5MB：拒且不落盘 */
    const big = Buffer.concat([PNG_HEAD, Buffer.alloc(MAX_REF_BYTES)]);
    const rBig = await h.call('/personas/refs/upload', {
      method: 'POST', body: { id: 'default', data: dataUrlOf('image/png', big) },
    });
    assert.equal(rBig.status, 413);
    assert.equal(rBig.json.ok, false);
    assert.equal(existsSync(refDir(h.dir, 'default')), false, '超限不应落盘');

    /** 合法上传：返回 {id,note,reference,bytes,mime}，不含磁盘路径/文件名/sha256 */
    const ok = await h.call('/personas/refs/upload', {
      method: 'POST', body: { id: 'default', data: dataUrlOf('image/png', png), note: '正面' },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);
    assert.equal(ok.json.images.length, 1);
    const img = ok.json.images[0];
    assert.deepEqual(Object.keys(img).sort(), ['bytes', 'id', 'mime', 'note', 'reference']);
    assert.equal(img.mime, 'image/png');
    assert.equal(img.note, '正面');
    assert.equal(img.reference, true);
    assert.equal(img.bytes, png.length);
    assert.match(img.id, /^[0-9a-f]{16}$/);
    assert.equal(existsSync(join(refDir(h.dir, 'default'), `${img.id}.png`)), true);

    /** 列表路由同样脱敏 */
    const list = await h.call('/personas/refs/list?id=default');
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.images, ok.json.images);

    /** audit：记 persona.refs.upload，且不含图片正文（base64） */
    const audit = readAudit(h.dir);
    const ups = audit.filter((x) => x.op === 'persona.refs.upload');
    assert.ok(ups.length >= 1, '上传成功后应写 audit');
    const okRow = ups.find((x) => String(x.note || '').startsWith('ok '));
    assert.ok(okRow, '应有成功审计行');
    assert.ok(okRow.note.includes('default'));
    const b64 = png.toString('base64');
    for (const row of audit) {
      assert.equal(JSON.stringify(row).includes(b64), false, '审计不得包含图片正文');
    }
  } finally { h.close(); }
});

test('H3 /personas/refs/file 只按 imageId 查表、nosniff、Content-Type 取魔数、../ 参数 404', async () => {
  const h = await bootHost();
  try {
    const png = pngOf('h3');
    const up = await uploadVia(h, 'default', png);
    const id = up.images[0].id;

    const got = await h.call(`/personas/refs/file?id=default&imageId=${id}`);
    assert.equal(got.status, 200);
    assert.equal(got.headers['content-type'], 'image/png');
    assert.equal(got.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(got.body, png, '回读字节应与上传一致');

    /** 路径穿越参数一律 404 */
    for (const p of [
      `/personas/refs/file?id=${encodeURIComponent('../default')}&imageId=${id}`,
      `/personas/refs/file?id=default&imageId=${encodeURIComponent('../x')}`,
      `/personas/refs/file?id=default&imageId=..%2F..%2Fdefault.md`,
      '/personas/refs/file?id=default&imageId=deadbeefdeadbeef',
      '/personas/refs/file?id=default&imageId=not-hex',
      '/personas/refs/file?id=default',
    ]) {
      const r = await h.call(p);
      assert.equal(r.status, 404, `${p} 应 404`);
    }

    /** 只查表不拼路径：磁盘上放一个不在 index.json 里的同名规律文件，按该 imageId 取仍 404 */
    const orphanId = 'deadbeefdeadbeef';
    writeFileSync(join(refDir(h.dir, 'default'), `${orphanId}.png`), pngOf('orphan'));
    const orphan = await h.call(`/personas/refs/file?id=default&imageId=${orphanId}`);
    assert.equal(orphan.status, 404, '未登记的 imageId 不得按路径读盘');
  } finally { h.close(); }
});

test('H5a save / delete 路由：改备注与参考开关、删文件+条目、delete 写审计', async () => {
  const h = await bootHost();
  try {
    const png = pngOf('h5a');
    const up = await uploadVia(h, 'default', png);
    const id = up.images[0].id;

    const saved = await h.call('/personas/refs/save', {
      method: 'POST', body: { id: 'default', imageId: id, note: '新备注', reference: false },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.ok, true);
    assert.equal(saved.json.images[0].note, '新备注');
    assert.equal(saved.json.images[0].reference, false);

    const list = await h.call('/personas/refs/list?id=default');
    assert.equal(list.json.images[0].note, '新备注');
    assert.equal(list.json.images[0].reference, false);

    const miss = await h.call('/personas/refs/save', {
      method: 'POST', body: { id: 'default', imageId: 'deadbeefdeadbeef', note: 'x' },
    });
    assert.equal(miss.status, 404);

    const del = await h.call('/personas/refs/delete', {
      method: 'POST', body: { id: 'default', imageId: id },
    });
    assert.equal(del.status, 200);
    assert.equal(del.json.ok, true);
    assert.deepEqual(del.json.images, []);
    assert.equal(existsSync(join(refDir(h.dir, 'default'), `${id}.png`)), false, '删除要删盘上文件');
    const after = await h.call(`/personas/refs/file?id=default&imageId=${id}`);
    assert.equal(after.status, 404);

    const audit = readAudit(h.dir);
    const delRow = audit.find((x) => x.op === 'persona.refs.delete' && String(x.note || '').startsWith('ok '));
    assert.ok(delRow, '删除成功后应写 audit');
    assert.ok(delRow.note.includes('default'));
    assert.ok(delRow.note.includes(id));
    for (const row of audit) {
      assert.equal(JSON.stringify(row).includes(png.toString('base64')), false, '审计不得包含图片正文');
    }
    const delAgain = await h.call('/personas/refs/delete', {
      method: 'POST', body: { id: 'default', imageId: id },
    });
    assert.equal(delAgain.status, 404);
  } finally { h.close(); }
});

test('H5b 删人格（单删 + 批量删）级联清理 personas/.refs/<id>/', async () => {
  const h = await bootHost((dir) => {
    writeFileSync(join(dir, 'personas', 'gone.md'), PERSONA_MD, 'utf8');
    writeFileSync(join(dir, 'personas', 'gone2.md'), PERSONA_MD, 'utf8');
  });
  try {
    await uploadVia(h, 'gone', pngOf('h5b-1'));
    await uploadVia(h, 'gone2', pngOf('h5b-2'));
    assert.equal(existsSync(refDir(h.dir, 'gone')), true);
    assert.equal(existsSync(refDir(h.dir, 'gone2')), true);

    const removed = await h.call('/personas/remove', { method: 'POST', body: { id: 'gone' } });
    assert.equal(removed.status, 200);
    assert.equal(removed.json.ok, true);
    assert.equal(existsSync(refDir(h.dir, 'gone')), false, '单删人格后参考图目录应被级联清理');

    const batch = await h.call('/personas/batch/remove', { method: 'POST', body: { ids: ['gone2'] } });
    assert.equal(batch.status, 200);
    assert.equal(batch.json.ok, true);
    assert.equal(existsSync(refDir(h.dir, 'gone2')), false, '批量删人格后参考图目录同样清理');
  } finally { h.close(); }
});

test('B1 .refs 不在 backup.SKIP：createBackup 会带上 personas/.refs 下的图与索引', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'roost-refs-b1-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  writeFileSync(join(root, 'config.json'), JSON.stringify({ persona: { current: 'default' } }), 'utf8');
  const dir = join(root, 'personas', '.refs', 'default');
  mkdirSync(dir, { recursive: true });
  const png = pngOf('b1');
  const id = createHash('sha256').update(png).digest('hex').slice(0, 16);
  writeFileSync(join(dir, `${id}.png`), png);
  writeFileSync(join(dir, 'index.json'), JSON.stringify({
    v: 1,
    images: [{
      id, file: `${id}.png`, sha256: createHash('sha256').update(png).digest('hex'),
      bytes: png.length, mime: 'image/png', note: '', reference: true, at: Date.now(),
    }],
  }, null, 2), 'utf8');

  const exp = createBackup({ root, out: join(root, 'backups'), now: new Date('2026-12-18T00:00:00.000Z') });
  const st = stageRestore({ zip: exp.file, root });
  assert.ok(st.files >= 3, `应包含 config.json + index.json + 图片，实际 ${st.files}`);
  assert.equal(existsSync(join(root, '.restore', 'personas', '.refs', 'default', 'index.json')), true,
    '.refs/index.json 必须进备份');
  assert.equal(existsSync(join(root, '.restore', 'personas', '.refs', 'default', `${id}.png`)), true,
    '.refs 图片必须进备份');
});

test('B2 shouldSkip：personas/.refs 正常进备份、.tmp 临时文件被跳', () => {
  assert.equal(shouldSkip('personas/.refs/x/index.json'), false, '.refs 索引不得被 SKIP');
  assert.equal(shouldSkip('personas/.refs/x/0123456789abcdef.png'), false, '.refs 图片不得被 SKIP');
  assert.equal(shouldSkip('personas/.refs/x/index.json.tmp'), true, '.tmp 临时文件必须被跳');
  assert.equal(shouldSkip('personas/.refs/x/foo.tmp'), true, '.tmp 后缀必须被跳');
});

test('B3 dataDir(botId) 下 .refs 随 per-bot 目录变化（默认 per-bot，同 personas）', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'roost-refs-b3-'));
  const prevData = process.env.DSH_ROOST_DATA;
  const prevBot = process.env.DSH_ROOST_BOT;
  t.after(() => {
    setActiveBotId('');
    if (prevData === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prevData;
    if (prevBot === undefined) delete process.env.DSH_ROOST_BOT;
    else process.env.DSH_ROOST_BOT = prevBot;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  process.env.DSH_ROOST_DATA = root;
  delete process.env.DSH_ROOST_BOT;
  setActiveBotId('');

  const a = dataDir('bot-a');
  const b = dataDir('bot-b');
  assert.notEqual(a, b, '不同 botId 必须落不同目录');
  assert.equal(a, join(root, 'bots', 'bot-a'));

  const png = pngOf('b3');
  const storeA = createPersonaRefs({ dataDir: dataDir('bot-a') });
  const ra = storeA.upload('default', { buffer: png });
  assert.equal(ra.ok, true);
  assert.equal(existsSync(join(a, 'personas', '.refs', 'default', `${ra.image.id}.png`)), true,
    'bot-a 的参考图应落在 bots/bot-a/personas/.refs 下');
  assert.equal(existsSync(join(b, 'personas', '.refs', 'default', `${ra.image.id}.png`)), false,
    '不应落到 bot-b 目录');

  setActiveBotId('bot-b');
  const storeB = createPersonaRefs({ dataDir: dataDir() });
  const rb = storeB.upload('default', { buffer: pngOf('b3-b') });
  assert.equal(rb.ok, true);
  assert.equal(existsSync(join(b, 'personas', '.refs', 'default', `${rb.image.id}.png`)), true,
    'activeBotId 变化后 dataDir() 的 .refs 跟着 per-bot 走');
  assert.equal(storeA.list('default').length, 1, '两个 bot 的参考图互相隔离');
  assert.equal(storeB.list('default').length, 1);
});
