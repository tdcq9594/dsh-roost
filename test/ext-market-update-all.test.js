/**
 * 「全部更新」批量入口（V2 借鉴：市场批量更新）。
 *
 * 背景：一次移植季往往同时改好几个扩展，而装完要重启 DSH 才生效；逐个点
 * 等于重启好几遍。批量只解决「点一次」，判据仍然是**目录哈希**（扩展没有
 * version 契约），不引版本号语义。
 *
 * 这里锁住四件事：
 *   1. 有更新的按顺序全部更新，判据与单条更新完全一致；
 *   2. 都最新时直接收工，不下载；
 *   3. **单条失败不中断**——已成功的要保持成功，失败项单独回报；
 *   4. 传 ids 时只更新选中的那几条。
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import {
  createExtRegistry, createExtSecrets, createClientStore,
} from '../src/ext-registry.js';
import { createExtMarket } from '../src/ext-market.js';
import { hashDir } from '../src/ext-bundle.js';

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpHome() {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-ext-updateall-'));
  HOMES.push(d);
  return d;
}

function writeTree(root, files) {
  fs.mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, rel);
    fs.mkdirSync(join(p, '..'), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
}

const manifest = (id) => JSON.stringify({
  api: 1, kind: 'dsh-extension', id, serverName: id,
  name: `扩展${id}`, description: '说明', transport: 'stdio',
  command: 'node', args: ['server.mjs'],
}, null, 2) + '\n';

/** 同一个 id 的「旧版 / 新版」目录内容，只有 server.mjs 不同 */
const filesOf = (id, body) => ({ 'plugin.json': manifest(id), 'server.mjs': `// ${body}\n` });

async function rig({ ids = ['alpha', 'beta'] } = {}) {
  const dir = tmpHome();
  const registry = createExtRegistry({
    dir, secrets: createExtSecrets({ dir }), clientStore: createClientStore({ dir }),
  });
  /** 索引可变：同一个 rig 里先按旧 sha 装，再把 sha 换成新版 */
  const entries = [];
  for (const id of ids) {
    const tpl = join(tmpHome(), id);
    writeTree(tpl, filesOf(id, 'old'));
    entries.push({ id, kind: 'dsh-extension', path: `plugins/${id}`, sha256: await hashDir(tpl) });
  }
  let idx = { schema: 1, repo: 'o/r', branch: 'main', plugins: entries };

  const ctl = { downloads: [], published: false };
  const market = createExtMarket({
    dir,
    registry,
    extPatch: { render: (list) => ({ written: true, ids: list }) },
    fetchText: async () => JSON.stringify(idx),
    download: async (entry, dest) => {
      ctl.downloads.push(entry.id);
      /** 模拟一条下载失败：批量流程必须继续跑后面的 */
      if (ctl.published && entry.id === 'broken') throw new Error('下载失败：连接被重置');
      /** 索引里的 sha 与下载到的内容必须一致，否则 market 会按「哈希不符」拒装 */
      writeTree(dest, filesOf(entry.id, ctl.published ? 'new' : 'old'));
      return {};
    },
    log: { info: () => {}, warn: () => {} },
  });

  /** 把索引里所有条目换成「新版」的 sha（内容确实变了） */
  async function publishNew() {
    ctl.published = true;
    const next = [];
    for (const e of entries) {
      const tpl = join(tmpHome(), e.id);
      writeTree(tpl, filesOf(e.id, 'new'));
      next.push({ ...e, sha256: await hashDir(tpl) });
    }
    idx = { ...idx, plugins: next };
    entries.splice(0, entries.length, ...next);
  }

  return { dir, market, registry, ctl, publishNew };
}

const ids = (r) => r.results.map((x) => x.id).sort();

test('U1 全部更新：有更新的按顺序都更新掉', async () => {
  const r = await rig();
  for (const id of ['alpha', 'beta']) {
    const one = await r.market.install(id);
    assert.equal(one.ok, true, one.message);
  }
  await r.publishNew();
  const scan = await r.market.detectUpdates();
  assert.equal(scan.rows.length, 2, '两个都该被认成有更新');

  r.ctl.downloads = [];
  const out = await r.market.updateAll();
  assert.equal(out.ok, true, out.message);
  assert.deepEqual(ids(out), ['alpha', 'beta']);
  assert.equal(out.results.every((x) => x.ok), true);
  assert.deepEqual(r.ctl.downloads, ['alpha', 'beta'], '顺序执行，不并发');
});

test('U2 都是最新版：不下载，直接回报', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.market.install('alpha');
  r.ctl.downloads = [];
  const out = await r.market.updateAll();
  assert.equal(out.ok, true);
  assert.deepEqual(out.results, []);
  assert.match(out.message, /没有需要更新/);
  assert.deepEqual(r.ctl.downloads, []);
});

test('U3 单条失败不中断：成功的保持成功，失败项单独回报', async () => {
  const r = await rig({ ids: ['alpha', 'broken'] });
  for (const id of ['alpha', 'broken']) {
    const one = await r.market.install(id);
    assert.equal(one.ok, true, one.message);
  }
  await r.publishNew();
  r.ctl.downloads.length = 0; // 排除初装，独立检查更新阶段的请求顺序和次数。
  const out = await r.market.updateAll();
  assert.equal(out.ok, false, '有失败项时整体 ok=false');
  const byId = new Map(out.results.map((x) => [x.id, x]));
  const alpha = byId.get('alpha');
  assert.equal(alpha.ok, true, '前面的成功不能被后面的失败吞掉：' + alpha.reason + ' ' + alpha.message);
  assert.equal(byId.get('broken').ok, false);
  assert.equal(byId.get('broken').reason, 'install_failed');
  assert.match(byId.get('broken').message, /下载失败/);
  assert.equal(r.ctl.downloads.includes('alpha'), true, '失败之后仍要把剩下的跑完');
  assert.deepEqual(r.ctl.downloads, ['alpha', 'broken']);
  const body = id => fs.readFileSync(join(r.registry.pathOf(id), 'server.mjs'), 'utf8');
  assert.equal(body('alpha'), '// new\n');
  assert.equal(body('broken'), '// old\n');
});

