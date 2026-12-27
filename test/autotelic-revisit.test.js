import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createAutotelic } from '../src/autotelic.js';
import { ledgerPath, readLedger, verifyChain, appendLedger } from '../src/autotelic-ledger.js';
import { controlledFixture } from './controlled-turn-fixture.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'revisit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = controlledFixture(dir);
  const c = { enabled: true, heartbeatMin: 5, allowAct: true, seeds: ['星象'], maxPerDay: 2 };
  const plan = { enabled: true, groups: ['room'], pauseUntil: 0 };
  const rows = ['昨天讨论过星象', '明天有新结果'].map((text, i) => ({
    id: 'msg' + i, at: f.t - (120 - i) * 60_000, text, kind: 'chat', role: 'user', chatId: 'room',
  }));
  const phases = [];
  const make = () => createAutotelic({
    dir, now: () => f.t, cfgOf: () => c, isChatAllowed: () => !f.block,
    hideText: text => text.includes('遗忘'), feedback: { isSilent: () => f.silent, weightOf: () => f.suppress ? 0 : 1 },
    decisionLog: { append: (phase, round, payload) => phases.push({ phase, payload }) },
    revisit: { settings: () => plan, rowsOf: () => rows, run: f.turns.run },
  });
  const e = make();
  assert.equal(e.think().ok, true);
  f.t += 6 * 60_000;
  return { e, f, c, plan, rows, phases, make, file: ledgerPath(dir), ledger: () => readLedger(ledgerPath(dir)).rows };
}

test('autotelic_revisit：暂停到期才预占，失败后跳过原群，同种子可在另一已授权群回访', async t => {
  const { e, f, plan, rows, ledger } = fixture(t);
  plan.groups.push('second');
  f.cfg.awake.groups.push({ chatId: 'second', enabled: true });
  rows.push(...rows.map(r => ({ ...r, chatId: 'second', id: 'second-' + r.id, text: '另群' + r.text })));
  for (const until of [-1, 0.5, String(f.t), f.t + 1]) {
    plan.pauseUntil = until;
    await e.tick();
    assert.equal(f.calls.length, 0);
    assert.equal(ledger().length, 1);
  }
  plan.pauseUntil = f.t;
  f.model = () => ({ ok: false });
  assert.equal((await e.tick()).outcome, 'model_error');
  assert.equal(e.status().failures, 1);
  f.t += 61 * 60_000;
  f.model = () => ({ ok: true, text: '新进展如何？' });
  assert.equal((await e.tick()).outcome, 'sent');
  assert.equal(e.status().failures, 0);
  assert.deepEqual(f.calls.map(r => r.chatId), ['room', 'second']);
  assert.deepEqual(f.sent.map(r => r.target), ['second']);
  assert.equal(verifyChain(ledger()).ok, true);
});

test('autotelic_revisit：心跳根据已立项种子和原群真人观察回访，记账并复盘，重启不重复', async t => {
  const { f, e, ledger, phases, make, rows } = fixture(t);
  rows.push({ ...rows[1], chatId: 'other', text: '跨群' }, { ...rows[1], role: 'bot', text: '机器人' },
    { ...rows[1], id: 'api-test-x', text: '扩展' }, { ...rows[1], text: '遗忘' });
  const r = await e.tick();
  assert.equal(r.outcome, 'sent');
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].sentSource, 'autotelic_revisit');
  assert.match(f.calls[0].prompt, /星象/);
  assert.doesNotMatch(f.calls[0].prompt, /跨群|机器人|扩展|遗忘/);
  assert.deepEqual(ledger().map(r => r.kind), ['project', 'step', 'review']);
  assert.equal(verifyChain(ledger()).ok, true);
  assert.equal(phases.at(-1).phase, 'review');
  assert.equal(phases.at(-1).payload.outcome, 'sent');
  f.t += 2 * 3_600_000;
  await make().tick();
  assert.equal(f.calls.length, 1);
});

test('autotelic_revisit：默认关、暂停、权限、约束、忘记、静默、冷却与非法观察', async t => {
  for (const change of [
    x => { x.plan.enabled = false; }, x => { x.plan.pauseUntil = x.f.t + 1; },
    x => { x.plan.groups = ['other']; }, x => { x.c.allowAct = false; },
    x => { x.c.heartbeatMin = 0; }, x => { x.c.enabled = false; },
    x => { x.c.constraintRules = '不要提星象'; }, x => { x.f.block = true; }, x => { x.f.muted = true; },
    x => { x.f.silent = true; }, x => { x.f.suppress = true; }, x => { x.f.auth = false; },
    x => { x.f.cfg.dryRun = true; }, x => { x.c.awakeTo = 11; },
    x => { x.c.quietStartHour = 11; x.c.quietEndHour = 13; },
    x => { x.rows[0].text = '遗忘星象'; }, x => { x.rows[1].at = x.f.t; }, x => { x.rows[1].role = 'bot'; },
    x => { x.rows[0].text = '无关话题'; }, x => { x.rows[1].at = x.rows[0].at; },
  ]) {
    const x = fixture(t);
    change(x);
    await x.e.tick();
    assert.equal(x.f.calls.length, 0, change.toString());
    assert.equal(x.f.sent.length, 0);
  }
});

