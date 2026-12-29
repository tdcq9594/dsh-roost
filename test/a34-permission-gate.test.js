/**
 * 034：主会话权限门禁收口 + 原生子代理禁用 + 强制委派提示修正
 * （审查 #235 H2 / #236 H1·M1·M2·L1）
 *
 * 覆盖：
 *   1. listToolNames 先校验实际清单非空再并入 extraNames（空实际清单 + 非空预知名 fail-closed）；
 *   2. 默认主人私聊（mode=all、能力策略关/开）每轮都做权限校验：可读全量保留本机/联网/任务工具，
 *      读清单抛错/空在模型调用前中止（不进入 turns.run）；
 *   3. 原生子代理 RAW_SUBAGENT_DENY 与 forceMain 解耦：默认/强制都收走 subagent/subagent_fork，
 *      roost_task 保留；
 *   4. 强制/非强制文案按实际工具权限区分且互不误导（描述 + 按轮提示）；
 *   5. 面板/features/README/手册文案与 roost-subagent 实际预设一致（默认未挂 tool-web/MCP）。
 */
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  listToolNames, planDenyTools, planGuestTools, planNoToolsDeny, planDenyAllTools, planPersonaTools,
  bindToolScope, TOOL_LIST_UNREADABLE, restrictAbortCategory,
} from '../src/permissions.js';
import { defaultStore, resolvePolicy, matchPattern } from '../src/capabilities.js';
import { SUBSCRIPTION_TOOLS } from '../src/subscription-tools.js';
import { TASK_TOOL_DESCRIPTION } from '../src/delegation-model.js';
import { TASK_TURN_HINT, TASK_TURN_HINT_KEEP_READ_ONLY, taskTurnHintOf } from '../src/delegation-tool.js';
import { featureDef } from '../src/features.js';
import { createTaskTool } from '../src/delegation-tool.js';
import { estimateToolTokens, TOOL_LOADER_TOKEN_ESTIMATES } from '../src/tool-loader.js';
import * as hostMod from '../src/host.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const readText = (rel) => readFileSync(join(ROOT, rel), 'utf8');

const OWNER_POOL = [
  'web_search', 'web_fetch', 'pwsh', 'bash', 'read', 'write', 'edit',
  'mcp__bili__search', 'subagent', 'subagent_fork',
  'qq_send', 'qq_close', 'memory_search', 'roost_task',
];

function loadRealRestrictFns({ capEnabled = false, extraPreknown = [], cfg = { permissions: {}, background: {} } } = {}) {
  const src = readSrc('src/host.js');
  const between = (a, b) => {
    const i = src.indexOf(a);
    const j = src.indexOf(b, i + a.length);
    assert.ok(i >= 0 && j > i, `切片失败：${a} .. ${b}`);
    return src.slice(i, j);
  };
  const capFn = between('function planByCapabilities(', 'function restrictTurnTools(');
  const restrictFn = between('function restrictTurnTools(', 'async function tightenForSteer');
  const sandbox = {
    capStore: { enabled: () => capEnabled, get: () => defaultStore(), observe: () => {} },
    bindToolScope,
    listToolNames, planPersonaTools, planGuestTools, planNoToolsDeny,
    planDenyAllTools, planDenyTools,
    guestKeepTools: (c, b) => ['memory_search', 'qq_send', 'qq_close'],
    memberLookAllowed: () => false,
    protectOutputTools: (deny) => [...deny],
    matchPattern,
    resolvePolicy,
    planForcedMainDeny: (pool) => (Array.isArray(pool) ? pool : []).filter((n) => !/^(?:qq_|memory_|roost_)/.test(n)),
    RAW_SUBAGENT_DENY: ['subagent', 'subagent_fork'],
    BG_TOOLS: ['bg_list', 'bg_cancel'],
    SUBSCRIPTION_TOOLS,
    TASK_TOOL_NAME: 'roost_task',
    forcedDenyTools: () => [],
    loaderPreknown: () => extraPreknown,
    qqToolRegistry: { setDenied() {}, wrapRestore: (agent, off) => off },
    extRejections: null,
    cfg,
    log: { warn() {}, info() {}, debug() {} },
  };
  const make = new Function('sandbox', `with (sandbox) { ${capFn}\n${restrictFn}\n return { planByCapabilities, restrictTurnTools }; }`);
  return make(sandbox);
}

