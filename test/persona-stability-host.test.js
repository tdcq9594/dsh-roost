/**
 * U43 批 A · 人格稳定度宿主接线测试（temp dataDir，不起真服务、不写真实数据）
 *
 * 覆盖 T11 路由形状/无正文/关闭态零文件、T12 anchor 路由+审计+幂等+失败审计、
 * T14 客户端源码/产物/路由配对、T16 备份包含、T17 读报告不改写旧文件、
 * 事件挂钩（panel / manual / teach / ext 回调）与失败吞错。
 */
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { createHash } from 'node:crypto';

import { createBackup, stageRestore, shouldSkip } from '../src/backup.js';
import { createPersonaSupplementStore } from '../src/persona-supplement.js';
import { createPersonaTeach } from '../src/persona-teach.js';

const noop = () => () => {};

/** 避免 host 启动时的网络探测打到真实地址（同 routes.test.js） */
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

const PERSONA_MD = '---\nname: 默认\n---\n\n## 性格\n温和安静，喜欢猫。\n';

async function bootHost({ cfgPatch = {}, seedFn = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-stability-host-'));
  mkdirSync(join(dir, 'personas'), { recursive: true });
  const cfg = { persona: { current: 'default' }, ...cfgPatch };
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg), 'utf8');
  writeFileSync(join(dir, 'personas', 'default.md'), PERSONA_MD, 'utf8');
  if (seedFn) seedFn(dir);
  const oldEnv = process.env.DSH_ROOST_DATA;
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
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  };
  return { dir, call, routes, logs, close };
}

const stateFile = (dir) => join(dir, 'persona-stability.json');
const readState = (dir) => JSON.parse(readFileSync(stateFile(dir), 'utf8'));
const readAudit = (dir) => {
  const f = join(dir, 'audit.log');
  if (!existsSync(f)) return [];
  return readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
};

/* ---------------- T11 GET 路由形状 / 无正文 / 关闭态 ---------------- */

test('T11 GET /persona/stability：缺 id 400 / 未知 404 / 默认首读懒建 first-seen 锚点，响应不含正文', async () => {
  const h = await bootHost({
    seedFn: (dir) => {
      mkdirSync(join(dir, 'personas', '.supplements'), { recursive: true });
      writeFileSync(join(dir, 'personas', '.supplements', 'default.md'), '补全里的秘密规则\n', 'utf8');
      writeFileSync(join(dir, 'profiles.json'), JSON.stringify([
        { key: 'u1', name: '小明', impression: '档案里的秘密印象', tips: '', dislikes: '', style: '', persona: '', at: 1, hits: 1 },
      ]), 'utf8');
    },
  });
  try {
    const r0 = h.routes.get('/roost/api/persona/stability');
    assert.ok(r0, '缺 GET /persona/stability 路由');
    assert.equal(r0.auth, 'required', '必须经 route() 栅栏（auth required）');
    assert.equal(existsSync(stateFile(h.dir)), false, '启动本身不建 sidecar（懒建在首次读报告）');

    assert.equal((await h.call('/persona/stability')).status, 400);
    assert.equal((await h.call('/persona/stability?id=../x')).status, 400);
    const miss = await h.call('/persona/stability?id=no-such');
    assert.equal(miss.status, 404);
    assert.equal(miss.json.ok, false);

    const r = await h.call('/persona/stability?id=default');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.personaId, 'default');
    assert.equal(r.json.score, 100, '首次快照与当前一致 → 100');
    assert.equal(r.json.band, 'stable');
    assert.equal(r.json.components.body.weight, 0.5);
    assert.equal(r.json.components.supplement.weight, 0.3);
    assert.equal(r.json.components.profiles.weight, 0.2);
    assert.equal(r.json.components.body.drift, 0);
    assert.equal(r.json.components.supplement.drift, 0);
    assert.equal(r.json.components.profiles.drift, 0);
    assert.equal(r.json.anchor.source, 'first-seen');
    assert.ok(r.json.anchor.bodyAt > 0);
    assert.deepEqual(Object.keys(r.json.events).sort(), ['clamped7d', 'last7d', 'latestAt']);
    assert.equal(typeof r.json.computedAt, 'number');
    assert.equal(r.json.note, '');

    /** 首次 GET 建 sidecar 并写 first-seen 锚点 */
    assert.equal(existsSync(stateFile(h.dir)), true, '首次 GET 懒建 sidecar');
    const st = readState(h.dir);
    assert.equal(st.version, 1);
    assert.equal(st.anchors.personas.default.body.source, 'first-seen');
    assert.equal(st.anchors.personas.default.supplement.source, 'first-seen');
    assert.equal(st.anchors.profiles.u1.source, 'first-seen');
    assert.ok(st.anchors.personas.default.body.text.includes('温和安静'));
    assert.equal(st.anchors.profiles.u1.fields.impression, '档案里的秘密印象');

    /** 响应不含任何正文 */
    const json = JSON.stringify(r.json);
    assert.equal(json.includes('温和安静'), false, '不得含人格正文');
    assert.equal(json.includes('秘密规则'), false, '不得含补全正文');
    assert.equal(json.includes('秘密印象'), false, '不得含档案正文');
    assert.equal(json.includes('"u1"'), false, '不得含人物 key/正文');
  } finally { h.close(); }
});

