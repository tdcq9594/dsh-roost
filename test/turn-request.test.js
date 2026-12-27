import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { controlledFixture } from './controlled-turn-fixture.js';

function fixture(t, opts) {
  const dir = mkdtempSync(join(tmpdir(), 'd4-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, f: controlledFixture(dir, opts) };
}

test('pluginCall：滚动小时和日上限先允许最后一笔，命中上限时仍优先回放、判冲突或冷却', async t => {
  for (const [limit, age] of [[12, 0], [96, 2 * 3_600_000]]) {
    const { dir, f } = fixture(t);
    const rows = Array.from({ length: limit - 1 }, (_, i) => ({
      key: 'k' + i, room: 'r' + i, source: 's' + i, at: f.t - age, state: 'skipped', status: 200,
    }));
    writeFileSync(join(dir, 'turn.json'), JSON.stringify(rows));
    f.model = () => ({ ok: true, text: '<<skip>>' });
    assert.equal((await f.ask()).body.state, 'skipped');
    assert.equal((await f.ask()).body.replay, true);
    assert.equal((await f.ask({ reason: '不同原因' })).body.error, 'conflict');
    const next = { requestId: 'next', context: '新背景' };
    assert.equal((await f.ask(next)).body.error, 'cooldown');
    f.t += 600_000;
    assert.deepEqual(await f.ask(next), { status: 429, body: { ok: false, error: 'rate_limited' } });
    assert.equal(f.calls.length, 1);
    assert.equal(f.sent.length, 0);
  }
});

test('pluginCall：无工具单轮、主动发送、计入插话、同号同内容重启幂等', async t => {
  const { dir, f } = fixture(t);
  assert.deepEqual((await f.ask()).body, { ok: true, state: 'sent' });
  assert.equal(f.sent[0].target, 'room');
  assert.equal(f.sent[0].hasGroupAuthz, true);
  assert.equal(f.calls[0].extId, 'fixture');
  assert.match(f.calls[0].prompt, /星象/);
  assert.equal(f.d.snapshot().room.interjectTimes.length, 1);
  assert.equal(f.turns.awakeAllowed('room'), false);
  const restart = controlledFixture(dir);
  assert.equal((await restart.ask()).body.replay, true);
  assert.equal((await restart.ask({ reason: '换内容' })).status, 409);
  assert.equal((await restart.ask({ requestId: 'fork' })).status, 429);
  assert.equal(restart.sent.length, 0);
  assert.doesNotMatch(readFileSync(join(dir, 'turn.json'), 'utf8') + JSON.stringify(f.events), /星象|结果已出/);
});

test('pluginCall：重建通道后仍按 10 分钟冷却，不同请求号也受 24 小时同背景去重', async t => {
  const { dir, f } = fixture(t);
  f.model = () => ({ ok: true, text: '<<skip>>' });
  assert.equal((await f.ask()).body.state, 'skipped');
  const next = controlledFixture(dir);
  const other = { requestId: 'fresh', context: '新背景' };
  next.t = f.t + 599_999;
  assert.equal((await next.ask(other)).body.error, 'cooldown');
  assert.equal(next.calls.length, 0);
  next.t++;
  assert.equal((await next.ask(other)).body.state, 'sent');
  const repeat = { requestId: 'different' };
  next.t = f.t + 86_399_999;
  assert.equal((await next.ask(repeat)).body.error, 'cooldown');
  assert.equal(next.calls.length, 1);
  next.t++;
  assert.equal((await next.ask(repeat)).body.state, 'sent');
  assert.equal(next.sent.length, 2);
});

test('pluginCall：扩展身份、额外 scope、配对、已知群和 group_push 必须同时成立', async t => {
  const { f } = fixture(t);
  for (const patch of [{ extId: 'bad' }, { scene: 'group' }, { reply: 'url' }, { context: 'x'.repeat(801) },
    { requestId: 'a b' }, { context: [] }, { reason: '  ' }, { sender: 'owner' }]) {
    assert.equal((await f.ask(patch)).status, 400);
  }
  assert.equal((await f.ask({ chatId: 'other' })).status, 403);
  f.auth = false;
  assert.equal((await f.ask()).status, 403);
  f.auth = true;
  f.known = false;
  assert.equal((await f.ask()).status, 403);
  f.known = true;
  for (const scope of f.client.scopes) {
    const client = { ...f.client, scopes: f.client.scopes.filter(s => s !== scope) };
    assert.equal((await f.hook({ client, body: f.body })).status, 403);
  }
  f.cfg.roostHost.turnRequests = [];
  assert.equal((await f.ask()).status, 403);
  assert.equal(f.calls.length, 0);
});

test('pluginCall：总闸、试运行、免打扰、旁听、频控和 pending 都不能绕过', async t => {
  for (const setup of [
    f => { f.cfg.enabled = false; }, f => { f.paused = true; }, f => { f.cfg.awake.enabled = false; },
    f => { f.cfg.awake.groups[0].enabled = false; }, f => { f.st.lastUserAt = f.t; },
    f => { f.st.blockedUntil = f.t + 100; }, f => { f.st.inflight = {}; },
    f => { f.cfg.awake.maxPerGroupPerDay = 0; }, f => { f.cfg.roostHost.decide.responseMode = 'modules'; },
    f => { f.muted = true; }, f => { f.pace = 'quiet'; }, f => { f.cfg.roostHost.decide.policy.quietHours = [10, 17]; },
    f => { Object.assign(f.cfg.roostHost.decide.policy, { guestQuietFrom: '10:00', guestQuietTo: '16:00' }); },
    f => { f.cfg.roostHost.decide.policy.proactiveEnabled = false; },
    f => { f.cfg.roostHost.decide.policy.interjectChance = 0.01; }, f => f.d.noteInitiative('room'),
    f => f.d.check({ chat: { kind: 'group', chatId: 'room' }, text: '这里有人吗？', id: 'x', mentioned: true }),
  ]) {
    const { f } = fixture(t);
    setup(f);
    assert.equal((await f.ask()).body.ok, false, setup.toString());
    assert.equal(f.calls.length, 0);
    assert.equal(f.events.length, 1);
  }
  const { f } = fixture(t);
  f.cfg.dryRun = true;
  assert.equal((await f.ask()).body.state, 'dry');
  assert.equal(f.calls.length, 0);
  f.cfg.dryRun = false;
  assert.equal((await f.ask()).body.state, 'sent');
});

test('pluginCall：生成中撤令牌、撤群授权、开静音或新真人批次都取消投递', async t => {
  for (const mutate of [
    f => { f.client = { ...f.client, hash: 'rotated' }; }, f => { f.auth = false; }, f => { f.muted = true; },
    f => { f.cfg.enabled = false; }, f => { f.t += 100_000; },
    f => f.d.check({ chat: { kind: 'group', chatId: 'room' }, text: '新问题？', id: 'm', mentioned: true }),
  ]) {
    const { f } = fixture(t);
    f.model = () => { mutate(f); return { ok: true, text: '你好' }; };
    assert.equal((await f.ask()).body.ok, false);
    assert.equal(f.sent.length, 0);
  }
});

test('pluginCall：与消息、群主动和审核轮互斥，拦自触发、同群并发和小时上限', async t => {
  const { f } = fixture(t);
  const legacy = () => f.turns.message({ body: { target: 'room', text: f.body.context }, client: f.client }, () => ({ status: 202 }));
  assert.equal((await f.turns.withAwake(() => f.ask())).status, 409);
  const busy = f.queue.push('room', async () => {});
  assert.equal((await f.ask()).status, 409);
  await busy.promise;
  f.model = async () => {
    assert.equal((await f.ask()).body.error, 'inflight');
    assert.equal((await legacy()).status, 409);
    assert.deepEqual(await f.turns.withAwake(() => assert.fail()), []);
    return { ok: true, text: '<<skip>>' };
  };
  assert.equal((await f.ask()).body.state, 'skipped');
  assert.equal((await legacy()).status, 409);
  f.model = () => ({ ok: true, text: '<<skip>>' });
  for (let i = 2; i <= 4; i++) {
    f.t += 11 * 60_000;
    assert.equal((await f.ask({ requestId: 'id' + i, context: 'c' + i })).status, i < 4 ? 200 : 429);
  }
  const { f: first } = fixture(t);
  assert.equal((await first.turns.message({ body: { target: 'room' }, client: first.client }, () => ({ status: 202 }))).status, 202);
  assert.equal((await first.ask()).status, 409);
});

test('pluginCall：失败分档、审核和未知不重投，日志不包含正文，坏回执拒绝运行', async t => {
  for (const [state, model, delivery] of [
    ['review', null, { ok: true, pending: true }], ['unknown', null, { network: true }],
    ['definite', null, { skipped: true }], ['dry', null, { ok: true, dryRun: true }],
    ['model_error', { ok: false }], ['unsafe_output', { ok: true, text: '<@all>' }],
  ]) {
    const { f } = fixture(t);
    if (model) f.model = () => model;
    f.deliver = () => delivery;
    const r = await f.ask();
    assert.equal(r.body.state || r.body.error, state);
    assert.equal(f.events[0].note, 'fixture ' + state);
    assert.equal((await f.ask()).body.replay, true);
    assert.equal(f.sent.length, model ? 0 : 1);
    assert.equal(f.d.snapshot().room.interjectTimes.length, 0);
  }
  const { f, dir } = fixture(t);
  writeFileSync(join(dir, 'turn.json'), 'broken');
  assert.equal((await f.ask()).status, 503);
  assert.equal(f.calls.length, 0);
});

test('pluginCall：旧消息仅在已配对目标按同请求号或同内容拦截，优先尊重显式目标', async t => {
  const { f } = fixture(t);
  assert.equal((await f.ask()).body.state, 'sent');
  const forwarded = [];
  const send = body => f.turns.message({ body, client: f.client }, args => {
    forwarded.push(args.body);
    return { status: 202 };
  });
  const conflict = { status: 409, body: { ok: false, error: 'conflict' } };
  assert.deepEqual(await send({ chatId: 'room', requestId: f.body.requestId, text: '新正文' }), conflict);
  assert.deepEqual(await send({ target: ' room ', requestId: 'new', text: ' ' + f.body.context }), conflict);
  const other = { target: 'other', chatId: 'room', requestId: f.body.requestId, text: f.body.context };
  assert.equal((await send(other)).status, 202);
  assert.deepEqual(forwarded, [other]);
  assert.deepEqual(f.events.map(e => e.note), ['fixture sent', 'message_conflict', 'message_conflict']);
  assert.equal(f.calls.length, 1);
});

test('pluginCall：发送前严格按 90 秒过期，失效的群列表与配对配置都拒绝', async t => {
  for (const [change, expected] of [
    [f => { f.t += 89_999; }, 'sent'],
    [f => { f.t += 90_000; }, 'expired'],
    [f => { f.cfg.awake.groups = {}; }, 'group_budget'],
    [f => { f.cfg.roostHost.turnRequests = [null]; }, 'forbidden'],
    [f => { f.client.scopes = 'agent:write,proactive:write,message:write'; }, 'forbidden'],
  ]) {
    const { f } = fixture(t);
    f.model = () => { change(f); return { ok: true, text: '还有进展吗？' }; };
    const { body } = await f.ask();
    assert.equal(body.state || body.error, expected, change.toString());
    assert.equal(f.calls.length, 1);
    assert.equal(f.sent.length, expected === 'sent' ? 1 : 0);
  }
});

const sleep = ms => new Promise(r => setTimeout(r, ms));

test('pluginCall：看门狗超时先按 unknown 占额，后台送达后同回执结算为 sent 且不重复入队', async t => {
  const { dir, f } = fixture(t, { queueOpts: { capMs: 30, unref: false } });
  f.deliver = () => new Promise(r => setTimeout(() => r({ ok: true }), 80));
  const r = await f.ask();
  assert.deepEqual(r, { status: 503, body: { ok: false, error: 'queue_error' } });
  const read = () => JSON.parse(readFileSync(join(dir, 'turn.json'), 'utf8'));
  assert.equal(read()[0].state, 'unknown');
  assert.equal(f.turns.awakeAllowed('room'), false);
  const retry = await f.ask({ requestId: 'next', context: '新背景' });
  assert.equal(retry.body.error, 'cooldown');
  assert.equal(f.calls.length, 1);
  const replay = await f.ask();
  assert.equal(replay.body.error, 'unknown');
  assert.equal(replay.body.replay, true);
  await sleep(120);
  assert.equal(read()[0].state, 'sent');
  assert.equal(f.sent.length, 1);
  assert.equal(f.calls.length, 1);
  f.cfg.awake.maxPerGroupPerDay = 1;
  f.t += 600_001;
  assert.equal((await f.ask({ requestId: 'after', context: '又一轮' })).body.error, 'group_budget');
  assert.equal((await f.ask()).body.replay, true);
  assert.equal(f.calls.length, 1);
});

test('pluginCall：超时后未送达按 expired 释放额度，不占消耗', async t => {
  const { dir, f } = fixture(t, { queueOpts: { capMs: 30, unref: false } });
  f.model = () => new Promise(r => setTimeout(() => r({ ok: true, text: '慢回复' }), 80));
  const r = await f.ask();
  assert.deepEqual(r, { status: 503, body: { ok: false, error: 'queue_error' } });
  const read = () => JSON.parse(readFileSync(join(dir, 'turn.json'), 'utf8'));
  assert.equal(read()[0].state, 'unknown');
  await sleep(120);
  assert.equal(read()[0].state, 'expired');
  assert.equal(f.sent.length, 0);
  assert.equal(f.turns.awakeAllowed('room'), true);
  const replay = await f.ask();
  assert.equal(replay.body.error, 'expired');
  assert.equal(replay.body.replay, true);
});

test('message：被拒不占冷却，受理成功才冷却 10 分钟', async t => {
  const { f } = fixture(t);
  const rejected = await f.turns.message({ body: { target: 'room', text: '' }, client: f.client }, () => ({ status: 400, body: { ok: false, error: 'bad_request' } }));
  assert.equal(rejected.status, 400);
  const denied = await f.turns.message({ body: { target: 'room', text: 'x' }, client: f.client }, () => ({ status: 200, body: { ok: false } }));
  assert.equal(denied.status, 200);
  f.model = () => ({ ok: true, text: '<<skip>>' });
  assert.equal((await f.ask()).body.state, 'skipped');
  const { f: g } = fixture(t);
  const ok = await g.turns.message({ body: { target: 'room', text: 'hi' }, client: g.client }, () => ({ status: 202, body: { ok: true } }));
  assert.equal(ok.status, 202);
  assert.equal((await g.ask()).body.error, 'busy');
  g.t += 600_000;
  g.model = () => ({ ok: true, text: '<<skip>>' });
  assert.equal((await g.ask()).body.state, 'skipped');
});

test('message：同群并发只放行一条，未决占位不绕过冲突', async t => {
  const { f } = fixture(t);
  let release;
  const gate = new Promise(r => { release = r; });
  let n = 0;
  const original = () => { n++; return gate.then(() => ({ status: 202, body: { ok: true } })); };
  const first = f.turns.message({ body: { target: 'room', text: '一' }, client: f.client }, original);
  const second = f.turns.message({ body: { target: 'room', text: '二' }, client: f.client }, original);
  const secondOut = await Promise.race([second, sleep(50).then(() => null)]);
  release();
  assert.equal((await first).status, 202);
  assert.ok(secondOut, '并发第二条应立即判冲突，不能挂起');
  assert.equal(secondOut.status, 409);
  assert.equal(secondOut.body.error, 'conflict');
  assert.equal(n, 1);
  assert.equal((await f.ask()).body.error, 'busy');
});

test('pluginCall：x-request-id 头兜底请求号，同头重试不重复入队，体头不一致 400', async t => {
  const { f } = fixture(t);
  const hdr = id => ({ headers: { 'x-request-id': id } });
  const body = { chatId: 'room', reason: '结果已出', context: '星象观测结束' };
  const call = (patch, req) => f.hook({ body: { ...body, ...patch }, client: f.client, req });
  const first = await call({}, hdr('hdr-1'));
  assert.deepEqual(first, { status: 200, body: { ok: true, state: 'sent' } });
  const again = await call({}, hdr('hdr-1'));
  assert.deepEqual(again.body, { ok: true, state: 'sent', replay: true });
  const sameBody = await call({ requestId: 'hdr-1' }, hdr('hdr-1'));
  assert.equal(sameBody.body.replay, true);
  const mismatch = await call({ requestId: 'body-2' }, hdr('hdr-1'));
  assert.deepEqual(mismatch, { status: 400, body: { ok: false, error: 'bad_request' } });
  const headerChanged = await call({ requestId: 'hdr-1' }, hdr('hdr-2'));
  assert.equal(headerChanged.status, 400);
  const bodyOnly = await call({ requestId: 'body-3' });
  assert.equal(bodyOnly.body.error, 'cooldown');
  const badHeader = await call({ requestId: undefined }, hdr('bad id'));
  assert.equal(badHeader.status, 400);
  assert.equal(f.calls.length, 1);
  assert.equal(f.sent.length, 1);
});