function fakeAgent({ schemas = null, getAll = null, restrict = null } = {}) {
  const calls = { restrict: [] };
  const tools = {};
  if (schemas) tools.schemas = schemas;
  if (getAll) tools.getAll = getAll;
  tools.restrict = (arg) => {
    calls.restrict.push(arg);
    return restrict ? restrict(arg) : () => {};
  };
  return { agent: { id: 'a1', session: { id: 's1' }, ctx: { tools } }, calls };
}

/* ------------------------------------------------------------------ */
/* 1. #235 H2：实际清单为空 + 预知名非空必须 fail-closed                */
/* ------------------------------------------------------------------ */

test('034-1 listToolNames：实际清单空/非数组时 extraNames 不得把结果洗成 ok:true', () => {
  const extra = ['qq_group_info', 'deferred_x'];
  for (const tools of [
    { schemas: () => [] },
    { schemas: () => [{}] },
    { schemas: () => null },
    { getAll: () => [] },
    { getAll: () => [null, {}] },
    { schemas: () => { throw new Error('boom'); } },
  ]) {
    const r = listToolNames(tools, { extraNames: extra });
    assert.equal(r.ok, false, '空实际清单 + 非空预知名必须失败');
    assert.equal(r.code, TOOL_LIST_UNREADABLE);
    assert.match(String(r.reason), /空|boom/);
  }
  // 实际清单非空时 extraNames 照常并入（工具折叠合法路径不误伤）
  const ok = listToolNames({ schemas: () => [{ name: 'qq_send' }, { name: 'read' }] }, { extraNames: extra });
  assert.equal(ok.ok, true);
  assert.deepEqual([...ok.names].sort(), ['deferred_x', 'qq_group_info', 'qq_send', 'read']);
});

test('034-1 五个 plan*：空实际清单 + 非空 extraNames 全部 fatal+code，不产出可放行计划', () => {
  const tools = { schemas: () => [] };
  const extra = ['qq_group_info', 'qq_send'];
  const results = [
    ['planDenyTools', planDenyTools(tools, ['qq_send', 'qq_group_info'], extra)],
    ['planGuestTools', planGuestTools(tools, undefined, extra)],
    ['planNoToolsDeny', planNoToolsDeny(tools, extra)],
    ['planDenyAllTools', planDenyAllTools(tools, extra)],
    ['planPersonaTools', planPersonaTools(tools, ['qq_send'], null, extra)],
  ];
  for (const [label, r] of results) {
    assert.equal(r.ok, false, `${label} 必须失败`);
    assert.equal(r.fatal, true, `${label} 必须 fatal`);
    assert.equal(r.code, TOOL_LIST_UNREADABLE, `${label} 必须带统一错误码`);
    assert.equal(r.nothing, undefined, `${label} 不得标成 nothing`);
    assert.equal(Array.isArray(r.deny), false, `${label} 不得产出 deny 计划`);
  }
});

