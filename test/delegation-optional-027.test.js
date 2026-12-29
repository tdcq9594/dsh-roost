/**
 * 027：默认不强制委派，只有长任务才派子会话（方案 A）。
 *
 * 覆盖：
 *   1. 一次性迁移 `_schema:2` 矩阵（空/旧 true/旧 false/带标记 true/带标记缺失/字符串/非法 schema）、
 *      纯函数、幂等、load/save 往返；
 *   2. 默认配置 + 主人私聊轮：不强制委派；restrict 分支不下发 forceMain，主会话保留
 *      web_search / web_fetch / pwsh / read / MCP / roost_task；roost_task 默认仍注册；
 *   3. 带标记显式 forceDelegate:true 仍按 MAIN_ALLOW_RE 收走工具，读不到清单仍 fail-closed；
 *   4. 非强制轮不注入 TASK_TURN_HINT，强制轮仍注入；工具描述/功能项为长任务按需语义。
 */
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULTS, loadConfig, saveConfig } from '../src/config.js';
import { DEFAULT_SUBAGENT_CFG, normalizeChatSubagent } from '../src/subagent-bridge.js';
import {
  isForcedDelegationActive,
  planForcedMainDeny,
  registerTaskTool,
  TASK_TURN_HINT,
  TASK_TURN_HINT_KEEP_READ_ONLY,
  taskTurnHintOf,
} from '../src/delegation-tool.js';
import { TASK_TOOL_DESCRIPTION } from '../src/delegation-model.js';
import { featureDef } from '../src/features.js';
import { restrictAbortCategory } from '../src/permissions.js';
import * as hostMod from '../src/host.js';

const ROOT = new URL('../', import.meta.url);
const readSrc = (p) => readFileSync(new URL(p, ROOT), 'utf8');
const HOST_JS = readSrc('src/host.js');
const HOST_TS = readSrc('ts-src/host.ts');
const CLIENT_TS = readClientSource('client-src/client.ts');
const README = readSrc('README.md');
const MANUAL = readSrc('docs/USER-MANUAL.md');

const OWNER = { bucket: 'owner', kind: 'c2c', user: 'owner1', fromVerifiedTextMessage: true };
const POOL = [
  'web_search', 'web_fetch', 'pwsh', 'bash', 'read', 'write', 'edit',
  'mcp__bili__search', 'autotelic_run_python',
  'qq_send', 'qq_close', 'memory_search', 'roost_task',
];

/* ------------------------------------------------------------------ */
/* 1. 一次性迁移矩阵                                                    */
/* ------------------------------------------------------------------ */

test('027-1 迁移矩阵：无标记/旧 schema 一律迁 false，带标记 _schema>=2 才保留显式 true；纯函数且幂等', () => {
  const cases = [
    ['空配置 undefined', undefined, false, 2],
    ['空对象 {}', {}, false, 2],
    ['旧 true 无标记', { enabled: true, forceDelegate: true }, false, 2],
    ['旧字符串 "true" 无标记', { enabled: true, forceDelegate: 'true' }, false, 2],
    ['旧 false 无标记', { enabled: true, forceDelegate: false }, false, 2],
    ['旧字符串 "false" 无标记', { enabled: true, forceDelegate: 'false' }, false, 2],
    ['带标记 true', { _schema: 2, enabled: true, forceDelegate: true }, true, 2],
    ['带标记字符串 "true"', { _schema: 2, enabled: true, forceDelegate: 'true' }, true, 2],
    ['带标记 false', { _schema: 2, enabled: true, forceDelegate: false }, false, 2],
    ['带标记缺失 forceDelegate', { _schema: 2, enabled: true }, false, 2],
    ['旧 schema=1 true', { _schema: 1, forceDelegate: true }, false, 2],
    ['非法 schema 字符串 "2"', { _schema: '2', forceDelegate: true }, false, 2],
    ['非法 schema 负数', { _schema: -1, forceDelegate: true }, false, 2],
    ['非法 schema NaN', { _schema: NaN, forceDelegate: true }, false, 2],
  ];
  for (const [label, input, expectForce, expectSchema] of cases) {
    const snapshot = input && typeof input === 'object' ? structuredClone(input) : input;
    const out = normalizeChatSubagent(input);
    assert.equal(out.forceDelegate, expectForce, `${label}：forceDelegate 应为 ${expectForce}`);
    assert.equal(out._schema, expectSchema, `${label}：输出应带 _schema:${expectSchema}`);
    if (input && typeof input === 'object') {
      assert.deepEqual(input, snapshot, `${label}：不得改入参`);
    }
    const again = normalizeChatSubagent(out);
    assert.deepEqual(again, out, `${label}：归一化必须幂等`);
  }
  // 未知键丢弃规则不破坏
  const cleaned = normalizeChatSubagent({ _schema: 2, forceDelegate: true, unknownKey: 1, timeoutSec: 300 });
  assert.equal('unknownKey' in cleaned, false);
  assert.equal('timeoutSec' in cleaned, false);
  assert.equal(cleaned.reviewTimeoutSec, 300);
});