test('T11b enabled:false：不挂路由、不建 sidecar、写入钩子零行为', async () => {
  const h = await bootHost({
    cfgPatch: { stability: { enabled: false } },
    seedFn: (dir) => {
      writeFileSync(join(dir, 'profiles.json'), JSON.stringify([
        { key: 'u1', name: '小明', impression: '旧', tips: '', dislikes: '', style: '', persona: '', at: 1, hits: 1 },
      ]), 'utf8');
    },
  });
  try {
    assert.equal(h.routes.has('/roost/api/persona/stability'), false, '关闭态不挂 GET 路由');
    assert.equal(h.routes.has('/roost/api/persona/stability/anchor'), false, '关闭态不挂 POST 路由');
    assert.equal(existsSync(stateFile(h.dir)), false);

    /** 既有写入照常成功，但零 sidecar */
    const saved = await h.call('/personas/save', { method: 'POST', body: { id: 'default', raw: '改过的正文' } });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.ok, true);
    const q = await h.call('/quick', {
      method: 'POST',
      body: { viaExt: '@panel', op: 'persona.edit', arg: { key: 'u1', patch: { impression: '新' } } },
    });
    assert.equal(q.status, 200);
    assert.equal(q.json.ok, true);
    assert.equal(existsSync(stateFile(h.dir)), false, '关闭态不得建 sidecar');
  } finally { h.close(); }
});

/* ---------------- T12 anchor 路由 + 审计 + 幂等 ---------------- */

