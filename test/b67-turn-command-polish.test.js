/**
 * 067 · 受控回合去重/群阻塞、命令占名、图库提示与旧框架下线接口过滤。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { controlledFixture } from './controlled-turn-fixture.js';
import { planCommandCatalog, acceptCommandCatalog } from '../src/ext-command-catalog.js';
import { GALLERY_HINT, GALLERY_HINT_READONLY, stickersHintText } from '../src/gallery.js';
import { CHANNEL_QQ_FALLBACK, CHANNEL_QQ_OFFLINE, channelMethodsOf } from '../src/host.js';

const hashOf = value => createHash('sha256').update(JSON.stringify([value])).digest('hex');

function fixture(t, opts) {
  const dir = mkdtempSync(join(tmpdir(), 'b67-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = controlledFixture(dir, opts);
  f.cfg.roostHost.turnRequests.push({ extId: 'fixture', chatId: 'room2' });
  f.cfg.awake.groups.push({ chatId: 'room2', enabled: true });
  return { dir, f };
}

const accepted = () => ({ status: 202, body: { ok: true } });
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('067-1 重复 /v1/message 同群同文本 10 分钟内被拦；被拒/跨群/过期不误伤', async t => {
  const { f } = fixture(t);
  const send = (text, target = 'room') => f.turns.message(
    { body: { target, text }, client: f.client }, accepted,
  );
  assert.equal((await send('同一句话')).status, 202);
  const dup = await send('同一句话');
  assert.deepEqual(dup, { status: 409, body: { ok: false, error: 'conflict' } });
  assert.equal(f.events.at(-1).note, 'message_conflict');
  // 冷却按群隔离：另一个群不受影响
  assert.equal((await send('同一句话', 'room2')).status, 202);
  // 冷却过期后同群同文本可再受理
  f.t += 600_001;
  assert.equal((await send('同一句话')).status, 202);

  const { f: g } = fixture(t);
  const rejected = await g.turns.message(
    { body: { target: 'room', text: '被拒的话' }, client: g.client },
    () => ({ status: 400, body: { ok: false, error: 'bad_request' } }),
  );
  assert.equal(rejected.status, 400);
  const retry = await g.turns.message(
    { body: { target: 'room', text: '被拒的话' }, client: g.client }, accepted,
  );
  assert.equal(retry.status, 202, '被拒不占 10 分钟冷却');
});

test('067-1 内容哈希口径统一：跨通道同文本命中，旧回执 content 字段兼容，requestId 重放不变', async t => {
  const { dir, f } = fixture(t);
  assert.equal((await f.ask()).body.state, 'sent');
  const rows = JSON.parse(readFileSync(join(dir, 'turn.json'), 'utf8'));
  assert.equal(typeof rows[0].textHash, 'string');
  assert.equal(rows[0].textHash, hashOf(f.body.context.trim()));
  const conflict = await f.turns.message(
    { body: { target: 'room', text: ` ${f.body.context} ` }, client: f.client }, accepted,
  );
  assert.deepEqual(conflict, { status: 409, body: { ok: false, error: 'conflict' } });
  // 同 requestId 重放仍走回执 replay，不因内容去重误判
  assert.equal((await f.ask()).body.replay, true);

  const { dir: oldDir, f: old } = fixture(t);
  const room = hashOf('room');
  const text = '旧版本回执里的正文';
  writeFileSync(join(oldDir, 'turn.json'), JSON.stringify([{
    key: 'old-key', room, source: 'old-source',
    digest: 'old-digest', content: hashOf(text),
    at: old.t, state: 'sent', status: 200,
  }]));
  const oldHit = await old.turns.message(
    { body: { target: 'room', text }, client: old.client }, accepted,
  );
  assert.deepEqual(oldHit, { status: 409, body: { ok: false, error: 'conflict' } });
});

test('067-2 A 群运行/唤醒不阻塞 B 群，同群仍互斥', async t => {
  const { f } = fixture(t);
  let releaseModel;
  const gate = new Promise(r => { releaseModel = r; });
  const model = f.model;
  let first = true;
  f.model = () => {
    if (!first) return model();
    first = false;
    return gate.then(() => model());
  };
  const runningA = f.ask({ chatId: 'room', requestId: 'a-run', context: 'A 群运行中' });
  await sleep(10);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.ask({ chatId: 'room2', requestId: 'b-run', context: 'B 群照常' })).status, 200);
  assert.equal((await f.ask({ chatId: 'room', requestId: 'a-run', context: 'A 群运行中' })).status, 409);
  releaseModel();
  assert.equal((await runningA).body.state, 'sent');

  const { f: w } = fixture(t);
  let releaseWake;
  const wakeGate = new Promise(r => { releaseWake = r; });
  const waking = w.turns.withAwake(() => wakeGate, ['room']);
  assert.equal((await w.ask({ chatId: 'room', requestId: 'a-wake', context: 'A 群唤醒中' })).status, 409);
  assert.equal((await w.ask({ chatId: 'room2', requestId: 'b-wake', context: 'B 群放行' })).status, 200);
  assert.deepEqual(await w.turns.withAwake(() => assert.fail(), ['room']), [], '同群唤醒互斥');
  assert.equal(await w.turns.withAwake(() => 'ok', ['room2']), 'ok', '不同群唤醒互不阻塞');
  releaseWake();
  await waking;
  // 缺省群列表仍保持旧口径：无运行时进入，唤醒期间该群仍互斥
  const { f: legacy } = fixture(t);
  assert.equal((await legacy.turns.withAwake(() => legacy.ask({ chatId: 'room', requestId: 'a-legacy', context: '旧口径' }))).status, 409);
});

const command = (name, ...aliases) => ({ name, aliases, ownerOnly: true, desc: 'demo' });
const ext = (id, ...commands) => ({ id, commands, actions: [{ id: 'ping' }] });

test('067-3 停用命令的主名与别名都释放，其他扩展可拿原名和别名', () => {
  const source = [
    ext('aa', { ...command('refresh', '刷新'), hidden: true }),
    ext('bb', command('refresh', '刷新')),
    ext('cc', command('刷新')),
  ];
  const plan = planCommandCatalog(source, null);
  const [aa, bb, cc] = plan.extensions;
  assert.equal(bb.commands[0].name, 'refresh');
  assert.deepEqual(bb.commands[0].aliases, ['刷新']);
  assert.equal(cc.commands[0].name, 'cc-刷新');
  assert.notEqual(aa.commands[0].name, 'refresh');
  assert.notEqual(aa.commands[0].aliases[0], '刷新');
  const active = acceptCommandCatalog(plan, {});
  assert.deepEqual(active.resolve('ext:bb', 'refresh', '刷新'), { name: 'refresh', trigger: '刷新' });
  assert.deepEqual(active.resolve('ext:aa', aa.commands[0].name, aa.commands[0].aliases[0]), {
    name: 'refresh', trigger: '刷新',
  });
  // 别名未被占时停用命令仍保留自己的别名
  const solo = planCommandCatalog([ext('aa', { ...command('refresh', '刷新'), hidden: true })], null);
  assert.deepEqual(solo.extensions[0].commands[0].aliases, ['刷新']);
});

const galleryTools = ['gallery_list', 'gallery_show', 'gallery_save', 'gallery_edit', 'gallery_remove', 'sticker_pick'];

test('067-4 图库提示按写工具可用性裁剪，全可用保持原文', () => {
  const all = new Set(galleryTools);
  const mounted = { ok: true, names: all };
  const base = { enabled: true, galleryToolsOn: true, mounted, registered: all, denied: new Set() };
  assert.equal(stickersHintText(base), GALLERY_HINT);
  assert.ok(GALLERY_HINT.includes('gallery_save'));
  assert.ok(GALLERY_HINT_READONLY.includes('gallery_list'));
  assert.ok(GALLERY_HINT_READONLY.includes('gallery_show'));
  assert.ok(GALLERY_HINT_READONLY.includes('<<image: #3>>'));

  for (const missing of ['gallery_save', 'gallery_edit', 'gallery_remove']) {
    const denied = stickersHintText({ ...base, denied: new Set([missing]) });
    assert.equal(denied, GALLERY_HINT_READONLY, `${missing} 被收走时裁掉写操作说明`);
    assert.doesNotMatch(denied, /gallery_(save|edit|remove)/);
    const unregistered = stickersHintText({ ...base, registered: new Set(galleryTools.filter(n => n !== missing)) });
    assert.doesNotMatch(unregistered, /gallery_(save|edit|remove)/);
    assert.ok(unregistered.includes('<<image: #3>>'));
  }
  const noWrite = new Set(['gallery_list', 'gallery_show', 'sticker_pick']);
  const readOnly = stickersHintText({ ...base, mounted: { ok: true, names: noWrite }, registered: noWrite });
  assert.equal(readOnly, GALLERY_HINT_READONLY);
});

test('067-5 旧框架下发已下线频道接口被过滤，子频道公告 deprecated 透传，新框架不变', () => {
  assert.deepEqual(CHANNEL_QQ_OFFLINE, [
    'getSchedules', 'getSchedule', 'postSchedule', 'patchSchedule', 'deleteSchedule',
    'postGuildAnnounces', 'deleteGuildAnnounces',
  ]);
  for (const name of CHANNEL_QQ_OFFLINE) assert.equal(CHANNEL_QQ_FALLBACK.has(name), false);

  const oldCaps = {
    getGuildChannels: { group: '频道', risk: 'read' },
    sendChannelMessage: { group: '频道·消息', risk: 'write' },
    getSchedules: { group: '频道·日程', risk: 'read' },
    getSchedule: { group: '频道·日程', risk: 'read' },
    postSchedule: { group: '频道·日程', risk: 'write' },
    patchSchedule: { group: '频道·日程', risk: 'write' },
    deleteSchedule: { group: '频道·日程', risk: 'write' },
    postGuildAnnounces: { group: '频道·公告', risk: 'write' },
    deleteGuildAnnounces: { group: '频道·公告', risk: 'write' },
    postChannelAnnounces: { group: '频道·公告', risk: 'write', deprecated: true },
    deleteChannelAnnounces: { group: '频道·公告', risk: 'write', deprecated: '框架标记' },
    getMe: { group: '用户·身份', risk: 'read' },
  };
  const oldView = channelMethodsOf(oldCaps);
  assert.equal(oldView.hasGroup, true);
  assert.equal(oldView.fallback, false);
  for (const name of CHANNEL_QQ_OFFLINE) assert.equal(Object.hasOwn(oldView.methods, name), false);
  assert.deepEqual(Object.keys(oldView.methods).sort(), [
    'deleteChannelAnnounces', 'getGuildChannels', 'postChannelAnnounces', 'sendChannelMessage',
  ]);
  assert.equal(oldView.methods.postChannelAnnounces.deprecated, true);
  assert.equal(oldView.methods.deleteChannelAnnounces.deprecated, '框架标记');

  const legacyNoGroup = {
    getGuildChannels: { risk: 'read' },
    postChannelAnnounces: { risk: 'write', deprecated: true },
    deleteChannelAnnounces: { risk: 'write' },
    ...Object.fromEntries(CHANNEL_QQ_OFFLINE.map(name => [name, { risk: 'write' }])),
  };
  const fallbackView = channelMethodsOf(legacyNoGroup);
  assert.equal(fallbackView.hasGroup, false);
  assert.equal(fallbackView.fallback, true);
  for (const name of CHANNEL_QQ_OFFLINE) assert.equal(Object.hasOwn(fallbackView.methods, name), false);
  assert.equal(fallbackView.methods.getGuildChannels.group, '频道');
  assert.equal(fallbackView.methods.postChannelAnnounces.group, '频道·公告');
  assert.equal(fallbackView.methods.postChannelAnnounces.deprecated, true);

  const newCaps = {
    getGuildChannels: { group: '频道', risk: 'read' },
    postChannelAnnounces: { group: '频道·公告', risk: 'write', deprecated: true },
  };
  const newView = channelMethodsOf(newCaps);
  assert.deepEqual(Object.keys(newView.methods).sort(), ['getGuildChannels', 'postChannelAnnounces']);
  assert.equal(newView.methods.postChannelAnnounces.deprecated, true);
});

test('067-6 生产两处 withAwake 调用传入 awake.groups 的 chatId 列表（ts 源与构建产物）', () => {
  const ts = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');
  const wired = 'controlledTurns.withAwake((ids) => awake.wakeGroups(ids), (cfg.awake?.groups || []).map(g => g?.chatId).filter(Boolean))';
  for (const [label, source] of [['ts-src/host.ts', ts], ['src/host.js', js]]) {
    assert.equal(source.split(wired).length - 1, 2, `${label} 应有 2 处传入群列表的 withAwake 调用`);
    assert.equal(source.includes('controlledTurns.withAwake(() => awake.wakeGroups())'), false, `${label} 不应保留未传群列表的调用`);
  }
});