test('027-1 load/save：旧盘 true 读取不写盘并迁 false；保存带出 _schema:2；带标记 true 保存后保留', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-027-'));
  const prev = process.env.DSH_ROOST_DATA;
  try {
    process.env.DSH_ROOST_DATA = dir;
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      chat: { subagent: { enabled: true, forceDelegate: true } },
    }), 'utf8');
    const rawBefore = readFileSync(join(dir, 'config.json'), 'utf8');
    const cfg = loadConfig();
    assert.equal(cfg.chat.subagent.forceDelegate, false, '旧默认写死的 true 读取即迁 false');
    assert.equal(cfg.chat.subagent._schema, 2);
    assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), rawBefore, '读取归一化不写盘');

    // 保存后落盘带标记（一次性迁移完成）
    saveConfig({ ...cfg, chat: { ...cfg.chat, subagent: { ...cfg.chat.subagent } } });
    const onDisk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    assert.equal(onDisk.chat.subagent.forceDelegate, false);
    assert.equal(onDisk.chat.subagent._schema, 2);

    // 带标记后用户显式 true 保留，再读仍是 true
    saveConfig({ chat: { subagent: { _schema: 2, enabled: true, forceDelegate: true } } });
    const savedTrue = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    assert.equal(savedTrue.chat.subagent.forceDelegate, true, '带标记显式 true 落盘保留');
    assert.equal(savedTrue.chat.subagent._schema, 2);
    assert.equal(loadConfig().chat.subagent.forceDelegate, true, '带标记显式 true 重读保留');

    // 无标记输入保存（旧客户端/手改）仍迁 false 并带出标记
    saveConfig({ chat: { subagent: { enabled: true, forceDelegate: true } } });
    const savedOld = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    assert.equal(savedOld.chat.subagent.forceDelegate, false, '无标记保存同样迁 false');
    assert.equal(savedOld.chat.subagent._schema, 2);
  } finally {
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* ------------------------------------------------------------------ */
/* 2. 默认不强制：主人私聊工具池保留本机/联网/任务工具                  */
/* ------------------------------------------------------------------ */

function runRestrictBranch({ forced, capEnabled = true, mode = 'all', taskToolsRegistered = false, restrictImpl, bucket = 'owner' }) {
  const src = HOST_JS;
  const htStart = src.indexOf('async function handleTurn(');
  assert.ok(htStart > 0, '找不到 handleTurn');
  const start = src.indexOf('let restrictAbort =', htStart);
  assert.ok(start > htStart, '找不到 restrictAbort 切片起点');
  const end = src.indexOf('awake.noteUser(', start);
  assert.ok(end > start, '找不到 restrictAbort 切片终点');
  const slice = src.slice(start, end);
  const posts = [];
  const calls = [];
  const sandbox = {
    delegationTurn: { forced, keepReadOnly: false },
    capStore: { enabled: () => capEnabled },
    mode,
    bucket,
    personaTools: null,
    subExtraAllow: [],
    subToolsRegistered: false,
    taskToolsRegistered,
    chat: { chatId: 'owner1' },
    agent: { session: { id: 's1' } },
    restore: null,
    restrictTurnTools: (agent, opts) => {
      const res = restrictImpl ? restrictImpl(opts) : { ok: true, off: () => {} };
      calls.push({ ...(opts || {}), result: res });
      return res;
    },
    runRestrictTurnTools: hostMod.runRestrictTurnTools,
    restrictTurnSkipReason: hostMod.restrictTurnSkipReason,
    disposeRestrictTurnTools: hostMod.disposeRestrictTurnTools,
    restrictAbortCategory,
    postReply: async (payload, text) => { posts.push(text); return { ok: true }; },
    notePathError: () => {},
    payload: { id: 'm1' },
    log: { warn() {}, info() {}, debug() {} },
  };
  const fn = new Function('sandbox', `with (sandbox) { return (async () => {\n${slice}\nreturn { proceed: true };\n})(); }`);
  return fn(sandbox).then((out) => ({ ...out, posts, calls, sandbox }));
}

test('027-2 默认配置 + 主人私聊：不强制委派，restrict 分支不下发 forceMain，本机/联网/roost_task 全保留', async () => {
  const cfg = DEFAULTS;
  assert.equal(isForcedDelegationActive({ cfg, actor: OWNER, supported: true }), false, '默认不强制');
  assert.equal(normalizeChatSubagent({}).forceDelegate, false);
  assert.equal(normalizeChatSubagent({})._schema, 2);

  // 默认非强制轮（capStore 开）：restrictTurnTools 不传 forceMain → 不会算 mainDeny
  const r = await runRestrictBranch({
    forced: false,
    capEnabled: true,
    mode: 'chat',
    restrictImpl: (opts) => {
      const deny = opts?.forceMain ? planForcedMainDeny(POOL, { keepReadOnly: opts.keepReadOnly }) : [];
      return { ok: true, off: () => {}, deny };
    },
  });
  assert.equal(r.proceed, true);
  assert.equal(r.posts.length, 0);
  assert.equal(r.calls.length, 1, '非强制分支仍走 restrictTurnTools');
  assert.equal(r.calls[0].forceMain, undefined, '默认非强制分支不得传 forceMain');
  for (const tool of ['web_search', 'web_fetch', 'pwsh', 'bash', 'read', 'mcp__bili__search', 'roost_task']) {
    assert.ok(!r.calls[0].result.deny.includes(tool), `默认主人私聊应保留 ${tool}`);
  }

  // 即使其它条件都不满足，只挂过 roost_task（taskToolsRegistered）也走非强制分支，不传 forceMain
  const r2 = await runRestrictBranch({ forced: false, capEnabled: false, mode: 'all', taskToolsRegistered: true });
  assert.equal(r2.calls.length, 1);
  assert.equal(r2.calls[0].forceMain, undefined, 'taskToolsRegistered 非强制分支同样不传 forceMain');
});

test('027-2 roost_task 在默认配置（enabled:true / forceDelegate:false）仍注册可用；enabled:false 才不挂', async () => {
  const registered = [];
  const agent = { ctx: { tools: { register: (def) => { registered.push(def?.name || def); return () => {}; } } } };
  const out = await registerTaskTool({
    agent,
    runtime: { checkSupport: () => ({ supported: true }) },
    cfgOf: () => ({ chat: { subagent: normalizeChatSubagent({ enabled: true }) } }),
    actorOf: () => null,
    guardOf: () => null,
    log: () => {},
  });
  assert.equal(out.ok, true, '默认配置下 roost_task 必须仍注册成功');
  assert.deepEqual(out.names, ['roost_task']);
  assert.deepEqual(registered, ['roost_task']);

  // 源码：ensureTaskTool 只看 enabled，不看 forceDelegate；enabled:false 早退
  for (const src of [HOST_TS, HOST_JS]) {
    const i = src.indexOf('function ensureTaskTool(');
    const j = src.indexOf('function delegationTurnPolicy(', i);
    assert.ok(i > 0 && j > i, '找不到 ensureTaskTool 切片');
    const fn = src.slice(i, j)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.match(fn, /cfg\.chat\?\.subagent\?\.enabled !== true/, 'enabled:false 早退不挂工具');
    assert.equal(/forceDelegate/.test(fn), false, 'ensureTaskTool 不得依赖 forceDelegate');
  }
});

/* ------------------------------------------------------------------ */
/* 3. 带标记显式 true 仍收工具 + fail-closed                            */
/* ------------------------------------------------------------------ */

test('027-3 带标记显式 forceDelegate:true：仍按 MAIN_ALLOW_RE 收走 web_search/pwsh/read/MCP，保留 roost_task', async () => {
  const cfg = { chat: { subagent: { _schema: 2, enabled: true, forceDelegate: true } } };
  assert.equal(isForcedDelegationActive({ cfg, actor: OWNER, supported: true }), true);
  const deny = planForcedMainDeny(POOL, { keepReadOnly: false });
  for (const tool of ['web_search', 'web_fetch', 'pwsh', 'bash', 'read', 'write', 'edit', 'mcp__bili__search', 'autotelic_run_python']) {
    assert.ok(deny.includes(tool), `显式强制应收走 ${tool}`);
  }
  for (const tool of ['qq_send', 'qq_close', 'memory_search', 'roost_task']) {
    assert.equal(deny.includes(tool), false, `显式强制仍应保留 ${tool}`);
  }

  const r = await runRestrictBranch({
    forced: true,
    mode: 'chat',
    restrictImpl: (opts) => ({
      ok: true, off: () => {},
      deny: planForcedMainDeny(POOL, { keepReadOnly: opts.keepReadOnly }),
    }),
  });
  assert.equal(r.calls[0].forceMain, true, '强制分支必须传 forceMain:true');
  assert.ok(r.calls[0].result.deny.includes('web_search'));
  assert.ok(r.calls[0].result.deny.includes('pwsh'));
  assert.ok(r.calls[0].result.deny.includes('read'));
  assert.ok(!r.calls[0].result.deny.includes('roost_task'));

  // 022 / 066：非主人档强制分支收工具未落地（fatal）仍不进 turns.run，给一句提示
  const bad = await runRestrictBranch({
    forced: true,
    mode: 'chat',
    bucket: 'member',
    restrictImpl: () => ({ ok: false, fatal: true, reason: '强制委派读不到工具清单' }),
  });
  assert.equal(bad.proceed, undefined, 'fatal 失败必须早退，不得进入 turns.run');
  assert.equal(bad.posts.length, 1, 'fail-closed 需给用户一句提示');

  // 068：主人档强制分支致命失败同样中止本轮（不再早退放行）
  const ownerBad = await runRestrictBranch({
    forced: true,
    mode: 'chat',
    bucket: 'owner',
    restrictImpl: () => ({ ok: false, fatal: true, reason: '强制委派读不到工具清单' }),
  });
  assert.equal(ownerBad.proceed, undefined, '主人档强制委派致命失败必须早退');
  assert.equal(ownerBad.posts.length, 1, '主人档致命失败同样回一句提示');
});

/* ------------------------------------------------------------------ */
/* 4. 提示注入与文案                                                    */
/* ------------------------------------------------------------------ */

test('027-4 hint 注入：仅 forced 轮注入 TASK_TURN_HINT；默认非强制轮不注入', () => {
  for (const [label, src] of [['ts-src/host.ts', HOST_TS], ['src/host.js', HOST_JS]]) {
    const hits = src.match(/TASK_TURN_HINT/g) || [];
    assert.ok(hits.length <= 3, `${label}: TASK_TURN_HINT 仅应出现在 import/注释/注入点（实际 ${hits.length}）`);
    const m = src.match(/if \(delegationTurn\.forced\)\s*\{?\s*text = `\$\{taskTurnHintOf\(delegationTurn\) \|\| TASK_TURN_HINT\}\\n\\n\$\{text\}`;?\s*\}?/);
    assert.ok(m, `${label}: 找不到 forced 守卫的 taskTurnHintOf 注入语句`);
    // 用真实注入语句跑 forced=false / true 两种轮次（047 P3-2：按 keepReadOnly 选提示）
    const stmt = m[0];
    const run = (turn, text = '原话') => {
      const fn = new Function('delegationTurn', 'taskTurnHintOf', 'TASK_TURN_HINT', 'text', `${stmt}\nreturn text;`);
      return fn(turn, taskTurnHintOf, TASK_TURN_HINT, text);
    };
    assert.equal(run({ forced: false, keepReadOnly: false }), '原话', `${label}: 非强制轮不得注入 hint`);
    assert.equal(run({ forced: false, keepReadOnly: true }), '原话', `${label}: 非强制轮即使 keepReadOnly 也不得注入 hint`);
    assert.equal(run({ forced: true, keepReadOnly: false }), `${TASK_TURN_HINT}\n\n原话`, `${label}: 强制轮仍按原样注入 hint`);
    assert.equal(run({ forced: true, keepReadOnly: true }), `${TASK_TURN_HINT_KEEP_READ_ONLY}\n\n原话`, `${label}: 保留只读时注入只读准确提示`);
  }
  assert.ok(TASK_TURN_HINT.includes('roost_task') && TASK_TURN_HINT.includes('结束本轮'));
  assert.match(TASK_TURN_HINT, /主会话已无本机\/联网\/MCP 工具/, '034：强制轮提示明确主会话已无本机/联网/MCP 工具');
  assert.match(TASK_TURN_HINT, /一律用 roost_task/, '034：强制轮要求脚本/文件/长命令/多步任务一律派活');
  assert.equal(/直接自己做/.test(TASK_TURN_HINT), false, '034：强制轮提示不得再说短任务直接自己做');
  assert.equal(/已无本机\/联网\/MCP 工具/.test(TASK_TURN_HINT_KEEP_READ_ONLY), false, '047：保留只读时不得宣称无本机工具');
  assert.match(TASK_TURN_HINT_KEEP_READ_ONLY, /只读探索工具/);
  assert.match(TASK_TURN_HINT_KEEP_READ_ONLY, /仍须用 roost_task start/);
});

test('027-4 工具描述 / 功能项 / 面板 / 文档同步为长任务按需语义', () => {
  assert.match(TASK_TOOL_DESCRIPTION, /后台长任务工具/);
  assert.match(TASK_TOOL_DESCRIPTION, /耗时较长/);
  assert.match(TASK_TOOL_DESCRIPTION, /直接自己做/);
  assert.match(TASK_TOOL_DESCRIPTION, /强制委派生效时主会话默认已无本机\/联网\/MCP 工具/, '034/047：描述同时给出强制委派语义，避免强制轮被旧文案误导');
  assert.match(TASK_TOOL_DESCRIPTION, /若开启保留只读工具，仅保留只读探索工具/, '047：描述区分保留只读工具的情况');
  assert.match(TASK_TOOL_DESCRIPTION, /一律用 roost_task 派给后台子会话/);
  for (const a of ['start', 'status', 'steer', 'cancel', 'resume', 'retry', 'accept', 'rework']) {
    assert.ok(TASK_TOOL_DESCRIPTION.includes(a), `描述保留 action ${a}`);
  }
  const def = featureDef('chatSubagent');
  assert.equal(def.default, true);
  assert.match(def.desc, /长任务|耗时多步/);
  assert.match(def.desc, /默认直接处理/);
  assert.match(def.desc, /强制委派/);
  assert.match(CLIENT_TS, /长任务才派子会话/);
  assert.match(CLIENT_TS, /高级：开启后收走主会话本机\/联网工具，默认关/);
  assert.match(README, /长任务 \/ 耗时多步交给后台子会话，主会话默认直接处理/);
  assert.match(MANUAL, /forceDelegate.*`false`/);
  assert.match(MANUAL, /_schema/);
  assert.equal(DEFAULTS.chat.subagent.forceDelegate, false);
  assert.deepEqual(DEFAULT_SUBAGENT_CFG, DEFAULTS.chat.subagent);
});
