// 064 · 订阅中心 S2b 宿主接线（源码切片断言，剥注释；锚点找不到显性 fail）
// H1 注册三工具 / H2 按轮 extraAllow 通路与默认不下发 / H3 send pending 不算 ok /
// H4 引用播报来源提示 / H5 权限与 roomKey 注入
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const TS_DIR = new URL('../ts-src/', import.meta.url);
const readTs = (name) => readFileSync(new URL(name, TS_DIR), 'utf8');

/** 剥掉块注释与行注释（保留换行与字符串），跳过字符串与转义 */
function stripComments(src) {
  let out = '';
  let i = 0;
  let state = 'code';
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; out += '  '; i += 2; continue; }
      if (ch === '/' && next === '*') { state = 'block'; out += '  '; i += 2; continue; }
      if (ch === "'") { state = 'single'; out += ch; i++; continue; }
      if (ch === '"') { state = 'double'; out += ch; i++; continue; }
      if (ch === '`') { state = 'template'; out += ch; i++; continue; }
      out += ch; i++; continue;
    }
    if (state === 'line') {
      out += ch === '\n' ? '\n' : ' ';
      if (ch === '\n') state = 'code';
      i++; continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; out += '  '; i += 2; continue; }
      out += ch === '\n' ? '\n' : ' ';
      i++; continue;
    }
    if (ch === '\\') { out += ch + (next ?? ''); i += 2; continue; }
    if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) state = 'code';
    out += ch; i++;
  }
  return out;
}

function sliceBetween(src, startAnchor, endAnchor) {
  const a = src.indexOf(startAnchor);
  assert.ok(a >= 0, `找不到锚点：${startAnchor}`);
  const b = src.indexOf(endAnchor, a + startAnchor.length);
  assert.ok(b > a, `找不到结束锚点：${endAnchor}`);
  return src.slice(a, b);
}

const host = stripComments(readTs('host.ts'));

