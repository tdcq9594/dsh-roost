/**
 * 批25 · 248-B（拍板 5B）：面板单件安装前置闸只拦扩展 id。
 *
 * 基线缺陷（97eb0a4）：`extensions.market.install` 路由对所有 id 先调
 * `extPanel.enableGate(arg?.id)`；`enableGate` 第一步 `EXT_ID_RE`
 * （`/^[a-z][a-z0-9-]{1,31}$/`）不匹配即 `{ok:false, reason:'bad_id'}` → 400。
 * 但 `extMarket.install` 还支持脚本路径（`SCRIPT_ID_RE`：允许数字开头、最长 64 位），
 * 脚本不消费 enableGate（225 报告 §5）。于是面板装 `9cron` / 超 32 位脚本 id 被前置
 * `bad_id` 误拦，根本到不了市场。
 *
 * 加固后（5B）：仅当 `EXT_ID_RE.test(installId)` 才调 `extPanel.enableGate(installId)`
 * 并按原样返回拒绝（400）；非扩展 id（脚本 id、超 32 位、非法 id）跳过前置闸原样交
 * `extMarket.install(...)`（透传参数一字不动），由市场做 SCRIPT_ID_RE / 存在性 /
 * bad_id 校验与严格模式纵深闸；其它两处 enableGate 注入（updateAll / 源码直装）不动。
 *
 * 跑法：node --test test/b25-script-install-pregate.test.js（需先 npm run build:ts）
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { EXT_ID_RE, MANIFEST_FILE } from '../src/ext-registry.js';
import { SCRIPT_ID_RE } from '../src/ext-script-perms.js';

const TS_HOST_URL = new URL('../ts-src/host.ts', import.meta.url);
const JS_HOST_URL = new URL('../src/host.js', import.meta.url);

/* ------------------------------------------------------------------ *
 * 1. 源码契约
 * ------------------------------------------------------------------ */

