/**
 * 069：
 *   1. 群唤醒只处理成功加锁的群（withAwake 传 free 给 wake，wakeGroups 按 onlyIds 过滤）；
 *   2. 群回复只展示错误类别（完整原因只进日志）；
 *   3. 旧测试随机路径修复见 media-cache-wiring.test.js T3。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { controlledFixture } from './controlled-turn-fixture.js';
import { createAwake } from '../src/awake.js';
import { createFakeChannel } from '../src/channel.js';
import * as permissions from '../src/permissions.js';

const HOST_JS = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-b69-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 系统回收 */ } });
  return dir;
};

function sliceBetween(src, a, b, label) {
  const i = src.indexOf(a);
  assert.ok(i >= 0, `找不到切片起点（${label}）：${a}`);
  const j = src.indexOf(b, i + a.length);
  assert.ok(j > i, `找不到切片终点（${label}）：${b}`);
  return src.slice(i, j);
}

/* ---------------- 1. withAwake 只唤醒成功加锁的群 ---------------- */

test('withAwake：B 群 running 时只唤醒 A 群，wake 收到 [A]，B 不重复发送', async (t) => {
  const dir = tmpDir(t);
  const f = controlledFixture(dir);
  let release;
  const gate = new Promise((r) => { release = r; });
  f.model = () => gate.then(() => ({ ok: true, text: '在的' }));
  const runningB = f.ask({ chatId: 'room', requestId: 'run-b', context: 'B 群回合进行中' });
  await sleep(10);
  assert.equal(f.calls.length, 1, 'B 群回合已进入模型调用');

  const { a, ch } = makeAwake(dir, ['room', 'room2']);
  const got = [];
  const out = await f.turns.withAwake(async (ids) => {
    got.push(ids);
    return a.wakeGroups(ids);
  }, ['room', 'room2']);
  assert.deepEqual(got, [['room2']], 'wake 只收到成功加锁的 A 群');
  assert.deepEqual(ch.sent.map((s) => s.target), ['room2'], '只向 A 群发送');
  assert.deepEqual(out.map((r) => r.chatId), ['room2'], '结果只含 A 群');

  release();
  await runningB;
});

function gatePair() {
  let release;
  const gate = new Promise((r) => { release = r; });
  return { gate, release };
}

async function expectOccupiedSkipsB(t, occupy) {
  const dir = tmpDir(t);
  const f = controlledFixture(dir);
  const { hold, release } = occupy(f);
  const got = [];
  const out = await f.turns.withAwake(async (ids) => { got.push(ids); return ids; }, ['room', 'room2']);
  assert.deepEqual(got, [['room2']], '被占的 B 群不进入唤醒列表');
  assert.deepEqual(out, ['room2']);
  release();
  await hold;
}

test('withAwake：B 群 pending 时只唤醒 A 群', async (t) => {
  await expectOccupiedSkipsB(t, (f) => {
    const { gate, release } = gatePair();
    const hold = f.turns.message({ body: { target: 'room', text: '测试消息' }, client: f.client }, () => gate);
    return { hold, release };
  });
});

test('withAwake：B 群 waking 时只唤醒 A 群', async (t) => {
  await expectOccupiedSkipsB(t, (f) => {
    const { gate, release } = gatePair();
    const hold = f.turns.withAwake(() => gate, ['room']);
    return { hold, release };
  });
});

test('withAwake：全部被占时返回 [] 且不调用 wake', async (t) => {
  const dir = tmpDir(t);
  const f = controlledFixture(dir);
  let release;
  const gate = new Promise((r) => { release = r; });
  const hold = f.turns.withAwake(() => gate, ['room', 'room2']);
  let called = 0;
  const out = await f.turns.withAwake(() => { called += 1; return 'x'; }, ['room', 'room2']);
  assert.deepEqual(out, []);
  assert.equal(called, 0, '无空闲群时不得调用 wake');
  release();
  await hold;
});

