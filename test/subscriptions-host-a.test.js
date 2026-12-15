// 061 · 订阅中心 S2a 宿主接线（源码切片断言，剥注释；锚点找不到显性 fail）
//
// H1–H4：hub 创建位置与 onSave、两条只读路由、send 场景映射与 canDeliver、
// 文件路径唯一出口 + subscriptions.ts 仍零 IO。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const TS_DIR = new URL('../ts-src/', import.meta.url);
const readTs = (name) => readFileSync(new URL(name, TS_DIR), 'utf8');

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

const host = stripComments(readTs('host.ts'));

test('H1 host.ts 建 hub：onSave 调 subscriptionStore.write，且位置在 const sendOut = 之后', () => {
  const hubCall = sliceCall(host, 'createSubscriptionHub', 0);
  assert.match(
    hubCall,
    /onSave\s*:\s*\([^)]*\)\s*=>\s*\{[^}]*subscriptionStore\.write\(/s,
    'hub 的 onSave 必须调到 subscriptionStore.write(',
  );
  const storeIdx = host.indexOf('createSubscriptionStore(');
  const hubIdx = host.indexOf('createSubscriptionHub(');
  assert.ok(storeIdx >= 0, '找不到 createSubscriptionStore(');
  assert.ok(storeIdx < hubIdx, 'store 必须在 hub 之前建好');
  assert.match(
    host.slice(storeIdx, hubIdx),
    /dirOf\s*:\s*dataDir/,
    'store 必须注入 dirOf: dataDir（per-bot 数据目录）',
  );
  const sendOutIdx = host.indexOf('const sendOut =');
  assert.ok(sendOutIdx >= 0, '找不到 const sendOut =');
  assert.ok(hubIdx >= 0, '找不到 createSubscriptionHub(');
  assert.ok(hubIdx > sendOutIdx, 'hub 创建必须在 const sendOut = 之后');
});

test('H2 host.ts 注册 /subscriptions/board 与 /subscriptions/targets，切片各含对应视图调用', () => {
  const bIdx = host.indexOf("route('/subscriptions/board'");
  const tIdx = host.indexOf("route('/subscriptions/targets'");
  assert.ok(bIdx >= 0, '找不到 route(\'/subscriptions/board\'');
  assert.ok(tIdx >= 0, '找不到 route(\'/subscriptions/targets\'');
  const endIdx = host.indexOf("route('/asr/recent'", tIdx);
  assert.ok(endIdx > tIdx, '找不到 /subscriptions/targets 之后的 /asr/recent 锚点');
  const boardSlice = host.slice(bIdx, tIdx);
  const targetsSlice = host.slice(tIdx, endIdx);
  assert.match(boardSlice, /boardView\(/, '/subscriptions/board 必须调 boardView(');
  assert.match(targetsSlice, /targetsView\(/, '/subscriptions/targets 必须调 targetsView(');
  assert.match(boardSlice, /req\.method\s*!==\s*'GET'/, 'board 必须只认 GET');
  assert.match(targetsSlice, /req\.method\s*!==\s*'GET'/, 'targets 必须只认 GET');
});

test('H3 hub 的 send 映射含 c2c/group/guild；canDeliver 含 masterOff()', () => {
  const hubCall = sliceCall(host, 'createSubscriptionHub', 0);
  for (const scene of ['c2c', 'group', 'guild']) {
    assert.ok(hubCall.includes(`'${scene}'`), `send 映射必须含 ${scene}`);
  }
  const canDeliver = hubCall.match(/canDeliver\s*:[^,\n]+/);
  assert.ok(canDeliver, '找不到 canDeliver 配置');
  assert.match(canDeliver[0], /masterOff\(\)/, 'canDeliver 必须含 masterOff()');
  assert.match(hubCall, /sendOut\(/, 'send 必须复用 sendOut 外发链路');
});

test('H4 反向护栏：文件路径只经 store 常量；subscriptions.ts 仍零 IO', () => {
  const files = readdirSync(TS_DIR).filter((f) => f.endsWith('.ts'));
  const names = ['subscriptions.json', 'subscription-dispatch.json', 'subscription-reports.json'];
  const bad = [];
  for (const f of files) {
    const src = readFileSync(new URL(f, TS_DIR), 'utf8');
    if (f !== 'subscriptions-store.ts') {
      for (const n of names) {
        if (src.includes(`'${n}'`) || src.includes(`"${n}"`)) bad.push(`${f}: 硬编码文件名 ${n}`);
      }
    }
    if (/join\(\s*dataDir\(\s*\)\s*,\s*['"](?:subscriptions|subscription-dispatch|subscription-reports)\.json['"]/.test(src)) {
      bad.push(`${f}: join(dataDir(), 'subscriptions…') 硬编码`);
    }
  }
  assert.deepEqual(bad, [], `文件路径只能走 subscriptions-store.ts 常量：${bad.join(' | ')}`);

  const store = readFileSync(new URL('subscriptions-store.ts', TS_DIR), 'utf8');
  for (const n of names) assert.ok(store.includes(`'${n}'`), `正向对照：store 必须导出 ${n}`);

  const core = readFileSync(new URL('subscriptions.ts', TS_DIR), 'utf8');
  assert.equal(core.includes('node:fs'), false, 'subscriptions.ts 必须零 IO（不得 import node:fs）');
  assert.equal(core.includes('process.env'), false, 'subscriptions.ts 必须零 IO（不得读 process.env）');
});