test('U4 传 ids 时只更新选中的', async () => {
  const r = await rig();
  for (const id of ['alpha', 'beta']) await r.market.install(id);
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.updateAll(['beta']);
  assert.equal(out.ok, true, out.message);
  assert.deepEqual(ids(out), ['beta']);
  assert.deepEqual(r.ctl.downloads, ['beta']);
});

test('U5 传了不存在的 id：不误更新别的', async () => {
  const r = await rig();
  await r.market.install('alpha');
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.updateAll(['nope']);
  assert.equal(out.ok, true);
  assert.deepEqual(out.results, []);
  assert.deepEqual(r.ctl.downloads, []);
});

/* ------------------------------------------------------------------ *
 * 151：批量更新权限确认（T1–T10）+ 不兼容更新运行时预检（P1–P6）
 * ------------------------------------------------------------------ */

function manifestWith(id, extra = {}) {
  return JSON.stringify({
    api: 1, kind: 'dsh-extension', id, serverName: id,
    name: `扩展${id}`, description: '说明', transport: 'stdio',
    command: 'node', args: ['server.mjs'], ...extra,
  }, null, 2) + '\n';
}
const filesWith = (id, extra, body) => ({
  'plugin.json': manifestWith(id, extra),
  'server.mjs': `// ${body}\n`,
});

/**
 * 带 scope / tier / pin 能力的 rig：索引条目与清单同步带 extra（scope、overrides、form 等），
 * 让 list / detectUpdates 的静态预检和 installInner 的 staged 清单口径一致。
 */
async function rig2({ exts = [{ id: 'alpha' }], hostVersion = '1.4.13', extGroups = null } = {}) {
  const dir = tmpHome();
  const registry = createExtRegistry({
    dir, secrets: createExtSecrets({ dir }), clientStore: createClientStore({ dir }),
    log: { warn: () => {}, info: () => {} },
  });
  const entries = [];
  for (const spec of exts) {
    const extra = spec.extra || {};
    const tpl = join(tmpHome(), spec.id);
    writeTree(tpl, filesWith(spec.id, extra, 'old'));
    entries.push({
      id: spec.id, version: spec.version || '1.0.0', kind: 'dsh-extension',
      path: `plugins/${spec.id}`, sha256: await hashDir(tpl),
      ...(extra.scopes ? { scopes: extra.scopes } : {}),
      ...(extra.overrides ? { overrides: extra.overrides } : {}),
      ...(extra.form ? { form: extra.form } : {}),
      ...(extra.ui ? { ui: extra.ui } : {}),
      ...(spec.entry || {}),
    });
  }
  let idx = { schema: 1, repo: 'o/r', branch: 'main', plugins: entries };
  const ctl = { downloads: [], published: false, pins: {}, pinWrites: 0 };
  const market = createExtMarket({
    dir,
    registry,
    ...(extGroups ? { extGroups } : {}),
    hostVersion: () => hostVersion,
    extPatch: { render: (list) => ({ written: true, ids: list }) },
    fetchText: async () => JSON.stringify(idx),
    download: async (entry, dest) => {
      ctl.downloads.push(entry.id);
      if (ctl.published && entry.id === 'broken') throw new Error('下载失败：连接被重置');
      const spec = exts.find((x) => x.id === entry.id);
      const extra = ctl.published ? { ...(spec?.extra || {}), ...(spec?.newExtra || {}) } : (spec?.extra || {});
      writeTree(dest, filesWith(entry.id, extra, ctl.published ? 'new' : 'old'));
      return {};
    },
    pins: () => ctl.pins,
    savePins: (next) => { ctl.pinWrites += 1; ctl.pins = JSON.parse(JSON.stringify(next)); },
    log: { info: () => {}, warn: () => {} },
  });

  async function publishNew(overrides = {}) {
    ctl.published = true;
    const next = [];
    for (const e of entries) {
      const spec = exts.find((x) => x.id === e.id);
      const extra = { ...(spec?.extra || {}), ...(spec?.newExtra || {}) };
      const tpl = join(tmpHome(), e.id);
      writeTree(tpl, filesWith(e.id, extra, 'new'));
      const sha = await hashDir(tpl);
      const patch = typeof overrides[e.id] === 'function' ? overrides[e.id](e, sha, spec) : (overrides[e.id] || {});
      next.push({
        ...e, version: '2.0.0', sha256: sha,
        ...(extra.scopes ? { scopes: extra.scopes } : {}),
        ...(extra.overrides ? { overrides: extra.overrides } : {}),
        ...(extra.form ? { form: extra.form } : {}),
        ...patch,
      });
    }
    idx = { ...idx, plugins: next };
    entries.splice(0, entries.length, ...next);
  }
  function setEntry(id, patch) {
    idx = { ...idx, plugins: idx.plugins.map((e) => (e.id === id ? { ...e, ...patch } : e)) };
  }
  return { dir, registry, market, ctl, publishNew, setEntry, entries };
}

async function installAll(r, list, opts = { confirmScopes: true }) {
  for (const id of list) {
    const one = await r.market.install(id, opts);
    assert.equal(one.ok, true, `${id} 初始安装失败：${one.message}`);
  }
}

test('T1 默认不传确认：L2 行 needs_scope_confirm，其余正常更新（默认行为不变）', async () => {
  const r = await rig2({ exts: [
    { id: 'l2', extra: { scopes: ['memory:write', 'say:write'] } },
    { id: 'plain' },
  ] });
  await installAll(r, ['l2', 'plain']);
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.updateAll();
  assert.equal(out.ok, false);
  assert.deepEqual(out.results.map((x) => x.id), ['l2', 'plain']);
  const l2 = out.results.find((x) => x.id === 'l2');
  const plain = out.results.find((x) => x.id === 'plain');
  assert.equal(l2.ok, false);
  assert.equal(l2.reason, 'needs_scope_confirm');
  assert.equal(l2.skipped, undefined, 'L2 不是 L3 跳过，不该带 skipped:tier-confirm');
  assert.equal(plain.ok, true, '其余扩展照常更新');
  assert.deepEqual(r.ctl.downloads, ['l2', 'plain'], '顺序执行');
  assert.match(out.message, /更新 1 个，1 个没成功/);
});

