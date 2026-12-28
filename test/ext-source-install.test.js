/**
 * B3 · 104 子方案 §Q1 / §4.1 / §4.3 / §6 B3：开发者模式 · 源码直装
 * =================================================================
 *
 * 覆盖：
 *   1. ext-source 纯函数：owner/repo/ref/subdir 合法与非法矩阵、tarball URL 主机白名单、
 *      commit 解析降级、sourceRecordOf 字段。
 *   2. installFromSource 流程（注入 download 返回内存 tar.gz，不打真网）：
 *      清单坏/缺 serverName 不落位不写令牌；tier=L3 需 confirmTier；
 *      状态机先禁用→校验→启用（断言调用次序）；.source.json 含 kind:'git'/sha/commit；
 *      commit 解析失败降级；subdir 子树取值。
 *   3. 来源冲突：同 id 已市场装 → source_conflict；foreign 需 takeOverSource 且生成备份；
 *      git 装同 id 后 detectUpdates 不含它；市场装碰到 git 装同 id → source_conflict。
 *   4. 路由层（bootHost 夹具）：devMode=false → 403 dev_disabled 且零下载；
 *      devMode=true + 坏参数 → 400 bad_source 且零下载。
 *   5. 静态切片：scope 表 ext:manage、host case 分支、client 源码安装卡片。
 *
 * 跑法：node --test test/ext-source-install.test.js（需先 npm run build:ts）
 */

import { readClientSource } from './client-source.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  parseGithubSource, tarballUrlOf, isAllowedTarballUrl, assertSourceTarballUrl,
  resolveCommitMeta, sourceRecordOf, SOURCE_TARBALL_HOSTS,
} from '../src/ext-source.js';
import { createExtMarket } from '../src/ext-market.js';
import {
  createExtRegistry, createClientStore, createExtSecrets, MANIFEST_FILE, SOURCE_FILE,
} from '../src/ext-registry.js';
import { extractTarGz, pickSubtree, writeFiles } from '../src/ext-bundle.js';
import { OP_SCOPE, allowsOp } from '../src/ext-quick-scopes.js';

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpHome() {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-ext-source-'));
  HOMES.push(d);
  return d;
}

/* ------------------------------------------------------------------------- */
/* 测试夹具：手写 ustar tar → gzip → 注入 download 桩                         */
/* ------------------------------------------------------------------------- */

function tarHeader(name, size, { prefix = '', type = '0' } = {}) {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, 100, 'utf8');
  h.write('0000644\0', 100, 8);
  h.write('0000000\0', 108, 8);
  h.write('0000000\0', 116, 8);
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12);
  h.write('00000000000\0', 136, 12);
  h.write('        ', 148, 8);
  h.write(type, 156, 1);
  h.write('ustar\0', 257, 6);
  h.write('00', 263, 2);
  if (prefix) h.write(prefix.slice(0, 155), 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return h;
}

