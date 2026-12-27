// U64 · 群管 8 工具聚合（方案 B：qq_group 只读 + qq_group_admin 主人写，默认关）
// 对齐 179 §2.6 T1–T11：legacy 零变化 / 聚合 manifest 与估算 / 读写分派等价 /
// 无效参数与 lossless / 只读档位闸 / 能力页映射与迁移 / 折叠联动 /
// 强制委派与 deny / 提示词面板文档一致性 / 切换回滚与 legacyAlias 共存去重。
import { readClientSource } from './client-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildGroupToolDefs, buildGroupAggregateToolDefs, GROUP_TOOL_LEGACY, GROUP_TOOL_AGGREGATE,
} from '../src/group-tools.js';
import { buildQqToolDefs, registerQqTools } from '../src/qq-tools.js';
import * as TL from '../src/tool-loader.js';
import {
  DEFAULTS, normalizeChatGroupTools, loadConfig, saveConfig, patchConfig, publicConfig,
} from '../src/config.js';
import {
  defaultStore, normalizeStore, migrateToolNames, resolvePolicy, dangerOf, withExtraPool,
} from '../src/capabilities.js';
import { createCapabilityStore } from '../src/capability-store.js';
import { planForcedMainDeny } from '../src/delegation-tool.js';
import { planDenyTools } from '../src/permissions.js';
import { shapeTool, jsonSafe } from '../src/tools.js';
import { buildToolDefs } from '../src/tools.js';
import { buildStickerToolDefs } from '../src/sticker-tools.js';
import { buildGalleryToolDefs } from '../src/gallery-tools.js';
import { buildSubscriptionToolDefs } from '../src/subscription-tools.js';
import { buildMenuTool } from '../src/menu-tool.js';
import { buildProfileTools } from '../src/profile-tool.js';
import { createTaskTool } from '../src/delegation-tool.js';
import { createExtMemoryStore } from '../src/ext-memory-store.js';
import { createExtMemory } from '../src/ext-memory.js';

const TS_DIR = new URL('../ts-src/', import.meta.url);
const readTs = (name) => readFileSync(new URL(name, TS_DIR), 'utf8');
const ROOT = new URL('../', import.meta.url);
const readRoot = (name) => readFileSync(new URL(name, ROOT), 'utf8');

const OLD_EIGHT = [
  'qq_group_info', 'qq_mute', 'qq_group_members', 'qq_mute_status',
  'qq_retract_other', 'qq_ban_all', 'qq_join_request', 'qq_group_brief',
];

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

const makeAdmin = (over = {}) => {
  const calls = [];
  const admin = {
      async info(gid) {
        calls.push(['info', gid]);
        return over.info ?? { ok: true, name: '斗罗内测', role: 'admin', canManage: true, invited: true, memberCount: 9 };
      },
      async mute(a) {
        calls.push(['mute', a]);
        return over.mute ?? { ok: true, seconds: a.seconds, targets: a.targets };
      },
      async join(a) {
        calls.push(['join', a]);
        return over.join ?? { ok: true, requests: [{ member_openid: 'u1', join_request_id: 'r1' }] };
      },
      async members(a) {
        calls.push(['members', a]);
        return over.members ?? {
          ok: true,
          from: 'official',
          members: [
            { openid: 'u1', name: '唐三' },
            { openid: 'u2', name: '小舞' },
            { openid: 'u3', name: '张三' },
          ],
          nextIndex: 0,
        };
      },
      async muteStatus(gid) {
        calls.push(['muteStatus', gid]);
        return over.muteStatus ?? {
          ok: true,
          supported: true,
          globalRule: { mode: 'none', scheduleRules: [], recurringRules: [] },
          members: [],
        };
      },
      async retract(a) {
        calls.push(['retract', a]);
        return over.retract ?? { ok: true, msgId: a.msgId };
      },
      async banAll(a) {
        calls.push(['banAll', a]);
        return over.banAll ?? { ok: true, mode: a.mode, before: 'none', after: a.mode, verified: true };
      },
  };
  admin.calls = calls;
  return { calls, admin };
};

const owner = { bucket: 'owner', senderId: 'U_OWNER', chatId: 'g1', kind: 'group' };
const ownerPrivate = { bucket: 'owner', senderId: 'U_OWNER', chatId: 'U_OWNER', kind: 'c2c' };
const member = { bucket: 'member', senderId: 'U_MEMBER', chatId: 'g1', kind: 'group' };
const unknown = { bucket: 'unknown', senderId: '', chatId: 'g1', kind: 'group' };

const makeLedger = (rows = []) => ({
  available: () => true,
  recent: ({ limit }) => rows.slice(-limit),
});
const groupSession = (id) => ({ chatId: id, kind: 'group', title: 'QQ · 斗罗内测' });

function ctxOf(over = {}) {
  return {
    admin: over.admin ?? null,
    caller: over.caller ?? owner,
    ledger: over.ledger ?? null,
    sessionOf: over.sessionOf ?? groupSession,
    cfg: over.cfg ?? {},
  };
}
function legacyDefs(ctx) {
  return buildGroupToolDefs({
    groupOf: () => ctx.admin,
    callerOf: () => ctx.caller,
    ledgerOf: () => ctx.ledger,
    sessionOf: ctx.sessionOf,
    cfgOf: () => ctx.cfg,
  });
}
function aggDefs(ctx) {
  return buildGroupAggregateToolDefs({
    groupOf: () => ctx.admin,
    callerOf: () => ctx.caller,
    ledgerOf: () => ctx.ledger,
    sessionOf: ctx.sessionOf,
    cfgOf: () => ctx.cfg,
  });
}
const legacyTool = (ctx, name) => legacyDefs(ctx).find((d) => d.name === name);
const aggTool = (ctx, name) => aggDefs(ctx).find((d) => d.name === name);

/** 结果里不能有任何值为 undefined 的自有属性（lossless JSON 硬要求） */
function assertNoUndefined(v, path = 'result') {
  if (v === null || typeof v !== 'object') {
    assert.notEqual(v, undefined, `${path} 是 undefined`);
    return;
  }
  if (Array.isArray(v)) {
    v.forEach((x, i) => assertNoUndefined(x, `${path}[${i}]`));
    return;
  }
  for (const k of Object.keys(v)) {
    assert.notEqual(v[k], undefined, `${path}.${k} 值为 undefined`);
    assertNoUndefined(v[k], `${path}.${k}`);
  }
}