test('T2 确认详情：批量结果行带出的字段与单条 install 的 needs_scope_confirm 一致', async () => {
  const r = await rig2({ exts: [{ id: 'l2', extra: { scopes: ['memory:write', 'say:write'] } }] });
  await installAll(r, ['l2']);
  await r.publishNew();
  const out = await r.market.updateAll();
  const row = out.results.find((x) => x.id === 'l2');
  const single = await r.market.install('l2');
  assert.equal(single.ok, false);
  assert.equal(single.reason, 'needs_scope_confirm');
  for (const k of ['scopes', 'tier', 'tierLabel', 'tierColor', 'confirm', 'risks', 'overrides', 'form']) {
    assert.ok(k in single, `单条结果缺字段 ${k}（测试前提）`);
    assert.deepEqual(row[k], single[k], `批量结果行 ${k} 应与单条一致`);
  }
  assert.equal(row.message, single.message, '提示文案也要一致');
  assert.deepEqual(row.scopes, ['say:write']);
  assert.equal(row.tier, 'L2');
  assert.equal(row.confirm, 'checkbox');
});

test('T3 带 confirmScopes:true：L2 行更新成功', async () => {
  const r = await rig2({ exts: [
    { id: 'l2', extra: { scopes: ['say:write'] } },
    { id: 'plain' },
  ] });
  await installAll(r, ['l2', 'plain']);
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.updateAll([], { confirmScopes: true });
  assert.equal(out.ok, true, out.message);
  assert.deepEqual(out.results.map((x) => x.id), ['l2', 'plain']);
  assert.ok(out.results.every((x) => x.ok === true));
  assert.deepEqual(r.ctl.downloads, ['l2', 'plain']);
  const listed = r.registry.list();
  for (const e of r.entries) {
    const mine = listed.find((x) => x.id === e.id);
    assert.equal(String(mine?.source?.sha256 || '').toLowerCase(), e.sha256, `${e.id} 应已落到新版`);
  }
});

test("T4 confirmScopes 非严格 true（'yes' 等脏值）仍视为未确认", async () => {
  const r = await rig2({ exts: [{ id: 'l2', extra: { scopes: ['say:write'] } }] });
  await installAll(r, ['l2']);
  await r.publishNew();
  for (const bad of ['yes', 'true', 1, {}, []]) {
    const out = await r.market.updateAll([], { confirmScopes: bad });
    const row = out.results.find((x) => x.id === 'l2');
    assert.equal(row?.ok, false, `confirmScopes=${JSON.stringify(bad)} 不该算确认`);
    assert.equal(row?.reason, 'needs_scope_confirm');
  }
});

test('T5 L3 不并入批量授权：默认与带 confirmScopes+confirmTier 都 skipped:tier-confirm，不下载', async () => {
  const r = await rig2({ exts: [
    { id: 'core', extra: { scopes: ['memory:write', 'say:write'], overrides: ['memory'] } },
  ] });
  await installAll(r, ['core'], { confirmScopes: true, confirmTier: 'L3' });
  await r.publishNew();
  r.ctl.downloads = [];

  const def = await r.market.updateAll();
  const rowDef = def.results.find((x) => x.id === 'core');
  assert.equal(rowDef.ok, false);
  assert.equal(rowDef.skipped, 'tier-confirm');
  assert.equal(rowDef.confirm, 'type-name');
  assert.equal(rowDef.reason, 'needs_scope_confirm', '未确认时保留 needs_scope_confirm 与确认详情');
  assert.deepEqual(rowDef.scopes, ['say:write']);
  assert.equal(rowDef.tier, 'L3');
  assert.ok(Array.isArray(rowDef.risks) && rowDef.risks.length > 0);
  assert.deepEqual(r.ctl.downloads, [], 'L3 不进批量，不能先下载');

  const forced = await r.market.updateAll([], { confirmScopes: true, confirmTier: 'L3' });
  const rowForced = forced.results.find((x) => x.id === 'core');
  assert.equal(rowForced.ok, false, '即使带正确 confirmTier，L3 也不并入批量');
  assert.equal(rowForced.skipped, 'tier-confirm');
  assert.equal(rowForced.reason, 'needs_tier_confirm');
  assert.deepEqual(r.ctl.downloads, [], '没有下载');
  const mine = r.registry.list().find((x) => x.id === 'core');
  assert.notEqual(String(mine?.source?.sha256 || '').toLowerCase(), r.entries[0].sha256, 'L3 不应被批量更新');
});

test('T6 L3 + confirmTier 缺省/错误：needs_tier_confirm，不带出敏感正文', async () => {
  const r = await rig2({ exts: [{
    id: 'core',
    extra: { scopes: ['memory:write'], overrides: ['memory'], description: 'SECRET_BODY_SHOULD_NOT_LEAK' },
  }] });
  await installAll(r, ['core'], { confirmScopes: true, confirmTier: 'L3' });
  await r.publishNew();
  for (const opts of [{ confirmScopes: true }, { confirmScopes: true, confirmTier: 'L2' }]) {
    const out = await r.market.updateAll([], opts);
    const row = out.results.find((x) => x.id === 'core');
    assert.equal(row.ok, false);
    assert.equal(row.reason, 'needs_tier_confirm');
    assert.equal(row.skipped, 'tier-confirm');
    assert.match(row.message, /L3/);
    assert.match(row.message, /核心接管/);
    assert.equal(JSON.stringify(row).includes('SECRET_BODY_SHOULD_NOT_LEAK'), false, '不得泄露清单正文');
    assert.equal(row.tier, 'L3');
    assert.equal(row.confirm, 'type-name');
  }
});

test('T7 第一条确认失败、第二条成功：不中断，顺序执行且都在 results', async () => {
  const r = await rig2({ exts: [
    { id: 'l2', extra: { scopes: ['say:write'] } },
    { id: 'plain' },
  ] });
  await installAll(r, ['l2', 'plain']);
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.updateAll();
  assert.equal(out.ok, false);
  assert.deepEqual(out.results.map((x) => x.id), ['l2', 'plain']);
  assert.equal(out.results[0].ok, false);
  assert.equal(out.results[0].reason, 'needs_scope_confirm');
  assert.equal(out.results[1].ok, true);
  assert.deepEqual(r.ctl.downloads, ['l2', 'plain']);
});