test('T12 POST /persona/stability/anchor：confirm 校验/未知人格/成功审计/幂等/失败审计/note 无正文', async () => {
  const h = await bootHost();
  try {
    const first = await h.call('/persona/stability?id=default');
    assert.equal(first.status, 200);
    assert.equal(first.json.score, 100);

    /** 改正文（模拟外部改写，不经面板手改刷新锚点）→ 漂移 → 重设锚点 */
    const newRaw = '---\nname: 默认\n---\n\n## 性格\n完全换了一种写法，和原来完全不同。\n';
    writeFileSync(join(h.dir, 'personas', 'default.md'), newRaw, 'utf8');
    const drifted = await h.call('/persona/stability?id=default');
    assert.ok(drifted.json.score < 100, `改完正文应产生漂移，实际 ${drifted.json.score}`);

    /** 缺 confirm / 非法 layer / 缺 id / 未知人格：均失败并写 fail 审计 */
    for (const [name, body, code] of [
      ['缺 confirm', { id: 'default', layer: 'all' }, 400],
      ['confirm=false', { id: 'default', layer: 'all', confirm: false }, 400],
      ['非法 layer', { id: 'default', layer: 'weird', confirm: true }, 400],
      ['缺 id', { layer: 'all', confirm: true }, 400],
      ['未知人格', { id: 'no-such', layer: 'all', confirm: true }, 404],
    ]) {
      const r = await h.call('/persona/stability/anchor', { method: 'POST', body });
      assert.equal(r.status, code, `${name} 应 ${code}，实际 ${r.status}`);
      assert.equal(r.json.ok, false, `${name} 必须失败`);
    }
    let audits = readAudit(h.dir).filter((x) => x.op === 'persona.anchor.set');
    assert.ok(audits.some((x) => x.note === 'fail 400'), '失败要写 fail 400 审计');
    assert.ok(audits.some((x) => x.note === 'fail 404'), '失败要写 fail 404 审计');

    /** 成功：写锚点 + ok 审计（note 只含 id/layer） */
    const ok = await h.call('/persona/stability/anchor', {
      method: 'POST', body: { id: 'default', layer: 'all', confirm: true },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);
    audits = readAudit(h.dir).filter((x) => x.op === 'persona.anchor.set');
    const okRow = audits.find((x) => x.note === 'ok persona=default layer=all');
    assert.ok(okRow, '成功审计 note 应为 ok persona=<id> layer=<layer>');
    assert.equal(okRow.chatId, 'panel');
    for (const row of readAudit(h.dir)) {
      const s = JSON.stringify(row);
      assert.equal(s.includes('完全换了一种写法'), false, '审计不得包含人格正文');
      assert.equal(s.includes('温和安静'), false, '审计不得包含人格正文');
    }

    const after = await h.call('/persona/stability?id=default');
    assert.equal(after.json.score, 100, '重设锚点后回到 100');
    assert.equal(after.json.anchor.source, 'reset');
    assert.equal(after.json.anchor.bodyAt > 0, true);

    /** 幂等：内容未变再 POST 不写盘、不重复事件，只回 ok */
    const beforeBytes = readFileSync(stateFile(h.dir), 'utf8');
    const beforeEvents = readState(h.dir).events.length;
    const again = await h.call('/persona/stability/anchor', {
      method: 'POST', body: { id: 'default', layer: 'all', confirm: true },
    });
    assert.equal(again.status, 200);
    assert.equal(again.json.ok, true);
    assert.equal(readFileSync(stateFile(h.dir), 'utf8'), beforeBytes, '幂等：sidecar 字节不变');
    assert.equal(readState(h.dir).events.length, beforeEvents, '幂等：不重复事件');

    /** layer=body 只重设正文锚点 */
    const bodyOnly = await h.call('/persona/stability/anchor', {
      method: 'POST', body: { id: 'default', layer: 'body', confirm: true },
    });
    assert.equal(bodyOnly.status, 200);
    assert.equal(bodyOnly.json.layer, 'body');
  } finally { h.close(); }
});

/* ---------------- T14 客户端源码/产物/路由配对 ---------------- */

test('T14 客户端：HerTab 只读稳定度小节文案与调用、产物同步、路由单引号配对', () => {
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const clientSrc = readClientSource('client-src/client.ts');
  const clientOut = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');

  assert.ok(host.includes("route('/persona/stability'"), '后端 GET 路由必须用单引号注册');
  assert.ok(host.includes("route('/persona/stability/anchor'"), '后端 POST 路由必须用单引号注册');
  for (const src of [clientSrc, clientOut]) {
    assert.ok(src.includes("get('/persona/stability?id='"), '前端要调 GET 稳定度报告');
    assert.ok(src.includes("post('/persona/stability/anchor'"), '前端要调 POST 锚点');
    assert.ok(src.includes('confirm: true'), '前端要显式带 confirm:true');
    for (const must of [
      '人格稳定度', '尚未建立锚点', '以当前为锚点', '稳定度 ',
      '正文漂移', '补全漂移', '档案漂移', '锚点：', '近 7 天事件',
      '轻度漂移', '明显漂移', '大幅漂移', '首次快照',
    ]) {
      assert.ok(src.includes(must), `客户端缺少稳定度文案「${must}」`);
    }
  }
  /** 非编号 Sec：不改页签结构编号（卡片挂在编辑弹窗里） */
  assert.ok(clientSrc.includes("h(Sec, { title: '人格稳定度' }"), '稳定度小节必须是非编号 Sec');
  /** 路由配对：routes.test 的正则口径 */
  const routes = [...host.matchAll(/route\('(\/[a-z/-]+)'/g)].map((m) => m[1]);
  for (const p of ['/persona/stability', '/persona/stability/anchor']) {
    assert.ok(routes.includes(p), `routes.test 正则采集不到 ${p}`);
    assert.ok(clientSrc.includes(`'${p}`), `前端没有 ${p} 入口`);
  }
});

/* ---------------- T16 备份包含 ---------------- */

test('T16 backup：persona-stability.json 不在 SKIP，createBackup/stageRestore 会带上', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'roost-stability-bak-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  writeFileSync(join(root, 'config.json'), JSON.stringify({ persona: { current: 'default' } }), 'utf8');
  writeFileSync(join(root, 'persona-stability.json'), JSON.stringify({
    version: 1,
    anchors: { personas: {}, profiles: {} },
    events: [],
  }, null, 2), 'utf8');

  assert.equal(shouldSkip('persona-stability.json'), false, 'sidecar 不得被 backup.SKIP');
  const exp = createBackup({ root, out: join(root, 'backups'), now: new Date('2026-12-18T00:00:00.000Z') });
  const st = stageRestore({ zip: exp.file, root });
  assert.equal(st.ok, true);
  assert.ok(st.files >= 2);
  assert.equal(existsSync(join(root, '.restore', 'persona-stability.json')), true,
    'persona-stability.json 必须进备份');
});

/* ---------------- T17 读报告不改写旧文件 ---------------- */

test('T17 GET 报告只读：不改 personas/补全/档案/配置，重复读 sidecar 字节不变；关闭态零文件', async () => {
  const h = await bootHost({
    seedFn: (dir) => {
      mkdirSync(join(dir, 'personas', '.supplements'), { recursive: true });
      writeFileSync(join(dir, 'personas', '.supplements', 'default.md'), '规则一\n规则二\n', 'utf8');
      writeFileSync(join(dir, 'profiles.json'), JSON.stringify([
        { key: 'u1', name: '小明', impression: '旧印象', tips: '', dislikes: '', style: '', persona: '', at: 1, hits: 1 },
      ]), 'utf8');
    },
  });
  try {
    const watched = [
      join(h.dir, 'config.json'),
      join(h.dir, 'personas', 'default.md'),
      join(h.dir, 'personas', '.supplements', 'default.md'),
      join(h.dir, 'profiles.json'),
    ];
    const before = watched.map((f) => readFileSync(f, 'utf8'));
    const r1 = await h.call('/persona/stability?id=default&chatId=g1');
    assert.equal(r1.status, 200);
    assert.ok('groupD_sup' in r1.json, '传 chatId 时额外给 groupD_sup 明细');
    assert.equal(JSON.stringify(r1.json).includes('规则一'), false, '响应不含补全正文');
    assert.deepEqual(watched.map((f) => readFileSync(f, 'utf8')), before, '读报告不得改写旧文件');
    const sidecar1 = readFileSync(stateFile(h.dir), 'utf8');

    const r2 = await h.call('/persona/stability?id=default&chatId=g1');
    assert.equal(r2.status, 200);
    assert.equal(readFileSync(stateFile(h.dir), 'utf8'), sidecar1, '重复读不重写 sidecar');
  } finally { h.close(); }
});

/* ---------------- 事件/锚点挂钩 ---------------- */

test('T17b 挂钩：/personas/save、/sections/save、/remove、/quick persona.edit 刷新/清理锚点并记事件', async () => {
  const h = await bootHost({
    seedFn: (dir) => {
      writeFileSync(join(dir, 'personas', 'gone.md'), PERSONA_MD, 'utf8');
      writeFileSync(join(dir, 'profiles.json'), JSON.stringify([
        { key: 'u1', name: '小明', impression: '旧印象', tips: '', dislikes: '', style: '', persona: '', at: 1, hits: 1 },
      ]), 'utf8');
    },
  });
  try {
    /** 先读一次报告建立 first-seen（含 profiles 锚点） */
    await h.call('/persona/stability?id=default');
    await h.call('/persona/stability?id=gone');

    /** /personas/save：刷新正文锚点（manual）+ panel 事件，返回值不变 */
    const newRaw = '---\nname: 默认\n---\n\n## 性格\n新的正文内容。\n';
    const saved = await h.call('/personas/save', { method: 'POST', body: { id: 'default', raw: newRaw } });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.json, { ok: true, message: '已保存', id: 'default', masked: 0 });
    let st = readState(h.dir);
    assert.equal(st.anchors.personas.default.body.text, newRaw);
    assert.equal(st.anchors.personas.default.body.source, 'manual');
    assert.ok(st.events.some((e) => e.target === 'default' && e.actor === 'panel' && e.kind === 'write' && e.detail === 'save'));

    /** /personas/sections/save：刷新正文锚点 + sections-save 事件 */
    const sec = await h.call('/personas/sections?id=default');
    assert.equal(sec.status, 200);
    const secSave = await h.call('/personas/sections/save', {
      method: 'POST', body: { id: 'default', blocks: sec.json.blocks },
    });
    assert.equal(secSave.status, 200);
    assert.ok(secSave.json.ok);
    st = readState(h.dir);
    assert.ok(st.events.some((e) => e.target === 'default' && e.actor === 'panel' && e.detail === 'sections-save'));

    /** /quick persona.edit：刷新 L3 人工锚点 + actor manual 事件 */
    const q = await h.call('/quick', {
      method: 'POST',
      body: { viaExt: '@panel', op: 'persona.edit', arg: { key: 'u1', patch: { impression: '新印象' } } },
    });
    assert.equal(q.status, 200);
    assert.equal(q.json.ok, true);
    st = readState(h.dir);
    assert.equal(st.anchors.profiles.u1.fields.impression, '新印象');
    assert.equal(st.anchors.profiles.u1.source, 'manual');
    assert.ok(st.events.some((e) => e.layer === 'profiles' && e.target === 'u1' && e.actor === 'manual' && e.kind === 'write'));

    /** /personas/remove：清锚点但保留事件账本 + panel remove 事件 */
    const removed = await h.call('/personas/remove', { method: 'POST', body: { id: 'gone' } });
    assert.equal(removed.status, 200);
    assert.equal(removed.json.ok, true);
    st = readState(h.dir);
    assert.equal(st.anchors.personas.gone, undefined, '删人格要清锚点');
    assert.ok(st.events.some((e) => e.target === 'gone' && e.actor === 'panel' && e.detail === 'remove'), '事件账本保留并记 remove');
  } finally { h.close(); }
});

