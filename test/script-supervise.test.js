/**
 * 054 · C1b PR3 监督层：纯逻辑 T20–T25 + 接线源码断言 T30
 */

import { readClientSource } from './client-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { backoffOf, createScriptSupervisor, BACKOFF_MS } from '../src/ext-script-supervise.js';

/** 取 host.ts 里一个 `  function name(` 的整段（顶层缩进 2 空格闭合） */
function sliceFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `找不到 function ${name}(`);
  const end = src.indexOf('\n  }\n', start);
  assert.ok(end > start, `找不到 function ${name} 的结束`);
  return src.slice(start, end + 4);
}

test('T20 backoffOf 序列：1→1s / 2→2s / 3→4s / 4→8s / 5→16s / 6→30s / 7+→30s；非法值→1s', () => {
  assert.deepEqual(BACKOFF_MS, [1000, 2000, 4000, 8000, 16000, 30000]);
  assert.equal(backoffOf(1), 1000);
  assert.equal(backoffOf(2), 2000);
  assert.equal(backoffOf(3), 4000);
  assert.equal(backoffOf(4), 8000);
  assert.equal(backoffOf(5), 16000);
  assert.equal(backoffOf(6), 30000);
  assert.equal(backoffOf(7), 30000);
  assert.equal(backoffOf(99), 30000);
  assert.equal(backoffOf(0), 1000);
  assert.equal(backoffOf(-1), 1000);
  assert.equal(backoffOf('x'), 1000);
  assert.equal(backoffOf(undefined), 1000);
});

test('T21 noteCrash 三次：前两次不 disable，第三次调 1 次；第四次不再调（幂等）；nextWarmAt 每次前移', () => {
  const calls = [];
  const t = 1_000_000;
  const sup = createScriptSupervisor({ now: () => t, disable: (id, reason) => calls.push([id, reason]) });

  const s1 = sup.noteCrash('a');
  assert.equal(calls.length, 0, '第 1 次崩溃不触发停用');
  assert.equal(s1.crashStreak, 1);
  assert.equal(s1.nextWarmAt, t + 1000);

  const s2 = sup.noteCrash('a');
  assert.equal(calls.length, 0, '第 2 次崩溃不触发停用');
  assert.equal(s2.crashStreak, 2);
  assert.equal(s2.nextWarmAt, t + 2000);
  assert.ok(s2.nextWarmAt > s1.nextWarmAt, 'nextWarmAt 必须前移');

  const s3 = sup.noteCrash('a');
  assert.deepEqual(calls, [['a', 'crash']], '第 3 次崩溃触发 disable 1 次');
  assert.equal(s3.crashStreak, 3);
  assert.equal(s3.nextWarmAt, t + 4000);
  assert.ok(s3.nextWarmAt > s2.nextWarmAt, 'nextWarmAt 必须继续前移');

  const s4 = sup.noteCrash('a');
  assert.equal(calls.length, 1, '第 4 次崩溃不许再回调 disable（幂等）');
  assert.equal(s4.crashStreak, 4);
  assert.ok(s4.nextWarmAt > s3.nextWarmAt, '第 4 次 nextWarmAt 仍前移（8000ms）');
  assert.equal(sup.stateOf('a').disabledReason, 'crash');
});

