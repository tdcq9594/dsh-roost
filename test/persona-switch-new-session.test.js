/**
 * 009（002 ⑤-2）：换人格新开会话开关（persona.switchNewSession，默认关）。
 *
 * 覆盖：
 *   · 配置默认值 / 旧盘零迁移 / 归一化 fail-closed / 落盘；
 *   · personaSwitchResetTarget 纯函数判定（关 / 无 chatId / 同人格 / 换了人）；
 *   · 真实 host 路由 `/personas/use`、`/personas/unuse`：默认关不重置、开启后只清目标会话映射、
 *     同人格 no-op / 失败不重置、全局切换不清任何会话、bySender 不受影响；
 *   · 四条入口接线（面板 use/unuse、扩展 onSwitched、聊天 `/persona` 指令）与
 *     resetSessionFor 的模型套用标记清理。
 */
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import {
  DEFAULTS, loadConfig, saveConfig, publicConfig, normalizePersonaSwitchSession,
} from '../src/config.js';
import { personaSwitchResetTarget } from '../src/host.js';

const noop = () => () => {};
/** 面板测试不打真实网络（同 routes.test.js） */
globalThis.fetch = () => Promise.reject(
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { cause: { code: 'ECONNREFUSED' } }),
);

function withDataDir(dir, fn) {
  const old = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  try { return fn(); } finally {
    if (old === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = old;
  }
}

/** 起一个最小 host（真实路由表 + 临时数据目录），返回 call/off/readDisk */
async function bootHost({ cfg = {}, sessions = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-009-persona-'));
  mkdirSync(join(dir, 'personas'), { recursive: true });
  for (const id of ['default', 'teacher', 'snarky']) {
    writeFileSync(join(dir, 'personas', `${id}.md`), `---\nlabel: ${id}\n---\n\n## 性格\n${id} 的语气。\n`, 'utf8');
  }
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg), 'utf8');
  if (Object.keys(sessions).length) {
    writeFileSync(join(dir, 'sessions.json'), JSON.stringify({ chats: sessions }), 'utf8');
  }
  process.env.DSH_ROOST_DATA = dir;
  const routes = new Map();
  const fakeCtx = {
    agents: { get: () => null, list: () => [], create: async () => ({ id: 'a', ctx: {} }) },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: noop },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return noop; } },
    config: {},
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    effect: (cb, label) => {
      if (String(label).includes('收消息服务')) return noop;
      const off = cb();
      return typeof off === 'function' ? off : noop;
    },
    on: () => noop,
  };
  const url = new URL('../src/host.js', import.meta.url);
  url.searchParams.set('t', String(Date.now()) + Math.random());
  const host = await import(url.href);
  const off = host.apply(fakeCtx);
  const call = async (path, { method = 'GET', body = null } = {}) => {
    const handler = routes.get('/roost/api' + path.split('?')[0]);
    if (!handler) throw new Error(`路由没注册：${path}`);
    const chunks = [];
    const headers = {};
    const res = new Writable({ write(c, e, cb) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, e)); cb(); } });
    res.statusCode = 0;
    res.setHeader = (k, v) => { headers[String(k).toLowerCase()] = v; };
    res.writeHead = (code, h) => { res.statusCode = code; Object.assign(headers, h || {}); return res; };
    const req = {
      url: path, method,
      headers: { host: '127.0.0.1:17321', 'sec-fetch-site': 'same-origin' },
      [Symbol.asyncIterator]: async function* () { if (body) yield Buffer.from(JSON.stringify(body)); },
    };
    await handler(req, res, { id: 'test-owner', principal: { kind: 'owner' } });
    const raw = Buffer.concat(chunks);
    return { status: res.statusCode, json: raw.length ? JSON.parse(raw.toString('utf8')) : null };
  };
  const readSessions = () => JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8')).chats || {};
  const readCfg = () => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  return { dir, call, off, readSessions, readCfg };
}

