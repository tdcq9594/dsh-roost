// 171 · 工具定义折叠 B3（savedTokens 估算 / 状态 / host 日志 / 面板卡 / 文档守护）
import { readClientSource } from './client-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as TL from '../src/tool-loader.js';
import { DEFAULTS } from '../src/config.js';

const TS_DIR = new URL('../ts-src/', import.meta.url);
const readTs = (name) => readFileSync(new URL(name, TS_DIR), 'utf8');
const ROOT = new URL('../', import.meta.url);
const readRoot = (name) => readFileSync(new URL(name, ROOT), 'utf8');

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

const ALL_GROUPS = TL.TOOL_LOADER_GROUPS.map((g) => g.id);
const TOTAL = TL.estimateSavedTokens([]);

test('S1 estimateSavedTokens：覆盖全部 40 个 deferred、按已加载组递减、纯函数不改入参', () => {
  assert.equal(TL.TOOL_LOADER_MANIFEST.deferred.length, 40);
  for (const n of TL.TOOL_LOADER_MANIFEST.deferred) {
    assert.ok(Number.isFinite(TL.TOOL_LOADER_TOKEN_ESTIMATES[n]) && TL.TOOL_LOADER_TOKEN_ESTIMATES[n] > 0, `${n} 缺估算`);
  }
  assert.ok(TOTAL > 4000 && TOTAL < 7000, `deferred 总量应在合理区间（实际 ${TOTAL}）`);
  const subSum = ['subscription_records', 'subscription_cancel', 'subscription_deduplicate']
    .reduce((a, n) => a + TL.TOOL_LOADER_TOKEN_ESTIMATES[n], 0);
  assert.equal(TL.estimateSavedTokens(['subscribe']), TOTAL - subSum);
  assert.equal(TL.estimateSavedTokens(ALL_GROUPS), 0);
  assert.equal(TL.estimateSavedTokens(['subscribe', 'subscribe']), TOTAL - subSum, '重复组幂等');
  assert.equal(TL.estimateSavedTokens(['nope']), TOTAL, '未知组忽略');
  const input = ['group'];
  TL.estimateSavedTokens(input);
  assert.deepEqual(input, ['group'], '不得修改入参数组');
  const custom = TL.estimateSavedTokens([], { estimates: { ...TL.TOOL_LOADER_TOKEN_ESTIMATES, qq_group_info: 1000 } });
  assert.equal(custom, TOTAL - TL.TOOL_LOADER_TOKEN_ESTIMATES.qq_group_info + 1000);
});

test('S2 estimateToolTokens：对齐 160 口径 ceil((chars+nonAscii)/4)，对真实定义给出正数', () => {
  const def = { name: 'x', description: '中文abc', parameters: {} };
  const text = JSON.stringify({ name: def.name, description: def.description, parameters: def.parameters });
  const chars = [...text].length;
  let nonAscii = 0;
  for (const ch of text) if (ch.codePointAt(0) > 127) nonAscii += 1;
  assert.equal(TL.estimateToolTokens(def), Math.ceil((chars + nonAscii) / 4));
  assert.equal(TL.estimateToolTokens(null), 0);
  assert.equal(TL.estimateToolTokens({}), 0);
  assert.ok(TL.TOOL_LOADER_TOKEN_ESTIMATES.qq_send >= 200);
  assert.ok(TL.TOOL_LOADER_TOKEN_ESTIMATES.qq_search >= 400);
  assert.equal(typeof TL.TOOL_LOADER_TOKEN_ESTIMATES.bg_list, 'number');
  assert.equal(typeof TL.TOOL_LOADER_TOKEN_ESTIMATES.qq_menu, 'number');
  assert.equal(typeof TL.TOOL_LOADER_TOKEN_ESTIMATES.memory_review, 'number');
  assert.equal(typeof TL.TOOL_LOADER_TOKEN_ESTIMATES.roost_task, 'number');
});