test('T8 幂等：确认成功后重跑不再下载，单条 install 回 alreadyLatest 且令牌不变', async () => {
  const r = await rig2({ exts: [{ id: 'l2', extra: { scopes: ['say:write'] } }] });
  await installAll(r, ['l2']);
  await r.publishNew();
  const first = await r.market.updateAll([], { confirmScopes: true });
  assert.equal(first.ok, true, first.message);
  r.ctl.downloads = [];
  const out = await r.market.updateAll([], { confirmScopes: true });
  assert.equal(out.ok, true);
  assert.deepEqual(out.results, []);
  assert.match(out.message, /没有需要更新/);
  assert.deepEqual(r.ctl.downloads, [], '已是最新不重复下载');
  const one = await r.market.install('l2', { confirmScopes: true });
  assert.equal(one.ok, true);
  assert.equal(one.alreadyLatest, true);
  assert.deepEqual(r.ctl.downloads, []);
});

test('T9 pin/revoked 与确认共存：pinned 仍 skipped、revoked 仍拒绝，确认参数不改变它们', async () => {
  const r = await rig2({ exts: [
    { id: 'pinned' },
    { id: 'revoked' },
    { id: 'l2', extra: { scopes: ['say:write'] } },
  ] });
  await installAll(r, ['pinned', 'revoked', 'l2']);
  assert.equal(r.market.setPin({ id: 'pinned', mode: 'pin' }).ok, true);
  await r.publishNew();
  r.setEntry('revoked', { revoked: true });
  r.ctl.downloads = [];

  const def = await r.market.updateAll();
  assert.deepEqual(r.ctl.downloads, ['l2'], '默认只尝试未固定未撤回的条目');
  const defById = new Map(def.results.map((x) => [x.id, x]));
  assert.equal(defById.get('pinned').skipped, 'pin');
  assert.equal(defById.get('revoked'), undefined, 'revoked 不进 results');
  assert.equal(defById.get('l2').reason, 'needs_scope_confirm');

  r.ctl.downloads = [];
  const out = await r.market.updateAll([], { confirmScopes: true });
  const byId = new Map(out.results.map((x) => [x.id, x]));
  assert.equal(byId.get('pinned').skipped, 'pin');
  assert.equal(byId.get('pinned').ok, true);
  assert.equal(byId.get('revoked'), undefined);
  assert.equal(byId.get('l2').ok, true);
  assert.deepEqual(r.ctl.downloads, [], '确认那一步命中包缓存，不该重下；更不能下载 pinned/revoked');
});

test('T10 host quick op：extensions.market.updateAll 透传 confirmScopes 严格布尔与 confirmTier', () => {
  for (const rel of ['../ts-src/host.ts', '../src/host.js']) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    const i = src.indexOf("case 'extensions.market.updateAll'");
    assert.ok(i > 0, `${rel} 找不到 updateAll case`);
    const end = src.indexOf("case 'extensions.market.revoke'", i);
    const block = src.slice(i, end > i ? end : i + 1200);
    assert.ok(block.includes('arg?.ids'), `${rel} 仍要透传 ids`);
    assert.match(block, /confirmScopes:\s*arg\?\.confirmScopes\s*===\s*true/, `${rel} confirmScopes 必须严格 === true`);
    assert.match(block, /arg\?\.confirmTier\s*!==\s*undefined/, `${rel} confirmTier 仅显式提供时透传`);
    assert.match(block, /confirmTier:\s*arg\.confirmTier/, `${rel} confirmTier 值要透传`);
    assert.match(block, /send\(res,\s*200,\s*r\)/, `${rel} 仍一律 200`);
  }
});

test('W1 008 批量更新透传 warnings：ok:true 带 warnings 仍算成功、不改旧字段', async () => {
  const r = await rig2({
    exts: [{ id: 'alpha' }],
    extGroups: { add: () => { throw new Error('权限组写入失败'); } },
  });
  await installAll(r, ['alpha']);
  await r.publishNew();
  const out = await r.market.updateAll();
  assert.equal(out.ok, true, '有 warnings 不改变整体成功计数/结果');
  assert.match(out.message, /已更新 1 个扩展/);
  const row = out.results.find((x) => x.id === 'alpha');
  assert.equal(row.ok, true);
  assert.equal(row.reason, '', '旧字段 reason 语义不变');
  assert.equal(row.skipped, undefined, '旧字段 skipped 语义不变');
  assert.ok(Array.isArray(row.warnings) && row.warnings.length === 1, 'warnings 必须透传到批量结果行');
  assert.match(row.warnings[0], /权限组初始化失败/);
  assert.match(row.message, /已安装，但有 1 项没接上/);
});

test('W2 008 批量更新无 warnings：结果行不出现可选 warnings 字段（旧形状不变）', async () => {
  const r = await rig2({ exts: [{ id: 'alpha' }] });
  await installAll(r, ['alpha']);
  await r.publishNew();
  const out = await r.market.updateAll();
  const row = out.results.find((x) => x.id === 'alpha');
  assert.equal(row.ok, true);
  assert.equal('warnings' in row, false, '没有警告时不要凭空带空数组');
});

test('P1 预检：索引声明未知 scope → list updateAvailable=false 且 detectUpdates 不放进 rows', async () => {
  const r = await rig2({ exts: [{
    id: 'future',
    extra: { scopes: ['memory:write'] },
    newExtra: { scopes: ['memory:write', 'future:write'] },
  }] });
  await installAll(r, ['future']);
  await r.publishNew();
  const listed = await r.market.list({ refresh: true });
  const row = listed.rows.find((x) => x.id === 'future');
  assert.equal(row.updateAvailable, false, '未知 scope 的更新不该摆出来');
  assert.equal(row.canUpdate, false);
  assert.match(row.incompatible, /future:write/, '要明确缺失项');
  assert.match(row.incompatible, /请升级 dsh-roost/);
  const scan = await r.market.detectUpdates();
  assert.deepEqual(scan.rows, [], '不兼容行不进 rows');
  assert.equal((scan.incompatible || []).some((x) => x.id === 'future'), true);
  assert.match(scan.incompatible[0].reason, /future:write/);
});

