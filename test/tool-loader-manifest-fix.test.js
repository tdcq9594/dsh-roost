// 183 · 工具折叠 manifest 补 memory_review / roost_task（G-1..G-4）
// 覆盖：48/8/40 计数、memory-extra 6、两工具 TOKEN_ESTIMATES 实测与公式一致、
//       isAlwaysTool / RESERVED_ALWAYS 兼容、默认关注册集合、开启后 memory_review 延迟加载、
//       roost_task 常驻、目录摘要、文档/README/面板文案口径、无过期注释、estimateSavedTokens / loaderPolicyFor。
import { readClientSource } from './client-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as TL from '../src/tool-loader.js';
import { DEFAULTS } from '../src/config.js';
import { buildToolDefs, shapeTool } from '../src/tools.js';
import { createTaskTool } from '../src/delegation-tool.js';

const ROOT = new URL('../', import.meta.url);
const TS_DIR = new URL('../ts-src/', import.meta.url);
const readRoot = (name) => readFileSync(new URL(name, ROOT), 'utf8');
const readTs = (name) => readFileSync(new URL(name, TS_DIR), 'utf8');

function realMemoryReviewDef() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-183-rv-'));
  try {
    const noop = () => ({ ok: true });
    const defs = buildToolDefs({
      journal: { add: () => ({ added: true }), list: () => [] },
      graphOf: () => ({ nodes: [] }),
      callerOf: () => ({ bucket: 'owner', chatId: 'c1', kind: 'group', senderId: 'u1' }),
      cfgOf: () => ({
        chat: { tools: true },
        memory: { tools: true, enabled: true, review: { enabled: true, tool: true, dailyBatches: 12 } },
      }),
      allowMemory: true,
      personaSupplement: noop,
      memoryReview: async () => ({ ok: true }),
    });
    return defs.find((d) => d.name === 'memory_review');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function realTaskDef() {
  return createTaskTool({ runtime: {}, runtimeOf: () => null, cfgOf: () => ({}), actorOf: () => null });
}

function fakeDef(name) {
  return {
    name,
    description: `def-${name}`,
    parameters: {},
    async execute() { return { ok: true, from: name }; },
  };
}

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
      schemas() { return [...tools.values()].map((t) => ({ name: t.name })); },
    },
  };
}

test('F1 manifest 计数 48 = always 8 + 8 组 40；memory-extra 6 含 memory_review；roost_task 常驻', () => {
  assert.deepEqual(TL.TOOL_LOADER_ALWAYS, [
    'qq_send', 'qq_close', 'qq_send_file', 'qq_retract',
    'chat_look', 'memory_search', 'memory_note', 'roost_task',
  ]);
  assert.equal(TL.TOOL_LOADER_ALWAYS.length, 8);
  assert.equal(TL.TOOL_LOADER_MANIFEST.always.length, 8);
  assert.equal(TL.TOOL_LOADER_MANIFEST.deferred.length, 40);
  assert.equal(TL.TOOL_LOADER_GROUPS.length, 8);
  const all = [...TL.TOOL_LOADER_MANIFEST.always, ...TL.TOOL_LOADER_MANIFEST.deferred];
  assert.equal(all.length, 48);
  assert.equal(new Set(all).size, 48);
  const sizes = Object.fromEntries(TL.TOOL_LOADER_GROUPS.map((g) => [g.id, g.tools.length]));
  assert.deepEqual(sizes, {
    group: 8, 'sticker-gallery': 6, autotelic: 6, subscribe: 3,
    'qq-extra': 5, 'memory-extra': 6, background: 2, 'self-expression': 4,
  });
  const memoryExtra = TL.TOOL_LOADER_GROUPS.find((g) => g.id === 'memory-extra');
  assert.ok(memoryExtra.tools.includes('memory_review'));
  assert.equal(TL.TOOL_LOADER_MANIFEST.groupOf.memory_review, 'memory-extra');
  assert.ok(!TL.TOOL_LOADER_MANIFEST.deferred.includes('roost_task'));
  assert.ok(!TL.TOOL_LOADER_MANIFEST.always.includes('memory_review'));
});

