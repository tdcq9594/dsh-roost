/**
 * 060 · 订阅中心 PR-S1 内核纯逻辑：T1–T16
 *
 * 全部用注入的 now / random / send / onSave，不碰磁盘、不碰 env。
 * 用动态 import 加载产物：修前（src/subscriptions.js 不存在）每条用例各自红，便于核对 16/16。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

/** 动态加载被测模块（修前产物不存在 → 每条用例各自红） */
async function load() {
  return import('../src/subscriptions.js');
}

const A = { platform: 'qq', botId: 'b1', selfId: 's1', type: 'group', id: 'g1' };
const B = { platform: 'qq', botId: 'b1', selfId: 's1', type: 'group', id: 'g2' };
const C = { platform: 'qq', botId: 'b1', selfId: 's1', type: 'group', id: 'g3' };
const ROOM_A = JSON.stringify(['qq', 'b1', 's1', 'group', 'g1']);
const ROOM_B = JSON.stringify(['qq', 'b1', 's1', 'group', 'g2']);
const ROOM_C = JSON.stringify(['qq', 'b1', 's1', 'group', 'g3']);

test('T1 digest 稳定：三次同参同值、24 位 hex、不同参不同值、JSON.stringify 口径', async () => {
  const { digest } = await load();
  const d1 = digest('x');
  assert.equal(d1, digest('x'));
  assert.equal(digest('x'), digest('x'));
  assert.equal(d1.length, 24);
  assert.match(d1, /^[0-9a-f]{24}$/);
  // 固定字符串哈希（sha256(JSON.stringify(['x'])).slice(0, 24)）
  assert.equal(d1, 'cd65ea2c2ad99e94a85b1b6d');
  const expected = createHash('sha256').update(JSON.stringify(['x'])).digest('hex').slice(0, 24);
  assert.equal(d1, expected);
  assert.notEqual(digest('a', 1), digest('a', '1'));
  assert.notEqual(digest(['a', 1]), digest(['a', '1']));
  assert.equal(digest(['a', 1]), digest(['a', 1]));
  assert.equal(digest('one', 's', 'f', 'e1'), '36d24d7cf28fb3964924b112');
  assert.notEqual(digest('one', 's', 'f', 'e1'), digest('one', 's', 'f', 'e2'));
});

test('T2 roomKeyOf/originFromKey 往返；非法键/字段 → null/false；normalizeOrigin 默认值', async () => {
  const { roomKeyOf, originFromKey, isValidOrigin, normalizeOrigin } = await load();
  assert.equal(roomKeyOf(A), '["qq","b1","s1","group","g1"]');
  assert.deepEqual(originFromKey(roomKeyOf(A)), {
    platform: 'qq',
    botId: 'b1',
    selfId: 's1',
    type: 'group',
    id: 'g1',
  });
  assert.deepEqual(originFromKey(roomKeyOf(B)), {
    platform: 'qq',
    botId: 'b1',
    selfId: 's1',
    type: 'group',
    id: 'g2',
  });
  assert.equal(originFromKey('x'), null);
  assert.equal(originFromKey('[]'), null);
  assert.equal(originFromKey(JSON.stringify(['qq', 'b1', 's1', 'bogus', 'g1'])), null);
  assert.equal(originFromKey(JSON.stringify(['qq', 'b1', 's1', 'group'])), null);
  assert.equal(originFromKey(42), null);

  assert.equal(isValidOrigin(A), true);
  assert.equal(isValidOrigin({ ...A, mode: 'one' }), true);
  assert.equal(isValidOrigin({ ...A, mode: 'all' }), true);
  assert.equal(isValidOrigin({ ...A, binding: 'b', memberId: 'm' }), true);
  assert.equal(isValidOrigin({ ...A, type: 'private' }), true);
  assert.equal(isValidOrigin({ ...A, type: 'channel' }), true);
  assert.equal(isValidOrigin({ ...A, platform: '' }), false);
  assert.equal(isValidOrigin({ ...A, platform: '   ' }), false);
  assert.equal(isValidOrigin({ ...A, botId: '' }), false);
  assert.equal(isValidOrigin({ ...A, selfId: '' }), false);
  assert.equal(isValidOrigin({ ...A, id: '  ' }), false);
  assert.equal(isValidOrigin({ ...A, type: 'bogus' }), false);
  assert.equal(isValidOrigin({ ...A, mode: 'weird' }), false);
  assert.equal(isValidOrigin({ ...A, binding: 5 }), false);
  assert.equal(isValidOrigin({ ...A, memberId: 5 }), false);
  assert.equal(isValidOrigin(null), false);
  assert.equal(isValidOrigin('x'), false);

  const n = normalizeOrigin({
    platform: ' qq ',
    botId: ' b1 ',
    selfId: ' s1 ',
    type: 'group',
    id: ' g1 ',
  });
  assert.deepEqual(n, {
    platform: 'qq',
    botId: 'b1',
    selfId: 's1',
    type: 'group',
    id: 'g1',
    binding: '',
    mode: 'all',
    memberId: '',
  });
  const n2 = normalizeOrigin({ ...A, mode: 'one', binding: ' bd ', memberId: ' m1 ' });
  assert.equal(n2.mode, 'one');
  assert.equal(n2.binding, 'bd');
  assert.equal(n2.memberId, 'm1');
  const raw = { ...A };
  normalizeOrigin(raw);
  assert.equal('binding' in raw, false, 'normalizeOrigin 不得改入参');
});