test('P2 预检：已知 scope 行不变；unknownScopesOf 复用 EXT_ALLOWED_SCOPES 判据', async () => {
  const extRegistry = await import('../src/ext-registry.js');
  assert.equal(typeof extRegistry.unknownScopesOf, 'function', 'ext-registry 要导出 unknownScopesOf');
  assert.deepEqual(extRegistry.unknownScopesOf({ scopes: ['say:write', 'nope:x'] }), ['nope:x']);
  assert.deepEqual(extRegistry.unknownScopesOf({ scopes: ['say:write', 'subscriptions:write'] }), []);
  assert.deepEqual(extRegistry.unknownScopesOf({}), []);

  const r = await rig2({ exts: [{ id: 'ok', extra: { scopes: ['say:write'] } }] });
  await installAll(r, ['ok']);
  await r.publishNew();
  const listed = await r.market.list({ refresh: true });
  const row = listed.rows.find((x) => x.id === 'ok');
  assert.equal(row.updateAvailable, true);
  assert.equal(row.canUpdate, true);
  assert.ok(!row.incompatible, '兼容行不该有 incompatible 原因');
  const scan = await r.market.detectUpdates();
  assert.deepEqual(scan.rows.map((x) => x.id), ['ok']);
  assert.deepEqual(scan.incompatible || [], []);
});

test('P3 预检：minHost 不满足 → updateAvailable=false；满足则正常', async () => {
  const make = async (hostVersion) => {
    const r = await rig2({ hostVersion, exts: [{ id: 'v2', extra: { scopes: ['memory:write'] } }] });
    await installAll(r, ['v2']);
    await r.publishNew({
      v2: (e, sha) => ({
        version: '2.0.0',
        versions: [{ version: '2.0.0', path: e.path, sha256: sha, minHost: '99.0.0' }],
      }),
    });
    return r;
  };
  const old = await make('1.4.13');
  const listed = await old.market.list({ refresh: true });
  const row = listed.rows.find((x) => x.id === 'v2');
  assert.equal(row.updateAvailable, false);
  assert.equal(row.versions[0].compatible, false);
  assert.match(row.incompatible, /99\.0\.0/);
  assert.match(row.incompatible, /请升级 dsh-roost/);
  const scan = await old.market.detectUpdates();
  assert.deepEqual(scan.rows, []);
  assert.equal((scan.incompatible || []).some((x) => x.id === 'v2'), true);

  const neu = await make('100.0.0');
  const listed2 = await neu.market.list({ refresh: true });
  const row2 = listed2.rows.find((x) => x.id === 'v2');
  assert.equal(row2.updateAvailable, true);
  assert.ok(!row2.incompatible);
  assert.deepEqual((await neu.market.detectUpdates()).rows.map((x) => x.id), ['v2']);
});

test('P4 预检：pin / revoked 叠加顺序不变（revoked > pin > incompatible）', async () => {
  const r = await rig2({ exts: [
    { id: 'pinbad', extra: { scopes: ['memory:write'] }, newExtra: { scopes: ['memory:write', 'future:write'] } },
    { id: 'revbad', extra: { scopes: ['memory:write'] }, newExtra: { scopes: ['memory:write', 'future:write'] } },
  ] });
  await installAll(r, ['pinbad', 'revbad']);
  assert.equal(r.market.setPin({ id: 'pinbad', mode: 'pin' }).ok, true);
  await r.publishNew();
  r.setEntry('revbad', { revoked: true });
  const scan = await r.market.detectUpdates();
  assert.deepEqual(scan.rows, []);
  assert.deepEqual(scan.pinned.map((x) => x.id), ['pinbad']);
  assert.deepEqual(scan.revoked, ['revbad']);
  assert.deepEqual(scan.incompatible || [], [], 'pin/revoked 优先命中，不再落到 incompatible');
  const listed = await r.market.list({ refresh: true });
  const pinRow = listed.rows.find((x) => x.id === 'pinbad');
  const revRow = listed.rows.find((x) => x.id === 'revbad');
  assert.equal(pinRow.pinned, true);
  assert.equal(pinRow.updateAvailable, false);
  assert.equal(pinRow.canUpdate, false);
  assert.equal(revRow.revoked, true);
  assert.equal(revRow.updateAvailable, false);
  r.ctl.downloads = [];
  const out = await r.market.updateAll([], { confirmScopes: true });
  assert.equal(out.results.some((x) => x.id === 'pinbad' && x.skipped === 'pin'), true);
  assert.equal(out.results.some((x) => x.id === 'revbad'), false);
  assert.deepEqual(r.ctl.downloads, []);
});

test('P5 预检：updateAll 不尝试不兼容行（默认与显式 ids 都不下载）', async () => {
  const r = await rig2({ exts: [
    { id: 'ok' },
    { id: 'future', extra: { scopes: ['memory:write'] }, newExtra: { scopes: ['memory:write', 'future:write'] } },
  ] });
  await installAll(r, ['ok', 'future']);
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.updateAll([], { confirmScopes: true });
  assert.equal(out.ok, true, out.message);
  assert.deepEqual(out.results.map((x) => x.id), ['ok'], '不兼容行不进入批量目标');
  assert.deepEqual(r.ctl.downloads, ['ok']);
  r.ctl.downloads = [];
  const explicit = await r.market.updateAll(['future'], { confirmScopes: true });
  assert.deepEqual(explicit.results, []);
  assert.deepEqual(r.ctl.downloads, []);
  const mine = r.registry.list().find((x) => x.id === 'future');
  assert.notEqual(String(mine?.source?.sha256 || '').toLowerCase(), r.entries.find((e) => e.id === 'future').sha256);
});

test('P6 预检文案：含具体缺失项但不泄露清单正文', async () => {
  const r = await rig2({ exts: [{
    id: 'leak',
    extra: { scopes: ['memory:write'], description: 'SECRET_BODY_SHOULD_NOT_LEAK' },
    newExtra: { scopes: ['memory:write', 'secret:write'], description: 'SECRET_BODY_SHOULD_NOT_LEAK' },
  }] });
  await installAll(r, ['leak']);
  await r.publishNew();
  const listed = await r.market.list({ refresh: true });
  const row = listed.rows.find((x) => x.id === 'leak');
  assert.match(row.incompatible, /secret:write/);
  assert.match(row.incompatible, /请升级 dsh-roost/);
  assert.equal(String(row.incompatible).includes('SECRET_BODY_SHOULD_NOT_LEAK'), false);
  const scan = await r.market.detectUpdates();
  const inc = (scan.incompatible || []).find((x) => x.id === 'leak');
  assert.ok(inc);
  assert.match(inc.reason, /secret:write/);
  assert.equal(String(inc.reason).includes('SECRET_BODY_SHOULD_NOT_LEAK'), false);
});

