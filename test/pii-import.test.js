// U42 批 B：两个导入入口接线（/memory/import、/personas/save 粘贴来源）
// + 配置键 memory.importMask + 反向回归（其它写入面绝不脱敏）。
// 覆盖子方案 §6 I01–I12；I01–I11 走真实路由，I12 走 /config 读写。

import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

const noop = () => () => {};

globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

async function bootHost(cfgPatch = {}, seed = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-pii-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfgPatch), 'utf8');
  if (seed.ownership) {
    writeFileSync(join(dir, 'persona-ownership.json'), JSON.stringify(seed.ownership), 'utf8');
  }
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
        routes.set(r.path, r.handler);
        return noop;
      },
    },
    config: {},
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m), debug: () => {} },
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

  const call = async (path, { method = 'GET', body = null } = {}) => {
    const handler = routes.get('/roost/api' + path.split('?')[0]);
    if (!handler) throw new Error(`路由没注册：${path}`);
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
    res.statusCode = 0;
    res.headers = resHeaders;
    res.setHeader = (k, v) => { resHeaders[String(k).toLowerCase()] = v; };
    res.writeHead = (code, headers) => {
      res.statusCode = Number(code) || res.statusCode;
      for (const [k, v] of Object.entries(headers || {})) resHeaders[String(k).toLowerCase()] = v;
      return res;
    };
    const req = {
      url: path,
      method,
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin' },
      [Symbol.asyncIterator]: async function* () {
        if (body !== null) yield Buffer.from(JSON.stringify(body));
      },
    };
    await handler(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    let fallback = null;
    await Promise.race([
      finished,
      new Promise((r) => { fallback = setTimeout(r, 2000); }),
    ]);
    if (fallback) clearTimeout(fallback);
    const raw = Buffer.concat(chunks);
    return { status: res.statusCode, json: raw.length ? JSON.parse(raw.toString('utf8')) : null, raw };
  };

  const fileOf = (name) => join(dir, name);
  const readJson = (name) => JSON.parse(readFileSync(fileOf(name), 'utf8'));
  return { dir, call, off, logs, fileOf, readJson };
}

/* ---------------- I01–I05：/memory/import ---------------- */