test('withAwake：缺省群列表保持旧互斥且无参调用 wake()', async (t) => {
  const dir = tmpDir(t);
  const f = controlledFixture(dir);
  let argCount = -1;
  const legacy = await f.turns.withAwake((...args) => {
    argCount = args.length;
    return f.ask({ chatId: 'room', requestId: 'a-legacy', context: '旧口径' });
  });
  assert.equal(legacy.status, 409, '缺省唤醒位期间同群仍互斥');
  assert.equal(argCount, 0, '缺省分支 wake 保持无参调用');

  let release;
  const gate = new Promise((r) => { release = r; });
  f.model = () => gate.then(() => ({ ok: true, text: '在的' }));
  const running = f.ask({ chatId: 'room', requestId: 'run-legacy', context: '占位' });
  await sleep(10);
  let called = 0;
  assert.deepEqual(await f.turns.withAwake(() => { called += 1; return 'x'; }), [], '有 running 时缺省分支不进入');
  assert.equal(called, 0);
  release();
  await running;
});

test('wakeGroups(onlyIds)：只处理集合内的群，不传保持全量', async (t) => {
  const dir = tmpDir(t);
  const { a, ch } = makeAwake(dir, ['A', 'B']);
  const onlyA = await a.wakeGroups(['A']);
  assert.deepEqual(onlyA.map((r) => r.chatId), ['A']);
  assert.deepEqual(ch.sent.map((s) => s.target), ['A'], '只 compose/send A 群');
  assert.equal(a.groupState('B').lastBotAt || 0, 0, 'B 群状态不被触碰');

  const onlyB = await a.wakeGroups(new Set(['B']));
  assert.deepEqual(onlyB.map((r) => r.chatId), ['B'], '接受 Set');
  assert.deepEqual(ch.sent.map((s) => s.target), ['A', 'B']);

  const before = ch.sent.length;
  assert.deepEqual(await a.wakeGroups(['C']), [], '集合外群不处理');
  assert.deepEqual(await a.wakeGroups([]), [], '空集合不处理任何群');
  assert.equal(ch.sent.length, before, '过滤后无匹配群不发消息');

  const dir2 = tmpDir(t);
  const { a: all, ch: chAll } = makeAwake(dir2, ['A', 'B']);
  const full = await all.wakeGroups();
  assert.deepEqual(full.map((r) => r.chatId).sort(), ['A', 'B'], '不传 onlyIds 仍全量处理');
  assert.deepEqual(chAll.sent.map((s) => s.target).sort(), ['A', 'B']);
});

/* ---------------- 2. 群回复只展示错误类别 ---------------- */

test('restrictAbortCategory：固定三类映射', () => {
  assert.equal(permissions.restrictAbortCategory('E_PTC_UNSUPPORTED x'), '当前会话预设暂不支持工具校验');
  assert.equal(permissions.restrictAbortCategory('当前为 PTC 预设'), '当前会话预设暂不支持工具校验');
  assert.equal(permissions.restrictAbortCategory({ code: 'E_TOOL_LIST_UNREADABLE', reason: 'x' }), '工具校验暂不可用');
  assert.equal(permissions.restrictAbortCategory('收走本地工具未落地：工具权限不兼容：缺少 tools.schemas'), '工具校验暂不可用');
  assert.equal(permissions.restrictAbortCategory('收走本地工具未落地：收工具抛异常：boom'), '工具校验暂不可用');
  assert.equal(permissions.restrictAbortCategory('收走本地工具未落地：工具限制未生效或定义已更换：cua_run_code'), '工具校验暂不可用');
  assert.equal(permissions.restrictAbortCategory('收走本地工具未落地：随机错误 xyz'), '工具权限校验未通过');
});

async function runAbortSlice({ log, chatId = 'room-1', reason = '清单读不到', payloadId = 'm1' }) {
  const slice = sliceBetween(HOST_JS, 'let restrictAbort =', 'awake.noteUser(', 'handleTurn restrict');
  const posts = [];
  const sandbox = {
    delegationTurn: { forced: false, keepReadOnly: false },
    capStore: { enabled: () => false },
    mode: 'chat',
    bucket: 'member',
    personaTools: null,
    subExtraAllow: [],
    chat: { chatId },
    agent: { session: { id: 's1' } },
    restore: null,
    restrictTurnTools: () => ({ ok: false, fatal: true, reason }),
    runRestrictTurnTools: (fn) => {
      try {
        const cut = fn();
        return cut && typeof cut === 'object' ? cut : { ok: false, reason: '收工具结果为空', fatal: true };
      } catch (e) {
        return { ok: false, reason: `收工具抛异常：${e?.message || e}`, fatal: true };
      }
    },
    restrictTurnSkipReason: (cut) => String(cut?.reason || ''),
    disposeRestrictTurnTools: () => {},
    restrictAbortCategory: permissions.restrictAbortCategory,
    postReply: async (payload, text, done, extra) => { posts.push({ text, done, extra }); return { ok: true }; },
    notePathError: () => {},
    payload: { id: payloadId },
    log,
  };
  const fn = new Function('sandbox', `with (sandbox) { return (async () => {\n${slice}\nreturn { proceed: true };\n})(); }`);
  await fn(sandbox);
  return posts;
}