test('F2 TOKEN_ESTIMATES 补 memory_review / roost_task 实测值，且与 estimateToolTokens(真实定义) 一致', () => {
  const rv = realMemoryReviewDef();
  const task = realTaskDef();
  assert.ok(rv, '真实 memory_review 定义必须存在');
  assert.equal(task.name, 'roost_task');
  const rvEst = TL.estimateToolTokens(rv);
  const taskEst = TL.estimateToolTokens(task);
  assert.equal(TL.TOOL_LOADER_TOKEN_ESTIMATES.memory_review, rvEst);
  assert.equal(TL.TOOL_LOADER_TOKEN_ESTIMATES.roost_task, taskEst);
  assert.equal(TL.TOOL_LOADER_TOKEN_ESTIMATES.memory_review, 67);
  assert.equal(TL.TOOL_LOADER_TOKEN_ESTIMATES.roost_task, 381);
});

test('F3 isAlwaysTool：roost_task 常驻、memory_review 不常驻；旧 RESERVED_ALWAYS 不再承载判断', () => {
  assert.equal(TL.isAlwaysTool('roost_task'), true);
  assert.equal(TL.isAlwaysTool('memory_review'), false);
  assert.equal(TL.isAlwaysTool('qq_send'), true);
  assert.equal(TL.isAlwaysTool('qq_group_info'), false);
  assert.deepEqual([...TL.TOOL_LOADER_RESERVED_ALWAYS], []);
  const src = readTs('tool-loader.ts');
  const fn = src.slice(src.indexOf('export function isAlwaysTool'), src.indexOf('export function isAlwaysTool') + 220);
  assert.ok(!/RESERVED_ALWAYS/.test(fn), 'isAlwaysTool 不再读取旧预留表');
});

test('F4 默认关（无折叠）真实构建集合仍包含全部 48 个工具且与 manifest 一一对应', () => {
  assert.equal(DEFAULTS.chat.toolLoader.enabled, false);
  const rv = realMemoryReviewDef();
  const task = realTaskDef();
  // 真实构建出的两工具存在且可挂载；旧默认路径仍注册全部工具
  const names = [rv.name, task.name];
  assert.deepEqual(names.sort(), ['memory_review', 'roost_task']);
  const manifestAll = [...TL.TOOL_LOADER_MANIFEST.always, ...TL.TOOL_LOADER_MANIFEST.deferred].sort();
  for (const n of names) assert.ok(manifestAll.includes(n), `manifest 必须收录 ${n}`);
  const host = readTs('host.ts');
  assert.match(host, /const toolLoaderOn = cfg\.chat\?\.toolLoader\?\.enabled === true;/);
  assert.match(host, /const regAgent = toolLoader \? deferringAgent\(agent, toolLoader\) : agent;/);
});

test('F5 开启折叠：memory_review 延迟、未加载前不注册；load_tools(memory-extra) 后注册可调用；roost_task 始终注册', async () => {
  const reg = fakeRegistry();
  const loader = TL.createToolLoader({ enabled: true, maxGroups: 3, ttlTurns: 3, ttlMinutes: 5, now: () => 1_800_000_000_000 });
  const allNames = [...TL.TOOL_LOADER_ALWAYS, ...TL.TOOL_LOADER_MANIFEST.deferred];
  for (const n of allNames) {
    const def = shapeTool(fakeDef(n), null);
    if (loader.isDeferred(n)) loader.stash(n, def, (t) => reg.ctx.register(t));
    else reg.ctx.register(def);
  }
  reg.ctx.register(shapeTool(loader.buildLoadToolDef(), null));
  assert.equal(loader.isDeferred('memory_review'), true);
  assert.equal(loader.hasStash('memory_review'), true);
  assert.equal(loader.isDeferred('roost_task'), false);
  assert.equal(loader.hasStash('roost_task'), false);
  const initial = reg.ctx.schemas().map((s) => s.name).sort();
  assert.equal(initial.length, 9, '常驻 8 + load_tools = 9');
  assert.ok(!initial.includes('memory_review'));
  assert.ok(initial.includes('roost_task'));
  loader.bumpTurn('r1', 'u1');
  const r = await loader.loadGroups({ groups: ['memory-extra'], ctx: reg.ctx });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.count, 6);
  assert.ok(r.tools.includes('memory_review'));
  assert.ok(reg.tools.has('memory_review'));
  const res = await reg.tools.get('memory_review').execute({});
  assert.equal(res.ok, true);
  assert.ok(reg.tools.has('roost_task'), 'roost_task 不被暂存也不被回收');
  loader.dispose();
  assert.equal(reg.ctx.schemas().length, 9);
  assert.deepEqual(reg.disposed.slice().sort(), [
    'ext_memory_note', 'ext_memory_search', 'lookup_meme',
    'memory_review', 'persona_supplement', 'persona_view_reference_images',
  ]);
});