test('T22 noteHang 三次：disable(id,hang)；crashStreak 不受影响（2 crash + 2 hang 不停用，第 3 个 hang 才停用）', () => {
  const calls = [];
  const t = 2_000_000;
  const sup = createScriptSupervisor({ now: () => t, disable: (id, reason) => calls.push([id, reason]) });

  sup.noteCrash('b');
  sup.noteCrash('b');
  assert.equal(calls.length, 0);
  const afterCrash = sup.stateOf('b');
  assert.equal(afterCrash.crashStreak, 2);
  assert.equal(afterCrash.nextWarmAt, t + 2000);

  const h1 = sup.noteHang('b');
  assert.equal(h1.hangStreak, 1);
  assert.equal(h1.crashStreak, 2, 'hang 不影响 crashStreak');
  assert.equal(h1.nextWarmAt, t + 2000, 'hang 不带退避：nextWarmAt 不动');

  const h2 = sup.noteHang('b');
  assert.equal(h2.hangStreak, 2);
  assert.equal(h2.crashStreak, 2);
  assert.equal(calls.length, 0, '2 crash + 2 hang 不得触发停用');

  const h3 = sup.noteHang('b');
  assert.equal(h3.hangStreak, 3);
  assert.equal(h3.crashStreak, 2, '第 3 个 hang 也不改动 crashStreak');
  assert.deepEqual(calls, [['b', 'hang']], '第 3 个 hang 触发 disable(id,hang) 一次');
  assert.equal(h3.nextWarmAt, t + 2000, 'hang 全程不动 nextWarmAt');
  assert.equal(sup.stateOf('b').disabledReason, 'hang');
});

test('T23 noteOk 清零两个计数与 nextWarmAt；之后 canWarm.ok === true', () => {
  const t = 3_000_000;
  const sup = createScriptSupervisor({ now: () => t });
  sup.noteCrash('c');
  sup.noteHang('c');
  assert.equal(sup.canWarm('c').ok, false, '退避窗口内不可预热');
  sup.noteOk('c');
  assert.deepEqual(sup.stateOf('c'), { crashStreak: 0, hangStreak: 0, nextWarmAt: 0, disabledReason: '' });
  assert.equal(sup.canWarm('c').ok, true);
});

test('T24 canWarm 在退避窗口内 ok:false 且 waitMs>0，注入 now 越过窗口后 ok', () => {
  let t = 4_000_000;
  const sup = createScriptSupervisor({ now: () => t });
  sup.noteCrash('d');
  const g1 = sup.canWarm('d');
  assert.equal(g1.ok, false);
  assert.ok(g1.waitMs > 0 && g1.waitMs <= 1000, `waitMs 应为剩余退避（实际 ${g1.waitMs}）`);
  t += 999;
  assert.equal(sup.canWarm('d').ok, false, '窗口内最后一毫秒仍不可预热');
  t += 2;
  const g2 = sup.canWarm('d');
  assert.equal(g2.ok, true);
  assert.equal(g2.waitMs, 0);
});

test('T25 isDisabled 为真时 canWarm 返 disabled（即使 crashStreak 为 0）；reset 不影响 isDisabled', () => {
  let off = true;
  const sup = createScriptSupervisor({ isDisabled: () => off });
  const g = sup.canWarm('e');
  assert.equal(g.ok, false);
  assert.equal(g.reason, 'disabled');
  assert.equal(g.waitMs, 0);
  assert.equal(sup.stateOf('e').crashStreak, 0);
  sup.reset('e');
  assert.equal(sup.canWarm('e').reason, 'disabled', 'reset 不改配置读：isDisabled 仍为真');
  off = false;
  assert.equal(sup.canWarm('e').ok, true, '配置清掉停用后 canWarm 立刻放行');
});

