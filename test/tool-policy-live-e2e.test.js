// 055：工具权限掩码真实链路端到端回归。
//
// 走真实 src/host.js 的 apply() → mount() → toolRegistrationAgent() →
// restrictTurnTools() → planByCapabilities() → bindToolScope()，不切片 host 源码；
// 假 DSH 的 agent.ctx.tools.getAll(agent) 就是模型请求看到的工具声明集合。
// 覆盖 chatOnly / 显式 deny / 人格空集 / owner 正例；扩展 deny 由
// turn-tool-visibility.test.js（模拟内核与真实 DSH 内核两路）覆盖。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSandboxDsh, SANDBOX_OWNER_ID } from '../scripts/sandbox-dsh.mjs';
import { defaultStore } from '../src/capabilities.js';

const GROUP = 'sandbox-group-1';
const MEMBER = 'sandbox-member-0002';

function setupFor(scenario) {
  const owner = scenario === 'owner';
  const chat = owner
    ? { chatId: SANDBOX_OWNER_ID, kind: 'c2c', name: '主人（沙盒）' }
    : { chatId: GROUP, kind: 'group', name: '沙盒群' };
  const event = {
    eventId: 'sandbox-evt-policy',
    msgId: 'sandbox-msg-policy',
    at: Date.now(),
    chat,
    sender: owner
      ? { openid: SANDBOX_OWNER_ID, name: '主人（沙盒）' }
      : { openid: MEMBER, name: '群友' },
    content: '你好',
    mentioned: true,
    scene: { msgIdx: 'REFIDX_SANDBOX_0003' },
  };
  const store = defaultStore();
  store.defaults.member.allow = ['*'];
  if (scenario === 'chatonly' || scenario === 'owner') store.chats[chat.chatId] = { chatOnly: true };
  if (scenario === 'deny') store.chats[GROUP] = { deny: ['qq_mute', 'bash'] };
  const overrides = { roostHost: { decide: { _schema: 2, policy: { quietHours: [] } } } };
  if (scenario === 'persona-empty') overrides.persona = { current: 'empty-tools' };
  return { event, store, overrides };
}

async function runScenario(scenario) {
  const { event, store, overrides } = setupFor(scenario);
  const result = await runSandboxDsh({
    inbound: event,
    expectReply: true,
    timeoutMs: 20000,
    configOverrides: overrides,
    onReady(info) {
      writeFileSync(join(info.dataDir, 'capabilities.json'), JSON.stringify(store, null, 2), 'utf8');
      if (scenario === 'persona-empty') {
        const dir = join(info.dataDir, 'personas');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'empty-tools.md'), '---\nname: 空工具\ntools: []\n---\n只聊天。\n', 'utf8');
      }
    },
  });
  assert.equal(result.error, null, JSON.stringify(result.error));
  assert.ok(result.followups.length >= 1, '宿主应进入模型轮');
  const declared = result.followups[0].tools;
  const denied = new Set((result.restrictCalls[0]?.deny) || []);
  assert.ok(denied.size > 0, '本轮应实际安装工具掩码');
  assert.deepEqual(declared.filter(name => denied.has(name)), [], '模型声明不得包含被 deny 的工具');
  return { declared, denied };
}

test('端到端：群友 chatOnly 时模型声明只剩发言工具', async () => {
  const { declared } = await runScenario('chatonly');
  assert.ok(declared.includes('qq_send') && declared.includes('qq_retract'));
  for (const name of ['read', 'bash', 'qq_mute', 'qq_group_info', 'qq_send_file', 'chat_look', 'autotelic_run_python']) {
    assert.ok(!declared.includes(name), name);
  }
});

test('端到端：显式 deny 的 QQ 与内置工具都不进入模型声明', async () => {
  const { declared } = await runScenario('deny');
  assert.ok(declared.includes('qq_send') && declared.includes('read'));
  assert.ok(!declared.includes('qq_mute') && !declared.includes('bash'));
});

test('端到端：人格 tools: [] 只保留输出通道', async () => {
  const { declared } = await runScenario('persona-empty');
  assert.deepEqual([...declared].sort(), ['qq_close', 'qq_send']);
});

test('端到端：owner 豁免群 chatOnly 仍拿到完整工具面', async () => {
  const { declared } = await runScenario('owner');
  assert.ok(declared.includes('qq_send') && declared.includes('qq_mute') && declared.includes('bash'));
});