/* ------------------------------------------------------------------ *
 * 151 前端：聚合确认弹窗 / 确认重发一次 / 取消不发 / L3 逐条入口 / 无确认不弹窗
 * ------------------------------------------------------------------ */

function makeInteractiveReact() {
  const hooks = [];
  let cursor = 0;
  let dirty = false;
  let pending = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  return {
    reset() { hooks.length = 0; cursor = 0; dirty = false; pending = []; },
    clearDirty() { dirty = false; },
    markDirty() { dirty = true; },
    get dirty() { return dirty; },
    beginRender() { cursor = 0; },
    takePending() { const p = pending; pending = []; return p; },
    async runEffect(k) { return hooks[k].fn(); },
    React: {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      useState: (init) => {
        const k = cursor++;
        if (!(k in hooks)) hooks[k] = { v: typeof init === 'function' ? init() : init };
        const slot = hooks[k];
        return [slot.v, (next) => {
          const val = typeof next === 'function' ? next(slot.v) : next;
          if (!Object.is(val, slot.v)) { slot.v = val; dirty = true; }
        }];
      },
      useEffect: (fn, deps) => {
        const k = cursor++;
        const prev = hooks[k];
        if (!prev || !same(deps, prev.deps)) { hooks[k] = { deps, fn }; pending.push(k); }
      },
      useCallback: (fn, deps) => {
        const k = cursor++;
        const prev = hooks[k];
        if (prev && same(deps, prev.deps)) return prev.fn;
        hooks[k] = { deps, fn };
        return fn;
      },
      useRef: (v) => {
        const k = cursor++;
        if (!(k in hooks)) hooks[k] = { current: v };
        return hooks[k];
      },
      Fragment: 'fragment',
    },
  };
}

function loadClientForTest(react) {
  const src = fs.readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  let mod = null;
  const win = {
    __ModuleLoader__: {
      load: (cfg) => { mod = cfg.factory((name) => (name === 'react' ? react : {})); },
    },
  };
  // eslint-disable-next-line no-new-func
  new Function('window', src)(win);
  return mod;
}

async function renderSettled(rt, fn, waitMs = 0) {
  let tree = null;
  let waited = false;
  for (let i = 0; i < 40; i++) {
    rt.clearDirty();
    rt.beginRender();
    tree = fn();
    for (const k of rt.takePending()) {
      try { await rt.runEffect(k); } catch { /* 测试只看最终状态 */ }
    }
    await new Promise((r) => setTimeout(r, 0));
    if (!waited && waitMs) {
      waited = true;
      await new Promise((r) => setTimeout(r, waitMs));
      rt.markDirty();
    }
    if (!rt.dirty && (waited || !waitMs)) break;
  }
  return tree;
}

function rawFind(node, pred, seen = new Set()) {
  if (node == null || typeof node !== 'object') return null;
  if (seen.has(node)) return null;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const n of node) {
      const r = rawFind(n, pred, seen);
      if (r) return r;
    }
    return null;
  }
  if (pred(node)) return node;
  for (const [k, v] of Object.entries(node.props || {})) {
    if (k === 'children') continue;
    if (v && typeof v === 'object') {
      const r = rawFind(v, pred, seen);
      if (r) return r;
    }
  }
  return rawFind(node.props?.children, pred, seen);
}
const isType = (name) => (n) => typeof n.type === 'function' && n.type.name === name;
function rawTextOf(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(rawTextOf).join('');
  return rawTextOf(node.props?.children);
}

function baseMarketRow(id, name, extra = {}) {
  return {
    id, name, description: '', version: '2.0.0', installedVersion: '1.0.0', versions: [],
    sha256: '', path: '', transport: 'stdio', author: '', tags: [], category: '其它',
    commands: [], runtime: '', verified: '', installed: true, foreign: false,
    updateAvailable: true, revoked: false, label: '', pinned: false, pinnedVersion: '',
    pinDrift: false, canUpdate: true, sourceKind: 'market',
    tier: 'L2', tierLabel: '敏感', tierColor: 'orange', tierSummary: '',
    risks: [], scopes: [], overrides: [], form: 'mcp', formLabel: '外部 MCP',
    ...extra,
  };
}

async function mountExtBlock({ marketRows = [], handler = null } = {}) {
  const rt = makeInteractiveReact();
  const mod = loadClientForTest(rt.React);
  assert.equal(typeof mod.ExtSettingsBlock, 'function', 'client 需导出 ExtSettingsBlock 供交互测试');
  const calls = [];
  const toasts = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    let body = null;
    try { body = init?.body ? JSON.parse(init.body) : null; } catch { /* 忽略 */ }
    calls.push({ url: u, body });
    const path = u.replace(/^https?:\/\/[^/]+/, '');
    let out = { ok: true };
    if (path.endsWith('/quick')) {
      const op = body?.op;
      if (op === 'extensions.get') out = { ok: true, rows: [] };
      else if (op === 'extensions.market.source') out = { ok: true, source: 'github' };
      else if (op === 'extensions.market.list') out = { ok: true, rows: marketRows, total: marketRows.length, facets: { categories: [], tags: [] } };
      else if (op === 'extensions.market.progress') out = { ok: true, phase: 'idle' };
      else if (typeof handler === 'function') {
        const custom = handler({ op, arg: body?.arg || {}, body });
        if (custom !== undefined) out = custom;
      }
    } else if (path.includes('/config')) {
      out = { ok: true, config: { extensions: {} } };
    } else if (path.includes('/status')) {
      out = { ok: true };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(out) };
  };
  const renderFn = () => mod.ExtSettingsBlock({
    toast: (m) => toasts.push(String(m)),
    part: 'market',
    reloadExtPages: async () => {},
  });
  const tree = await renderSettled(rt, renderFn, 350);
  const render = () => renderSettled(rt, renderFn, 0);
  const restore = () => { globalThis.fetch = prevFetch; };
  return { rt, mod, calls, toasts, tree, render, restore };
}

const updateAllCalls = (calls) => calls.filter((c) => c.body?.op === 'extensions.market.updateAll');
const confirmCalls = (calls) => updateAllCalls(calls).filter((c) => c.body?.arg?.confirmScopes === true);
const installCalls = (calls) => calls.filter((c) => c.body?.op === 'extensions.market.install');
const installConfirmCalls = (calls) => installCalls(calls).filter((c) => c.body?.arg?.confirmScopes === true);

