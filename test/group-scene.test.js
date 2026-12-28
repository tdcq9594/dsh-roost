// 028：群聊场景归属引擎（移植自 aurabot V2 group-scene.ts）。
// 覆盖：5 类场景基础归属 / 重复消息 / quietPeriod P80 与 clamp [3.5, 15] 秒 / 无历史返回 0。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createGroupScenes, quietPeriod } from '../src/group-scene.js';

const T0 = new Date(2026, 0, 1, 12, 0, 0).getTime();

const input = (extra = {}) => ({
  mid: `m-${Math.random()}`,
  uid: 'U1',
  at: T0,
  text: '随便聊点什么',
  ...extra,
});

test('场景归属：被直接叫到 → direct；@ 别人 → background；普通公开发言 → candidate', () => {
  const scenes = createGroupScenes();
  const a = scenes.observe('G', input({ called: true }));
  assert.equal(a.kind, 'direct');
  assert.equal(a.reason, '被直接叫到');
  const b = scenes.observe('G', input({ atIds: ['U2'], text: '问你个事', at: T0 + 1000 }));
  assert.equal(b.kind, 'background');
  assert.match(b.reason, /其他收件人/);
  const c = scenes.observe('G', input({ uid: 'U3', at: T0 + 2000 }));
  assert.equal(c.kind, 'candidate');
});

test('场景归属：重复消息（同 mid）标 duplicate', () => {
  const scenes = createGroupScenes();
  const a = scenes.observe('G', input({ mid: 'same', called: true }));
  assert.equal(a.duplicate, false);
  const b = scenes.observe('G', input({ mid: 'same', called: true, at: T0 + 1000 }));
  assert.equal(b.duplicate, true);
  assert.equal(b.kind, 'background');
});

test('场景归属：引用她 → direct；纯图无指向 → background', () => {
  const scenes = createGroupScenes();
  const a = scenes.observe('G', input({ quotedBot: true, replyId: 'bot-1' }));
  assert.equal(a.kind, 'direct');
  const b = scenes.observe('G', input({ text: '', hasImage: true, mediaOnly: true, at: T0 + 1000 }));
  assert.equal(b.kind, 'background');
});

test('场景归属：她发出期望标记后同一人回应 → continue', () => {
  const scenes = createGroupScenes();
  const a = scenes.observe('G', input({ called: true, mid: 'm1' }));
  assert.equal(a.kind, 'direct');
  scenes.deliver('G', {
    at: T0 + 1000, text: '图来啦', participants: ['U1'], sceneId: a.sceneId,
    mode: 'must', expect: { uid: 'U1', kind: 'image' },
  });
  const b = scenes.observe('G', input({ uid: 'U1', text: '', hasImage: true, mediaOnly: true, at: T0 + 2000 }));
  assert.equal(b.kind, 'continue');
  assert.match(b.reason, /回应/);
});

test('032 对拍：固定消息序列的场景归属 / 上下文与重构前记录一致', () => {
  const scenes = createGroupScenes();
  const obs = (extra) => scenes.observe('G', input(extra));
  const a = obs({ mid: 'a', uid: 'U1', called: true, at: T0 });
  assert.equal(a.kind, 'direct');
  assert.equal(a.sceneId, 's1');
  assert.equal(
    scenes.deliver('G', {
      at: T0 + 1000, text: '在的', participants: ['U1'], sceneId: 's1', mode: 'must',
    }),
    's1',
  );
  const b = obs({ mid: 'b', uid: 'U1', text: '我问个事', at: T0 + 2000 });
  assert.equal(b.kind, 'continue');
  assert.equal(b.reason, '接续同一人的对话');
  assert.equal(b.sceneId, 's1');
  assert.equal(b.directFollowup, true);
  const c = obs({ mid: 'c', uid: 'U2', text: '大家好', at: T0 + 3000 });
  assert.equal(c.kind, 'candidate');
  assert.equal(c.reason, '群内公开发言，等待查看机会');
  assert.equal(c.sceneId, 's2');
  const d = obs({ mid: 'd', uid: 'U2', text: '问你个事', atIds: ['U3'], at: T0 + 4000 });
  assert.equal(d.kind, 'background');
  assert.equal(d.reason, '群友有明确的其他收件人');
  assert.equal(d.sceneId, 's3');
  const dup = obs({ mid: 'a', uid: 'U1', called: true, at: T0 + 5000 });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.reason, '消息已观察');
  const media = obs({ mid: 'e', uid: 'U1', text: '', hasImage: true, mediaOnly: true, at: T0 + 6000 });
  assert.equal(media.kind, 'background');
  assert.equal(media.reason, '没有指向ta的独立媒体');
  const quoted = obs({ mid: 'f', uid: 'U3', quotedBot: true, replyId: 'x', at: T0 + 7000 });
  assert.equal(quoted.kind, 'direct');
  assert.equal(quoted.sceneId, 's5');
  const ctxRows = scenes.context('G', 's1');
  assert.ok(ctxRows.length > 0);
  assert.equal(ctxRows.every((r) => typeof r.relation === 'string'), true);
  assert.equal(ctxRows.some((r) => r.relation === '本段'), true);
});

