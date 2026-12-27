/**
 * 050 P2-4：回访读取按当前生效人格显式解析物理键/旧键，不依赖轮内缓存。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createJournal } from '../src/journal.js';
import { createPersonaScope } from '../src/persona-scope.js';
import { pickSessionPersonaId } from '../src/host-persona-switch.js';
import { readRevisitRows } from '../src/autotelic-revisit.js';
import { createAutotelic } from '../src/autotelic.js';
import { controlledFixture } from './controlled-turn-fixture.js';

test('050 P2-4 人格隔离：开隔离 + 切换人格后读到当前人格记录，不串读其它人格', t => {
  const dir = mkdtempSync(join(tmpdir(), 'revisit-persona-050-'));
  const journal = createJournal({ file: join(dir, 'journal.sqlite'), now: () => 1000 });
  t.after(() => {
    journal.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const add = (id, chatId, text) => {
    assert.equal(journal.add({
      id, chatId, at: 1000, role: 'user', sender: 'member', text, kind: 'chat',
    }).added, true);
  };
  add('p1a', 'room::p:p1', 'p1 观测星象');
  add('p1b', 'room::p:p1', 'p1 新结果');
  add('p2a', 'room::p:p2', 'p2 观测星象');
  add('p2b', 'room::p:p2', 'p2 新结果');
  add('sh1', 'room', '共享旧记录 观测星象');

  const ownership = { policy: 'perChat', owner: '', byChat: { room: 'p1' }, marks: {} };
  const scope = createPersonaScope({
    cfgOf: () => ({ persona: { scope: { enabled: true } } }),
    /** 模拟轮外执行：轮内缓存缺失/过期，不能靠它解析人格 */
    personaOf: () => '',
    ownership: { get: () => ownership, save: () => ({ ok: true }) },
  });
  const cfg = { persona: { current: 'default', byChat: { room: 'p1' } } };
  const keywordPick = new Map();
  const read = () => {
    const persona = pickSessionPersonaId(cfg.persona, keywordPick, 'room', 'room');
    return readRevisitRows({ journal, chatId: 'room', persona, scope: scope.state(), limit: 40 });
  };

  assert.deepEqual(read().map((r) => r.id).sort(), ['p1a', 'p1b', 'sh1'], '只读当前人格 p1 与其归属旧键');
  cfg.persona.byChat.room = 'p2';
  assert.deepEqual(read().map((r) => r.id).sort(), ['p2a', 'p2b'], '切换后读到 p2，不再串读 p1 或共享旧键');
  keywordPick.set('room', 'p1');
  assert.deepEqual(read().map((r) => r.id).sort(), ['p1a', 'p1b', 'sh1'], '临时切换按当前生效人格解析');
});

test('050 P1-1/P1-2 读取层：memoryOff 不读 journal；撤回按 msgId/eventId/id/messageId 过滤', () => {
  let calls = 0;
  const rows = [
    { id: 'r1', chatId: 'room', kind: 'chat', role: 'user', text: 'a' },
    { id: 'r2', chatId: 'room', kind: 'chat', role: 'user', text: 'b', messageId: 'mid-2' },
    { id: 'r3', chatId: 'room', kind: 'chat', role: 'user', text: 'c', eventId: 'ev-3' },
    { id: 'r4', chatId: 'room', kind: 'chat', role: 'user', text: 'd', msgId: 'qq-4' },
  ];
  const journal = { listChat: () => { calls += 1; return rows; } };
  assert.deepEqual(readRevisitRows({ journal, chatId: 'room', memoryOff: true }), []);
  assert.equal(calls, 0, '关记忆时读取层不碰 journal');

  const recalled = new Set(['r1', 'mid-2', 'ev-3', 'qq-4']);
  const got = readRevisitRows({
    journal, chatId: 'room',
    recalled: (chatId, ids) => ids.some((id) => recalled.has(String(id))),
  });
  assert.deepEqual(got, []);
  assert.equal(calls, 1);
});

test('050 P2-4 端到端：人格隔离开启时回访经 createAutotelic 实际发送到该群', async t => {
  for (const persona of ['p1', 'p2']) {
    await t.test(`当前人格 ${persona}`, async child => {
      const dir = mkdtempSync(join(tmpdir(), 'revisit-e2e-050-'));
      const f = controlledFixture(dir);
      const journal = createJournal({ file: join(dir, 'journal.sqlite'), now: () => f.t });
      child.after(() => {
        journal.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      });
      const at = f.t - 120 * 60_000;
      const add = (id, chatId, text, offset) => {
        assert.equal(journal.add({
          id, chatId, at: at + offset, role: 'user', sender: 'member', text, kind: 'chat',
        }).added, true);
      };
      add('p1a', 'room::p:p1', 'p1 观测星象', 0);
      add('p1b', 'room::p:p1', 'p1 有新结果', 60_000);
      add('p2a', 'room::p:p2', 'p2 观测星象', 0);
      add('p2b', 'room::p:p2', 'p2 有新结果', 60_000);

      const ownership = { policy: 'perChat', owner: '', byChat: { room: persona }, marks: {} };
      const scope = createPersonaScope({
        cfgOf: () => ({ persona: { scope: { enabled: true } } }),
        personaOf: () => '',
        ownership: { get: () => ownership, save: () => ({ ok: true }) },
      });
      const personaCfg = { persona: { current: 'default', byChat: { room: persona } } };
      const keywordPick = new Map();
      const cfg = { enabled: true, heartbeatMin: 5, allowAct: true, seeds: ['星象'] };
      const plan = { enabled: true, groups: ['room'], pauseUntil: 0 };
      const engine = createAutotelic({
        dir, now: () => f.t, cfgOf: () => cfg, isChatAllowed: () => true,
        decisionLog: { append: () => {} },
        revisit: {
          settings: () => plan,
          rowsOf: (id) => readRevisitRows({
            journal, chatId: id,
            persona: pickSessionPersonaId(personaCfg.persona, keywordPick, id, id),
            scope: scope.state(), limit: 40,
          }),
          run: f.turns.run,
        },
      });
      assert.equal(engine.think().ok, true);
      f.t += 6 * 60_000;
      const r = await engine.tick();
      assert.equal(r.outcome, 'sent');
      assert.equal(f.calls.length, 1);
      assert.equal(f.calls[0].chatId, 'room');
      assert.equal(f.sent.length, 1);
      assert.equal(f.sent[0].target, 'room');
      const other = persona === 'p1' ? 'p2' : 'p1';
      assert.match(f.calls[0].prompt, new RegExp(`${persona} 观测星象`));
      assert.doesNotMatch(f.calls[0].prompt, new RegExp(other));
    });
  }
});
