/**
 * 058 · C2 per-bot 阶段 A：dataDir(botId?) + activeBotId + sharedDir() + DSH_ROOST_BOT
 *
 * T1–T4：运行时行为（临时目录 + env 还原，不碰真实 ~/.dsh）
 * T5–T8：源码切片 / 反向护栏
 * T9：默认零变化（未设 DSH_ROOST_BOT 时逐字老路径）
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as configMod from '../src/config.js';

const { dataDir } = configMod;
/** 058 新增导出：基线（3765c44）没有，逐个用例内取——修前必红才能逐条显形 */
const newExports = () => {
  const { sharedDir, setActiveBotId, currentBotId, safeSeg } = configMod;
  assert.equal(typeof sharedDir, 'function', 'config.js 必须导出 sharedDir()');
  assert.equal(typeof setActiveBotId, 'function', 'config.js 必须导出 setActiveBotId()');
  assert.equal(typeof currentBotId, 'function', 'config.js 必须导出 currentBotId()');
  assert.equal(typeof safeSeg, 'function', 'config.js 必须导出 safeSeg()');
  return { sharedDir, setActiveBotId, currentBotId, safeSeg };
};

/** 建一个临时 DSH_ROOST_DATA 根，并还原 env / activeBotId */
function withTempRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-roost-058-'));
  const prevData = process.env.DSH_ROOST_DATA;
  const prevBot = process.env.DSH_ROOST_BOT;
  delete process.env.DSH_ROOST_BOT;
  process.env.DSH_ROOST_DATA = root;
  if (typeof configMod.setActiveBotId === 'function') configMod.setActiveBotId('');
  try {
    return fn(root);
  } finally {
    if (typeof configMod.setActiveBotId === 'function') configMod.setActiveBotId('');
    if (prevData === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prevData;
    if (prevBot === undefined) delete process.env.DSH_ROOST_BOT;
    else process.env.DSH_ROOST_BOT = prevBot;
    rmSync(root, { recursive: true, force: true });
  }
}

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

const TS_DIR = new URL('../ts-src/', import.meta.url);
const readTs = (name) => readFileSync(new URL(name, TS_DIR), 'utf8');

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
  let quote = null;
  let i = open;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) { i++; break; }
    }
  }
  assert.equal(depth, 0, `${name}( 括号未闭合`);
  return src.slice(idx, i);
}

test('T1 默认（未设 botId）：dataDir() 与 sharedDir() 都等于 DSH_ROOST_DATA', () => {
  const { sharedDir, currentBotId } = newExports();
  withTempRoot((root) => {
    assert.equal(dataDir(), root);
    assert.equal(sharedDir(), root);
    assert.equal(currentBotId(), '');
  });
});

test('T2 setActiveBotId(q1x2)：dataDir() 落 bots/q1x2 且自动建目录，sharedDir() 仍是根', () => {
  const { sharedDir, setActiveBotId, currentBotId } = newExports();
  withTempRoot((root) => {
    setActiveBotId('q1x2');
    const d = dataDir();
    assert.equal(d, join(root, 'bots', 'q1x2'));
    assert.equal(existsSync(d), true, 'dataDir() 必须自动建目录');
    assert.equal(sharedDir(), root);
    assert.equal(currentBotId(), 'q1x2');
  });
});

test('T3 显式传参：dataDir(other) 不改 activeBotId；dataDir("") 回根目录', () => {
  const { setActiveBotId, currentBotId } = newExports();
  withTempRoot((root) => {
    setActiveBotId('q1x2');
    const other = dataDir('other');
    assert.equal(other, join(root, 'bots', 'other'));
    assert.equal(existsSync(other), true);
    assert.equal(currentBotId(), 'q1x2', '显式传参不许改变进程级 activeBotId');
    assert.equal(dataDir(''), root, 'dataDir("") 是显式要根目录');
    assert.equal(currentBotId(), 'q1x2');
  });
});

test('T4 非法 botId 直接抛错且不污染状态；setActiveBotId("") 复位', () => {
  const { setActiveBotId, currentBotId, safeSeg } = newExports();
  withTempRoot((root) => {
    setActiveBotId('');
    assert.equal(dataDir(), root, '复位后回到根目录');

    setActiveBotId('keep');
    assert.equal(currentBotId(), 'keep');
    const bad = ['a/b', 'a\\b', '..', 'a b', '中文', 'a'.repeat(65)];
    for (const id of bad) {
      assert.throws(() => setActiveBotId(id), /botId 不合法/, `setActiveBotId 必须拒绝 ${JSON.stringify(id)}`);
      assert.equal(currentBotId(), 'keep', `拒绝 ${JSON.stringify(id)} 后不许污染 activeBotId`);
      assert.throws(() => dataDir(id), /botId 不合法/, `dataDir 必须拒绝 ${JSON.stringify(id)}`);
      assert.throws(() => safeSeg(id), /botId 不合法/, `safeSeg 必须拒绝 ${JSON.stringify(id)}`);
      assert.equal(currentBotId(), 'keep');
    }

    setActiveBotId('');
    assert.equal(currentBotId(), '');
    assert.equal(dataDir(), root);
  });
});

