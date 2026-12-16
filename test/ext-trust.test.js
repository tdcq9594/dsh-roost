/**
 * 077 · U57 市场信任链：索引验签默认开（降级 + 拒绝）+ 安装状态机 + 卸载 .trash 归档。
 *
 * 覆盖：
 *   T1  canonicalizeJson 与框架 trust.js 同规则
 *   T2  Ed25519 验签（正 / 篡改正文 / 篡改签名 / 未知 alg / 畸形 / 内置公钥空值不崩）
 *   T3  verifyIndexWithSig：disabled / 404 与取不到 → 降级 / 合法 → verified / 非法 → VERIFY_FAILED
 *   T4  createExtMarket 默认开启验签（无签名降级、坏签名拒且不换源、好签名通过）
 *   T5  注入 verifyIndex 的旧契约不破坏
 *   T6  signatureState() 的 unknown / missing / verified / 失败
 *   T7  settleInstallClient 纯判定
 *   T8  安装状态机集成（装完启用；篡改后重装 → 保持禁用；校验异常 → 恢复原启用）
 *   T9  .trash 归档：原目录不在、归档在、list/problems 不认它
 *   T10 源码切片：验签默认接线 + 状态机顺序 + 归档（含反向对照）
 *   T11 host 接线切片（trustCfg 读 marketVerify、clientStore: extClientStore）
 *   T12 回归边界：降级放行不掩盖「坏 JSON」；.trash 保留上限 pruneTrash
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';

import {
  EMBEDDED_PUBKEY, canonicalizeJson, verifyIndexText, verifyIndexWithSig,
  settleInstallClient, pruneTrash,
} from '../src/ext-trust.js';
import {
  createExtMarket, DEFAULT_EXT_INDEX_URL, DEFAULT_EXT_REPO,
} from '../src/ext-market.js';
import {
  createExtRegistry, createClientStore, createExtSecrets, SOURCE_FILE, MANIFEST_FILE, EXT_KIND,
} from '../src/ext-registry.js';
import { hashDir } from '../src/ext-bundle.js';

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});
function tmpHome() {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-ext-trust-'));
  HOMES.push(d);
  return d;
}

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  const rawB64 = Buffer.from(String(jwk.x), 'base64url').toString('base64');
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  return { publicKey, privateKey, rawB64, pem };
}

function signObj(k, obj, keyId = 'test-key') {
  const payload = canonicalizeJson(obj);
  const sig = edSign(null, Buffer.from(payload, 'utf8'), k.privateKey).toString('base64');
  return { alg: 'ed25519', keyId, sig };
}
function sigText(k, obj, keyId = 'test-key') {
  return `${JSON.stringify(signObj(k, obj, keyId))}\n`;
}

function manifest(id, extra = {}) {
  return {
    api: 1, kind: EXT_KIND, id, serverName: id,
    name: `扩展${id}`, description: '说明', version: '1.0.0',
    transport: 'stdio', command: 'node', args: ['server.mjs'], ...extra,
  };
}
function filesFor(id) {
  return {
    'plugin.json': `${JSON.stringify(manifest(id), null, 2)}\n`,
    'server.mjs': '// server\n',
  };
}
function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, rel);
    fs.mkdirSync(join(p, '..'), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
}
async function shaFor(id) {
  const d = tmpHome();
  writeTree(d, filesFor(id));
  return hashDir(d);
}

function indexBody(id, sha, extra = {}) {
  return JSON.stringify({
    schema: 1, repo: DEFAULT_EXT_REPO, branch: 'main',
    plugins: [{ id, kind: EXT_KIND, name: `扩展${id}`, path: `plugins/${id}`, sha256: sha }],
    ...extra,
  });
}

// ------------------------------------------------------------------ T1

test('T1 canonicalizeJson：键排序、嵌套、数组保序、标量', () => {
  assert.equal(canonicalizeJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(
    canonicalizeJson({ z: [3, { b: true, a: null }], a: 'x' }),
    '{"a":"x","z":[3,{"a":null,"b":true}]}',
  );
  assert.equal(canonicalizeJson([null, true, false, 0, -1, 1.5]), '[null,true,false,0,-1,1.5]');
  assert.equal(canonicalizeJson({ k: 'a"b\n' }), '{"k":"a\\"b\\n"}');
  assert.equal(canonicalizeJson('str'), '"str"');
  assert.throws(() => canonicalizeJson(undefined), /undefined/, 'undefined 不接受');
});

// ------------------------------------------------------------------ T2

test('T2 verifyIndexText：Ed25519 正例 / 改正文 / 改签名 / 未知 alg / 畸形 / 空公钥不崩', () => {
  const k = keypair();
  const obj = { schema: 1, plugins: [{ id: 'bili', sha256: 'a'.repeat(64) }] };
  const text = JSON.stringify(obj);
  const good = sigText(k, obj);

  const okRaw = verifyIndexText({ text, sig: good, pubkey: k.rawB64 });
  assert.equal(okRaw.ok, true, JSON.stringify(okRaw));
  assert.equal(okRaw.keyId, 'test-key');
  assert.equal(verifyIndexText({ text, sig: JSON.parse(good), pubkey: k.pem }).ok, true, 'PEM 公钥也要认');

  const tampered = JSON.stringify({ ...obj, schema: 2 });
  assert.equal(verifyIndexText({ text: tampered, sig: good, pubkey: k.rawB64 }).ok, false, '改正文必须失败');

  const badSig = { ...JSON.parse(good), sig: Buffer.alloc(64, 9).toString('base64') };
  assert.equal(verifyIndexText({ text, sig: badSig, pubkey: k.rawB64 }).ok, false, '改签名必须失败');

  const unknownAlg = { ...JSON.parse(good), alg: 'rsa' };
  assert.equal(verifyIndexText({ text, sig: unknownAlg, pubkey: k.rawB64 }).reason, 'bad_signature');
  assert.equal(verifyIndexText({ text, sig: '!!!not-base64!!!', pubkey: k.rawB64 }).reason, 'bad_signature');
  assert.equal(verifyIndexText({ text, sig: '{"alg":"ed25519"', pubkey: k.rawB64 }).reason, 'bad_signature');

  /** 空公钥走内置常量：必然验不过（测试签名不是内置私钥签的），但不能抛 */
  const emb = verifyIndexText({ text, sig: good, pubkey: '' });
  assert.equal(emb.ok, false);
  assert.equal(typeof emb.reason, 'string');
  assert.equal(EMBEDDED_PUBKEY.length > 0, true);

  /** 公钥格式对不上 → 失败不抛 */
  const junkKey = verifyIndexText({ text, sig: good, pubkey: 'not-a-key' });
  assert.equal(junkKey.ok, false);
});