test('T11 前端聚合弹窗：列出扩展名、scope 中文名与 risks 文本', async () => {
  const needRow = {
    id: 'bili', name: '刷 B 站', ok: false, reason: 'needs_scope_confirm',
    scopes: ['subscriptions:write'], tier: 'L2', tierLabel: '敏感', tierColor: 'orange',
    confirm: 'checkbox', risks: [{ level: 2, text: '能往订阅会话投递播报' }],
    message: '扩展「刷 B 站」权限等级 L2（敏感）',
  };
  const env = await mountExtBlock({
    marketRows: [baseMarketRow('bili', '刷 B 站')],
    handler: ({ op, arg }) => {
      if (op === 'extensions.market.updateAll') {
        return arg.confirmScopes === true
          ? { ok: true, results: [{ id: 'bili', name: '刷 B 站', ok: true, message: '已安装' }], message: '已更新 1 个扩展' }
          : { ok: false, results: [needRow], message: '更新 0 个，1 个没成功' };
      }
      return undefined;
    },
  });
  try {
    const link = rawFind(env.tree, (n) => typeof n.props?.label === 'string' && n.props.label.startsWith('全部更新'));
    assert.ok(link, '市场页应有「全部更新」入口');
    await link.props.onConfirm();
    const tree = await env.render();
    const modal = rawFind(tree, (n) => isType('ConfirmModal')(n) && String(n.props?.title || '').includes('批量更新权限确认'));
    assert.ok(modal, '收到 needs_scope_confirm 应弹出聚合确认框');
    const msg = String(modal.props?.message || '');
    assert.ok(msg.includes('刷 B 站'), '弹窗要列出扩展名');
    assert.ok(msg.includes('subscriptions:write（投递订阅播报）'), 'scope 要带中文名');
    assert.ok(msg.includes('能往订阅会话投递播报'), '弹窗要展示 risks 文本');
    assert.equal(confirmCalls(env.calls).length, 0, '确认前不得发任何带 confirmScopes:true 的请求');
  } finally { env.restore(); }
});

test('T12 前端确认后重发：带 confirmScopes:true 恰好一次', async () => {
  const needRow = {
    id: 'bili', name: '刷 B 站', ok: false, reason: 'needs_scope_confirm',
    scopes: ['subscriptions:write'], tier: 'L2', tierLabel: '敏感', tierColor: 'orange',
    confirm: 'checkbox', risks: [{ level: 2, text: '能往订阅会话投递播报' }],
    message: '扩展「刷 B 站」权限等级 L2（敏感）',
  };
  const env = await mountExtBlock({
    marketRows: [baseMarketRow('bili', '刷 B 站')],
    handler: ({ op, arg }) => {
      if (op === 'extensions.market.updateAll') {
        return arg.confirmScopes === true
          ? { ok: true, results: [{ id: 'bili', name: '刷 B 站', ok: true, message: '已安装' }], message: '已更新 1 个扩展' }
          : { ok: false, results: [needRow], message: '更新 0 个，1 个没成功' };
      }
      return undefined;
    },
  });
  try {
    const link = rawFind(env.tree, (n) => typeof n.props?.label === 'string' && n.props.label.startsWith('全部更新'));
    await link.props.onConfirm();
    let tree = await env.render();
    const modal = rawFind(tree, (n) => isType('ConfirmModal')(n) && String(n.props?.title || '').includes('批量更新权限确认'));
    assert.ok(modal);
    await modal.props.onConfirm();
    tree = await env.render();
    assert.equal(confirmCalls(env.calls).length, 1, '确认后只能发一次带 confirmScopes:true 的请求');
    assert.equal(updateAllCalls(env.calls).length, 2, '初始一次 + 确认一次');
    const modalAfter = rawFind(tree, (n) => isType('ConfirmModal')(n) && String(n.props?.title || '').includes('批量更新权限确认'));
    assert.equal(modalAfter, null, '确认后弹窗应关闭');
  } finally { env.restore(); }
});

test('T13 前端取消：不发任何带 confirmScopes:true 的请求，原结果保留', async () => {
  const needRow = {
    id: 'bili', name: '刷 B 站', ok: false, reason: 'needs_scope_confirm',
    scopes: ['subscriptions:write'], tier: 'L2', tierLabel: '敏感', tierColor: 'orange',
    confirm: 'checkbox', risks: [{ level: 2, text: '能往订阅会话投递播报' }],
    message: '扩展「刷 B 站」权限等级 L2（敏感）',
  };
  const env = await mountExtBlock({
    marketRows: [baseMarketRow('bili', '刷 B 站')],
    handler: ({ op, arg }) => {
      if (op === 'extensions.market.updateAll') {
        return arg.confirmScopes === true
          ? { ok: true, results: [], message: '不该走到这里' }
          : { ok: false, results: [needRow], message: '更新 0 个，1 个没成功' };
      }
      return undefined;
    },
  });
  try {
    const link = rawFind(env.tree, (n) => typeof n.props?.label === 'string' && n.props.label.startsWith('全部更新'));
    await link.props.onConfirm();
    let tree = await env.render();
    const modal = rawFind(tree, (n) => isType('ConfirmModal')(n) && String(n.props?.title || '').includes('批量更新权限确认'));
    assert.ok(modal);
    modal.props.onClose();
    tree = await env.render();
    assert.equal(confirmCalls(env.calls).length, 0, '取消绝不能发 confirmScopes:true');
    assert.equal(updateAllCalls(env.calls).length, 1, '只发了最初那一次');
    assert.ok(env.toasts.some((t) => /取消/.test(t)), '取消要有提示');
    const text = rawTextOf(tree);
    assert.ok(text.includes('需权限确认'), '取消后原批量结果仍保留在结果区（008 归类文案）');
  } finally { env.restore(); }
});