test('T3 backoffOf：1→5000 / 2→10000 / … / 6→120000 / 7→120000 / 0、-1、NaN → 5000', async () => {
  const { backoffOf } = await load();
  assert.equal(backoffOf(1), 5000);
  assert.equal(backoffOf(2), 10000);
  assert.equal(backoffOf(3), 20000);
  assert.equal(backoffOf(4), 40000);
  assert.equal(backoffOf(5), 80000);
  assert.equal(backoffOf(6), 120000);
  assert.equal(backoffOf(7), 120000);
  assert.equal(backoffOf(99), 120000);
  assert.equal(backoffOf(0), 5000);
  assert.equal(backoffOf(-1), 5000);
  assert.equal(backoffOf(NaN), 5000);
});

test('T4 all 模式：两个 origins 各投一次、2 receipts、2 行 report 带 ids 与 24 位 ref、无 content', async () => {
  const { createSubscriptionHub, reportRef } = await load();
  const sent = [];
  const source = {
    id: 's',
    name: '来源 S',
    features: () => [{ id: 'f', name: '功能 F', origins: [A, B] }],
  };
  const hub = createSubscriptionHub({
    now: () => 100000,
    send: async (target, content) => {
      sent.push({ target, content });
      return { ok: true, ids: [target.id === 'g1' ? 'm1' : 'm2'] };
    },
  });
  hub.register(source);
  assert.equal(hub.sourceOf('s'), source);
  assert.deepEqual(hub.sourceIds(), ['s']);

  const content = { text: '正文不应落盘', secret: 'x' };
  const r = await hub.publish('s', { feature: 'f', key: 'k1', content, source: A });
  assert.equal(r.ok, true);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((x) => x.target.id), ['g1', 'g2']);
  assert.equal(sent[0].content, content);
  assert.equal(r.receipts.length, 2);
  assert.deepEqual(r.receipts.map((x) => x.ids), [['m1'], ['m2']]);
  assert.deepEqual(r.receipts.map((x) => x.target.id), ['g1', 'g2']);

  const rows = hub.reportsSnapshot();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((x) => x.room), [ROOM_A, ROOM_B]);
  assert.deepEqual(rows.map((x) => x.ids), [['m1'], ['m2']]);
  for (const row of rows) {
    assert.equal(row.at, 100000);
    assert.equal(row.source, 's');
    assert.equal(row.feature, 'f');
    assert.equal(row.name, '功能 F');
    assert.equal(row.binding, '');
    assert.match(row.ref, /^[0-9a-f]{24}$/);
    assert.equal(row.ref, reportRef(row.room, 's', 'f', row.binding));
    assert.equal('content' in row, false, 'report 行不得存正文');
    assert.deepEqual(Object.keys(row).sort(), [
      'at',
      'binding',
      'feature',
      'ids',
      'name',
      'ref',
      'room',
      'source',
    ]);
  }
});

test('T5 幂等：同 key 再 publish 不调 send、receipts 空、reports 仍 2；换 key 再投一次', async () => {
  const { createSubscriptionHub } = await load();
  let calls = 0;
  const hub = createSubscriptionHub({
    now: () => 100000,
    send: (target) => {
      calls++;
      return { ok: true, ids: ['m-' + target.id] };
    },
  });
  hub.register({
    id: 's',
    name: 'S',
    features: () => [{ id: 'f', name: 'F', origins: [A, B] }],
  });
  const notice = { feature: 'f', key: 'k1', content: 'c', source: A };
  const r1 = await hub.publish('s', notice);
  assert.equal(r1.ok, true);
  assert.equal(r1.receipts.length, 2);
  assert.equal(calls, 2);
  assert.equal(hub.reportsSnapshot().length, 2);

  const r2 = await hub.publish('s', notice);
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.receipts, []);
  assert.equal(calls, 2, '重复 publish 不得再调 send');
  assert.equal(hub.reportsSnapshot().length, 2);

  const r3 = await hub.publish('s', { ...notice, key: 'k2' });
  assert.equal(r3.ok, true);
  assert.equal(r3.receipts.length, 2);
  assert.equal(calls, 4, '换 key 是另一事件，应再投');
  assert.equal(hub.reportsSnapshot().length, 4);
});

