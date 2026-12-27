import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfigForRecheck, saveConfig } from '../src/config.js';
import { createJournal } from '../src/journal.js';
import { createTurnScenes } from '../src/turn-scene.js';
import { createAutotelic } from '../src/autotelic.js';
import { ledgerPath, readLedger, verifyChain } from '../src/autotelic-ledger.js';
import { controlledFixture } from './controlled-turn-fixture.js';

const minute = 60_000;
const seed = '观测星象';
const enabled = { enabled: true, groups: ['room'], pauseUntil: 0 };

function useTestConfig(t, dir, journal) {
  const previous = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = previous;
    journal.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
}

function configure(revisit, turnRequests = []) {
  const cfg = loadConfigForRecheck();
  Object.assign(cfg.roostHost, { revisit, turnRequests });
  saveConfig(cfg);
  return loadConfigForRecheck().roostHost;
}

function setup(t, texts = ['准备观测星象', '有新的进展吗']) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-revisit-'));
  const scenes = createTurnScenes();
  const makeTurns = () => controlledFixture(dir, { groupKnown: id => scenes.get(id)?.kind === 'group' });
  const f = makeTurns();
  const journal = createJournal({ file: join(dir, 'journal.sqlite'), now: () => f.t });
  useTestConfig(t, dir, journal);
  scenes.set('room', { kind: 'group' });
  texts.forEach((text, index) => {
    const at = f.t - (60 + texts.length - index) * minute;
    assert.equal(journal.add({ id: 'm' + index, chatId: 'room', text, at, sender: 'member' }).added, true);
  });
  const cfg = { enabled: true, heartbeatMin: 5, allowAct: true, seeds: [seed] };
  const ledger = () => readLedger(ledgerPath(dir), { limit: 0 }).rows;
  const engine = turns => createAutotelic({
    dir, now: () => turns.t, cfgOf: () => cfg, isChatAllowed: () => true,
    revisit: {
      settings: () => loadConfigForRecheck().roostHost.revisit,
      rowsOf: id => scenes.get(id)?.kind === 'group' ? journal.listChat(id, 40) : [],
      run: turns.turns.run,
    },
  });
  const e = engine(f);
  assert.equal(e.think().ok, true);
  f.t += 6 * minute;
  return { e, f, cfg, scenes, ledger, makeTurns, engine };
}

test('回访配置落盘：默认关闭，暂停、移除授权和恢复默认后不触发，配对撤回立即生效', async t => {
  const { e, f, ledger } = setup(t);
  const initial = loadConfigForRecheck().roostHost;
  assert.deepEqual(initial.revisit, { enabled: false, groups: [], pauseUntil: 0 });
  assert.deepEqual(initial.turnRequests, []);
  await e.tick();
  const pairs = f.cfg.roostHost.turnRequests;
  const paused = { ...enabled, pauseUntil: f.t + 1 };
  const saved = configure(paused, pairs);
  assert.deepEqual(saved.revisit, paused);
  assert.deepEqual(saved.turnRequests, pairs);
  await e.tick();
  configure({ ...enabled, groups: [] });
  await e.tick();
  const reset = configure(initial.revisit);
  assert.deepEqual(reset.revisit, initial.revisit);
  f.cfg.roostHost.turnRequests = reset.turnRequests;
  assert.equal((await f.ask()).status, 403);
  await e.tick();
  assert.equal(f.calls.length, 0);
  assert.equal(f.sent.length, 0);
  assert.deepEqual(ledger().map(r => r.kind), ['project']);
  configure(enabled);
  assert.equal((await e.tick()).outcome, 'sent');
});

test('只有已识别群能读取回访日记和请求回合，同名私聊、频道和未知会话均拒绝', async t => {
  const { e, f, scenes, ledger } = setup(t);
  configure(enabled, f.cfg.roostHost.turnRequests);
  for (const kind of ['c2c', 'dm', 'guild', undefined]) {
    if (kind) scenes.set('room', { kind });
    else scenes.clear();
    assert.equal((await f.ask()).status, 403);
    await e.tick();
    assert.equal(f.calls.length, 0);
    assert.equal(f.sent.length, 0);
  }
  assert.equal(ledger().length, 1);
  scenes.set('room', { kind: 'group' });
  assert.equal((await e.tick()).outcome, 'sent');
  assert.equal(f.sent[0].kind, 'group');
});

test('回访只在最近两条之一含连续完整种子时触发，不能拼接、模糊匹配或越过截断', async t => {
  const cases = [
    ['观测星象', '观测', '星象'],
    ['准备观测新星象', '星象'],
    ['前'.repeat(198) + seed, '进展如何'],
  ];
  for (const texts of cases) {
    await t.test(texts[1], async child => {
      const { e, f, ledger } = setup(child, texts);
      configure(enabled);
      await e.tick();
      assert.equal(f.calls.length, 0);
      assert.equal(f.sent.length, 0);
      assert.equal(ledger().length, 1);
    });
  }
});

test('回访点火冷却可调，完整种子位于最后一条中间也能命中', async t => {
  const { e, f, cfg } = setup(t, ['听说明晚天晴', '准备观测星象了']);
  configure(enabled);
  assert.equal(e.status().cfg.igniteCooldownMinutes, 45);
  cfg.igniteCooldownMinutes = 68;
  await e.tick();
  assert.equal(f.calls.length, 0);
  cfg.igniteCooldownMinutes = 67;
  assert.equal((await e.tick()).outcome, 'sent');
  assert.equal(f.sent.length, 1);
  assert.equal(JSON.parse(f.calls[0].prompt).context, '听说明晚天晴\n准备观测星象了');
});

test('模型失败前已预占一次，回执过期、引擎与通道重建后仍按账本去重', async t => {
  const { e, f, engine, makeTurns, ledger } = setup(t);
  configure(enabled);
  let atGeneration;
  f.model = () => { atGeneration = ledger(); throw Error('offline'); };
  assert.equal((await e.tick()).outcome, 'model_error');
  assert.deepEqual(atGeneration.map(r => r.kind), ['project', 'step']);
  const claim = atGeneration.at(-1);
  assert.equal(claim.payload.status, 'reserved');
  const review = ledger().at(-1);
  assert.equal(review.payload.claimSeq, claim.seq);
  assert.equal(review.verdict, 'reject');
  assert.equal(f.sent.length, 0);
  const restart = makeTurns();
  restart.t = f.t + 25 * 60 * minute;
  const reloaded = engine(restart);
  assert.equal(reloaded.status().project.text, seed);
  await reloaded.tick();
  assert.equal(restart.calls.length, 0);
  assert.equal(restart.sent.length, 0);
  assert.deepEqual(ledger().map(r => r.kind), ['project', 'step', 'review']);
  assert.equal(verifyChain(ledger()).ok, true);
});