test('1 源码契约：install 路由先 EXT_ID_RE.test 再 enableGate；非扩展 id 不触发前置闸；透传参数一字不动', () => {
  for (const [name, url] of [['ts-src/host.ts', TS_HOST_URL], ['src/host.js', JS_HOST_URL]]) {
    const src = fs.readFileSync(url, 'utf8');
    const at = src.indexOf("case 'extensions.market.install'");
    const end = src.indexOf("case 'extensions.market.remove'", at);
    assert.ok(at > 0 && end > at, `${name} 找不到 install 路由片段`);
    const block = src.slice(at, end);

    assert.match(block, /const installId = String\(arg\?\.id \?\? ''\)\.trim\(\);/, `${name} 须先取 trim 后的 installId`);
    assert.match(
      block,
      /if \(EXT_ID_RE\.test\(installId\)\) \{\s*const gate = extPanel\.enableGate\(installId\);\s*if \(gate\.ok === false\)\s*return send\(res, 400, gate\);\s*\}/,
      `${name} 前置闸必须整体包在 EXT_ID_RE.test(installId) 里`,
    );
    const reAt = block.indexOf('EXT_ID_RE.test(installId)');
    const gateAt = block.indexOf('extPanel.enableGate(installId)');
    assert.ok(reAt > 0 && gateAt > reAt, `${name} 必须先判 EXT_ID_RE 再调 enableGate`);
    assert.doesNotMatch(block, /const gate = extPanel\.enableGate\(arg\?\.id\)/, `${name} 不得再对所有 id 前置过闸`);
    assert.equal((block.match(/extPanel\.enableGate\(/g) || []).length, 1, `${name} install 路由只有一处 enableGate 调用`);

    /** 参数透传列表一字不动 */
    assert.match(block, /await extMarket\.install\(arg\?\.id, \{/, `${name} 原样把 arg.id 交给市场`);
    assert.match(block, /confirmScopes: arg\?\.confirmScopes === true/);
    assert.match(block, /\.\.\.\(arg\?\.force === true \? \{ force: true \} : \{\}\)/);
    assert.match(block, /\.\.\.\(arg\?\.takeOver === true \? \{ takeOver: true \} : \{\}\)/);
    assert.match(block, /\.\.\.\(arg\?\.confirmTier !== undefined \? \{ confirmTier: arg\.confirmTier \} : \{\}\)/);
    assert.match(block, /\.\.\.\(typeof arg\?\.version === 'string' && arg\.version !== '' \? \{ version: arg\.version \} : \{\}\)/);
    assert.match(block, /\.\.\.\(arg\?\.pin === true \? \{ pin: true \} : \{\}\)/);
  }
});

test('2 源码契约：其它两处 enableGate 注入（updateAll / 源码直装）保持原样', () => {
  for (const [name, url] of [['ts-src/host.ts', TS_HOST_URL], ['src/host.js', JS_HOST_URL]]) {
    const src = fs.readFileSync(url, 'utf8');
    const hits = src.match(/enableGate:\s*\(id\)\s*=>\s*extPanel\.enableGate\(id\)/g) || [];
    assert.equal(hits.length, 2, `${name} 应仍有且仅有两处 enableGate: (id) => extPanel.enableGate(id)（updateAll / installSource）`);
    const updAt = src.indexOf("case 'extensions.market.updateAll'");
    assert.ok(updAt > 0);
    const updBlock = src.slice(updAt, updAt + 1200);
    assert.match(updBlock, /enableGate:\s*\(id\)\s*=>\s*extPanel\.enableGate\(id\)/, `${name} updateAll 注入不得被改`);
  }
});

test('3 id 口径：EXT_ID_RE 不认脚本 id（数字开头 / 超 32 位），SCRIPT_ID_RE 认', () => {
  for (const id of ['9cron', 's'.repeat(40)]) {
    assert.equal(EXT_ID_RE.test(id), false, `${id} 不该命中扩展 id 规则`);
    assert.equal(SCRIPT_ID_RE.test(id), true, `${id} 是合法脚本 id`);
  }
  assert.equal(EXT_ID_RE.test('looseext'), true);
  assert.equal(EXT_ID_RE.test('daily'), true);
  for (const bad of ['Bad_ID!', '', '-lead', '../evil']) {
    assert.equal(EXT_ID_RE.test(bad), false, `${JSON.stringify(bad)} 不是扩展 id`);
    assert.equal(SCRIPT_ID_RE.test(bad), false, `${JSON.stringify(bad)} 也不是脚本 id`);
  }
});

/* ------------------------------------------------------------------ *
 * 2. 行为：真宿主路由 + 假市场索引（不联网）
 * ------------------------------------------------------------------ */

process.env.ROOST_NO_OPEN = '1';
const noop = () => {};

const SCRIPT_SRC = `export function createActions({ api }) {
  return { async ping() { return { ok: true, message: 'pong' }; } };
}
`;
const SCRIPT_BUF = Buffer.from(SCRIPT_SRC, 'utf8');
const SCRIPT_SHA = crypto.createHash('sha256').update(SCRIPT_BUF).digest('hex');
/** 数字开头的脚本 id（EXT_ID_RE 不认）与 40 位超长脚本 id（EXT_ID_RE 上限 32） */
const SCRIPT_9CRON = '9cron';
const SCRIPT_LONG = 's'.repeat(40);
const scriptEntry = (id) => ({
  id, name: `脚本${id}`, version: '1.0.0',
  url: `https://raw.githubusercontent.com/o/r/main/scripts/${id}/index.mjs`,
  sha256: SCRIPT_SHA, size: SCRIPT_BUF.length, permissions: [],
});
const INDEX_TEXT = JSON.stringify({
  repo: 'o/r', branch: 'main', plugins: [],
  scripts: [scriptEntry(SCRIPT_9CRON), scriptEntry(SCRIPT_LONG)],
});

/** 假网络：索引 + `.sig`（404 降级）+ 脚本正文；其余一律抛错（测试禁止真网） */
const realFetch = globalThis.fetch;
const FETCHED = [];
globalThis.fetch = async (url) => {
  const u = String(url);
  FETCHED.push(u);
  if (u.endsWith('.sig')) return { ok: false, status: 404, text: async () => '' };
  if (u.endsWith('/index.json')) return { ok: true, status: 200, url: u, text: async () => INDEX_TEXT };
  if (u.includes('/scripts/')) {
    return {
      ok: true, status: 200, url: u, headers: { get: () => null },
      arrayBuffer: async () => SCRIPT_BUF.buffer.slice(SCRIPT_BUF.byteOffset, SCRIPT_BUF.byteOffset + SCRIPT_BUF.byteLength),
    };
  }
  throw new Error(`测试禁止真网：${u}`);
};

const HOMES = [];
after(() => {
  try { shared?.off?.(); } catch { /* 忽略 */ }
  globalThis.fetch = realFetch;
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

async function bootHost(cfgPatch = {}) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'roost-b25-pregate-'));
  HOMES.push(dir);
  fs.writeFileSync(join(dir, 'config.json'), JSON.stringify(cfgPatch), 'utf8');
  process.env.DSH_ROOST_DATA = dir;

  const routes = new Map();
  const fakeCtx = {
    agents: {
      get: () => null,
      create: async () => ({ id: 'a1', ctx: { systemPrompt: { context: noop }, tools: {} } }),
      list: () => [],
    },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's1' }) },
    systemPrompt: { context: () => noop },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
    config: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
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
    const headers = {};
    const res = {
      statusCode: 0,
      setHeader: (k, v) => { headers[String(k).toLowerCase()] = v; },
      writeHead: (code, h) => {
        res.statusCode = Number(code) || res.statusCode;
        for (const [k, v] of Object.entries(h || {})) headers[String(k).toLowerCase()] = v;
        return res;
      },
      end: (s) => { if (s !== undefined && s !== null) chunks.push(Buffer.from(String(s), 'utf8')); },
    };
    const req = {
      url: path, method,
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin' },
      [Symbol.asyncIterator]: async function* () { if (body) yield Buffer.from(JSON.stringify(body)); },
    };
    await handler(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    const raw = Buffer.concat(chunks);
    const isJson = String(headers['content-type'] || '').includes('json');
    const text = raw.toString('utf8');
    return { status: res.statusCode, headers, text, json: isJson && raw.length ? JSON.parse(text) : null };
  };
  const extOp = (op, arg = {}) => call('/quick', {
    method: 'POST', body: { viaExt: '@panel', op, arg, chatId: '' },
  });
  return { dir, call, extOp, off };
}

