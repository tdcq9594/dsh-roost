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

test('同名主触发词及重复别名只领取一次，后声明者保留备选原名', () => {
  const source = [ext('aa', command('reset', 'reset', '重开', '重开')), ext('bb', command('aa-重开'))];
  const plan = planCommandCatalog(source, host);
  assert.deepEqual(plan.extensions[0].commands, [command('aa-reset', 'aa-重开-2')]);
  assert.deepEqual(plan.extensions[1].commands, [command('aa-重开')]);
  assert.deepEqual(planCommandCatalog(source, host), plan);
});

test('拒绝按归属生效，无归属拒绝优先于改名，重复改名不能被后续回执修复', () => {
  const plan = planCommandCatalog([ext('aa', command('reset', '重开', '再来'))], host);
  const rename = { plugin: 'aa', from: 'aa-reset', to: 'next' };
  const denied = [{ plugin: 'other', name: 'aa-reset' }, { name: 'aa-重开' }];
  const active = acceptCommandCatalog(plan, {
    renamed: [rename, { ...rename, from: 'aa-重开', to: 'new' }, { ...rename, from: '再来', to: 3 }],
    rejected: denied,
  });
  assert.deepEqual(active.rejected, denied);
  assert.deepEqual(active.renamed, [{ plugin: 'aa', from: 'reset', to: 'next' }]);
  assert.deepEqual(active.resolve('ext:aa', 'aa-reset', 'NEXT'), { name: 'reset', trigger: 'reset' });
  assert.equal(active.resolve('ext:aa', 'aa-reset', 'new'), null);
  assert.equal(active.resolve('ext:aa', 'aa-reset', '3'), null);
  const duplicate = acceptCommandCatalog(plan, { renamed: [rename, { ...rename, to: null }, rename] });
  assert.equal(duplicate.resolve('ext:aa', 'aa-reset', 'next'), null);
  assert.equal(duplicate.resolve('ext:aa', 'aa-reset', 'aa-reset'), null);
});

test('同一前缀的 99 个备选全部被声明时，只拒绝耗尽项，不抢占其它原名', () => {
  const reserved = Array.from({ length: 99 }, (_, i) => i ? 'aa-reset-' + (i + 1) : 'aa-reset');
  const rows = [];
  for (let i = 0; i < reserved.length; i += 5) {
    rows.push(command(reserved[i], ...reserved.slice(i + 1, i + 5)));
  }
  const plan = planCommandCatalog([ext('aa', command('reset'), command('ok')), ext('bb', ...rows)], host);
  assert.deepEqual(plan.rejected, [{ plugin: 'aa', name: 'reset', reason: '可用名称已耗尽' }]);
  assert.deepEqual(plan.extensions[0].commands, [command('ok')]);
  assert.deepEqual(plan.extensions[1].commands, rows);
  assert.deepEqual(plan.host, host);
});

test('残缺回执保留拒绝明细，空项不影响归属校验，也不能用改名复活拒绝项', () => {
  const plan = planCommandCatalog([], host);
  const rejected = [null, { name: 'reset' }, { name: '重开', plugin: 'other' }];
  const renamed = [null, { plugin: 'dsh', from: 'reset', to: 'again' }];
  const active = acceptCommandCatalog(plan, { rejected, renamed });
  assert.deepEqual(active.rejected, rejected);
  assert.deepEqual(active.renamed, []);
  assert.equal(active.resolve('host', 'reset', 'again'), null);
  assert.equal(active.resolve('host', 'reset', 'reset'), null);
  assert.deepEqual(active.resolve('host', 'reset', '重开'), { name: 'reset', trigger: '重开' });
});

test('空回执与非数组字段按旧桥处理，别名禁用和改名不能跨批遗留', () => {
  const plan = planCommandCatalog([], host);
  const first = acceptCommandCatalog(plan, {
    rejected: [{ name: '重开' }], renamed: [{ plugin: 'dsh', from: 'reset', to: 'again' }],
  });
  assert.equal(first.resolve('host', 'reset', '重开'), null);
  assert.deepEqual(first.resolve('host', 'reset', 'again'), { name: 'reset', trigger: 'reset' });
  for (const receipt of [null, undefined, { rejected: '*', renamed: { from: 'reset', to: 'again' } }]) {
    const next = acceptCommandCatalog(plan, receipt);
    assert.deepEqual(next.rejected, []);
    assert.deepEqual(next.renamed, []);
    assert.equal(next.resolve('host', 'reset', 'again'), null);
    assert.deepEqual(next.resolve('host', 'reset', ' 重开 '), { name: 'reset', trigger: '重开' });
  }
});

test('停用扩展主名不占原名：同名扩展拿回原名，隐藏命令别名仍可解析', () => {
  const source = [
    ext('aa', { ...command('refresh', '刷新'), hidden: true }),
    ext('bb', command('refresh')),
  ];
  const plan = planCommandCatalog(source, null);
  const [aa, bb] = plan.extensions;
  assert.equal(bb.commands[0].name, 'refresh');
  assert.equal(aa.commands[0].hidden, true);
  assert.notEqual(aa.commands[0].name, 'refresh');
  assert.deepEqual(aa.commands[0].aliases, ['刷新']);
  const active = acceptCommandCatalog(plan, {});
  assert.deepEqual(active.resolve('ext:aa', aa.commands[0].name, '刷新'), { name: 'refresh', trigger: '刷新' });
  assert.equal(active.resolve('ext:aa', 'refresh', 'refresh'), null);
  assert.deepEqual(active.resolve('ext:bb', 'refresh', 'refresh'), { name: 'refresh', trigger: 'refresh' });
});

test('扩展全部触发名被禁（隐藏且无别名）仍整条跳过；宿主隐藏命令行为不变', () => {
  const plan = planCommandCatalog([
    ext('aa', { name: 'hot', aliases: [], hidden: true }),
    ext('bb', command('ok')),
  ], { name: 'dsh', commands: [{ ...command('dstatus', '状态'), hidden: true }] });
  assert.deepEqual(plan.extensions[0].commands, []);
  assert.equal(plan.extensions[1].commands[0].name, 'ok');
  assert.deepEqual(plan.host.commands[0], { ...command('dstatus', '状态'), hidden: true });
});
