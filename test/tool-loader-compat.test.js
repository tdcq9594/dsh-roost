// 171 · 工具定义折叠 B2（分组策略 / 全量兼容 / 开启端到端）
// 覆盖：manifest 与真实注册工具一致（48 = always 8 + 8 组 40，含 memory_review / roost_task）、
//       目录摘要、默认关不变、ext-tooldebug 兼容、提示词段兼容、能力页 preview 兼容、
//       开启端到端：可见数 48→9、memory_review 延迟加载、roost_task 常驻、加载/调用/权限复核/3 轮·5 分钟·3 组/dispose。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { actualHostDefs } from './d2-host-definitions.js';

import * as TL from '../src/tool-loader.js';
import { DEFAULTS } from '../src/config.js';
import { createToolDebug, READONLY_RUN_WHITELIST } from '../src/ext-tooldebug.js';
import { shapeTool, setToolRecorder } from '../src/tools.js';
import { buildOutputPrompt } from '../src/qq-tool-state.js';
import { withExtraPool } from '../src/capabilities.js';

const TS_DIR = new URL('../ts-src/', import.meta.url);
const readTs = (name) => readFileSync(new URL(name, TS_DIR), 'utf8');

function fakeRegistry(initial = []) {
  const tools = new Map(initial.map((t) => [t.name, t]));
  const disposed = [];
  return {
    tools,
    disposed,
    ctx: {
      register(tool) {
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

/** 模拟 host 开启路径：deferred 暂存，其余（always / 预设 / load_tools）直接注册 */
function mountEnabled(defs, loaderOpts = {}) {
  const { all, byName } = defs;
  const reg = fakeRegistry();
  const NOW0 = 1_800_000_000_000;
  let now = NOW0;
  const loader = TL.createToolLoader({
    enabled: true, maxGroups: 3, ttlTurns: 3, ttlMinutes: 5,
    now: () => now,
    ...loaderOpts,
  });
  for (const d of all) {
    const shaped = shapeTool(d, null);
    if (loader.isDeferred(d.name)) loader.stash(d.name, shaped, (t) => reg.ctx.register(t));
    else reg.ctx.register(shaped);
  }
  const loadDef = shapeTool(loader.buildLoadToolDef(), null);
  reg.ctx.register(loadDef);
  return {
    loader, reg, loadDef, byName,
    advance: (ms) => { now += ms; },
    now: () => now,
  };
}

test('C1 manifest 与真实注册的 48 个宿主工具一一对应（always 8 + 8 组 40）', () => {
  const { all } = actualHostDefs();
  const actual = all.map((d) => d.name).sort();
  assert.equal(actual.length, 48);
  assert.equal(new Set(actual).size, 48);
  assert.equal(TL.TOOL_LOADER_ALWAYS.length, 8);
  assert.equal(TL.TOOL_LOADER_GROUPS.length, 8);
  assert.deepEqual(TL.TOOL_LOADER_GROUPS.map((g) => g.id), [
    'group', 'sticker-gallery', 'autotelic', 'subscribe', 'qq-extra', 'memory-extra',
    'background', 'self-expression',
  ]);
  const manifestAll = [...TL.TOOL_LOADER_ALWAYS, ...TL.TOOL_LOADER_MANIFEST.deferred].sort();
  assert.deepEqual(manifestAll, actual, 'manifest 必须覆盖实际注册的全部宿主工具，不能漏 bg_/qq_menu/memory_review/roost_task 等');
  assert.equal(TL.TOOL_LOADER_MANIFEST.deferred.length, 40);
  assert.equal(new Set(manifestAll).size, 48);
  const sizes = Object.fromEntries(TL.TOOL_LOADER_GROUPS.map((g) => [g.id, g.tools.length]));
  assert.deepEqual(sizes, {
    group: 8, 'sticker-gallery': 6, autotelic: 6, subscribe: 3,
    'qq-extra': 5, 'memory-extra': 6, background: 2, 'self-expression': 4,
  });
  assert.ok(actual.includes('memory_review') && actual.includes('roost_task'), '真实注册集合必须含两个新工具');
  assert.ok(TL.TOOL_LOADER_ALWAYS.includes('roost_task'));
  assert.ok(TL.TOOL_LOADER_MANIFEST.deferred.includes('memory_review'));
  for (const n of ['read', 'read_image', 'write', 'edit', 'apply_patch', 'pwsh']) {
    assert.ok(!manifestAll.includes(n), `${n} 属 DSH 预设，不折叠`);
  }
  for (const n of ['roost_tools', 'roost_tool', 'roost_status', 'roost_delivery', 'mcp__x__y']) {
    assert.ok(!manifestAll.includes(n), `${n} 不折叠`);
  }
  assert.ok(TL.TOOL_LOADER_GROUPS.find((g) => g.id === 'background').tools.includes('bg_list'));
  assert.ok(TL.TOOL_LOADER_GROUPS.find((g) => g.id === 'self-expression').tools.includes('qq_menu'));
});

test('C2 roost_task 自 174 起显式常驻：isAlwaysTool 识别，进 always 不进 deferred；旧预留表不再判断', () => {
  assert.equal(typeof TL.isAlwaysTool, 'function');
  assert.equal(TL.isAlwaysTool('roost_task'), true);
  assert.equal(TL.isAlwaysTool('qq_send'), true);
  assert.equal(TL.isAlwaysTool('memory_review'), false);
  assert.equal(TL.isAlwaysTool('qq_group_info'), false);
  assert.ok(!TL.TOOL_LOADER_MANIFEST.deferred.includes('roost_task'));
  assert.ok(TL.TOOL_LOADER_MANIFEST.always.includes('roost_task'));
  assert.deepEqual([...TL.TOOL_LOADER_RESERVED_ALWAYS], [], '旧预留表已并入 ALWAYS，不再承载判断');
});

test('C3 目录摘要含 8 组短名与摘要、<1500 字、不含完整 schema/定义', () => {
  const text = TL.buildCatalogText();
  for (const g of TL.TOOL_LOADER_GROUPS) {
    assert.ok(text.includes(g.id), `缺组名 ${g.id}`);
    assert.ok(text.includes(g.summary), `缺摘要 ${g.id}`);
  }
  assert.ok(text.length < 1500, `目录 ${text.length} 字，应 <1500`);
  assert.ok(!text.includes('"parameters"') && !text.includes('inputSchema'));
  assert.ok(!/type:\s*['"]object['"]/.test(text));
  assert.ok(!text.includes('改你自己在私聊里那排入口'), '不能把完整 description 塞进目录');
});

test('C4 默认关不变：配置默认 false、host 仅 enabled===true 建 loader、menu/profile 也走 regAgent', () => {
  assert.equal(DEFAULTS.chat.toolLoader.enabled, false);
  assert.deepEqual(DEFAULTS.chat.toolLoader, { enabled: false, maxGroups: 3, ttlTurns: 3, ttlMinutes: 5 });
  const host = readTs('host.ts');
  assert.match(host, /const toolLoaderOn = cfg\.chat\?\.toolLoader\?\.enabled === true;/);
  assert.match(host, /const regAgent = toolLoader \? deferringAgent\(agent, toolLoader\) : agent;/);
  for (const fn of ['registerMemoryTools', 'registerQqTools', 'registerStickerTools', 'registerGalleryTools', 'registerSubscriptionTools', 'registerMenuTool', 'registerProfileTools']) {
    const i = host.indexOf(fn + '({');
    assert.ok(i > 0, `找不到 ${fn}(`);
    const seg = host.slice(i, i + 260);
    assert.match(seg, /agent:\s*regAgent/, `${fn} 必须传 regAgent（默认关即原 agent）`);
  }
  assert.ok(!/route\(\s*['"]\/tool-loader/.test(host), 'B2 不新增 HTTP 路由');
});

test('C5 真实定义构建器默认行为不变：48 个工具仍全部构建（含 bg/菜单/资料/memory_review/roost_task）', () => {
  const { all, byName } = actualHostDefs();
  assert.equal(all.length, 48);
  for (const n of ['bg_list', 'bg_cancel', 'qq_menu', 'qq_sign', 'qq_name', 'qq_avatar', 'qq_send', 'memory_search', 'memory_review', 'roost_task']) {
    assert.ok(byName[n], `默认构建缺 ${n}`);
  }
  assert.ok(typeof byName.qq_send.execute === 'function');
  assert.ok(typeof byName.qq_group_info.execute === 'function');
});

test('C6 ext-tooldebug 兼容：只读白名单保持 roost_*、与 deferred 不相交、deferred 定义可登记入调试', async () => {
  assert.deepEqual([...READONLY_RUN_WHITELIST], ['roost_tools', 'roost_tool', 'roost_status', 'roost_delivery']);
  for (const n of TL.TOOL_LOADER_MANIFEST.deferred) {
    assert.ok(!READONLY_RUN_WHITELIST.includes(n), `deferred ${n} 不应进入只读试跑白名单`);
  }
  const db = createToolDebug({ isEnabled: () => true });
  setToolRecorder(db);
  try {
    const def = { name: 'qq_group_info', description: 'd', parameters: {}, async execute() { return { ok: true, from: 'deferred' }; } };
    const shaped = shapeTool(def, null);
    assert.ok(db.getDef('qq_group_info'), 'deferred 工具 shaped 时必须登记到 ToolDebug');
    const r = await shaped.execute({});
    assert.equal(r.ok, true);
    const rows = db.query({ name: 'qq_group_info' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ok, true);
    assert.equal(rows[0].source, 'host');
  } finally {
    setToolRecorder(null);
  }
  const src = readTs('ext-tooldebug.ts');
  assert.ok(!/qq_group_info/.test(src), 'ext-tooldebug 不应写死 deferred 名单');
});

test('C7 907 提示词兼容：开启折叠保留 deferred 工具说明并追加 load_tools 提示；默认关输出不变', () => {
  const mounted = { ok: true, names: ['qq_send', 'qq_close'] };
  const baseReg = new Set(['qq_send', 'qq_close', 'qq_send_file', 'qq_retract', 'memory_search', 'memory_note']);
  const base = buildOutputPrompt({ mounted, denied: new Set(), registeredNames: baseReg, memoryWrite: true });
  assert.ok(base.includes('qq_send'));
  assert.ok(!base.includes('qq_search'), '没有 deferredNames 时沿用旧行为：未注册的不教');
  assert.ok(!base.includes('load_tools'));
  const folded = buildOutputPrompt({
    mounted, denied: new Set(), registeredNames: baseReg, memoryWrite: true,
    deferredNames: ['qq_search', 'qq_who', 'autotelic_propose'],
  });
  assert.ok(folded.includes('qq_search'), '折叠开启时应继续教可加载的 qq_search');
  assert.ok(folded.includes('qq_who'));
  assert.ok(folded.includes('autotelic_propose'));
  assert.ok(folded.includes('load_tools'), '折叠开启时应提示先 load_tools 按组加载');
  const host = readTs('host.ts');
  assert.match(host, /deferredNames:\s*toolLoaderOf\(agent\)\?\.deferredNames\(\)/);
  assert.match(host, /promptToolNames\(agent\)/, '注册清单/标记能力要并入 deferred 名');
});

test('C8 能力页 preview 兼容：withExtraPool 只在传入时合并，host 开启时并入 deferred 并返回 additive toolLoader', () => {
  assert.equal(typeof withExtraPool, 'function');
  assert.deepEqual(withExtraPool(['a'], []), ['a']);
  assert.deepEqual(withExtraPool(['a'], ['a', 'b']), ['a', 'b']);
  assert.deepEqual(withExtraPool(['a'], ['b']), ['a', 'b']);
  const host = readTs('host.ts');
  assert.match(host, /withExtraPool\(/);
  assert.match(host, /capabilities\.preview/);
  const i = host.indexOf("case 'capabilities.preview'");
  const seg = host.slice(i, i + 3600);
  assert.match(seg, /toolLoader:\s*tlOn\s*\?/, 'preview 需要 additive toolLoader 字段');
  assert.match(seg, /residentNames|deferredNames/);
  assert.match(seg, /enabled:\s*false/);
});

test('C9 开启端到端：可见工具数 48→9（always 8 + load_tools），memory_review 延迟、roost_task 常驻，加载组后注册成功、可调用、dispose 回收', async () => {
  const defs = actualHostDefs();
  const { loader, reg, loadDef } = mountEnabled(defs);
  assert.deepEqual(reg.ctx.schemas().map((s) => s.name).sort(), [
    'chat_look', 'load_tools', 'memory_note', 'memory_search',
    'qq_close', 'qq_retract', 'qq_send', 'qq_send_file', 'roost_task',
  ]);
  assert.equal(reg.ctx.schemas().length, 9, '开启后默认可见 9 = 常驻 8 + load_tools');
  assert.ok(loader.isDeferred('memory_review'), 'memory_review 归 memory-extra，开启后延迟');
  assert.ok(!reg.tools.has('memory_review'), '未加载 memory-extra 前不注册 memory_review');
  assert.ok(!loader.isDeferred('roost_task'), 'roost_task 常驻不暂存');
  assert.ok(reg.tools.has('roost_task'), 'roost_task 始终注册');
  loader.bumpTurn('room-1', 'owner-1');
  assert.ok(!reg.tools.has('qq_group_info'));
  const r = await loadDef.execute({ groups: ['group'] }, { tools: reg.ctx });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.count, 8);
  assert.equal(reg.ctx.schemas().length, 17);
  assert.ok(reg.tools.has('qq_group_info'));
  const info = reg.tools.get('qq_group_info');
  const res = await info.execute({ chat_id: 'g1' });
  assert.ok(res && typeof res === 'object');
  assert.equal(typeof res.ok, 'boolean');
  // 另一组：memory-extra 加载后 memory_review 注册且可调用（仅主人）
  const rv = await loadDef.execute({ groups: ['memory-extra'] }, { tools: reg.ctx });
  assert.equal(rv.ok, true, rv.message);
  assert.equal(rv.count, 6);
  assert.ok(reg.tools.has('memory_review'), 'load_tools(memory-extra) 后注册 memory_review');
  const rvRes = await reg.tools.get('memory_review').execute({});
  assert.equal(typeof rvRes.ok, 'boolean');
  loader.dispose();
  assert.equal(reg.ctx.schemas().length, 9, 'dispose 后回到常驻 8 + load_tools = 9');
  assert.equal(reg.disposed.length, 14, '回收 group 8 + memory-extra 6');
});

test('C10 开启端到端权限复核：noTools / 群成员 chat / 人格子集 / owner deny / bg 组 均按策略拒绝或裁剪', async () => {
  const defs = actualHostDefs();
  const { loader, reg } = mountEnabled(defs);
  loader.bumpTurn('room-1', 'u1');
  const noTools = await loader.loadGroups({ groups: ['group'], ctx: reg.ctx, policy: { bucket: 'owner', noTools: true } });
  assert.equal(noTools.ok, false);
  assert.match(noTools.message, /权限/);
  const member = await loader.loadGroups({ groups: ['group'], ctx: reg.ctx, policy: { bucket: 'member', mode: 'chat', chatId: 'g1' } });
  assert.equal(member.ok, false);
  assert.equal(reg.ctx.schemas().length, 9, '被拒后零注册（仅常驻 8 + load_tools）');
  const part = await loader.loadGroups({ groups: ['memory-extra'], ctx: reg.ctx, policy: { bucket: 'owner', mode: 'all', personaTools: ['lookup_meme', 'ext_memory_search', 'ext_memory_note'] } });
  assert.equal(part.ok, true, part.message);
  assert.deepEqual(part.tools.sort(), ['ext_memory_note', 'ext_memory_search', 'lookup_meme']);
  const denied = await loader.loadGroups({ groups: ['memory-extra'], ctx: reg.ctx, policy: { bucket: 'owner', mode: 'all', forceDeny: ['memory_*', 'lookup_*', 'ext_memory_*', 'persona_*'] }, user: 'u-deny' });
  assert.equal(denied.ok, false);
  const bgMember = await loader.loadGroups({ groups: ['background'], ctx: reg.ctx, policy: { bucket: 'member', mode: 'all', forceDeny: ['bg_list', 'bg_cancel'] }, user: 'u-bg-member' });
  assert.equal(bgMember.ok, false);
  const bgOwner = await loader.loadGroups({ groups: ['background'], ctx: reg.ctx, policy: { bucket: 'owner', mode: 'all' } });
  assert.equal(bgOwner.ok, true, '主人且开关允许时可加载后台组');
  assert.ok(reg.tools.has('bg_list'));
  loader.dispose();
});

test('C11 开启端到端：3 轮 / 5 分钟 / 最多 3 组 / 连续轮次保留与过期 / 超限拒绝', async () => {
  const defs = actualHostDefs();
  const { loader, reg, loadDef, advance } = mountEnabled(defs);
  loader.bumpTurn('r', 'u');
  const g = await loadDef.execute({ groups: ['subscribe'] }, { tools: reg.ctx });
  assert.equal(g.ok, true);
  loader.bumpTurn('r', 'u');
  assert.equal(loader.isLoaded('r', 'u', 'subscribe'), true);
  advance(4 * 60_000);
  loader.bumpTurn('r', 'u');
  assert.equal(loader.isLoaded('r', 'u', 'subscribe'), true);
  advance(2 * 60_000);
  loader.bumpTurn('r', 'u');
  assert.equal(loader.isLoaded('r', 'u', 'subscribe'), false);
  loader.bumpTurn('r2', 'u2');
  const a = await loader.loadGroups({ groups: ['group', 'autotelic', 'subscribe'], ctx: reg.ctx });
  assert.equal(a.ok, true, a.message);
  const over = await loader.loadGroups({ groups: ['qq-extra'], ctx: reg.ctx });
  assert.equal(over.ok, false);
  assert.match(over.message, /最多.*组/);
  const dup = await loader.loadGroups({ groups: ['group'], ctx: reg.ctx });
  assert.equal(dup.ok, true);
  assert.equal(dup.count, 0, '已加载组不重复注册');
  loader.bumpTurn('r3', 'u3');
  const one = await loader.loadGroups({ groups: ['qq-extra'], ctx: reg.ctx });
  assert.equal(one.ok, true, one.message);
  loader.bumpTurn('r3', 'u3');
  assert.equal(loader.isLoaded('r3', 'u3', 'qq-extra'), true);
  loader.bumpTurn('r3', 'u3');
  assert.equal(loader.isLoaded('r3', 'u3', 'qq-extra'), true);
  loader.bumpTurn('r3', 'u3');
  assert.equal(loader.isLoaded('r3', 'u3', 'qq-extra'), true);
  loader.bumpTurn('r3', 'u3');
  assert.equal(loader.isLoaded('r3', 'u3', 'qq-extra'), false, '第 4 次新消息起失效');
  loader.dispose();
  assert.equal(reg.ctx.schemas().length, 9);
});