test('T6 one 模式：同事件只投 digest 字典序最小者；chosen 持久化；换 event 再投；新实例恢复仍只认 chosen', async () => {
  const { createSubscriptionHub, digest, roomKeyOf, ONE_TTL_MS } = await load();
  const sent = [];
  const mkSend = (log) => (target) => {
    log.push(roomKeyOf(target));
    return { ok: true, ids: ['m-' + target.id] };
  };
  const oneModeOrigins = [
    { ...A, mode: 'one' },
    { ...B, mode: 'one' },
  ];
  const hub = createSubscriptionHub({
    now: () => 500000,
    random: () => 0.01,
    send: mkSend(sent),
  });
  hub.register({ id: 's', name: 'S', features: () => [{ id: 'f', name: 'F', origins: oneModeOrigins }] });

  const oneKey = digest('one', 's', 'f', 'e1');
  const ranked = [ROOM_A, ROOM_B]
    .map((rk) => ({ rk, d: digest(oneKey, rk) }))
    .sort((x, y) => (x.d < y.d ? -1 : x.d > y.d ? 1 : 0));
  const expectedChosen = ranked[0].rk;
  assert.equal(expectedChosen, ROOM_B, '夹具：digest(oneKey, ROOM_B) 应小于 ROOM_A');

  const notice = {
    feature: 'f',
    key: 'k1',
    content: { n: 1 },
    source: A,
    distribution: { event: 'e1', candidates: [] },
  };
  const r1 = await hub.publish('s', notice);
  assert.equal(r1.ok, true);
  assert.equal(sent.length, 1, 'one 模式同事件只投一处');
  assert.equal(sent[0], expectedChosen);
  assert.deepEqual(r1.receipts.map((x) => roomKeyOf(x.target)), [expectedChosen]);
  assert.equal(r1.receipts.length, 1);
  assert.equal(hub.dispatchSnapshot().one[oneKey].chosen, expectedChosen);
  assert.equal(hub.dispatchSnapshot().one[oneKey].expires, 500000 + ONE_TTL_MS);

  // 同 key 同事件再 publish：0 次
  const r1b = await hub.publish('s', notice);
  assert.equal(r1b.ok, true);
  assert.deepEqual(r1b.receipts, []);
  assert.equal(sent.length, 1);

  // 同事件换新 key（新 notice）：仍只投原 chosen 一处
  const r1c = await hub.publish('s', { ...notice, key: 'k2' });
  assert.equal(r1c.ok, true);
  assert.equal(r1c.receipts.length, 1);
  assert.equal(sent.length, 2);
  assert.equal(sent[1], expectedChosen);

  // 换 event e2 才会再投一次（新 oneKey）
  const r2 = await hub.publish('s', {
    ...notice,
    key: 'k3',
    distribution: { event: 'e2', candidates: [] },
  });
  assert.equal(r2.ok, true);
  assert.equal(sent.length, 3);
  assert.equal(r2.receipts.length, 1);
  const oneKey2 = digest('one', 's', 'f', 'e2');
  assert.equal(sent[2], hub.dispatchSnapshot().one[oneKey2].chosen);

  // 新实例用 initial.dispatch 恢复：同事件仍只认原 chosen（不重新抽签）
  const snap = hub.dispatchSnapshot();
  const sent2 = [];
  const hub2 = createSubscriptionHub({
    now: () => 500000,
    random: () => 0.01,
    send: mkSend(sent2),
    initial: { dispatch: snap },
  });
  hub2.register({
    id: 's',
    name: 'S',
    features: () => [{ id: 'f', name: 'F', origins: oneModeOrigins }],
  });
  const r3 = await hub2.publish('s', { ...notice, key: 'k4' });
  assert.equal(r3.ok, true);
  assert.equal(sent2.length, 1);
  assert.equal(sent2[0], expectedChosen);

  // 强证据：把持久化的 chosen 改成 A 后，新实例必须投 A（证明读 dispatch.one 而不是重算 digest）
  const forced = hub.dispatchSnapshot();
  forced.one[oneKey].chosen = ROOM_A;
  const sent3 = [];
  const hub3 = createSubscriptionHub({
    now: () => 500000,
    random: () => 0.01,
    send: mkSend(sent3),
    initial: { dispatch: forced },
  });
  hub3.register({
    id: 's',
    name: 'S',
    features: () => [{ id: 'f', name: 'F', origins: oneModeOrigins }],
  });
  const r4 = await hub3.publish('s', { ...notice, key: 'k5' });
  assert.equal(r4.ok, true);
  assert.equal(sent3.length, 1);
  assert.equal(sent3[0], ROOM_A);
});

