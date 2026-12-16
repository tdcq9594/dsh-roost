/**
 * U50 批 1：扩展市场「选择版本安装」集成测试（`ext-market` 接线）。
 *
 * 仿 `test/ext-market-pkg-cache.test.js`：真 `createExtRegistry` + 真
 * `createExtMarket`，只有索引拉取与下载两处打桩，不出网。
 *
 * 覆盖 087 §6.2 的 1–10 + 缓存 / 降级 / 撤回 / minHost / 回滚 / 旧索引 / 宿主接线。
 *
 * 跑法：`node --test test/ext-market-version-install.test.js`
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

import { createExtMarket } from '../src/ext-market.js';
import {
  createExtRegistry, createExtSecrets, createClientStore, SOURCE_FILE, MANIFEST_FILE,
} from '../src/ext-registry.js';
import { hashDir } from '../src/ext-bundle.js';

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpHome(prefix = 'roost-market-ver-') {
  const d = fs.mkdtempSync(join(os.tmpdir(), prefix));
  HOMES.push(d);
  return d;
}

function writeTree(dest, files) {
  for (const [rel, body] of Object.entries(files)) {
    const p = join(dest, rel);
    fs.mkdirSync(dirname(p), { recursive: true });
    fs.writeFileSync(p, body, 'utf8');
  }
}

const manifestOf = (id, version, extra = {}) => ({
  api: 1, kind: 'dsh-extension', id, serverName: id,
  name: `扩展${id}`, description: '说明', version,
  transport: 'stdio', command: 'node', args: ['server.mjs'], ...extra,
});

const filesFor = (id, version, body, extra = {}) => ({
  [MANIFEST_FILE]: `${JSON.stringify(manifestOf(id, version, extra), null, 2)}\n`,
  'server.mjs': body,
});

async function treeSha(files) {
  const d = tmpHome('roost-ver-tree-');
  writeTree(d, files);
  return hashDir(d);
}

const pkgRootAt = (home, id, sha) => join(home, '.market-tmp', '.pkg', `${id}@${String(sha).slice(0, 12)}`);

/**
 * 夹具：v2 = 最新（`plugins/bili`），v1 = 旧版（`archive/bili/1.0`）。
 * 下载桩按 **生效条目的 path** 选包树 —— 这样「path 没切到 archive」会直接
 * 下到错误内容、被哈希校验拦下（M2 改坏点）。
 */