function makeTar(files) {
  const parts = [];
  for (const [rel, content] of Object.entries(files)) {
    const buf = Buffer.from(content, 'utf8');
    const norm = rel.replace(/\\/g, '/');
    let name = norm;
    let prefix = '';
    if (Buffer.byteLength(norm) > 100) {
      const segs = norm.split('/');
      prefix = segs.slice(0, -1).join('/');
      name = segs.at(-1);
    }
    parts.push(tarHeader(name, buf.length, { prefix }), buf, Buffer.alloc((512 - (buf.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

function manifestOf(id, extra = {}) {
  return {
    api: 1, kind: 'dsh-extension', id, serverName: id,
    name: `扩展${id}`, description: '说明', transport: 'stdio',
    command: 'node', args: ['server.mjs'], version: '1.2.3', ...extra,
  };
}

/** 从内存 tar.gz 写文件到 dest 的 download 桩（模拟真实下载，不打网络）。 */
function downloadFrom(gz, counter) {
  return async (entry, dest) => {
    if (counter) counter.n += 1;
    const files = pickSubtree(extractTarGz(gz, { strip: 1 }), entry?.path || '');
    if (!files.size) throw new Error(`分发包里找不到 ${entry?.path || '(根目录)'}`);
    await writeFiles(dest, files, { rejectSkips: true });
    return files.size;
  };
}

function spyClientStore(real) {
  const events = [];
  const store = {
    file: real.file,
    list: () => real.list(),
    get: (id) => real.get(id),
    add(rec) {
      events.push(`add:${rec.id}:${rec.enabled === false ? 'false' : 'true'}`);
      return real.add(rec);
    },
    rotate: (id, hash) => real.rotate(id, hash),
    revoke: (id) => real.revoke(id),
    verify: (token) => real.verify(token),
    matchAny: (token) => real.matchAny(token),
  };
  return { store, events };
}

async function makeRig({
  id = 'srcext', manifestExtra = {}, treeFiles = null,
  indexRows = [], fetchCommit = null, counter = { n: 0 },
} = {}) {
  const home = tmpHome();
  const realStore = createClientStore({ dir: home });
  const { store: clientStore, events } = spyClientStore(realStore);
  const secrets = createExtSecrets({ dir: home });
  const registry = createExtRegistry({ dir: home, secrets, clientStore });
  const origManifestStateOf = registry.manifestStateOf.bind(registry);
  registry.manifestStateOf = (x) => {
    events.push('manifestStateOf');
    return origManifestStateOf(x);
  };
  const tree = treeFiles || {
    'plugin.json': `${JSON.stringify(manifestOf(id, manifestExtra), null, 2)}\n`,
    'server.mjs': '// server\n',
  };
  const prefixed = {};
  for (const [k, v] of Object.entries(tree)) prefixed[`repo-main/${k}`] = v;
  const gz = gzipSync(makeTar(prefixed));
  const groups = [];
  const blocks = [];
  const market = createExtMarket({
    dir: home, registry, clientStore,
    download: downloadFrom(gz, counter),
    fetchText: async () => JSON.stringify({
      schema: 1, repo: 'o/r', branch: 'main', plugins: indexRows,
    }),
    extGroups: { add: (x, o) => groups.push({ id: x, ...o }), remove: () => {} },
    extPatch: { render: (ids, o) => { blocks.push({ ids, ...o }); return { ok: true, ids }; } },
    capStore: null,
    marketCfg: () => ({}),
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  return { home, registry, market, clientStore, realStore, secrets, events, groups, blocks, counter, gz, id };
}

/* ------------------------------------------------------------------------- */
/* 一、ext-source 纯函数                                                       */
/* ------------------------------------------------------------------------- */

test('B3-source-1 parseGithubSource 合法矩阵', () => {
  const a = parseGithubSource({ repo: 'owner/name', ref: 'v1.2.0', subdir: 'extensions/weather' });
  assert.equal(a.ok, true);
  assert.equal(a.repo, 'owner/name');
  assert.equal(a.owner, 'owner');
  assert.equal(a.name, 'name');
  assert.equal(a.ref, 'v1.2.0');
  assert.equal(a.subdir, 'extensions/weather');

  const b = parseGithubSource({ repo: 'acme-labs/my_repo.v2', ref: 'feat/ext-install' });
  assert.equal(b.ok, true);
  assert.equal(b.subdir, '');
  assert.equal(b.ref, 'feat/ext-install');

  const c = parseGithubSource({ repo: 'o/r', ref: 'a'.repeat(40) });
  assert.equal(c.ok, true, '40 位 commit 作为 ref 合法');
});

test('B3-source-2 parseGithubSource 非法矩阵（.. / 盘符 / \\ / 控制字符 / 超长 / 保留名）', () => {
  const bad = [
    { repo: 'noslash', ref: 'v1' },
    { repo: 'a/b/c', ref: 'v1' },
    { repo: 'Owner/Repo', ref: 'v1' },
    { repo: 'owner/..', ref: 'v1' },
    { repo: 'owner/a..b', ref: 'v1' },
    { repo: 'con/name', ref: 'v1' },
    { repo: 'owner/nul', ref: 'v1' },
    { repo: `owner/${'a'.repeat(101)}`, ref: 'v1' },
    { repo: 'owner/name', ref: '' },
    { repo: 'owner/name', ref: '../main' },
    { repo: 'owner/name', ref: '/abs' },
    { repo: 'owner/name', ref: 'C:foo' },
    { repo: 'owner/name', ref: 'a\\b' },
    { repo: 'owner/name', ref: 'a b' },
    { repo: 'owner/name', ref: 'a\u0001b' },
    { repo: 'owner/name', ref: 'a//b' },
    { repo: 'owner/name', ref: 'x'.repeat(201) },
    { repo: 'owner/name', ref: 'v1', subdir: '../escape' },
    { repo: 'owner/name', ref: 'v1', subdir: '/abs' },
    { repo: 'owner/name', ref: 'v1', subdir: 'C:dir' },
    { repo: 'owner/name', ref: 'v1', subdir: 'a\\b' },
    { repo: 'owner/name', ref: 'v1', subdir: 'a\u0001b' },
    { repo: 'owner/name', ref: 'v1', subdir: 'a//b' },
    { repo: 'owner/name', ref: 'v1', subdir: 'a/./b' },
    { repo: 'owner/name', ref: 'v1', subdir: 'con' },
    { repo: 'owner/name', ref: 'v1', subdir: 'x'.repeat(257) },
  ];
  for (const input of bad) {
    const r = parseGithubSource(input);
    assert.equal(r.ok, false, `应拒绝：${JSON.stringify(input)}`);
    assert.equal(r.reason, 'bad_source');
    assert.ok(Array.isArray(r.errors) && r.errors.length > 0);
  }
});

test('B3-source-3 tarballUrlOf 与主机白名单', () => {
  const url = tarballUrlOf({ repo: 'owner/name', ref: 'v1.2.0' });
  assert.equal(url, 'https://codeload.github.com/owner/name/tar.gz/v1.2.0');
  const slash = tarballUrlOf({ repo: 'owner/name', ref: 'feat/x' });
  assert.equal(slash, 'https://codeload.github.com/owner/name/tar.gz/feat%2Fx');
  assert.equal(isAllowedTarballUrl(url), true);
  assert.equal(isAllowedTarballUrl('https://github.com/owner/name/archive/v1.tar.gz'), true);
  assert.equal(isAllowedTarballUrl('http://codeload.github.com/o/r/tar.gz/v1'), false, '必须 https');
  assert.equal(isAllowedTarballUrl('https://evil.example/o/r/tar.gz/v1'), false);
  assert.equal(isAllowedTarballUrl('file:///tmp/x.tgz'), false);
  assert.equal(isAllowedTarballUrl('not a url'), false);
  assert.deepEqual(SOURCE_TARBALL_HOSTS, ['codeload.github.com', 'github.com']);
  assert.throws(() => assertSourceTarballUrl('https://evil.example/x.tgz'), /白名单/);
  assert.throws(() => assertSourceTarballUrl('http://codeload.github.com/x'), /https/);
  assert.throws(() => tarballUrlOf({ repo: 'bad', ref: 'v1' }), /不合法/);
});

test('B3-source-4 resolveCommitMeta 解析与失败降级 + sourceRecordOf 字段', () => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  assert.deepEqual(resolveCommitMeta({ commit: sha }), { commit: sha, commitResolved: true });
  assert.deepEqual(resolveCommitMeta({ api: { sha } }), { commit: sha, commitResolved: true });
  assert.deepEqual(resolveCommitMeta({ tarballTop: `repo-${sha}` }), { commit: sha, commitResolved: true });
  assert.deepEqual(resolveCommitMeta(JSON.stringify({ sha })), { commit: sha, commitResolved: true });
  assert.deepEqual(resolveCommitMeta({ commit: 'not-a-sha' }), { commit: '', commitResolved: false });
  assert.deepEqual(resolveCommitMeta({}), { commit: '', commitResolved: false });

  const rec = sourceRecordOf({
    repo: 'owner/name', ref: 'v1.2.0', requestedRef: 'v1.2.0', subdir: 'extensions/weather',
    commit: sha, commitResolved: true, sha256: 'f'.repeat(64), version: '1.2.0', installedAt: 1765940000000,
  });
  assert.equal(rec.kind, 'git');
  assert.equal(rec.repo, 'owner/name');
  assert.equal(rec.ref, 'v1.2.0');
  assert.equal(rec.requestedRef, 'v1.2.0');
  assert.equal(rec.commit, sha);
  assert.equal(rec.commitResolved, true);
  assert.equal(rec.subdir, 'extensions/weather');
  assert.equal(rec.sha256, 'f'.repeat(64));
  assert.equal(rec.version, '1.2.0');
  assert.equal(rec.verified, '');
  assert.equal(rec.installedAt, 1765940000000);

  const unresolved = sourceRecordOf({
    repo: 'owner/name', ref: 'main', commit: '', commitResolved: false,
    sha256: 'a'.repeat(64), version: '1.0.0', installedAt: 1,
  });
  assert.equal(unresolved.commit, '');
  assert.equal(unresolved.commitResolved, false);
  assert.equal(unresolved.requestedRef, 'main');
});

/* ------------------------------------------------------------------------- */
/* 二、installFromSource 流程                                                  */
/* ------------------------------------------------------------------------- */

test('B3-flow-1 清单坏 / 缺 serverName → 不落位不写令牌', async () => {
  // 缺 serverName
  const r1 = await makeRig({
    id: 'badmf',
    treeFiles: {
      'plugin.json': JSON.stringify({ api: 1, kind: 'dsh-extension', id: 'badmf', name: 'x', description: 'y', transport: 'stdio', command: 'node' }),
      'server.mjs': '// server\n',
    },
  });
  const out1 = await r1.market.installFromSource({ repo: 'owner/name', ref: 'v1.0.0' });
  assert.equal(out1.ok, false);
  assert.equal(out1.reason, 'install_failed');
  assert.match(String(out1.message), /serverName/);
  assert.equal(r1.registry.read('badmf'), null, '不能落位');
  assert.equal(r1.clientStore.get('ext:badmf'), null, '不能写令牌记录');
  assert.equal(r1.secrets.read('badmf'), null, '不能写 secrets');
  assert.equal(fs.existsSync(join(r1.home, 'extensions', 'badmf')), false);

  // plugin.json 不是合法 JSON
  const r2 = await makeRig({
    id: 'badjson',
    treeFiles: { 'plugin.json': '{not json', 'server.mjs': '// server\n' },
  });
  const out2 = await r2.market.installFromSource({ repo: 'owner/name', ref: 'v1.0.0' });
  assert.equal(out2.ok, false);
  assert.equal(out2.reason, 'install_failed');
  assert.equal(r2.registry.read('badjson'), null);
  assert.equal(r2.clientStore.get('ext:badjson'), null);
});

test('B3-flow-2 tier=L3 → 先返 needs_tier_confirm，带 confirmTier 才装', async () => {
  const r = await makeRig({ id: 'l3ext', manifestExtra: { overrides: ['memory'] } });
  const first = await r.market.installFromSource({
    repo: 'owner/name', ref: 'v1.0.0', confirmScopes: true,
  });
  assert.equal(first.ok, false);
  assert.equal(first.reason, 'needs_tier_confirm');
  assert.equal(first.tier, 'L3');
  assert.equal(first.id, 'l3ext');
  assert.equal(r.registry.read('l3ext'), null, '未确认 tier 不能落位');
  assert.equal(r.clientStore.get('ext:l3ext'), null);

  const second = await r.market.installFromSource({
    repo: 'owner/name', ref: 'v1.0.0', confirmScopes: true, confirmTier: 'L3',
  });
  assert.equal(second.ok, true, second.message);
  assert.equal(second.id, 'l3ext');
  assert.equal(second.source, 'git');
  assert.equal(r.registry.read('l3ext')?.id, 'l3ext');
});

test('B3-flow-3 状态机：落位后先禁用 → 校验 → 通过才启用；.source.json 含 kind/sha/commit', async () => {
  const sha = 'a'.repeat(40);
  const r = await makeRig({ id: 'gitok' });
  const out = await r.market.installFromSource({
    repo: 'owner/name', ref: 'v1.2.0', fetchCommit: async () => ({ sha }),
  });
  assert.equal(out.ok, true, out.message);
  assert.equal(out.id, 'gitok');
  assert.equal(out.version, '1.2.3');
  assert.equal(out.source, 'git');
  assert.ok(Array.isArray(out.warnings));

  // 调用次序：先 add(enabled:false) → manifestStateOf → 最后 add(enabled:true)
  const falseIdx = r.events.indexOf('add:ext:gitok:false');
  const stateIdx = r.events.indexOf('manifestStateOf');
  const trueIdx = r.events.lastIndexOf('add:ext:gitok:true');
  assert.ok(falseIdx >= 0, `缺先禁用调用：${JSON.stringify(r.events)}`);
  assert.ok(stateIdx > falseIdx, '必须先禁用再校验清单');
  assert.ok(trueIdx > stateIdx, '校验通过后才重新启用');
  assert.equal(r.clientStore.get('ext:gitok')?.enabled, true);
  assert.equal(r.secrets.read('gitok')?.token?.length > 0, true);

  const src = JSON.parse(fs.readFileSync(join(r.home, 'extensions', 'gitok', SOURCE_FILE), 'utf8'));
  assert.equal(src.kind, 'git');
  assert.equal(src.repo, 'owner/name');
  assert.equal(src.ref, 'v1.2.0');
  assert.equal(src.requestedRef, 'v1.2.0');
  assert.equal(src.commit, sha);
  assert.equal(src.commitResolved, true);
  assert.equal(src.version, '1.2.3');
  assert.equal(src.verified, '');
  assert.match(src.sha256, /^[0-9a-f]{64}$/);
  assert.equal(src.sha256, src.sha256.toLowerCase());
  assert.ok(src.installedAt > 0);
  // 权限组 / 受管块也照走
  assert.equal(r.groups.length, 1);
  assert.equal(r.groups[0].id, 'gitok');
  assert.equal(r.blocks.length, 1);
});

test('B3-flow-4 commit 解析失败降级字段（不阻断安装）', async () => {
  const r = await makeRig({ id: 'nocommit' });
  const out = await r.market.installFromSource({
    repo: 'owner/name', ref: 'main',
    fetchCommit: async () => { throw new Error('rate limited'); },
  });
  assert.equal(out.ok, true, out.message);
  const src = JSON.parse(fs.readFileSync(join(r.home, 'extensions', 'nocommit', SOURCE_FILE), 'utf8'));
  assert.equal(src.kind, 'git');
  assert.equal(src.commit, '');
  assert.equal(src.commitResolved, false);
  assert.equal(src.ref, 'main');
  assert.equal(src.requestedRef, 'main');
  assert.match(src.sha256, /^[0-9a-f]{64}$/);
});

test('B3-flow-5 subdir 子树取值；坏 subdir 在下载前拒且零下载', async () => {
  const r = await makeRig({
    id: 'subext',
    treeFiles: {
      'pkg/plugin.json': `${JSON.stringify(manifestOf('subext'), null, 2)}\n`,
      'pkg/server.mjs': '// nested server\n',
      'README.md': 'root readme\n',
    },
  });
  const bad = await r.market.installFromSource({ repo: 'owner/name', ref: 'v1', subdir: '../escape' });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'bad_source');
  assert.equal(r.counter.n, 0, '坏参数必须零下载');

  const out = await r.market.installFromSource({ repo: 'owner/name', ref: 'v1', subdir: 'pkg' });
  assert.equal(out.ok, true, out.message);
  assert.equal(r.registry.read('subext')?.id, 'subext');
  const src = JSON.parse(fs.readFileSync(join(r.home, 'extensions', 'subext', SOURCE_FILE), 'utf8'));
  assert.equal(src.subdir, 'pkg');
});

/* ------------------------------------------------------------------------- */
/* 三、来源冲突                                                               */
/* ------------------------------------------------------------------------- */

test('B3-conflict-1 同 id 已市场装 → 拒 source_conflict；takeOverSource 才允许并备份', async () => {
  const r = await makeRig({ id: 'clash' });
  // 种一个市场装（.source.json 无 kind）
  const seed = join(r.home, 'seed', 'clash');
  fs.mkdirSync(seed, { recursive: true });
  fs.writeFileSync(join(seed, MANIFEST_FILE), JSON.stringify(manifestOf('clash', { description: 'market version' })), 'utf8');
  fs.writeFileSync(join(seed, 'server.mjs'), '// market server\n', 'utf8');
  const seeded = r.registry.install(seed, {
    source: { repo: 'o/r', branch: 'main', path: 'plugins/clash', sha256: 'b'.repeat(64), version: '1.0.0', verified: '', installedAt: 1 },
  });
  assert.equal(seeded.ok, true, seeded.reason || '');

  const blocked = await r.market.installFromSource({ repo: 'owner/name', ref: 'v2.0.0' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'source_conflict');
  const before = JSON.parse(fs.readFileSync(join(r.home, 'extensions', 'clash', SOURCE_FILE), 'utf8'));
  assert.equal(before.kind, undefined, '被拒时原市场装 .source.json 不能被改');
  assert.equal(fs.existsSync(join(r.home, 'backups')), false, '被拒时不产生备份');

  const okOut = await r.market.installFromSource({ repo: 'owner/name', ref: 'v2.0.0', takeOverSource: true });
  assert.equal(okOut.ok, true, okOut.message);
  const after = JSON.parse(fs.readFileSync(join(r.home, 'extensions', 'clash', SOURCE_FILE), 'utf8'));
  assert.equal(after.kind, 'git');
  const backups = fs.existsSync(join(r.home, 'backups')) ? fs.readdirSync(join(r.home, 'backups')) : [];
  assert.ok(backups.some((n) => n.startsWith('ext-clash-')), 'takeOverSource 必须先整目录备份');
});

test('B3-conflict-2 手写目录（foreign）需 takeOverSource 且生成备份', async () => {
  const r = await makeRig({ id: 'manualx' });
  const dir = join(r.home, 'extensions', 'manualx');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, MANIFEST_FILE), JSON.stringify(manifestOf('manualx')), 'utf8');
  fs.writeFileSync(join(dir, 'user-marker.txt'), 'handwritten\n', 'utf8');

  const blocked = await r.market.installFromSource({ repo: 'owner/name', ref: 'v1' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'source_conflict');
  assert.equal(fs.existsSync(join(dir, 'user-marker.txt')), true, '被拒时手写目录原样保留');
  assert.equal(fs.existsSync(join(dir, SOURCE_FILE)), false);

  const okOut = await r.market.installFromSource({ repo: 'owner/name', ref: 'v1', takeOverSource: true });
  assert.equal(okOut.ok, true, okOut.message);
  assert.equal(fs.existsSync(join(dir, 'user-marker.txt')), false, '接管后换成源码包内容');
  const backups = fs.readdirSync(join(r.home, 'backups'));
  const bk = backups.find((n) => n.startsWith('ext-manualx-'));
  assert.ok(bk, `必须生成整目录备份，实际：${backups.join(',')}`);
  assert.equal(fs.readFileSync(join(r.home, 'backups', bk, 'user-marker.txt'), 'utf8'), 'handwritten\n');
  const src = JSON.parse(fs.readFileSync(join(dir, SOURCE_FILE), 'utf8'));
  assert.equal(src.kind, 'git');
});

test('B3-conflict-3 git 装同 id 后 detectUpdates 不含它；市场装同 id 被来源冲突闸拒', async () => {
  const idxRow = { id: 'bili', kind: 'dsh-extension', path: 'plugins/bili', sha256: 'c'.repeat(64), version: '9.9.9' };
  const r = await makeRig({ id: 'bili', indexRows: [idxRow] });
  const out = await r.market.installFromSource({ repo: 'owner/name', ref: 'v1.0.0' });
  assert.equal(out.ok, true, out.message);

  const up = await r.market.detectUpdates();
  assert.equal(up.ok, true);
  assert.equal(up.rows.some((x) => x.id === 'bili'), false, 'git 来源不参与市场更新检测');
  const listed = await r.market.list();
  const row = listed.rows.find((x) => x.id === 'bili');
  assert.equal(row.sourceKind, 'git');
  assert.equal(row.updateAvailable, false, 'git 来源行 updateAvailable 恒 false');

  const clash = await r.market.install('bili');
  assert.equal(clash.ok, false);
  assert.equal(clash.reason, 'source_conflict', '市场装碰到 git 装同 id 必须拒');
  const src = JSON.parse(fs.readFileSync(join(r.home, 'extensions', 'bili', SOURCE_FILE), 'utf8'));
  assert.equal(src.kind, 'git', 'git 装不能被市场装覆盖');
});

/* ------------------------------------------------------------------------- */
/* 四、路由层（bootHost 夹具）                                                  */
/* ------------------------------------------------------------------------- */

const noop = () => {};

async function bootHost(cfgPatch = {}) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'roost-src-route-'));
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
      url: path,
      method,
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin' },
      [Symbol.asyncIterator]: async function* () {
        if (body) yield Buffer.from(JSON.stringify(body));
      },
    };
    await handler(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    const raw = Buffer.concat(chunks);
    const isJson = String(headers['content-type'] || '').includes('json');
    return { status: res.statusCode, headers, text: raw.toString('utf8'), json: isJson && raw.length ? JSON.parse(raw.toString('utf8')) : null };
  };

  return { dir, call, off };
}

const quickOp = (call, op, arg = {}) => call('/quick', {
  method: 'POST', body: { viaExt: '@panel', op, arg, chatId: '' },
});

test('B3-host-1 devMode=false → 403 dev_disabled 且零下载（fetch 调用 0）', { timeout: 20000 }, async () => {
  const h = await bootHost({ extensions: { enabled: true, devMode: false } });
  const origFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error('测试禁止真网'); };
  try {
    const r = await quickOp(h.call, 'extensions.dev.installSource', { repo: 'owner/name', ref: 'v1.0.0' });
    assert.equal(r.status, 403);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.reason, 'dev_disabled');
    assert.equal(calls, 0, 'devMode 关时必须零下载（fetch 一次都不能调）');
    assert.equal(fs.existsSync(join(h.dir, '.market-tmp')), false, '不得创建暂存目录');
    // 门必须最先生效：坏参数也先报 dev_disabled，而不是 bad_source
    const bad = await quickOp(h.call, 'extensions.dev.installSource', { repo: 'bad', ref: '' });
    assert.equal(bad.status, 403);
    assert.equal(bad.json.reason, 'dev_disabled');
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = origFetch;
    h.off?.();
  }
});

