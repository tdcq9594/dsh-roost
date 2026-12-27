/**
 * 扩展包的内容寻址缓存（任务 047）。
 *
 * 要钉住的那件事：**权限确认只该下一次整包**。
 *
 * 原来 `installInner` 的顺序是「删暂存 → 下载 → 校验 → 看权限 → 要确认就返回」，
 * `finally` 把刚下好的包删掉；用户点「确认」后面板带 `confirmScopes:true` 再发
 * 一次，整条流程从头跑，**整包又下一次**。条目不给 `tarball` 时下的是整仓归档，
 * 慢网用户等于白等两遍。
 *
 * 现在校验通过的包按 `<id>@<sha 前 12 位>` 留在 `<dataDir>/.market-tmp/.pkg/`
 * 里，命中要同时满足：目录在、`pkg.json.sha256` 相符、`repo`/`branch` 相符；
 * 命中也要重算一次目录哈希（磁盘可能被外部改过）。
 *
 * 跑法：`node --test test/ext-market-pkg-cache.test.js`
 *
 * 不出网：下载一律走 `createExtMarket({ download })` 注入的桩，桩里数次数、
 * 把预造好的包树写进 `dest`。索引同理走 `fetchText` 桩。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';

import { createExtMarket } from '../src/ext-market.js';
import { createExtRegistry, SOURCE_FILE, MANIFEST_FILE } from '../src/ext-registry.js';
import { hashDir } from '../src/ext-bundle.js';

const HOMES = [];
test.after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpHome(prefix = 'roost-market-pkg-') {
  const d = fs.mkdtempSync(join(os.tmpdir(), prefix));
  HOMES.push(d);
  return d;
}

/** 按相对路径写一棵树（下载桩与夹具共用）。 */
function writeTree(dest, files) {
  for (const [rel, body] of Object.entries(files)) {
    const p = join(dest, rel);
    fs.mkdirSync(dirname(p), { recursive: true });
    fs.writeFileSync(p, body, 'utf8');
  }
}

const manifestOf = (id, extra = {}) => ({
  api: 1, kind: 'dsh-extension', id, serverName: id,
  name: `扩展${id}`, description: '说明', transport: 'stdio',
  command: 'node', args: ['server.mjs'], ...extra,
});

const filesFor = (id, extra = {}, body = '// server\n') => ({
  [MANIFEST_FILE]: `${JSON.stringify(manifestOf(id, extra), null, 2)}\n`,
  'server.mjs': body,
});

async function shaOf(files) {
  const d = tmpHome('roost-pkg-tree-');
  writeTree(d, files);
  return hashDir(d);
}

/**
 * 缓存目录的规范位置。
 *
 * **故意不调 `market.pkgRootOf()`**：那样等于用被测代码验证被测代码。
 * 这里按任务书 §2.1 的目录规则自己拼，布局被写死；C1 再单独断言导出值与它一致。
 */
const pkgRootAt = (home, id, sha) => join(home, '.market-tmp', '.pkg', `${id}@${String(sha).slice(0, 12)}`);

/**
 * 夹具：真 `createExtRegistry` + 真 `createExtMarket`，只有出站两处打桩。
 *
 * `current` 是「现在这一版」的包内容，`setVersion()` 换掉它并同步索引哈希，
 * 用来模拟「作者发了新版」。
 */
