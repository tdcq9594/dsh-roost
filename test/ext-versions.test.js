/**
 * U50 批 1：扩展市场多版本纯逻辑（`src/ext-versions.js`）。
 *
 * 覆盖 087 §6.1：旧索引单版本兼容 / 多版本排序与默认最新 / 显式旧版切 path
 * 与哈希 / 去重 / 缺哈希忽略 / 非法条目不抛 / minHost / versionChoices 标记 /
 * 版本级撤回 / 降级标记 / version_invalid / 不改入参。
 *
 * 跑法：`node --test test/ext-versions.test.js`
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeVersions, versionChoices, resolveVersionEntry,
} from '../src/ext-versions.js';

const sha = (c) => c.repeat(64);

const oldEntry = {
  id: 'bili', kind: 'dsh-extension', name: 'B站',
  version: '1.2.0', path: 'plugins/bili',
  sha256: sha('a'), sha256_v2: sha('b'),
};

const multiEntry = {
  id: 'bili', kind: 'dsh-extension', name: 'B站',
  version: '2.0', path: 'plugins/bili',
  sha256: sha('c'), sha256_v2: sha('d'),
  versions: [
    { version: '1.0', path: 'archive/bili/1.0', sha256: sha('1'), sha256_v2: sha('2'), releasedAt: '2026-11-01' },
    { version: '2.0', path: 'plugins/bili', sha256: sha('c'), sha256_v2: sha('d'), releasedAt: '2026-12-01' },
    { version: '1.5', path: 'archive/bili/1.5', sha256: sha('3'), minHost: '1.4.10', releasedAt: '2026-11-15' },
  ],
};

test('P1 旧索引无 versions → 单版本列表（顶层四字段即唯一版本）', () => {
  const r = normalizeVersions(oldEntry);
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
  assert.equal(r.versions.length, 1);
  assert.deepEqual(r.versions[0], {
    version: '1.2.0', path: 'plugins/bili', sha256: sha('a'), sha256_v2: sha('b'),
  });
});

test('P2 旧索引默认解析：version 缺省/空串 → view === entry（旧路径零变化）', () => {
  for (const v of [undefined, null, '']) {
    const r = resolveVersionEntry(oldEntry, v);
    assert.equal(r.ok, true);
    assert.equal(r.view, oldEntry, '默认必须原样返回 entry 引用');
    assert.equal(r.version, '1.2.0');
    assert.equal(r.downgrade, undefined);
  }
});

test('P3 旧索引显式其他版本 → version_not_found + available 带顶层版本', () => {
  const r = resolveVersionEntry(oldEntry, '1.0.0');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'version_not_found');
  assert.deepEqual(r.available, ['1.2.0']);
  assert.match(r.message, /1\.0\.0/);
  assert.match(r.message, /1\.2\.0/);
});

test('P4 旧索引显式顶层版本 → 命中成功且字段一致', () => {
  const r = resolveVersionEntry(oldEntry, '1.2.0');
  assert.equal(r.ok, true);
  assert.equal(r.version, '1.2.0');
  assert.equal(r.view.version, '1.2.0');
  assert.equal(r.view.path, 'plugins/bili');
  assert.equal(r.view.sha256, sha('a'));
  assert.equal(r.view.sha256_v2, sha('b'));
});

test('P5 多版本 normalize：升序输入排成降序，可选字段保留', () => {
  const r = normalizeVersions(multiEntry);
  assert.equal(r.ok, true);
  assert.deepEqual(r.versions.map((v) => v.version), ['2.0', '1.5', '1.0']);
  const mid = r.versions.find((v) => v.version === '1.5');
  assert.equal(mid.path, 'archive/bili/1.5');
  assert.equal(mid.minHost, '1.4.10');
  assert.equal(mid.releasedAt, '2026-11-15');
});

test('P6 多版本默认解析取顶层最新，view === entry', () => {
  const r = resolveVersionEntry(multiEntry, undefined);
  assert.equal(r.ok, true);
  assert.equal(r.view, multiEntry);
  assert.equal(r.version, '2.0');
});

test('P7 多版本显式旧版：view.path 切到 archive 目录、哈希切到该版本', () => {
  const r = resolveVersionEntry(multiEntry, '1.0');
  assert.equal(r.ok, true);
  assert.equal(r.version, '1.0');
  assert.equal(r.view.version, '1.0');
  assert.equal(r.view.path, 'archive/bili/1.0', 'path 必须切到 versions[] 项的归档目录');
  assert.equal(r.view.sha256, sha('1'));
  assert.equal(r.view.sha256_v2, sha('2'));
  assert.equal(r.view.id, 'bili', '其它顶层字段保留');
  assert.notEqual(r.view, multiEntry, '显式版本返回新视图，不改原条目');
});

test('P8 显式版本项没有 sha256_v2 时不继承顶层 sha256_v2', () => {
  const e = {
    ...multiEntry,
    versions: [
      { version: '1.0', path: 'archive/bili/1.0', sha256: sha('1') },
      { version: '2.0', path: 'plugins/bili', sha256: sha('c'), sha256_v2: sha('d') },
    ],
  };
  const r = resolveVersionEntry(e, '1.0');
  assert.equal(r.ok, true);
  assert.equal(r.view.sha256_v2, undefined);
});

test('P9 重复版本去重：保留先出现项；后出现项与顶层一致时改留顶层项', () => {
  const dup = {
    ...multiEntry,
    versions: [
      { version: '1.0', path: 'archive/bili/1.0-a', sha256: sha('1') },
      { version: '1.0', path: 'archive/bili/1.0-b', sha256: sha('4') },
      { version: '2.0', path: 'plugins/old', sha256: sha('5') },
      { version: '2.0', path: 'plugins/bili', sha256: sha('c'), sha256_v2: sha('d') },
    ],
  };
  const r = normalizeVersions(dup);
  assert.equal(r.ok, true);
  assert.equal(r.versions.length, 2);
  assert.equal(r.versions.find((v) => v.version === '1.0').path, 'archive/bili/1.0-a', '先出现项保留');
  assert.equal(r.versions.find((v) => v.version === '2.0').path, 'plugins/bili', '与顶层一致的项优先');
  assert.ok(r.errors.some((x) => /重复/.test(x)));
});

test('P10 缺 sha256 / 非法 sha256 的版本项被忽略并写 errors；全非法 → ok:false', () => {
  const e = {
    ...multiEntry,
    versions: [
      { version: '1.0', path: 'archive/bili/1.0', sha256: 'not-a-sha' },
      { version: '1.5', path: 'archive/bili/1.5' },
      { version: '2.0', path: 'plugins/bili', sha256: sha('c') },
    ],
  };
  const r = normalizeVersions(e);
  assert.equal(r.ok, true);
  assert.deepEqual(r.versions.map((v) => v.version), ['2.0']);
  assert.equal(r.errors.length, 2);
  assert.ok(r.errors.some((x) => /sha256/.test(x)));

  const bad = normalizeVersions({ ...e, versions: [{ version: '1.0', path: 'x', sha256: '' }] });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.versions, []);
  assert.ok(bad.errors.length >= 1);
});

test('P11 非法条目不抛：非对象 / versions 非数组 / 元素非对象 / versions 为空', () => {
  assert.doesNotThrow(() => normalizeVersions(null));
  assert.doesNotThrow(() => normalizeVersions('bili'));
  assert.doesNotThrow(() => normalizeVersions({ id: 'x', version: '1.0', path: 'p', sha256: sha('a'), versions: 'nope' }));
  assert.doesNotThrow(() => versionChoices(null));
  assert.doesNotThrow(() => resolveVersionEntry(null, '1.0'));

  const nonObj = normalizeVersions(null);
  assert.equal(nonObj.ok, false);
  assert.deepEqual(nonObj.versions, []);

  const nonArr = normalizeVersions({
    id: 'x', version: '1.0', path: 'p', sha256: sha('a'), versions: 'nope',
  });
  assert.equal(nonArr.ok, true);
  assert.equal(nonArr.versions.length, 1, 'versions 非法按单版本兼容处理');
  assert.ok(nonArr.errors.some((x) => /versions/.test(x)));

  const mixed = normalizeVersions({
    ...multiEntry,
    versions: [null, 42, { version: '1.0', path: 'archive/bili/1.0', sha256: sha('1') }],
  });
  assert.equal(mixed.ok, true);
  assert.deepEqual(mixed.versions.map((v) => v.version), ['1.0']);
  assert.equal(mixed.errors.length, 2);
});

test('P12 minHost：宿主够 → 通过；不够 → host_too_old(need/have)；未传 hostVersion 跳过', () => {
  const ok = resolveVersionEntry(multiEntry, '1.5', { hostVersion: '1.4.10' });
  assert.equal(ok.ok, true);
  assert.equal(ok.view.version, '1.5');

  const tooOld = resolveVersionEntry(multiEntry, '1.5', { hostVersion: '1.4.9' });
  assert.equal(tooOld.ok, false);
  assert.equal(tooOld.reason, 'host_too_old');
  assert.equal(tooOld.need, '1.4.10');
  assert.equal(tooOld.have, '1.4.9');
  assert.match(tooOld.message, /1\.4\.10/);

  const skipped = resolveVersionEntry(multiEntry, '1.5', {});
  assert.equal(skipped.ok, true, '未传 hostVersion 不做 minHost 检查');
  const empty = resolveVersionEntry(multiEntry, '1.5', { hostVersion: '' });
  assert.equal(empty.ok, true, '空串同样跳过');
});

test('P13 versionChoices 标记：latest/current/compatible/downgrade/releasedAt/minHost', () => {
  const choices = versionChoices(multiEntry, { installedVersion: '1.0', hostVersion: '1.4.10' });
  assert.deepEqual(choices.map((c) => c.version), ['2.0', '1.5', '1.0']);

  const [v2, v15, v10] = choices;
  assert.equal(v2.latest, true);
  assert.equal(v2.current, false);
  assert.equal(v2.compatible, true);
  assert.equal(v2.downgrade, undefined);
  assert.equal(v2.releasedAt, '2026-12-01');

  assert.equal(v15.latest, false);
  assert.equal(v15.compatible, true);
  assert.equal(v15.minHost, '1.4.10');
  assert.equal(v15.downgrade, undefined);

  assert.equal(v10.latest, false);
  assert.equal(v10.current, true);
  assert.equal(v10.compatible, true);
  assert.equal(v10.downgrade, undefined);

  const oldHost = versionChoices(multiEntry, { installedVersion: '2.0', hostVersion: '1.4.9' });
  assert.equal(oldHost.find((c) => c.version === '1.5').compatible, false, '宿主太旧 → 不兼容');
  assert.equal(oldHost.find((c) => c.version === '1.0').downgrade, true, '低于已装 → 降级标记');
});

test('P14 versionChoices：已装版本不在列表时仍补一条 current:true 展示项', () => {
  const choices = versionChoices(multiEntry, { installedVersion: '0.9' });
  assert.equal(choices.length, 4);
  const extra = choices[choices.length - 1];
  assert.equal(extra.version, '0.9');
  assert.equal(extra.current, true);
  assert.equal(extra.latest, false);
  assert.equal(extra.compatible, true);
});

test('P15 版本级撤回：versions[].revoked 与 entry.revoked 数组都拒；顶层 revoked:true 拒', () => {
  const e = {
    ...multiEntry,
    versions: [
      { version: '1.0', path: 'archive/bili/1.0', sha256: sha('1'), revoked: true },
      { version: '1.5', path: 'archive/bili/1.5', sha256: sha('3') },
      { version: '2.0', path: 'plugins/bili', sha256: sha('c') },
    ],
  };
  const r1 = resolveVersionEntry(e, '1.0');
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'revoked');
  assert.match(r1.message, /1\.0/);
  assert.equal(resolveVersionEntry(e, '1.5').ok, true, '同条目的其它版本不受影响');

  const e2 = { ...multiEntry, revoked: ['1.5'] };
  const r2 = resolveVersionEntry(e2, '1.5');
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'revoked');

  const e3 = { ...multiEntry, revoked: true };
  assert.equal(resolveVersionEntry(e3, undefined).reason, 'revoked');
  assert.equal(resolveVersionEntry(e3, '1.0').reason, 'revoked');

  const choices = versionChoices(e, {});
  assert.equal(choices.find((c) => c.version === '1.0').revoked, true);
  assert.equal(choices.find((c) => c.version === '1.5').revoked, undefined);
});

test('P16 降级标记：显式旧版低于已装/顶层 → downgrade:true；同版本/默认/新版不带', () => {
  const d1 = resolveVersionEntry(multiEntry, '1.0', { installedVersion: '2.0' });
  assert.equal(d1.ok, true);
  assert.equal(d1.downgrade, true);

  const d2 = resolveVersionEntry(multiEntry, '1.0');
  assert.equal(d2.ok, true);
  assert.equal(d2.downgrade, true, '未传 installedVersion 时按顶层最新比较');

  const same = resolveVersionEntry(multiEntry, '1.0', { installedVersion: '1.0' });
  assert.equal(same.downgrade, undefined);

  const up = resolveVersionEntry(multiEntry, '2.0', { installedVersion: '1.0' });
  assert.equal(up.downgrade, undefined);

  const def = resolveVersionEntry(multiEntry, undefined, { installedVersion: '2.0' });
  assert.equal(def.downgrade, undefined, '默认解析不标降级');
});

test('P17 version_invalid：非字符串 / 空白 / 含路径符 / ..', () => {
  for (const v of [123, {}, '   ', '../2.0', 'a/b', 'a\\b', '1..0']) {
    const r = resolveVersionEntry(multiEntry, v);
    assert.equal(r.ok, false, `应判非法：${JSON.stringify(v)}`);
    assert.equal(r.reason, 'version_invalid');
  }
});

test('P18 纯函数不改入参', () => {
  const snapshot = JSON.stringify(multiEntry);
  normalizeVersions(multiEntry);
  versionChoices(multiEntry, { installedVersion: '1.0', hostVersion: '1.4.9' });
  resolveVersionEntry(multiEntry, '1.0', { installedVersion: '2.0', hostVersion: '1.4.9' });
  resolveVersionEntry(multiEntry, undefined, { hostVersion: '1.4.9' });
  assert.equal(JSON.stringify(multiEntry), snapshot, '入参必须原样不动');
});