test('T14 前端 L3 逐条入口：不并入批量确认，点「单独确认」走 type-name 须输入扩展 id', async () => {
  const tierRow = {
    id: 'core', name: '核心扩展', ok: false, reason: 'needs_tier_confirm', skipped: 'tier-confirm',
    scopes: ['core:write'], tier: 'L3', tierLabel: '核心接管', tierColor: 'red',
    confirm: 'type-name', risks: [{ level: 3, text: '将接管内置记忆' }],
    message: '扩展「core」是 L3（核心接管）等级，需要明确确认后才能安装。',
  };
  const env = await mountExtBlock({
    marketRows: [baseMarketRow('core', '核心扩展', { updateAvailable: true, installed: true })],
    handler: ({ op, arg }) => {
      if (op === 'extensions.market.updateAll') {
        return { ok: false, results: [tierRow], message: '更新 0 个，1 个没成功' };
      }
      if (op === 'extensions.market.install') {
        if (arg.confirmScopes === true) {
          return { ok: true, id: 'core', message: '已安装，下一条消息生效' };
        }
        return {
          ok: false, reason: 'needs_scope_confirm', scopes: ['core:write'],
          tier: 'L3', tierLabel: '核心接管', tierColor: 'red', confirm: 'type-name',
          risks: [{ level: 3, text: '将接管内置记忆' }],
          message: '扩展「核心扩展」权限等级 L3（核心接管）：会关闭或接管程序内置功能。',
        };
      }
      return undefined;
    },
  });
  try {
    const link = rawFind(env.tree, (n) => typeof n.props?.label === 'string' && n.props.label.startsWith('全部更新'));
    assert.ok(link, 'market row has updateAvailable false → 仍用显式触发测试 L3 行');
    await link.props.onConfirm();
    let tree = await env.render();
    const batchModal = rawFind(tree, (n) => isType('ConfirmModal')(n) && String(n.props?.title || '').includes('批量更新权限确认'));
    assert.equal(batchModal, null, 'L3 行不能并进批量确认弹窗');
    const btn = rawFind(tree, (n) => n.type === 'button' && rawTextOf(n).includes('单独确认'));
    assert.ok(btn, 'L3 行要给出逐条「单独确认」入口');
    await btn.props.onClick();
    tree = await env.render();
    const askModal = rawFind(tree, (n) => isType('ConfirmModal')(n) && String(n.props?.title || '').includes('扩展权限'));
    assert.ok(askModal, '点单独确认要走单条 type-name 弹窗');
    assert.ok(String(askModal.props?.title || '').includes('L3'), '标题要标明 L3');
    const input = rawFind(askModal, (n) => n.type === 'input' && n.props?.placeholder === 'core');
    assert.ok(input, 'L3 要输入扩展 id 才能确认');
    assert.equal(installConfirmCalls(env.calls).length, 0, 'L3 未输入 id 前绝不能带 confirmScopes:true');
    await askModal.props.onConfirm();
    tree = await env.render();
    assert.equal(installConfirmCalls(env.calls).length, 0, '没打对 id 不发请求');
    const input2 = rawFind(tree, (n) => n.type === 'input' && n.props?.placeholder === 'core');
    assert.ok(input2, '输入框还在');
    input2.props.onChange({ target: { value: 'core' } });
    tree = await env.render();
    const ask2 = rawFind(tree, (n) => isType('ConfirmModal')(n) && String(n.props?.title || '').includes('扩展权限'));
    await ask2.props.onConfirm();
    tree = await env.render();
    const confirmed = installConfirmCalls(env.calls);
    assert.equal(confirmed.length, 1, '输入正确 id 后才发一次 confirmScopes:true');
    assert.equal(confirmed[0].body.arg.confirmTier, 'L3');
  } finally { env.restore(); }
});

test('T15 前端无确认需求：不弹窗，保留「已更新 N 个」提示', async () => {
  const env = await mountExtBlock({
    marketRows: [baseMarketRow('a', '甲'), baseMarketRow('b', '乙')],
    handler: ({ op }) => {
      if (op === 'extensions.market.updateAll') {
        return { ok: true, results: [{ id: 'a', ok: true }, { id: 'b', ok: true }], message: '已更新 2 个扩展' };
      }
      return undefined;
    },
  });
  try {
    const link = rawFind(env.tree, (n) => typeof n.props?.label === 'string' && n.props.label.startsWith('全部更新'));
    await link.props.onConfirm();
    const tree = await env.render();
    const modal = rawFind(tree, (n) => isType('ConfirmModal')(n));
    assert.equal(modal, null, '没有确认需求不该弹窗');
    assert.ok(env.toasts.some((t) => t.includes('已更新 2 个扩展')), '保留原「已更新 N 个」提示');
    assert.equal(confirmCalls(env.calls).length, 0);
  } finally { env.restore(); }
});

test('P7 前端不兼容提示：市场行展示 incompatible 文案且不显示「有更新」', async () => {
  const env = await mountExtBlock({
    marketRows: [baseMarketRow('bili', '刷 B 站', {
      updateAvailable: false, canUpdate: false,
      incompatible: '此版本需要宿主支持 subscriptions:write，请升级 dsh-roost',
    })],
    handler: () => undefined,
  });
  try {
    const text = rawTextOf(env.tree);
    assert.ok(text.includes('不兼容：此版本需要宿主支持 subscriptions:write'), '市场行要显示不兼容原因');
    assert.equal(text.includes('· 有更新'), false, '不兼容行不该标「有更新」');
  } finally { env.restore(); }
});

test('T16 前端 toast 不计 skipped：pin 行不算「已更新 N 个」', async () => {
  const env = await mountExtBlock({
    marketRows: [baseMarketRow('a', '甲'), baseMarketRow('b', '乙')],
    handler: ({ op }) => {
      if (op === 'extensions.market.updateAll') {
        return {
          ok: true,
          results: [
            { id: 'a', ok: true },
            { id: 'b', ok: true, skipped: 'pin', reason: 'pinned-hold' },
          ],
          skipped: 1,
          message: '已更新 1 个扩展（跳过 1 个已固定版本（不自动更新））',
        };
      }
      return undefined;
    },
  });
  try {
    const link = rawFind(env.tree, (n) => typeof n.props?.label === 'string' && n.props.label.startsWith('全部更新'));
    await link.props.onConfirm();
    await env.render();
    assert.ok(env.toasts.some((t) => t.includes('已更新 1 个扩展')), `toast 只计真正更新行：${JSON.stringify(env.toasts)}`);
    assert.equal(env.toasts.some((t) => t.includes('已更新 2 个扩展')), false, 'skipped 行不得计入 N');
  } finally { env.restore(); }
});