async function rig({
  v1Extra = {}, v2Extra = {}, hostVersion = '', minHost = '',
  v1Revoked = false, dropV1Sha = false, omitV1 = false,
  noVersions = false, topNoSha = false, failV1 = null,
} = {}) {
  const home = tmpHome();
  const secrets = createExtSecrets({ dir: home });
  const clientStore = createClientStore({ dir: home });
  const registry = createExtRegistry({ dir: home, secrets, clientStore });
  const v2Files = filesFor('bili', '2.0', '// server v2\n', v2Extra);
  const v1Files = filesFor('bili', '1.0', '// server v1\n', v1Extra);
  const sha2 = await treeSha(v2Files);
  const sha1 = await treeSha(v1Files);

  const ctl = { downloads: 0, dests: [], entries: [] };

  const buildIndex = () => {
    if (noVersions) {
      return {
        schema: 4, repo: 'o/r', branch: 'main',
        plugins: [{
          id: 'bili', kind: 'dsh-extension', name: 'B站',
          version: '2.0', path: 'plugins/bili',
          sha256: topNoSha ? '' : sha2, sha256_v2: topNoSha ? '' : sha2,
        }],
      };
    }
    const v1 = { version: '1.0', path: 'archive/bili/1.0', sha256: sha1, releasedAt: '2026-11-01' };
    if (minHost) v1.minHost = minHost;
    if (v1Revoked) v1.revoked = true;
    if (dropV1Sha) delete v1.sha256;
    const versions = [{
      version: '2.0', path: 'plugins/bili', sha256: sha2, sha256_v2: sha2, releasedAt: '2026-12-01',
    }];
    if (!omitV1) versions.push(v1);
    return {
      schema: 4, repo: 'o/r', branch: 'main',
      plugins: [{
        id: 'bili', kind: 'dsh-extension', name: 'B站',
        version: '2.0', path: 'plugins/bili', sha256: sha2, sha256_v2: sha2,
        versions,
      }],
    };
  };
  let idx = buildIndex();

  const market = createExtMarket({
    dir: home,
    registry,
    hostVersion: () => hostVersion,
    fetchText: async () => JSON.stringify(idx),
    download: async (entry, dest) => {
      ctl.downloads += 1;
      ctl.entries.push({ version: entry.version, path: entry.path });
      ctl.dests.push(dest);
      if (failV1 === 'throw' && entry.version === '1.0') throw new Error('网络中断');
      if (failV1 === 'corrupt' && entry.version === '1.0') {
        writeTree(dest, filesFor('bili', '1.0', '// 篡改内容\n', v1Extra));
        return;
      }
      writeTree(dest, entry.path === 'archive/bili/1.0' ? v1Files : v2Files);
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });

  return {
    home, registry, secrets, clientStore, market, ctl, sha1, sha2,
    setIndex(patch) { idx = { ...idx, ...patch }; },
    setEntry(patch) {
      idx = { ...idx, plugins: [{ ...idx.plugins[0], ...patch }] };
    },
  };
}

const sourceOf = (r, id = 'bili') => JSON.parse(fs.readFileSync(join(r.registry.pathOf(id), SOURCE_FILE), 'utf8'));
const installedBody = (r, id = 'bili') => fs.readFileSync(join(r.registry.pathOf(id), 'server.mjs'), 'utf8');
const rowOf = async (r, id = 'bili') => {
  const out = await r.market.list();
  assert.equal(out.ok, true);
  return out.rows.find((x) => x.id === id);
};

// ---------------------------------------------------------------- 1 默认行为

test('V1 默认行为不变：不带 version 装最新；已装短路 alreadyLatest；force 走重装命中缓存', async () => {
  const r = await rig();
  const first = await r.market.install('bili');
  assert.equal(first.ok, true, first.message);
  assert.equal(first.version, '2.0');
  assert.equal(first.alreadyLatest, undefined);
  assert.equal(r.ctl.downloads, 1);
  assert.equal(installedBody(r), '// server v2\n');
  assert.equal(sourceOf(r).version, '2.0');

  const again = await r.market.install('bili');
  assert.equal(again.ok, true);
  assert.equal(again.alreadyLatest, true);
  assert.equal(again.version, '2.0');
  assert.equal(r.ctl.downloads, 1, '已是最新不该重下');

  const forced = await r.market.install('bili', { force: true });
  assert.equal(forced.ok, true, forced.message);
  assert.equal(forced.alreadyLatest, undefined);
  assert.equal(forced.version, '2.0');
  assert.equal(r.ctl.downloads, 1, 'force 重装命中缓存，0 下载');
  assert.equal(installedBody(r), '// server v2\n');
});

// ---------------------------------------------------------------- 2 显式旧版

test('V2 显式装旧版：落位 v1 内容、.source.json 记 version/sha256、缓存键按 v1 哈希', async () => {
  const r = await rig();
  const out = await r.market.install('bili', { version: '1.0' });
  assert.equal(out.ok, true, out.message);
  assert.equal(out.version, '1.0');
  assert.equal(r.ctl.downloads, 1);
  assert.equal(r.ctl.entries[0].path, 'archive/bili/1.0', '下载必须拿切过 path 的生效条目');
  assert.equal(installedBody(r), '// server v1\n');

  const src = sourceOf(r);
  assert.equal(src.version, '1.0');
  assert.equal(src.sha256, r.sha1);
  assert.equal(src.path, 'archive/bili/1.0');

  const cacheV1 = pkgRootAt(r.home, 'bili', r.sha1);
  assert.equal(r.market.pkgRootOf('bili', r.sha1), cacheV1);
  assert.ok(fs.existsSync(join(cacheV1, 'bili', MANIFEST_FILE)), 'v1 缓存目录按 <id>@<v1 sha12> 建立');
  const meta = JSON.parse(fs.readFileSync(join(cacheV1, 'pkg.json'), 'utf8'));
  assert.equal(meta.sha256, r.sha1);
  assert.equal(meta.version, '1.0');
  assert.equal(fs.existsSync(pkgRootAt(r.home, 'bili', r.sha2)), false, '不该建最新版的缓存目录');
});

// ---------------------------------------------------------------- 3 降级

test('V3 降级 v2→v1：downgrade:true；installedVersion=1.0；updateAvailable 仍 true', async () => {
  const r = await rig();
  const up = await r.market.install('bili');
  assert.equal(up.ok, true, up.message);
  assert.equal(up.version, '2.0');
  assert.equal(r.ctl.downloads, 1);

  const down = await r.market.install('bili', { version: '1.0' });
  assert.equal(down.ok, true, down.message);
  assert.equal(down.version, '1.0');
  assert.equal(down.downgrade, true, '显式装旧版必须标降级');
  assert.equal(r.ctl.downloads, 2, '降级目标哈希不同，缓存未命中要下载');
  assert.equal(installedBody(r), '// server v1\n');
  assert.equal(sourceOf(r).version, '1.0');

  const row = await rowOf(r);
  assert.equal(row.installedVersion, '1.0');
  assert.equal(row.version, '2.0');
  assert.equal(row.updateAvailable, true, '已装是旧版，按最新哈希仍提示可升级');
});

// ---------------------------------------------------------------- 4 缓存复用

test('V4 缓存复用：v1→v2→v1 第 3 次 0 下载，落位内容仍是 v1', async () => {
  const r = await rig();
  assert.equal((await r.market.install('bili', { version: '1.0' })).ok, true);
  assert.equal(r.ctl.downloads, 1);
  assert.equal((await r.market.install('bili', { version: '2.0' })).ok, true);
  assert.equal(r.ctl.downloads, 2);
  assert.equal(installedBody(r), '// server v2\n');

  const back = await r.market.install('bili', { version: '1.0' });
  assert.equal(back.ok, true, back.message);
  assert.equal(back.downgrade, true);
  assert.equal(r.ctl.downloads, 2, '第 3 次必须命中 v1 缓存，不再下载');
  assert.equal(installedBody(r), '// server v1\n');
  assert.equal(sourceOf(r).sha256, r.sha1);
});

// ---------------------------------------------------------------- 5 确认流

test('V5 确认流：v1 带敏感 scope 首次 needs_scope_confirm；带 confirmScopes+version 成功且只下 1 次', async () => {
  const r = await rig({ v1Extra: { scopes: ['say:write'] } });
  const ask = await r.market.install('bili', { version: '1.0' });
  assert.equal(ask.ok, false);
  assert.equal(ask.reason, 'needs_scope_confirm');
  assert.equal(r.ctl.downloads, 1);
  assert.equal(r.registry.read('bili'), null, '未确认前不落位');

  const out = await r.market.install('bili', { version: '1.0', confirmScopes: true });
  assert.equal(out.ok, true, out.message);
  assert.equal(out.version, '1.0');
  assert.equal(r.ctl.downloads, 1, '确认路径命中 v1 缓存，只下 1 次');
  assert.equal(installedBody(r), '// server v1\n');
});

// ---------------------------------------------------------------- 6 同版本 + force

test('V6 同版本：显式 version 等于已装且无 force → alreadyLatest 不下载；force → 重装命中缓存', async () => {
  const r = await rig();
  assert.equal((await r.market.install('bili', { version: '1.0' })).ok, true);
  assert.equal(r.ctl.downloads, 1);

  const same = await r.market.install('bili', { version: '1.0' });
  assert.equal(same.ok, true);
  assert.equal(same.alreadyLatest, true);
  assert.equal(same.version, '1.0');
  assert.equal(r.ctl.downloads, 1, '同版本短路不下载');

  const forced = await r.market.install('bili', { version: '1.0', force: true });
  assert.equal(forced.ok, true, forced.message);
  assert.equal(forced.alreadyLatest, undefined);
  assert.equal(forced.version, '1.0');
  assert.equal(r.ctl.downloads, 1, 'force 重装命中缓存 0 下载');
  assert.equal(installedBody(r), '// server v1\n');
});

// ---------------------------------------------------------------- 7 错误

test('V7 version_not_found：0 下载、0 落位、available 列出可用版本', async () => {
  const r = await rig();
  const out = await r.market.install('bili', { version: '9.9' });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'version_not_found');
  assert.deepEqual(out.available, ['2.0', '1.0']);
  assert.equal(r.ctl.downloads, 0);
  assert.equal(r.registry.read('bili'), null);
});