let shared = null;
async function sharedHost() {
  if (!shared) shared = await bootHost({ extensions: { strictRequired: true } });
  return shared;
}

/** 铺一个「缺 1 项必填」的扩展目录（严格模式下 enableGate 会拒）。 */
function seedLooseExt(dir, id = 'looseext') {
  const d = join(dir, 'extensions', id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(join(d, MANIFEST_FILE), `${JSON.stringify({
    id, serverName: id, name: `扩展${id}`, description: '说明',
    transport: 'stdio', command: 'node', args: ['server.mjs'],
    config: { token: { type: 'string', label: '访问令牌', required: true } },
  }, null, 2)}\n`, 'utf8');
}

test('4 行为（真路由）：面板装脚本 id 9cron 不再被前置闸拒成 bad_id，到市场脚本路径并装成', async () => {
  const h = await sharedHost();
  const first = await h.extOp('extensions.market.install', { id: SCRIPT_9CRON });
  assert.equal(first.status, 400, first.text);
  assert.equal(first.json.ok, false);
  assert.notEqual(first.json.reason, 'bad_id', '不得再被前置闸当成非法扩展 id');
  assert.equal(first.json.reason, 'needs_scope_confirm', '应到市场脚本路径的权限确认');
  assert.equal(first.json.kind, 'script', '市场把它当脚本处理');

  const second = await h.extOp('extensions.market.install', { id: SCRIPT_9CRON, confirmScopes: true });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.ok, true, second.text);
  assert.equal(second.json.kind, 'script');
  assert.equal(second.json.id, SCRIPT_9CRON);
  assert.equal(fs.readFileSync(join(h.dir, 'scripts', SCRIPT_9CRON, 'index.mjs'), 'utf8'), SCRIPT_SRC, '脚本已落位');
});