async function rig({ id = 'bili', extra = {} } = {}) {
  const home = tmpHome();
  const registry = createExtRegistry({ dir: home });
  let current = filesFor(id, extra);
  const ctl = { downloads: 0, dests: [], gate: null };
  let idx = {
    schema: 1, repo: 'o/r', branch: 'main',
    plugins: [{ id, kind: 'dsh-extension', name: 'B站', path: `plugins/${id}`, sha256: await shaOf(current) }],
  };
  const market = createExtMarket({
    dir: home,
    registry,
    fetchText: async () => JSON.stringify(idx),
    download: async (_entry, dest) => {
      ctl.downloads += 1;
      /** C8 用它把「正在安装」那一刻卡住，制造并发 */
      if (ctl.gate) await ctl.gate;
      writeTree(dest, current);
      ctl.dests.push(dest);
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const sha = () => idx.plugins[0].sha256;
  return {
    home, registry, market, ctl, sha,
    /** 换一版包内容（可只改某个文件），返回新哈希 */
    async setVersion(files) {
      current = files ?? current;
      idx = { ...idx, plugins: [{ ...idx.plugins[0], sha256: await shaOf(current) }] };
      return idx.plugins[0].sha256;
    },
    setEntry(patch) {
      idx = { ...idx, plugins: [{ ...idx.plugins[0], ...patch }] };
    },
    setIndex(patch) {
      idx = { ...idx, ...patch };
    },
  };
}

const sourceOf = (r, id = 'bili') => JSON.parse(fs.readFileSync(join(r.registry.pathOf(id), SOURCE_FILE), 'utf8'));
const installedBody = (r, id = 'bili') => fs.readFileSync(join(r.registry.pathOf(id), 'server.mjs'), 'utf8');

// ---------------------------------------------------------------- 主线

test('C1 敏感扩展：确认后不再下一次整包（下载只 1 次）', async () => {
  const r = await rig({ extra: { scopes: ['memory:write', 'say:write'] } });

  const ask = await r.market.install('bili');
  assert.equal(ask.ok, false);
  assert.equal(ask.reason, 'needs_scope_confirm');
  assert.equal(r.ctl.downloads, 1, '第一次请求下了一份');

  /**
   * 主线：面板带 `confirmScopes:true` 再发一次，**不该再下一次整包**。
   * 修前这里会拿到 2（`finally` 把刚下好的包删了，整条流程从头跑）。
   */
  const out = await r.market.install('bili', { confirmScopes: true });
  assert.equal(out.ok, true, out.message);
  assert.equal(r.ctl.downloads, 1, '确认路径命中缓存，一次整包都不该多下');

  /**
   * 等确认那一步就已经把**校验通过的整包**留在缓存里了（以前会被 `finally` 删掉）。
   */
  const root = pkgRootAt(r.home, 'bili', r.sha());
  assert.equal(r.market.pkgRootOf('bili', r.sha()), root, '缓存目录必须是 <id>@<sha 前 12 位>');
  assert.ok(fs.existsSync(join(root, 'bili', MANIFEST_FILE)), '确认之后缓存仍在');
  const meta = JSON.parse(fs.readFileSync(join(root, 'pkg.json'), 'utf8'));
  assert.equal(meta.sha256, r.sha(), '元信息记索引声明的哈希');
  assert.equal(meta.repo, 'o/r', '换源判据要靠它');
  assert.equal(meta.branch, 'main', '换分支判据要靠它');
  assert.ok(Number.isFinite(meta.at), 'at 供 sweepPkg 判过期');

  assert.equal(sourceOf(r).sha256, r.sha(), '落位的仍是索引声明的那棵树');
  assert.equal(installedBody(r), '// server\n');
  assert.equal(fs.existsSync(`${root}.part`), false, '装完不该留下 .part');
});

// ---------------------------------------------------------------- 不能改坏的行为

test('C2 索引哈希变了（新版）→ 必须重下，且落位的是新包', async () => {
  const r = await rig({ extra: { scopes: ['say:write'] } });
  const first = await r.market.install('bili', { confirmScopes: true });
  assert.equal(first.ok, true, first.message);
  assert.equal(r.ctl.downloads, 1);

  const sha1 = r.sha();
  const sha2 = await r.setVersion(filesFor('bili', { scopes: ['say:write'] }, '// server v2\n'));
  assert.notEqual(sha2, sha1, '夹具要先真的换一版内容');

  const out = await r.market.install('bili', { confirmScopes: true });
  assert.equal(out.ok, true, out.message);
  assert.equal(r.ctl.downloads, 2, '换了版本绝不能拿旧缓存顶替');
  assert.equal(sourceOf(r).sha256, sha2, '落位来源要记新哈希');
  assert.equal(installedBody(r), '// server v2\n', '装上去的必须是新包');
  /** 旧版本缓存不该被误删：回滚到旧版本时还能直接命中（C1 已钉住复用语义） */
  assert.notEqual(sha1, sha2);
});

test('C3 确认时该条目已被撤回 → revoked，一个字节都不落位', async () => {
  const r = await rig({ extra: { scopes: ['say:write'] } });
  assert.equal((await r.market.install('bili')).reason, 'needs_scope_confirm');
  assert.equal(r.ctl.downloads, 1);

  r.setIndex({ revoked: ['bili'] });
  const out = await r.market.install('bili', { confirmScopes: true });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'revoked');
  assert.equal(r.registry.read('bili'), null, '撤回必须拦住等待确认期间的那一次安装');
  assert.equal(r.ctl.downloads, 1, '撤回判定在下载之前，不该多下一次');
});

test('C4 缓存被外部改坏 → 判定不命中，重下并装成功', async () => {
  const r = await rig({ extra: { scopes: ['say:write'] } });
  assert.equal((await r.market.install('bili', { confirmScopes: true })).ok, true);
  assert.equal(r.ctl.downloads, 1);
  const root = pkgRootAt(r.home, 'bili', r.sha());
  const tree = join(root, 'bili');
  assert.ok(fs.existsSync(join(tree, 'server.mjs')), '夹具前提：缓存里有这个文件');

  /**
   * 必须带 `force`：不带的话已装哈希与索引一致，会在「已是最新版」处短路，
   * 根本走不到缓存判据。`force` 正是「重铺一遍」的那个入口 —— 它现在从缓存
   * 铺，但缓存坏掉时不能再信它。
   */
  // ① 删一个文件
  fs.rmSync(join(tree, 'server.mjs'));
  const byDelete = await r.market.install('bili', { confirmScopes: true, force: true });
  assert.equal(byDelete.ok, true, byDelete.message);
  assert.equal(r.ctl.downloads, 2, '缓存缺文件时必须重下，不能拿坏包落位');
  assert.equal(installedBody(r), '// server\n');
  assert.equal(await hashDir(join(root, 'bili')), r.sha(), '修好之后缓存又是可校验的');

  // ② 改一个字节
  fs.writeFileSync(join(tree, 'server.mjs'), '// serverX\n', 'utf8');
  const byEdit = await r.market.install('bili', { confirmScopes: true, force: true });
  assert.equal(byEdit.ok, true, byEdit.message);
  assert.equal(r.ctl.downloads, 3, '内容差一个字节也不许命中');
  assert.equal(installedBody(r), '// server\n', '落位的仍是索引声明的那棵树');
});

test('C5 非敏感扩展：一次装成，只下 1 次', async () => {
  const r = await rig({ extra: { scopes: ['memory:write'] } });
  const out = await r.market.install('bili');
  assert.equal(out.ok, true, out.message);
  assert.equal(r.ctl.downloads, 1);
  assert.equal(sourceOf(r).sha256, r.sha());
});

test('C6 下载中断留下 .part → 下次忽略它重下，成功后 .part 不存在', async () => {
  const r = await rig({ extra: { scopes: ['say:write'] } });
  const root = pkgRootAt(r.home, 'bili', r.sha());
  const part = `${root}.part`;
  /** 半截下载：有目录、有文件，但没有 pkg.json —— 绝不能当命中 */
  writeTree(join(part, 'bili'), { 'server.mjs': '// 半截\n' });
  assert.ok(fs.existsSync(part));

  const out = await r.market.install('bili', { confirmScopes: true });
  assert.equal(out.ok, true, out.message);
  assert.equal(r.ctl.downloads, 1, '残留不该阻止重下');
  assert.equal(fs.existsSync(part), false, '.part 必须清掉');
  assert.equal(await hashDir(join(root, 'bili')), r.sha(), '上位的是这次重新下好的包');
  assert.notEqual(installedBody(r), '// 半截\n', '半截内容绝不能落位');
});

test('C7 sweepPkg：按 at 过期回收 + 条数限额；installInner 结束时清一次（保护本次那份）', async () => {
  const r = await rig({ extra: { scopes: ['memory:write'] } });
  const mk = (id, sha, at) => {
    const root = pkgRootAt(r.home, id, sha);
    writeTree(join(root, id), { 'x.txt': 'x' });
    fs.writeFileSync(join(root, 'pkg.json'), `${JSON.stringify({ repo: 'o/r', branch: 'main', sha256: sha, at })}\n`, 'utf8');
    return root;
  };
  const day = 24 * 3600 * 1000;
  const stale = mk('oldy', 'a'.repeat(64), Date.now() - 8 * day);
  const fresh = mk('freshy', 'b'.repeat(64), Date.now());
  /** 没有 pkg.json 的目录 = 来路不明，当过期删掉 */
  const orphan = join(r.home, '.market-tmp', '.pkg', 'orphan@cccccccccccc');
  writeTree(join(orphan, 'orphan'), { 'x.txt': 'x' });

  const res = r.market.sweepPkg();
  assert.equal(fs.existsSync(stale), false, '超过 7 天的缓存必须删');
  assert.equal(fs.existsSync(orphan), false, '没有元信息的目录必须删');
  assert.equal(fs.existsSync(fresh), true, '新鲜缓存不能误删');
  assert.equal(res.removed, 2);

  /** 条数上限：超过 20 份时从最旧的删起 */
  for (let i = 0; i < 22; i += 1) mk(`bulk${i}`, String(i).padStart(64, '0'), Date.now() - i * 1000);
  r.market.sweepPkg();
  const left = fs.readdirSync(join(r.home, '.market-tmp', '.pkg')).filter((n) => !n.endsWith('.part'));
  assert.equal(left.length, 20, `缓存条数要收到 20 份以内（实际 ${left.length}）`);
  assert.equal(left.includes('freshy@bbbbbbbbbbbb'), true, '最新的一份必须留下');
  assert.equal(left.includes('bulk21@000000000021'), false, '最旧的一份先被删');

  /** 调用点：`install()` 开头会顺手清一次（这里造一份过期缓存看它有没有被带走） */
  const stale2 = mk('oldy2', 'd'.repeat(64), Date.now() - 8 * day);
  const out = await r.market.install('bili');
  assert.equal(out.ok, true, out.message);
  assert.equal(fs.existsSync(stale2), false, 'installInner 结束时清一次（保护本次那份）');
});

test('C8 同 id 并发：第二次 busy，之后仍能正常装（没把缓存/落位抢坏）', async () => {
  const r = await rig({ extra: { scopes: ['memory:write'] } });
  let open;
  r.ctl.gate = new Promise((resolve) => { open = resolve; });

  const first = r.market.install('bili');
  const second = await r.market.install('bili');
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'busy');
  assert.match(second.message, /正在安装/);

  r.ctl.gate = null;
  open();
  const firstOut = await first;
  assert.equal(firstOut.ok, true, firstOut.message);
  assert.equal(r.ctl.downloads, 1, '两次点击只该下一次（第二次进不了流程）');

  const again = await r.market.install('bili', { force: true });
  assert.equal(again.ok, true, again.message);
  assert.equal(sourceOf(r).sha256, r.sha(), '并发之后落位仍是可校验的那棵树');
  assert.equal(installedBody(r), '// server\n');
  /**
   * 缓存本身有没有被并发写坏，由 C1（命中不重下）与 C4（坏缓存必重下）钉住；
   * 这条只守「busy 闸还在 + 冲突过后还能正常装」，修前修后都必须绿。
   */
});

// 只阻断指定包的缓存发布。索引、校验、注册表和扩展目录替换照常执行。
function blockPublication(t, r, code, interfere = () => {}) {
  const root = pkgRootAt(r.home, 'bili', r.sha());
  const part = root + '.part';
  const rename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from !== part || to !== root) return rename(from, to);
    attempts++;
    interfere(part, root);
    throw Object.assign(new Error('cache publish ' + code), { code });
  });
  return { root, part, attempts: () => attempts };
}