test('S3 loader.status()：返回 {enabled,resident,deferred,loadedGroups,savedTokens} 且随加载/回收更新', async () => {
  let now = 1_800_000_000_000;
  const loader = TL.createToolLoader({ enabled: true, now: () => now });
  loader.stash('subscription_records', { name: 'subscription_records', execute: async () => ({ ok: true }) });
  loader.stash('subscription_cancel', { name: 'subscription_cancel', execute: async () => ({ ok: true }) });
  loader.stash('subscription_deduplicate', { name: 'subscription_deduplicate', execute: async () => ({ ok: true }) });
  const s0 = loader.status();
  assert.deepEqual(Object.keys(s0).sort(), ['deferred', 'enabled', 'loadedGroups', 'resident', 'savedTokens']);
  assert.equal(s0.enabled, true);
  assert.equal(s0.resident, 8);
  assert.equal(s0.deferred, 40);
  assert.deepEqual(s0.loadedGroups, []);
  assert.equal(s0.savedTokens, TOTAL);
  const registered = [];
  const ctx = { register(t) { registered.push(t.name); return () => {}; } };
  loader.bumpTurn('r', 'u');
  const r = await loader.loadGroups({ groups: ['subscribe'], ctx, policy: { bucket: 'owner', mode: 'all' } });
  assert.equal(r.ok, true, r.message);
  const s1 = loader.status();
  assert.deepEqual(s1.loadedGroups, ['subscribe']);
  const subSum = TL.estimateSavedTokens([]) - TL.estimateSavedTokens(['subscribe']);
  assert.equal(s1.savedTokens, TOTAL - subSum);
  assert.deepEqual(loader.allLoadedGroups(), ['subscribe']);
  loader.dispose();
  const s2 = loader.status();
  assert.deepEqual(s2.loadedGroups, []);
  assert.equal(s2.savedTokens, TOTAL, '回收后回到初始节省估算');
});

test('S4 loader onEvent：加载/回收各发一次事件，带 groups/tools/status/released；未传回调不炸', async () => {
  const events = [];
  const loader = TL.createToolLoader({
    enabled: true,
    onEvent: (e) => events.push(e),
  });
  for (const n of ['qq_who', 'qq_search', 'qq_set_reminder', 'qq_close_reminder', 'qq_post_thread']) {
    loader.stash(n, { name: n, execute: async () => ({ ok: true }) });
  }
  const ctx = { register() { return () => {}; } };
  loader.bumpTurn('r', 'u');
  const r = await loader.loadGroups({ groups: ['qq-extra'], ctx, policy: { bucket: 'owner', mode: 'all' } });
  assert.equal(r.ok, true, r.message);
  loader.dispose();
  const loaded = events.find((e) => e.type === 'loaded');
  assert.ok(loaded, '应有 loaded 事件');
  assert.deepEqual(loaded.groups, ['qq-extra']);
  assert.equal(loaded.tools.length, 5);
  assert.ok(loaded.tools.includes('qq_search') && loaded.tools.includes('qq_who'));
  assert.equal(loaded.status.loadedGroups.includes('qq-extra'), true);
  const disposed = events.find((e) => e.type === 'disposed');
  assert.ok(disposed, '应有 disposed 事件');
  assert.equal(disposed.released, 5);
  // 未传 onEvent 的默认路径不抛
  const plain = TL.createToolLoader({});
  plain.dispose();
});

