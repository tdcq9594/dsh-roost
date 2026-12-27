import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecider, resolvePolicy } from '../src/roost-decide.js';
import { createGroupSettings } from '../src/group-settings.js';

function fixture() {
  let now = 1_800_000_000_000;
  let cfg = { enabled: true, roostHost: { decide: {
    policy: { quietHours: [0, 0], interjectChance: 1 },
    overrides: { room: { responseMode: 'chat' }, other: { engagedEnabled: false } },
  } } };
  const speaker = {
    chatKind: 'group', chatId: 'room', bucket: 'owner',
    payload: { id: 'inbound', sender: { id: 'owner' } },
    turnMessages: [{ id: 'm', senderId: 'owner', text: '确认群设置 interjectChance=0' }],
  };
  const events = [];
  let saves = 0;
  const create = (extra = {}) => createGroupSettings({
    read: () => cfg, save: (next) => { cfg = next; saves++; },
    audit: (row) => events.push(row), now: () => now, ...extra,
  });
  const tool = create()('room', () => speaker);
  return { speaker, create, tool, events, cfg: () => cfg, saves: () => saves, advance: () => { now += 61_000; } };
}

test('group_settings：拒绝越权先于验参和读盘，同一实例保存失败不占冷却', async () => {
  const f = fixture();
  let reads = 0, writes = 0;
  const tool = f.create({
    read: () => { reads++; return f.cfg(); },
    save: next => {
      if (++writes === 1) throw Error('write failed');
      Object.assign(f.cfg(), next);
    },
  })('room', () => f.speaker);
  f.speaker.bucket = 'member';
  assert.equal((await tool.execute([])).code, 'forbidden');
  f.speaker.bucket = 'owner';
  assert.equal((await tool.execute([])).code, 'invalid');
  assert.equal(reads, 0);
  const update = () => tool.execute({ interjectChance: 0 });
  assert.equal((await update()).code, 'storage_error');
  assert.equal(resolvePolicy(f.cfg(), 'room').interjectChance, 1);
  assert.equal((await update()).code, 'updated');
  assert.equal(resolvePolicy(f.cfg(), 'room').interjectChance, 0);
  assert.equal(writes, 2);
  assert.equal(reads, 3);
});

test('group_settings：真判定器即时读新值，保留其他覆盖、pending、quiet 和 pace', async () => {
  const f = fixture();
  const chat = { kind: 'group', chatId: 'room' };
  let pace;
  const d = createDecider({ cfg: f.cfg, paceOf: () => pace, random: () => 0 });
  d.check({ chat, id: 'a', mentioned: true, sender: { id: 'x' }, text: '这里最近怎么样？' });
  const before = structuredClone(d.snapshot());
  assert.ok(before.room.pending.length);
  assert.equal((await f.tool.execute()).interjectChance, 1);
  assert.equal((await f.tool.execute({ interjectChance: 0 })).ok, true);
  assert.deepEqual(d.snapshot(), before);
  assert.equal(resolvePolicy(f.cfg(), 'room').responseMode, 'chat');
  assert.equal(resolvePolicy(f.cfg(), 'other').interjectChance, 1);
  assert.equal(resolvePolicy(f.cfg(), 'other').engagedEnabled, false);
  const ask = (id) => d.check({ chat, id, sender: { id }, text: '今晚出门散步吗？' });
  assert.equal(ask('b').chance, 0);
  pace = 'chatty';
  assert.equal(ask('c').chance, 0.4);
  pace = 'quiet';
  assert.equal(ask('d').chance, 0);
  assert.deepEqual(f.cfg().roostHost.decide.policy.quietHours, [0, 0]);
  assert.match(f.events.at(-1).note, /interjectChance.*1.*0/);
});

test('group_settings：拒绝跨群、非群、非主人、扩展与无真人轮', async () => {
  for (const patch of [{ chatId: 'other' }, { chatKind: 'c2c' }, { chatKind: 'guild' },
    { bucket: 'admin' }, { bucket: 'unknown' }, { payload: { id: 'api-mod-1', sender: { id: 'owner' } } },
    { turnMessages: [] }, { payload: {} }]) {
    const f = fixture();
    Object.assign(f.speaker, patch);
    assert.equal((await f.tool.execute()).code, 'forbidden');
    assert.equal((await f.tool.execute({ interjectChance: 0 })).ok, false);
    assert.equal(f.saves(), 0);
    assert.equal(f.events.length, 2);
  }
});

test('group_settings：敏感键/类型/范围/多键拒绝，模型无法代填确认', async () => {
  const f = fixture();
  for (const args of [null, [], { responseMode: 'chat' }, { proactiveEnabled: true }, { maxPerHour: 100 },
    { chatId: 'other' }, { interjectChance: -1 }, { interjectChance: NaN }, { interjectChance: '0' },
    { interjectChance: 1.1 }, { engagedEnabled: 'true' }, { interjectChance: 0, engagedEnabled: true }]) {
    assert.equal((await f.tool.execute(args)).code, 'invalid');
  }
  assert.equal((await f.tool.execute({ interjectChance: 0.1 })).code, 'confirmation_required');
  f.speaker.turnMessages[0].senderId = 'visitor';
  assert.equal((await f.tool.execute({ interjectChance: 0 })).ok, false);
  assert.equal(f.saves(), 0);
});