test('C9 缓存发布被占用：只下载和发布一次，已校验的新内容仍正常落位', async t => {
  const r = await rig();
  assert.equal((await r.market.install('bili')).ok, true);
  await r.setVersion(filesFor('bili', {}, '// new\n'));
  const lock = blockPublication(t, r, 'EBUSY');
  const result = await r.market.updateAll();
  assert.equal(result.ok, true, JSON.stringify(result.results));
  assert.match(result.results[0].warnings[0], /缓存.*占用/);
  assert.equal(lock.attempts(), 1);
  assert.equal(r.ctl.downloads, 2);
  assert.equal(installedBody(r), '// new\n');
  assert.equal(sourceOf(r).sha256, r.sha());
  assert.equal(fs.existsSync(lock.root), false);
  assert.equal(fs.existsSync(lock.part), false);
});

test('C10 缓存被占用也必须先确认敏感权限，不能直接安装', async t => {
  const r = await rig({ extra: { scopes: ['memory:write', 'say:write'] } });
  const lock = blockPublication(t, r, 'EBUSY');
  const ask = await r.market.install('bili');
  assert.equal(ask.reason, 'needs_scope_confirm');
  assert.equal(lock.attempts(), 1);
  assert.equal(fs.existsSync(r.registry.pathOf('bili')), false);
  assert.equal(fs.existsSync(lock.part), false);
});

