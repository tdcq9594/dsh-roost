/**
 * 073 · 订阅中心 S4 前置：来源会话身份由宿主补齐（`type/id` 简化形态）。
 *
 * 跑法：node --test test/subscriptions-origin-identity.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { roomKeyOf } from '../src/subscriptions.js';
import { createSubscriptionApiHooks } from '../src/ext-subscriptions-hooks.js';

const stripComments = (s) =>
  String(s)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

/** 假 hub：记录 register / publish 收到的参数，支持 sourceOf / unregister / list 所需快照。 */
function makeHub() {
  const sources = new Map();
  const published = [];
  const reports = [];
  return {
    published,
    reports,
    register(src) {
      sources.set(src.id, src);
    },
    unregister(id) {
      sources.delete(id);
    },
    sourceOf(id) {
      return sources.get(id) || null;
    },
    async publish(sourceId, notice) {
      published.push({ sourceId, notice });
      const src = sources.get(sourceId);
      const feats = src ? await src.features() : [];
      const f = Array.isArray(feats) ? feats.find((x) => x && x.id === notice.feature) : null;
      if (!f) return { ok: false, receipts: [] };
      const room = roomKeyOf(notice.source);
      const ids = [`msg-${notice.source.id}`];
      reports.push({
        at: Date.now(),
        ids,
        room,
        source: sourceId,
        feature: notice.feature,
        name: f.name,
        ref: 'ref-1',
        binding: '',
      });
      return { ok: true, receipts: [{ target: notice.source, ids }] };
    },
    reportsSnapshot() {
      return reports.slice();
    },
    routesSnapshot() {
      return { plans: {} };
    },
  };
}

function fixture(t, initialIdentity = { platform: 'qq', botId: 'b1', selfId: 's1' }) {
  const hub = makeHub();
  let identity = initialIdentity;
  const hooks = createSubscriptionApiHooks({
    hubOf: () => hub,
    identityOf: () => identity,
    log: () => {},
  }).hooks;
  return {
    hub,
    hooks,
    setIdentity(v) {
      identity = v;
    },
    client: { extId: 'alpha' },
  };
}

const regBody = (id = 'alpha-src', origins = [{ type: 'group', id: 'g1' }]) => ({
  id,
  name: 'A 来源',
  features: [{ id: 'video', name: '视频更新', origins }],
});

const pubBody = (notice) => ({
  source: 'alpha-src',
  notice: {
    feature: 'video',
    key: 'evt-1',
    content: { text: 'hello' },
    ...notice,
  },
});

// ---------------------------------------------------------------- T1 register 补齐

test('T1 register：origins 只写 type/id 时由宿主身份补齐五元组，hub 与返回体一致', async (t) => {
  const f = fixture(t);
  const r = await f.hooks['subscriptions.register']({ body: regBody(), client: f.client });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  const expected = {
    platform: 'qq',
    botId: 'b1',
    selfId: 's1',
    type: 'group',
    id: 'g1',
    binding: '',
    mode: 'all',
    memberId: '',
  };
  const src = f.hub.sourceOf('alpha-src');
  assert.ok(src, 'hub 应收到注册来源');
  const feats = await src.features();
  assert.deepEqual(feats[0].origins[0], expected, 'hub 收到的 origins 必须补齐');
  assert.deepEqual(r.body.source.features[0].origins[0], expected, '返回体 origins 同样补齐');
});

// ---------------------------------------------------------------- T2 publish 补齐