test('配置：persona.switchNewSession 默认 false、旧盘零迁移、归一化 fail-closed 且可落盘', () => {
  assert.equal(DEFAULTS.persona.switchNewSession, false);
  const dir = mkdtempSync(join(tmpdir(), 'roost-009-pcfg-'));
  try {
    withDataDir(dir, () => {
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ persona: { current: 'default' } }), 'utf8');
      const old = loadConfig();
      assert.equal(old.persona.switchNewSession, false, '缺键归 false');
      assert.equal(publicConfig(old).persona.switchNewSession, false, 'publicConfig 带出');

      for (const [v, want] of [[true, true], ['true', true], [' TRUE ', true], [false, false], ['false', false], [1, false], [{}, false], [null, false], [undefined, false]]) {
        const box = { switchNewSession: v };
        normalizePersonaSwitchSession(box);
        assert.equal(box.switchNewSession, want, `switchNewSession=${JSON.stringify(v)}`);
      }
      const snap = { switchNewSession: 'true', current: 'teacher' };
      normalizePersonaSwitchSession(snap);
      assert.deepEqual(snap, { switchNewSession: true, current: 'teacher' }, '归一化只改目标键并保持幂等');

      saveConfig({ persona: { switchNewSession: 'true' } });
      assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).persona.switchNewSession, true);
      saveConfig({ persona: { switchNewSession: 'false' } });
      assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).persona.switchNewSession, false);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('personaSwitchResetTarget：默认关 / 无 chatId / 同人格 / 新人格为空都不重置', () => {
  assert.equal(personaSwitchResetTarget({ enabled: false, chatId: 'g1', prevPersona: 'default', nextPersona: 'teacher' }), '');
  assert.equal(personaSwitchResetTarget({ enabled: 'true', chatId: 'g1', prevPersona: 'default', nextPersona: 'teacher' }), '', '只认显式布尔 true');
  assert.equal(personaSwitchResetTarget({ enabled: true, chatId: '', prevPersona: 'default', nextPersona: 'teacher' }), '', '全局无会话 id');
  assert.equal(personaSwitchResetTarget({ enabled: true, chatId: '  ', prevPersona: 'default', nextPersona: 'teacher' }), '');
  assert.equal(personaSwitchResetTarget({ enabled: true, chatId: 'g1', prevPersona: 'teacher', nextPersona: 'teacher' }), '', '同人格 no-op');
  assert.equal(personaSwitchResetTarget({ enabled: true, chatId: 'g1', prevPersona: 'default', nextPersona: '' }), '', '无新目标');
  assert.equal(personaSwitchResetTarget({ enabled: true, chatId: ' g1 ', prevPersona: 'default', nextPersona: 'teacher' }), 'g1');
});

