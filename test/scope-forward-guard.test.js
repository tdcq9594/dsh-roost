/**
 * 任务 038 · 1.6 文档守门 + 1.3 人格键反向守门。
 *
 * 两件事放一份文件，因为**要防的是同一种事故**：清单/规则表跟真实代码漂移了，
 * 而没有任何东西会红。⑤ 白名单只给了两个新测试文件，所以文档守门（T1–T3）
 * 与反向守门（T7–T8）合在这里。
 *
 *   T1  `docs/extension.d.ts` 的 `ExtensionManifest` 必须写全 4 个真实被校验的字段
 *       （`scopes` / `form` / `overrides` / `ui`）——它们装的时候会被拒、被读，
 *       文档里没有等于让扩展作者踩空；
 *   T2  同一份 d.ts **不许**出现 `cwd`：它不是清单字段（全仓 `manifest.cwd`
 *       读取点 0 处），台账里记的第 5 项是错的，写进类型就是给作者一个假契约；
 *   T3  文档是**生成物**：`node scripts/build-ext-docs.mjs --check` 必须 exit 0。
 *       手改 d.ts 或改了源码忘了重新生成，这条红；
 *   T7  反向守门：`journal` 上**带 chatId 的方法必须登记进 `PLAN.journal`**。
 *       037 的 T5/T6 是固定清单（只钉了几个已知名字），新加一个 `byMonth({chatId})`
 *       它不会红——这里改成从真实 store 取方法全集 + 按签名探测，漏一个就点名；
 *   T8  例外表不许变成垃圾场：`KNOWN_EXEMPT` 里每个方法必须在真实 store 上存在，
 *       且必须写了理由。
 *
 * 跑法：node --test test/scope-forward-guard.test.js
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createJournal } from '../src/journal.js';
import { PLAN } from '../src/persona-scope.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DTS_FILE = join(ROOT, 'docs', 'extension.d.ts');
const JOURNAL_SRC = join(ROOT, 'ts-src', 'journal.ts');

// ---------------------------------------------------------------- 文档（T1–T3）

/** 从 d.ts 里抠出某个 `export interface X { ... }` 的正文（按花括号配平） */
function interfaceBlock(dts, name) {
  const head = `export interface ${name} {`;
  const start = dts.indexOf(head);
  assert.ok(start >= 0, `docs/extension.d.ts 里找不到 ${head}`);
  let depth = 0;
  for (let i = dts.indexOf('{', start); i < dts.length; i += 1) {
    if (dts[i] === '{') depth += 1;
    else if (dts[i] === '}') {
      depth -= 1;
      if (!depth) return dts.slice(start, i + 1);
    }
  }
  assert.fail(`${name} 的花括号没配平，d.ts 生成坏了`);
}

test('T1 ExtensionManifest 写全 4 个真实字段：scopes / form / overrides / ui', () => {
  const block = interfaceBlock(readFileSync(DTS_FILE, 'utf8'), 'ExtensionManifest');
  for (const field of ['scopes', 'form', 'overrides', 'ui']) {
    assert.match(block, new RegExp(`\\n\\s{2}${field}\\?:`),
      `ExtensionManifest 缺 ${field}：这个字段装的时候真的会被校验/读取，文档不写就是假契约`);
  }
});

test('T2 ExtensionManifest 不许出现 cwd：它不是清单字段（读取点 0 处）', () => {
  const dts = readFileSync(DTS_FILE, 'utf8');
  assert.equal(/\bcwd\b/.test(dts), false,
    'd.ts 里出现了 cwd：cwd 只在注释里指「扩展进程的工作目录就是扩展目录」，不是 manifest 字段');
});

test('T3 文档是生成物：build-ext-docs --check 必须 exit 0', () => {
  const r = spawnSync(process.execPath, [join('scripts', 'build-ext-docs.mjs'), '--check'], {
    cwd: ROOT, encoding: 'utf8',
  });
  assert.equal(r.status, 0,
    `文档与源码不一致（exit ${r.status}）：${(r.stdout || '').trim()} ${(r.stderr || '').trim()}\n`
    + '跑 node scripts/build-ext-docs.mjs 重新生成；不要手改 docs/extension.d.ts。');
});

// ---------------------------------------------------------------- 反向守门（T7–T8）