// ------------------------------------------------------------------ T3

test('T3 verifyIndexWithSig：disabled / 取不到降级 / 合法通过 / 签名非法硬拒绝', async () => {
  const k = keypair();
  const obj = { schema: 1, plugins: [] };
  const text = JSON.stringify(obj);
  const url = 'https://mirror.example/index.json';
  let fetched = 0;
  const counting = async () => { fetched += 1; return sigText(k, obj); };

  const off = await verifyIndexWithSig({ url, text, fetchText: counting, verify: false });
  assert.deepEqual(off, { ok: true, verified: false, reason: 'disabled' });
  assert.equal(fetched, 0, '关了验签不该去拉 .sig');

  const notFound = await verifyIndexWithSig({
    url, text, pubkey: k.rawB64,
    fetchText: async () => { throw new Error('拉索引失败：HTTP 404'); },
  });
  assert.equal(notFound.ok, true, '404 必须降级放行');
  assert.equal(notFound.verified, false);
  assert.equal(notFound.reason, 'missing');

  const empty = await verifyIndexWithSig({ url, text, fetchText: async () => '  \n' });
  assert.equal(empty.ok, true);
  assert.equal(empty.reason, 'missing');

  const netErr = await verifyIndexWithSig({ url, text, fetchText: async () => { throw new Error('ECONNRESET'); } });
  assert.equal(netErr.ok, true);
  assert.equal(netErr.reason, 'missing');

  const goodSig = sigText(k, obj);
  const good = await verifyIndexWithSig({ url, text, fetchText: async () => goodSig, pubkey: k.rawB64 });
  assert.equal(good.ok, true);
  assert.equal(good.verified, true);

  /** 签名拿到了但不匹配：必须拒绝，不能被降级吞掉 */
  const tamperedSig = JSON.stringify({ alg: 'ed25519', keyId: 'k', sig: Buffer.alloc(64, 3).toString('base64') });
  const bad = await verifyIndexWithSig({ url, text, fetchText: async () => tamperedSig, pubkey: k.rawB64 });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'VERIFY_FAILED');
  assert.equal(bad.verified, false);

  const malformed = await verifyIndexWithSig({ url, text, fetchText: async () => 'garbage!!!' });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.code, 'VERIFY_FAILED');

  /** 静态服务器把任意路径都回落成索引正文（拿到的就是索引本身）→ 视为没有签名，降级 */
  const fallback = await verifyIndexWithSig({ url, text, fetchText: async () => text });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.verified, false);
  assert.equal(fallback.reason, 'missing');
});

