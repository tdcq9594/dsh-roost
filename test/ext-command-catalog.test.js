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

test('只隔离第 61 条命令，清单动作不丢失，长名称改名不截断码点', () => {
  const extensions = Array.from({ length: 60 }, (_, i) => ext('abcdefghij' + i, command('abcdefghijklmnop')));
  const plan = planCommandCatalog(extensions, host);
  assert.equal(plan.bindings.length, 60);
  assert.equal(plan.rejected.length, 1);
  assert.deepEqual(plan.extensions.find(e => !e.commands.length).actions, [{ id: 'ping' }]);
  const all = plan.bindings.map(b => b.wire);
  assert.equal(new Set(all).size, 60);
  assert.ok(all.every(n => [...n].length <= 16));
  const cp = '𠮷'.repeat(8);
  const emoji = planCommandCatalog([ext('abcdefgh', command('abc', cp)), ext('xyz', command('xyz', cp))], null);
  assert.ok(emoji.extensions[1].commands[0].aliases[0].isWellFormed());
});