function actualHostDefs(aggregate = false) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-u64-defs-'));
  const noop = () => ({ ok: true });
  const caller = () => ({ bucket: 'owner', chatId: 'c1', kind: 'group', senderId: 'u1' });
  const cfg = () => ({
    chat: { tools: true, groupTools: { aggregate, legacyAlias: false } },
    memory: { tools: true }, persona: { teach: { enabled: true } }, background: { enabled: true },
  });
  try {
    const store = createExtMemoryStore({ dir, log: noop });
    const extMemory = createExtMemory({ store, log: noop });
    const memory = buildToolDefs({
      journal: { add: () => ({ added: true }), list: () => [] },
      graphOf: () => ({ nodes: [] }), callerOf: caller, cfgOf: cfg,
      allowMemory: true, extMemory, personaSupplement: noop,
      personaRefs: {
        readRefs: () => [], personaIdOf: () => 'p', modelSeesImage: () => false,
        shrinkImage: async () => null, admitPromptContent: async () => [],
        turnKeyOf: () => '', log: noop,
      },
      memeLookup: () => ({ hits: [] }), bgList: noop, bgCancel: noop,
      memoryReview: async () => ({ ok: true }),
    });
    const qq = buildQqToolDefs({
      callerOf: () => ({ bucket: 'owner', chatId: 'c1', kind: 'group', said: '', hasPayload: true, senderId: 'u1' }),
      sendOf: noop, closeOf: noop, fileOf: noop, cfgOf: cfg,
      stateOf: () => ({ parts: 0 }), groupOf: () => null,
      infoOf: noop, searchOf: noop, postThreadOf: noop, reminderOf: noop,
      proposeOf: noop, sayOf: noop, noteOf: noop, modulesOf: noop,
      handOf: noop, retractOf: noop,
    });
    const sticker = buildStickerToolDefs({ pickOf: () => ({ ok: true }) });
    const gallery = buildGalleryToolDefs({
      listOf: () => ({}), saveOf: noop, editOf: noop, removeOf: noop, showOf: noop,
    });
    const sub = buildSubscriptionToolDefs({
      hub: {}, currentRoom: () => 'r', currentText: () => '', permission: () => ({ ok: true }),
    });
    const menu = [buildMenuTool({ rpc: noop, cfgOf: cfg, slots: {}, history: [] })];
    const prof = buildProfileTools({ rpc: noop, cfgOf: cfg, history: [] }).tools;
    const task = [createTaskTool({ runtime: {}, runtimeOf: () => null, cfgOf: () => ({}), actorOf: () => null })];
    const all = [...memory, ...qq, ...sticker, ...gallery, ...sub, ...menu, ...prof, ...task];
    const byName = Object.fromEntries(all.map((d) => [d.name, d]));
    return { all, byName, qq };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function fakeRegistry() {
  const tools = new Map();
  const disposed = [];
  return {
    tools,
    disposed,
    ctx: {
      register(tool) {
        if (tools.has(tool.name)) throw new Error(`duplicate tool name: ${tool.name}`);
        tools.set(tool.name, tool);
        return () => {
          tools.delete(tool.name);
          disposed.push(tool.name);
        };
      },
      schemas() {
        return [...tools.values()].map((t) => ({ name: t.name }));
      },
      restrict() { return () => {}; },
    },
  };
}

/* ============================ T1 ============================ */

test('T1 legacy 默认零变化：配置默认关 / 8 名顺序 / 默认 manifest 逐字段相等 / 真实构建 48', () => {
  assert.deepEqual(DEFAULTS.chat.groupTools, { aggregate: false, legacyAlias: false });
  assert.deepEqual(normalizeChatGroupTools(undefined), { aggregate: false, legacyAlias: false });
  assert.deepEqual(normalizeChatGroupTools(null), { aggregate: false, legacyAlias: false });
  assert.deepEqual(normalizeChatGroupTools({ aggregate: 'true', legacyAlias: ' TRUE ' }), { aggregate: true, legacyAlias: true });
  assert.deepEqual(normalizeChatGroupTools({ aggregate: 'yes', legacyAlias: 1 }), { aggregate: false, legacyAlias: false }, '认不出 fail-closed');
  const once = normalizeChatGroupTools({ aggregate: 'true', legacyAlias: 'false' });
  const twice = normalizeChatGroupTools(once);
  assert.deepEqual(twice, { aggregate: true, legacyAlias: false }, '幂等');
  assert.equal(once, twice, '就地改并返回同一对象');

  assert.deepEqual([...GROUP_TOOL_LEGACY], [
    'qq_group_info', 'qq_mute', 'qq_join_request', 'qq_group_brief',
    'qq_group_members', 'qq_mute_status', 'qq_retract_other', 'qq_ban_all',
  ]);
  assert.deepEqual([...GROUP_TOOL_AGGREGATE], ['qq_group', 'qq_group_admin']);

  const defs = legacyDefs(ctxOf({ admin: makeAdmin().admin }));
  assert.deepEqual(defs.map((d) => d.name), [...GROUP_TOOL_LEGACY]);
  assert.deepEqual(defs.map((d) => d.name).sort(), OLD_EIGHT.slice().sort());

  const legacyManifest = TL.buildToolLoaderManifest();
  assert.deepEqual(legacyManifest, TL.TOOL_LOADER_MANIFEST, '默认 manifest 必须与旧常量逐字段相等');
  assert.equal(legacyManifest.deferred.length, 40);
  assert.equal(legacyManifest.always.length + legacyManifest.deferred.length, 48);
  assert.deepEqual(legacyManifest.groups.find((g) => g.id === 'group').tools, [
    'qq_group_info', 'qq_mute', 'qq_group_members', 'qq_mute_status',
    'qq_retract_other', 'qq_ban_all', 'qq_join_request', 'qq_group_brief',
  ], 'legacy 清单顺序与旧常量一致');
  assert.deepEqual(TL.buildToolLoaderManifest({ groupTools: 'legacy' }), TL.TOOL_LOADER_MANIFEST);
  assert.deepEqual(TL.manifestForCfg({}), TL.TOOL_LOADER_MANIFEST);
  assert.deepEqual(TL.manifestForCfg({ chat: { groupTools: { aggregate: false, legacyAlias: true } } }), TL.TOOL_LOADER_MANIFEST, 'aggregate 关时 legacyAlias 不生效');

  const legacyHost = actualHostDefs(false);
  assert.equal(legacyHost.all.length, 48);
  assert.equal(new Set(legacyHost.all.map((d) => d.name)).size, 48);
  const qqGroupNames = legacyHost.qq.map((d) => d.name).filter((n) => OLD_EIGHT.includes(n)).sort();
  assert.deepEqual(qqGroupNames, OLD_EIGHT.slice().sort());
  assert.ok(!legacyHost.qq.some((d) => d.name === 'qq_group' || d.name === 'qq_group_admin'));
});

/* ============================ T2 ============================ */

test('T2 聚合 manifest 与 token 估算：group 2 名 / deferred 34 / 总 42 / 估算 657 快照 <700', () => {
  const aggManifest = TL.buildToolLoaderManifest({ groupTools: 'aggregate' });
  assert.equal(aggManifest.groups.length, 8);
  assert.deepEqual(aggManifest.groups.map((g) => g.id), TL.TOOL_LOADER_GROUPS.map((g) => g.id));
  assert.deepEqual(aggManifest.groups.find((g) => g.id === 'group').tools, ['qq_group', 'qq_group_admin']);
  assert.equal(aggManifest.deferred.length, 34, '基线 deferred 40，聚合 group 8→2 得 34（任务书「39→33」为笔误，总 48→42 一致）');
  assert.equal(aggManifest.always.length + aggManifest.deferred.length, 42);
  for (const old of OLD_EIGHT) {
    assert.ok(!aggManifest.deferred.includes(old), `聚合 deferred 不应含旧名 ${old}`);
  }
  for (const g of aggManifest.groups) {
    if (g.id === 'group') continue;
    const legacyG = TL.TOOL_LOADER_GROUPS.find((x) => x.id === g.id);
    assert.deepEqual(g.tools, legacyG.tools, `非 group 组 ${g.id} 不变`);
  }
  assert.deepEqual(TL.manifestForCfg({ chat: { groupTools: { aggregate: true } } }), aggManifest);
  const aliasManifest = TL.manifestForCfg({ chat: { groupTools: { aggregate: true, legacyAlias: true } } });
  assert.equal(aliasManifest.deferred.length, 42);
  assert.deepEqual(aliasManifest.groups.find((g) => g.id === 'group').tools, ['qq_group', 'qq_group_admin', ...GROUP_TOOL_LEGACY]);

  // 估算表按真实定义实测锁定
  const aggDefsBuilt = aggDefs(ctxOf({ admin: null }));
  const measured = Object.fromEntries(aggDefsBuilt.map((d) => [d.name, TL.estimateToolTokens(d)]));
  assert.deepEqual(measured, { qq_group: 179, qq_group_admin: 478 });
  assert.equal(measured.qq_group + measured.qq_group_admin, 657);
  assert.ok(measured.qq_group + measured.qq_group_admin < 700, '聚合 2 名估算必须 <700（旧 8 名 1046）');
  assert.equal(TL.TOOL_LOADER_TOKEN_ESTIMATES.qq_group, measured.qq_group);
  assert.equal(TL.TOOL_LOADER_TOKEN_ESTIMATES.qq_group_admin, measured.qq_group_admin);

  const legacySaved = TL.estimateSavedTokens([], { manifest: TL.TOOL_LOADER_MANIFEST });
  const aggSaved = TL.estimateSavedTokens([], { manifest: aggManifest });
  assert.equal(legacySaved - aggSaved, 1046 - 657, '聚合较旧 8 名省 389 estTokens');
  assert.equal(TL.estimateSavedTokens(['group'], { manifest: aggManifest }), aggSaved - 657);
  assert.equal(TL.estimateSavedTokens(['group'], { manifest: aggManifest }), TL.estimateSavedTokens(['group'], { manifest: TL.TOOL_LOADER_MANIFEST }), '加载 group 后两态剩余节省相同（其余 7 组一致）');
  assert.equal(TL.estimateSavedTokens(['group', 'group'], { manifest: aggManifest }), aggSaved - 657, '重复组幂等');
  const custom = TL.estimateSavedTokens([], { manifest: aggManifest, estimates: { ...TL.TOOL_LOADER_TOKEN_ESTIMATES, qq_group: 1000 } });
  assert.equal(custom, aggSaved - 179 + 1000);

  assert.equal(TL.isAlwaysTool('qq_group'), false);
  assert.equal(TL.isAlwaysTool('qq_group_admin'), false);
  assert.equal(TL.isAlwaysTool('roost_task'), true);
  assert.ok(!aggManifest.always.includes('qq_group') && !aggManifest.always.includes('qq_group_admin'));
  const catalog = TL.buildCatalogText(aggManifest);
  assert.ok(catalog.includes('qq_group') && catalog.includes('qq_group_admin'));
  assert.ok(!catalog.includes('qq_group_info'));
  assert.ok(catalog.includes(aggManifest.groups[0].summary));
});

/* ============================ T3 ============================ */

test('T3 读动作 4 个分派与旧工具深相等（含群聊/私聊 openid 口径与 brief 文案）', async () => {
  const rows = [
    { time: '10:01', who: '唐三', text: '今天打不打', self: false },
    { time: '10:02', who: '小舞', text: '打啊', self: false },
    { time: '10:03', who: '唐三', text: '那就八点', self: false },
  ];
  async function compareRead(legacyName, action, caller, args = {}) {
    const c1 = ctxOf({ admin: makeAdmin().admin, caller, ledger: makeLedger(rows), cfg: { group: { briefMaxItems: 2 } } });
    const c2 = ctxOf({ admin: makeAdmin().admin, caller, ledger: makeLedger(rows), cfg: { group: { briefMaxItems: 2 } } });
    const r1 = await legacyTool(c1, legacyName).execute(args);
    const r2 = await aggTool(c2, 'qq_group').execute({ action, ...args });
    assert.deepEqual(r2, r1, `${action} 返回必须与旧 ${legacyName} 逐字段相等`);
    assert.deepEqual(c2.admin.calls, c1.admin.calls, `${action} 后端调用必须一致`);
    assertNoUndefined(r2);
    return r2;
  }

  // info：普通群友也能问
  const infoMember = await compareRead('qq_group_info', 'info', member);
  assert.equal(infoMember.ok, true);
  assert.equal(infoMember.name, '斗罗内测');
  assert.equal(infoMember.canManage, true);
  await compareRead('qq_group_info', 'info', ownerPrivate, { groupId: 'g1' });
  const infoNoGid = await compareRead('qq_group_info', 'info', ownerPrivate);
  assert.equal(infoNoGid.ok, false);
  assert.match(infoNoGid.message, /不是群聊/);
  const infoOffline = await compareRead('qq_group_info', 'info', member, { groupId: 'g1' });
  assert.equal(infoOffline.ok, true);

  // members：群里不带 openid，主人私聊才带（档位闸见 T6）
  const memGroup = await compareRead('qq_group_members', 'members', owner);
  assert.equal(memGroup.ok, true);
  assert.equal(memGroup.members.length, 3);
  assert.equal('openid' in memGroup.members[0], false, '群里不带 openid');
  assert.match(memGroup.note, /群里不回 openid/);
  const memDm = await compareRead('qq_group_members', 'members', ownerPrivate, { groupId: 'g1' });
  assert.equal(memDm.members[0].openid, 'u1', '主人私聊带 openid');
  const memLimit = await compareRead('qq_group_members', 'members', owner, { limit: 5 });
  assert.equal(memLimit.ok, true);
  await compareRead('qq_group_members', 'members', ownerPrivate);

  // mute_status：字段一致，群里不带 openid
  const msCtx = makeAdmin({
    muteStatus: {
      ok: true, supported: true,
      globalRule: { mode: 'always', scheduleRules: [], recurringRules: [] },
      members: [{ memberOpenid: 'u9', username: '发广告的', expireAt: '2026-12-04T10:00:00+08:00' }],
    },
  });
  async function compareMs(caller, args = {}) {
    const c1 = ctxOf({ admin: msCtx.admin, caller });
    const c2 = ctxOf({ admin: msCtx.admin, caller });
    const r1 = await legacyTool(c1, 'qq_mute_status').execute(args);
    const r2 = await aggTool(c2, 'qq_group').execute({ action: 'mute_status', ...args });
    assert.deepEqual(r2, r1);
    return r2;
  }
  const msGroup = await compareMs(owner);
  assert.equal(msGroup.globalRule.text, '全员禁言中');
  assert.equal('openid' in msGroup.muted[0], false);
  const msDm = await compareMs(ownerPrivate, { groupId: 'g1' });
  assert.equal(msDm.muted[0].openid, 'u9');

  // brief：主人私聊 + 文案一致；非 owner/群聊仍拒绝且文案一致
  const briefOk = await compareRead('qq_group_brief', 'brief', ownerPrivate, { groupId: 'G_1' });
  assert.equal(briefOk.ok, true);
  assert.equal(briefOk.audience, '只给主人');
  assert.equal(briefOk.count, 2);
  for (const caller of [member, owner, { bucket: 'owner', senderId: 'U_OWNER', chatId: 'g1', kind: 'channel' }]) {
    const r = await compareRead('qq_group_brief', 'brief', caller, { groupId: 'G_1' });
    assert.equal(r.ok, false);
    assert.match(r.message, /只能主人在私聊里查/);
  }
  const briefNoGid = await compareRead('qq_group_brief', 'brief', ownerPrivate);
  assert.match(briefNoGid.message, /要给出群 openid/);
});

/* ============================ T4 ============================ */

test('T4 写动作 4 个分派等价 + 非 owner 写动作 OWNER_ONLY 且 mock 0 调用 + join list 非 owner 可用', async () => {
  async function compareWrite(legacyName, action, caller, legacyArgs, aggArgs = null) {
    const c1 = ctxOf({ admin: makeAdmin().admin, caller, ledger: makeLedger([
      { seq: 1, time: '10:01', who: '唐三', text: '正常聊天', self: false, msgId: 'M1', at: Date.now() - 1000 },
    ]) });
    const c2 = ctxOf({ admin: makeAdmin().admin, caller, ledger: makeLedger([
      { seq: 1, time: '10:01', who: '唐三', text: '正常聊天', self: false, msgId: 'M1', at: Date.now() - 1000 },
    ]) });
    const r1 = await legacyTool(c1, legacyName).execute(legacyArgs);
    const r2 = await aggTool(c2, 'qq_group_admin').execute(aggArgs ?? { action, ...legacyArgs });
    assert.deepEqual(r2, r1, `${action} 返回必须与旧 ${legacyName} 逐字段相等`);
    assert.deepEqual(c2.admin.calls, c1.admin.calls, `${action} 后端调用必须一致`);
    assertNoUndefined(r2);
    return r2;
  }

  // mute：多 openid 拆分 / seconds=0 解禁
  const muteMany = await compareWrite('qq_mute', 'mute', owner, { memberOpenids: 'u1, u2\nu3', seconds: 600 });
  assert.equal(muteMany.ok, true);
  assert.match(muteMany.note, /已禁言 3 人/);
  assert.equal('targets' in muteMany, false, '群里不写 targets 键');
  const muteZero = await compareWrite('qq_mute', 'mute', owner, { memberOpenids: 'u1', seconds: 0 });
  assert.match(muteZero.note, /已解禁/);
  const muteDm = await compareWrite('qq_mute', 'mute', ownerPrivate, { memberOpenids: 'u1', seconds: 60, groupId: 'g1' });
  assert.deepEqual(muteDm.targets, ['u1']);
  const muteWho = await compareWrite('qq_mute', 'mute', owner, { who: '张三', seconds: 60 });
  assert.equal(muteWho.ok, true);

  // retract_other：index / 2 分钟本地拦 / 无 msgId
  const retractOk = await compareWrite('qq_retract_other', 'retract_other', owner, { index: 1, why: '广告' });
  assert.equal(retractOk.ok, true);
  assert.equal(retractOk.who, '唐三');
  const oldLedger = [{ seq: 1, time: '10:02', who: '广告号', text: '加微信', self: false, msgId: 'M1', at: Date.now() - 3 * 60 * 1000 }];
  const cLate1 = ctxOf({ admin: makeAdmin().admin, caller: owner, ledger: makeLedger(oldLedger) });
  const cLate2 = ctxOf({ admin: makeAdmin().admin, caller: owner, ledger: makeLedger(oldLedger) });
  const rLate1 = await legacyTool(cLate1, 'qq_retract_other').execute({});
  const rLate2 = await aggTool(cLate2, 'qq_group_admin').execute({ action: 'retract_other' });
  assert.deepEqual(rLate2, rLate1);
  assert.equal(rLate2.tooLate, true);
  assert.match(rLate2.message, /两分钟/);
  assert.equal(cLate2.admin.calls.length, 0);
  const noIdRows = [{ seq: 1, time: '10:02', who: '广告号', text: '加微信', self: false }];
  const cNo1 = ctxOf({ admin: makeAdmin().admin, caller: owner, ledger: makeLedger(noIdRows) });
  const cNo2 = ctxOf({ admin: makeAdmin().admin, caller: owner, ledger: makeLedger(noIdRows) });
  const rNo1 = await legacyTool(cNo1, 'qq_retract_other').execute({});
  const rNo2 = await aggTool(cNo2, 'qq_group_admin').execute({ action: 'retract_other' });
  assert.deepEqual(rNo2, rNo1);
  assert.match(rNo2.message, /没有官方消息 ID/);
  assert.equal(cNo2.admin.calls.length, 0);

  // ban_all：confirm 透传 / need_confirm / unsupported 文案
  const banOk = await compareWrite('qq_ban_all', 'ban_all', owner, { mode: 'always', confirm: true });
  assert.equal(banOk.ok, true);
  assert.equal(banOk.verified, true);
  const banNeed = makeAdmin({ banAll: { ok: false, reason: 'need_confirm', message: '要先确认' } });
  const bn1 = ctxOf({ admin: banNeed.admin, caller: owner });
  const bn2 = ctxOf({ admin: banNeed.admin, caller: owner });
  const rbn1 = await legacyTool(bn1, 'qq_ban_all').execute({ mode: 'always' });
  const rbn2 = await aggTool(bn2, 'qq_group_admin').execute({ action: 'ban_all', mode: 'always' });
  assert.deepEqual(rbn2, rbn1);
  assert.match(rbn2.message, /确认/);
  assert.equal('before' in rbn2, false, '未返回的 before 不写 undefined 键');
  assert.equal('after' in rbn2, false);
  const banGrey = makeAdmin({ banAll: { ok: false, reason: 'unsupported', before: 'none', after: 'none', message: 'x' } });
  const bg1 = ctxOf({ admin: banGrey.admin, caller: owner });
  const bg2 = ctxOf({ admin: banGrey.admin, caller: owner });
  const rbg1 = await legacyTool(bg1, 'qq_ban_all').execute({ mode: 'always', confirm: true });
  const rbg2 = await aggTool(bg2, 'qq_group_admin').execute({ action: 'ban_all', mode: 'always', confirm: true });
  assert.deepEqual(rbg2, rbg1);
  assert.match(rbg2.message, /QQ 群设置/);

  // join_request：list / approve / decline 等价
  const jList = await compareWrite('qq_join_request', 'join_request', owner, { action: 'list' }, { action: 'join_request', joinAction: 'list' });
  assert.equal(jList.ok, true);
  assert.equal(jList.count, 1);
  const jListDefault = await compareWrite('qq_join_request', 'join_request', owner, {}, { action: 'join_request' });
  assert.equal(jListDefault.ok, true);
  const jApp = await compareWrite('qq_join_request', 'join_request', owner, { action: 'approve', memberOpenid: 'u1', joinRequestId: 'r1' }, { action: 'join_request', joinAction: 'approve', memberOpenid: 'u1', joinRequestId: 'r1' });
  assert.match(jApp.note, /已通过/);
  const jDec = await compareWrite('qq_join_request', 'join_request', owner, { action: 'decline', memberOpenid: 'u1', joinRequestId: 'r1', reason: '广告' }, { action: 'join_request', joinAction: 'decline', memberOpenid: 'u1', joinRequestId: 'r1', reason: '广告' });
  assert.match(jDec.note, /已拒绝/);

  // 非 owner 写动作：OWNER_ONLY 且 mock 0 调用
  const writeCases = [
    ['qq_mute', { action: 'mute', memberOpenids: 'u1', seconds: 60 }],
    ['qq_retract_other', { action: 'retract_other', index: 1 }],
    ['qq_ban_all', { action: 'ban_all', mode: 'always', confirm: true }],
    ['qq_join_request', { action: 'join_request', joinAction: 'approve', memberOpenid: 'u1', joinRequestId: 'r1' }],
    ['qq_join_request', { action: 'join_request', joinAction: 'decline', memberOpenid: 'u1', joinRequestId: 'r1' }],
  ];
  for (const [legacyName, aggArgs] of writeCases) {
    const ctx = ctxOf({ admin: makeAdmin().admin, caller: member, ledger: makeLedger([{ seq: 1, time: '10:01', who: 'x', text: 'y', self: false, msgId: 'M1' }]) });
    const r = await aggTool(ctx, 'qq_group_admin').execute(aggArgs);
    assert.equal(r.ok, false, `${aggArgs.action}/${aggArgs.joinAction || ''} 非主人必须拒`);
    assert.match(r.message, /只有主人/);
    assert.equal(ctx.admin.calls.length, 0, '拒绝必须发生在调后端之前');
    // 与旧工具同口径
    const lctx = ctxOf({ admin: makeAdmin().admin, caller: member, ledger: makeLedger([]) });
    const lr = await legacyTool(lctx, legacyName).execute(aggArgs.action === 'join_request' ? { action: aggArgs.joinAction } : {});
    assert.equal(lr.ok, false);
    assert.match(lr.message, /只有主人/);
  }

  // join_request list 非 owner 可用（保持现状）
  const ctxList = ctxOf({ admin: makeAdmin().admin, caller: member });
  const rList = await aggTool(ctxList, 'qq_group_admin').execute({ action: 'join_request' });
  assert.equal(rList.ok, true);
  assert.equal(rList.count, 1);
  assert.equal(ctxList.admin.calls.length, 1);
  assert.equal(ctxList.admin.calls[0][1].action, 'list');
  const lctxList = ctxOf({ admin: makeAdmin().admin, caller: member });
  const lrList = await legacyTool(lctxList, 'qq_join_request').execute({ action: 'list' });
  assert.deepEqual(rList, lrList);
});

/* ============================ T5 ============================ */

test('T5 缺/未知 action、缺参、多余参数一律后端 0 调用；返回无 undefined 值属性（lossless）', async () => {
  const ctx = ctxOf({ admin: makeAdmin().admin, caller: owner, ledger: makeLedger([]) });
  const g = aggTool(ctx, 'qq_group');
  const a = aggTool(ctx, 'qq_group_admin');
  const cases = [
    [g, {}, /缺少 action/],
    [g, { action: 'mute' }, /未知 action/],
    [g, { action: 'info', limit: 5 }, /不需要参数：limit/],
    [g, { action: 'info', who: 'x' }, /不认识参数：who/],
    [g, { action: 'members', limit: 0 }, /limit/],
    [g, { action: 'members', limit: 51 }, /limit/],
    [g, { action: 'members', limit: 1.5 }, /limit/],
    [g, { action: 'members', limit: 'abc' }, /limit/],
    [g, { action: 'brief', limit: 99 }, /limit/],
    [a, {}, /缺少 action/],
    [a, { action: 'info' }, /未知 action/],
    [a, { action: 'mute', memberOpenids: 'u1' }, /缺少 seconds/],
    [a, { action: 'mute', memberOpenids: 'u1', seconds: 'abc' }, /seconds/],
    [a, { action: 'mute', memberOpenids: 'u1', seconds: 60, mode: 'always' }, /不需要参数：mode/],
    [a, { action: 'retract_other', seconds: 60 }, /不需要参数：seconds/],
    [a, { action: 'retract_other', index: 'x' }, /index/],
    [a, { action: 'ban_all' }, /缺少 mode/],
    [a, { action: 'ban_all', mode: 'sometimes' }, /只能是 always 或 none/],
    [a, { action: 'ban_all', mode: 'always', confirm: 'yes' }, /confirm/],
    [a, { action: 'ban_all', mode: 'always', seconds: 1 }, /不需要参数：seconds/],
    [a, { action: 'join_request', joinAction: 'nope' }, /joinAction/],
    [a, { action: 'join_request', joinAction: 'list', memberOpenid: 'u1' }, /不需要参数：memberOpenid/],
    [a, { action: 'join_request', joinAction: 'approve', memberOpenid: 'u1' }, /需要 memberOpenid 和 joinRequestId/],
    [a, { action: 'join_request', joinAction: 'decline', joinRequestId: 'r1' }, /需要 memberOpenid 和 joinRequestId/],
    [a, { action: 'mute', memberOpenids: 'u1', seconds: 60, bogus: 1 }, /不认识参数：bogus/],
  ];
  for (const [tool, args, re] of cases) {
    const r = await tool.execute(args);
    assert.equal(r.ok, false, JSON.stringify(args));
    assert.match(r.message, re, JSON.stringify(args));
    assertNoUndefined(r);
    assert.deepEqual(jsonSafe(r), r, '错误返回也必须是 lossless JSON');
  }
  assert.equal(ctx.admin.calls.length, 0, '全部无效参数必须在调后端前拦下');

  // 成功路径同样无 undefined 键
  const okCtx = ctxOf({ admin: makeAdmin().admin, caller: owner, ledger: makeLedger([]) });
  const rMute = await aggTool(okCtx, 'qq_group_admin').execute({ action: 'mute', memberOpenids: 'u1', seconds: 60 });
  assertNoUndefined(rMute);
  assert.deepEqual(jsonSafe(rMute), rMute);
  assert.equal('targets' in rMute, false);
  // 后端失败但不给 reason：不能留下 reason: undefined
  const failAdmin = makeAdmin({ mute: { ok: false, message: '没成功' } });
  const fctx = ctxOf({ admin: failAdmin.admin, caller: owner });
  const rFail = await aggTool(fctx, 'qq_group_admin').execute({ action: 'mute', memberOpenids: 'u1', seconds: 60 });
  assert.equal(rFail.ok, false);
  assertNoUndefined(rFail);
  assert.equal('reason' in rFail, false);
  assert.deepEqual(jsonSafe(rFail), rFail);
});

/* ============================ T6 ============================ */

test('T6 只读档位闸：member/unknown 仅 action=info；owner 全可；brief owner+c2c；qq_group_admin 不在非 owner 默认 allow', async () => {
  for (const caller of [member, unknown, { bucket: 'admin', senderId: 'U_ADMIN', chatId: 'g1', kind: 'group' }]) {
    const ctx = ctxOf({ admin: makeAdmin().admin, caller });
    const info = await aggTool(ctx, 'qq_group').execute({ action: 'info' });
    assert.equal(info.ok, true, `${caller.bucket} 应可 info`);
    const before = ctx.admin.calls.length;
    for (const action of ['members', 'mute_status']) {
      const r = await aggTool(ctx, 'qq_group').execute({ action });
      assert.equal(r.ok, false, `${caller.bucket} 不应能 ${action}`);
      assert.match(r.message, /这个得主人问/);
    }
    const rBrief = await aggTool(ctx, 'qq_group').execute({ action: 'brief', groupId: 'G_1' });
    assert.equal(rBrief.ok, false);
    assert.match(rBrief.message, /只能主人在私聊里查/);
    assert.equal(ctx.admin.calls.length, before, '档位闸拒绝不调后端');
  }

  // owner：4 个读动作都可（brief 仍需 c2c）
  const ownerCtx = ctxOf({
    admin: makeAdmin().admin, caller: owner,
    ledger: makeLedger([{ time: '10:01', who: '唐三', text: 'hi', self: false }]),
  });
  for (const action of ['info', 'members', 'mute_status']) {
    const r = await aggTool(ownerCtx, 'qq_group').execute({ action });
    assert.equal(r.ok, true, `owner 应可 ${action}`);
  }
  const ownerGroupBrief = await aggTool(ownerCtx, 'qq_group').execute({ action: 'brief', groupId: 'G_1' });
  assert.equal(ownerGroupBrief.ok, false);
  assert.match(ownerGroupBrief.message, /只能主人在私聊里查/);
  const ownerDmCtx = ctxOf({
    admin: makeAdmin().admin, caller: ownerPrivate,
    ledger: makeLedger([{ time: '10:01', who: '唐三', text: 'hi', self: false }]),
  });
  const ownerDmBrief = await aggTool(ownerDmCtx, 'qq_group').execute({ action: 'brief', groupId: 'G_1' });
  assert.equal(ownerDmBrief.ok, true);

  // 默认档位：聚合 store 的 member/admin/unknown 只放 qq_group，不放 qq_group_admin
  const aggStore = defaultStore({ aggregate: true });
  for (const b of ['admin', 'member', 'unknown']) {
    assert.ok(aggStore.defaults[b].allow.includes('qq_group'), `${b} 默认 allow 应含 qq_group`);
    assert.ok(!aggStore.defaults[b].allow.includes('qq_group_admin'), `${b} 默认 allow 不应含 qq_group_admin`);
    assert.ok(!aggStore.defaults[b].allow.includes('qq_group_info'));
  }
  assert.deepEqual(aggStore.defaults.owner.allow, ['*']);
  assert.ok(aggStore.danger.includes('qq_group_admin'));
  for (const old of ['qq_mute', 'qq_join_request', 'qq_retract_other', 'qq_ban_all']) {
    assert.ok(!aggStore.danger.includes(old), `danger 不应再含旧写名 ${old}`);
  }
  assert.ok(!aggStore.danger.includes('qq_group'), '只读聚合工具不进 danger');
  assert.equal(dangerOf('qq_group_admin', aggStore), 'qq_group_admin');
  assert.equal(dangerOf('qq_mute', aggStore), '');
  assert.equal(dangerOf('qq_group', aggStore), '');

  const pool = ['qq_send', 'qq_group', 'qq_group_admin'];
  const memberPlan = resolvePolicy({ pool, bucket: 'member', store: aggStore });
  assert.ok(memberPlan.allow.includes('qq_group'));
  assert.ok(memberPlan.deny.includes('qq_group_admin'));
  const adminPlan = resolvePolicy({ pool, bucket: 'admin', store: aggStore });
  assert.ok(adminPlan.allow.includes('qq_group'));
  assert.ok(adminPlan.deny.includes('qq_group_admin'));
  const unknownPlan = resolvePolicy({ pool, bucket: 'unknown', store: aggStore });
  assert.ok(unknownPlan.allow.includes('qq_group'));
  assert.ok(unknownPlan.deny.includes('qq_group_admin'));
  const ownerPlan = resolvePolicy({ pool, bucket: 'owner', store: aggStore });
  assert.ok(ownerPlan.allow.includes('qq_group'));
  assert.ok(ownerPlan.allow.includes('qq_group_admin'));
});

/* ============================ T7 ============================ */

test('T7 能力页默认映射 / 危险名单 / 旧配置迁移（aggregate 才迁；legacy 不动配置）', () => {
  // legacy 默认值原样
  const legStore = defaultStore();
  for (const b of ['admin', 'member', 'unknown']) {
    assert.ok(legStore.defaults[b].allow.includes('qq_group_info'));
    assert.ok(!legStore.defaults[b].allow.includes('qq_group'));
  }
  assert.ok(legStore.danger.includes('qq_mute'));
  assert.ok(!legStore.danger.includes('qq_group_admin'));

  // migrateToolNames：legacy 原样（同引用），aggregate 映射并去重保序
  const arr = ['qq_group_info', 'qq_mute', 'qq_group_members', 'qq_ban_all', 'qq_send'];
  assert.equal(migrateToolNames(arr, { aggregate: false }), arr);
  assert.equal(migrateToolNames(arr), arr);
  assert.equal(migrateToolNames('qq_mute', { aggregate: false }), 'qq_mute');
  assert.deepEqual(migrateToolNames(arr, { aggregate: true }), ['qq_group', 'qq_group_admin', 'qq_send']);
  assert.equal(migrateToolNames('qq_group_brief', { aggregate: true }), 'qq_group');
  assert.equal(migrateToolNames('qq_join_request', { aggregate: true }), 'qq_group_admin');
  assert.equal(migrateToolNames('other', { aggregate: true }), 'other');

  const raw = {
    defaults: {
      owner: { allow: ['*'] },
      admin: { allow: ['qq_group_info', 'qq_mute', 'memory_search'] },
      member: { allow: ['qq_group_info', 'qq_group_members', 'qq_send'], deny: ['qq_ban_all', 'qq_retract_other'] },
    },
    chats: {
      G1: { label: '测试群', allowAdd: ['qq_group_brief', 'qq_retract_other'], deny: ['qq_join_request'] },
      G2: { chatOnly: true },
    },
    groups: { custom: { match: ['qq_group*'], label: '群管' } },
    forceDeny: ['qq_mute', 'qq_group_info', 'other_tool'],
    danger: ['qq_mute', 'qq_retract_other', 'edit'],
    seen: { tools: { qq_group_info: 11, qq_mute: 22, other_tool: 33 }, skills: {}, lastScan: 5 },
  };
  // legacy：不改名
  const leg = normalizeStore(raw);
  assert.ok(leg.defaults.member.allow.includes('qq_group_info'));
  assert.ok(leg.defaults.member.allow.includes('qq_group_members'));
  assert.ok(leg.defaults.member.deny.includes('qq_ban_all'));
  assert.ok(leg.chats.G1.allowAdd.includes('qq_group_brief'));
  assert.deepEqual(leg.forceDeny, ['qq_mute', 'qq_group_info', 'other_tool']);
  assert.ok(leg.danger.includes('qq_mute'));
  assert.ok(Object.hasOwn(leg.seen.tools, 'qq_group_info'));

  // aggregate：旧 8 名迁移
  const agg = normalizeStore(raw, { aggregate: true });
  assert.deepEqual(agg.defaults.admin.allow, ['qq_group', 'qq_group_admin', 'memory_search']);
  assert.deepEqual(agg.defaults.member.allow, ['qq_group', 'qq_send']);
  assert.deepEqual(agg.defaults.member.deny, ['qq_group_admin']);
  assert.deepEqual(agg.chats.G1.allowAdd, ['qq_group', 'qq_group_admin']);
  assert.deepEqual(agg.chats.G1.deny, ['qq_group_admin']);
  assert.equal(agg.chats.G1.label, '测试群');
  assert.deepEqual(agg.chats.G2, { chatOnly: true });
  assert.deepEqual(agg.groups.custom, { match: ['qq_group*'], label: '群管' }, 'groups.match 通配保持不变');
  assert.deepEqual(agg.forceDeny, ['qq_group_admin', 'qq_group', 'other_tool']);
  assert.deepEqual(agg.danger, ['qq_group_admin', 'edit']);
  assert.deepEqual(Object.keys(agg.seen.tools), ['qq_group', 'qq_group_admin', 'other_tool']);
  assert.equal(agg.seen.tools.qq_group, 11);
  assert.equal(agg.seen.tools.qq_group_admin, 22);
  // 默认值缺失时用聚合默认
  const aggDefaults = normalizeStore({}, { aggregate: true });
  assert.ok(aggDefaults.defaults.member.allow.includes('qq_group'));
  assert.ok(!aggDefaults.defaults.member.allow.includes('qq_group_info'));
  assert.ok(aggDefaults.danger.includes('qq_group_admin'));

  // 通配 qq_group* 在聚合池继续命中
  const wild = resolvePolicy({
    pool: ['qq_send', 'qq_group', 'qq_group_admin'],
    bucket: 'member',
    store: { defaults: { owner: { allow: ['*'] }, member: { allow: ['group:custom'] } }, groups: { custom: { match: ['qq_group*'] } } },
  });
  assert.ok(wild.allow.includes('qq_group'));
  assert.ok(wild.allow.includes('qq_group_admin'));

  // capability-store：legacy 不改写文件；aggregate 读取时迁移，写盘落新名
  const dir = mkdtempSync(join(tmpdir(), 'roost-u64-cap-'));
  try {
    const file = join(dir, 'capabilities.json');
    const original = JSON.stringify(raw, null, 2) + '\n';
    writeFileSync(file, original, 'utf8');
    const legStoreIo = createCapabilityStore({ dir, aggregate: false });
    const legGet = legStoreIo.get();
    assert.ok(legGet.defaults.member.allow.includes('qq_group_info'));
    assert.equal(readFileSync(file, 'utf8'), original, 'legacy 读取不得改写文件');
    legStoreIo.snapshot();
    assert.equal(readFileSync(file, 'utf8'), original, 'legacy snapshot 不得改写文件');

    const aggStoreIo = createCapabilityStore({ dir, aggregate: () => true });
    const aggGet = aggStoreIo.get();
    assert.ok(aggGet.defaults.member.allow.includes('qq_group'));
    assert.ok(!aggGet.defaults.member.allow.includes('qq_group_info'));
    assert.ok(aggGet.danger.includes('qq_group_admin'));
    assert.equal(readFileSync(file, 'utf8'), original, '读取迁移只在内存，不主动重写用户文件');
    aggStoreIo.patch({ forceDeny: aggGet.forceDeny });
    const onDisk = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(onDisk.defaults.member.allow.includes('qq_group'));
    assert.ok(!onDisk.defaults.member.allow.includes('qq_group_info'));
    assert.deepEqual(onDisk.forceDeny, ['qq_group_admin', 'qq_group', 'other_tool']);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/* ============================ T8 ============================ */

test('T8 折叠联动：聚合开启 + toolLoader 动态注册 2 个 / count 2 / savedTokens / dispose / 幂等 / noTools 拒载', async () => {
  const hostDefs = actualHostDefs(true);
  assert.equal(hostDefs.all.length, 42, '聚合真实构建 42 = always 8 + deferred 34');
  assert.ok(hostDefs.qq.some((d) => d.name === 'qq_group'));
  assert.ok(hostDefs.qq.some((d) => d.name === 'qq_group_admin'));
  assert.ok(!hostDefs.qq.some((d) => OLD_EIGHT.includes(d.name)));

  const manifest = TL.manifestForCfg({ chat: { groupTools: { aggregate: true } } });
  const reg = fakeRegistry();
  let now = 1_800_000_000_000;
  const loader = TL.createToolLoader({
    enabled: true, manifest, maxGroups: 3, ttlTurns: 3, ttlMinutes: 5, now: () => now,
  });
  for (const d of hostDefs.all) {
    const shaped = shapeTool(d, null);
    if (loader.isDeferred(d.name)) loader.stash(d.name, shaped, (t) => reg.ctx.register(t));
    else reg.ctx.register(shaped);
  }
  const loadDef = shapeTool(loader.buildLoadToolDef(), null);
  reg.ctx.register(loadDef);

  assert.equal(reg.ctx.schemas().length, 9, '初始可见 = 常驻 8（含 roost_task）+ load_tools');
  assert.ok(!reg.tools.has('qq_group') && !reg.tools.has('qq_group_admin'));
  assert.ok(!reg.tools.has('qq_group_info'), '聚合下旧 8 名不注册');
  assert.ok(loader.isDeferred('qq_group') && loader.isDeferred('qq_group_admin'));
  assert.equal(loader.status().resident, 8);
  assert.equal(loader.status().deferred, 34);

  loader.bumpTurn('room-1', 'owner-1');
  const r = await loadDef.execute({ groups: ['group'] }, { tools: reg.ctx });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.count, 2);
  assert.deepEqual(r.tools.sort(), ['qq_group', 'qq_group_admin']);
  assert.equal(reg.ctx.schemas().length, 11);
  assert.ok(reg.tools.has('qq_group') && reg.tools.has('qq_group_admin'));
  const st = loader.status();
  assert.deepEqual(st.loadedGroups, ['group']);
  assert.equal(st.savedTokens, TL.estimateSavedTokens(['group'], { manifest }), 'status.savedTokens 按聚合 2 名估算');
  assert.equal(st.savedTokens, TL.estimateSavedTokens([], { manifest }) - 657);

  // 幂等：重复加载同组 count 0
  const again = await loadDef.execute({ groups: ['group'] }, { tools: reg.ctx });
  assert.equal(again.ok, true);
  assert.equal(again.count, 0);

  // 聚合工具可调用（owner）
  const info = await reg.tools.get('qq_group').execute({ action: 'info' });
  assert.equal(info.ok, false, 'groupOf=null 时如实说没连上，不抛错');
  assert.match(info.message, /还没连上/);

  // noTools 轮拒载
  const noTools = await loader.loadGroups({ groups: ['group'], ctx: reg.ctx, policy: { bucket: 'owner', noTools: true }, user: 'u-nt' });
  assert.equal(noTools.ok, false);
  assert.match(noTools.message, /权限/);

  loader.dispose();
  assert.equal(reg.ctx.schemas().length, 9);
  assert.deepEqual(reg.disposed.sort(), ['qq_group', 'qq_group_admin']);

  // 成员档默认策略只允许 qq_group（qq_group_admin 被 deny）：加载 group 只注册 1 个
  const reg2 = fakeRegistry();
  const loader2 = TL.createToolLoader({ enabled: true, manifest, now: () => now });
  for (const d of hostDefs.all) {
    const shaped = shapeTool(d, null);
    if (loader2.isDeferred(d.name)) loader2.stash(d.name, shaped, (t) => reg2.ctx.register(t));
  }
  loader2.bumpTurn('room-m', 'u1');
  const rm = await loader2.loadGroups({
    groups: ['group'], ctx: reg2.ctx,
    policy: { bucket: 'member', mode: 'all', store: defaultStore({ aggregate: true }) },
  });
  assert.equal(rm.ok, true, rm.message);
  assert.deepEqual(rm.tools, ['qq_group']);
  loader2.dispose();
});

/* ============================ T9 ============================ */

test('T9 强制委派 / deny / 预知名：聚合名不被固定 deny、显式 deny 生效、qq_* 通配命中、roost_task 仍 always', () => {
  const manifest = TL.buildToolLoaderManifest({ groupTools: 'aggregate' });
  const pool = ['qq_send', 'qq_close', 'qq_group', 'qq_group_admin', 'roost_task', 'read', 'mcp__x__y', 'autotelic_run_python'];
  const forced = planForcedMainDeny(pool);
  assert.ok(!forced.includes('qq_group'), 'qq_group 属 QQ 工具，不在 159 固定 deny');
  assert.ok(!forced.includes('qq_group_admin'), 'qq_group_admin 属 QQ 工具，不在 159 固定 deny');
  assert.ok(!forced.includes('qq_send'));
  assert.ok(!forced.includes('roost_task'));
  assert.ok(forced.includes('read'));
  assert.ok(forced.includes('mcp__x__y'));
  assert.ok(forced.includes('autotelic_run_python'));

  // loaderPreknown（extraNames）含聚合名，planDenyTools 才能显式 deny
  const fakeTools = { schemas: () => [{ name: 'qq_send' }, { name: 'qq_close' }, { name: 'roost_task' }] };
  assert.equal(planDenyTools(fakeTools, ['qq_group_admin']).ok, false, '未传预知名时未知');
  const withPre = planDenyTools(fakeTools, ['qq_group_admin'], manifest.deferred);
  assert.equal(withPre.ok, true);
  assert.deepEqual(withPre.deny, ['qq_group_admin']);
  const denyExtraBoth = planDenyTools(fakeTools, ['qq_group', 'qq_group_admin'], manifest.deferred);
  assert.deepEqual(denyExtraBoth.deny.sort(), ['qq_group', 'qq_group_admin']);

  // forceDeny qq_* 通配命中聚合名；显式 denyExtra 只收走指定名
  const store = defaultStore({ aggregate: true });
  const wild = resolvePolicy({ pool, bucket: 'owner', store, forceDeny: ['qq_*'] });
  assert.ok(wild.deny.includes('qq_group'));
  assert.ok(wild.deny.includes('qq_group_admin'));
  const explicit = resolvePolicy({ pool, bucket: 'owner', store, forceDeny: ['qq_group_admin'] });
  assert.ok(explicit.deny.includes('qq_group_admin'));
  assert.ok(explicit.allow.includes('qq_group'), '显式 denyExtra 只收 qq_group_admin');
  const noForced = resolvePolicy({ pool, bucket: 'owner', store });
  assert.ok(noForced.allow.includes('qq_group') && noForced.allow.includes('qq_group_admin'), 'forceMain 下能力策略仍保留聚合群管工具');
  assert.ok(noForced.allow.includes('roost_task'));

  // 预知池并入聚合名
  const merged = withExtraPool(['qq_send'], manifest.deferred);
  assert.ok(merged.includes('qq_group') && merged.includes('qq_group_admin'));
  assert.ok(!merged.includes('qq_group_info'));

  assert.equal(TL.isAlwaysTool('roost_task'), true);
  assert.equal(TL.isAlwaysTool('qq_group'), false);
  assert.equal(TL.isAlwaysTool('qq_group_admin'), false);

  // host 接线源码断言
  const host = readTs('host.ts');
  assert.match(host, /manifest:\s*manifestForCfg\(cfg\)/, 'createToolLoader 必须传实例 manifest');
  assert.match(host, /aggregate:\s*\(\)\s*=>\s*cfg\.chat\?\.groupTools\?\.aggregate === true/, 'capStore 聚合开关热读');
  assert.match(host, /capStore\.observe\(extraNames\.length/);
});

/* ============================ T10 ============================ */

test('T10 提示词/面板/文档一致性：907 与 host 不写死旧群管名、聚合描述无旧名、开关只写 chat.groupTools', () => {
  const oldRe = /qq_(?:mute|group_info|group_members|mute_status|retract_other|ban_all|join_request|group_brief)\b/;
  const promptSrc = stripComments(readTs('qq-tool-state.ts'));
  assert.ok(!oldRe.test(promptSrc), '907 发言方式提示词不应写死旧群管工具名');
  const hostSrc = stripComments(readTs('host.ts'));
  assert.ok(!oldRe.test(hostSrc), 'host.ts 代码/提示词不应写死旧群管工具名（仅注释可提）');

  // 聚合工具描述不教旧名（指向 qq_group 的 members）
  const agg = aggDefs(ctxOf({ admin: null }));
  for (const d of agg) {
    assert.ok(!oldRe.test(d.description), `${d.name} 描述不应写死旧群管工具名`);
  }
  assert.match(agg.find((d) => d.name === 'qq_group_admin').description, /qq_group/);

  // 面板开关：saveGt 只写 chat.groupTools（深合并），不写 legacyAlias
  const client = readClientSource('client-src/client.ts');
  const i = client.indexOf('const saveGt = async');
  assert.ok(i > 0, 'client 缺少 saveGt');
  const seg = client.slice(i, i + 600);
  assert.match(seg, /saveCfg\(\{\s*chat:\s*\{\s*groupTools:\s*\{\s*aggregate:/, '只写 chat.groupTools.aggregate');
  assert.ok(!/legacyAlias/.test(seg), 'saveGt 不写 legacyAlias（高级项不暴露）');
  assert.ok(client.includes('群管工具聚合'), '面板需有「群管工具聚合」开关卡片');
  assert.ok(!/chat:\s*\{\s*\.\.\.\(config\?\.chat/.test(seg), '不能整份 chat 展开覆盖');

  // 文档
  const manual = readRoot('docs/USER-MANUAL.md');
  for (const needle of ['chat.groupTools', 'aggregate:false', 'qq_group_admin', 'legacyAlias', '这个得主人问', '回滚']) {
    assert.ok(manual.includes(needle), `USER-MANUAL 缺 ${needle}`);
  }
  assert.match(manual, /群管工具聚合/);
  const readme = readRoot('README.md');
  assert.ok(readme.includes('chat.groupTools.aggregate'));
  assert.ok(readme.includes('qq_group_admin'));
});

/* ============================ T11 ============================ */

test('T11 切换与回滚：legacy→aggregate→legacy 无 duplicate / 旧 8 名回位 / legacyAlias 两套共存去重 / 配置只写布尔键', async () => {
  const state = { chat: { tools: true, groupTools: { aggregate: false, legacyAlias: false } } };
  const cfgOf = () => state;
  const caller = () => ({ bucket: 'owner', chatId: 'c1', kind: 'group', said: '', hasPayload: true, senderId: 'u1' });
  const noop = () => ({ ok: true });
  const build = () => buildQqToolDefs({
    callerOf: caller, sendOf: noop, closeOf: noop, fileOf: noop, cfgOf,
    stateOf: () => ({ parts: 0 }), groupOf: () => null,
  });
  const groupNamesOf = (defs) => defs.map((d) => d.name).filter((n) => OLD_EIGHT.includes(n) || n === 'qq_group' || n === 'qq_group_admin').sort();

  const legacy1 = build();
  assert.deepEqual(groupNamesOf(legacy1), OLD_EIGHT.slice().sort());
  state.chat.groupTools.aggregate = true;
  const agg1 = build();
  assert.deepEqual(groupNamesOf(agg1), ['qq_group', 'qq_group_admin']);
  state.chat.groupTools.aggregate = false;
  const legacy2 = build();
  assert.deepEqual(groupNamesOf(legacy2), OLD_EIGHT.slice().sort(), '切回后旧 8 名回位、聚合名消失');
  assert.ok(!legacy2.some((d) => d.name === 'qq_group' || d.name === 'qq_group_admin'));

  // 真实注册路径（registerQqTools）：无 duplicate tool name
  async function registerWith(gt) {
    state.chat.groupTools = { ...gt };
    const reg = fakeRegistry();
    const r = await registerQqTools({
      agent: { ctx: { tools: reg.ctx } },
      callerOf: caller, sendOf: noop, closeOf: noop, fileOf: noop, cfgOf,
      stateOf: () => ({ parts: 0 }), groupOf: () => null,
    });
    assert.equal(r.ok, true, r.reason);
    const names = r.names;
    assert.equal(new Set(names).size, names.length, '注册名单不得有重复');
    return { reg, names, off: r.off };
  }
  const regLegacy = await registerWith({ aggregate: false, legacyAlias: false });
  assert.deepEqual(regLegacy.names.filter((n) => OLD_EIGHT.includes(n)).sort(), OLD_EIGHT.slice().sort());
  regLegacy.off();
  const regAgg = await registerWith({ aggregate: true, legacyAlias: false });
  assert.deepEqual(regAgg.names.filter((n) => OLD_EIGHT.includes(n) || n === 'qq_group' || n === 'qq_group_admin').sort(), ['qq_group', 'qq_group_admin']);
  regAgg.off();
  const regBack = await registerWith({ aggregate: false, legacyAlias: false });
  assert.deepEqual(regBack.names.filter((n) => OLD_EIGHT.includes(n)).sort(), OLD_EIGHT.slice().sort());
  regBack.off();
  const regAlias = await registerWith({ aggregate: true, legacyAlias: true });
  const aliasGroup = regAlias.names.filter((n) => OLD_EIGHT.includes(n) || n === 'qq_group' || n === 'qq_group_admin');
  assert.equal(aliasGroup.length, 10, '聚合 2 名 + 旧 8 名薄壳共存');
  assert.equal(new Set(aliasGroup).size, 10, '共存去重，无 duplicate');
  assert.ok(aliasGroup.includes('qq_group') && aliasGroup.includes('qq_group_admin'));
  for (const n of OLD_EIGHT) assert.ok(aliasGroup.includes(n));
  // 薄壳保留旧语义：同样非主人 + 有后端时，qq_group_members 仍可读（聚合 qq_group 则被档位闸拒）
  state.chat.groupTools = { aggregate: true, legacyAlias: true };
  const shellAdmin = makeAdmin().admin;
  const shellDefs = buildQqToolDefs({
    callerOf: () => member, sendOf: noop, closeOf: noop, fileOf: noop, cfgOf,
    stateOf: () => ({ parts: 0 }), groupOf: () => shellAdmin,
  });
  const shell = shellDefs.find((d) => d.name === 'qq_group_members');
  const shellRes = await shell.execute({});
  assert.equal(shellRes.ok, true, 'legacyAlias 薄壳保持旧工具行为（非主人可读成员名单）');
  const gateRes = await shellDefs.find((d) => d.name === 'qq_group').execute({ action: 'members' });
  assert.equal(gateRes.ok, false);
  assert.match(gateRes.message, /这个得主人问/);
  regAlias.off();
  state.chat.groupTools = { aggregate: false, legacyAlias: false };

  // 配置持久化：只写布尔键、深合并保留其它 chat 键
  const dir = mkdtempSync(join(tmpdir(), 'roost-u64-cfg-'));
  const prev = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  try {
    const saved = saveConfig({ chat: { groupTools: { aggregate: 'true', legacyAlias: 'false' }, toolLoader: { enabled: true } } });
    assert.deepEqual(saved.chat.groupTools, { aggregate: true, legacyAlias: false });
    assert.equal(saved.chat.toolLoader.enabled, true);
    const disk1 = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    assert.deepEqual(disk1.chat.groupTools, { aggregate: true, legacyAlias: false });
    const patched = patchConfig({ chat: { groupTools: { aggregate: false } } });
    assert.deepEqual(patched.chat.groupTools, { aggregate: false, legacyAlias: false }, '深合并保留 legacyAlias 键且归一为布尔');
    assert.equal(patched.chat.toolLoader.enabled, true, 'patch 只改 groupTools，不丢其它 chat 键');
    const disk2 = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    assert.deepEqual(disk2.chat.groupTools, { aggregate: false, legacyAlias: false });
    const bad = saveConfig({ chat: { groupTools: { aggregate: 'yes', legacyAlias: 1 } } });
    assert.deepEqual(bad.chat.groupTools, { aggregate: false, legacyAlias: false }, '非法值 fail-closed 不落盘');
    const loaded = loadConfig();
    assert.deepEqual(loaded.chat.groupTools, { aggregate: false, legacyAlias: false });
    const pub = publicConfig({ ...loaded, chat: { ...loaded.chat, groupTools: { aggregate: 'yes', legacyAlias: 'true' } } });
    assert.deepEqual(pub.chat.groupTools, { aggregate: false, legacyAlias: true }, 'publicConfig 也归一');
    assert.equal(existsSync(join(dir, 'config.json')), true);
  } finally {
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
