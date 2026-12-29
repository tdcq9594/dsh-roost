import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDsh } from '../scripts/sandbox-dsh/fake-dsh.mjs';
import { runSandboxDsh } from '../scripts/sandbox-dsh.mjs';
import { bindToolScope, listToolNames, toolRegistrationAgent } from '../src/permissions.js';

function restrict(agent, deny) {
  const view = bindToolScope(agent.ctx.tools, agent);
  const pool = listToolNames(view);
  assert.ok(pool.ok, pool.reason);
  return view.restrict({ deny });
}

test('模拟器：同层和继承定义使用同一轮权限，嵌套释放不影响另一会话', async t => {
  const dsh = createFakeDsh({ toolPool: ['read', 'bash'] });
  t.after(() => dsh.cleanup());
  const a = await dsh.ctx.agents.create();
  const b = await dsh.ctx.agents.create();
  const tools = a.ctx.tools;
  const registry = toolRegistrationAgent(a).ctx.tools;
  const send = { name: 'qq_send' };
  const mute = { name: 'qq_mute' };
  const dropSend = registry.register(send);
  const dropMute = registry.register(mute);
  const read = tools.get('read', a);
  const outer = restrict(a, ['bash', 'qq_mute']);
  assert.deepEqual(tools.getAll(a), [read, send]);
  assert.deepEqual(tools.schemas(), ['read', 'qq_send']);
  assert.deepEqual(tools.list(), tools.schemas());
  assert.equal(tools.get('qq_send'), send);
  assert.equal(tools.get('qq_mute'), undefined);
  assert.equal(tools.get('bash', a), undefined);
  assert.equal(tools.checkGuards({ agent: a, name: send.name, definition: send }), undefined);
  assert.match(tools.checkGuards({ agent: a, name: mute.name, definition: mute }).reason, /qq_mute/);
  const inner = restrict(a, ['read', 'qq_send']);
  assert.deepEqual(tools.getAll(a), []);
  assert.deepEqual(b.ctx.tools.list(), ['read', 'bash']);
  inner();
  assert.equal(tools.get('read', a), read);
  assert.equal(tools.get('qq_mute'), undefined);
  outer();
  outer();
  assert.equal(tools.get('qq_mute'), mute);
  assert.equal(tools.checkGuards({ agent: a, name: mute.name, definition: mute }), undefined);
  assert.deepEqual(dsh.restricts.map(r => r.deny), [['bash', 'qq_mute'], ['read', 'qq_send']]);
  assert.deepEqual(dsh.registeredTools.map(r => r.name), ['qq_send', 'qq_mute']);
  dropSend();
  dropMute();
  assert.deepEqual(tools.list(), ['read', 'bash']);
});

test('模拟器：同步变更拒绝晚到直挂，失败回滚，撤销后允许新定义', async t => {
  const dsh = createFakeDsh({ toolPool: ['read'] });
  t.after(() => dsh.cleanup());
  const agent = await dsh.ctx.agents.create();
  const tools = agent.ctx.tools;
  const release = restrict(agent, []);
  const foreign = { name: 'foreign' };
  assert.throws(() => tools.register(foreign), /foreign/);
  assert.deepEqual(tools.list(), ['read']);
  assert.equal(tools.get('foreign'), undefined);
  assert.deepEqual(dsh.registeredTools, []);
  release();
  const off = tools.register(foreign);
  assert.equal(tools.get('foreign'), foreign);
  // 066：外来自有层工具验证失败容忍并由 guard 拒执行（不再让本轮 fatal）
  const cut = restrict(agent, ['foreign']);
  assert.equal(cut.tolerated, true);
  assert.match(String(tools.checkGuards({ agent, name: foreign.name, definition: foreign })?.reason ?? ''), /未授权工具：foreign/);
  assert.deepEqual(tools.list(), ['read', 'foreign']);
  cut();
  off();
  assert.deepEqual(tools.list(), ['read']);
  await dsh.cleanup();
  assert.deepEqual(tools.list(), []);
  assert.deepEqual(dsh.cleanupErrors, []);
});

test('真实宿主驱动模拟器时，假模型实际清单保留输出并排除被拒项，所有请求仅到假框架', async () => {
  const result = await runSandboxDsh();
  const first = result.followups[0];
  assert.ok(first, '宿主应进入假模型轮');
  const cut = result.restrictCalls.find(r => r.sessionId === first.sessionId);
  assert.ok(cut?.deny.length, '需要实际收权，不能只检查空拒绝集');
  assert.ok(first.tools.includes('qq_send'));
  assert.deepEqual(first.tools.filter(name => cut.deny.includes(name)), []);
  assert.ok(result.guardedFetch.calls.length > 0);
  for (const call of result.guardedFetch.calls) {
    assert.equal(new URL(call.url).origin, result.frameworkUrl);
  }
  assert.deepEqual(result.guardedFetch.blocked, []);
  assert.deepEqual(result.cleanup.errors, []);
});