test('T2 publish：notice.source 只写 type/id 时补齐五元组，roomKey 对齐', async (t) => {
  const f = fixture(t);
  assert.equal((await f.hooks['subscriptions.register']({ body: regBody(), client: f.client })).status, 200);
  const inputSource = { type: 'private', id: 'u1' };
  const r = await f.hooks['subscriptions.publish']({
    body: pubBody({ source: inputSource }),
    client: f.client,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(f.hub.published.length, 1);
  const got = f.hub.published[0].notice.source;
  assert.deepEqual(got, {
    platform: 'qq',
    botId: 'b1',
    selfId: 's1',
    type: 'private',
    id: 'u1',
    binding: '',
    mode: 'all',
    memberId: '',
  });
  assert.equal(roomKeyOf(got), JSON.stringify(['qq', 'b1', 's1', 'private', 'u1']));
  assert.deepEqual(inputSource, { type: 'private', id: 'u1' }, '不改调用方传入的 source 对象');
});

// ---------------------------------------------------------------- T3 补不齐 / 非法一律 400

test('T3 补不齐仍 400：身份缺失、type 非法、id 为空均拒绝', async (t) => {
  for (const badIdentity of [{}, null, undefined]) {
    const f = fixture(t);
    f.setIdentity(badIdentity);
    const reg = await f.hooks['subscriptions.register']({ body: regBody(), client: f.client });
    assert.equal(reg.status, 400);
    assert.equal(reg.body.error, 'bad_request');
    assert.match(reg.body.message, /宿主|补齐/);

    // 先带完整身份注册成功，再把身份拿掉后 publish 只给 type/id → 400
    f.setIdentity({ platform: 'qq', botId: 'b1', selfId: 's1' });
    assert.equal((await f.hooks['subscriptions.register']({ body: regBody(), client: f.client })).status, 200);
    f.setIdentity(badIdentity);
    const pub = await f.hooks['subscriptions.publish']({
      body: pubBody({ source: { type: 'group', id: 'g1' } }),
      client: f.client,
    });
    assert.equal(pub.status, 400);
    assert.equal(pub.body.error, 'bad_request');
    assert.match(pub.body.message, /宿主|补齐/);
  }

  const f = fixture(t);
  for (const origins of [
    [{ id: 'g1' }],
    [{ type: 'dm', id: 'g1' }],
    [{ type: 'group', id: '   ' }],
  ]) {
    const r = await f.hooks['subscriptions.register']({ body: regBody('alpha-src', origins), client: f.client });
    assert.equal(r.status, 400, `非法 origins 应 400：${JSON.stringify(origins)}`);
    assert.equal(r.body.error, 'bad_request');
  }
  assert.equal((await f.hooks['subscriptions.register']({ body: regBody(), client: f.client })).status, 200);
  for (const source of [{ id: 'u1' }, { type: 'dm', id: 'u1' }, { type: 'group', id: '' }]) {
    const r = await f.hooks['subscriptions.publish']({ body: pubBody({ source }), client: f.client });
    assert.equal(r.status, 400, `非法 notice.source 应 400：${JSON.stringify(source)}`);
    assert.equal(r.body.error, 'bad_request');
  }
});

// ---------------------------------------------------------------- T4 显式值优先

test('T4 显式值优先：显式 platform/botId/selfId 不被宿主身份覆盖', async (t) => {
  const f = fixture(t);
  const r = await f.hooks['subscriptions.register']({
    body: regBody('alpha-src', [{ platform: 'qq', botId: 'own', selfId: 'own2', type: 'group', id: 'g9' }]),
    client: f.client,
  });
  assert.equal(r.status, 200);
  const feats = await f.hub.sourceOf('alpha-src').features();
  assert.equal(feats[0].origins[0].botId, 'own');
  assert.equal(feats[0].origins[0].selfId, 'own2');
  assert.equal(feats[0].origins[0].platform, 'qq');
  assert.equal(feats[0].origins[0].id, 'g9');
});

// ---------------------------------------------------------------- T5 只补缺失字段

test('T5 身份只补缺失：只给 botId 时 selfId/platform 来自宿主', async (t) => {
  const f = fixture(t);
  const r = await f.hooks['subscriptions.register']({
    body: regBody('alpha-src', [{ botId: 'own', type: 'group', id: 'g1' }]),
    client: f.client,
  });
  assert.equal(r.status, 200);
  const o = (await f.hub.sourceOf('alpha-src').features())[0].origins[0];
  assert.equal(o.botId, 'own');
  assert.equal(o.selfId, 's1');
  assert.equal(o.platform, 'qq');
});

// ---------------------------------------------------------------- T6 list 返回补齐后五元组

test('T6 list：注册后 list 返回的 origins 为补齐后的五元组', async (t) => {
  const f = fixture(t);
  assert.equal((await f.hooks['subscriptions.register']({ body: regBody(), client: f.client })).status, 200);
  const r = await f.hooks['subscriptions.list']({ query: {}, client: f.client });
  assert.equal(r.status, 200);
  assert.equal(r.body.sources.length, 1);
  const origin = r.body.sources[0].features[0].origins[0];
  assert.deepEqual(origin, {
    platform: 'qq',
    botId: 'b1',
    selfId: 's1',
    type: 'group',
    id: 'g1',
    binding: '',
    mode: 'all',
    memberId: '',
  });
  assert.ok(r.body.sources[0].targets.includes(JSON.stringify(['qq', 'b1', 's1', 'group', 'g1'])));
});

// ---------------------------------------------------------------- T7 既有完整五元组回归

test('T7 回归：完整五元组 origin 照常 register → publish → unregister', async (t) => {
  const f = fixture(t);
  const full = [{ platform: 'qq', botId: 'b1', selfId: 's1', type: 'group', id: 'g1' }];
  assert.equal((await f.hooks['subscriptions.register']({ body: regBody('alpha-src', full), client: f.client })).status, 200);
  const pub = await f.hooks['subscriptions.publish']({
    body: pubBody({ source: { platform: 'qq', botId: 'b1', selfId: 's1', type: 'group', id: 'g1' } }),
    client: f.client,
  });
  assert.equal(pub.status, 200);
  assert.equal(pub.body.ok, true);
  const un = await f.hooks['subscriptions.unregister']({ body: { id: 'alpha-src' }, client: f.client });
  assert.equal(un.status, 200);
  assert.equal(un.body.removed, true);
  assert.equal(f.hub.sourceOf('alpha-src'), null);
});

// ---------------------------------------------------------------- T8 hook 源码切片

test('T8 源码切片：register 与 publish 都先 fillOrigin 再 isValidOrigin，形参含 identityOf', () => {
  const src = stripComments(fs.readFileSync(new URL('../ts-src/ext-subscriptions-hooks.ts', import.meta.url), 'utf8'));

  const orderOk = (text) => {
    const parseAt = text.indexOf('const parseFeatures =');
    const hooksAt = text.indexOf('return {\n    hooks:');
    const pubAt = text.indexOf("'subscriptions.publish'");
    const unregAt = text.indexOf("'subscriptions.unregister'");
    if (parseAt < 0 || hooksAt <= parseAt || pubAt < 0 || unregAt <= pubAt) return false;
    const okSection = (sec) => {
      const fi = sec.indexOf('fillOrigin(');
      const iv = sec.indexOf('isValidOrigin(');
      return fi >= 0 && iv >= 0 && fi < iv;
    };
    // register 的 origins 走 parseFeatures（fillOrigin → isValidOrigin）；
    // publish 的 notice.source 在 publish hook 内（fillOrigin → isValidOrigin）
    const regUsesIdentity = /parseFeatures\(body\?\.features,\s*resolveIdentity\(\)\)/.test(
      text.slice(text.indexOf("'subscriptions.register'"), pubAt),
    );
    return regUsesIdentity && okSection(text.slice(parseAt, hooksAt)) && okSection(text.slice(pubAt, unregAt));
  };

  assert.equal(orderOk(src), true, '两处都必须先 fillOrigin 再 isValidOrigin');

  const noFillInRegister = src.replace('const filled = fillOrigin(o, identity);', '');
  assert.equal(orderOk(noFillInRegister), false, '删掉 register 的 fillOrigin 必须判 false');

  const swapped = src.replace(
    'const filled = fillOrigin(o, identity);\n          if (!isValidOrigin(filled)) {',
    'if (!isValidOrigin(o)) {\n            const filled = fillOrigin(o, identity);',
  );
  assert.equal(orderOk(swapped), false, '把 register 两行顺序颠倒必须判 false');

  const noFillInPublish = src.replace('const filledSource = fillOrigin(notice.source, resolveIdentity());', 'const filledSource = notice.source;');
  assert.equal(orderOk(noFillInPublish), false, '删掉 publish 的 fillOrigin 必须判 false');

  const sigAt = src.indexOf('export function createSubscriptionApiHooks(');
  const sigEnd = src.indexOf('}: any = {})', sigAt);
  assert.ok(sigAt >= 0 && sigEnd > sigAt, '找不到 createSubscriptionApiHooks 形参');
  assert.match(src.slice(sigAt, sigEnd), /identityOf/, '形参里必须出现 identityOf');
});

// ---------------------------------------------------------------- T9 host 接线切片

test('T9 源码切片：host 注入 identityOf，subscriptionIdentityOf 与 subscriptionRoomOf 同口径', () => {
  const host = stripComments(fs.readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8'));

  const wired = (text) => {
    const callAt = text.indexOf('createSubscriptionApiHooks({');
    if (callAt < 0) return false;
    const callEnd = text.indexOf('});', callAt);
    if (callEnd < 0) return false;
    if (!/identityOf:\s*subscriptionIdentityOf/.test(text.slice(callAt, callEnd))) return false;
    if (!/function subscriptionIdentityOf\(/.test(text)) return false;
    const roomAt = text.indexOf('const subscriptionRoomOf =');
    if (roomAt < 0) return false;
    const roomEnd = text.indexOf('const subscriptionTurnExtraAllow', roomAt);
    if (roomEnd < 0) return false;
    const room = text.slice(roomAt, roomEnd);
    return /subscriptionIdentityOf\(\)/.test(room);
  };

  assert.equal(wired(host), true, 'host 必须显式注入 identityOf 且 subscriptionRoomOf 复用同一身份函数');
  assert.equal(
    wired("const subscriptionApi = createSubscriptionApiHooks({ hubOf: () => subscriptionHub, identityOf: () => null }); function subscriptionIdentityOf() {} const subscriptionRoomOf = () => { const x = subscriptionIdentityOf(); }; const subscriptionTurnExtraAllow = 1;"),
    false,
    'identityOf 写成 () => null 必须判 false',
  );
  assert.equal(
    wired("const subscriptionApi = createSubscriptionApiHooks({ hubOf: () => subscriptionHub, identityOf: subscriptionIdentityOf }); function subscriptionIdentityOf() {} const subscriptionRoomOf = () => { return 'x'; }; const subscriptionTurnExtraAllow = 1;"),
    false,
    'subscriptionRoomOf 未复用 subscriptionIdentityOf 必须判 false',
  );
});
