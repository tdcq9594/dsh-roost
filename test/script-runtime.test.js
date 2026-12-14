/**
 * 053b · C1b PR2：脚本执行形态判定 / 配置存活 / 源码红线（T16–T18）
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveScriptRuntime, SCRIPT_RUNTIMES } from '../src/ext-script-perms.js';
import { DEFAULTS, loadConfig, patchConfig, publicConfig } from '../src/config.js';

test('T16 resolveScriptRuntime 三档 + 反例：scripts.runtime 绝不当运行时兜底', () => {
  assert.deepEqual([...SCRIPT_RUNTIMES].slice().sort(), ['inprocess', 'worker']);
  assert.equal(DEFAULTS.scripts.runtime, 'worker', '默认安装形态是 worker（只用于安装那一刻）');

  /** 1) perScript 优先 */
  assert.equal(resolveScriptRuntime({ runtime: 'worker' }, 'inprocess'), 'worker');
  assert.equal(resolveScriptRuntime({ runtime: 'inprocess' }, 'worker'), 'inprocess');
  /** 2) sourceRuntime 次之 */
  assert.equal(resolveScriptRuntime(undefined, 'worker'), 'worker');
  assert.equal(resolveScriptRuntime({}, 'inprocess'), 'inprocess');
  /** 3) 两者都缺 → inprocess（即使 scripts.runtime === 'worker'） */
  assert.equal(
    resolveScriptRuntime(DEFAULTS.scripts.perScript['legacy'], undefined),
    'inprocess',
    '存量脚本（perScript 空 + source 无 runtime）必须回落 inprocess',
  );
  /** 非法值一律回落 */
  assert.equal(resolveScriptRuntime({ runtime: 'mcp' }, 'worker'), 'worker');
  assert.equal(resolveScriptRuntime({ runtime: 1 }, undefined), 'inprocess');
  assert.equal(resolveScriptRuntime({ runtime: '' }, ''), 'inprocess');
  assert.equal(resolveScriptRuntime(null, null), 'inprocess');
});

test('T17 配置存活与深合并：perScript 动态条目不被 pruneTo 裁掉，patch 不冲兄弟键', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-script-runtime-cfg-'));
  const prev = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  try {
    const fresh = loadConfig();
    assert.equal(fresh.scripts.enabled, true);
    assert.equal(fresh.scripts.runtime, 'worker');
    assert.deepEqual(fresh.scripts.perScript, {});
    assert.equal(fresh.scripts.limits.memMb, 96);
    assert.equal(fresh.scripts.limits.contextMs, 2000);
    assert.equal(fresh.scripts.limits.actionMs, 30000);
    assert.equal(fresh.scripts.limits.heartbeatMs, 6000);
    assert.equal(fresh.scripts.limits.maxQueue, 4);

    const saved = patchConfig({ scripts: { perScript: { a: { runtime: 'worker' } } } });
    assert.equal(saved.scripts.enabled, true, '深合并：enabled 不能被冲掉');
    assert.equal(saved.scripts.runtime, 'worker', '深合并：runtime 不能被冲掉');
    assert.equal(saved.scripts.limits.memMb, 96, '深合并：limits 不能被冲掉');
    assert.equal(saved.scripts.perScript.a.runtime, 'worker');

    const shown = publicConfig(loadConfig());
    assert.equal(shown.scripts.perScript.a.runtime, 'worker', 'perScript 动态条目必须活过 pruneTo');
    assert.equal(shown.scripts.limits.contextMs, 2000);
  } finally {
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

test('T18 源码文本红线：安装写 runtime / 列表带形态 / 预取用 lastUserText / 六个调用点都传 runtime', () => {
  const market = readFileSync(new URL('../ts-src/ext-market.ts', import.meta.url), 'utf8');
  const installStart = market.indexOf('async function installScriptInner(');
  assert.ok(installStart >= 0, '必须找得到 installScriptInner');
  const installEnd = market.indexOf('function removeScript(', installStart);
  assert.ok(installEnd > installStart, '必须找得到 installScriptInner 的结尾');
  const installSrc = market.slice(installStart, installEnd);
  assert.ok(installSrc.includes('runtime:'), 'installScriptInner 的 source 必须落 runtime');

  const listStart = market.indexOf('function listScripts(');
  assert.ok(listStart >= 0, '必须找得到 listScripts');
  const listEnd = market.indexOf('async function installWithBusyRetry(', listStart);
  assert.ok(listEnd > listStart, '必须找得到 listScripts 的结尾');
  const listSrc = market.slice(listStart, listEnd);
  assert.ok(listSrc.includes('resolveScriptRuntime('), 'listScripts 必须带 resolveScriptRuntime(');

  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const prefStart = host.indexOf('function prefetchScriptContext(');
  assert.ok(prefStart >= 0, 'host.ts 必须有 prefetchScriptContext');
  const prefEnd = host.indexOf('\n  }', prefStart);
  const prefSrc = host.slice(prefStart, prefEnd);
  assert.ok(prefSrc.includes('scriptListCache?.list'), '预取必须直读 scriptListCache.list，不调 installedScripts');
  assert.equal(prefSrc.includes('installedScripts('), false, '预取不许调 installedScripts');
  assert.ok(prefSrc.includes('prefetchInProcessContext('), '预取必须调 prefetchInProcessContext');

  const inboundStart = host.indexOf('noteUserText(rid, payload?.text)');
  assert.ok(inboundStart >= 0, 'onInbound 必须走 rid + noteUserText');
  const inboundSrc = host.slice(inboundStart, inboundStart + 600);
  assert.ok(inboundSrc.includes('lastUserText.get(String(rid'), '预取文本必须取 lastUserText');
  assert.ok(inboundSrc.includes('prefetchScriptContext(String(rid), lastText)'), '预取必须传 lastText');
  assert.equal(/prefetchScriptContext\([^)]*payload\.text/.test(host), false, '预取不许直接用 payload.text');

  /** 六个 runInProcessAction 调用点：逐段切片，每段都必须带 runtime: */
  const marks = [];
  let from = 0;
  for (;;) {
    const i = host.indexOf('runInProcessAction({', from);
    if (i < 0) break;
    marks.push(i);
    from = i + 1;
  }
  assert.equal(marks.length, 6, `host.ts 应有 6 个 runInProcessAction 调用点（实际 ${marks.length}）`);
  for (let i = 0; i < marks.length; i++) {
    const seg = host.slice(marks[i], i + 1 < marks.length ? marks[i + 1] : marks[i] + 2500);
    assert.ok(seg.includes('runtime:'), `第 ${i + 1} 个 runInProcessAction 调用点缺 runtime`);
  }
  const scriptSites = marks.filter((i) => host.slice(i, i + 2500).includes('scriptHostOf(s.id)'));
  assert.equal(scriptSites.length, 3, '三个脚本调用点必须走 scriptHostOf');
  for (const i of scriptSites) {
    const seg = host.slice(i, i + 2500);
    assert.ok(seg.includes('runtime: scriptRuntimeOf(s)'), '脚本调用点必须传 scriptRuntimeOf(s)');
  }
});