test('V8 version_invalid：非字符串 / 含路径符 → 0 下载 0 落位', async () => {
  const r = await rig();
  for (const bad of [123, '../2.0', 'a/b', '   ']) {
    const out = await r.market.install('bili', { version: bad });
    assert.equal(out.ok, false, `应拒绝：${JSON.stringify(bad)}`);
    assert.equal(out.reason, 'version_invalid');
  }
  assert.equal(r.ctl.downloads, 0);
  assert.equal(r.registry.read('bili'), null);
});

test('V9 host_too_old：minHost 不满足 → host_too_old(need/have)、0 下载；list 标不兼容', async () => {
  const r = await rig({ minHost: '1.5.0', hostVersion: '1.4.13' });
  const out = await r.market.install('bili', { version: '1.0' });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'host_too_old');
  assert.equal(out.need, '1.5.0');
  assert.equal(out.have, '1.4.13');
  assert.equal(r.ctl.downloads, 0);
  assert.equal(r.registry.read('bili'), null);

  const row = await rowOf(r);
  const v1 = row.versions.find((v) => v.version === '1.0');
  assert.equal(v1.compatible, false);
  assert.equal(v1.minHost, '1.5.0');
  assert.equal(row.versions.find((v) => v.version === '2.0').compatible, true);

  const okRig = await rig({ minHost: '1.5.0', hostVersion: '1.5.0' });
  const okOut = await okRig.market.install('bili', { version: '1.0' });
  assert.equal(okOut.ok, true, okOut.message);
});