test('T17c guard.mode=off 不记事件（锚点仍刷新）；写 sidecar 失败不阻塞既有写入', async () => {
  const off = await bootHost({ cfgPatch: { stability: { guard: { mode: 'off' } } } });
  try {
    const saved = await off.call('/personas/save', { method: 'POST', body: { id: 'default', raw: '改一下' } });
    assert.equal(saved.status, 200);
    const st = readState(off.dir);
    assert.equal(st.events.length, 0, 'guard.mode=off 不得记事件');
    assert.equal(st.anchors.personas.default.body.text, '改一下');
  } finally { off.close(); }

  /** 把 sidecar 路径占成目录 → 写盘失败，但 /personas/save 仍成功（旁路失败吞掉） */
  const broken = await bootHost({
    seedFn: (dir) => { mkdirSync(stateFile(dir), { recursive: true }); },
  });
  try {
    const saved = await broken.call('/personas/save', { method: 'POST', body: { id: 'default', raw: '照样能存' } });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.ok, true);
    assert.equal(readFileSync(join(broken.dir, 'personas', 'default.md'), 'utf8'), '照样能存');
  } finally { broken.close(); }
});

/* ---------------- persona-teach 可选回调 ---------------- */

test('teach onEvent：写入成功后回调（含 changedLines/scope），失败/跳过不回调，回调抛错不影响返回', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-stability-teach-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  let nowMs = 1_700_000_000_000;
  const store = createPersonaSupplementStore({ dataDir: dir, now: () => nowMs });
  const source = '以后别用好的呢，改成嗯';
  const state = {
    bucket: 'owner', kind: 'group', chatId: 'g1', senderId: 'u1',
    messages: [{ id: 'm1', senderId: 'u1', text: source }],
    personaId: 'default', override: '', replyTo: '',
  };
  const makeLlm = (payload) => ({
    stream() {
      return (async function* gen() {
        yield { type: 'text-delta', text: JSON.stringify(payload) };
        yield { type: 'finish', reason: { kind: 'ok' } };
      })();
    },
  });
  const events = [];
  const teach = createPersonaTeach({
    store,
    now: () => nowMs,
    getLlm: () => makeLlm({ action: 'append', scope: 'persona', evidence: source, content: '不要用「好的呢」' }),
    getModelSel: () => ({ provider: 'p', model: 'm' }),
    getConfig: () => ({ persona: { teach: { enabled: true, confirmDestructive: true } } }),
    audit: () => {},
    contextOf: () => ({ ...state, messages: state.messages.map((m) => ({ ...m })) }),
    onEvent: (info) => events.push(info),
  });
  const r = await teach.execute({ action: 'teach' }, { turnRef: {} });
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.equal(r.action, 'append');
  assert.equal(events.length, 1, '写入成功回调一次');
  assert.equal(events[0].layer, 'supplement');
  assert.equal(events[0].personaId, 'default');
  assert.equal(events[0].action, 'append');
  assert.equal(events[0].changed, true);
  assert.equal(events[0].changedLines, 1);
  assert.equal(store.read('default', { scope: 'persona' }), '不要用「好的呢」');

  /** 回调抛错：返回与写入都不变 */
  nowMs += 60_000;
  const teach2 = createPersonaTeach({
    store,
    now: () => nowMs,
    getLlm: () => makeLlm({ action: 'append', scope: 'persona', evidence: source, content: '第二条规则' }),
    getModelSel: () => ({ provider: 'p', model: 'm' }),
    getConfig: () => ({ persona: { teach: { enabled: true, confirmDestructive: true } } }),
    audit: () => {},
    contextOf: () => ({ ...state, messages: state.messages.map((m) => ({ ...m })) }),
    onEvent: () => { throw new Error('boom'); },
  });
  const r2 = await teach2.execute({ action: 'teach' }, { turnRef: {} });
  assert.equal(r2.ok, true);
  assert.equal(r2.changed, true);
  assert.match(store.read('default', { scope: 'persona' }), /第二条规则/);

  /** skip 不回调 */
  nowMs += 60_000;
  const skippedEvents = [];
  const teach3 = createPersonaTeach({
    store,
    now: () => nowMs,
    getLlm: () => makeLlm({ action: 'skip', scope: 'persona', evidence: source }),
    getModelSel: () => ({ provider: 'p', model: 'm' }),
    getConfig: () => ({ persona: { teach: { enabled: true, confirmDestructive: true } } }),
    audit: () => {},
    contextOf: () => ({ ...state, messages: state.messages.map((m) => ({ ...m })) }),
    onEvent: (info) => skippedEvents.push(info),
  });
  const r3 = await teach3.execute({ action: 'teach' }, { turnRef: {} });
  assert.equal(r3.ok, true);
  assert.equal(r3.changed, false);
  assert.equal(skippedEvents.length, 0, 'skip/未写入不回调');
});