/* ------------------------------------------------------------------ */
/* quietPeriod：P80 + clamp [3500, 15000]；无历史 0（回落 merge.waitSec） */
/* ------------------------------------------------------------------ */

const roomOf = (trials) => ({ trials });

test('quietPeriod：无样本 / 样本不足（同人 <4 且同位置 <12）→ 0', () => {
  assert.equal(quietPeriod(roomOf([]), 'U1', 1, false), 0, '无历史交给 merge.waitSec');
  const few = roomOf([
    { uid: 'U1', position: 1, gap: 2000 },
    { uid: 'U1', position: 1, gap: 3000 },
    { uid: 'U1', position: 1, gap: 4000 },
  ]);
  assert.equal(quietPeriod(few, 'U1', 1, false), 0, '3 条样本还不够');
});

test('quietPeriod：同人 ≥4 条取 P80 + 1s', () => {
  const room = roomOf([
    { uid: 'U1', position: 1, gap: 1000 },
    { uid: 'U1', position: 1, gap: 2000 },
    { uid: 'U1', position: 1, gap: 3000 },
    { uid: 'U1', position: 1, gap: 4000 },
  ]);
  // gaps 排序 [1000,2000,3000,4000]；index floor((4-1)*0.8)=2 → 3000 + 1000 = 4000
  assert.equal(quietPeriod(room, 'U1', 1, false), 4000);
});

test('quietPeriod：P80 下限 clamp 3500、上限 clamp 15000', () => {
  const low = roomOf(Array.from({ length: 4 }, () => ({ uid: 'U1', position: 1, gap: 100 })));
  assert.equal(quietPeriod(low, 'U1', 1, false), 3500, '低于下限抬到 3.5s');
  const high = roomOf(Array.from({ length: 4 }, () => ({ uid: 'U1', position: 1, gap: 20_000 })));
  assert.equal(quietPeriod(high, 'U1', 1, false), 15_000, '高于上限压到 15s');
});

test('quietPeriod：同位置 ≥12 条也能出样本；有效 gap 比例 <25% 用保守值', () => {
  const many = roomOf(Array.from({ length: 12 }, (_, i) => ({ uid: `U${i}`, position: 2, gap: 5000 })));
  assert.equal(quietPeriod(many, 'U1', 2, false), 6000, '同位置 12 条取 P80(5000)+1000');
  const sparse = roomOf([
    ...Array.from({ length: 3 }, () => ({ uid: 'U1', position: 1, gap: null })),
    { uid: 'U1', position: 1, gap: 2000 },
  ]);
  // trials=4, gaps=1 → 1/4 = 0.25 仍出样本；gap=2000 → 3000 抬到下限 3500
  assert.equal(quietPeriod(sparse, 'U1', 1, false), 3500, 'gap=2000 → 3000 抬到下限 3500');
  const sparse2 = roomOf([
    ...Array.from({ length: 4 }, () => ({ uid: 'U1', position: 1, gap: null })),
    { uid: 'U1', position: 1, gap: null },
    { uid: 'U1', position: 1, gap: 2000 },
  ]);
  assert.equal(quietPeriod(sparse2, 'U1', 1, false), 5000, '有效比例 <25% 位置 1 用 5s');
  const sparse3 = roomOf(sparse2.trials.map((t) => ({ ...t, position: 2 })));
  assert.equal(quietPeriod(sparse3, 'U1', 2, false), 3500, '有效比例 <25% 其他位置用 3.5s');
});