test('I01 /memory/import 带手机/邮箱/身份证的事实 → memory.json 正文打码', async () => {
  const h = await bootHost({});
  try {
    const r = await h.call('/memory/import', {
      method: 'POST',
      body: {
        global: ['我的手机13800138000，邮箱alice@example.com', '身份证110101199003071233'],
        chats: { g1: ['群里说 QQ：123456789'] },
      },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.imported, 3);
    assert.equal(r.json.masked, 3);

    const m = h.readJson('memory.json');
    assert.equal(m.global[0], '我的手机138****8000，邮箱a***@example.com');
    assert.equal(m.global[1], '身份证110101**********33');
    assert.equal(m.chats.g1[0], '群里说 QQ：12*****89');
    const rawFile = readFileSync(h.fileOf('memory.json'), 'utf8');
    assert.equal(rawFile.includes('13800138000'), false, '原文手机号不能落盘');
    assert.equal(rawFile.includes('alice@example.com'), false, '原文邮箱不能落盘');
    assert.equal(rawFile.includes('123456789'), false, '原文 QQ 号不能落盘');
  } finally {
    h.off?.();
  }
});

test('I02 chats 键与 meta 的 at/w/src/about 原样（键不打码、元数据不动）', async () => {
  const h = await bootHost({});
  try {
    await h.call('/memory/import', {
      method: 'POST',
      body: {
        global: ['我的手机13800138000'],
        chats: { 13800138000: ['备用号13900139000'] },
      },
    });
    const m = h.readJson('memory.json');
    assert.deepEqual(Object.keys(m.chats), ['13800138000'], 'chats 键名不能被字段清洗');
    assert.equal(m.chats['13800138000'][0], '备用号139****9000');
    const gm = m.meta.global['我的手机138****8000'];
    assert.equal(typeof gm.at, 'number');
    assert.equal(gm.w, 1);
    assert.equal(gm.src, null);
    assert.equal('about' in gm, false);
    const cm = m.meta.chats['13800138000']['备用号139****9000'];
    assert.equal(typeof cm.at, 'number');
    assert.equal(cm.w, 1);
    assert.equal(cm.src, null);
    assert.equal('about' in cm, false);
    assert.equal(typeof m.meta.chats['13800138000'], 'object');
  } finally {
    h.off?.();
  }
});

test('I03 再次 import 同 payload → imported:0 且文件字节不变', async () => {
  const h = await bootHost({});
  try {
    const payload = { global: ['电话13800138000', '普通事实'], chats: { g1: ['邮箱alice@example.com'] } };
    const r1 = await h.call('/memory/import', { method: 'POST', body: payload });
    assert.equal(r1.json.imported, 3);
    const b1 = readFileSync(h.fileOf('memory.json'));
    const r2 = await h.call('/memory/import', { method: 'POST', body: payload });
    assert.equal(r2.json.ok, true);
    assert.equal(r2.json.imported, 0);
    assert.equal(r2.json.masked, 0);
    const b2 = readFileSync(h.fileOf('memory.json'));
    assert.equal(Buffer.compare(b1, b2), 0, '重复导入不应改字节/元数据');
  } finally {
    h.off?.();
  }
});

test('I04 memory.importMask:false → 原文入库、masked:0', async () => {
  const h = await bootHost({ memory: { importMask: false } });
  try {
    const r = await h.call('/memory/import', {
      method: 'POST',
      body: { global: ['电话13800138000 邮箱alice@example.com'], chats: {} },
    });
    assert.equal(r.json.imported, 1);
    assert.equal(r.json.masked, 0);
    const m = h.readJson('memory.json');
    assert.equal(m.global[0], '电话13800138000 邮箱alice@example.com');
  } finally {
    h.off?.();
  }
});

test('I05 配置缺 memory.importMask → 视为开启（默认打码）', async () => {
  const h = await bootHost({ memory: { offChats: [] } });
  try {
    const r = await h.call('/memory/import', {
      method: 'POST',
      body: { global: ['电话13900139000'], chats: {} },
    });
    assert.equal(r.json.masked, 1);
    assert.equal(h.readJson('memory.json').global[0], '电话139****9000');
  } finally {
    h.off?.();
  }
});

/* ---------------- I06–I07：粘贴导入 vs 普通编辑 ---------------- */

test('I06 粘贴导入（origin:paste，含带标签 QQ 号）→ 文件内为打码', async () => {
  const h = await bootHost({});
  try {
    const raw = '---\nname: pastePii\n---\n\n找我 QQ：123456789 或电话13800138000';
    const r = await h.call('/personas/save', {
      method: 'POST',
      body: { id: 'pastePii', raw, origin: 'paste' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.masked, 2);
    const file = h.fileOf('personas/pastePii.md');
    assert.ok(existsSync(file));
    const text = readFileSync(file, 'utf8');
    assert.ok(text.includes('QQ：12*****89'));
    assert.ok(text.includes('138****8000'));
    assert.equal(text.includes('123456789'), false);
    assert.equal(text.includes('13800138000'), false);
  } finally {
    h.off?.();
  }
});

test('I07 /personas/save 无 origin（普通编辑）→ 原文保存、不打码', async () => {
  const h = await bootHost({});
  try {
    const raw = '---\nname: editPii\n---\n\n找我 QQ：123456789 或电话13800138000';
    const r = await h.call('/personas/save', {
      method: 'POST',
      body: { id: 'editPii', raw },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.masked, 0);
    const text = readFileSync(h.fileOf('personas/editPii.md'), 'utf8');
    assert.ok(text.includes('QQ：123456789'));
    assert.ok(text.includes('13800138000'));
  } finally {
    h.off?.();
  }
});

/* ---------------- I08–I11：反向回归（其它入口不脱敏） ---------------- */

test('I08 /memory/add 写裸手机号 → 原文（禁脱敏回归）', async () => {
  const h = await bootHost({});
  try {
    const r = await h.call('/memory/add', {
      method: 'POST',
      body: { fact: '手记：电话13800138000 邮箱alice@example.com' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    const m = h.readJson('memory.json');
    assert.ok(m.global.includes('手记：电话13800138000 邮箱alice@example.com'));
  } finally {
    h.off?.();
  }
});

test('I09 /memory/fact update 写裸邮箱/手机号 → 原文', async () => {
  const { factIdOf } = await import('../src/memory.js');
  const h = await bootHost({});
  try {
    await h.call('/memory/add', { method: 'POST', body: { fact: '待修改旧事实' } });
    const r = await h.call('/memory/fact', {
      method: 'POST',
      body: {
        action: 'update',
        scope: 'global',
        id: factIdOf('待修改旧事实'),
        text: '新正文邮箱alice@example.com 手机13800138000',
      },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    const m = h.readJson('memory.json');
    assert.ok(m.global.includes('新正文邮箱alice@example.com 手机13800138000'));
  } finally {
    h.off?.();
  }
});

test('I10 /personas/sections/save 写裸手机号/邮箱 → 原文', async () => {
  const h = await bootHost({});
  try {
    await h.call('/personas/save', {
      method: 'POST',
      body: { id: 'sectionsPii', raw: '---\nname: sectionsPii\n---\n\n旧正文' },
    });
    const r = await h.call('/personas/sections/save', {
      method: 'POST',
      body: {
        id: 'sectionsPii',
        sections: {
          body: '分节正文 13800138000 alice@example.com',
          firstMes: '',
          demos: '',
          lore: '',
        },
      },
    });
    assert.equal(r.status, 200);
    const text = readFileSync(h.fileOf('personas/sectionsPii.md'), 'utf8');
    assert.ok(text.includes('13800138000'));
    assert.ok(text.includes('alice@example.com'));
  } finally {
    h.off?.();
  }
});

test('I11 /memory/inherit/commit 复制含 PII 正文 → 原文（同库复制不脱敏）', async () => {
  const h = await bootHost(
    { persona: { scope: { enabled: true } } },
    { ownership: { policy: 'shared', owner: '', byChat: {}, marks: {} } },
  );
  try {
    for (const id of ['inheritFrom', 'inheritTo']) {
      const r = await h.call('/personas/save', {
        method: 'POST',
        body: { id, raw: `---\nname: ${id}\n---\n\nhello` },
      });
      assert.equal(r.status, 200);
    }
    const bodyText = '继承含PII 电话13800138000 邮箱alice@example.com';
    const r = await h.call('/memory/inherit/commit', {
      method: 'POST',
      body: { from: 'inheritFrom', to: 'inheritTo', items: [{ chatId: 'g1', text: bodyText }] },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.added, 1);
    const m = h.readJson('memory.json');
    assert.ok(m.chats['g1::p:inheritTo'].includes(bodyText), '继承必须原文写入');
  } finally {
    h.off?.();
  }
});

/* ---------------- I12–I14：配置与接线源码切片 ---------------- */

test('I12 配置键 memory.importMask 读取/回写后保留（缺省开、不丢其它 memory 键）', async () => {
  const h = await bootHost({ memory: {} });
  try {
    const g = await h.call('/config');
    assert.equal(g.json.config.memory.importMask, true, '缺省开启');
    const r = await h.call('/config', { method: 'POST', body: { memory: { importMask: false } } });
    assert.equal(r.status, 200);
    const g2 = await h.call('/config');
    assert.equal(g2.json.config.memory.importMask, false);
    const disk = h.readJson('config.json');
    assert.equal(disk.memory.importMask, false);
    assert.equal(disk.memory.deepEvery, 15, '其它 memory 默认值不能被冲掉');
    const r2 = await h.call('/config', { method: 'POST', body: { memory: { importMask: true } } });
    assert.equal(r2.status, 200);
    assert.equal(h.readJson('config.json').memory.importMask, true);
  } finally {
    h.off?.();
  }
});

test('I13 host 源码切片：/memory/import 传 enabled+stats、/personas/save 判 origin', () => {
  const src = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.ok(src.includes("route('/memory/import'"));
  assert.ok(src.includes('memory.import(body ?? {}, { enabled, stats })'));
  assert.ok(src.includes('cfg?.memory?.importMask !== false'));
  assert.ok(src.includes('{ ok: true, imported: n, masked: stats.masked }'));
  assert.ok(src.includes("b.origin === 'paste'"));
  assert.ok(src.includes('maskPiiTextCount(String(raw ?? \'\'))'));
  assert.ok(src.includes('{ ok: true, message: \'已保存\', id: b.id, masked }'));
});

test('I14 client 源码切片：粘贴导入带 origin、import toast 显示脱敏条数', () => {
  const client = readClientSource('client-src/client.ts');
  assert.ok(client.includes("post('/personas/save', { id, raw: text, origin: 'paste' })"));
  assert.ok(client.includes("post('/personas/save', { id: editId, raw })"), '普通整份编辑不变');
  assert.ok(client.includes("post('/memory/import', {})"));
  assert.ok(client.includes('masked > 0'));
  assert.ok(client.includes('条已脱敏'));
});