test('S5 host 日志与 /status additive：创建/加载/回收 log.info，状态路由加 toolLoader 且默认 {enabled:false}，不新增路由', () => {
  const host = stripComments(readTs('host.ts'));
  assert.match(host, /activeToolLoaders/);
  assert.match(host, /const toolLoaderStatus\s*=\s*\(\)\s*=>/);
  assert.match(host, /if\s*\(!on\)\s*return\s*\{\s*enabled:\s*false\s*\}/);
  // U64：统计改用按配置的实例 manifest（legacy 与旧常量逐字段相等；aggregate 为 42/2 名）
  assert.match(host, /manifest\.always\.length/);
  assert.match(host, /manifest\.deferred\.length/);
  assert.match(host, /manifestForCfg\(cfg\)/);
  assert.match(host, /estimateSavedTokens\(/);
  assert.match(host, /toolLoader:\s*safe\('toolLoader',\s*\(\)\s*=>\s*toolLoaderStatus\(\),\s*\{\s*enabled:\s*false\s*\}\)/);
  // 日志三处
  assert.match(host, /log\.info\(`工具折叠已启用：常驻 \$\{st0\.resident\} 个 \+ load_tools，延迟 \$\{st0\.deferred\} 个/);
  assert.match(host, /onEvent:\s*\(ev\)\s*=>/);
  assert.match(host, /ev\??\.type === 'loaded'/);
  assert.match(host, /ev\??\.type === 'disposed'/);
  assert.match(host, /工具折叠：加载组/);
  assert.match(host, /工具折叠：回收/);
  // 后台工具 deny 进入 loader 复核策略
  assert.match(host, /bgDeny/);
  const policyIdx = host.indexOf('const forced = [...forcedDenyTools(cfg, store, null)');
  assert.ok(policyIdx > 0);
  assert.match(host.slice(policyIdx, policyIdx + 260), /bgDeny/);
  // 不新增路由（dry-run 仍 287 由门禁核）
  assert.ok(!/route\(\s*['"]\/tool-loader/.test(host));
});

test('S6 面板卡源码断言：能力页「工具定义折叠」开关/上限/状态、saveCfg 既有路径、默认关说明', () => {
  const client = stripComments(readClientSource('client-src/client.ts'));
  assert.match(client, /工具定义折叠/);
  assert.match(client, /开启后需模型支持延迟工具，否则退回全量/);
  assert.match(client, /config\?\.chat\?\.toolLoader/);
  assert.match(client, /saveCfg\(\{\s*chat:\s*\{\s*\.\.\.\(config\?\.chat \|\| \{\}\),\s*toolLoader:/);
  assert.match(client, /maxGroups.*min.*'1'.*max.*'8'|maxGroups[\s\S]{0,300}max:\s*'8'/);
  assert.match(client, /ttlTurns[\s\S]{0,300}max:\s*'20'/);
  assert.match(client, /ttlMinutes[\s\S]{0,300}max:\s*'120'/);
  assert.match(client, /常驻.*延迟/);
  assert.match(client, /当前已加载组/);
  assert.match(client, /savedTokens/);
  assert.match(client, /toolLoader:\s*st\?\.toolLoader/, '主组件把 /status 的 toolLoader 传给能力页');
  assert.ok(!/get\('\/tool-loader/.test(client) && !/post\('\/tool-loader/.test(client), '不新增 HTTP 路由调用');
});

test('S7 文档守护：USER-MANUAL 有新小节且覆盖口径（默认关/常驻/组/加载/上限/模型/权限/真机边界）', () => {
  const doc = readRoot('docs/USER-MANUAL.md');
  assert.match(doc, /## 工具定义折叠（默认关）/);
  const i = doc.indexOf('## 工具定义折叠（默认关）');
  const next = doc.indexOf('\n## ', i + 10);
  const sec = doc.slice(i, next > 0 ? next : i + 6000);
  for (const kw of [
    '默认关', '常驻', 'qq_send', 'qq_close', 'qq_send_file', 'qq_retract', 'chat_look',
    'memory_search', 'memory_note', 'roost_task', 'memory_review', '48', '9', 'load_tools', '3 轮', '5 分钟', '最多 3 组',
    'DeepSeek', 'addition-only', '退回全量', 'noTools', '群成员', 'B0', '真机', 'mcp__',
  ]) {
    assert.ok(sec.includes(kw), `手册折叠小节缺关键词：${kw}`);
  }
  assert.match(sec, /background|后台任务/);
  assert.match(sec, /菜单|资料/);
});

test('S8 README 简要提及 + 配置默认/归一化不变', () => {
  const readme = readRoot('README.md');
  assert.ok(readme.includes('工具定义折叠') || readme.includes('工具定义折叠（默认关）'));
  assert.match(readme, /USER-MANUAL\.md#/);
  assert.deepEqual(DEFAULTS.chat.toolLoader, { enabled: false, maxGroups: 3, ttlTurns: 3, ttlMinutes: 5 });
  assert.equal(DEFAULTS.chat.toolLoader.enabled, false);
});