/* ---------------- 163 · G1-06 锚点补口（address / 群印象 / 补全 remove+undo） ---------------- */

const seedProfile163 = (dir) => writeFileSync(join(dir, 'profiles.json'), JSON.stringify([
  { key: 'u1', name: '小明', impression: '旧印象', tips: '', dislikes: '', style: '', persona: '', at: 1, hits: 1 },
]), 'utf8');
const seedSupplement163 = (dir) => {
  const store = createPersonaSupplementStore({ dataDir: dir });
  store.apply({ personaId: 'default', action: 'append', content: '规则一' });
  store.apply({ personaId: 'default', action: 'append', content: '规则二' });
};
const chatHash163 = (chatId) => createHash('sha256').update(String(chatId), 'utf8').digest('hex');

test('163-1a /quick persona.address 成功后刷新档案锚点并记 manual/address 事件；失败不刷', async () => {
  const h = await bootHost({ seedFn: seedProfile163 });
  try {
    const q = await h.call('/quick', {
      method: 'POST',
      body: { viaExt: '@panel', op: 'persona.address', arg: { key: 'u1', scope: '*', value: '小A' } },
    });
    assert.equal(q.status, 200);
    assert.equal(q.json.ok, true);
    const st = readState(h.dir);
    assert.equal(st.anchors.profiles.u1.source, 'manual');
    assert.ok(st.events.some((e) => e.layer === 'profiles' && e.target === 'u1' && e.actor === 'manual' && e.kind === 'write' && e.detail === 'address'),
      'address 成功要刷新 L3 锚点并记 address 事件');
    const before = st.events.length;
    const miss = await h.call('/quick', {
      method: 'POST',
      body: { viaExt: '@panel', op: 'persona.address', arg: { key: 'nobody', scope: '*', value: 'x' } },
    });
    assert.equal(miss.json.ok, false);
    assert.equal(readState(h.dir).events.length, before, '失败不刷新/不记事件');
  } finally { h.close(); }
});