test('路由 /personas/use：默认关不重置（旧行为）；开启后只重置目标会话，不动其他会话', async () => {
  const h1 = await bootHost({
    cfg: { persona: { current: 'default', byChat: {} } },
    sessions: {
      群A: { sessionId: 'sess-A', preset: 'roost-social', title: 'A', kind: 'group', at: 1 },
      群B: { sessionId: 'sess-B', preset: 'roost-social', title: 'B', kind: 'group', at: 1 },
    },
  });
  try {
    const r = await h1.call('/personas/use', { method: 'POST', body: { id: 'teacher', chatId: '群A' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.byChat.群A, 'teacher');
    assert.equal(h1.readSessions().群A.sessionId, 'sess-A', '默认关：映射原样保留');
    assert.equal(h1.readSessions().群B.sessionId, 'sess-B');
  } finally { h1.off?.(); }

  const h2 = await bootHost({
    cfg: { persona: { current: 'default', byChat: {}, switchNewSession: true } },
    sessions: {
      群A: { sessionId: 'sess-A', preset: 'roost-social', title: 'A', kind: 'group', at: 1 },
      群B: { sessionId: 'sess-B', preset: 'roost-social', title: 'B', kind: 'group', at: 1 },
    },
  });
  try {
    const r = await h2.call('/personas/use', { method: 'POST', body: { id: 'teacher', chatId: '群A' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.byChat.群A, 'teacher');
    const s = h2.readSessions();
    assert.equal(s.群A.sessionId, '', '开启后目标会话映射被清（下一轮新开会话）');
    assert.equal(s.群B.sessionId, 'sess-B', '其他会话不受影响（不误触全局）');
  } finally { h2.off?.(); }
});

test('路由 /personas/unuse：默认关不重置；开启后恢复全局人格时同样重置目标会话', async () => {
  const h1 = await bootHost({
    cfg: { persona: { current: 'default', byChat: { 群A: 'teacher' } } },
    sessions: {
      群A: { sessionId: 'sess-A', preset: 'roost-social', title: 'A', kind: 'group', at: 1 },
      群B: { sessionId: 'sess-B', preset: 'roost-social', title: 'B', kind: 'group', at: 1 },
    },
  });
  try {
    const r = await h1.call('/personas/unuse', { method: 'POST', body: { chatId: '群A' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.byChat.群A, undefined);
    assert.equal(h1.readSessions().群A.sessionId, 'sess-A', '默认关：取消指定不重置');
  } finally { h1.off?.(); }

  const h2 = await bootHost({
    cfg: { persona: { current: 'default', byChat: { 群A: 'teacher' }, switchNewSession: true } },
    sessions: {
      群A: { sessionId: 'sess-A', preset: 'roost-social', title: 'A', kind: 'group', at: 1 },
      群B: { sessionId: 'sess-B', preset: 'roost-social', title: 'B', kind: 'group', at: 1 },
    },
  });
  try {
    const r = await h2.call('/personas/unuse', { method: 'POST', body: { chatId: '群A' } });
    assert.equal(r.status, 200);
    const s = h2.readSessions();
    assert.equal(s.群A.sessionId, '', 'unuse 回到默认人格同样重置');
    assert.equal(s.群B.sessionId, 'sess-B');
  } finally { h2.off?.(); }
});

test('同人格 no-op / 切换失败 / 本来跟随全局的 unuse 都不重置', async () => {
  const h = await bootHost({
    cfg: { persona: { current: 'default', byChat: { 群A: 'teacher' }, switchNewSession: true } },
    sessions: {
      群A: { sessionId: 'sess-A', preset: 'roost-social', title: 'A', kind: 'group', at: 1 },
      群B: { sessionId: 'sess-B', preset: 'roost-social', title: 'B', kind: 'group', at: 1 },
    },
  });
  try {
    const same = await h.call('/personas/use', { method: 'POST', body: { id: 'teacher', chatId: '群A' } });
    assert.equal(same.status, 200);
    assert.equal(h.readSessions().群A.sessionId, 'sess-A', '切同一人格 no-op 不重置');

    const bad = await h.call('/personas/use', { method: 'POST', body: { id: '没有这个人格', chatId: '群A' } });
    assert.equal(bad.status, 404);
    assert.equal(h.readSessions().群A.sessionId, 'sess-A', '失败切换不重置');

    const noOverride = await h.call('/personas/unuse', { method: 'POST', body: { chatId: '群B' } });
    assert.equal(noOverride.status, 200);
    assert.equal(h.readSessions().群B.sessionId, 'sess-B', '本来就跟随全局（默认人格）不重置');
  } finally { h.off?.(); }
});

test('全局 /personas/use（无 chatId）：开启后也不清任何会话映射，只改当前人格', async () => {
  const h = await bootHost({
    cfg: { persona: { current: 'default', byChat: {}, switchNewSession: true } },
    sessions: {
      群A: { sessionId: 'sess-A', preset: 'roost-social', title: 'A', kind: 'group', at: 1 },
      群B: { sessionId: 'sess-B', preset: 'roost-social', title: 'B', kind: 'group', at: 1 },
    },
  });
  try {
    const r = await h.call('/personas/use', { method: 'POST', body: { id: 'teacher' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.current, 'teacher');
    const s = h.readSessions();
    assert.equal(s.群A.sessionId, 'sess-A', '全局切换无单会话 chatId，不能乱清');
    assert.equal(s.群B.sessionId, 'sess-B');
  } finally { h.off?.(); }
});

test('bySender 优先级与配置不受路由切换影响（只改 byChat/current，保留 bySender）', async () => {
  const h = await bootHost({
    cfg: {
      persona: { current: 'default', byChat: {}, bySender: { u1: 'snarky' }, switchNewSession: true },
    },
    sessions: {
      群A: { sessionId: 'sess-A', preset: 'roost-social', title: 'A', kind: 'group', at: 1 },
    },
  });
  try {
    const r = await h.call('/personas/use', { method: 'POST', body: { id: 'teacher', chatId: '群A' } });
    assert.equal(r.status, 200);
    assert.deepEqual(h.readCfg().persona.bySender, { u1: 'snarky' }, 'bySender 层原样保留');
    assert.equal(h.readSessions().群A.sessionId, '', '只重置本次目标会话');
  } finally { h.off?.(); }
});

test('接线：各切换入口区分 personaKey 与 sessionKey 并走会话重置，且 resetSessionFor 清模型套用状态', async () => {
  const src = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  /** 扩展 onSwitched 改由 runExtPersonaSwitch 收尾后调 resetSessionFor，面板与聊天仍走 resetSessionAfterPersonaSwitch */
  const calls = src.split('resetSessionAfterPersonaSwitch(').length - 1;
  assert.ok(calls >= 5, `定义 + use/unuse/聊天 clear+match 共 5 处出现，实际 ${calls}`);

  const useStart = src.indexOf("route('/personas/use'");
  const useEnd = src.indexOf("route('/workspace'", useStart);
  assert.ok(useStart > 0 && useEnd > useStart);
  const useBlock = src.slice(useStart, useEnd);
  assert.match(useBlock, /const keys = chatId \? resolveChatKeys\(chatId\)/, 'use 先解析传入键为 personaKey 与 sessionKey');
  assert.match(useBlock, /nextByChatWithKeys\(next\.persona\.byChat, \{ personaKey, sessionKey \}, id\)/, 'byChat 只写 canonical personaKey 并迁移旧 sessionKey 键');
  assert.match(useBlock, /resetSessionAfterPersonaSwitch\(personaKey, prevSessionPersona, nextSessionPersona, sessionKey\)/);
  assert.match(useBlock, /pickSessionPersonaId\(cfg\.persona, keywordPick, personaKey, sessionKey\)/, '切换前按含临时选择与原/旧键回退的实际人格比较');

  const unuseStart = src.indexOf("route('/personas/unuse'");
  const unuseEnd = src.indexOf("route('/personas/save'", unuseStart);
  const unuseBlock = src.slice(unuseStart, unuseEnd);
  assert.match(unuseBlock, /nextByChatWithKeys\(next\.persona\.byChat, \{ personaKey, sessionKey \}, ''\)/, 'unuse 同时清 personaKey 与 sessionKey 旧键');
  assert.match(unuseBlock, /resetSessionAfterPersonaSwitch\(personaKey, prevSessionPersona, nextSessionPersona, sessionKey\)/);

  const extStart = src.indexOf('onSwitched: ({ id, chatId, senderId, label, cleared })');
  const extEnd = src.indexOf('log: (m) => log.warn(m),', extStart);
  const extBlock = src.slice(extStart, extEnd);
  assert.match(src.slice(src.indexOf('const extPersonaHooks = createExtPersona('), extEnd), /extPersonaPrevCfg = cfg;/, '扩展切换前记录旧配置');
  assert.match(src.slice(src.indexOf('const extPersonaHooks = createExtPersona('), extEnd), /resolveKeys: \(k\) => resolveChatKeys\(k\)/, '扩展 configure 写映射前先做键解析');
  assert.match(extBlock, /runExtPersonaSwitch\(\{[\s\S]*?resolveKeys: resolveChatKeys, switchEnabled: cfg\.persona\?\.switchNewSession === true,[\s\S]*?resetSession: \(personaKey, sk, ids\) => resetSessionFor\(personaKey, sk, ids\)/, '带 chatId 才由 runExtPersonaSwitch 判定重置；全局/按人保持原行为');
  assert.match(extBlock, /if \(senderId\)[\s\S]*?return;/, 'senderId 分支不重置全部会话（只按 P1 作用域处理/延迟）');
  assert.match(extBlock, /runExtPersonaSwitch\(\{[\s\S]*?remember: \(sk, nextId\) => rememberPersonaForSession\(sk, nextId\)/, '扩展切/清人格后同步刷新会话人格缓存');

  const cmdAt = src.indexOf('const cmd = parseSwitchCommand(text, cfg.persona.command.prefix, names);');
  const cmdEnd = src.indexOf('由下一轮注入', cmdAt) > 0 ? src.indexOf('由下一轮注入', cmdAt) : cmdAt + 3000;
  const cmdBlock = src.slice(cmdAt, Math.max(cmdEnd, cmdAt + 1800));
  assert.ok(cmdBlock.indexOf('resetSessionAfterPersonaSwitch(chat.chatId, prevChatPersona, nextChatPersona, resetTargetId)') > 0);
  const clearAt = cmdBlock.indexOf("cmd.kind === 'clear'");
  const matchAt = cmdBlock.indexOf('else if (cmd.match)');
  const listAt = cmdBlock.indexOf("cmd.kind === 'list'");
  const firstReset = cmdBlock.indexOf('resetSessionAfterPersonaSwitch(');
  assert.ok(listAt < clearAt && clearAt < firstReset && firstReset < matchAt, 'list 不重置；clear/match 各自在改完临时选择后重置');
  assert.ok(cmdBlock.indexOf('resetSessionAfterPersonaSwitch(', firstReset + 1) > matchAt, 'match 分支同样重置');

  const resetFn = src.slice(src.indexOf('function resetSessionFor('), src.indexOf('function resetSessionAfterPersonaSwitch'));
  assert.match(resetFn, /sessionsStore\.set\(row\.chatId, '',/, '按实际命中的存储键清 sessionId');
  assert.match(resetFn, /const pA = resolveChatKeys\(chatId\);[\s\S]*?const pS = resolveChatKeys\(sessionKey\);/, 'resetSessionFor 同时解析尝试 sessionKey 与 chatId');
  assert.match(resetFn, /modelApplied\.delete\(sid\)/, '清模型套用标记，下一轮重新套用');
  assert.match(resetFn, /modelFailed\.delete\(sid\)/);
  assert.match(src, /const target = personaSwitchResetTarget\(\{[\s\S]*?enabled: cfg\.persona\?\.switchNewSession === true[\s\S]*?if \(!target\) return '';[\s\S]*?resetSessionFor\(personaKey, target, \[prevPersona, nextPersona\]\)/);

  const built = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');
  const moved = readFileSync(new URL('../src/host-persona-switch.js', import.meta.url), 'utf8');
  assert.ok(moved.includes('export function personaSwitchResetTarget('), '人格模块产物同步');
  assert.match(built, /export \{[^}]*\bpersonaSwitchResetTarget\b[^}]*\} from '\.\/host-persona-switch\.js'/, '宿主必须保留公开导出');
  assert.equal((await import('../src/host-persona-switch.js')).personaSwitchResetTarget, personaSwitchResetTarget, '同一函数，不复制实现');
  assert.ok(built.includes('resetSessionAfterPersonaSwitch('), '产物同步');

  /** 面板人格页有同一个开关（默认关） */
  const clientSrc = readClientSource('client-src/client.ts');
  assert.ok(clientSrc.includes('换人格时新开 DSH 会话'));
  assert.ok(clientSrc.includes('switchNewSession === true'));
  assert.ok(readFileSync(new URL('../client/client.js', import.meta.url), 'utf8').includes('换人格时新开 DSH 会话'), '客户端产物同步');
});