test('5 行为（真路由）：40 位超长脚本 id（超 EXT_ID_RE 上限 32）同样跳过前置闸并装成', async () => {
  const h = await sharedHost();
  assert.equal(SCRIPT_LONG.length, 40);
  const first = await h.extOp('extensions.market.install', { id: SCRIPT_LONG });
  assert.equal(first.status, 400, first.text);
  assert.notEqual(first.json.reason, 'bad_id');
  assert.equal(first.json.reason, 'needs_scope_confirm');
  assert.equal(first.json.kind, 'script');

  const second = await h.extOp('extensions.market.install', { id: SCRIPT_LONG, confirmScopes: true });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.ok, true, second.text);
  assert.equal(second.json.kind, 'script');
  assert.equal(second.json.id, SCRIPT_LONG);
  assert.equal(fs.readFileSync(join(h.dir, 'scripts', SCRIPT_LONG, 'index.mjs'), 'utf8'), SCRIPT_SRC);
});

test('6 行为（真路由）：合法扩展 id 严格模式缺必填仍 400 strict_required（前置闸没被跳过）', async () => {
  const h = await sharedHost();
  seedLooseExt(h.dir, 'looseext');
  const out = await h.extOp('extensions.market.install', { id: 'looseext' });
  assert.equal(out.status, 400, out.text);
  assert.equal(out.json.ok, false);
  assert.equal(out.json.reason, 'strict_required');
  assert.deepEqual(out.json.missing, ['访问令牌']);
  assert.match(out.json.message, /严格模式下不能启用/);
  assert.equal(fs.existsSync(join(h.dir, 'extensions', 'looseext', '.source.json')), false, '被拒时市场没有落位');
});

test('7 行为（真路由）：合法扩展 id 经前置闸放行后交市场判定（未知扩展 → not_found，不是 bad_id）', async () => {
  const h = await sharedHost();
  const out = await h.extOp('extensions.market.install', { id: 'unknown-ext' });
  assert.equal(out.status, 400, out.text);
  assert.equal(out.json.ok, false);
  assert.equal(out.json.reason, 'not_found', '应到市场 installInner 的 not_found');
  assert.match(out.json.message, /索引里没有扩展 unknown-ext/);
  assert.equal(fs.existsSync(join(h.dir, 'extensions', 'unknown-ext')), false, '没装出任何目录');
});

test('8 行为（真路由）：非法 id 仍被市场拒为 bad_id（既非扩展 id 也非脚本 id），绝不放行成功', async () => {
  const h = await sharedHost();
  for (const id of ['Bad_ID!', '', '../evil', '-lead']) {
    const out = await h.extOp('extensions.market.install', { id });
    assert.equal(out.status, 400, `${JSON.stringify(id)} 应 400：${out.text}`);
    assert.equal(out.json.ok, false, `${JSON.stringify(id)} 不得安装成功`);
    assert.equal(out.json.reason, 'bad_id', `${JSON.stringify(id)} 应由市场拒为 bad_id，实际 ${out.json.reason}`);
  }
  /** 落位的脚本只有前两条合法脚本 id */
  assert.deepEqual(fs.readdirSync(join(h.dir, 'scripts')).sort(), [SCRIPT_9CRON, SCRIPT_LONG].sort());
  const extDirs = fs.existsSync(join(h.dir, 'extensions')) ? fs.readdirSync(join(h.dir, 'extensions')) : [];
  assert.deepEqual(extDirs, ['looseext'], 'extensions 下只有为 strict_required 用例手工铺的 looseext，没有任何非法 id 生成的目录');
});