test('034-1 host 调用方：空实际清单 + 非空预知名在旧路/能力路/禁工具轮/群友/闹钟类调用全部 fail-closed', () => {
  const extra = ['qq_group_info', 'deferred_x'];
  const failures = [
    ['schemas 空', () => fakeAgent({ schemas: () => [] })],
    ['schemas 抛错', () => fakeAgent({ schemas: () => { throw new Error('kernel boom'); } })],
    ['无读取 API', () => fakeAgent({})],
  ];
  for (const capEnabled of [false, true]) {
    const { restrictTurnTools } = loadRealRestrictFns({ capEnabled, extraPreknown: extra });
    for (const [failLabel, make] of failures) {
      const cases = [
        ['旧路默认主人私聊', { mode: 'all', bucket: 'owner', chatId: 'owner1', personaTools: null }],
        ['能力路主人私聊', { mode: 'all', bucket: 'owner', chatId: 'owner1', personaTools: null }],
        ['群友 chat 档', { mode: 'chat', bucket: 'member', chatId: 'g1', personaTools: null }],
        ['禁工具 noTools 轮', { mode: 'all', bucket: 'owner', chatId: 'c1', noTools: true }],
        ['全禁 denyAll 轮', { mode: 'all', bucket: 'owner', chatId: 'c1', denyAll: true }],
        ['闹钟类 denyExtra 轮', { mode: 'all', bucket: 'owner', chatId: 'c1', denyExtra: ['qq_send'], personaTools: null }],
      ];
      for (const [label, opts] of cases) {
        const { agent, calls } = make();
        const cut = restrictTurnTools(agent, opts);
        assert.equal(cut.ok, false, `${capEnabled}/${failLabel}/${label}`);
        assert.equal(cut.fatal, true, `${capEnabled}/${failLabel}/${label} 必须 fatal`);
        assert.equal(cut.code, TOOL_LIST_UNREADABLE, `${capEnabled}/${failLabel}/${label} 必须带读失败码`);
        assert.equal(cut.nothing, undefined, `${capEnabled}/${failLabel}/${label} 不得标 nothing`);
        assert.notEqual(hostMod.restrictTurnSkipReason(cut, { strict: true }), '', `${label} 必须跳过模型`);
        assert.equal(calls.restrict.length, 0, `${label} 读失败不得调用 restrict`);
      }
    }
  }
});

/* ------------------------------------------------------------------ */
/* 2. #236 H1：默认主人私聊每轮校验 + 失败在模型调用前中止               */
/* ------------------------------------------------------------------ */

test('034-2 默认主人私聊（能力策略关/开）：可读全量保留本机/联网/任务工具，只收原生子代理', () => {
  for (const capEnabled of [false, true]) {
    const { restrictTurnTools } = loadRealRestrictFns({ capEnabled });
    const { agent, calls } = fakeAgent({ schemas: () => OWNER_POOL.map((name) => ({ name })) });
    const cut = restrictTurnTools(agent, { mode: 'all', bucket: 'owner', chatId: 'owner1', personaTools: null });
    assert.equal(cut.ok, true, `cap=${capEnabled} 应真实落地 restrict`);
    assert.equal(calls.restrict.length, 1);
    const deny = calls.restrict[0].deny;
    for (const keep of ['web_search', 'web_fetch', 'pwsh', 'read', 'roost_task', 'qq_send', 'memory_search']) {
      assert.equal(deny.includes(keep), false, `cap=${capEnabled} 默认主人私聊应保留 ${keep}`);
    }
    for (const banned of ['subagent', 'subagent_fork']) {
      assert.ok(deny.includes(banned), `cap=${capEnabled} 默认主人私聊也应收走 ${banned}`);
    }
  }
});

function runHandleTurnSlice({ forced = false, capEnabled = false, mode = 'all', bucket = 'owner', restrictImpl, agent = null }) {
  const src = readSrc('src/host.js');
  const htStart = src.indexOf('async function handleTurn(');
  const start = src.indexOf('let restrictAbort =', htStart);
  const end = src.indexOf('awake.noteUser(', start);
  assert.ok(htStart > 0 && start > htStart && end > start, 'handleTurn restrict 切片区间无效');
  const slice = src.slice(start, end);
  const posts = [];
  const calls = [];
  const warns = [];
  const sim = { runs: 0 };
  const sandbox = {
    delegationTurn: { forced, keepReadOnly: false },
    capStore: { enabled: () => capEnabled },
    mode, bucket, personaTools: null, subExtraAllow: [],
    chat: { chatId: 'owner1' },
    agent: agent || { session: { id: 's1' } },
    restore: null,
    restrictTurnTools: (agent, opts) => {
      const res = restrictImpl(agent, opts);
      calls.push({ ...(opts || {}), res });
      return res;
    },
    runRestrictTurnTools: hostMod.runRestrictTurnTools,
    restrictTurnSkipReason: hostMod.restrictTurnSkipReason,
    disposeRestrictTurnTools: hostMod.disposeRestrictTurnTools,
    restrictAbortCategory,
    postReply: async (payload, text) => { posts.push(text); return { ok: true }; },
    notePathError: () => {},
    payload: { id: 'm1' },
    log: { warn: (m) => warns.push(String(m)), info() {}, debug() {} },
  };
  const fn = new Function('sandbox', `with (sandbox) { return (async () => {\n${slice}\nreturn { proceed: true };\n})(); }`);
  return fn(sandbox).then((out) => {
    if (out?.proceed) sim.runs += 1;
    return { ...out, posts, calls, warns, sim };
  });
}