test('group_settings：同值幂等、跨轮冷却、试运行和读写失败均不假报成功', async () => {
  const f = fixture();
  const change = () => f.tool.execute({ interjectChance: 0 });
  assert.equal((await change()).code, 'updated');
  assert.equal((await change()).code, 'unchanged');
  assert.equal(f.saves(), 1);
  f.speaker.turnMessages[0].text = '确认群设置 engagedEnabled=false';
  const again = () => f.tool.execute({ engagedEnabled: false });
  assert.equal((await again()).code, 'cooldown');
  f.advance();
  f.cfg().dryRun = true;
  assert.equal((await again()).code, 'dry_run');
  f.cfg().dryRun = false;
  const fail = () => { throw Error('sensitive'); };
  for (const extra of [{ save: fail }, { read: fail }]) {
    const bad = f.create(extra)('room', () => f.speaker);
    assert.equal((await bad.execute({ engagedEnabled: false })).code, 'storage_error');
    assert.match(f.events.at(-1).note, /storage_error/);
  }
  assert.equal((await again()).code, 'updated');
  assert.equal(resolvePolicy(f.cfg(), 'room').engagedEnabled, false);
  f.cfg().enabled = false;
  assert.equal((await f.tool.execute()).code, 'disabled');
  assert.doesNotMatch(JSON.stringify(f.events), /sensitive|确认群设置/);
});

test('group_settings：同群重挂后写冷却仍为 60 秒，其他群独立计时', async () => {
  const f = fixture();
  let now = 0;
  const mount = f.create({ now: () => now });
  const tool = id => mount(id, () => ({ ...f.speaker, chatId: id }));
  assert.equal((await tool('room').execute({ interjectChance: 0 })).code, 'updated');
  assert.equal((await tool('other').execute({ interjectChance: 0 })).code, 'updated');
  f.speaker.turnMessages[0].text = '确认群设置 interjectChance=1';
  const reset = () => tool('room').execute({ interjectChance: 1 });
  now = 59_999;
  assert.equal((await reset()).code, 'cooldown');
  assert.equal(f.saves(), 2);
  now = 60_000;
  assert.deepEqual(await reset(), { ok: true, code: 'updated', interjectChance: 1 });
  assert.equal(f.saves(), 3);
  assert.equal(resolvePolicy(f.cfg(), 'other').interjectChance, 0);
});

test('group_settings：内层限制恢复后，旧引用仍服从本轮准入，换轮须重新授权', async () => {
  const { readFileSync } = await import('node:fs');
  const { createQqToolState } = await import('../src/qq-tool-state.js');
  const permissions = await import('../src/permissions.js');
  const src = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');
  const defAt = src.indexOf('const def = groupSettings(chat.chatId,');
  const defEnd = src.indexOf('groupToolReady.set(', defAt);
  const start = src.indexOf('if (restrictAbort) {');
  const end = src.indexOf('awake.noteUser(chat.chatId, chat.kind)', start);
  assert.ok(defAt > 0 && defEnd > defAt && start > 0 && end > start);
  const f = fixture();
  const sid = 'test';
  const agent = { session: { id: sid } };
  const speaker = new Map([[sid, f.speaker]]);
  const state = createQqToolState({ dirOf: () => '', log() {} });
  const env = { ...permissions, qqToolRegistry: state, agent, sid, speaker, groupSettings: f.create(),
    chat: { kind: 'group', chatId: 'room' }, restrictAbort: '', payload: f.speaker.payload };
  const cached = Function('env', 'with(env){' + src.slice(defAt, defEnd) + '\nreturn def;}')(env);
  const begin = Function('env', 'with(env){return (async()=>{' + src.slice(start, end) + '\n})();}');
  state.setDenied(agent, ['group_settings']);
  const restore = state.wrapRestore(agent, () => {});
  await begin(env);
  state.setDenied(agent, ['group_settings']);
  state.wrapRestore(agent, () => {})();
  assert.equal((await cached.execute({ interjectChance: 0 })).code, 'forbidden');
  assert.equal(f.saves(), 0);
  restore();
  speaker.set(sid, { ...f.speaker, groupSettingsAllowed: undefined });
  assert.equal((await cached.execute({})).code, 'forbidden');
  await begin({ ...env, payload: { ...env.payload } });
  assert.equal((await cached.execute({ interjectChance: 0 })).code, 'forbidden', '另一条入站不能为当前发言授权');
  await begin(env);
  assert.equal((await cached.execute({})).code, 'read');
  state.setDenied(agent, ['group_settings']);
  assert.equal((await cached.execute({})).code, 'forbidden');
  assert.equal((await cached.execute({ interjectChance: 0 })).code, 'forbidden', '初始允许也须执行时复核');
  assert.equal(f.saves(), 0);
  state.wrapRestore(agent, () => {})();
  assert.equal((await cached.execute({ interjectChance: 0 })).code, 'updated');
  assert.equal(f.saves(), 1);
});