test('B3-host-2 devMode=true + 坏参数 → 400 bad_source 且零下载', { timeout: 20000 }, async () => {
  const h = await bootHost({ extensions: { enabled: true, devMode: true } });
  const origFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error('测试禁止真网'); };
  try {
    const r = await quickOp(h.call, 'extensions.dev.installSource', { repo: 'owner/name', ref: '../bad' });
    assert.equal(r.status, 400);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.reason, 'bad_source');
    assert.equal(calls, 0, '参数校验失败必须零下载');
  } finally {
    globalThis.fetch = origFetch;
    h.off?.();
  }
});

/* ------------------------------------------------------------------------- */
/* 五、静态切片                                                               */
/* ------------------------------------------------------------------------- */

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)));
const readSrc = (rel) => fs.readFileSync(join(ROOT, rel), 'utf8');

test('B3-static-1 OP_SCOPE：extensions.dev.installSource 归 ext:manage（fail-closed）', () => {
  assert.equal(OP_SCOPE['extensions.dev.installSource'], 'ext:manage');
  assert.equal(allowsOp('extensions.dev.installSource', []).ok, false);
  assert.equal(allowsOp('extensions.dev.installSource', ['state:read']).ok, false);
  assert.equal(allowsOp('extensions.dev.installSource', ['ext:manage']).ok, true);
});