// ------------------------------------------------------------------ T4 / T6 helpers

function fetchRig(handlers) {
  const calls = [];
  const fetchText = async (url) => {
    calls.push(url);
    const h = handlers[url];
    if (typeof h === 'function') return h(url);
    if (typeof h === 'string') return h;
    throw new Error(`拉索引失败：HTTP 404（${url}）`);
  };
  return { calls, fetchText };
}

// ------------------------------------------------------------------ T4

test('T4 createExtMarket 默认开启验签：无签名降级、坏签名拒且不换源、合法签名通过', async () => {
  const sha = await shaFor('bili');
  const body = indexBody('bili', sha);
  const sigUrl = `${DEFAULT_EXT_INDEX_URL}.sig`;

  /** 1) 无 .sig（404）→ 降级放行，list 正常 */
  {
    const home = tmpHome();
    const registry = createExtRegistry({ dir: home });
    const { calls, fetchText } = fetchRig({ [DEFAULT_EXT_INDEX_URL]: body });
    const market = createExtMarket({
      dir: home, registry, fetchText,
      trustCfg: () => ({ verify: true }),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    const out = await market.list();
    assert.deepEqual(out.rows.map((r) => r.id), ['bili']);
    assert.ok(calls.includes(sigUrl), '默认要尝试取 index.json.sig');
  }

  /** 2) 坏签名 → VERIFY_FAILED，且镜像一次都不请求 */
  {
    const home = tmpHome();
    const registry = createExtRegistry({ dir: home });
    const badSig = JSON.stringify({ alg: 'ed25519', keyId: 'x', sig: Buffer.alloc(64, 5).toString('base64') });
    const { calls, fetchText } = fetchRig({ [DEFAULT_EXT_INDEX_URL]: body, [sigUrl]: badSig });
    const market = createExtMarket({
      dir: home, registry, fetchText,
      trustCfg: () => ({ verify: true }),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    await assert.rejects(market.list(), (e) => {
      assert.equal(e.code, 'VERIFY_FAILED');
      assert.match(e.message, /索引验签未通过/);
      return true;
    });
    assert.deepEqual(calls, [DEFAULT_EXT_INDEX_URL, sigUrl], '坏签名不换源，镜像一次都不该请求');
  }

  /** 3) 合法签名（显式公钥）→ verified 通过 */
  {
    const k = keypair();
    const home = tmpHome();
    const registry = createExtRegistry({ dir: home });
    const sig = sigText(k, JSON.parse(body), 'k1');
    const { fetchText } = fetchRig({ [DEFAULT_EXT_INDEX_URL]: body, [sigUrl]: sig });
    const market = createExtMarket({
      dir: home, registry, fetchText,
      trustCfg: () => ({ verify: true, pubkey: k.rawB64 }),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    const out = await market.list();
    assert.deepEqual(out.rows.map((r) => r.id), ['bili']);
    assert.equal(market.signatureState().verified, true);
  }
});

// ------------------------------------------------------------------ T5

test('T5 注入 verifyIndex 的旧契约不破坏：ok:true 放行 / ok:false 拒且不换源、不拉 .sig', async () => {
  const sha = await shaFor('bili');
  const body = indexBody('bili', sha);
  {
    const home = tmpHome();
    const registry = createExtRegistry({ dir: home });
    const { calls, fetchText } = fetchRig({ [DEFAULT_EXT_INDEX_URL]: body });
    let seen = null;
    const market = createExtMarket({
      dir: home, registry, fetchText,
      verifyIndex: async ({ url, text }) => { seen = { url, text }; return { ok: true }; },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    const out = await market.list();
    assert.deepEqual(out.rows.map((r) => r.id), ['bili']);
    assert.equal(seen.url, DEFAULT_EXT_INDEX_URL);
    assert.equal(seen.text, body);
    assert.deepEqual(calls, [DEFAULT_EXT_INDEX_URL], '注入了 verifyIndex 就不该再去拉 .sig');
  }
  {
    const home = tmpHome();
    const registry = createExtRegistry({ dir: home });
    const { calls, fetchText } = fetchRig({ [DEFAULT_EXT_INDEX_URL]: body });
    const market = createExtMarket({
      dir: home, registry, fetchText,
      verifyIndex: async () => ({ ok: false, why: '签名与内容不匹配' }),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    await assert.rejects(market.list(), (e) => {
      assert.equal(e.code, 'VERIFY_FAILED');
      assert.match(e.message, /签名与内容不匹配/);
      return true;
    });
    assert.deepEqual(calls, [DEFAULT_EXT_INDEX_URL], '注入的验签失败同样不换源');
  }
});

// ------------------------------------------------------------------ T6

test('T6 signatureState：初始 unknown、缺失 missing、好签名 verified、坏签名反映失败', async () => {
  const sha = await shaFor('bili');
  const body = indexBody('bili', sha);
  const sigUrl = `${DEFAULT_EXT_INDEX_URL}.sig`;
  const k = keypair();
  const mk = (fetchText, pubkey = '') => {
    const home = tmpHome();
    const registry = createExtRegistry({ dir: home });
    return createExtMarket({
      dir: home, registry, fetchText,
      trustCfg: () => ({ pubkey }),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
  };

  const init = mk(fetchRig({}).fetchText);
  assert.deepEqual(init.signatureState(), { verified: false, reason: 'unknown', at: 0 });

  const missing = mk(fetchRig({ [DEFAULT_EXT_INDEX_URL]: body }).fetchText);
  await missing.list();
  const ms = missing.signatureState();
  assert.equal(ms.verified, false);
  assert.equal(ms.reason, 'missing');
  assert.equal(ms.at > 0, true);

  const good = mk(fetchRig({ [DEFAULT_EXT_INDEX_URL]: body, [sigUrl]: sigText(k, JSON.parse(body)) }).fetchText, k.rawB64);
  await good.list();
  assert.equal(good.signatureState().verified, true);

  const badSig = JSON.stringify({ alg: 'ed25519', keyId: 'x', sig: Buffer.alloc(64, 1).toString('base64') });
  const bad = mk(fetchRig({ [DEFAULT_EXT_INDEX_URL]: body, [sigUrl]: badSig }).fetchText, k.rawB64);
  await assert.rejects(bad.list(), (e) => e.code === 'VERIFY_FAILED');
  const bs = bad.signatureState();
  assert.equal(bs.verified, false);
  assert.match(bs.reason, /bad_signature|verify_failed/, `失败原因要如实记录：${bs.reason}`);
});

// ------------------------------------------------------------------ T7

test('T7 settleInstallClient：通过启用、明确失败禁用、更新异常恢复原状态', () => {
  assert.deepEqual(settleInstallClient({ verified: true }), { enabled: true, action: 'enable' });
  assert.deepEqual(
    settleInstallClient({ verified: true, existed: true, priorEnabled: false }),
    { enabled: true, action: 'enable' },
  );
  assert.deepEqual(
    settleInstallClient({ verified: false, existed: false }),
    { enabled: false, action: 'disable' },
  );
  assert.deepEqual(
    settleInstallClient({ verified: false, existed: true, priorEnabled: true }),
    { enabled: false, action: 'disable' },
    '更新校验明确失败要保持禁用，不能恢复',
  );
  assert.deepEqual(
    settleInstallClient({ verified: false, existed: true, errored: true, priorEnabled: true }),
    { enabled: true, action: 'restore' },
    '异常路径：原本启用的更新场景不能被误留禁用',
  );
  assert.deepEqual(
    settleInstallClient({ verified: false, existed: true, errored: true, priorEnabled: false }),
    { enabled: false, action: 'disable' },
  );
  assert.deepEqual(
    settleInstallClient({ verified: false, existed: false, errored: true }),
    { enabled: false, action: 'disable' },
    '新装异常保持禁用',
  );
});

// ------------------------------------------------------------------ T8

async function installRig() {
  const home = tmpHome();
  const sha = await shaFor('bili');
  const clientStore = createClientStore({ dir: home });
  const secrets = createExtSecrets({ dir: home });
  const reg = createExtRegistry({ dir: home, stateDir: home, secrets, clientStore });
  const control = { tamperAfterInstall: false, throwManifest: false };
  const wrapped = Object.create(reg);
  wrapped.install = (srcDir, opts) => {
    const r = reg.install(srcDir, opts);
    if (r.ok && control.tamperAfterInstall) {
      /** 模拟「落位后清单被外部改动」：实际内容与安装指纹不一致 */
      const mf = join(reg.pathOf('bili'), 'plugin.json');
      const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
      m.version = '9.9.9-evil';
      fs.writeFileSync(mf, JSON.stringify(m, null, 2), 'utf8');
    }
    return r;
  };
  wrapped.manifestStateOf = (id) => {
    if (control.throwManifest) throw new Error('读清单失败（模拟 IO 故障）');
    return reg.manifestStateOf(id);
  };
  const fetchText = async (url) => {
    if (url === DEFAULT_EXT_INDEX_URL) return indexBody('bili', sha);
    throw new Error(`拉索引失败：HTTP 404（${url}）`);
  };
  const market = createExtMarket({
    dir: home, registry: wrapped, clientStore, fetchText,
    /** 本用例只测状态机，关掉验签避免无关请求 */
    trustCfg: () => ({ verify: false }),
    download: async (entry, dest) => { writeTree(dest, filesFor('bili')); return Object.keys(filesFor('bili')).length; },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  return { home, reg, wrapped, clientStore, secrets, market, control };
}

test('T8 安装状态机：装完启用且令牌可验；校验失败保持禁用；更新异常恢复原启用', async () => {
  {
    const r = await installRig();
    const out = await r.market.install('bili');
    assert.equal(out.ok, true, out.message);
    const rec = r.clientStore.get('ext:bili');
    assert.ok(rec, '安装后应有 ext:bili 记录');
    assert.equal(rec.enabled, true, '校验通过后要恢复启用');
    const token = r.secrets.read('bili').token;
    assert.ok(r.clientStore.verify(token), '启用状态下的令牌必须能验过');

    /** 落位后清单被改 → 状态机校验失败，保持 disabled，返回 verify_failed */
    r.control.tamperAfterInstall = true;
    const bad = await r.market.install('bili', { force: true });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'verify_failed');
    assert.match(bad.message, /停用|重新安装/);
    const rec2 = r.clientStore.get('ext:bili');
    assert.equal(rec2.enabled, false, '校验明确失败必须保持禁用');
    assert.equal(r.clientStore.verify(token), null, '禁用后令牌不能再验过');
  }
  {
    /** 更新场景校验异常：finally 恢复安装前「启用」，不误留禁用 */
    const r = await installRig();
    const first = await r.market.install('bili');
    assert.equal(first.ok, true, first.message);
    const token = r.secrets.read('bili').token;
    assert.equal(r.clientStore.get('ext:bili').enabled, true);

    r.control.throwManifest = true;
    const out = await r.market.install('bili', { force: true });
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'verify_failed');
    assert.match(out.message, /恢复/);
    const rec = r.clientStore.get('ext:bili');
    assert.equal(rec.enabled, true, '异常路径不能把原本启用的旧扩展留在禁用');
    assert.ok(r.clientStore.verify(token), '恢复启用后令牌应可用');
  }
});

// ------------------------------------------------------------------ T9

test('T9 卸载 .trash 归档：原目录不在、归档内容还在、list/problems 不认它', async () => {
  const home = tmpHome();
  const src = join(home, 'src', 'bili');
  writeTree(src, filesFor('bili'));
  const reg = createExtRegistry({ dir: home });
  assert.equal(reg.install(src, { source: { repo: 'm', version: '1.0.0' } }).ok, true);
  const orig = reg.pathOf('bili');
  assert.equal(fs.existsSync(join(orig, MANIFEST_FILE)), true);

  const out = reg.remove('bili');
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(typeof out.archived, 'string');
  assert.equal(out.archived.length > 0, true, '非 foreign 卸载必须返回归档路径');
  assert.equal(fs.existsSync(orig), false, '原扩展目录不应留在 extensions/ 下');
  assert.match(String(out.archived), /[\\/]extensions[\\/]\.trash[\\/]bili-\d+$/, `归档路径形态：${out.archived}`);
  assert.equal(fs.existsSync(join(out.archived, MANIFEST_FILE)), true, '归档里 plugin.json 还在');
  assert.equal(JSON.parse(fs.readFileSync(join(out.archived, MANIFEST_FILE), 'utf8')).id, 'bili');
  assert.equal(fs.existsSync(join(out.archived, SOURCE_FILE)), true, '归档的是整目录');
  assert.deepEqual(reg.list().map((x) => x.id), [], '.trash 不能被 list() 当成已装扩展');
  assert.deepEqual(reg.problems(), [], '.trash 不能被 problems() 报成坏扩展');
  assert.equal(reg.manifestStateOf('bili').known, false, '指纹记录随卸载清掉');
});

// ------------------------------------------------------------------ T10

function stripComments(s) {
  return String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}
function between(src, startNeedle, endNeedle) {
  const a = src.indexOf(startNeedle);
  assert.ok(a >= 0, `找不到起点：${startNeedle}`);
  const b = src.indexOf(endNeedle, a + startNeedle.length);
  assert.ok(b > a, `找不到终点：${endNeedle}`);
  return src.slice(a, b);
}
const readTs = (rel) => fs.readFileSync(new URL(`../ts-src/${rel}`, import.meta.url), 'utf8');

function marketTrustWiringOk(src) {
  const params = between(src, 'export function createExtMarket({', '}: any = {}) {');
  const idx = between(src, 'async function index(', 'const localById');
  const strip = stripComments(src);
  const install = strip.slice(strip.indexOf('async function installInner('));
  return /trustCfg\s*=\s*null/.test(params)
    && /clientStore\s*=\s*null/.test(params)
    && /verifyIndexWithSig\s*\(/.test(idx)
    && /verify:\s*tcfg\.verify/.test(idx)
    && /settleInstallClient\s*\(/.test(install);
}
function installOrderOk(seg) {
  const s = stripComments(seg);
  const iDisable = s.indexOf('enabled: false');
  const iState = s.indexOf('manifestStateOf(');
  const iEnable = s.indexOf('enabled: true', Math.max(0, iState));
  return iDisable >= 0 && iState > iDisable && iEnable > iState;
}
function registryArchiveOk(removeSeg, whole) {
  return /archiveToTrash\s*\(\s*id\s*,\s*dest\s*\)/.test(stripComments(removeSeg))
    && /\.trash/.test(whole)
    && /renameSync\s*\(\s*dest\s*,\s*target\s*\)/.test(stripComments(whole));
}

test('T10 源码切片：默认验签接线 / 安装状态机顺序 / 卸载归档（含反向对照）', () => {
  const marketSrc = readTs('ext-market.ts');
  const registrySrc = readTs('ext-registry.ts');

  assert.equal(marketTrustWiringOk(marketSrc), true, 'createExtMarket 要默认接 verifyIndexWithSig + trustCfg + clientStore');
  const mutatedWiring = marketSrc.replace('verifyIndexWithSig({', 'Promise.resolve({ ok: true })');
  assert.equal(marketTrustWiringOk(mutatedWiring), false, '反向对照：删掉默认验签接线必须判 false');

  const installSeg = between(marketSrc, 'async function installInner(', 'async function installScriptInner');
  assert.equal(installOrderOk(installSeg), true, 'installInner 必须先 enabled:false → manifestStateOf → enabled:true');
  const mutatedOrder = installSeg.replace('clientStore.add({ ...rec, enabled: false });', '');
  assert.equal(installOrderOk(mutatedOrder), false, '反向对照：删掉先禁用片段必须判 false');

  const removeSeg = between(registrySrc, 'function remove(id, { force = false }', 'function manifestStateOf(');
  assert.equal(registryArchiveOk(removeSeg, registrySrc), true, 'remove 段必须调归档 helper');
  const mutatedArchive = removeSeg.replace('archiveToTrash(id, dest)', '');
  assert.equal(registryArchiveOk(mutatedArchive, registrySrc), false, '反向对照：删掉归档调用必须判 false');

  const marketRemoveSeg = between(marketSrc, 'function remove(id, { force = false }', 'async function detectUpdates');
  assert.match(marketRemoveSeg, /archiveNote/, 'ext-market.remove 要透传归档文案');
  assert.match(marketRemoveSeg, /\.trash\//, '文案里带 .trash/<name>');
  assert.match(marketSrc, /signatureState:\s*\(\)\s*=>/, '导出 signatureState');
});

// ------------------------------------------------------------------ T11

function hostWiringOk(slice) {
  return /trustCfg:\s*\(\)\s*=>/.test(slice)
    && /marketVerify\s*!==\s*false/.test(slice)
    && /marketPubkey/.test(slice)
    && /clientStore:\s*extClientStore/.test(slice);
}

test('T11 host 切片：createExtMarket 调用点传 trustCfg（默认开）与 clientStore', () => {
  const hostSrc = readTs('host.ts');
  const slice = between(hostSrc, 'const extMarket = createExtMarket({', '});');
  assert.equal(hostWiringOk(slice), true, '宿主调用点缺 trustCfg / clientStore 接线');
  assert.match(slice, /verify:\s*cfg\.extensions\?\.marketVerify\s*!==\s*false/);
  const mutated = slice.replace(/trustCfg:[\s\S]*?\}\),\n/, '');
  assert.equal(hostWiringOk(mutated), false, '反向对照：删掉 trustCfg 必须判 false');
});

// ------------------------------------------------------------------ T12

test('T12 回归边界：降级放行不掩盖坏 JSON；pruneTrash 保留最近 20 份', async () => {
  /** 无签名降级后仍要走 JSON 解析：坏 JSON 必须报「索引不是合法 JSON」，不能当成验签失败 */
  const url = 'https://mirror.example/ext/index.json';
  const home = tmpHome();
  const registry = createExtRegistry({ dir: home });
  const { calls, fetchText } = fetchRig({ [url]: 'not a json at all' });
  const market = createExtMarket({
    dir: home, registry, fetchText, indexUrl: url,
    trustCfg: () => ({}),
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  await assert.rejects(market.list(), (e) => {
    assert.equal(e.code, undefined, '不是验签失败');
    assert.match(e.message, /索引不是合法 JSON|市场索引取不回来/);
    return true;
  });
  assert.deepEqual(calls, [url, `${url}.sig`]);

  /** pruneTrash：按名字尾部时间戳保留最新 N 份，返回要删的旧名字 */
  const names = Array.from({ length: 25 }, (_, i) => `bili-${1000 + i}`);
  const del = pruneTrash(names, 20);
  assert.deepEqual(del, ['bili-1000', 'bili-1001', 'bili-1002', 'bili-1003', 'bili-1004']);
  assert.deepEqual(pruneTrash(['a'], 20), []);
  assert.deepEqual(pruneTrash([], 20), []);

  /** 集成：已有 21 份旧归档时，新归档后保留 20 份且刚归档那份不被删 */
  const home2 = tmpHome();
  const trash = join(home2, 'extensions', '.trash');
  fs.mkdirSync(trash, { recursive: true });
  for (let i = 1; i <= 21; i += 1) fs.mkdirSync(join(trash, `old-${i}`));
  const src = join(home2, 'src', 'bili');
  writeTree(src, filesFor('bili'));
  const reg2 = createExtRegistry({ dir: home2 });
  assert.equal(reg2.install(src, { source: { repo: 'm', version: '1.0.0' } }).ok, true);
  const out = reg2.remove('bili');
  assert.equal(out.ok, true);
  const names2 = fs.readdirSync(trash);
  assert.equal(names2.length, 20, `保留上限应为 20，实际 ${names2.length}`);
  assert.ok(names2.includes(out.archived.split(/[\\/]/).pop()), '刚归档的那份绝不能被清掉');
  assert.equal(names2.includes('old-1'), false, '最旧的先删');
  assert.equal(names2.includes('old-2'), false, '最旧的先删');
});