test('group_settings：参数声明独立，修改声明不能扩权，原型键和非有限概率拒绝', async () => {
  const f = fixture();
  const mount = f.create();
  const tool = mount('room', () => f.speaker);
  const expected = {
    interjectChance: { type: 'number', description: '旁听插话概率，0 到 1' },
    engagedEnabled: { type: 'boolean', description: '是否允许续接' },
  };
  assert.deepEqual(tool.parameters, expected);
  tool.parameters.interjectChance.type = 'string';
  tool.parameters.extra = { type: 'number' };
  assert.deepEqual(mount('room', () => f.speaker).parameters, expected);
  for (const key of ['__proto__', 'constructor', 'toString', 'extra']) {
    assert.equal((await tool.execute({ [key]: 0 })).code, 'invalid');
  }
  for (const value of ['0', Infinity, -Infinity, null, false]) {
    assert.equal((await tool.execute({ interjectChance: value })).code, 'invalid');
  }
  assert.equal(f.saves(), 0);
  assert.deepEqual(await tool.execute({ interjectChance: 0 }), { ok: true, code: 'updated', interjectChance: 0 });
  assert.equal(f.saves(), 1);
});

test('group_settings：本轮确认消息撤回后不可写入，未撤回仍可写，持久撤回记录同样拦截', async () => {
  const f = fixture();
  const revoked = new Set(['m']);
  const recalled = new Set();
  const tool = f.create({
    isRevoked: (chatId, m) => chatId === 'room' && revoked.has(m.id),
    isRecalled: (chatId, m) => chatId === 'room' && recalled.has(m.id),
  })('room', () => f.speaker);
  const blocked = await tool.execute({ interjectChance: 0 });
  assert.equal(blocked.code, 'confirmation_required');
  assert.equal(f.saves(), 0);
  assert.equal(resolvePolicy(f.cfg(), 'room').interjectChance, 1);
  revoked.delete('m');
  assert.equal((await tool.execute({ interjectChance: 0 })).code, 'updated');
  assert.equal(f.saves(), 1);
  f.speaker.turnMessages[0].text = '确认群设置 interjectChance=1';
  recalled.add('m');
  const late = await tool.execute({ interjectChance: 1 });
  assert.equal(late.code, 'confirmation_required');
  assert.equal(f.saves(), 1);
  assert.equal(resolvePolicy(f.cfg(), 'room').interjectChance, 0);
});

test('group_settings：跨消息与旧轮确认不可用于本轮写入', async () => {
  const f = fixture();
  f.speaker.turnMessages = [{ id: 'new', senderId: 'owner', text: '随便聊聊' }];
  assert.equal((await f.tool.execute({ interjectChance: 0 })).code, 'confirmation_required');
  assert.equal(f.saves(), 0);
});

test('group_settings：第 501 个群覆写被容量拒绝且不落盘，第 500 个与已有群更新仍可写', async () => {
  const withOverrides = (overrides) => {
    const f = fixture();
    f.cfg().roostHost.decide.overrides = overrides;
    return f;
  };
  const full = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`g${i}`, { interjectChance: 0.5 }]));
  const rejected = withOverrides({ ...full });
  const fail = await rejected.tool.execute({ interjectChance: 0 });
  assert.equal(fail.ok, false);
  assert.equal(fail.code, 'capacity');
  assert.equal(rejected.saves(), 0);
  assert.equal(Object.prototype.hasOwnProperty.call(rejected.cfg().roostHost.decide.overrides, 'room'), false);

  const almost = Object.fromEntries(Array.from({ length: 499 }, (_, i) => [`g${i}`, { interjectChance: 0.5 }]));
  const room500 = withOverrides({ ...almost });
  assert.equal((await room500.tool.execute({ interjectChance: 0 })).code, 'updated');
  assert.equal(room500.saves(), 1);
  assert.equal(Object.keys(room500.cfg().roostHost.decide.overrides).length, 500);
  assert.equal(resolvePolicy(room500.cfg(), 'room').interjectChance, 0);

  const existing = withOverrides({ ...full, room: { responseMode: 'chat', interjectChance: 0.5 } });
  const updated = await existing.tool.execute({ interjectChance: 0 });
  assert.equal(updated.code, 'updated');
  assert.equal(existing.saves(), 1);
  assert.equal(resolvePolicy(existing.cfg(), 'room').interjectChance, 0);
  assert.equal(Object.keys(existing.cfg().roostHost.decide.overrides).length, 501);
});

test('group_settings：保存未落盘不回报成功且不占冷却', async () => {
  const f = fixture();
  let drop = true;
  const tool = f.create({
    save: (next) => {
      if (drop) return;
      Object.assign(f.cfg(), next);
    },
  })('room', () => f.speaker);
  const bad = await tool.execute({ interjectChance: 0 });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'storage_error');
  drop = false;
  assert.equal((await tool.execute({ interjectChance: 0 })).code, 'updated');
  assert.equal(resolvePolicy(f.cfg(), 'room').interjectChance, 0);
});