const DIRS = [];
test.after(() => {
  for (const d of DIRS) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

/** 真实 journal 实例：方法全集从这里取，不硬编码任何名字 */
function realJournal() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-scope-guard-'));
  DIRS.push(dir);
  return createJournal({ file: join(dir, 'journal.sqlite'), log: () => {} });
}

/**
 * 已知例外：**目前仅这两个**，每个都要写清为什么不该进 `PLAN.journal`。
 * 例外表本身由 T8 守着（方法必须真实存在），防止它变成「往这里一塞就不红」。
 */
const KNOWN_EXEMPT = {
  withVec:
    '底层向量扫描：只被 store 内部的 search / 索引重建调用（`s.withVec(...)`，不经过包装层），'
    + '对外检索入口 `search` 已登记。登记它反而会把内部已经换好的物理键再映射一次，查不到。',
  forgetPerson:
    '账号迁移 / 彻底忘掉某人的维护类操作（与 scanChats / rekey 同类），参数是 `chatIds` 数组；'
    + '包装层的通用 `chatAt` 只认单个 `chatId`，登记了也不会生效，键由调用方自己算。',
};

/**
 * 找出 `name` 的所有定义位置。
 *
 * 只匹配「行首缩进 + 名字 + `(` 或 `:`」：`journal.ts` 里同一个方法会出现两次
 * （store 实现 + 包装层转发），两处都要看——包装层可能只写 `(opts)`。
 */
function defStarts(src, name) {
  const out = [];
  const re = new RegExp(`^[ \\t]*(?:async[ \\t]+)?${name}[ \\t]*[:(]`, 'gm');
  let m;
  while ((m = re.exec(src))) out.push(m.index);
  return out;
}

/**
 * 取该定义的**参数区**（括号配平），不含函数体。
 *
 * 为什么不用「函数名附近 N 行」：`journal.ts` 里 `chatId` 出现在大量正文与注释里，
 * 按行取窗口会大面积误判（§⑧.4 说的就是这件事）；参数区是唯一能确定
 * 「这个方法收不收 chatId」的地方。
 */
function paramsAt(src, at) {
  const open = src.indexOf('(', at);
  if (open < 0) return '';
  let depth = 0;
  for (let i = open; i < src.length && i < open + 2000; i += 1) {
    const ch = src[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (!depth) return src.slice(open + 1, i);
    }
  }
  return src.slice(open + 1, open + 400);
}

/** 参数区里出现 chatId / chat_id / chatIds 都算——宁可多问一句，不能漏放 */
const CHAT_PARAM = /chat_?ids?\b/i;

function takesChatId(src, name) {
  return defStarts(src, name).some((at) => CHAT_PARAM.test(paramsAt(src, at)));
}

test('T7 反向守门：journal 上带 chatId 的方法必须登记进 PLAN.journal', () => {
  const j = realJournal();
  try {
    const src = readFileSync(JOURNAL_SRC, 'utf8');
    const planKeys = new Set(Object.keys(PLAN.journal));
    const methods = Object.keys(j).filter((n) => typeof j[n] === 'function');

    /** 夹具自检：方法全集必须真的取到了，否则这条测试会空转成恒绿 */
    assert.ok(methods.length > 20, `store 方法全集只取到 ${methods.length} 个，探针本身坏了`);
    assert.ok(planKeys.size >= 10, `PLAN.journal 只读到 ${planKeys.size} 条，规则表本身坏了`);

    const missing = methods
      .filter((n) => !planKeys.has(n) && !(n in KNOWN_EXEMPT) && takesChatId(src, n));

    assert.deepEqual(missing, [],
      `这些方法收 chatId 却没登记进 PLAN.journal：${missing.join('、')}\n`
      + '人格隔离开启后它们会按逻辑键读写物理键下的数据——静默查不到，且没有任何报错。\n'
      + '要么登记（参数位置见 persona-scope.ts 的 PLAN），要么写进 KNOWN_EXEMPT 并说明理由。');
  } finally {
    try { j.close(); } catch { /* 忽略 */ }
  }
});

test('T8 例外表不许变成垃圾场：每条豁免的方法都真实存在且写了理由', () => {
  const j = realJournal();
  try {
    for (const [name, why] of Object.entries(KNOWN_EXEMPT)) {
      assert.equal(typeof j[name], 'function',
        `KNOWN_EXEMPT 里的 ${name} 在真实 journal 上不存在——方法改名/删掉了就把这条例外删掉`);
      assert.ok(typeof why === 'string' && why.trim().length >= 20,
        `${name} 的豁免理由太短，写清「为什么它不该进 PLAN」`);
    }
    /** 例外表里不许出现已登记的方法：那说明豁免是多余的，会掩盖真正的漏登记 */
    for (const name of Object.keys(KNOWN_EXEMPT)) {
      assert.equal(Object.prototype.hasOwnProperty.call(PLAN.journal, name), false,
        `${name} 已经在 PLAN.journal 里登记了，KNOWN_EXEMPT 里这条是多余的`);
    }
  } finally {
    try { j.close(); } catch { /* 忽略 */ }
  }
});