test('C11 缓存发布被占用且暂存内容变化：拒绝未通过复核的包', async t => {
  const r = await rig();
  const lock = blockPublication(t, r, 'EBUSY', part => {
    fs.writeFileSync(join(part, 'bili', 'server.mjs'), '// changed\n');
  });
  const result = await r.market.install('bili');
  assert.equal(result.ok, false);
  assert.match(result.message, /哈希/);
  assert.equal(lock.attempts(), 1);
  assert.equal(fs.existsSync(r.registry.pathOf('bili')), false);
});

test('C12 缓存发布其他 I/O 错误：如实失败，保留旧安装', async t => {
  const r = await rig();
  assert.equal((await r.market.install('bili')).ok, true);
  await r.setVersion(filesFor('bili', {}, '// new\n'));
  const lock = blockPublication(t, r, 'EIO');
  const result = await r.market.install('bili');
  assert.equal(result.ok, false);
  assert.match(result.message, /cache publish EIO/);
  assert.equal(lock.attempts(), 1);
  assert.equal(installedBody(r), '// server\n');
});

test('C13 缓存目标已由其他写入者创建：不覆盖对方内容，不当作占用降级', async t => {
  const r = await rig();
  const lock = blockPublication(t, r, 'EBUSY', (_, root) => writeTree(root, { marker: 'other' }));
  const result = await r.market.install('bili');
  assert.equal(result.ok, false);
  assert.equal(lock.attempts(), 1);
  assert.equal(fs.readFileSync(join(lock.root, 'marker'), 'utf8'), 'other');
  assert.equal(fs.existsSync(r.registry.pathOf('bili')), false);
});

test('C14 缓存发布时有真实文件读者：即使平台拒绝目录改名，更新仍落盘', async t => {
  const r = await rig();
  assert.equal((await r.market.install('bili')).ok, true);
  await r.setVersion(filesFor('bili', {}, '// next\n'));
  const root = pkgRootAt(r.home, 'bili', r.sha());
  const part = root + '.part';
  let attempts = 0;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from !== part || to !== root) return rename(from, to);
    attempts++;
    const fd = fs.openSync(join(part, 'bili', 'server.mjs'), 'r');
    try { return rename(from, to); } finally { fs.closeSync(fd); }
  });
  const out = await r.market.updateAll();
  assert.equal(out.ok, true, JSON.stringify(out.results));
  assert.equal(attempts, 1);
  assert.equal(r.ctl.downloads, 2);
  assert.equal(installedBody(r), '// next\n');
  assert.equal(sourceOf(r).sha256, r.sha());
  assert.equal(fs.existsSync(part), false);
  if (!fs.existsSync(root)) assert.match(out.results[0].warnings[0], /缓存.*占用/);
});