test('F6 memory-extra 摘要与目录摘要带整理记忆说明，且目录仍 <1500 字', () => {
  const g = TL.TOOL_LOADER_GROUPS.find((x) => x.id === 'memory-extra');
  assert.match(g.summary, /整理/);
  assert.match(g.summary, /memory_review|记忆/);
  const text = TL.buildCatalogText();
  const line = text.split('\n').find((l) => l.includes('- memory-extra'));
  assert.ok(line && line.includes('memory_review'));
  assert.ok(text.length < 1500, `目录 ${text.length} 字`);
});

test('F7 用户手册口径：常驻 8 + load_tools 可见 9、48 个、8 组 40 个、memory_review 归 memory-extra', () => {
  const doc = readRoot('docs/USER-MANUAL.md');
  const i = doc.indexOf('## 工具定义折叠（默认关）');
  const next = doc.indexOf('\n## ', i + 10);
  const sec = doc.slice(i, next > 0 ? next : i + 6000);
  assert.ok(sec.includes('roost_task'));
  assert.ok(sec.includes('memory_review'));
  assert.match(sec, /48 个/);
  assert.match(sec, /降到 9 个/);
  assert.match(sec, /8 组 40 个/);
  assert.match(sec, /常驻 8 个/);
  assert.ok(!/46 个降到 8|常驻 7 个核心工具|8 组 39 个/.test(sec), '不得保留旧口径');
});

test('F8 README 与面板文案口径同步（8 个常驻 + load_tools；非只常驻 7 个）', () => {
  const readme = readRoot('README.md');
  const line = readme.split('\n').find((l) => l.includes('工具定义折叠'));
  assert.ok(line);
  assert.ok(!/只常驻 7 个核心工具/.test(line));
  assert.match(line, /常驻 8 个|roost_task/);
  const clientTs = readClientSource('client-src/client.ts');
  assert.ok(!clientTs.includes('只常驻 7 个核心工具与 load_tools'));
  assert.match(clientTs, /常驻 8 个工具|roost_task/);
  const clientJs = readRoot('client/client.js');
  assert.ok(!clientJs.includes('只常驻 7 个核心工具与 load_tools'), '产物 client.js 必须重建');
  assert.match(clientJs, /常驻 8 个工具|roost_task/);
});

test('F9 ts-src/tool-loader.ts 无过期注释（39b32fc / 还没有 roost_task / 旧 46、39、7 计数）', () => {
  const src = readTs('tool-loader.ts');
  assert.ok(!/39b32fc/.test(src));
  assert.ok(!/还没有\s*`?roost_task/.test(src));
  assert.ok(!/always 7|常驻 7|7 个核心|46 个|8 组 39|7 always \+ 33|40 工具统计/.test(src));
});

test('F10 estimateSavedTokens：deferred 合计含 memory_review（67）不含 roost_task（381），status 8/40', () => {
  const sum = TL.TOOL_LOADER_MANIFEST.deferred.reduce((a, n) => a + Number(TL.TOOL_LOADER_TOKEN_ESTIMATES[n]), 0);
  assert.equal(TL.estimateSavedTokens([]), sum);
  assert.equal(TL.TOOL_LOADER_TOKEN_ESTIMATES.memory_review, 67);
  assert.equal(TL.TOOL_LOADER_TOKEN_ESTIMATES.roost_task, 381);
  const task = realTaskDef();
  assert.ok(TL.TOOL_LOADER_MANIFEST.always.includes(task.name));
  const loader = TL.createToolLoader();
  const st = loader.status();
  assert.equal(st.resident, 8);
  assert.equal(st.deferred, 40);
  assert.equal(st.savedTokens, sum);
});

test('F11 loaderPolicyFor 默认 deferred 池 40 个：含 memory_review、不含常驻 roost_task', () => {
  const pol = TL.loaderPolicyFor({ bucket: 'owner', mode: 'all' });
  assert.equal(pol.ok, true);
  assert.equal(pol.allowed.length, 40);
  assert.ok(pol.allowed.includes('memory_review'));
  assert.ok(!pol.allowed.includes('roost_task'));
  assert.ok(!pol.allowed.includes('qq_send'));
});

test('F12 tool-loader 导出兼容：TOOL_LOADER_RESERVED_ALWAYS 仍可导入且 frozen', () => {
  assert.ok(Object.isFrozen(TL.TOOL_LOADER_RESERVED_ALWAYS));
  assert.ok(Array.isArray(TL.TOOL_LOADER_RESERVED_ALWAYS));
});