test('034-2 默认主人私聊（mode=all、能力页关/开）每轮必调 restrictTurnTools；068 起致命失败主人档同样中止', async () => {
  for (const capEnabled of [false, true]) {
    // 可读全量：走真实 restrictTurnTools，保留全量工具且不中止
    const { restrictTurnTools } = loadRealRestrictFns({ capEnabled });
    const { agent } = fakeAgent({ schemas: () => OWNER_POOL.map((name) => ({ name })) });
    const ok = await runHandleTurnSlice({
      capEnabled, mode: 'all', bucket: 'owner', agent,
      restrictImpl: (a, opts) => restrictTurnTools(a, opts),
    });
    assert.equal(ok.calls.length, 1, `cap=${capEnabled} 默认主人私聊也必须调用 restrictTurnTools`);
    assert.equal(ok.calls[0].forceMain, undefined);
    assert.equal(ok.sim.runs, 1, '可读全量正常进入模型');
    assert.equal(ok.posts.length, 0);
    assert.equal(agent.session.id, 's1');

    // 068：主人档读清单抛错 / 空清单 / 无读取 API 均为致命失败 → 在模型调用前中止本轮
    for (const makeBad of [
      () => fakeAgent({ schemas: () => { throw new Error('kernel boom'); } }),
      () => fakeAgent({ schemas: () => [] }),
      () => fakeAgent({}),
    ]) {
      const badAgent = makeBad().agent;
      const badRun = await runHandleTurnSlice({
        capEnabled, mode: 'all', bucket: 'owner', agent: badAgent,
        restrictImpl: (a, opts) => restrictTurnTools(badAgent, opts),
      });
      assert.equal(badRun.sim.runs, 0, `cap=${capEnabled} 主人档读失败致命必须中止`);
      assert.equal(badRun.posts.length, 1, '主人档致命失败也回权限检查失败提示');
      assert.ok(badRun.posts[0].includes('工具权限检查暂时没通过'));
      assert.ok(badRun.warns.some((w) => w.includes('收走本地工具')), '仍记录 warn 日志');
    }

    // 非主人档同条件仍 fail-closed：不回话、中止本轮、给一句提示
    for (const makeBad of [
      () => fakeAgent({ schemas: () => { throw new Error('kernel boom'); } }),
      () => fakeAgent({ schemas: () => [] }),
      () => fakeAgent({}),
    ]) {
      const badAgent = makeBad().agent;
      const badRun = await runHandleTurnSlice({
        capEnabled, mode: 'chat', bucket: 'member', agent: badAgent,
        restrictImpl: (a, opts) => restrictTurnTools(badAgent, opts),
      });
      assert.equal(badRun.sim.runs, 0, `cap=${capEnabled} 非主人档读清单失败不得进入 turns.run`);
      assert.equal(badRun.posts.length, 1, '非主人档 fail-closed 给用户一句提示');
      assert.ok(badRun.posts[0].includes('工具权限检查暂时没通过'));
    }
  }
});

