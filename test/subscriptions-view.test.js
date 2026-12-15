// 061 · 订阅中心 S2a 看板 / 目标纯视图（subscriptions-view）
//
// V1–V6：纯函数，零 IO、脏入参不抛。
import test from 'node:test';
import assert from 'node:assert/strict';

import { roomKeyOf } from '../src/subscriptions.js';
import { boardView, targetsView } from '../src/subscriptions-view.js';

const mk = (id, extra = {}) => ({
  platform: 'qq', botId: 'b1', selfId: 's1', type: 'group', id, ...extra,
});
const A = mk('g1');
const B = mk('g2');
const C = mk('g3');
const P = mk('p1', { type: 'private' });
const RA = roomKeyOf(A);
const RB = roomKeyOf(B);
const RC = roomKeyOf(C);
const RP = roomKeyOf(P);

test('V1 boardView：plan 覆盖 + origins 回退、targets 去重保序、summary 正确', () => {
  const view = boardView({
    sources: [
      {
        id: 'bili',
        name: 'B站',
        emptyHint: '还没有订阅',
        features: [
          { id: 'feed', name: '动态', description: 'UP 主动态', origins: [C] },
          { id: 'live', name: '直播', description: '', origins: [C, P, C] },
        ],
      },
    ],
    routes: {
      plans: {
        'bili:feed': {
          routes: [{ mode: 'all', targets: [RA, RB, RA] }],
        },
      },
    },
    reports: [
      { at: 100, room: RA },
      { at: 300, room: RB },
    ],
    now: 123456,
  });

  assert.equal(view.generatedAt, 123456);
  assert.equal(view.sources.length, 1);
  const src = view.sources[0];
  assert.equal(src.id, 'bili');
  assert.equal(src.name, 'B站');
  assert.equal(src.emptyHint, '还没有订阅');
  assert.equal(src.features.length, 2);

  const f1 = src.features[0];
  assert.deepEqual(f1, {
    id: 'feed', name: '动态', description: 'UP 主动态',
    mode: 'all', targets: [RA, RB], source: 'plan', paused: false,
  });
  const f2 = src.features[1];
  assert.deepEqual(f2, {
    id: 'live', name: '直播', description: '',
    mode: 'all', targets: [RC, RP], source: 'origins', paused: false,
  });
  assert.deepEqual(view.summary, { sources: 1, features: 2, reports: 2, lastReportAt: 300 });
});

test('V2 plan.retired === true → paused:true 且回退 origins', () => {
  const view = boardView({
    sources: [{
      id: 'bili',
      features: [{ id: 'feed', name: '动态', origins: [B] }],
    }],
    routes: {
      plans: {
        'bili:feed': { retired: true, routes: [{ mode: 'one', targets: [RA] }] },
      },
    },
    reports: [],
    now: 1,
  });
  const f = view.sources[0].features[0];
  assert.equal(f.paused, true);
  assert.equal(f.source, 'origins');
  assert.deepEqual(f.targets, [RB]);
  assert.equal(f.mode, 'all');
});

test('V3 非法 origins 被过滤；全空 → targets []', () => {
  const view = boardView({
    sources: [{
      id: 's',
      features: [
        { id: 'ok', origins: [{ ...A, id: '' }, { ...A, type: 'bogus' }, null, A] },
        { id: 'empty', origins: [{ ...A, id: '   ' }] },
      ],
    }],
    routes: { plans: {} },
    reports: [],
    now: 2,
  });
  assert.deepEqual(view.sources[0].features[0].targets, [RA]);
  assert.deepEqual(view.sources[0].features[1].targets, []);
  assert.equal(view.sources[0].features[1].mode, 'all');
});

test('V4 origins 全 one → mode one；混合 → all', () => {
  const view = boardView({
    sources: [{
      id: 's',
      features: [
        { id: 'allone', origins: [{ ...A, mode: 'one' }, { ...B, mode: 'one' }] },
        { id: 'mixed', origins: [{ ...A, mode: 'one' }, { ...B, mode: 'all' }] },
        { id: 'mixed2', origins: [{ ...A, mode: 'one' }, { ...B }] },
      ],
    }],
    routes: { plans: {} },
    reports: [],
    now: 3,
  });
  const fs = view.sources[0].features;
  assert.equal(fs[0].mode, 'one');
  assert.equal(fs[1].mode, 'all');
  assert.equal(fs[2].mode, 'all');
});

test('V5 targetsView：routes → reports → origins 合并去重，labels 命中填、缺省空串', () => {
  const D = mk('g4');
  const RD = roomKeyOf(D);
  const view = targetsView({
    routes: {
      plans: {
        p1: { routes: [{ mode: 'all', targets: [RA, 'not-a-roomkey', RB] }] },
        p2: { routes: [{ mode: 'one', targets: [RB] }] },
      },
    },
    reports: [{ room: RB }, { room: RC }],
    origins: [A, D, { ...A, id: '' }],
    labels: { [RA]: '群A', [RC]: '群C' },
  });
  assert.equal(view.ok, true);
  assert.deepEqual(view.targets, [
    { roomKey: RA, label: '群A' },
    { roomKey: 'not-a-roomkey', label: '' },
    { roomKey: RB, label: '' },
    { roomKey: RC, label: '群C' },
    { roomKey: RD, label: '' },
  ]);
});

test('V6 脏入参不抛（features:null、plans[scope]=null、routes/reports 非数组）', () => {
  const view = boardView({
    sources: [
      { id: 's', features: null },
      null,
      { id: 't', features: [null, { id: 'x' }, { id: '' }] },
    ],
    routes: { plans: { 's:y': null, 't:x': null } },
    reports: [null, { at: 'bad' }],
    now: 5,
  });
  assert.equal(view.sources.length, 2);
  assert.deepEqual(view.sources[0].features, []);
  assert.equal(view.sources[1].features.length, 1);
  assert.deepEqual(view.sources[1].features[0], {
    id: 'x', name: '', description: '',
    mode: 'all', targets: [], source: 'origins', paused: false,
  });
  assert.equal(view.summary.reports, 2);
  assert.equal(view.summary.lastReportAt, 0);

  const tv = targetsView({ routes: null, reports: null, origins: null, labels: null });
  assert.deepEqual(tv, { ok: true, targets: [] });
});