test('T7 失败重试与退避：attempts/retryAt、退避期内不调 send、过退避点成功、6 次失败后彻底放弃', async () => {
  const { createSubscriptionHub, digest } = await load();
  let now = 10000;
  let calls = 0;
  let mode = 'fail';
  const hub = createSubscriptionHub({
    now: () => now,
    send: () => {
      calls++;
      if (mode === 'fail') return { ok: false };
      return { ok: true, ids: ['m-ok'] };
    },
  });
  hub.register({ id: 's', name: 'S', features: () => [{ id: 'f', name: 'F', origins: [A] }] });
  const notice = { feature: 'f', key: 'k1', content: 'c', source: A };
  const lk = digest('s', 'f', ROOM_A, 'k1');

  const r1 = await hub.publish('s', notice);
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.receipts, []);
  assert.equal(calls, 1);
  let en = hub.dispatchSnapshot().ledger[lk];
  assert.equal(en.attempts, 1);
  assert.equal(en.retryAt, now + 5000);
  assert.notEqual(en.done, true);

  // 退避期内不调 send
  now += 1000;
  const r2 = await hub.publish('s', notice);
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.receipts, []);
  assert.equal(calls, 1);

  // 过退避点成功投递
  now += 4001; // 累计 +5001
  mode = 'ok';
  const r3 = await hub.publish('s', notice);
  assert.equal(r3.ok, true);
  assert.equal(r3.receipts.length, 1);
  assert.deepEqual(r3.receipts[0].ids, ['m-ok']);
  assert.equal(calls, 2);
  en = hub.dispatchSnapshot().ledger[lk];
  assert.equal(en.done, true);
  assert.equal(en.attempts, 2);
  assert.deepEqual(en.ids, ['m-ok']);
  assert.equal(hub.reportsSnapshot().length, 1);

  // 连续失败 6 次后，第 7 次不再调 send（到退避点也不重试，直接丢弃）
  let now2 = 50000;
  let calls2 = 0;
  const hub2 = createSubscriptionHub({
    now: () => now2,
    send: () => {
      calls2++;
      return { ok: false };
    },
  });
  hub2.register({ id: 's', name: 'S', features: () => [{ id: 'f', name: 'F', origins: [A] }] });
  const lk2 = digest('s', 'f', ROOM_A, 'kx');
  for (let i = 1; i <= 6; i++) {
    const rr = await hub2.publish('s', { feature: 'f', key: 'kx', content: 'c', source: A });
    assert.equal(rr.ok, true);
    assert.deepEqual(rr.receipts, []);
    const e = hub2.dispatchSnapshot().ledger[lk2];
    assert.equal(e.attempts, i, `第 ${i} 次失败 attempts 应为 ${i}`);
    now2 = e.retryAt + 1;
  }
  assert.equal(calls2, 6);
  assert.equal(hub2.dispatchSnapshot().ledger[lk2].attempts, 6);

  const r7 = await hub2.publish('s', { feature: 'f', key: 'kx', content: 'c', source: A });
  assert.equal(r7.ok, true);
  assert.deepEqual(r7.receipts, []);
  assert.equal(calls2, 6, '第 7 次发布不得再调 send');
  assert.equal(hub2.dispatchSnapshot().ledger[lk2], undefined, '放弃后 entry 应被删除');
});