test('034-2 handleTurn 源码契约：非强制分支不再有跳过权限检查的进门条件，且按 bucket 分档 strict', () => {
  for (const rel of ['ts-src/host.ts', 'src/host.js']) {
    const src = readSrc(rel);
    const seg = src.slice(src.indexOf('async function handleTurn('), src.indexOf('awake.noteUser(', src.indexOf('async function handleTurn(')));
    assert.equal(/else if \(capStore\.enabled\(\) \|\| mode === 'chat'/.test(seg), false, `${rel}：不得保留跳过权限校验的进门条件`);
    assert.match(seg, /}\s*else \{[\s\S]*?restrictTurnTools\(agent, \{ mode, bucket, chatId: chat\.chatId, personaTools, extraAllow: subExtraAllow \}\)/, `${rel}：非强制分支无条件执行`);
    assert.match(seg, /restrictTurnSkipReason\(r, \{ strict: true, bucket \}\)/, `${rel}：非强制分支按 bucket 分档 strict`);
  }
});

/* ------------------------------------------------------------------ */
/* 3. #236 M1：原生子代理默认也禁，roost_task 保留                      */
/* ------------------------------------------------------------------ */

function assertSubagentDenied({ capEnabled, forceMain, restrictTurnTools }) {
  const { agent, calls } = fakeAgent({ schemas: () => OWNER_POOL.map((name) => ({ name })) });
  const cut = restrictTurnTools(agent, {
    mode: 'all', bucket: 'owner', chatId: 'owner1', personaTools: null, forceMain,
  });
  assert.equal(cut.ok, true, `cap=${capEnabled} forceMain=${forceMain}`);
  const deny = calls.restrict[0].deny;
  assert.ok(deny.includes('subagent'), `cap=${capEnabled} forceMain=${forceMain} 应收走 subagent`);
  assert.ok(deny.includes('subagent_fork'), `cap=${capEnabled} forceMain=${forceMain} 应收走 subagent_fork`);
  assert.equal(deny.includes('roost_task'), false, 'roost_task 始终保留');
  const localTools = ['web_search', 'web_fetch', 'pwsh', 'read'];
  for (const name of localTools) {
    assert.equal(deny.includes(name), forceMain, `cap=${capEnabled} forceMain=${forceMain} 对 ${name} 的处理`);
  }
}

test('034-3 默认非强制与强制模式：subagent/subagent_fork 均被收走，roost_task 保留（能力路/旧路）', () => {
  for (const capEnabled of [false, true]) {
    const { restrictTurnTools } = loadRealRestrictFns({ capEnabled });
    assertSubagentDenied({ capEnabled, forceMain: false, restrictTurnTools });
    assertSubagentDenied({ capEnabled, forceMain: true, restrictTurnTools });
  }
  // 池里没有 subagent 时不吐未知名（restrict 不因未知名字整批拒绝）
  const { restrictTurnTools } = loadRealRestrictFns({ capEnabled: false });
  const { agent, calls } = fakeAgent({ schemas: () => [{ name: 'qq_send' }, { name: 'roost_task' }] });
  const cut = restrictTurnTools(agent, { mode: 'all', bucket: 'owner', chatId: 'c', personaTools: null });
  assert.equal(cut.ok, false);
  assert.equal(cut.nothing, true);
  assert.equal(calls.restrict.length, 0, '没有可收的工具时不调用 restrict');
});

/* ------------------------------------------------------------------ */
/* 4. #236 M2：强制/非强制文案正确、互不误导                            */
/* ------------------------------------------------------------------ */

test('034-4 工具描述按实际工具权限区分：非强制短任务直接做 / 强制一律派活且不再说直接做', () => {
  assert.match(TASK_TOOL_DESCRIPTION, /默认非强制委派时/);
  assert.match(TASK_TOOL_DESCRIPTION, /短命令直接自己做，不要派活/);
  assert.match(TASK_TOOL_DESCRIPTION, /强制委派生效时主会话默认已无本机\/联网\/MCP 工具/);
  assert.match(TASK_TOOL_DESCRIPTION, /若开启保留只读工具，仅保留只读探索工具/, '047 P3-2：描述说明保留只读工具时并非无本机工具');
  assert.match(TASK_TOOL_DESCRIPTION, /脚本、文件读写、长命令、多步任务一律用 roost_task 派给后台子会话，不要自己试工具/);
  // 同一份描述里两个分支都带前置条件，不会在任一模式下单独误导
  assert.ok(TASK_TOOL_DESCRIPTION.indexOf('默认非强制委派时') < TASK_TOOL_DESCRIPTION.indexOf('强制委派生效时'));
  assert.ok(TASK_TOOL_DESCRIPTION.length < 600);

  assert.match(TASK_TURN_HINT, /主会话已无本机\/联网\/MCP 工具/);
  assert.match(TASK_TURN_HINT, /一律用 roost_task start/);
  assert.match(TASK_TURN_HINT, /不要自己尝试调用本机\/联网\/MCP 工具/);
  assert.equal(/直接自己做/.test(TASK_TURN_HINT), false, '强制轮提示不得再说直接自己做');

  // 047 P3-2：按实际权限选择提示（默认无只读 / keepReadOnly 保留只读探索工具）
  assert.equal(taskTurnHintOf(), TASK_TURN_HINT, '默认按未保留只读处理');
  assert.equal(taskTurnHintOf({ keepReadOnly: false }), TASK_TURN_HINT, 'keepReadOnly:false 保持原强制提示');
  assert.equal(taskTurnHintOf({ keepReadOnly: true }), TASK_TURN_HINT_KEEP_READ_ONLY);
  assert.match(TASK_TURN_HINT_KEEP_READ_ONLY, /只读探索工具/);
  assert.match(TASK_TURN_HINT_KEEP_READ_ONLY, /写入、命令、联网、MCP 与多步任务仍须用 roost_task start/);
  assert.equal(/已无本机\/联网\/MCP 工具/.test(TASK_TURN_HINT_KEEP_READ_ONLY), false, '保留只读时不得宣称已无本机/联网/MCP 工具');
  assert.equal(/不要自己尝试调用本机\/联网\/MCP 工具/.test(TASK_TURN_HINT_KEEP_READ_ONLY), false);

  // 描述改动后 token 估算同步（真实定义现场测量一致）
  const def = createTaskTool({ runtime: { checkSupport: () => ({ supported: true }) }, runtimeOf: () => null, cfgOf: () => ({}), actorOf: () => null, guardOf: () => null });
  assert.equal(def.description, TASK_TOOL_DESCRIPTION);
  const est = estimateToolTokens(def);
  assert.equal(TOOL_LOADER_TOKEN_ESTIMATES.roost_task, est, 'TOOL_LOADER_TOKEN_ESTIMATES.roost_task 必须与真实定义估算一致');
  assert.equal(est, 381);
});

/* ------------------------------------------------------------------ */
/* 5. #236 L1：面板/README/手册文案与 roost-subagent 实际工具一致        */
/* ------------------------------------------------------------------ */

test('034-5 文档与面板文案：子会话默认只带本机文件/命令，联网/MCP 取决于子预设', () => {
  const yml = readText('cordis.patch.yml');
  const i = yml.indexOf('- id: preset-roost-subagent');
  const j = yml.indexOf('- id: preset-roost-subagent-workspace', i);
  assert.ok(i > 0 && j > i, '找不到 preset-roost-subagent 段');
  const subPreset = yml.slice(i, j);
  assert.equal(/dsh-tool-web/.test(subPreset), false, 'roost-subagent 未挂 tool-web');
  assert.equal(/mcp/i.test(subPreset), false, 'roost-subagent 未挂 MCP');
  assert.match(subPreset, /dsh-tool-fs/);
  assert.match(subPreset, /dsh-tool-(?:bash|pwsh)/);

  const client = readClientSource('client-src/client.ts');
  const clientJs = readText('client/client.js');
  const features = readText('ts-src/features.ts');
  const readme = readText('README.md');
  const manual = readText('docs/USER-MANUAL.md');
  const bad = '本机/联网/MCP 工具交给后台子会话';
  for (const [label, src] of [['client.ts', client], ['client.js', clientJs], ['features.ts', features], ['README', readme], ['MANUAL', manual]]) {
    assert.equal(src.includes(bad), false, `${label} 不得再写「${bad}」`);
  }
  assert.match(client, /本机文件\/命令工具交给后台子会话；联网\/MCP 等取决于子预设（默认 roost-subagent 未挂）/);
  assert.match(clientJs, /本机文件\/命令工具交给后台子会话；联网\/MCP 等取决于子预设（默认 roost-subagent 未挂）/, 'client.js 必须已由 build:ts 重建');
  assert.match(features, /联网\/MCP 等取决于子预设，默认 roost-subagent 未挂/);
  assert.match(readme, /联网\/MCP 等取决于子预设，默认 `roost-subagent` 未挂/);
  assert.match(manual, /联网\/MCP 等取决于子预设（默认 `roost-subagent` 未挂 `tool-web`\/MCP）/);
  const def = featureDef('chatSubagent');
  assert.match(def.desc, /默认 roost-subagent 未挂/);
});