test('B3-static-2 host.ts / client.ts：devMode 门、审计 note、源码安装卡片', () => {
  const host = readSrc('ts-src/host.ts');
  const at = host.indexOf("case 'extensions.dev.installSource':");
  assert.ok(at > 0, 'host.ts 缺 extensions.dev.installSource case');
  const rest = host.slice(at + 1);
  const m = /\n[ \t]*case '/.exec(rest);
  const block = host.slice(at, m ? at + 1 + m.index : host.length);
  for (const needle of [
    "devMode !== true", "reason: 'dev_disabled'", 'parseGithubSource', "reason: 'bad_source'",
    'installFromSource', 'enableGate', 'extensions.dev.installSource',
  ]) {
    assert.ok(block.includes(needle), `dev.installSource case 缺：${needle}`);
  }
  assert.match(block, /audit\(\{[\s\S]*op:\s*'extensions\.dev\.installSource'[\s\S]*note:/, '成功分支必须写审计 note');
  assert.match(block, /→\$\{|→.*sha|note:.*→/, '审计 note 应为 owner/repo@ref→id@sha12');

  const client = readClientSource('client-src/client.ts');
  assert.ok(client.includes("extensions.dev.installSource"), 'client 缺源码安装调用');
  assert.ok(client.includes('开发者 · 源码安装'), 'client 缺源码安装卡片标题');
  const built = readSrc('client/client.js');
  assert.ok(built.includes('extensions.dev.installSource'), 'client 产物未重建');
  assert.ok(built.includes('开发者 · 源码安装'), 'client 产物缺源码安装卡片');
});