test('V10 版本级撤回：versions[].revoked → revoked、0 下载 0 落位；list 标 revoked', async () => {
  const r = await rig({ v1Revoked: true });
  const out = await r.market.install('bili', { version: '1.0' });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'revoked');
  assert.match(out.message, /1\.0/);
  assert.equal(r.ctl.downloads, 0);
  assert.equal(r.registry.read('bili'), null);

  const row = await rowOf(r);
  assert.equal(row.versions.find((v) => v.version === '1.0').revoked, true);
  assert.equal(row.versions.find((v) => v.version === '2.0').revoked, undefined);

  const latest = await r.market.install('bili');
  assert.equal(latest.ok, true, '同条目其它版本不受版本级撤回影响');
});

test('V11 缺哈希拒装：缺 sha 的版本项被忽略；旧索引顶层缺 sha 仍按原口径拒', async () => {
  const r = await rig({ dropV1Sha: true });
  const row = await rowOf(r);
  assert.deepEqual(row.versions.map((v) => v.version), ['2.0'], '缺 sha 的版本项不出现在可选列表');
  const out = await r.market.install('bili', { version: '1.0' });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'version_not_found');
  assert.equal(r.ctl.downloads, 0);
  assert.equal(r.registry.read('bili'), null);

  const r2 = await rig({ noVersions: true, topNoSha: true });
  const out2 = await r2.market.install('bili');
  assert.equal(out2.ok, false);
  assert.match(out2.message, /缺 sha256/);
  assert.equal(r2.ctl.downloads, 0, '缺哈希在下载前拒绝');
  assert.equal(r2.registry.read('bili'), null);
});

