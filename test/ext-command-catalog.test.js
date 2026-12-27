import test from 'node:test';
import assert from 'node:assert/strict';
import { planCommandCatalog, acceptCommandCatalog } from '../src/ext-command-catalog.js';

const command = (name, ...aliases) => ({ name, aliases, ownerOnly: true, desc: 'demo' });
const host = { name: 'dsh', commands: [command('reset', '重开')] };
const ext = (id, ...commands) => ({ id, commands, actions: [{ id: 'ping' }] });

test('内核、宿主、扩展、原名保留与二次避让；不改调用方清单及权限', () => {
  const source = [ext('zz', command('demo')), ext('aa', command('reset', '重开', 'help'), command('demo'), command('aa-reset'))];
  const before = structuredClone(source);
  const plan = planCommandCatalog(source, host);
  const [zz, aa] = plan.extensions;
  assert.deepEqual(plan.host, host);
  assert.deepEqual(aa.commands[0], command('aa-reset-2', 'aa-重开', 'aa-help'));
  assert.equal(aa.commands[1].name, 'demo');
  assert.equal(zz.commands[0].name, 'zz-demo');
  assert.deepEqual(planCommandCatalog([...source].reverse(), host).extensions, [aa, zz]);
  assert.deepEqual(source, before);
});

test('扩展主名先避让、本地占用后别名再改：两段归并且保留原始策略键', () => {
  const plan = planCommandCatalog([ext('aa', command('reset', '重开'))], host);
  const active = acceptCommandCatalog(plan, { renamed: [{ plugin: 'aa', from: 'aa-重开', to: 'aa-aa-重开' }] });
  assert.deepEqual(active.resolve('ext:aa', 'aa-reset', 'aa-aa-重开'), { name: 'reset', trigger: '重开' });
  assert.deepEqual(active.resolve('ext:aa', 'aa-reset', ''), { name: 'reset', trigger: 'reset' });
  assert.equal(active.resolve('ext:aa', 'aa-reset', '重开'), null);
  assert.equal(active.resolve('ext:aa', 'reset', 'reset'), null);
  assert.equal(active.resolve('host', 'reset', 'aa-aa-重开'), null);
  assert.deepEqual(active.renamed.at(-1), { plugin: 'aa', from: '重开', to: 'aa-aa-重开' });
});

test('不接受陌生归属、冲突回执、非法触发词与被拒项', () => {
  const plan = planCommandCatalog([], host);
  const rename = { plugin: 'dsh', from: 'reset', to: 'dsh-reset' };
  for (const receipt of [
    { renamed: [{ ...rename, plugin: 'fake' }] },
    { renamed: [rename, rename] },
    { renamed: [{ ...rename, to: '/dsh-reset' }] },
    { renamed: [rename], rejected: [{ plugin: 'dsh', name: 'reset' }] },
    { renamed: [rename], rejected: [{ name: '*' }] },
  ]) {
    assert.equal(acceptCommandCatalog(plan, receipt).resolve('host', 'reset', 'dsh-reset'), null);
  }
  const ambiguous = acceptCommandCatalog(plan, { renamed: [{ ...rename, to: '重开' }] });
  assert.equal(ambiguous.resolve('host', 'reset', '重开'), null);
});

test('无冲突和旧版回执兼容，非清单脚本仍走原有分发', () => {
  const plan = planCommandCatalog([ext('aa', command('status2'))], null);
  assert.equal(plan.host, null);
  const active = acceptCommandCatalog(plan, {});
  assert.deepEqual(active.resolve('ext:aa', 'status2', 'STATUS2'), { name: 'status2', trigger: 'status2' });
  assert.equal(active.resolve('ext:script', 'refreshNow', ''), undefined);
});

const many = Array.from({ length: 60 }, (_, i) => ext('abcdefghij' + i, command('abcdefghijklmnop')));

test('恰好 60 条均可分配，别名不计入上限，长名称改名不截断码点', () => {
  const extensions = many.slice(0, 59);
  const plan = planCommandCatalog(extensions, host);
  assert.equal(plan.bindings.length, 60);
  assert.deepEqual(plan.rejected, []);
  assert.deepEqual(plan.host, host);
  assert.ok(plan.extensions.every(e => e.commands.length === 1));
  const all = plan.bindings.map(b => b.wire);
  assert.equal(new Set(all).size, 60);
  assert.ok(all.every(n => [...n].length <= 16));
  const cp = '𠮷'.repeat(8);
  const emoji = planCommandCatalog([ext('abcdefgh', command('abc', cp)), ext('xyz', command('xyz', cp))], null);
  assert.ok(emoji.extensions[1].commands[0].aliases[0].isWellFormed());
});

test('第 61 条触发旧协议整批拒绝：完整上报，宿主和全部扩展命令均失效，动作仍可用', () => {
  const plan = planCommandCatalog(many, host);
  assert.deepEqual(plan.host, host);
  assert.deepEqual(plan.extensions, many);
  assert.deepEqual(plan.bindings, []);
  const rejected = [{ name: '*', reason: '命令总数 61 超过上限 60' }];
  const active = acceptCommandCatalog(plan, { commands: 0, rejected });
  assert.deepEqual(active.rejected, rejected);
  assert.deepEqual(active.renamed, []);
  assert.equal(active.resolve('host', 'reset', '重开'), null);
  for (const item of plan.extensions) {
    assert.deepEqual(item.actions, [{ id: 'ping' }]);
    assert.equal(active.resolve('ext:' + item.id, 'abcdefghijklmnop', ''), null);
  }
  assert.equal(active.resolve('ext:script', 'refreshNow', ''), undefined);
});

test('无宿主时仍向框架完整提交 61 条，减至 60 条后重新注册可用', () => {
  const commands = Array.from({ length: 61 }, (_, i) => command('c' + i));
  const overflow = planCommandCatalog([ext('a', ...commands)], null);
  assert.deepEqual(overflow.extensions[0].commands, commands);
  const restored = planCommandCatalog([ext('a', ...commands.slice(0, 60))], null);
  assert.equal(restored.bindings.length, 60);
  const active = acceptCommandCatalog(restored, { commands: 60, rejected: [] });
  assert.deepEqual(active.resolve('ext:a', 'c59', ''), { name: 'c59', trigger: 'c59' });
});
