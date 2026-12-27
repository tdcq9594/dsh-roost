/**
 * 009（002 ⑥-1）：管理员文件写操作逐次主人确认（security.adminFileConfirm，默认关）。
 *
 * 覆盖：
 *   · 配置键默认值 / 归一化 / 落盘 / publicConfig 带出；
 *   · isFileWriteTool 工具名表（write/edit/apply_patch/multi_edit + extra；read/read_image/bash/pwsh/mcp 不拦）；
 *   · 指纹稳定、随工具/路径/内容变化、长内容只留摘要、异常参数不抛；
 *   · 资格判定（默认关 / owner 档 / 非 Roost / 非写工具都不触发）；
 *   · 用真实 confirmGate 驱动完整一次确认流程（ask → 主人确认 → 放行一次 → 再执行重新确认）、
 *     指纹不符 / 过期 / E_* 失败 / 不可问会话的拒绝与审计；
 *   · host 接线位置（危险命令分支之后、quota 早退之前）与默认关不改旧行为。
 */
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULTS, loadConfig, saveConfig, publicConfig, normalizeAdminFileConfirm,
} from '../src/config.js';
import {
  isFileWriteTool, fileWriteFingerprint, adminFileArgsDigest,
  adminFileConfirmApplies, decideAdminFileWrite, runAdminFileConfirmGuard,
  createConfirmGate,
} from '../src/safety.js';