// ---------------------------------------------------------------- 8 回滚

test('V12 回滚（下载失败）：切旧版下载抛错不破坏原 v2 目录/记录/启用状态，无 .part 残留', async () => {
  const r = await rig({ failV1: 'throw' });
  const up = await r.market.install('bili');
  assert.equal(up.ok, true, up.message);
  const srcBefore = sourceOf(r);
  assert.equal(srcBefore.version, '2.0');
  assert.equal(r.clientStore.get('ext:bili')?.enabled, true, '夹具前提：装完已启用');

  const out = await r.market.install('bili', { version: '1.0' });
  assert.equal(out.ok, false);
  assert.match(out.message, /安装失败/);
  assert.equal(installedBody(r), '// server v2\n', '原 v2 目录不被破坏');
  assert.deepEqual(sourceOf(r), srcBefore, '.source.json 保持原记录');
  assert.equal(r.clientStore.get('ext:bili')?.enabled, true, '原记录保持启用');
  assert.equal(fs.existsSync(`${pkgRootAt(r.home, 'bili', r.sha1)}.part`), false, '无 .part 残留');
  assert.equal(fs.existsSync(pkgRootAt(r.home, 'bili', r.sha1)), false, '失败包不进缓存');
});

test('V13 回滚（哈希失败）：切旧版校验不符不破坏原 v2 目录/记录/启用状态，无 .part 残留', async () => {
  const r = await rig({ failV1: 'corrupt' });
  const up = await r.market.install('bili');
  assert.equal(up.ok, true, up.message);
  const srcBefore = sourceOf(r);

  const out = await r.market.install('bili', { version: '1.0' });
  assert.equal(out.ok, false);
  assert.match(out.message, /目录哈希与索引不一致/);
  assert.equal(installedBody(r), '// server v2\n');
  assert.deepEqual(sourceOf(r), srcBefore);
  assert.equal(r.clientStore.get('ext:bili')?.enabled, true);
  assert.equal(fs.existsSync(`${pkgRootAt(r.home, 'bili', r.sha1)}.part`), false);
  assert.equal(fs.existsSync(pkgRootAt(r.home, 'bili', r.sha1)), false);
});

// ---------------------------------------------------------------- 9 旧索引

test('V14 旧索引兼容：显式顶层版本成功；其他版本 version_not_found + available', async () => {
  const r = await rig({ noVersions: true });
  const ok = await r.market.install('bili', { version: '2.0' });
  assert.equal(ok.ok, true, ok.message);
  assert.equal(ok.version, '2.0');
  assert.equal(r.ctl.downloads, 1);
  assert.equal(sourceOf(r).version, '2.0');
  assert.equal(installedBody(r), '// server v2\n');

  const miss = await r.market.install('bili', { version: '1.0' });
  assert.equal(miss.ok, false);
  assert.equal(miss.reason, 'version_not_found');
  assert.deepEqual(miss.available, ['2.0']);
  assert.equal(r.ctl.downloads, 1, '未命中不下载');
});

// ---------------------------------------------------------------- 10 list 形状