test('T8 send 抛错 = 失败（不 reject）；publish 仍返回 {ok:true, receipts:[]}；未注入 send 视为失败', async () => {
  const { createSubscriptionHub, digest } = await load();
  const hub = createSubscriptionHub({
    now: () => 2000,
    send: async () => {
      throw new Error('net down');
    },
  });
  hub.register({ id: 's', name: 'S', features: () => [{ id: 'f', name: 'F', origins: [A] }] });
  const r = await hub.publish('s', { feature: 'f', key: 'k1', content: 'c', source: A });
  assert.equal(r.ok, true);
  assert.deepEqual(r.receipts, []);
  const en = hub.dispatchSnapshot().ledger[digest('s', 'f', ROOM_A, 'k1')];
  assert.equal(en.attempts, 1);
  assert.equal(en.retryAt, 2000 + 5000);
  assert.equal(hub.reportsSnapshot().length, 0);

  const hub2 = createSubscriptionHub({ now: () => 2000 });
  hub2.register({ id: 's', name: 'S', features: () => [{ id: 'f', name: 'F', origins: [A] }] });
  const r2 = await hub2.publish('s', { feature: 'f', key: 'k1', content: 'c', source: A });
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.receipts, []);
  const en2 = hub2.dispatchSnapshot().ledger[digest('s', 'f', ROOM_A, 'k1')];
  assert.equal(en2.attempts, 1);
  assert.equal(en2.retryAt, 2000 + 5000);
});

test('T9 canDeliver=false 跳过：不调 send、无 report、不占 ledger；之后 true 同 key 仍能投', async () => {
  const { createSubscriptionHub } = await load();
  let allow = false;
  let calls = 0;
  const seenTargets = [];
  const hub = createSubscriptionHub({
    now: () => 1000,
    canDeliver: (target) => {
      seenTargets.push(target.id);
      return allow;
    },
    send: () => {
      calls++;
      return { ok: true, ids: ['m1'] };
    },
  });
  hub.register({ id: 's', name: 'S', features: () => [{ id: 'f', name: 'F', origins: [A] }] });
  const notice = { feature: 'f', key: 'k1', content: 'c', source: A };

  const r1 = await hub.publish('s', notice);
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.receipts, []);
  assert.equal(calls, 0);
  assert.deepEqual(seenTargets, ['g1']);
  assert.equal(hub.reportsSnapshot().length, 0);
  assert.deepEqual(hub.dispatchSnapshot().ledger, {});

  allow = true;
  const r2 = await hub.publish('s', notice);
  assert.equal(r2.ok, true);
  assert.equal(r2.receipts.length, 1);
  assert.equal(calls, 1);
  assert.equal(hub.reportsSnapshot().length, 1);
});

test('T10 distribution.candidates 限定：只投候选内目标；全不匹配 → 不投', async () => {
  const { createSubscriptionHub, roomKeyOf } = await load();
  const sent = [];
  const hub = createSubscriptionHub({
    now: () => 1000,
    send: (target) => {
      sent.push(roomKeyOf(target));
      return { ok: true, ids: ['m-' + target.id] };
    },
  });
  hub.register({ id: 's', name: 'S', features: () => [{ id: 'f', name: 'F', origins: [A, B] }] });

  const r1 = await hub.publish('s', {
    feature: 'f',
    key: 'k1',
    content: 'c',
    source: A,
    distribution: { event: 'e1', candidates: [ROOM_A] },
  });
  assert.equal(r1.ok, true);
  assert.deepEqual(sent, [ROOM_A]);
  assert.equal(r1.receipts.length, 1);

  const r2 = await hub.publish('s', {
    feature: 'f',
    key: 'k2',
    content: 'c',
    source: A,
    distribution: { event: 'e1', candidates: [ROOM_C] },
  });
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.receipts, []);
  assert.deepEqual(sent, [ROOM_A], '候选全不匹配不得投');
});

test('T11 计划覆盖 feature.origins；retired:true / routes 空 → 回退 origins', async () => {
  const { createSubscriptionHub } = await load();
  const mk = (routes) => {
    const sent = [];
    const hub = createSubscriptionHub({
      now: () => 1000,
      send: (target) => {
        sent.push(target.id);
        return { ok: true, ids: ['m-' + target.id] };
      },
      initial: { routes },
    });
    hub.register({
      id: 's',
      name: 'S',
      features: () => [{ id: 'f', name: 'F', origins: [A, B] }],
    });
    return { hub, sent };
  };

  const routes1 = { plans: { 's:f': { routes: [{ mode: 'all', targets: [ROOM_C] }] } } };
  const snapshot1 = JSON.parse(JSON.stringify(routes1));
  const p1 = mk(routes1);
  const r1 = await p1.hub.publish('s', { feature: 'f', key: 'k1', content: 'c', source: A });
  assert.equal(r1.ok, true);
  assert.deepEqual(p1.sent, ['g3'], '计划存在时只投计划目标，不投 origins 里的 A/B');
  assert.equal(r1.receipts.length, 1);
  assert.deepEqual(routes1, snapshot1, 'initial.routes 不得被改');
  assert.deepEqual(p1.hub.routesSnapshot(), snapshot1);

  const p2 = mk({
    plans: { 's:f': { retired: true, routes: [{ mode: 'all', targets: [ROOM_C] }] } },
  });
  const r2 = await p2.hub.publish('s', { feature: 'f', key: 'k1', content: 'c', source: A });
  assert.equal(r2.ok, true);
  assert.deepEqual(p2.sent.sort(), ['g1', 'g2'], 'retired:true 应回退 origins');
  assert.equal(r2.receipts.length, 2);

  const p3 = mk({ plans: { 's:f': { routes: [] } } });
  const r3 = await p3.hub.publish('s', { feature: 'f', key: 'k1', content: 'c', source: A });
  assert.equal(r3.ok, true);
  assert.deepEqual(p3.sent.sort(), ['g1', 'g2'], 'routes 为空数组也应回退 origins');
});

