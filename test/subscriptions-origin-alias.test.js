/**
 * 080 · 订阅中心 S4b 批 1（宿主）：origins / notice.source 支持别名（owner / recent）。
 *
 * 覆盖：
 *   · hooks：`resolveOriginAlias` 依赖（非 null 覆盖并补齐 / null = 解析不到）、
 *     register 解析不到**丢弃该条**（全丢 → origins: []，不 400）、
 *     publish 的 `notice.source` 解析不到仍 **400**、抛错/非对象按 null 不 500、
 *     未注入依赖时行为与 S4 完全一致；
 *   · 宿主：`host.ts` 实现 `resolveOriginAlias` 并注入、订阅 hub 的 `send` 真算
 *     `group_push` 授权并把 `hasGroupAuthz` 传进 `sendOut` 参数；
 *   · 纯逻辑 `ext-origin-alias.ts`：别名判定与解析（单一真相源）。
 *
 * 跑法：node --test test/subscriptions-origin-alias.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { roomKeyOf } from '../src/subscriptions.js';
import { createSubscriptionApiHooks } from '../src/ext-subscriptions-hooks.js';
import { aliasOfOrigin, resolveOriginAliasSpec } from '../src/ext-origin-alias.js';
import { createRoostHostChannel } from '../src/channel.js';

/** 剥掉块注释与行注释（保留换行与字符串），跳过字符串与转义 */
function stripComments(src) {
  let out = '';
  let i = 0;
  let state = 'code';
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; out += '  '; i += 2; continue; }
      if (ch === '/' && next === '*') { state = 'block'; out += '  '; i += 2; continue; }
      if (ch === "'") { state = 'single'; out += ch; i++; continue; }
      if (ch === '"') { state = 'double'; out += ch; i++; continue; }
      if (ch === '`') { state = 'template'; out += ch; i++; continue; }
      out += ch; i++; continue;
    }
    if (state === 'line') {
      out += ch === '\n' ? '\n' : ' ';
      if (ch === '\n') state = 'code';
      i++; continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; out += '  '; i += 2; continue; }
      out += ch === '\n' ? '\n' : ' ';
      i++; continue;
    }
    if (ch === '\\') { out += ch + (next ?? ''); i += 2; continue; }
    if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) state = 'code';
    out += ch; i++;
  }
  return out;
}

/** 取 `name(` 那一次调用的整段（括号配平，跳过字符串） */
function sliceCall(src, name, occurrence = 0) {
  let idx = -1;
  let from = 0;
  for (let k = 0; k <= occurrence; k++) {
    idx = src.indexOf(`${name}(`, from);
    assert.ok(idx >= 0, `找不到第 ${k + 1} 处 ${name}(`);
    from = idx + name.length;
  }
  const open = src.indexOf('(', idx);
  let depth = 0;
  let i = open;
  let quote = '';
  while (i < src.length) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = '';
      i++; continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; i++; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return src.slice(idx, i + 1);
    }
    i++;
  }
  assert.fail(`${name}( 的括号没有配平`);
}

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

const DEFAULT_IDENTITY = { platform: 'qq', botId: 'b1', selfId: 's1' };

function fixture({ identity = DEFAULT_IDENTITY, resolveOriginAlias } = {}) {
  const hub = makeHub();
  let who = identity;
  const opts = {
    hubOf: () => hub,
    identityOf: () => who,
    log: () => {},
  };
  if (resolveOriginAlias !== undefined) opts.resolveOriginAlias = resolveOriginAlias;
  const hooks = createSubscriptionApiHooks(opts).hooks;
  return {
    hub,
    hooks,
    setIdentity(v) {
      who = v;
    },
    client: { extId: 'alpha' },
  };
}

/**
 * 与宿主同一设计的假依赖：非别名**原值直通**（宿主对非别名返回 `{ type, id }`），
 * 命中别名按上下文（ownerId / recentGroup）解析，空 → null（「别名解析不到」）。
 */
const hostLike = (ctx) => async (origin) => {
  if (!aliasOfOrigin(origin)) return { type: origin.type, id: origin.id };
  return resolveOriginAliasSpec(origin, ctx);
};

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

const FIVE = (over = {}) => ({
  platform: 'qq',
  botId: 'b1',
  selfId: 's1',
  type: 'group',
  id: 'g1',
  binding: '',
  mode: 'all',
  memberId: '',
  ...over,
});