function withDataDir(dir, fn) {
  const old = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  try { return fn(); } finally {
    if (old === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = old;
  }
}

/** 严格口径闸门：owner/bot/readCfg 每次现取（与 host 接线同形） */
function makeGate(state, extra = {}) {
  const sent = [];
  const gate = createConfirmGate({
    send: (id, text) => sent.push({ id, text }),
    now: () => state.now ?? 10_000,
    ttlMs: state.ttlMs ?? 60_000,
    ownerOf: () => state.owner,
    botIdOf: () => state.bot ?? 'bot-A',
    readCfg: () => state.cfg,
    ...extra,
  });
  return { gate, sent };
}

function confirmAsOwner(gate, state, extra = {}) {
  return gate.onMessage(state.owner, '确认', {
    senderId: state.owner, kind: 'c2c', fromApi: false, ownerNow: state.owner, ...extra,
  });
}

function freshState() {
  return {
    owner: 'owner-A',
    bot: 'bot-A',
    cfg: { security: { dangerousConfirm: true, adminFileConfirm: { enabled: true, tools: [] } } },
  };
}

test('配置：security.adminFileConfirm 默认关闭、旧盘零迁移、归一化幂等且可落盘', () => {
  assert.deepEqual(DEFAULTS.security.adminFileConfirm, { enabled: false, tools: [] });

  const dir = mkdtempSync(join(tmpdir(), 'roost-009-afc-'));
  try {
    withDataDir(dir, () => {
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ security: { dangerousConfirm: true } }), 'utf8');
      const old = loadConfig();
      assert.deepEqual(old.security.adminFileConfirm, { enabled: false, tools: [] }, '旧盘缺键 → 默认关');
      assert.deepEqual(publicConfig(old).security.adminFileConfirm, { enabled: false, tools: [] }, 'publicConfig 自然带出');

      const box = { adminFileConfirm: { enabled: ' TRUE ', tools: [' Write ', 'write', 'MCP__FS__WRITE', 'bad name', 42, '__x', 'a'.repeat(65)] } };
      normalizeAdminFileConfirm(box);
      assert.equal(box.adminFileConfirm.enabled, true, '字符串 TRUE 归一成开');
      assert.deepEqual(box.adminFileConfirm.tools, ['write', 'mcp__fs__write'], 'trim/小写/去重/非法字符与超长丢弃');
      const snap = JSON.stringify(box);
      normalizeAdminFileConfirm(box);
      assert.equal(JSON.stringify(box), snap, '幂等');

      for (const v of ['false', ' FALSE ', 1, 0, null, undefined, {}, 'yes']) {
        const b = { adminFileConfirm: { enabled: v, tools: ['edit'] } };
        normalizeAdminFileConfirm(b);
        assert.equal(b.adminFileConfirm.enabled, false, `enabled=${JSON.stringify(v)} 必须回落关`);
        assert.deepEqual(b.adminFileConfirm.tools, ['edit']);
      }

      saveConfig({ security: { adminFileConfirm: { enabled: 'true', tools: [' Edit ', 'edit', 'mcp__x__write'] } } });
      const disk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
      assert.equal(disk.security.adminFileConfirm.enabled, true);
      assert.deepEqual(disk.security.adminFileConfirm.tools, ['edit', 'mcp__x__write'], '落盘也是归一化后的值');
      const back = loadConfig();
      assert.equal(back.security.adminFileConfirm.enabled, true);
      assert.deepEqual(back.security.adminFileConfirm.tools, ['edit', 'mcp__x__write']);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('isFileWriteTool：真实文件写工具拦截，只读/命令/mcp 默认不拦，extra 追加生效', () => {
  for (const n of ['write', 'edit', 'apply_patch', 'multi_edit', ' WRITE ', 'Edit']) {
    assert.equal(isFileWriteTool(n), true, `${n} 应是文件写工具`);
  }
  for (const n of ['read', 'read_image', 'bash', 'pwsh', 'sh', 'cmd', 'chat_look', 'mcp__demo__write', '', null, undefined]) {
    assert.equal(isFileWriteTool(n), false, `${String(n)} 默认不该被本集合拦`);
  }
  assert.equal(isFileWriteTool('mcp__demo__write', ['mcp__demo__write']), true, 'extra 精确追加');
  assert.equal(isFileWriteTool('custom_tool', ['  CUSTOM_TOOL ', 'custom_tool', 42, null]), true, 'extra 归一 trim/小写、忽略非字符串');
  assert.equal(isFileWriteTool('custom_tool', ['other']), false, '不在 extra 里不误判');
});

test('fileWriteFingerprint：路径规范化、随工具/路径/内容变化、长内容只留 16 hex 摘要', () => {
  const a = { path: './a/../b\\c.txt', content: 'hello' };
  const b = { file_path: 'b/c.txt', content: 'hello' };
  const fpA = fileWriteFingerprint('write', a);
  const fpB = fileWriteFingerprint('write', b);
  assert.equal(fpA, fpB, '路径分隔符/./../ 归一后同指纹');
  assert.match(fpA, /^write\nb\/c\.txt\n[0-9a-f]{16}$/);
  assert.equal(fpA, fileWriteFingerprint('write', { content: 'hello', path: './a/../b\\c.txt' }), '参数键顺序不影响');

  assert.notEqual(fileWriteFingerprint('write', { path: 'b/c.txt', content: 'hello!' }), fpA, '内容变指纹变');
  assert.notEqual(fileWriteFingerprint('write', { path: 'b/d.txt', content: 'hello' }), fpA, '路径变指纹变');
  assert.notEqual(fileWriteFingerprint('edit', b), fpA, '工具变指纹变');

  const secret = `SECRET_BODY_${'x'.repeat(4000)}`;
  const fpLong = fileWriteFingerprint('write', { path: 'b/c.txt', content: secret });
  assert.equal(fpLong.length, 'write\nb/c.txt\n'.length + 16, '长内容只留摘要不拼原文');
  assert.equal(fpLong.includes('SECRET_BODY'), false, '指纹不含内容原文');
  assert.equal(fpLong.endsWith(adminFileArgsDigest({ path: 'b/c.txt', content: secret })), true);

  assert.equal(fileWriteFingerprint('write', undefined), fileWriteFingerprint('write', null), '缺失与 null 稳定归一');
  assert.equal(fileWriteFingerprint('write', 123), fileWriteFingerprint('write', 123), '非对象参数稳定');
  const cyc = { path: 'b/c.txt', content: 'x' };
  cyc.self = cyc;
  assert.match(fileWriteFingerprint('write', cyc), /^write\nb\/c\.txt\n[0-9a-f]{16}$/, '循环参数不抛且稳定');
  assert.equal(fileWriteFingerprint('write', cyc), fileWriteFingerprint('write', cyc));
});

test('资格判定：默认关 / owner 档 / 非 Roost / 只读工具都不进入本分支', () => {
  const on = { security: { adminFileConfirm: { enabled: true, tools: ['mcp__demo__write'] } } };
  const off = { security: { adminFileConfirm: { enabled: false, tools: [] } } };
  assert.equal(adminFileConfirmApplies({ cfg: off, name: 'write', bucket: 'admin', ours: true }), false, '默认关不触发');
  assert.equal(adminFileConfirmApplies({ cfg: {}, name: 'write', bucket: 'admin', ours: true }), false, '缺配置不触发');
  assert.equal(adminFileConfirmApplies({ cfg: on, name: 'write', bucket: 'owner', ours: true }), false, 'owner 档不走本分支');
  assert.equal(adminFileConfirmApplies({ cfg: on, name: 'write', bucket: 'member', ours: true }), false, '低档不触发');
  assert.equal(adminFileConfirmApplies({ cfg: on, name: 'write', bucket: undefined, ours: true }), false, '无说话人不触发');
  assert.equal(adminFileConfirmApplies({ cfg: on, name: 'write', bucket: 'admin', ours: false }), false, '非 Roost 会话交回 DSH');
  assert.equal(adminFileConfirmApplies({ cfg: on, name: 'write', bucket: 'admin', ours: true }), true);
  assert.equal(adminFileConfirmApplies({ cfg: on, name: 'read', bucket: 'admin', ours: true }), false, '只读不拦');
  assert.equal(adminFileConfirmApplies({ cfg: on, name: 'mcp__demo__write', bucket: 'admin', ours: true }), true, 'extra 工具生效');
});

test('runAdminFileConfirmGuard：默认关 / 非 admin / 非 Roost 全部 handled=false（旧行为）', () => {
  const cfgOff = { security: { dangerousConfirm: true, adminFileConfirm: { enabled: false, tools: [] } } };
  const cfgOn = { security: { dangerousConfirm: true, adminFileConfirm: { enabled: true, tools: [] } } };
  const state = freshState();
  const { gate, sent } = makeGate(state);
  const base = { name: 'write', args: { path: 'a.txt', content: 'x' }, chatId: 'owner-A', ownerId: 'owner-A', gate };

  assert.deepEqual(runAdminFileConfirmGuard({ ...base, cfg: cfgOff, bucket: 'admin', ours: true }), { handled: false }, '默认关');
  assert.deepEqual(runAdminFileConfirmGuard({ ...base, cfg: cfgOn, bucket: 'owner', ours: true }), { handled: false }, 'owner 不走');
  assert.deepEqual(runAdminFileConfirmGuard({ ...base, cfg: cfgOn, bucket: 'admin', ours: false }), { handled: false }, '非 Roost 会话');
  assert.deepEqual(runAdminFileConfirmGuard({ ...base, cfg: cfgOn, bucket: 'admin', ours: true, name: 'read' }), { handled: false }, '只读工具');
  assert.equal(sent.length, 0);
});

test('开启后管理员首次 write：拦下并问主人（文案清晰、不含正文/完整路径），不执行', () => {
  const state = freshState();
  const { gate, sent } = makeGate(state);
  const audits = [];
  const warns = [];
  const out = decideAdminFileWrite({
    name: 'write',
    args: { path: '/srv/private/notes.md', content: 'TOPSECRET-BODY' },
    ownerId: state.owner,
    askable: true,
    gate,
    audit: (e) => audits.push(e),
    warn: (m) => warns.push(m),
  });
  assert.equal(typeof out, 'string', '首次必须拒绝/待确认，不能直接放行');
  assert.match(out, /需要确认/);
  assert.match(out, /管理员请求修改文件/);
  assert.match(out, /回复「确认」/);
  assert.match(out, /write notes\.md/);
  assert.equal(out.includes('TOPSECRET-BODY'), false, '不给模型回显文件正文');
  assert.equal(out.includes('/srv/private'), false, '只显示 basename');

  assert.equal(sent.length, 1, '要在主人私聊里问一句');
  assert.equal(sent[0].id, 'owner-A', '固定发主人私聊');
  assert.match(sent[0].text, /管理员请求修改文件/);
  assert.match(sent[0].text, /回复「确认」/);
  assert.equal(sent[0].text.includes('TOPSECRET-BODY'), false);
  assert.equal(sent[0].text.includes('/srv/private'), false);
  assert.equal(gate.hasPending('owner-A'), true);
  assert.equal(audits.length, 0, '正常发起询问不写拒绝审计');
  assert.equal(warns.length, 0);
});

test('主人回复确认后同指纹放行一次；再次执行需重新确认', () => {
  const state = freshState();
  const { gate, sent } = makeGate(state);
  const audits = [];
  const args = { path: 'docs/release.md', content: '- v1.5.0' };
  const call = () => decideAdminFileWrite({
    name: 'edit', args, ownerId: state.owner, askable: true, gate, audit: (e) => audits.push(e),
  });
  assert.match(call(), /需要确认/);
  assert.equal(confirmAsOwner(gate, state), true, '主人私聊回「确认」应记批准');
  assert.equal(call(), undefined, '同指纹同工具应放行一次');
  assert.equal(sent.length, 1, '放行不重复发确认提示');
  assert.equal(audits.length, 0);
  assert.match(call(), /需要确认/, '一次批准只放一次，再来要重新问');
  assert.equal(sent.length, 2);
  assert.equal(gate.hasPending('owner-A'), true);
});

test('路径或内容变了指纹不符：拒绝 + 审计 approval.deny（不重新 ask、不泄露原文、不误删原票）', () => {
  const state = freshState();
  const { gate, sent } = makeGate(state);
  const audits = [];
  const base = { path: '/home/u/secret-project/config.json', content: 'old-body' };
  assert.match(decideAdminFileWrite({
    name: 'write', args: base, ownerId: state.owner, askable: true, gate, audit: (e) => audits.push(e),
  }), /需要确认/);
  assert.equal(confirmAsOwner(gate, state), true);

  const contentChanged = decideAdminFileWrite({
    name: 'write', args: { ...base, content: 'NEW-SECRET-BODY' }, ownerId: state.owner, askable: true, gate, audit: (e) => audits.push(e),
  });
  assert.match(String(contentChanged), /失效|指纹/);
  assert.equal(sent.length, 1, '复核失败不自动重新 ask');
  assert.equal(audits.length, 1);
  assert.deepEqual(audits[0], { op: 'approval.deny', note: 'admin-file E_FINGERPRINT' });
  assert.equal(JSON.stringify(audits[0]).includes('NEW-SECRET-BODY'), false);
  assert.equal(JSON.stringify(audits[0]).includes('secret-project'), false, '审计不记完整路径');

  /** 新契约：不匹配只拒该次，原请求的合法批准票不被误删，仍可放行一次 */
  assert.equal(decideAdminFileWrite({
    name: 'write', args: base, ownerId: state.owner, askable: true, gate, audit: (e) => audits.push(e),
  }), undefined, '原票不被别的指纹消费误删');
  /** 原票已被消费，再执行需重新确认 */
  assert.match(decideAdminFileWrite({
    name: 'write', args: base, ownerId: state.owner, askable: true, gate, audit: (e) => audits.push(e),
  }), /需要确认/);
  assert.equal(sent.length, 2);
  assert.equal(confirmAsOwner(gate, state), true);
  const pathChanged = decideAdminFileWrite({
    name: 'write', args: { ...base, path: '/home/u/other.json' }, ownerId: state.owner, askable: true, gate, audit: (e) => audits.push(e),
  });
  assert.match(String(pathChanged), /失效|指纹/);
  assert.equal(audits.length, 2);
  assert.equal(audits[1].note, 'admin-file E_FINGERPRINT');
  assert.equal(decideAdminFileWrite({
    name: 'write', args: base, ownerId: state.owner, askable: true, gate, audit: (e) => audits.push(e),
  }), undefined, '换路径的误试也不销毁原票');
});

test('确认过期（E_EXPIRED）→ 重新询问主人，不直接放行', () => {
  const state = freshState();
  state.now = 5_000;
  state.ttlMs = 100;
  const { gate, sent } = makeGate(state);
  const args = { path: 'a.txt', content: 'x' };
  const call = () => decideAdminFileWrite({ name: 'write', args, ownerId: state.owner, askable: true, gate });
  assert.match(call(), /需要确认/);
  assert.equal(confirmAsOwner(gate, state), true);
  state.now = 5_101;
  const expired = call();
  assert.match(String(expired), /需要确认/, '过期旧票不能放行，应重新询问');
  assert.equal(sent.length, 2, '已重新 ask');
  assert.equal(gate.hasPending('owner-A'), true);
});

test('E_* 复核失败（adminFileConfirm 开关关 / bot 不符）：拒绝 + 审计，不重新询问', () => {
  for (const [mutate, code] of [
    [(s) => { s.cfg.security.adminFileConfirm.enabled = false; }, 'E_CONFIRM_OFF'],
    [(s) => { s.bot = 'bot-B'; }, 'E_BOT_MISMATCH'],
  ]) {
    const state = freshState();
    const { gate, sent } = makeGate(state);
    const audits = [];
    const args = { path: 'a.txt', content: 'x' };
    assert.match(decideAdminFileWrite({ name: 'write', args, ownerId: state.owner, askable: true, gate, audit: (e) => audits.push(e) }), /需要确认/);
    assert.equal(confirmAsOwner(gate, state), true);
    mutate(state);
    const out = decideAdminFileWrite({ name: 'write', args, ownerId: state.owner, askable: true, gate, audit: (e) => audits.push(e) });
    assert.match(String(out), /失效/);
    assert.equal(sent.length, 1, `${code} 不应重新 ask`);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].op, 'approval.deny');
    assert.equal(audits[0].note, `admin-file ${code}`);
  }
});

test('复核按票据类型核对开关：dangerousConfirm=false 不误伤 admin-file 已批票据', () => {
  const state = freshState();
  const { gate, sent } = makeGate(state);
  const args = { path: 'a.txt', content: 'x' };
  assert.match(decideAdminFileWrite({ name: 'write', args, ownerId: state.owner, askable: true, gate }), /需要确认/);
  assert.equal(confirmAsOwner(gate, state), true);
  state.cfg.security.dangerousConfirm = false;
  assert.equal(decideAdminFileWrite({ name: 'write', args, ownerId: state.owner, askable: true, gate }), undefined,
    '关掉危险命令确认不应让管理员文件确认票据失效');
  assert.equal(sent.length, 1);
});

test('不可问会话（无主人 / 伪地址或非 c2c 可问判据不成立）：直接拒绝 + 审计，不 ask', () => {
  const state = freshState();
  const { gate, sent } = makeGate(state);
  const audits = [];
  const args = { path: 'a.txt', content: 'x' };

  const noOwner = decideAdminFileWrite({
    name: 'write', args, ownerId: '', askable: true, gate, audit: (e) => audits.push(e), warn: () => {},
  });
  assert.match(String(noOwner), /已拒绝/);
  assert.match(String(noOwner), /没有.*主人私聊/);

  const notAskable = runAdminFileConfirmGuard({
    cfg: state.cfg, name: 'write', args, bucket: 'admin', ours: true,
    chatId: 'system:bg', ownerId: 'owner-A', gate, audit: (e) => audits.push(e), warn: () => {},
  });
  assert.equal(notAskable.handled, true);
  assert.match(String(notAskable.result), /已拒绝/);
  assert.equal(sent.length, 0, '不可问时不发确认消息');
  assert.equal(audits.length, 2);
  assert.deepEqual(audits.map((a) => a.note), ['admin-file not-askable', 'admin-file not-askable']);
  assert.equal(gate.hasPending('owner-A'), false);
});

test('047 P3-1 管理员文件确认提示带可信来源：label 清洗截断 / 无 label 退回会话短编号 / 批准流程不变', () => {
  const state = freshState();
  const { gate, sent } = makeGate(state);
  const dirtyLabel = ' 家庭群\n\t' + '长'.repeat(40);
  const out = decideAdminFileWrite({
    name: 'write',
    args: { path: 'a.txt', content: 'x' },
    ownerId: state.owner,
    askable: true,
    gate,
    chatId: 'GROUP_ABCDEF1234567890',
    sourceLabel: dirtyLabel,
  });
  assert.match(out, /需要确认：管理员请求修改文件（write a\.txt，来自「家庭群 长/);
  const cap = /来自「([^」]*)」/.exec(out);
  assert.ok(cap, '返回文案含来源段');
  assert.ok([...cap[1]].length <= 30, '来源名截断 ≤30 字');
  assert.equal(/[\r\n\t]/.test(out), false, '来源不得带入换行/控制符');
  assert.match(sent[0].text, /来自「家庭群 长/, '主人私聊提示也带来源');
  assert.equal(/[\r\n\t]/.test(sent[0].text), false);
  assert.equal(confirmAsOwner(gate, state), true, '原「确认」批准流程不变');
  assert.equal(decideAdminFileWrite({
    name: 'write', args: { path: 'a.txt', content: 'x' }, ownerId: state.owner, askable: true, gate,
    chatId: 'GROUP_ABCDEF1234567890', sourceLabel: dirtyLabel,
  }), undefined, '同指纹放行一次不变');

  const state2 = freshState();
  const { gate: gate2, sent: sent2 } = makeGate(state2);
  const out2 = decideAdminFileWrite({
    name: 'write',
    args: { path: 'b.txt', content: 'y' },
    ownerId: state2.owner,
    askable: true,
    gate: gate2,
    chatId: 'GROUP_ABCDEF1234567890',
  });
  assert.match(out2, /来自会话 GROUP_AB/, '无 label 时退回来源会话短编号');
  assert.match(sent2[0].text, /来自会话 GROUP_AB/);
  assert.equal(confirmAsOwner(gate2, state2), true);
});

test('接线：host guard 在危险命令分支之后、quota 早退之前调用管理员文件分支', () => {
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const dangerAt = host.search(/if \(cfg\.security\?\.dangerousConfirm !== false && isCommandTool\(name\)\)/);
  const adminAt = host.indexOf('runAdminFileConfirmGuard({');
  const quotaAt = host.indexOf('const q = cfg.quota || {};');
  assert.ok(dangerAt > 0, '危险命令分支锚点');
  assert.ok(adminAt > dangerAt, '管理员文件分支必须在危险命令分支之后');
  assert.ok(quotaAt > adminAt, '管理员文件分支必须在 quota 早退之前');
  const condAt = host.indexOf('if (cfg.security?.adminFileConfirm?.enabled === true && !confirmPassed)');
  assert.ok(condAt > dangerAt && condAt < adminAt, '管理员文件分支入口条件锚点');
  const block = host.slice(condAt, adminAt + 700);
  assert.match(block, /if \(cfg\.security\?\.adminFileConfirm\?\.enabled === true && !confirmPassed\)/, '默认关：非显式开启整段跳过');
  assert.match(block, /speaker\.get\(aSid\)/, '只按当前会话说话人判 admin 档');
  assert.match(block, /agentV1\.list\?\.\(\) \|\| \[\]\)\.some/, '会话归属复用 Roost 判据（非 Roost 交回 DSH）');
  assert.match(block, /const aSourceLabel = String\(aSp\?\.payload\?\.chat\?\.name \|\| aMine\?\.title \|\| ''\)\.trim\(\)/, '047：来源展示名取宿主可信字段');
  assert.match(block, /sourceLabel: aSourceLabel,/, '047：来源展示名传入 guard');
  assert.match(block, /gate: confirmGate/, '复用 confirmGate');
  assert.match(block, /audit,/, '失败要写审计');
  assert.match(block, /if \(afcRes\.handled\) \{/, '拦截/待确认/批准统一进分支');
  assert.match(block, /if \(afcRes\.result !== undefined\) return afcRes\.result;/, '拦截/待确认返回文案');
  assert.match(block, /confirmPassed = true;/, '批准放行后不 return，继续走配额段');

  const built = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');
  assert.ok(built.includes('runAdminFileConfirmGuard'), '构建产物要与源码同步');
  assert.equal(readFileSync(new URL('../src/safety.js', import.meta.url), 'utf8').includes('function decideAdminFileWrite'), true);

  /** 面板安全页有对应开关（默认关，可点） */
  const clientSrc = readClientSource('client-src/client.ts');
  assert.ok(clientSrc.includes('管理员请求修改文件时也逐次确认'));
  assert.ok(clientSrc.includes('adminFileConfirm?.enabled === true'));
  const clientBuilt = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  assert.ok(clientBuilt.includes('管理员请求修改文件时也逐次确认'), '客户端产物同步');
});