test('T12 chance：0 恒跳、100 恒投、50 按注入 random 判定', async () => {
  const { createSubscriptionHub } = await load();
  let rnd = 0.6;
  const build = (chance) => {
    const sent = [];
    const hub = createSubscriptionHub({
      now: () => 1000,
      random: () => rnd,
      send: (target) => {
        sent.push(target.id);
        return { ok: true, ids: ['m-' + target.id] };
      },
      initial: {
        routes: {
          plans: { 's:f': { routes: [{ mode: 'all', targets: [ROOM_C], chance }] } },
        },
      },
    });
    hub.register({ id: 's', name: 'S', features: () => [{ id: 'f', name: 'F', origins: [A] }] });
    return { hub, sent };
  };

  const z = build(0);
  const rz = await z.hub.publish('s', { feature: 'f', key: 'k1', content: 'c', source: A });
  assert.equal(rz.ok, true);
  assert.deepEqual(rz.receipts, []);
  assert.deepEqual(z.sent, []);

  const h = build(100);
  const rh = await h.hub.publish('s', { feature: 'f', key: 'k1', content: 'c', source: A });
  assert.equal(rh.ok, true);
  assert.equal(rh.receipts.length, 1);
  assert.deepEqual(h.sent, ['g3']);

  rnd = 0.6; // 60 >= 50 → 跳过
  const f = build(50);
  const rf1 = await f.hub.publish('s', { feature: 'f', key: 'k1', content: 'c', source: A });
  assert.equal(rf1.ok, true);
  assert.deepEqual(rf1.receipts, []);
  assert.deepEqual(f.sent, []);

  rnd = 0.1; // 10 < 50 → 投递
  const rf2 = await f.hub.publish('s', { feature: 'f', key: 'k2', content: 'c', source: A });
  assert.equal(rf2.ok, true);
  assert.equal(rf2.receipts.length, 1);
  assert.deepEqual(f.sent, ['g3']);
});

test('T13 trimReports：30 天前过滤、最多 5000 条截尾、纯函数不改入参', async () => {
  const { trimReports, REPORTS_TTL_MS, REPORTS_MAX } = await load();
  assert.equal(REPORTS_TTL_MS, 30 * 24 * 3600 * 1000);
  assert.equal(REPORTS_MAX, 5000);
  const now = 1_000_000_000;
  const rows = [
    { at: now - REPORTS_TTL_MS - 1, room: 'old' },
    { at: now - REPORTS_TTL_MS, room: 'edge' },
    { at: now - 1000, room: 'new' },
  ];
  const snapshot = JSON.parse(JSON.stringify(rows));
  const out = trimReports(rows, now);
  assert.deepEqual(out.map((r) => r.room), ['new']);
  assert.deepEqual(rows, snapshot, 'trimReports 不得改入参数组');
  assert.notEqual(out, rows);

  const many = Array.from({ length: REPORTS_MAX + 1 }, (_, i) => ({
    at: now - 1,
    room: 'r',
    seq: i,
  }));
  const out2 = trimReports(many, now);
  assert.equal(out2.length, REPORTS_MAX);
  assert.equal(out2[0].seq, 1);
  assert.equal(out2[out2.length - 1].seq, REPORTS_MAX);
  assert.equal(many.length, REPORTS_MAX + 1, 'trimReports 不得改入参数组');
});