test('T30 接线源码断言（切片）：四处判据 / 重试路由 / 面板 / 新文件无 undefined 三元', () => {
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const client = readClientSource('client-src/client.ts');
  const sup = readFileSync(new URL('../ts-src/ext-script-supervise.ts', import.meta.url), 'utf8');

  assert.ok(host.includes('setWorkerCrashHandler('), 'host.ts 必须注册 setWorkerCrashHandler(');

  const inst = sliceFn(host, 'installedScripts');
  assert.ok(inst.includes('disabled === true'), 'installedScripts 必须过滤 disabled');
  assert.ok(inst.includes('filter('), 'installedScripts 过滤结果必须进清单');

  const fp = sliceFn(host, 'scriptsFingerprint');
  assert.ok(fp.includes('disabled'), 'scriptsFingerprint 必须把 disabled 状态拼进指纹');
  assert.ok(fp.includes('d:'), 'scriptsFingerprint 的 disabled 段必须是 |d:<ids>');

  const so = sliceFn(host, 'scriptOf');
  assert.ok(so.includes('disabled === true') && so.includes('return null'), 'scriptOf 遇 disabled 必须返回 null');

  assert.ok(host.includes("route('/scripts/retry'"), 'host.ts 必须有 POST /scripts/retry 路由');
  assert.ok(host.includes('scriptSupervisor.noteOk('), '必须存在 scriptSupervisor.noteOk( 清零调用');
  assert.ok(host.includes('function noteScriptOk('), '脚本调用点应走 noteScriptOk helper');
  const noteCalls = host.split('noteScriptOk(run, s.id)').length - 1;
  assert.ok(noteCalls >= 3, `3 个脚本调用点都要 noteOk（实际 ${noteCalls} 处）`);
  assert.ok(host.includes('scriptHealth:'), '/status 必须带 scriptHealth');

  assert.ok(client.includes("post('/scripts/retry'"), 'client.ts 必须调用 post(/scripts/retry)');
  assert.ok(client.includes('x.disabled'), 'client.ts 脚本行必须按 x.disabled 渲染');

  const KEY_TERNARY_UNDEFINED = /^\s*(?:'[^']*'|"[^"]*"|[A-Za-z_$][\w$]*)\s*:\s*[^,]*\?[^,]*:\s*undefined\s*,?\s*$/;
  const bad = sup.split(/\r?\n/).filter((line) => KEY_TERNARY_UNDEFINED.test(line));
  assert.deepEqual(bad, [], `新 ts-src 文件不许出现「键: cond ? a : undefined」：${bad.join(' | ')}`);
});

/** 剥掉块注释与行注释（保留换行），跳过字符串与转义——防「写进注释也算」 */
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

/** T31 专用切片：从 `function name(` 到下一个顶层（2 空格缩进）`function ` 或 `/**` 之前 */
function sliceTopFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `找不到 function ${name}(`);
  const lineEnd = src.indexOf('\n', start);
  assert.ok(lineEnd > start, `找不到 function ${name} 的首行结尾`);
  const rest = src.slice(lineEnd + 1);
  const m = /\n  (?:function |\/\*\*)/.exec(rest);
  const end = m ? lineEnd + 1 + m.index : src.length;
  return src.slice(start, end);
}

test('T31 监督层接线切片：退避关卡 / warmScript 双层 / disable 进程内生效 / retry 清计数', () => {
  const raw = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const host = stripComments(raw);

  // 1) scheduleScriptWarm：canWarm 关卡必须在 warming.add( 之前（退避关卡先于开始预热）
  const sched = sliceTopFn(host, 'scheduleScriptWarm');
  assert.ok(sched.includes('warming.add('), 'scheduleScriptWarm 切片必须包含 warming.add(（切错段会在此显性失败）');
  const gateAt = sched.indexOf('scriptSupervisor.canWarm(');
  assert.ok(gateAt >= 0, 'scheduleScriptWarm 必须调 scriptSupervisor.canWarm(（退避关卡）');
  const addAt = sched.indexOf('warming.add(');
  assert.ok(gateAt < addAt, `canWarm( 必须在 warming.add( 之前（实际 ${gateAt} vs ${addAt}）`);

  // 2) warmScript：双层防线
  const warm = sliceTopFn(host, 'warmScript');
  assert.ok(warm.includes('scriptSupervisor.canWarm('), 'warmScript 必须保留 scriptSupervisor.canWarm(（双层防线）');

  // 3) disable 段：cfg 必须重新赋值（写盘成功但进程内不生效 = 静默失效）
  const disStart = host.indexOf('createScriptSupervisor({');
  assert.ok(disStart >= 0, '找不到 createScriptSupervisor({');
  const disEnd = host.indexOf('setWorkerCrashHandler(', disStart);
  assert.ok(disEnd > disStart, '找不到 setWorkerCrashHandler( 作为 disable 段终点');
  const dis = host.slice(disStart, disEnd);
  const assignAt = dis.indexOf('cfg = patchConfig(');
  assert.ok(assignAt >= 0, 'disable 段必须含 cfg = patchConfig(（停用必须在进程内生效）');
  const tryAt = dis.indexOf('try {');
  assert.ok(tryAt >= 0 && tryAt < assignAt, 'cfg = patchConfig( 必须在 try { 之后');
  const bare = dis.split(/\r?\n/).filter((line) => /^\s*patchConfig\(/.test(line));
  assert.deepEqual(bare, [], `disable 段不许出现无赋值的 patchConfig(：${bare.join(' | ')}`);

  // 4) /scripts/retry 段：reset + force: true（重试不被 30 s 失败窗口吞掉）
  const retryStart = host.indexOf("route('/scripts/retry'");
  assert.ok(retryStart >= 0, '找不到 route(/scripts/retry)');
  const retryTail = host.slice(retryStart + 1);
  const stop = /\n\s*route\(|\}\),/.exec(retryTail);
  assert.ok(stop, '找不到 /scripts/retry 段终点');
  const retry = host.slice(retryStart, retryStart + 1 + stop.index);
  assert.ok(retry.includes('scriptSupervisor.reset('), '/scripts/retry 必须调 scriptSupervisor.reset(');
  assert.ok(retry.includes('force: true'), '/scripts/retry 必须传 force: true（跳过 30 s 失败窗口）');
});