test('163-1b /quick chatprofile.save 成功后记群印象稳定度事件（无正文）；失败/关闭不写', async () => {
  const h = await bootHost();
  try {
    const r = await h.call('/quick', {
      method: 'POST',
      body: { viaExt: '@panel', op: 'chatprofile.save', arg: { chatId: 'g1', vibe: '热闹', topics: '聊球', impression: '友善' } },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    const raw = readFileSync(stateFile(h.dir), 'utf8');
    const st = JSON.parse(raw);
    const ev = st.events.find((e) => e.layer === 'impression' && e.detail === 'chatprofile-save');
    assert.ok(ev, '必须记群印象写入事件');
    assert.equal(ev.actor, 'panel');
    assert.equal(ev.kind, 'write');
    assert.equal(ev.target, chatHash163('g1'), 'target 用群 hash，不落原始 chatId');
    assert.equal(ev.delta.fields, 3);
    assert.ok(!raw.includes('热闹') && !raw.includes('聊球') && !raw.includes('友善'), '事件不得带正文');
    const before = st.events.length;
    const bad = await h.call('/quick', {
      method: 'POST',
      body: { viaExt: '@panel', op: 'chatprofile.save', arg: { vibe: '热闹' } },
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.ok, false);
    assert.equal(readState(h.dir).events.length, before, '保存失败不记事件');
  } finally { h.close(); }

  const off = await bootHost({ cfgPatch: { stability: { enabled: false } } });
  try {
    const r = await off.call('/quick', {
      method: 'POST',
      body: { viaExt: '@panel', op: 'chatprofile.save', arg: { chatId: 'g1', vibe: '热闹' } },
    });
    assert.equal(r.json.ok, true);
    assert.equal(existsSync(stateFile(off.dir)), false, '关闭态不写盘');
  } finally { off.close(); }
});

test('163-1c 补全面板 remove/undo 成功后刷新补全锚点并记 remove/undo 事件；失败不刷', async () => {
  const h = await bootHost({
    seedFn: (dir) => {
      seedSupplement163(dir);
      writeFileSync(join(dir, 'personas', 'other.md'), PERSONA_MD, 'utf8');
    },
  });
  try {
    const rm = await h.call('/personas/supplement/remove', {
      method: 'POST', body: { id: 'default', scope: 'persona', line: '规则一' },
    });
    assert.equal(rm.status, 200);
    assert.equal(rm.json.ok, true);
    let st = readState(h.dir);
    assert.deepEqual(st.anchors.personas.default.supplement.lines, ['规则二'], '删后锚点同步为剩余补全');
    assert.equal(st.anchors.personas.default.supplement.source, 'manual');
    assert.ok(st.events.some((e) => e.layer === 'supplement' && e.target === 'default' && e.actor === 'panel' && e.kind === 'write' && e.detail === 'remove'));
    const evAfterRm = st.events.length;
    const miss = await h.call('/personas/supplement/remove', {
      method: 'POST', body: { id: 'default', scope: 'persona', line: '不存在的行' },
    });
    assert.equal(miss.status, 404);
    st = readState(h.dir);
    assert.equal(st.events.length, evAfterRm, '失败不刷新/不记事件');
    assert.deepEqual(st.anchors.personas.default.supplement.lines, ['规则二']);

    const un = await h.call('/personas/supplement/undo', {
      method: 'POST', body: { id: 'default', scope: 'persona' },
    });
    assert.equal(un.status, 200);
    assert.equal(un.json.ok, true);
    st = readState(h.dir);
    assert.deepEqual([...st.anchors.personas.default.supplement.lines].sort(), ['规则一', '规则二'], '撤销后锚点同步为恢复后的补全');
    assert.ok(st.events.some((e) => e.layer === 'supplement' && e.target === 'default' && e.actor === 'panel' && e.kind === 'write' && e.detail === 'undo'));
    const evAfterUn = st.events.length;
    const again = await h.call('/personas/supplement/undo', {
      method: 'POST', body: { id: 'other', scope: 'persona' },
    });
    assert.equal(again.status, 404);
    st = readState(h.dir);
    assert.equal(st.events.length, evAfterUn, '无记录可撤不刷新/不记事件');
    assert.equal(st.anchors.personas.other, undefined, '失败不得建锚点');
  } finally { h.close(); }
});

test('163-1d 关闭态不写盘/不记事件，旁路写失败不影响主操作', async () => {
  const off = await bootHost({
    cfgPatch: { stability: { enabled: false } },
    seedFn: (d) => { seedProfile163(d); seedSupplement163(d); },
  });
  try {
    const a = await off.call('/quick', {
      method: 'POST', body: { viaExt: '@panel', op: 'persona.address', arg: { key: 'u1', scope: '*', value: '小A' } },
    });
    assert.equal(a.status, 200);
    assert.equal(a.json.ok, true);
    const c = await off.call('/quick', {
      method: 'POST', body: { viaExt: '@panel', op: 'chatprofile.save', arg: { chatId: 'g1', vibe: '热闹' } },
    });
    assert.equal(c.json.ok, true);
    const r = await off.call('/personas/supplement/remove', {
      method: 'POST', body: { id: 'default', scope: 'persona', line: '规则一' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(existsSync(stateFile(off.dir)), false, 'enabled:false 不得创建 sidecar');
  } finally { off.close(); }

  const goff = await bootHost({
    cfgPatch: { stability: { guard: { mode: 'off' } } },
    seedFn: (d) => { seedProfile163(d); seedSupplement163(d); },
  });
  try {
    const a = await goff.call('/quick', {
      method: 'POST', body: { viaExt: '@panel', op: 'persona.address', arg: { key: 'u1', scope: '*', value: '小A' } },
    });
    assert.equal(a.status, 200);
    const r = await goff.call('/personas/supplement/remove', {
      method: 'POST', body: { id: 'default', scope: 'persona', line: '规则一' },
    });
    assert.equal(r.status, 200);
    const c = await goff.call('/quick', {
      method: 'POST', body: { viaExt: '@panel', op: 'chatprofile.save', arg: { chatId: 'g1', vibe: '热闹' } },
    });
    assert.equal(c.json.ok, true);
    const st = readState(goff.dir);
    assert.equal(st.events.length, 0, 'guard.mode=off 不得记事件');
    assert.deepEqual(st.anchors.personas.default.supplement.lines, ['规则二'], 'off 下手动 remove 仍刷新锚点');
    assert.ok(st.anchors.profiles.u1, 'off 下 address 仍刷新档案锚点');
  } finally { goff.close(); }

  const broken = await bootHost({
    seedFn: (d) => { mkdirSync(stateFile(d), { recursive: true }); seedProfile163(d); seedSupplement163(d); },
  });
  try {
    const a = await broken.call('/quick', {
      method: 'POST', body: { viaExt: '@panel', op: 'persona.address', arg: { key: 'u1', scope: '*', value: '小A' } },
    });
    assert.equal(a.status, 200);
    assert.equal(a.json.ok, true);
    const c = await broken.call('/quick', {
      method: 'POST', body: { viaExt: '@panel', op: 'chatprofile.save', arg: { chatId: 'g1', vibe: '热闹' } },
    });
    assert.equal(c.json.ok, true);
    const r = await broken.call('/personas/supplement/remove', {
      method: 'POST', body: { id: 'default', scope: 'persona', line: '规则一' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
  } finally { broken.close(); }
});