test('T5 host.ts：apply 段里 setActiveBotId(process.env.DSH_ROOST_BOT 早于首次 dataDir( 调用', () => {
  const host = stripComments(readTs('host.ts'));
  const importLine = host.split(/\r?\n/).find((l) => /from ['"]\.\/config\.js['"]/.test(l));
  assert.ok(importLine && /\bsetActiveBotId\b/.test(importLine) && /\bsharedDir\b/.test(importLine),
    'host.ts 的 config 导入行必须含 setActiveBotId 与 sharedDir');

  const applyAt = host.indexOf('export function apply(');
  assert.ok(applyAt >= 0, '找不到 export function apply(');
  const body = host.slice(applyAt);
  const setAt = body.indexOf('setActiveBotId(process.env.DSH_ROOST_BOT');
  assert.ok(setAt >= 0, 'apply 里必须调 setActiveBotId(process.env.DSH_ROOST_BOT ...)');
  const firstDataDir = body.indexOf('dataDir(');
  assert.ok(firstDataDir >= 0, 'apply 里应当有 dataDir( 调用（切片锚点）');
  assert.ok(setAt < firstDataDir, `setActiveBotId 必须在首次 dataDir( 之前（实际 ${setAt} vs ${firstDataDir}）`);
});

test('T6 共享注入点：tts/onnx/rerank/embed 传 dataDir: sharedDir；shared-deps 全文无 dataDir', () => {
  const host = stripComments(readTs('host.ts'));
  const calls = [
    ['createTts', 0],
    ['createTtsInstaller', 0],
    ['createOnnxInstaller', 0],
    ['createModelInstaller', 0],
    ['createModelInstaller', 1],
    ['createLocalReranker', 0],
    ['createLocalEmbedder', 0],
  ];
  for (const [name, occ] of calls) {
    const call = sliceCall(host, name, occ);
    assert.ok(/\bdataDir\s*:\s*sharedDir\b/.test(call), `${name}( 第 ${occ + 1} 处必须传 dataDir: sharedDir（传函数引用，不是 sharedDir()）`);
    assert.ok(!/\bdataDir\s*:\s*dataDir\b/.test(call), `${name}( 第 ${occ + 1} 处不许仍传 dataDir: dataDir`);
    assert.ok(!/\bdataDir\s*,/.test(call), `${name}( 第 ${occ + 1} 处不许仍有裸 dataDir,`);
    assert.ok(!/\bdataDir\s*:\s*sharedDir\s*\(\s*\)/.test(call), `${name}( 第 ${occ + 1} 处必须传函数引用 sharedDir，不许写成 sharedDir()`);
  }

  const depsRaw = readTs('shared-deps.ts');
  const deps = stripComments(depsRaw);
  const depsDirStart = deps.indexOf('export function depsDir(');
  assert.ok(depsDirStart >= 0, '找不到 shared-deps.ts 的 depsDir()');
  const depsDirBody = deps.slice(depsDirStart, deps.indexOf('\n}', depsDirStart) + 2);
  assert.ok(depsDirBody.includes('sharedDir()'), 'shared-deps.ts 的 depsDir() 必须用 sharedDir()');
  assert.ok(!/\bdataDir\b/.test(deps), 'shared-deps.ts 全文不许再出现 dataDir');
});

test('T7 扩展双根：extensions/config.json/audit 走共享根，secrets/extension-data 走每鸟根', () => {
  const reg = stripComments(readTs('ext-registry.ts'));
  const extDirLine = reg.split(/\r?\n/).find((l) => /export function extensionsDir\(/.test(l));
  assert.ok(extDirLine && /dir\s*=\s*sharedDir\(\)/.test(extDirLine), 'extensionsDir 默认参数必须是 sharedDir()');
  const regStart = reg.indexOf('export function createExtRegistry(');
  assert.ok(regStart >= 0);
  const regHead = reg.slice(regStart, reg.indexOf('const root = extensionsDir(dir);', regStart));
  assert.ok(/\bstateDir\s*=\s*dir\b/.test(regHead), 'createExtRegistry 必须声明 stateDir = dir');
  assert.ok(reg.includes('secretsDir(stateDir)'), 'ext-registry 卸载清 secrets 必须走 secretsDir(stateDir)');

  const cfg = stripComments(readTs('ext-config.ts'));
  assert.ok(/\bextRoot\s*=\s*dir\b/.test(cfg), 'createExtConfig 必须声明 extRoot = dir');
  assert.ok(cfg.includes("join(extRoot, 'extensions', id)"), 'extDirOf 必须用 extRoot');
  const secretLine = cfg.split(/\r?\n/).find((l) => /const secretFileOf\b/.test(l));
  assert.ok(secretLine && /join\(dir,\s*'secrets'/.test(secretLine), 'secretFileOf 必须仍用每鸟 dir');

  const panel = stripComments(readTs('ext-panel.ts'));
  assert.ok(/\bextRoot\s*=\s*dir\b/.test(panel), 'createExtPanel 必须声明 extRoot = dir');
  assert.ok(panel.includes('createExtConfig({ dir, extRoot, log })'), 'createExtPanel 必须把 extRoot 传给 createExtConfig');

  const hooks = stripComments(readTs('ext-api-hooks.ts'));
  assert.ok(/const sharedRoot = \(\) =>[\s\S]*?sharedDir\(\)/.test(hooks), 'checkExtFile/deps 的共享根必须回落到 sharedDir()');
  assert.ok(hooks.includes("join(sharedRoot(), 'extensions', extId)"), 'checkExtFile 必须按共享根拼 extensions');
  assert.ok(hooks.includes("join(sharedRoot(), 'deps')"), 'ext.data.path 的 depsDir 必须走共享根');
  assert.ok(hooks.includes("'extension-data'"), 'extension-data 锚点仍应在（per-bot 用户数据）');

  const host = stripComments(readTs('host.ts'));
  const registryCall = sliceCall(host, 'createExtRegistry', 0);
  assert.ok(/\bdir\s*:\s*sharedDir\(\)/.test(registryCall), 'host 构造 extRegistry 必须传 dir: sharedDir()');
  assert.ok(/\bstateDir\s*:\s*dataDir\(\)/.test(registryCall), 'host 构造 extRegistry 必须传 stateDir: dataDir()');
  const panelCall = sliceCall(host, 'createExtPanel', 0);
  assert.ok(/\bextRoot\s*:\s*sharedDir\(\)/.test(panelCall), 'host 构造 extPanel 必须传 extRoot: sharedDir()');
  assert.ok(/\bdir\s*:\s*dataDir\(\)/.test(panelCall), 'host 构造 extPanel 的 dir 必须仍是 dataDir()');
  const groupsCall = sliceCall(host, 'createExtGroups', 0);
  assert.ok(/\bdir\s*:\s*sharedDir\(\)/.test(groupsCall), 'host 构造 extGroups 必须传 dir: sharedDir()');
});

test('T8 反向护栏：配置导入的 dataDir 不再拼共享资产；正向对照仍在', () => {
  const files = readdirSync(TS_DIR).filter((f) => f.endsWith('.ts'));
  const sharedAssets = ['onnx-models', 'onnx-runtime', 'tts-runtime', 'tts-edge', 'tts-models', 'deps', 'extensions', 'tmp'];
  const bad = [];
  let all = '';
  for (const f of files) {
    const src = stripComments(readFileSync(new URL(f, TS_DIR), 'utf8'));
    all += `\n${src}`;
    // 只查「从 config 导入 dataDir」的文件：注入参数 dataDir 的模块（tts/onnx/local-*）按 §3.3(a) 内部不改
    const importsConfigDataDir = /import\s*\{[^}]*\bdataDir\b[^}]*\}\s*from\s*['"]\.\/config\.js['"]/.test(src);
    if (!importsConfigDataDir) continue;
    for (const a of sharedAssets) {
      const re = new RegExp(`join\\(\\s*dataDir\\(\\),\\s*'${a}'`);
      if (re.test(src)) bad.push(`${f}: join(dataDir(), '${a}')`);
    }
  }
  assert.deepEqual(bad, [], `共享资产不许再用 dataDir() 拼：${bad.join(' | ')}`);
  assert.ok(all.includes("join(dataDir(), 'config.json')"), '正向对照：per-bot 的 config.json 必须仍用 dataDir()');
});

test('T9 默认零变化：未设 DSH_ROOST_BOT 时 dataDir() === DSH_ROOST_DATA（不含 /bots/）', () => {
  withTempRoot((root) => {
    delete process.env.DSH_ROOST_BOT;
    const d = dataDir();
    assert.equal(d, root);
    assert.ok(!d.includes('bots'), `默认路径不许出现 bots（实际 ${d}）`);
    if (typeof configMod.sharedDir === 'function') assert.equal(configMod.sharedDir(), root);
  });
});