test('H1 host.ts 注册三工具：引用 subscription-tools 的 registerSubscriptionTools / SUBSCRIPTION_TOOLS，且与 registerQqTools 同区', () => {
  assert.match(host, /from\s+['"]\.\/subscription-tools\.js['"]/, '必须从 subscription-tools.js 导入');
  assert.match(host, /SUBSCRIPTION_TOOLS/, '必须引用 SUBSCRIPTION_TOOLS（三工具名唯一定义处）');
  const regIdx = host.indexOf('registerSubscriptionTools({');
  assert.ok(regIdx >= 0, '找不到 registerSubscriptionTools(');
  const qqIdx = host.indexOf('registerQqTools({');
  assert.ok(qqIdx >= 0, '找不到 registerQqTools(');
  assert.ok(regIdx > qqIdx, '三工具注册应与 registerQqTools 同一区域（其后）');
  const slice = host.slice(qqIdx, regIdx + 400);
  assert.match(slice, /agent\s*,/, '必须注册到同一个 agent');
  assert.match(host.slice(regIdx, regIdx + 1600), /hub:\s*subscriptionHub/, 'deps.hub 必须传 subscriptionHub');
  assert.ok(host.indexOf("if (shouldRegisterQqTools(") < regIdx, '应在 shouldRegisterQqTools 分支内注册');
});

test('H2 按轮加载：extraAllow 默认 []、默认把三工具收走；命中触发条件才补进 allow；两条路径都覆盖', () => {
  const restrictFn = sliceBetween(host, 'function restrictTurnTools(', 'async function tightenForSteer');
  assert.match(restrictFn, /extraAllow\s*=\s*\[\]/, 'restrictTurnTools 必须有 extraAllow = [] 默认值');
  assert.match(restrictFn, /planByCapabilities\(agent,\s*\{[^}]*extraAllow\s*\}/s, '必须把 extraAllow 透传给 planByCapabilities');
  assert.match(restrictFn, /SUBSCRIPTION_TOOLS\.filter\(\(n\)\s*=>\s*!subExtra\.has\(n\)\)/, '旧路必须默认把未命中的三工具放进 deny');
  assert.match(restrictFn, /planDenyTools\(t,\s*\[[^\]]*\.\.\.subDefaultDeny\]/, '旧路默认 deny 必须并入 planDenyTools');
  assert.doesNotMatch(host, /extraAllow\s*=\s*(?:\[\.\.\.SUBSCRIPTION_TOOLS\]|SUBSCRIPTION_TOOLS)/, '默认值绝不能就是三工具');

  const capFn = sliceBetween(host, 'function planByCapabilities(', 'function restrictTurnTools(');
  assert.match(capFn, /extraAllow\s*=\s*\[\]/, 'planByCapabilities 必须接收 extraAllow = []');
  assert.match(capFn, /const subExtra\s*=\s*\(Array\.isArray\(extraAllow\)\s*\?\s*extraAllow\s*:\s*\[\]\)\.filter\(\(n\)\s*=>\s*poolSet\.has\(n\)\)/, 'extraAllow 必须与 pool 求交');
  assert.match(capFn, /const subDefaultDeny\s*=\s*SUBSCRIPTION_TOOLS\.filter\(\(n\)\s*=>\s*!subExtra\.includes\(n\)\)/, '能力策略路默认把未命中的三工具放进 deny');
  assert.match(capFn, /\.\.\.\(capNow\.forceDeny \|\| \[\]\),\s*\.\.\.subDefaultDeny/, '默认 deny 必须并入 forceDeny（deny-first 不可绕过）');
  assert.match(capFn, /forceAllow:[^\n]*\.\.\.subExtra/, '命中的 extraAllow 只能经 forceAllow 补进档位白名单');

  const trigger = sliceBetween(host, 'const subscriptionTurnExtraAllow', 'const awake = createAwake');
  assert.match(trigger, /subscriptionHub\.matchReport\(replyTo\)/, '触发①必须查 matchReport');
  assert.match(trigger, /row\.room === room/, '触发①必须校验属于当前 room');
  assert.match(trigger, /subscriptionAudit\(text\)/, '触发②必须走 subscriptionAudit');
  assert.match(trigger, /audit\.mentionsSubscription/, '触发②必须判 mentionsSubscription');
  assert.match(trigger, /return \[\.\.\.SUBSCRIPTION_TOOLS\]/, '命中分支必须返回 SUBSCRIPTION_TOOLS');
  assert.match(trigger, /return \[\];/, '未命中必须返回空数组（默认不挂）');

  assert.match(
    host,
    /const subExtraAllow = subscriptionTurnExtraAllow\(chat, payload\)/,
    'handleTurn 每轮现算触发结果',
  );
  assert.match(
    host,
    /restrictTurnTools\(agent, \{ mode, bucket, chatId: chat\.chatId, personaTools, extraAllow: subExtraAllow \}\)/,
    '普通回合必须把 extraAllow 传给 restrictTurnTools',
  );
  assert.match(host, /subToolsRegistered/, '旧路 mode=all 也要在三工具已注册时走 restrict（默认收走）');
});

test('H3 hub send 的 ok 含 pending 判定（待审核不算已投递）', () => {
  const hubCall = sliceBetween(host, 'const subscriptionHub = createSubscriptionHub({', 'onSave:');
  assert.match(hubCall, /ok:\s*!r\?\.pending\s*&&\s*!!r\?\.ok/, 'ok 必须写成 !r?.pending && !!r?.ok');
  assert.match(hubCall, /ids:\s*!r\?\.pending\s*&&\s*r\?\.ok/, 'pending 时 ids 也应为空');
});

test('H4 引用来源提示：roost-permission 段按 replyTo 命中 matchReport 且同 room 时追加系统说明', () => {
  assert.match(host, /\(payload as any\)\.replyTo = String\(last\?\.replyTo \?\? ''\)/, '入站 replyTo 要透传到 payload');
  const permBlock = sliceBetween(host, "name: 'roost-permission'", "name: 'roost-ext-rules'");
  assert.match(permBlock, /subscriptionHub\.matchReport\(rt\)/, '必须用 matchReport 查 replyTo');
  assert.match(permBlock, /row\.room !== room/, '必须校验命中播报属于当前 room');
  assert.match(permBlock, /本轮消息引用了一条订阅播报（来源/, '必须带「订阅播报」来源提示文案');
  assert.match(permBlock, /subscription_cancel/, '提示里必须教模型调 subscription_cancel');
  assert.match(permBlock, /messageId 传本轮引用消息的 ID/, '提示里要说明 messageId 传本轮引用消息的 ID');
});

test('H5 权限与 roomKey 注入：permission 走 canManageSubscriptions，currentRoom 走 roomKeyOf + normalizeOrigin', () => {
  const regSlice = sliceBetween(host, 'registerSubscriptionTools({', '订阅工具挂载异常');
  assert.match(regSlice, /canManageSubscriptions\(\{/, 'permission 必须调用 canManageSubscriptions');
  assert.match(regSlice, /kind:\s*c\.kind \|\| chat\.kind/, 'kind 取本轮会话类型');
  assert.match(regSlice, /bucket:\s*c\.bucket/, 'bucket 取本轮说话人档位');
  assert.match(regSlice, /senderId:\s*c\.senderId/, 'senderId 取本轮说话人');
  assert.match(regSlice, /ownerIds:\s*\[ownerId\(\)\]/, 'ownerIds 取宿主 ownerId()');
  assert.match(regSlice, /subscriptionRoomOf\(c\.kind \|\| chat\.kind,\s*c\.chatId \|\| chat\.chatId\)/, 'currentRoom 必须按本轮会话算');
  assert.match(regSlice, /currentText:\s*\(\) => cur\(\)\.said/, 'currentText 取本轮入站文本');

  const roomFn = sliceBetween(host, 'const subscriptionRoomOf =', 'const subscriptionTurnExtraAllow');
  assert.match(roomFn, /platform:\s*'qq'/, 'roomKey platform 固定 qq');
  assert.match(roomFn, /roomKeyOf\(origin\)/, '必须经 roomKeyOf 生成五元组');
  assert.match(roomFn, /normalizeOrigin\(/, '必须先 normalizeOrigin 再 roomKeyOf');
  assert.match(roomFn, /===\s*'c2c'\s*\?\s*'private'\s*:\s*'group'/, 'type 映射 c2c→private、其余→group');
});