test('V15 旧索引 list 行：versions 为单元素；installedVersion 缺失 .source.version 时回退 manifest', async () => {
  const r = await rig({ noVersions: true });
  const before = await rowOf(r);
  assert.equal(before.installedVersion, '');
  assert.deepEqual(before.versions, [{ version: '2.0', compatible: true }]);

  assert.equal((await r.market.install('bili')).ok, true);
  const after = await rowOf(r);
  assert.equal(after.installedVersion, '2.0');

  const srcPath = join(r.registry.pathOf('bili'), SOURCE_FILE);
  const src = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
  delete src.version;
  fs.writeFileSync(srcPath, `${JSON.stringify(src, null, 2)}\n`, 'utf8');
  const fallback = await rowOf(r);
  assert.equal(fallback.installedVersion, '2.0', '缺 .source.json.version 回退已装 manifest.version');

  src.version = 123;
  fs.writeFileSync(srcPath, `${JSON.stringify(src, null, 2)}\n`, 'utf8');
  assert.equal((await rowOf(r)).installedVersion, '2.0', '非法 version 同样回退 manifest');
});

test('V16 多版本 list 行：installedVersion 与 versions 形状/排序/标记', async () => {
  const r = await rig();
  const before = await rowOf(r);
  assert.equal(before.installedVersion, '');
  assert.deepEqual(before.versions, [
    { version: '2.0', releasedAt: '2026-12-01', compatible: true },
    { version: '1.0', releasedAt: '2026-11-01', compatible: true },
  ]);
  assert.equal(before.updateAvailable, false);

  assert.equal((await r.market.install('bili', { version: '1.0' })).ok, true);
  const after = await rowOf(r);
  assert.equal(after.installedVersion, '1.0');
  assert.equal(after.updateAvailable, true);
  assert.deepEqual(after.versions.map((v) => v.version), ['2.0', '1.0']);
});

// ---------------------------------------------------------------- 11 脚本分支 / 宿主接线

test('V17 脚本分支忽略 version：脚本装的是索引里唯一那份，不因 version 报 version_not_found', async () => {
  const home = tmpHome();
  const registry = createExtRegistry({ dir: home });
  const body = 'export default {};\n';
  const buf = Buffer.from(body, 'utf8');
  const sha = createHash('sha256').update(buf).digest('hex');
  const idx = {
    schema: 4, repo: 'o/r', branch: 'main',
    plugins: [],
    scripts: [{
      id: 'demo', version: '1.0', url: 'https://example.com/demo.mjs',
      sha256: sha, size: buf.length, permissions: [],
    }],
  };
  const market = createExtMarket({
    dir: home,
    registry,
    fetchText: async () => JSON.stringify(idx),
    downloadScript: async () => buf,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const ask = await market.install('demo', { version: '9.9.9' });
  assert.equal(ask.ok, false);
  assert.equal(ask.reason, 'needs_scope_confirm', '脚本不认 version，走自己的确认流');
  const out = await market.install('demo', { version: '9.9.9', confirmScopes: true });
  assert.equal(out.ok, true, out.message);
  assert.equal(out.reason, undefined);
});

test('V18 宿主接线：host 注入 hostVersion getter 且 install 路由仅透传非空字符串 version', () => {
  const ROOT = new URL('..', import.meta.url);
  const host = fs.readFileSync(new URL('src/host.js', ROOT), 'utf8');
  assert.ok(host.includes('hostVersion: extHostVersion'), 'createExtMarket 要注入宿主版本 getter');
  assert.ok(host.includes("readFileSync(join(import.meta.dirname, '..', 'package.json')"), '宿主版本读 package.json');
  assert.ok(host.includes("typeof arg?.version === 'string' && arg.version !== ''"), '仅非空字符串 version 透传');
  const market = fs.readFileSync(new URL('ts-src/ext-market.ts', ROOT), 'utf8');
  assert.ok(market.includes("hostVersion = () => ''"), 'createExtMarket 默认 hostVersion 为空串 getter');
  assert.ok(market.includes('resolveVersionEntry(entry, version'), 'installInner 接 resolveVersionEntry');
  assert.ok(market.includes('version: resolvedVersion'), '.source.json 记录生效版本');
});