test('T14 串行队列：并发 publish 最大并发 send=1、dispose 排空、单条 send reject 不影响下一条', async () => {
  const { createSubscriptionHub } = await load();
  let active = 0;
  let maxActive = 0;
  const done = [];
  const hub = createSubscriptionHub({
    now: () => 1000,
    send: async (target, content) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      done.push(content.n);
      if (content.fail) throw new Error('boom');
      return { ok: true, ids: ['m-' + content.n] };
    },
  });
  hub.register({ id: 's', name: 'S', features: () => [{ id: 'f', name: 'F', origins: [A] }] });

  const p1 = hub.publish('s', { feature: 'f', key: 'k1', content: { n: 1 }, source: A });
  const p2 = hub.publish('s', { feature: 'f', key: 'k2', content: { n: 2, fail: true }, source: A });
  const p3 = hub.publish('s', { feature: 'f', key: 'k3', content: { n: 3 }, source: A });
  await hub.dispose();
  assert.deepEqual(done, [1, 2, 3], 'dispose 应排空全部队列');
  assert.equal(maxActive, 1, 'send 并发恒 ≤ 1');
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, true);
  assert.equal(r1.receipts.length, 1);
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.receipts, [], 'send reject 被吞成失败，publish 不 reject');
  assert.equal(r3.ok, true, '一条 send reject 不影响下一条');
  assert.equal(r3.receipts.length, 1);
  assert.equal(active, 0);
});

test('T15 cancel/deduplicate 代理：透传参数、valid 实时求值、unregister 后 false、未提供/抛错归一化', async () => {
  const { createSubscriptionHub } = await load();
  const seen = {};
  let validAtCall = null;
  let validFn = null;
  const src = {
    id: 's',
    name: 'S',
    features: () => [],
    cancel: (args) => {
      seen.cancel = {
        feature: args.feature,
        target: args.target,
        binding: args.binding,
        validType: typeof args.valid,
      };
      validAtCall = args.valid();
      validFn = args.valid;
      return { ok: true, message: '已取消' };
    },
    deduplicate: (args) => {
      seen.dedupe = {
        feature: args.feature,
        target: args.target,
        bindings: args.bindings,
        validType: typeof args.valid,
        valid: args.valid(),
      };
      return { ok: true, removed: '2' };
    },
  };
  const hub = createSubscriptionHub({});
  hub.register(src);
  assert.equal(hub.sourceOf('s'), src);
  assert.deepEqual(hub.sourceIds(), ['s']);

  const rc = await hub.cancel({ source: 's', feature: 'f', target: 't', binding: 'b' });
  assert.deepEqual(rc, { ok: true, message: '已取消' });
  assert.deepEqual(seen.cancel, { feature: 'f', target: 't', binding: 'b', validType: 'function' });
  assert.equal(validAtCall, true);

  const rd = await hub.deduplicate({ source: 's', feature: 'f', target: 't', bindings: ['b1', 2] });
  assert.deepEqual(rd, { ok: true, removed: 2 });
  assert.deepEqual(seen.dedupe, {
    feature: 'f',
    target: 't',
    bindings: ['b1', '2'],
    validType: 'function',
    valid: true,
  });

  // unregister 后：旧回调 valid() 变 false；新调用拿不到 source
  hub.unregister('s');
  assert.equal(validFn(), false);
  assert.equal(hub.sourceOf('s'), null);
  const rcGone = await hub.cancel({ source: 's', feature: 'f', target: 't', binding: 'b' });
  assert.equal(rcGone.ok, false);
  assert.equal(rcGone.message, '来源不存在');
  const rdGone = await hub.deduplicate({ source: 's', feature: 'f', target: 't', bindings: [] });
  assert.deepEqual(rdGone, { ok: false, removed: 0 });

  // 未提供 cancel / deduplicate
  const hub2 = createSubscriptionHub({});
  hub2.register({ id: 'b', name: 'B', features: () => [] });
  const rc2 = await hub2.cancel({ source: 'b', feature: 'f', target: 't', binding: '' });
  assert.equal(rc2.ok, false);
  assert.equal(rc2.message, '该来源不支持取消');
  const rd2 = await hub2.deduplicate({ source: 'b', feature: 'f', target: 't', bindings: [] });
  assert.deepEqual(rd2, { ok: false, removed: 0 });

  // 抛错被吞
  hub2.register({
    id: 'x',
    name: 'X',
    features: () => [],
    cancel: () => {
      throw new Error('炸了');
    },
    deduplicate: () => {
      throw new Error('炸了');
    },
  });
  const rc3 = await hub2.cancel({ source: 'x', feature: 'f', target: 't', binding: '' });
  assert.equal(rc3.ok, false);
  assert.equal(rc3.message, '炸了');
  const rd3 = await hub2.deduplicate({ source: 'x', feature: 'f', target: 't', bindings: [] });
  assert.deepEqual(rd3, { ok: false, removed: 0 });

  // 返回 ok:false 透传
  hub2.register({
    id: 'n',
    name: 'N',
    features: () => [],
    cancel: () => ({ ok: false, message: '不允许' }),
  });
  const rc4 = await hub2.cancel({ source: 'n', feature: 'f', target: 't', binding: '' });
  assert.deepEqual(rc4, { ok: false, message: '不允许' });

  // 来源不存在
  const rc5 = await hub2.cancel({ source: 'nope', feature: 'f', target: 't', binding: '' });
  assert.deepEqual(rc5, { ok: false, message: '来源不存在' });
});