// ---------------------------------------------------------------- T1 register 别名解析

test('T1 register：alias owner 解析成主人私聊 u1，响应与 hub 回显解析并补齐后的五元组', async () => {
  const f = fixture({ resolveOriginAlias: hostLike({ ownerId: 'u1', recentGroup: 'g7' }) });
  const r = await f.hooks['subscriptions.register']({
    body: regBody('alpha-src', [
      { type: 'private', id: 'owner' },
      { platform: 'qq', botId: 'b1', selfId: 's1', type: 'group', id: 'g2' },
    ]),
    client: f.client,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  const got = r.body.source.features[0].origins;
  assert.equal(got.length, 2, '别名与普通 origin 都保留');
  assert.deepEqual(got[0], FIVE({ type: 'private', id: 'u1' }), 'owner 别名解析成 u1 并补齐五元组');
  assert.equal(roomKeyOf(got[0]), JSON.stringify(['qq', 'b1', 's1', 'private', 'u1']));
  assert.deepEqual(got[1], FIVE({ type: 'group', id: 'g2' }), '普通 origin 原样补齐');
  const hubFeats = await f.hub.sourceOf('alpha-src').features();
  assert.deepEqual(hubFeats[0].origins, got, 'hub 收到的 origins 与响应回显一致');
});

test('T1b register：别名解析结果带 platform/botId/selfId 时以解析结果优先，缺失再按 identity 补齐', async () => {
  const f = fixture({
    resolveOriginAlias: async (o) => (o.type === 'private' && o.id === 'owner'
      ? { type: 'private', id: 'u1', botId: 'b-alias' }
      : { type: o.type, id: o.id }),
  });
  const r = await f.hooks['subscriptions.register']({
    body: regBody('alpha-src', [{ type: 'private', id: 'owner' }]),
    client: f.client,
  });
  assert.equal(r.status, 200);
  const o = r.body.source.features[0].origins[0];
  assert.equal(o.type, 'private');
  assert.equal(o.id, 'u1');
  assert.equal(o.botId, 'b-alias', '解析结果里的 botId 覆盖宿主 identity');
  assert.equal(o.platform, 'qq', '解析结果缺 platform → identity 补齐');
  assert.equal(o.selfId, 's1', '解析结果缺 selfId → identity 补齐');
});

// ---------------------------------------------------------------- T2 解析不到 → 丢弃该条

test('T2 register：别名解析不到 → 丢弃该条不 400；全部丢弃 → 200 且 origins 为空数组', async () => {
  const f = fixture({ resolveOriginAlias: hostLike({ ownerId: '', recentGroup: '' }) });
  const r = await f.hooks['subscriptions.register']({
    body: regBody('alpha-src', [
      { type: 'group', id: 'g1' },
      { type: 'private', id: 'owner' },
      { type: 'group', id: 'recent' },
    ]),
    client: f.client,
  });
  assert.equal(r.status, 200, '解析不到不是 400');
  assert.equal(r.body.ok, true);
  const got = r.body.source.features[0].origins;
  assert.equal(got.length, 1, '只保留合法的非别名 origin');
  assert.equal(got[0].id, 'g1');
  assert.equal((await f.hub.sourceOf('alpha-src').features())[0].origins.length, 1, 'hub 收到同样只有 1 条');

  const r2 = await f.hooks['subscriptions.register']({
    body: regBody('alpha-src', [{ type: 'private', id: 'owner' }]),
    client: f.client,
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.source.features[0].origins.length, 0);
  assert.deepEqual(r2.body.source.features[0].origins, [], '全被丢 → origins: [] 合法');
  assert.deepEqual((await f.hub.sourceOf('alpha-src').features())[0].origins, []);
});

test('T2b register：注入别名依赖时其它非法 origin 仍 400（只有别名解析不到才跳过）', async () => {
  const f = fixture({ resolveOriginAlias: hostLike({ ownerId: 'u1', recentGroup: 'g7' }) });
  for (const origins of [[{ id: 'g1' }], [{ type: 'dm', id: 'g1' }], [{ type: 'group', id: '   ' }]]) {
    const r = await f.hooks['subscriptions.register']({ body: regBody('alpha-src', origins), client: f.client });
    assert.equal(r.status, 400, `非法 origins 仍应 400：${JSON.stringify(origins)}`);
    assert.equal(r.body.error, 'bad_request');
  }
  /** 身份缺失时非别名补不齐仍 400（与原行为一致） */
  const g = fixture({ identity: {}, resolveOriginAlias: hostLike({ ownerId: '', recentGroup: '' }) });
  const r = await g.hooks['subscriptions.register']({
    body: regBody('alpha-src', [{ type: 'group', id: 'g1' }]),
    client: g.client,
  });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /宿主|补齐/);
});

// ---------------------------------------------------------------- T3 非别名原值直通

test('T3 register：非别名 origin 原值保留，别名上下文全空也不会被丢弃', async () => {
  const f = fixture({ resolveOriginAlias: hostLike({ ownerId: '', recentGroup: '' }) });
  const origins = [
    { type: 'group', id: 'g9' },
    { type: 'private', id: 'u9' },
    { platform: 'qq', botId: 'b1', selfId: 's1', type: 'channel', id: 'c3' },
  ];
  const r = await f.hooks['subscriptions.register']({ body: regBody('alpha-src', origins), client: f.client });
  assert.equal(r.status, 200);
  assert.deepEqual(
    r.body.source.features[0].origins.map((o) => [o.type, o.id]),
    [['group', 'g9'], ['private', 'u9'], ['channel', 'c3']],
  );
  assert.deepEqual(r.body.source.features[0].origins[0], FIVE({ type: 'group', id: 'g9' }));
});

// ---------------------------------------------------------------- T4 依赖抛错 / 非对象

test('T4 register：resolveOriginAlias 抛错或返回非对象 → 当 null 丢弃该条，不 500', async () => {
  const weird = async (o) => {
    if (o.type === 'private') throw new Error('boom');
    if (o.id === 'g2') return 'not-an-object';
    if (o.id === 'g3') return 42;
    return { type: o.type, id: o.id };
  };
  const f = fixture({ resolveOriginAlias: weird });
  const r = await f.hooks['subscriptions.register']({
    body: regBody('alpha-src', [
      { type: 'group', id: 'g1' },
      { type: 'private', id: 'owner' },
      { type: 'group', id: 'g2' },
      { type: 'group', id: 'g3' },
    ]),
    client: f.client,
  });
  assert.equal(r.status, 200, '抛错不能变 500');
  assert.deepEqual(r.body.source.features[0].origins.map((o) => o.id), ['g1']);

  const g = fixture({ resolveOriginAlias: async () => { throw new Error('boom'); } });
  const r2 = await g.hooks['subscriptions.register']({
    body: regBody('alpha-src', [{ type: 'group', id: 'g1' }]),
    client: g.client,
  });
  assert.equal(r2.status, 200);
  assert.deepEqual(r2.body.source.features[0].origins, [], '全抛错 = 全解析不到 → origins: []');
});

// ---------------------------------------------------------------- T5 publish 别名

test('T5 publish：notice.source 别名 owner / recent 解析后合法并投递，hub 收到 u1 / g7', async () => {
  const f = fixture({ resolveOriginAlias: hostLike({ ownerId: 'u1', recentGroup: 'g7' }) });
  assert.equal((await f.hooks['subscriptions.register']({
    body: regBody('alpha-src', [{ type: 'group', id: 'g7' }]),
    client: f.client,
  })).status, 200);

  const input = { type: 'private', id: 'owner' };
  const r = await f.hooks['subscriptions.publish']({ body: pubBody({ source: input }), client: f.client });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(f.hub.published.length, 1);
  const got = f.hub.published[0].notice.source;
  assert.equal(got.id, 'u1');
  assert.deepEqual(got, FIVE({ type: 'private', id: 'u1' }), 'h.publish 收到的 cleanNotice.source 已解析并补齐');
  assert.equal(roomKeyOf(got), JSON.stringify(['qq', 'b1', 's1', 'private', 'u1']));
  assert.deepEqual(input, { type: 'private', id: 'owner' }, '不改调用方入参');

  const r2 = await f.hooks['subscriptions.publish']({
    body: pubBody({ source: { type: 'group', id: 'recent' } }),
    client: f.client,
  });
  assert.equal(r2.status, 200);
  assert.equal(f.hub.published.length, 2);
  assert.equal(f.hub.published[1].notice.source.id, 'g7');
  assert.equal(f.hub.published[1].notice.source.type, 'group');
  assert.equal(f.hub.published[1].notice.source.platform, 'qq');
});

// ---------------------------------------------------------------- T6 publish 解析不到 → 400

test('T6 publish：别名解析不到仍 400（合法会话 / 补齐语义），依赖抛错也不 500', async () => {
  const f = fixture({ resolveOriginAlias: hostLike({ ownerId: '', recentGroup: '' }) });
  assert.equal((await f.hooks['subscriptions.register']({
    body: regBody('alpha-src', [{ type: 'group', id: 'g1' }]),
    client: f.client,
  })).status, 200);
  for (const source of [{ type: 'private', id: 'owner' }, { type: 'group', id: 'recent' }]) {
    const r = await f.hooks['subscriptions.publish']({ body: pubBody({ source }), client: f.client });
    assert.equal(r.status, 400, `别名解析不到必须 400：${JSON.stringify(source)}`);
    assert.equal(r.body.error, 'bad_request');
    assert.match(r.body.message, /合法会话/);
    assert.match(r.body.message, /补齐/);
  }
  assert.equal(f.hub.published.length, 0, '解析不到一条都不投');

  const g = fixture({ resolveOriginAlias: async () => { throw new Error('boom'); } });
  assert.equal((await g.hooks['subscriptions.register']({
    body: regBody('alpha-src', [{ type: 'group', id: 'g1' }]),
    client: g.client,
  })).status, 200);
  const r2 = await g.hooks['subscriptions.publish']({
    body: pubBody({ source: { type: 'private', id: 'ghost' } }),
    client: g.client,
  });
  assert.equal(r2.status, 400, '依赖抛错 → 当解析不到 → 400，不是 500');
  assert.equal(r2.body.error, 'bad_request');
});

// ---------------------------------------------------------------- T7 不注入依赖时零回归

test('T7 回归：不传 resolveOriginAlias 时别名写法按原值进（不解析、不丢弃）', async () => {
  const f = fixture();
  const r = await f.hooks['subscriptions.register']({
    body: regBody('alpha-src', [{ type: 'private', id: 'owner' }]),
    client: f.client,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.source.features[0].origins[0].type, 'private');
  assert.equal(r.body.source.features[0].origins[0].id, 'owner', '未注入依赖时不做别名解析');
  const p = await f.hooks['subscriptions.publish']({
    body: pubBody({ source: { type: 'private', id: 'owner' } }),
    client: f.client,
  });
  assert.equal(p.status, 200);
  assert.equal(f.hub.published[0].notice.source.id, 'owner');
});

// ---------------------------------------------------------------- T8 宿主实现与注入切片

test('T8 宿主切片：host.ts 实现 resolveOriginAlias 并注入 createSubscriptionApiHooks', () => {
  const host = stripComments(fs.readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8'));
  const fnStart = host.indexOf('async function resolveOriginAlias(');
  assert.ok(fnStart >= 0, 'host.ts 缺 resolveOriginAlias 实现');
  const callAt = host.indexOf('const subscriptionApi = createSubscriptionApiHooks(', fnStart);
  assert.ok(callAt > fnStart, 'resolveOriginAlias 必须在 createSubscriptionApiHooks 调用点之前定义');
  const fnBody = host.slice(fnStart, callAt);
  assert.match(fnBody, /ownerId\(/, 'owner 别名取 ownerId()');
  assert.match(fnBody, /resolveRecentGroup\(/, 'recent 别名取 resolveRecentGroup()');
  assert.match(fnBody, /aliasOfOrigin\(/, '别名判定走纯函数 aliasOfOrigin');
  assert.match(fnBody, /resolveOriginAliasSpec\(/, '别名解析走纯函数 resolveOriginAliasSpec');
  assert.match(fnBody, /try\s*\{[^}]*resolveRecentGroup\(\)/s, 'resolveRecentGroup 调用要在 try 里');
  assert.match(host, /import \{ aliasOfOrigin, resolveOriginAliasSpec \} from '\.\/ext-origin-alias\.js'/);

  const wired = (text) => {
    const at = text.indexOf('createSubscriptionApiHooks({');
    if (at < 0) return false;
    const end = text.indexOf('});', at);
    if (end < 0) return false;
    const call = text.slice(at, end);
    return /resolveOriginAlias,/.test(call) && /identityOf:\s*subscriptionIdentityOf/.test(call);
  };
  assert.equal(wired(host), true, '调用点必须注入 resolveOriginAlias（与 identityOf 并列）');
  const dropped = host.replace(/\n\s*resolveOriginAlias,\n/, '\n');
  assert.notEqual(dropped, host, '反向对照的替换必须命中');
  assert.equal(wired(dropped), false, '反向对照：删掉注入行必须判 false');

  /** 单一真相源：别名值只在 ext-origin-alias.ts，不写死在 host.ts */
  const aliasMod = fs.readFileSync(new URL('../ts-src/ext-origin-alias.ts', import.meta.url), 'utf8');
  assert.ok(aliasMod.includes("'@owner'") && aliasMod.includes("'recent-group'"), '别名集合在 ext-origin-alias.ts');
  assert.equal(host.includes("'@owner'"), false, 'host.ts 不应写死 @owner 别名');
  assert.equal(host.includes("'recent-group'"), false, 'host.ts 不应写死 recent-group 别名');
});

// ---------------------------------------------------------------- T9 订阅 hub send 的群授权切片

test('T9 宿主切片：订阅 hub 的 send 真算 group_push 授权，并把 hasGroupAuthz 传进 sendOut 参数', () => {
  const host = stripComments(fs.readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8'));
  const sendOk = (text) => {
    const hubAt = text.indexOf('createSubscriptionHub(');
    if (hubAt < 0) return false;
    const sendAt = text.indexOf('send: async (target, content) => {', hubAt);
    if (sendAt < 0) return false;
    const onSaveAt = text.indexOf('onSave:', sendAt);
    if (onSaveAt < 0) return false;
    const body = text.slice(sendAt, onSaveAt);
    if (!/hasGroupAuthz\s*=\s*Boolean\(memory\.hasAuthz\(targetId,\s*'group_push',\s*aliasesOf\(targetId\)\)\)/.test(body)) return false;
    let call = '';
    try {
      call = sliceCall(body, 'sendOut', 0);
    } catch {
      return false;
    }
    return /hasGroupAuthz/.test(call);
  };
  assert.equal(sendOk(host), true, '订阅 hub send 必须算 group_push 授权并传给 sendOut');

  const noArg = host.replace("...(scene === 'group' ? { hasGroupAuthz } : {}),", '');
  assert.notEqual(noArg, host, '反向对照的替换必须命中');
  assert.equal(sendOk(noArg), false, '反向对照：sendOut 参数里不带 hasGroupAuthz 必须判 false');

  const noCalc = host.replace("hasGroupAuthz = Boolean(memory.hasAuthz(targetId, 'group_push', aliasesOf(targetId)));", '');
  assert.notEqual(noCalc, host, '反向对照的替换必须命中');
  assert.equal(sendOk(noCalc), false, '反向对照：删掉 group_push 授权计算必须判 false');
});

// ---------------------------------------------------------------- T10 纯函数

test('T10 纯函数：aliasOfOrigin / resolveOriginAliasSpec 覆盖 private owner/me、group recent 系列、group: 前缀、未知值 null、空上下文 null', () => {
  for (const id of ['owner', 'me', '@owner', 'private', ' Owner ', 'ME']) {
    assert.deepEqual(aliasOfOrigin({ type: 'private', id }), { alias: 'owner' }, `private/${id} 应命中 owner 别名`);
  }
  assert.equal(aliasOfOrigin({ type: 'private', id: 'u1' }), null);
  assert.equal(aliasOfOrigin({ type: 'group', id: 'owner' }), null, 'owner 只对 private 生效');
  assert.equal(aliasOfOrigin({ type: 'private', id: 'recent' }), null, 'recent 只对 group 生效');
  for (const id of ['recent', 'recent-group', 'group:recent', 'RECENT', 'Recent-Group']) {
    assert.deepEqual(aliasOfOrigin({ type: 'group', id }), { alias: 'recentGroup' }, `group/${id}`);
  }
  assert.deepEqual(aliasOfOrigin({ type: 'group', id: 'group:g9' }), { alias: 'groupId', id: 'g9' });
  assert.deepEqual(aliasOfOrigin({ type: 'group', id: ' group:G9 ' }), { alias: 'groupId', id: 'G9' });
  assert.equal(aliasOfOrigin({ type: 'group', id: 'g9' }), null);
  assert.equal(aliasOfOrigin({ type: 'channel', id: 'owner' }), null);
  assert.equal(aliasOfOrigin(null), null);
  assert.equal(aliasOfOrigin([]), null);
  assert.equal(aliasOfOrigin({ type: 1, id: 'owner' }), null);
  assert.equal(aliasOfOrigin({ type: 'private' }), null);

  assert.deepEqual(resolveOriginAliasSpec({ type: 'private', id: 'owner' }, { ownerId: ' u1 ' }), { type: 'private', id: 'u1' });
  assert.deepEqual(resolveOriginAliasSpec({ type: 'private', id: 'me' }, { ownerId: 'u1' }), { type: 'private', id: 'u1' });
  assert.deepEqual(resolveOriginAliasSpec({ type: 'group', id: 'recent' }, { recentGroup: 'g7' }), { type: 'group', id: 'g7' });
  assert.deepEqual(resolveOriginAliasSpec({ type: 'group', id: 'recent-group' }, { recentGroup: 'g7' }), { type: 'group', id: 'g7' });
  assert.deepEqual(resolveOriginAliasSpec({ type: 'group', id: 'group:recent' }, { recentGroup: 'g7' }), { type: 'group', id: 'g7' });
  assert.deepEqual(resolveOriginAliasSpec({ type: 'group', id: 'group:g9' }, {}), { type: 'group', id: 'g9' });
  /** 命中别名但上下文为空 → null（hooks 据此 register 丢弃 / publish 400） */
  assert.equal(resolveOriginAliasSpec({ type: 'private', id: 'owner' }, { ownerId: '' }), null);
  assert.equal(resolveOriginAliasSpec({ type: 'private', id: 'owner' }, { ownerId: '   ' }), null);
  assert.equal(resolveOriginAliasSpec({ type: 'private', id: 'owner' }), null);
  assert.equal(resolveOriginAliasSpec({ type: 'group', id: 'recent' }, { recentGroup: '' }), null);
  assert.equal(resolveOriginAliasSpec({ type: 'group', id: 'recent' }), null);
  assert.equal(resolveOriginAliasSpec({ type: 'group', id: 'group:' }), null);
  assert.equal(resolveOriginAliasSpec({ type: 'group', id: 'group:   ' }), null);
  /** 未知值 / 非别名一律 null（调用方按原值直通，不丢） */
  assert.equal(resolveOriginAliasSpec({ type: 'group', id: 'g9' }, { recentGroup: 'g7' }), null);
  assert.equal(resolveOriginAliasSpec({ type: 'private', id: 'u9' }, { ownerId: 'u1' }), null);
  assert.equal(resolveOriginAliasSpec({ type: 'channel', id: 'owner' }, { ownerId: 'u1' }), null);
  assert.equal(resolveOriginAliasSpec(null, { ownerId: 'u1' }), null);
});

// ---------------------------------------------------------------- T11 群授权行为

test('T11 群授权行为：hasGroupAuthz=false 时 channel.send 本地拒绝不打接口，订阅 send 返回 { ok:false }', async () => {
  let called = 0;
  const ch = createRoostHostChannel({ host: { rpc: async () => { called += 1; return {}; } } });
  const r = await ch.send({ scene: 'group', target: 'g1', text: '播报', hasGroupAuthz: false });
  assert.equal(r.ok, false);
  assert.match(r.message, /group_push/);
  assert.equal(called, 0, '没有 group_push 授权不能打官方接口');
  /** 订阅 hub send 的返回判定：`{ ok: !r?.pending && !!r?.ok, ids: ... }` */
  const mid = r?.id ?? r?.messageId;
  const out = { ok: !r?.pending && !!r?.ok, ids: !r?.pending && r?.ok && mid ? [String(mid)] : [] };
  assert.deepEqual(out, { ok: false, ids: [] }, '无授权 → sendOut ok:false → 订阅 send 返回 ok:false');

  let sent = 0;
  const ch2 = createRoostHostChannel({ host: { rpc: async (m) => { if (m === 'msg.send') sent += 1; return { id: 'M1' }; } } });
  const okr = await ch2.send({ scene: 'group', target: 'g1', text: '播报', hasGroupAuthz: true });
  assert.equal(okr.ok, true, '有授权时照常发出');
  assert.equal(sent, 1);
});