test('群回复只展示错误类别，不含工具名/路径/异常原文；日志保留完整原因', async () => {
  const warns = [];
  const log = { warn: (m) => warns.push(String(m)), info() {}, debug() {} };
  const reason = '工具限制未生效或定义已更换：cua_run_code（/home/secret/roost/config.json）';
  const posts = await runAbortSlice({ log, chatId: 'g1', reason });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].text, '工具权限检查暂时没通过（工具校验暂不可用），这条先不回，稍后再试。');
  for (const leak of ['cua_run_code', '/home/secret', 'config.json', '工具限制未生效', '定义已更换']) {
    assert.equal(posts[0].text.includes(leak), false, `群回复不得泄露：${leak}`);
  }
  assert.ok(warns.some((w) => w.includes(reason)), '日志保留完整 restrictAbort');
});

test('PTC 预设与其他错误分别映射到固定类别', async () => {
  const log = { warn() {}, info() {}, debug() {} };
  const ptc = await runAbortSlice({ log, chatId: 'g-ptc', reason: 'E_PTC_UNSUPPORTED run_code 不可用' });
  assert.equal(ptc.length, 1);
  assert.equal(ptc[0].text, '工具权限检查暂时没通过（当前会话预设暂不支持工具校验），这条先不回，稍后再试。');
  assert.equal(ptc[0].text.includes('run_code'), false);

  const other = await runAbortSlice({ log, chatId: 'g-other', reason: '异常：/tmp/secret/file.js 读取失败' });
  assert.equal(other.length, 1);
  assert.equal(other[0].text, '工具权限检查暂时没通过（工具权限校验未通过），这条先不回，稍后再试。');
  assert.equal(other[0].text.includes('/tmp'), false);
  assert.equal(other[0].text.includes('file.js'), false);
});

test('同会话同类别只回一次，不同类别各回一次，不同会话仍回', async () => {
  const warns = [];
  const infos = [];
  const log = { warn: (m) => warns.push(String(m)), info: (m) => infos.push(String(m)), debug() {} };
  const r1 = await runAbortSlice({ log, chatId: 'g4', reason: '工具限制未生效或定义已更换：cua_run_code' });
  assert.equal(r1.length, 1);
  const r2 = await runAbortSlice({ log, chatId: 'g4', reason: '工具权限不兼容：缺少 tools.schemas' });
  assert.equal(r2.length, 0, '同会话同类别第二次静默');
  assert.ok(infos.some((m) => m.includes('本次静默')));
  const r3 = await runAbortSlice({ log, chatId: 'g4', reason: 'E_PTC_UNSUPPORTED run_code' });
  assert.equal(r3.length, 1, '不同类别仍回');
  const r4 = await runAbortSlice({ log, chatId: 'g4', reason: '未知内部错误 xyz' });
  assert.equal(r4.length, 1, '第三类仍回');
  const r5 = await runAbortSlice({ log, chatId: 'g5', reason: '工具限制未生效或定义已更换：cua_run_code' });
  assert.equal(r5.length, 1, '不同会话仍回');
  assert.ok(warns.some((w) => w.includes('cua_run_code')), '完整原因仍进日志');
});

/* ---------------- 工具 ---------------- */

function makeAwake(dir, groups) {
  const ch = createFakeChannel();
  const noon = () => {
    const d = new Date();
    d.setHours(14, 0, 0, 0);
    return d.getTime();
  };
  const a = createAwake({
    dataDir: dir,
    cfgOf: () => ({
      awake: {
        enabled: true, awakeFrom: 0, awakeTo: 0,
        maxPerGroupPerDay: 3, groupQuietMinutes: 45,
        groups: groups.map((chatId) => ({ chatId, name: `群${chatId}` })),
      },
    }),
    channelOf: () => ch,
    authzOf: () => true,
    contextOf: ({ chatId }) => ({ chatId, mood: { sociability: 1 }, agreements: ['周末看电影'], state: {} }),
    generate: async () => '有人吗',
    log: () => {},
    now: () => noon(),
  });
  return { a, ch };
}
