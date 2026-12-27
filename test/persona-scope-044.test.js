/**
 * 044：人格会话重置作用域（P1）与扩展清除人格收尾（P2-1）。
 *
 * 覆盖：
 *   · 按人改/清不带 chatId：只直接处理可确认归属的私聊会话；群/频道/来源不明会话登记待处理；
 *   · 延迟处理：发送者下次真实发言时按旧/新配置实际人格比较，变化才重置该会话并只给它写提示/缓存；
 *     未变化不动作、同发送者同会话幂等、他人发言不触发；
 *   · 显式 chatId 维持 036-2a 只影响目标会话；
 *   · 扩展 clear persona 回调 + 真实 runExtPersonaSwitch 收尾（按开关重置、清 keywordPick、刷新缓存、只影响目标会话）；
 *   · 源码接线（handleTurn 延迟处理、by-sender 路由传 sessionEntries/pending、全局 clear 用 switchNote）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  runBySenderPersonaChange, runPendingBySenderPersonaForTurn, runExtPersonaSwitch,
} from '../src/host.js';
import { createExtPersona } from '../src/ext-persona.js';
import { createSessions } from '../src/sessions.js';

const identityKeys = (k) => ({ chatId: k, sessionKey: k });

function seedEntries() {
  return [
    { chatId: 'alice', sessionKey: 'alice', originChatId: '', kind: 'c2c' },
    { chatId: 'bob', sessionKey: 'bob', originChatId: '', kind: 'c2c' },
    { chatId: 'G1', sessionKey: 'G1', originChatId: '', kind: 'group' },
    { chatId: 'G2', sessionKey: 'G2', originChatId: '', kind: 'group' },
  ];
}

test('044-1 按人指定不带 chatId：只处理可确认私聊会话；无关会话无提示/缓存，群会话进待处理', () => {
  const keywordPick = new Map();
  const keywordNote = new Map();
  const resets = [];
  const pending = new Map();
  const out = runBySenderPersonaChange({
    prevCfg: { persona: { current: 'default', bySender: { alice: 'teacher' }, byChat: {} } },
    cfg: { persona: { current: 'default', bySender: { alice: 'snarky' }, byChat: {} } },
    keywordPick, keywordNote,
    resolveKeys: identityKeys,
    sessionEntries: seedEntries,
    switchEnabled: true,
    resetSession: (pk, sk, ids) => resets.push([pk, sk, ids]),
    pending,
  }, 'alice', '', 'snarky');

  assert.equal(out.changed, 1);
  assert.equal(out.deferred, 3);
  assert.deepEqual(out.affected.map((x) => x.personaKey), ['alice'], '只直接处理 Alice 可确认的私聊会话');
  assert.deepEqual(resets, [['alice', 'alice', ['teacher', 'snarky']]], '只重置 Alice 会话的旧/新人格键');
  assert.deepEqual([...keywordNote.keys()], ['alice'], '提示不扩散到 Bob/群会话');
  assert.match(String(keywordNote.get('alice')), /snarky/);
  assert.equal(keywordPick.size, 0);
  assert.equal(pending.has('alice'), true, '未确认归属的会话登记到发送者待处理');
  assert.equal(pending.has('bob'), false, '不替无关发送者登记');
  assert.equal(pending.get('alice').prevPersona.bySender.alice, 'teacher', '保留旧配置快照供下次发言比较');
  assert.equal(pending.get('alice').id, 'snarky');
  assert.equal(pending.get('alice').done.has('alice'), true, 'API 已直接处理的私聊会话标记完成，下次发言不重复处理');
  const again = runPendingBySenderPersonaForTurn({
    pending, cfg: { persona: { current: 'default', bySender: { alice: 'snarky' }, byChat: {} } },
    keywordPick, keywordNote, switchEnabled: true,
    resetSession: (pk, sk, ids) => resets.push([pk, sk, ids]),
  }, 'alice', 'alice', 'alice');
  assert.equal(again.skipped, true, '已确认处理过的会话幂等');
  assert.equal(resets.length, 1);
});

test('044-2 延迟处理：下次发言按旧/新人格比较，只重置该会话并只写它的提示/缓存；幂等且他人不触发', () => {
  const prevCfg = { persona: { current: 'default', bySender: { alice: 'teacher' }, byChat: { G2: 'teacher' } } };
  const cfg = { persona: { current: 'default', bySender: {}, byChat: { G2: 'teacher' } } };
  const keywordPick = new Map();
  const keywordNote = new Map();
  const resets = [];
  const remembered = [];
  const pending = new Map();
  const change = runBySenderPersonaChange({
    prevCfg, cfg, keywordPick, keywordNote,
    resolveKeys: identityKeys,
    sessionEntries: () => seedEntries().filter((e) => e.kind === 'group'),
    switchEnabled: true,
    resetSession: (pk, sk, ids) => resets.push([pk, sk, ids]),
    pending,
  }, 'alice', '', '');
  assert.equal(change.changed, 0, '群会话都不直接处理');
  assert.equal(keywordNote.size, 0, 'API 调用时未确认会话不写任何提示');
  assert.equal(pending.has('alice'), true);

  const deps = {
    pending, cfg, keywordPick, keywordNote,
    switchEnabled: true,
    resetSession: (pk, sk, ids) => resets.push([pk, sk, ids]),
    remember: (sk, id) => remembered.push([sk, id]),
  };
  const r1 = runPendingBySenderPersonaForTurn(deps, 'alice', 'G1', 'G1');
  assert.equal(r1.changed, true);
  assert.deepEqual(resets, [['G1', 'G1', ['teacher', 'default']]], '只在 Alice 发言的 G1 按旧/新人格键重置');
  assert.deepEqual([...keywordNote.keys()], ['G1'], '只给 G1 写提示');
  assert.match(String(keywordNote.get('G1')), /回到全局设定/);
  assert.deepEqual(remembered, [['G1', 'default']], '只刷新该会话缓存');

  const r2 = runPendingBySenderPersonaForTurn(deps, 'alice', 'G1', 'G1');
  assert.equal(r2.changed, false);
  assert.equal(r2.skipped, true, '同一发送者同一会话只处理一次');
  assert.equal(resets.length, 1);
  assert.equal(remembered.length, 1);

  const bobRes = runPendingBySenderPersonaForTurn(deps, 'bob', 'G1', 'G1');
  assert.equal(bobRes.changed, false, 'Bob 同群发言不受影响');
  assert.equal(resets.length, 1);

  const g2 = runPendingBySenderPersonaForTurn(deps, 'alice', 'G2', 'G2');
  assert.equal(g2.changed, false, 'G2 由 byChat teacher 兜底：旧/新实际人格相同，不动作');
  assert.equal(g2.prevId, 'teacher');
  assert.equal(g2.nextId, 'teacher');
  assert.equal(keywordNote.has('G2'), false);
  assert.equal(resets.length, 1);
});

test('044-3 延迟处理在开关关闭时不清会话，但仍只给该会话写提示/缓存', () => {
  const pending = new Map();
  const keywordNote = new Map();
  const resets = [];
  const remembered = [];
  runBySenderPersonaChange({
    prevCfg: { persona: { current: 'default', bySender: { alice: 'teacher' }, byChat: {} } },
    cfg: { persona: { current: 'default', bySender: { alice: 'snarky' }, byChat: {} } },
    keywordPick: new Map(), keywordNote,
    resolveKeys: identityKeys,
    sessionEntries: () => seedEntries().filter((e) => e.kind === 'group'),
    switchEnabled: false,
    resetSession: (pk, sk, ids) => resets.push([pk, sk, ids]),
    pending,
  }, 'alice', '', 'snarky');
  assert.equal(keywordNote.size, 0, 'API 调用时未确认群会话无提示');
  const r = runPendingBySenderPersonaForTurn({
    pending, cfg: { persona: { current: 'default', bySender: { alice: 'snarky' }, byChat: {} } },
    keywordPick: new Map(), keywordNote,
    switchEnabled: false,
    resetSession: (pk, sk, ids) => resets.push([pk, sk, ids]),
    remember: (sk, id) => remembered.push([sk, id]),
  }, 'alice', 'G1', 'G1');
  assert.equal(r.changed, true);
  assert.deepEqual(resets, [], 'switchNewSession 关闭时不得清会话');
  assert.deepEqual([...keywordNote.keys()], ['G1']);
  assert.deepEqual(remembered, [['G1', 'snarky']]);
});

test('044-4 按人改/清带 chatId（显式）：只影响目标会话，不扫其它会话、不登记延迟', () => {
  const keywordNote = new Map();
  const resets = [];
  const pending = new Map();
  const out = runBySenderPersonaChange({
    prevCfg: { persona: { current: 'default', bySender: { alice: 'teacher' }, byChat: {} } },
    cfg: { persona: { current: 'default', bySender: { alice: 'snarky' }, byChat: {} } },
    keywordPick: new Map(), keywordNote,
    resolveKeys: identityKeys,
    sessionEntries: seedEntries,
    switchEnabled: true,
    resetSession: (pk, sk, ids) => resets.push([pk, sk, ids]),
    pending,
  }, 'alice', 'G1', 'snarky');
  assert.equal(out.changed, 1);
  assert.deepEqual(out.affected.map((x) => x.personaKey), ['G1']);
  assert.deepEqual(resets, [['G1', 'G1', ['teacher', 'snarky']]]);
  assert.deepEqual([...keywordNote.keys()], ['G1']);
  assert.equal(pending.size, 0, '显式 chatId 不登记延迟');

  keywordNote.clear();
  resets.length = 0;
  const off = runBySenderPersonaChange({
    prevCfg: { persona: { current: 'default', bySender: { alice: 'teacher' }, byChat: {} } },
    cfg: { persona: { current: 'default', bySender: { alice: 'snarky' }, byChat: {} } },
    keywordPick: new Map(), keywordNote,
    resolveKeys: identityKeys,
    sessionEntries: seedEntries,
    switchEnabled: false,
    resetSession: (pk, sk, ids) => resets.push([pk, sk, ids]),
    pending,
  }, 'alice', 'G1', 'snarky');
  assert.equal(off.changed, 1);
  assert.deepEqual(resets, [], '开关关闭不清会话');
  assert.deepEqual([...keywordNote.keys()], ['G1'], '只有目标会话收到提示');
  assert.equal(keywordNote.has('alice'), false);
  assert.equal(keywordNote.has('bob'), false);
});

function seedStore(store, rows) {
  for (const [k, v] of Object.entries(rows)) {
    store.set(k, v.sessionId, { preset: v.preset || '', title: v.title || '', kind: v.kind || '' });
  }
}

function clearStoreKey(store, key) {
  const e = store.getEntry(key);
  if (!e || !e.sessionId) return;
  store.set(key, '', { preset: e.preset, title: e.title, kind: e.kind, originChatId: e.originChatId });
}

function makeClearChain(switchOn) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-044-clear-'));
  const store = createSessions({ dataDir: dir });
  seedStore(store, {
    g1: { sessionId: 'sess-g1', preset: 'roost-social', title: 'G1', kind: 'group' },
    g2: { sessionId: 'sess-g2', preset: 'roost-social', title: 'G2', kind: 'group' },
  });
  let cfg = {
    persona: { current: 'default', byChat: { g1: 'teacher' }, bySender: {}, switchNewSession: switchOn },
    model: { default: {}, byChat: {} },
  };
  let prevCfg = null;
  const keywordPick = new Map([['g1', 'snarky']]);
  const keywordNote = new Map();
  const cache = new Map([['g1', 'teacher']]);
  const resets = [];
  const switched = [];
  const api = createExtPersona({
    personas: { list: () => [{ id: 'default', label: 'default' }, { id: 'teacher', label: 'teacher' }], save() {} },
    cfgOf: () => cfg,
    loadDiskCfg: () => structuredClone(cfg),
    saveCfg: (next) => { prevCfg = structuredClone(cfg); cfg = structuredClone(next); return cfg; },
    onSwitched: (info) => {
      switched.push(info);
      runExtPersonaSwitch({
        prevCfg: prevCfg || {}, cfg, keywordPick, keywordNote,
        resolveKeys: identityKeys,
        switchEnabled: cfg.persona.switchNewSession === true,
        resetSession: (pk, sk, ids) => {
          resets.push([pk, sk, ids]);
          for (const k of [pk, sk]) for (const pid of ids) clearStoreKey(store, k);
        },
        remember: (sk, id) => cache.set(sk, id),
      }, info.chatId, info.label, { cleared: info.cleared === true });
    },
  });
  return { dir, store, api, keywordPick, keywordNote, cache, resets, switched, getCfg: () => cfg };
}

test('044-5 扩展 clear persona 全链路（开关开）：旧会话重置、临时 keywordPick 清除、缓存刷新、只影响目标会话', async (t) => {
  const h = makeClearChain(true);
  t.after(() => { try { rmSync(h.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {} });
  const r = await h.api['session.configure']({ body: { chatId: 'g1', clear: ['persona'] } });
  assert.equal(r.status, 200);
  assert.equal(h.switched.length, 1);
  assert.equal(h.switched[0].cleared, true);
  assert.equal(h.switched[0].id, 'default', '清掉会话覆盖后回落全局 default');
  assert.equal(h.keywordPick.has('g1'), false, '目标会话临时选择已清');
  assert.match(String(h.keywordNote.get('g1')), /回到全局设定/, '只给目标会话写回落提示');
  assert.equal(h.keywordNote.has('g2'), false, '其它会话无提示');
  assert.deepEqual(h.resets, [['g1', 'g1', ['snarky', 'default']]], '按旧/最终人格重置目标会话');
  assert.equal(h.store.getEntry('g1').sessionId, '', '旧会话被重置');
  assert.equal(h.store.getEntry('g2').sessionId, 'sess-g2', '其它会话不受影响');
  assert.equal(h.cache.get('g1'), 'default', '缓存刷新为最终人格');
  assert.equal(h.cache.has('g2'), false, '其它会话缓存不变');
});

test('044-6 扩展 clear persona 全链路（开关关）：不清会话但清临时选择/写提示/刷缓存', async (t) => {
  const h = makeClearChain(false);
  t.after(() => { try { rmSync(h.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {} });
  await h.api['session.configure']({ body: { chatId: 'g1', clear: ['persona'] } });
  assert.deepEqual(h.resets, [], '开关关闭不清会话');
  assert.equal(h.store.getEntry('g1').sessionId, 'sess-g1');
  assert.equal(h.keywordPick.has('g1'), false);
  assert.match(String(h.keywordNote.get('g1')), /回到全局设定/);
  assert.equal(h.cache.get('g1'), 'default');
  assert.equal(h.store.getEntry('g2').sessionId, 'sess-g2');
  assert.equal(h.keywordNote.has('g2'), false);
});

test('044-7 源码接线：handleTurn 延迟收尾 / by-sender 路由传参 / 全局清除走 switchNote', () => {
  const src = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const built = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');
  const ht = src.slice(src.indexOf('async function handleTurn(payload) {'), src.indexOf('function onInbound(payload) {'));
  assert.match(ht, /flushBySenderPersonaPendingForTurn\(chat\);/, 'handleTurn 轮次准备接入延迟按人收尾');
  assert.match(src, /function flushBySenderPersonaPendingForTurn\(chat: any\) \{[\s\S]*?runPendingBySenderPersonaForTurn\(\{[\s\S]*?pending: bySenderPersonaPending[\s\S]*?remember: rememberPersonaForSession/, '延迟收尾函数接线完整');
  const route = src.slice(src.indexOf("route('/personas/by-sender'"), src.indexOf("route('/personas/use'"));
  assert.match(route, /sessionEntries: logicalSessionEntriesForKeys/, 'by-sender 路由传可判定归属的会话条目');
  assert.match(route, /pending: bySenderPersonaPending/, 'by-sender 路由传延迟待处理表');
  assert.doesNotMatch(route, /sessionBases: logicalSessionBases/, '不得再对全部会话无差别扫描');
  const ext = src.slice(src.indexOf('onSwitched: ({ id, chatId, senderId, label, cleared })'), src.indexOf("const extMemoryEditHooks = createExtMemoryEdit("));
  assert.match(ext, /switchNote\.set\(label \|\| 'default'\)/, '全局清除走全局提示，不扫单会话');
  assert.match(ext, /if \(senderId\)[\s\S]*?runBySenderPersonaChange\([\s\S]*?return;/, '按人分支走 P1 作用域收尾');
  assert.ok(built.includes('runPendingBySenderPersonaForTurn'), '产物同步');
  assert.ok(built.includes('sessionEntries: logicalSessionEntriesForKeys'), '产物同步');
});