test('T32 ids() 返回有记账的 id：崩溃后出现、reset 删除、noteOk 不清 id', () => {
  const sup = createScriptSupervisor({ now: () => 1_000 });
  assert.deepEqual(sup.ids(), [], '初始应为空');
  sup.noteCrash('a');
  sup.noteHang('b');
  assert.deepEqual(sup.ids().sort(), ['a', 'b'], '记账后的 id 必须出现');
  sup.noteOk('a');
  assert.deepEqual(sup.ids().sort(), ['a', 'b'], 'noteOk 只清计数，不删 id');
  assert.equal(sup.stateOf('a').crashStreak, 0);
  sup.reset('a');
  assert.deepEqual(sup.ids(), ['b'], 'reset 才删 id');
});

test('T33 scriptHealth 并集接线切片：perScript ∪ supervisor.ids() 且用 Set 去重', () => {
  const raw = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const host = stripComments(raw);
  const supRaw = readFileSync(new URL('../ts-src/ext-script-supervise.ts', import.meta.url), 'utf8');

  const start = host.indexOf('scriptHealth: safe(');
  assert.ok(start >= 0, '找不到 scriptHealth: safe(');
  const endMark = host.indexOf('}, null),', start);
  assert.ok(endMark > start, '找不到 scriptHealth 段终点 }, null),');
  const seg = host.slice(start, endMark + '}, null),'.length);
  assert.ok(seg.includes('scriptSupervisor.ids()'), 'scriptHealth 段必须含 scriptSupervisor.ids()');
  assert.ok(seg.includes('new Set('), 'scriptHealth 段必须含 new Set(（并集去重，不是数组拼接）');
  // 反向：不许直接把数组拼接当并集遍历（必须是 `new Set([...])`）；
  // 正则锚在 `of` / `=` 之后——否则会把正确的 `new Set([...])` 本体也误判命中
  const NO_SET = /(?:of|=)\s*\[\.\.\.Object\.keys\(per\),\s*\.\.\.scriptSupervisor\.ids\(\)\]/;
  assert.equal(NO_SET.test(seg), false, 'scriptHealth 段不许出现不带 Set 的数组拼接并集');
  assert.ok(seg.includes('disabled: per[id]?.disabled === true'), '停用判据仍读配置 per[id]?.disabled');
  assert.equal(host.includes('backoffOf'), false, 'host.ts 不许再出现 backoffOf（未用导入必须删净）');

  const retLine = stripComments(supRaw).split(/\r?\n/).find((line) => /^\s*return \{\s*stateOf\b/.test(line));
  assert.ok(retLine, '找不到 return { stateOf（导出 return 行）');
  assert.ok(retLine.includes('ids'), 'ext-script-supervise.ts 的 return { 行必须导出 ids');
});