test('autotelic_revisit：生成中证据变化、撤权、主人暂停、模型输出触发约束时取消外发', async t => {
  for (const change of [
    x => { x.rows[1].text = '换话题'; }, x => { x.c.enabled = false; }, x => { x.plan.enabled = false; },
    x => { x.f.silent = true; }, x => { x.f.block = true; }, x => { x.c.constraintRules = '禁止广告'; },
  ]) {
    const x = fixture(t);
    x.f.model = () => { change(x); return { ok: true, text: '广告' }; };
    const r = await x.e.tick();
    assert.equal(r.ok, false);
    assert.equal(x.f.calls.length, 1);
    assert.equal(x.f.sent.length, 0);
    assert.equal(x.ledger().at(-1).verdict, 'reject');
  }
});

test('autotelic_revisit：日/小时预算、链损坏、未知结果与失败复盘', async t => {
  for (const hour of [true, false]) {
    const x = fixture(t);
    if (hour) x.c.budgetActionsPerHour = 1;
    else x.c.maxPerDay = 1;
    appendLedger(x.file, { kind: 'step', at: x.f.t });
    await x.e.tick();
    assert.equal(x.f.calls.length, 0);
  }
  const bad = fixture(t);
  appendFileSync(bad.file, 'bad row\n');
  assert.equal((await bad.e.tick()).ok, false);
  assert.equal(bad.f.calls.length, 0);
  const x = fixture(t);
  x.f.deliver = () => { throw Error('transport'); };
  assert.equal((await x.e.tick()).outcome, 'unknown');
  assert.equal(x.ledger().at(-1).verdict, 'reject');
  x.f.t += 90 * 60_000;
  await x.make().tick();
  assert.equal(x.f.sent.length, 1);
});

test('autotelic_revisit：复核必须找回本次序号和键，只排除自身，其他来源同键也阻止发送', async t => {
  const { writeFileSync } = await import('node:fs');
  for (const change of ['missing', 'wrong-key', 'duplicate', 'unrelated']) {
    const x = fixture(t);
    x.f.model = () => {
      const [project, own] = x.ledger();
      if (change === 'missing' || change === 'wrong-key') {
        writeFileSync(x.file, JSON.stringify(project) + '\n');
      }
      if (change !== 'missing') {
        const key = change === 'duplicate' ? own.payload.key : 'other-key';
        appendLedger(x.file, { kind: 'step', at: x.f.t, source: 'manual', payload: { key } });
      }
      return { ok: true, text: '观测顺利吗？' };
    };
    const result = await x.e.tick();
    const rows = x.ledger();
    const allowed = change === 'unrelated';
    assert.equal(result.outcome, allowed ? 'sent' : 'forbidden', change);
    assert.equal(x.f.calls.length, 1);
    assert.equal(x.f.sent.length, Number(allowed));
    assert.equal(verifyChain(rows).ok, true);
    assert.equal(rows.at(-1).payload.claimSeq, 2);
    assert.equal(rows.at(-1).verdict, allowed ? 'pass' : 'reject');
  }
});

test('autotelic_revisit：反馈可缺省，生成中撤销种子或只抑制好奇标签均停止发送', async t => {
  const { dirname } = await import('node:path');
  const cases = [
    { change: 'none', outcome: 'sent', sent: 1 },
    { change: 'seed', outcome: 'forbidden', sent: 0 },
    { change: 'tag', outcome: 'forbidden', sent: 0 },
  ];
  for (const { change, outcome, sent } of cases) {
    const x = fixture(t);
    let suppressed = false;
    const feedback = { weightOf: tag => suppressed && tag === '好奇' ? 0 : 1 };
    const engine = createAutotelic({
      dir: dirname(x.file), now: () => x.f.t, cfgOf: () => x.c, isChatAllowed: () => true,
      feedback: change === 'none' ? undefined : feedback,
      revisit: { settings: () => x.plan, rowsOf: () => x.rows, run: x.f.turns.run },
    });
    x.f.model = () => {
      if (change === 'seed') x.c.seeds = ['新种子'];
      if (change === 'tag') suppressed = true;
      return { ok: true, text: '观测顺利吗？' };
    };
    const result = await engine.tick();
    assert.equal(result.outcome, outcome, change);
    assert.equal(x.f.calls.length, 1, change);
    assert.equal(x.f.sent.length, sent, change);
  }
});