test('T16 reportsOf/matchReport/onSave：按 room 过滤时间倒序、matchReport 命中、onSave 仅变化时调且抛错被吞', async () => {
  const { createSubscriptionHub } = await load();
  let now = 1000;
  let seq = 0;
  const saves = [];
  const hub = createSubscriptionHub({
    now: () => now,
    send: (target) => ({ ok: true, ids: ['m' + ++seq, 'x-' + target.id] }),
    onSave: (name, data) => saves.push({ name, data }),
  });
  hub.register({ id: 's', name: 'S', features: () => [{ id: 'f', name: 'F', origins: [A, B] }] });

  const r1 = await hub.publish('s', { feature: 'f', key: 'k1', content: 'c', source: A });
  assert.equal(r1.ok, true);
  assert.deepEqual(saves.map((s) => s.name), ['dispatch', 'reports'], '有变化时先 dispatch 后 reports');
  assert.equal(saves[1].data.length, 2);
  assert.equal(Object.keys(saves[0].data.ledger).length, 2);
  now = 2000;
  const r2 = await hub.publish('s', { feature: 'f', key: 'k2', content: 'c', source: A });
  assert.equal(r2.ok, true);
  assert.equal(saves.length, 4);
  assert.deepEqual(saves.slice(2).map((s) => s.name), ['dispatch', 'reports']);

  // reportsOf：按 room 过滤 + 时间倒序
  const rowsA = hub.reportsOf(ROOM_A);
  assert.equal(rowsA.length, 2);
  assert.deepEqual(rowsA.map((r) => r.at), [2000, 1000], '时间倒序（新的在前）');
  assert.deepEqual(rowsA.map((r) => r.ids[0]), ['m3', 'm1']);
  const rowsB = hub.reportsOf(ROOM_B);
  assert.equal(rowsB.length, 2);
  assert.deepEqual(rowsB.map((r) => r.ids[0]), ['m4', 'm2']);
  assert.equal(rowsA.every((r) => r.room === ROOM_A), true);

  // matchReport
  const hit4 = hub.matchReport('m4');
  assert.ok(hit4);
  assert.equal(hit4.room, ROOM_B);
  assert.equal(hit4.at, 2000);
  assert.equal(hit4.ids.includes('m4'), true);
  const hit1 = hub.matchReport('m1');
  assert.ok(hit1);
  assert.equal(hit1.room, ROOM_A);
  assert.equal(hit1.at, 1000);
  assert.equal(hub.matchReport('nope'), null);

  // 仅查询不调 onSave
  const beforeQueries = saves.length;
  hub.reportsOf(ROOM_A);
  hub.matchReport('m1');
  hub.routesSnapshot();
  hub.dispatchSnapshot();
  hub.reportsSnapshot();
  assert.equal(saves.length, beforeQueries, '仅查询不得调 onSave');

  // 无变化的一轮（同 key 重复 publish）也不调 onSave
  const r3 = await hub.publish('s', { feature: 'f', key: 'k2', content: 'c', source: A });
  assert.equal(r3.ok, true);
  assert.deepEqual(r3.receipts, []);
  assert.equal(saves.length, beforeQueries, '无变化时不得调 onSave');

  // onSave 抛错被吞：不影响投递结果
  const hub2 = createSubscriptionHub({
    now: () => 1000,
    send: () => ({ ok: true, ids: ['m9'] }),
    onSave: () => {
      throw new Error('disk full');
    },
  });
  hub2.register({ id: 's', name: 'S', features: () => [{ id: 'f', name: 'F', origins: [A] }] });
  const r4 = await hub2.publish('s', { feature: 'f', key: 'k1', content: 'c', source: A });
  assert.equal(r4.ok, true);
  assert.equal(r4.receipts.length, 1);
  assert.deepEqual(r4.receipts[0].ids, ['m9']);
});
