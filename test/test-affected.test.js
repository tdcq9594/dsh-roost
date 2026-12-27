/**
 * 任务 012 · 本地受影响选测脚本（scripts/test-affected.mjs）的纯函数与模块行为断言。
 *
 * 不依赖当前工作树真实 diff：选测规则全部用合成测试全集 + 合成文本断言；
 * 只有最后一条 CLI `--list` 冒烟会真实 spawn 一次脚本（带 --files，不走 git）。
 *
 * 跑法：node --test test/test-affected.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_JOBS,
  DEFAULT_TIMEOUT,
  DEFAULT_SMOKE,
  DOC_AUDIT_TESTS,
  GENERIC_BASENAMES,
  parseArgs,
  splitFiles,
  normalizeRel,
  normalizeChangedFiles,
  classifyChange,
  logicalUnit,
  analyzeTestRefs,
  matchTestText,
  listChangedFiles,
  resolveBaseRef,
  selectTests,
  formatSummary,
  formatList,
} from '../scripts/test-affected.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const UNIVERSE = [
  ...DEFAULT_SMOKE,
  'test/a-imports-src.test.js',
  'test/b-reads-ts.test.js',
  'test/c-reads-client.test.js',
  'test/d-unrelated.test.js',
  'test/e-self.test.js',
  'test/f-basename.test.js',
  'test/g-generic.test.js',
  'test/h-imports-index.test.js',
  'test/i-template.test.js',
  'test/j-bare-generic.test.js',
];

const TEXTS = new Map([
  ['test/a-imports-src.test.js', "import { x } from '../src/x.js';\nawait import('../src/x.js');\n"],
  ['test/b-reads-ts.test.js', "const s = readFileSync(new URL('../ts-src/x.ts', import.meta.url), 'utf8');\n"],
  ['test/c-reads-client.test.js', "import '../client/client.js';\nconst s = readFileSync('client-src/client.ts', 'utf8');\n"],
  ['test/d-unrelated.test.js', "import { y } from '../src/other.js';\n"],
  ['test/e-self.test.js', '// 没有任何源码引用\n'],
  ['test/f-basename.test.js', "const s = readFileSync(join(ROOT, 'src', 'x.js'), 'utf8');\n"],
  ['test/g-generic.test.js', "const s = readFileSync(join(ROOT, 'src', 'index.js'), 'utf8');\n"],
  ['test/h-imports-index.test.js', "import '../src/index.js';\n"],
  ['test/i-template.test.js', "const h = await import(`../src/host.js?ak=${Date.now()}`);\nassert.equal(PKG.exports['.'], './src/host.js');\n"],
  ['test/j-bare-generic.test.js', "const s = readFileSync('index.js', 'utf8');\n"],
]);

const readText = (t) => TEXTS.get(t) ?? '';

test('TA-1 parseArgs 默认值、--files 重复/逗号/等号形态与非法参数', () => {
  const d = parseArgs([]);
  assert.equal(d.base, null);
  assert.deepEqual(d.files, []);
  assert.equal(d.filesProvided, false);
  assert.equal(d.list, false);
  assert.equal(d.full, false);
  assert.equal(d.smoke, false);
  assert.equal(d.jobs, DEFAULT_JOBS);
  assert.equal(d.timeout, DEFAULT_TIMEOUT);
  assert.equal(d.help, false);

  const a = parseArgs([
    '--base', 'origin/main',
    '--files', 'ts-src/x.ts, src/x.js',
    '--files=docs/USER-MANUAL.md',
    '--list', '--jobs', '8', '--timeout=5000',
  ]);
  assert.equal(a.base, 'origin/main');
  assert.equal(a.filesProvided, true);
  assert.deepEqual(a.files, ['docs/USER-MANUAL.md', 'src/x.js', 'ts-src/x.ts']);
  assert.equal(a.list, true);
  assert.equal(a.jobs, 8);
  assert.equal(a.timeout, 5000);

  assert.throws(() => parseArgs(['--files', '']), /^Error: --files .*不能为空/);
  assert.throws(() => parseArgs(['--files=']), /^Error: --files .*不能为空/);
  assert.throws(() => parseArgs(['--files=,,']), /^Error: --files 不能为空/);
  assert.throws(() => parseArgs(['--files', '--list']), /^Error: --files /);
  assert.throws(() => parseArgs(['--base', '--list']), /^Error: --base /);
  assert.throws(() => parseArgs(['--jobs', '--list']), /^Error: --jobs /);
  assert.throws(() => parseArgs(['--timeout', '--list']), /^Error: --timeout /);
  assert.throws(() => parseArgs(['--base=']), /^Error: --base /);
  assert.throws(() => parseArgs(['--timeout=']), /^Error: --timeout /);
  assert.throws(() => parseArgs(['--jobs=']), /^Error: --jobs /);

  assert.throws(() => parseArgs(['--nope']), /未知参数/);
  assert.throws(() => parseArgs(['--jobs', '0']), /正整数/);
  assert.throws(() => parseArgs(['--timeout', 'abc']), /正整数/);
  assert.throws(() => parseArgs(['--base']), /缺少参数值/);
  assert.throws(() => parseArgs(['--files']), /缺少参数值/);
  assert.throws(() => parseArgs(['--timeout']), /缺少参数值/);
});

test('TA-2 splitFiles / normalizeRel / normalizeChangedFiles 归一化与去重排序', () => {
  assert.deepEqual(splitFiles(' a.js , ,b.js '), ['a.js', 'b.js']);
  assert.equal(normalizeRel('.\\src\\x.js'), 'src/x.js');
  assert.equal(normalizeRel('./docs/USER-MANUAL.md'), 'docs/USER-MANUAL.md');
  assert.deepEqual(
    normalizeChangedFiles(['b\\x.js', 'a.js', 'b/x.js', './a.js', '', '  ']),
    ['a.js', 'b/x.js'],
  );
});

test('TA-3 classifyChange 分类覆盖（test/source/doc/unknown）', () => {
  assert.equal(classifyChange('test/a.test.js'), 'test');
  assert.equal(classifyChange('ts-src/host.ts'), 'source');
  assert.equal(classifyChange('src/host.js'), 'source');
  assert.equal(classifyChange('client-src/client.ts'), 'source');
  assert.equal(classifyChange('client/client.js'), 'source');
  assert.equal(classifyChange('README.md'), 'doc');
  assert.equal(classifyChange('docs/USER-MANUAL.md'), 'doc');
  assert.equal(classifyChange('CONTRIBUTING.md'), 'doc');

  for (const f of [
    'package.json',
    'scripts/test-affected.mjs',
    'tsconfig.json',
    'tsconfig.build.json',
    '.github/workflows/ci.yml',
    'cordis.patch.yml',
    'personas/roost/persona.json',
    'test/helper.js',
    'unknown-entry.txt',
  ]) {
    assert.equal(classifyChange(f), 'unknown', `${f} 应归为 unknown 触发回退`);
  }
});

test('TA-4 logicalUnit：ts-src↔src 与 client-src↔client 视为同一逻辑单元', () => {
  const ts = logicalUnit('ts-src/x.ts');
  assert.deepEqual(ts.paths, ['ts-src/x.ts', 'src/x.js']);
  assert.deepEqual(ts.basenames, ['x.ts', 'x.js']);
  assert.deepEqual(logicalUnit('src/x.js').paths, ['ts-src/x.ts', 'src/x.js']);

  assert.deepEqual(logicalUnit('client-src/client.ts').paths, ['client-src/client.ts', 'client/client.js']);
  assert.deepEqual(logicalUnit('client/client.js').paths, ['client-src/client.ts', 'client/client.js']);

  const dts = logicalUnit('ts-src/globals.d.ts');
  assert.deepEqual(dts.paths, ['ts-src/globals.d.ts']);
  assert.equal(logicalUnit('README.md'), null);
});

test('TA-5 ts-src/x.ts 变更命中 import 与 readFileSync 测试，且与 src/x.js 等价', () => {
  const r = selectTests({ changedFiles: ['ts-src/x.ts'], tests: UNIVERSE, readText });
  assert.equal(r.mode, 'affected');
  assert.equal(r.full, false);
  assert.ok(r.selected.includes('test/a-imports-src.test.js'), 'import/await import 引用应命中');
  assert.ok(r.selected.includes('test/b-reads-ts.test.js'), 'readFileSync 读 ts-src/x.ts 应命中');
  assert.ok(r.selected.includes('test/f-basename.test.js'), '独立文件名字面量兜底应命中');
  assert.ok(!r.selected.includes('test/d-unrelated.test.js'), '无关测试不应被选中');
  assert.ok(!r.selected.includes('test/e-self.test.js'), '未引用源码的测试不应被选中');
  assert.ok(!r.selected.includes('test/g-generic.test.js'), '通用名 index.js 不参与兜底');

  const js = selectTests({ changedFiles: ['src/x.js'], tests: UNIVERSE, readText });
  assert.deepEqual(js.selected, r.selected, 'src/x.js 与 ts-src/x.ts 选测结果应一致');
});

test('TA-6 client-src/client.ts ↔ client/client.js 命中引用 client 的测试', () => {
  const ts = selectTests({ changedFiles: ['client-src/client.ts'], tests: UNIVERSE, readText });
  assert.ok(ts.selected.includes('test/c-reads-client.test.js'));
  assert.ok(!ts.selected.includes('test/d-unrelated.test.js'));
  const js = selectTests({ changedFiles: ['client/client.js'], tests: UNIVERSE, readText });
  assert.deepEqual(js.selected, ts.selected);
});

test('TA-7 测试文件自身变更必选，且不连带无关测试', () => {
  const r = selectTests({ changedFiles: ['test/e-self.test.js'], tests: UNIVERSE, readText });
  assert.equal(r.mode, 'affected');
  assert.ok(r.selected.includes('test/e-self.test.js'));
  assert.ok(!r.selected.includes('test/d-unrelated.test.js'));
  for (const s of DEFAULT_SMOKE) assert.ok(r.selected.includes(s), `smoke 缺 ${s}`);

  // 被删除/不在全集里的测试文件不应崩，只是忽略自身
  const gone = selectTests({ changedFiles: ['test/deleted.test.js'], tests: UNIVERSE, readText });
  assert.equal(gone.mode, 'affected');
  assert.deepEqual(gone.selected, [...DEFAULT_SMOKE].sort());
});

test('TA-8 文档类只选文档审计 + smoke，不回退全量', () => {
  for (const docFile of ['README.md', 'docs/USER-MANUAL.md']) {
    const r = selectTests({ changedFiles: [docFile], tests: UNIVERSE, readText });
    assert.equal(r.mode, 'affected', `${docFile} 不应回退全量`);
    assert.equal(r.full, false);
    for (const d of DOC_AUDIT_TESTS) assert.ok(r.selected.includes(d), `缺文档审计 ${d}`);
    for (const s of DEFAULT_SMOKE) assert.ok(r.selected.includes(s));
    assert.ok(!r.selected.includes('test/d-unrelated.test.js'));
    assert.match(r.reason, /docs:/);
  }
});

test('TA-9 scripts/package.json/.github 等未知改动回退全量并打印原因', () => {
  const all = [...UNIVERSE].sort();
  for (const f of ['package.json', 'scripts/build-ts.mjs', '.github/workflows/ci.yml', 'cordis.patch.yml', 'test/helper.js']) {
    const r = selectTests({ changedFiles: [f], tests: UNIVERSE, readText });
    assert.equal(r.mode, 'full', `${f} 应回退全量`);
    assert.equal(r.full, true);
    assert.deepEqual(r.selected, all);
    assert.match(r.reason, /full fallback/);
    assert.ok(r.reason.includes(f), `原因里应包含 ${f}`);
  }
});

test('TA-10 smoke 始终并入、去重、排序稳定', () => {
  const r1 = selectTests({ changedFiles: ['test/config.test.js', 'ts-src/x.ts'], tests: UNIVERSE, readText });
  const r2 = selectTests({ changedFiles: ['test/config.test.js', 'ts-src/x.ts'], tests: UNIVERSE, readText });
  assert.deepEqual(r1.selected, r2.selected, '同样输入应得到稳定结果');
  assert.deepEqual(r1.selected, [...r1.selected].sort(), '选中列表应排序');
  assert.equal(new Set(r1.selected).size, r1.selected.length, '不应有重复');
  const smokeHits = r1.selected.filter((f) => f === 'test/config.test.js');
  assert.equal(smokeHits.length, 1, 'smoke 与自身变更重叠时只出现一次');
});

test('TA-11 空变更集回退全量并说明原因', () => {
  const r = selectTests({ changedFiles: [], tests: UNIVERSE, readText });
  assert.equal(r.mode, 'full');
  assert.equal(r.full, true);
  assert.deepEqual(r.selected, [...UNIVERSE].sort());
  assert.match(r.reason, /empty changed set/);
});

test('TA-12 basename 兜底有明确规则：独立文件名命中、通用名黑名单不命中，但分段显式路径可命中', () => {
  assert.ok(GENERIC_BASENAMES.has('index.js'));
  assert.ok(!GENERIC_BASENAMES.has('x.js'));
  const x = selectTests({ changedFiles: ['ts-src/x.ts'], tests: UNIVERSE, readText });
  assert.ok(x.selected.includes('test/f-basename.test.js'));
  const idx = selectTests({ changedFiles: ['ts-src/index.ts'], tests: UNIVERSE, readText });
  assert.ok(idx.selected.includes('test/h-imports-index.test.js'), '显式 import 应命中');
  assert.ok(idx.selected.includes('test/g-generic.test.js'), "join(ROOT, 'src', 'index.js') 拼成显式路径 src/index.js 应命中");
  assert.ok(!idx.selected.includes('test/j-bare-generic.test.js'), '裸独立通用名 index.js 仍不参与 basename 兜底');
});

test('TA-13 模板字面量静态前缀与 ./ 根相对路径字面量也能命中', () => {
  const r = selectTests({ changedFiles: ['ts-src/host.ts'], tests: UNIVERSE, readText });
  assert.ok(r.selected.includes('test/i-template.test.js'));
  assert.ok(!r.selected.includes('test/d-unrelated.test.js'));
});

test('TA-14 formatSummary / formatList 摘要可 grep，CLI --list 退出码与输出正确', () => {
  const line = formatSummary({
    base: 'origin/main', changedCount: 3, selectedCount: 9, totalCount: 584, mode: 'affected', reason: 'docs: README.md',
  });
  assert.equal(
    line,
    '[test:affected] base=origin/main changed=3 selected=9/584 mode=affected reason=docs: README.md',
  );

  const r = selectTests({ changedFiles: ['package.json'], tests: UNIVERSE, readText });
  const list = formatList(r, { base: 'origin/main' });
  const lines = list.split('\n');
  assert.match(lines[0], /^\[test:affected\] base=origin\/main changed=1 selected=\d+\/\d+ mode=full reason=full fallback:/);
  assert.equal(lines.length, r.selected.length + 1, '摘要一行 + 每个选中文件一行');

  const res = spawnSync(
    process.execPath,
    ['scripts/test-affected.mjs', '--list', '--files', 'docs/USER-MANUAL.md'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(res.status, 0, `--list 应退出 0，stderr=${res.stderr}`);
  const out = res.stdout.split(/\r?\n/).filter(Boolean);
  assert.match(out[0], /^\[test:affected\] base=\(files\) changed=1 selected=\d+\/\d+ mode=affected reason=docs:/);
  assert.ok(out.includes('test/b27-docs-audit.test.js'), '--list 应列出文档审计测试');
  assert.ok(out.includes('test/config.test.js'), '--list 应列出 smoke');
  assert.ok(!out.includes('test/account.test.js'), '--list 不应列出无关测试');

  const bad = spawnSync(process.execPath, ['scripts/test-affected.mjs', '--bogus'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(bad.status, 2, '未知参数应以退出码 2 拒绝');
});

test('TA-15 package.json 脚本契约：test 未改、并行与分片共用入口、新脚本不进包', () => {
  assert.equal(PKG.scripts.test, 'node --test "test/**/*.test.js"', 'test 脚本必须保持原样');
  assert.equal(PKG.scripts['test:affected'], 'node scripts/test-affected.mjs');
  assert.equal(PKG.scripts['test:parallel'], 'node scripts/test-suite.mjs');
  assert.equal(PKG.scripts['test:shard'], 'node scripts/test-suite.mjs --shard');
  assert.ok(!PKG.files.includes('scripts/test-suite.mjs'));
  assert.equal(PKG.scripts['test:serial'], 'node --test --test-concurrency=1 "test/**/*.test.js"');

  assert.ok(Array.isArray(PKG.files));
  assert.ok(!PKG.files.includes('scripts/test-affected.mjs'), '选测脚本不应进 files 白名单');
  assert.ok(!PKG.files.some((f) => String(f).includes('test-affected')), 'files 白名单不应包含 test-affected');
  assert.deepEqual(Object.keys(PKG.devDependencies).sort(), ['@types/node', 'esbuild', 'typescript']);
  assert.equal(PKG.dependencies, undefined, '不应新增运行时依赖');
});

test('TA-16 smoke 清单规模 6–12、去重、覆盖主链路且文件真实存在', () => {
  assert.ok(DEFAULT_SMOKE.length >= 6 && DEFAULT_SMOKE.length <= 12, `smoke 应有 6–12 个文件，实际 ${DEFAULT_SMOKE.length}`);
  assert.equal(new Set(DEFAULT_SMOKE).size, DEFAULT_SMOKE.length, 'smoke 不应重复');
  for (const core of [
    'test/client-render.test.js',
    'test/config.test.js',
    'test/routes.test.js',
    'test/sandbox.test.js',
    'test/sandbox-dsh.test.js',
    'test/b27-docs-audit.test.js',
  ]) {
    assert.ok(DEFAULT_SMOKE.includes(core), `smoke 缺核心文件 ${core}`);
  }
  for (const f of [...DEFAULT_SMOKE, ...DOC_AUDIT_TESTS]) {
    assert.match(f, /^test\/.+\.test\.js$/);
    assert.ok(fs.existsSync(path.join(ROOT, f)), `smoke/审计文件不存在：${f}`);
  }
});

/* ------------------------------------------------------------------ */
/* 026 加固回归用例（A2/A3/A4/A5/A6）                                    */
/* ------------------------------------------------------------------ */

function gitIn(dir, args) {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr}`);
  return r.stdout;
}

function makeIsolatedRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  gitIn(dir, ['init', '-q', '-b', 'main']);
  gitIn(dir, ['config', 'user.email', 'ta@example.com']);
  gitIn(dir, ['config', 'user.name', 'ta']);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts/test-affected.mjs'), path.join(dir, 'scripts/test-affected.mjs'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}\n');
  return dir;
}

function writeMinimalTests(dir) {
  for (const s of DEFAULT_SMOKE) {
    fs.mkdirSync(path.dirname(path.join(dir, s)), { recursive: true });
    fs.writeFileSync(path.join(dir, s), "import test from 'node:test';\ntest('ok', () => {});\n");
  }
}

function runScriptCli(dir, args) {
  // 在 node --test 内 spawn 子 node --test 时须去掉 NODE_TEST_* 环境变量，避免被当作递归 run() 跳过执行
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('NODE_TEST')));
  return spawnSync(process.execPath, ['scripts/test-affected.mjs', ...args], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
    env,
  });
}

function makeIndexes(tsPaths) {
  const pathIndex = new Map();
  const basenameIndex = new Map();
  for (const p of tsPaths) {
    const u = logicalUnit(p);
    for (const key of u.paths) pathIndex.set(key, new Set([...(pathIndex.get(key) || []), u.paths[0]]));
    for (const b of u.basenames) basenameIndex.set(b, new Set([...(basenameIndex.get(b) || []), u.paths[0]]));
  }
  return { pathIndex, basenameIndex };
}

test('TA-17 重命名保留新旧路径（--no-renames）：引用旧路径字面量的测试被选中', () => {
  const dir = makeIsolatedRepo('ta-rename-');
  try {
    fs.mkdirSync(path.join(dir, 'ts-src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ts-src/legacy-util.ts'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(dir, 'src/legacy-util.js'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(dir, 'test/legacy-contract.test.js'), "const p = 'src/legacy-util.js';\n");
    writeMinimalTests(dir);
    gitIn(dir, ['add', '.']);
    gitIn(dir, ['commit', '-qm', 'init']);
    const base = gitIn(dir, ['rev-parse', 'HEAD']).trim();

    gitIn(dir, ['mv', 'ts-src/legacy-util.ts', 'ts-src/modern-util.ts']);
    gitIn(dir, ['mv', 'src/legacy-util.js', 'src/modern-util.js']);
    gitIn(dir, ['commit', '-qm', 'rename']);

    const changed = listChangedFiles(dir, base);
    for (const f of ['src/legacy-util.js', 'src/modern-util.js', 'ts-src/legacy-util.ts', 'ts-src/modern-util.ts']) {
      assert.ok(changed.includes(f), `重命名变更集应同时含新旧路径，缺 ${f}：${JSON.stringify(changed)}`);
    }
    const res = selectTests({
      changedFiles: changed,
      tests: listTestFilesForRepo(dir),
      readText: (t) => fs.readFileSync(path.join(dir, t), 'utf8'),
      base,
    });
    assert.equal(res.mode, 'affected');
    assert.ok(res.selected.includes('test/legacy-contract.test.js'), '引用旧路径的测试必须被选中');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function listTestFilesForRepo(dir) {
  const out = [];
  for (const name of fs.readdirSync(path.join(dir, 'test'))) {
    if (name.endsWith('.test.js')) out.push(`test/${name}`);
  }
  return out;
}

test('TA-18 git diff 失败不吞错：listChangedFiles 抛错，CLI 回退全量并执行已跟踪改动对应测试', () => {
  const dir = makeIsolatedRepo('ta-gitfail-');
  try {
    fs.mkdirSync(path.join(dir, 'ts-src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ts-src/host.ts'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(dir, 'src/host.js'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(dir, 'test/host.test.js'), "import '../src/host.js';\nimport test from 'node:test';\nimport fs from 'node:fs';\ntest('host', () => { fs.appendFileSync('EXECUTED.log', 'host\\n'); });\n");
    writeMinimalTests(dir);
    gitIn(dir, ['add', '.']);
    gitIn(dir, ['commit', '-qm', 'init']);

    fs.writeFileSync(path.join(dir, 'ts-src/host.ts'), 'export const v = 2;\n');
    fs.writeFileSync(path.join(dir, 'src/host.js'), 'export const v = 2;\n');

    // 删除 HEAD 的 tree 对象：rev-parse HEAD^{commit} 仍成功，但 git diff HEAD 真实 exit 128
    const treeSha = gitIn(dir, ['rev-parse', 'HEAD^{tree}']).trim();
    const treeObj = path.join(dir, '.git/objects', treeSha.slice(0, 2), treeSha.slice(2));
    fs.chmodSync(treeObj, 0o666);
    fs.rmSync(treeObj);

    assert.throws(() => listChangedFiles(dir, 'HEAD'), /git diff 查询失败/);
    // 场景：git diff 失败 + 存在 untracked docs 文件（旧实现会只跑 docs+smoke 漏掉 host）
    fs.writeFileSync(path.join(dir, 'docs/untracked-note.md'), 'hello\n');
    const cli = runScriptCli(dir, ['--base', 'HEAD', '--jobs', '2', '--timeout', '20000']);
    assert.equal(cli.status, 0, `回退全量后测试应通过，stderr=${cli.stderr}`);
    const firstLine = cli.stdout.split(/\r?\n/)[0];
    assert.match(firstLine, /mode=full reason=full fallback: git query failed/);
    assert.match(cli.stderr, /Git 变更查询失败，回退全量/);
    const executed = fs.existsSync(path.join(dir, 'EXECUTED.log')) ? fs.readFileSync(path.join(dir, 'EXECUTED.log'), 'utf8') : '';
    assert.ok(executed.split(/\r?\n/).includes('host'), '回退全量必须实际执行 host.test.js');

    // --files 模式不走 git，不受对象缺失影响
    const byFiles = runScriptCli(dir, ['--list', '--files', 'README.md']);
    assert.equal(byFiles.status, 0);
    assert.match(byFiles.stdout.split(/\r?\n/)[0], /mode=affected reason=docs:/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('TA-19 参数严格校验 CLI 层：--files --list、空 --files、flag 缺值一律 exit 2 且不执行测试', () => {
  const dir = makeIsolatedRepo('ta-args-');
  const badArgs = [
    ['--files', '--list'],
    ['--files', ''],
    ['--files='],
    ['--base', '--list'],
    ['--jobs', '--list'],
    ['--timeout', '--list'],
    ['--files', '--smoke'],
  ];
  try {
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'test/marker.test.js'), "import test from 'node:test';\nimport fs from 'node:fs';\ntest('m', () => fs.writeFileSync('RAN.marker', '1'));\n");
    for (const argv of badArgs) {
      const r = runScriptCli(dir, [...argv, '--jobs', '1']);
      assert.equal(r.status, 2, `${JSON.stringify(argv)} 应 exit 2，实际 ${r.status}（${r.stdout.slice(0, 120)}）`);
      const flag = argv[0].split('=')[0];
      assert.ok(r.stderr.includes(flag), `错误信息应写明 ${flag}：${r.stderr}`);
      assert.equal(fs.existsSync(path.join(dir, 'RAN.marker')), false, `${JSON.stringify(argv)} 不应执行任何测试`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  // 验证 --list 未被吞掉且未执行任何测试：--files a.js --list 是合法组合，只列清单不执行
  const ok = spawnSync(process.execPath, ['scripts/test-affected.mjs', '--files', 'docs/USER-MANUAL.md', '--list'], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(ok.status, 0);
  assert.match(ok.stdout.split(/\r?\n/)[0], /^\[test:affected\] .*mode=affected/);
});

test('TA-20 默认基准去掉 HEAD~1（缺失回退全量）且 --full --base 坏 ref exit 2', () => {
  const dir = makeIsolatedRepo('ta-base-');
  try {
    fs.mkdirSync(path.join(dir, 'ts-src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ts-src/alpha.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(dir, 'src/alpha.js'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(dir, 'test/alpha.test.js'), "import '../src/alpha.js';\n");
    writeMinimalTests(dir);
    gitIn(dir, ['add', '.']);
    gitIn(dir, ['commit', '-qm', 'base']);
    gitIn(dir, ['checkout', '-qb', 'feature']);
    gitIn(dir, ['branch', '-D', 'main']);
    fs.writeFileSync(path.join(dir, 'ts-src/alpha.ts'), 'export const a = 2;\n');
    fs.writeFileSync(path.join(dir, 'src/alpha.js'), 'export const a = 2;\n');
    gitIn(dir, ['commit', '-qam', 'modify alpha']);
    fs.writeFileSync(path.join(dir, 'README.md'), 'doc\n');
    gitIn(dir, ['add', '.']);
    gitIn(dir, ['commit', '-qm', 'docs']);

    assert.throws(() => resolveBaseRef(dir, null), /无法确定默认基准/);
    const cli = runScriptCli(dir, ['--list']);
    assert.equal(cli.status, 0, `stderr=${cli.stderr}`);
    assert.match(cli.stdout.split(/\r?\n/)[0], /mode=full reason=full fallback: default base missing/);
    assert.ok(!cli.stdout.split(/\r?\n/)[0].includes('base=HEAD~1'), '摘要不应再显示 HEAD~1 基准');

    const fullBad = runScriptCli(dir, ['--list', '--full', '--base', 'does-not-exist-ref']);
    assert.equal(fullBad.status, 2, `--full 显式坏 ref 应 exit 2，实际 ${fullBad.status}`);
    assert.match(fullBad.stderr, /基准不存在：does-not-exist-ref/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('TA-21 导入扫描器反例全部命中：同行转义、路径含转义、模板插值、拼接、超 400 字符', () => {
  const { pathIndex, basenameIndex } = makeIndexes(['ts-src/x.ts', "ts-src/it's.ts"]);
  const cases = [
    ['普通单引号 import', "import '../src/x.js';", 'ts-src/x.ts'],
    ['普通双引号 require', 'const x = require("../src/x.js");', 'ts-src/x.ts'],
    ['await import 双引号', 'await import("../src/x.js");', 'ts-src/x.ts'],
    ['同行前面有转义单引号', "const label = 'it\\'s ok'; import('../src/x.js');", 'ts-src/x.ts'],
    ['同行双引号内转义双引号', 'const label = "say \\"hi\\""; import(\'../src/x.js\');', 'ts-src/x.ts'],
    ['路径本身含转义引号', "import('../src/it\\'s.js');", "ts-src/it's.ts"],
    ['模板目录插值', 'await import(`../${dir}/x.js`);', 'ts-src/x.ts'],
    ['模板 query 插值', 'await import(`../src/x.js?ak=${Date.now()}`);', 'ts-src/x.ts'],
    ['字符串拼接路径', "import('../src/' + name + '.js');", 'ts-src/x.ts'],
    ['超 400 字符路径', "import('./" + 'a/'.repeat(200) + "../src/x.js');", 'ts-src/x.ts'],
  ];
  for (const [label, code, expected] of cases) {
    const hits = matchTestText('test/sample.test.js', code, pathIndex, basenameIndex);
    assert.ok(hits.has(expected), `${label} 应命中 ${expected}：${code}`);
  }
  const itsHits = matchTestText('test/sample.test.js', "import('../src/it\\'s.js');", pathIndex, basenameIndex);
  assert.ok(itsHits.has("ts-src/it's.ts"), "路径含转义单引号应还原为 it's.ts 并命中");

  // 完全无法界定目录与文件名的动态路径引用：触发 selectTests 全量回退（不得只跑 smoke 绿灯）
  const dynText = "await import(`../${a}/${b}`);";
  const full = selectTests({
    changedFiles: ['ts-src/x.ts'],
    tests: [...DEFAULT_SMOKE, 'test/dyn.test.js'],
    readText: (t) => (t === 'test/dyn.test.js' ? dynText : ''),
  });
  assert.equal(full.mode, 'full');
  assert.match(full.reason, /unresolvable dynamic path ref/);
});

test('TA-22 分段路径 join 命中黑名单通用名；文件名控制字符净化保证摘要单行', () => {
  const { pathIndex, basenameIndex } = makeIndexes(['ts-src/utils.ts']);
  const hits = matchTestText('test/sample.test.js', "readFileSync(join(ROOT, 'src', 'utils.js'), 'utf8')", pathIndex, basenameIndex);
  assert.ok(hits.has('ts-src/utils.ts'), "join(ROOT, 'src', 'utils.js') 应拼成 src/utils.js 命中，不被黑名单挡住");

  const dirty = 'src/evil\nname.js';
  const n = normalizeRel(dirty);
  assert.ok(!/[\r\n\u0000-\u001f]/.test(n), `normalizeRel 不应残留控制字符：${JSON.stringify(n)}`);
  const summary = formatSummary({ base: 'main\ninject', changedCount: 1, selectedCount: 1, totalCount: 10, mode: 'affected', reason: 'source: evil\nfake' });
  assert.equal(summary.split('\n').length, 1, 'formatSummary 必须保持单行');
  const listed = formatList({ reason: 'x\ny', selected: ['test/a.test.js'], total: 1, mode: 'affected', changed: ['src/a\nb.js'] }, { base: 'main' });
  assert.equal(listed.split('\n').length, 2, '--list 输出应为摘要一行 + 选中文件一行');
});

/* ------------------------------------------------------------------ */
/* 037 动态 import 选测回归                                              */
/* ------------------------------------------------------------------ */

test('TA-23 动态 import：字面量命中，变量/模板插值/拼接无法界定范围时回退全量', () => {
  const { pathIndex, basenameIndex } = makeIndexes(['ts-src/x.ts']);
  const hitsOf = (code) => matchTestText('test/sample.test.js', code, pathIndex, basenameIndex);
  assert.ok(hitsOf("await import('../src/x.js');").has('ts-src/x.ts'));
  assert.ok(hitsOf('await import(`../src/x.js`);').has('ts-src/x.ts'));
  assert.ok(hitsOf("await import(/* chunk */ '../src/x.js');").has('ts-src/x.ts'));
  assert.ok(hitsOf("await import('../src/x.js', { with: { type: 'json' } });").has('ts-src/x.ts'));

  const dynCases = [
    ['变量参数', 'const p = getPath(); await import(p);', /动态 import 参数无法静态确定/],
    ['纯插值模板', 'const n = pick(); await import(`${n}`);', /动态 import 模板插值无法静态确定/],
    ['非路径拼接', "await import('x' + suffix);", /动态 import 参数无法静态确定/],
    ['表达式参数', "await import(path.join('src', 'x.js'));", /动态 import 参数无法静态确定/],
  ];
  for (const [label, code, re] of dynCases) {
    const r = selectTests({
      changedFiles: ['ts-src/x.ts'],
      tests: [...DEFAULT_SMOKE, 'test/dyn.test.js'],
      readText: (t) => (t === 'test/dyn.test.js' ? code : ''),
    });
    assert.equal(r.mode, 'full', `${label} 应回退全量`);
    assert.equal(r.full, true);
    assert.match(r.reason, /full fallback: unresolvable dynamic path ref/);
    assert.match(r.reason, re, `${label} 原因应可 grep：${r.reason}`);
    const list = formatList(r, { base: '(files)' });
    assert.match(list.split('\n')[0], /mode=full/);
    assert.match(list.split('\n')[0], /unresolvable dynamic path ref/);
  }

  // import.meta、obj.import(...)、fooImport(...)、注释/字符串里的 import(...) 都不是动态导入
  const nonImport = [
    "const u = import.meta.url;\n",
    'const r = obj.import(dynamicArg);\n',
    'const q = fooImport(dynamicArg);\n',
    "// import(dynamicArg)\n/* import(dynamicArg) */\nconst s = 'import(dynamicArg)';\n",
  ];
  for (const code of nonImport) {
    const r = selectTests({
      changedFiles: ['ts-src/x.ts'],
      tests: [...DEFAULT_SMOKE, 'test/not-dyn.test.js'],
      readText: (t) => (t === 'test/not-dyn.test.js' ? code : ''),
    });
    assert.equal(r.mode, 'affected', `不应误报动态导入：${JSON.stringify(code)}`);
    assert.ok(!r.selected.includes('test/not-dyn.test.js'));
  }

  // 变量动态 import 与字面量命中同时存在时，仍以全量回退为准
  const mixed = selectTests({
    changedFiles: ['ts-src/x.ts'],
    tests: [...DEFAULT_SMOKE, 'test/dyn-lit.test.js', 'test/dyn-var.test.js'],
    readText: (t) => (t === 'test/dyn-lit.test.js' ? "await import('../src/x.js');\n" : 'const m = await import(dynamicVar);\n'),
  });
  assert.equal(mixed.mode, 'full');
});

test('TA-24 CLI --list --files：动态 import 变量参数回退全量且摘要写明原因', () => {
  const dir = makeIsolatedRepo('ta-dyn-');
  try {
    fs.mkdirSync(path.join(dir, 'ts-src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ts-src/x.ts'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(dir, 'src/x.js'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(dir, 'test/dyn-var.test.js'), 'const p = process.env.P; await import(p);\n');
    writeMinimalTests(dir);
    const res = runScriptCli(dir, ['--list', '--files', 'ts-src/x.ts']);
    assert.equal(res.status, 0, `stderr=${res.stderr}`);
    const lines = res.stdout.split(/\r?\n/).filter(Boolean);
    assert.match(lines[0], /^\[test:affected\] base=\(files\) changed=1 selected=\d+\/\d+ mode=full reason=full fallback: unresolvable dynamic path ref/);
    assert.match(lines[0], /动态 import 参数无法静态确定/);
    assert.ok(lines.includes('test/dyn-var.test.js'), '--list 回退全量应列出该测试');
    assert.ok(lines.includes('test/config.test.js'), '--list 回退全量应列出 smoke 之外的测试');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* ------------------------------------------------------------------ */
/* 042 动态 import 常量表达式 / 嵌套 / 拼接扫描回归                       */
/* ------------------------------------------------------------------ */

test('TA-25 动态 import 常量表达式折叠：拼接/嵌套模板/括号精确命中对应源文件', () => {
  const { pathIndex, basenameIndex } = makeIndexes(['ts-src/x.ts', 'ts-src/y.ts', 'ts-src/host.ts']);
  const cases = [
    ['字符串+字符串', "await import('../src/' + 'x.js');"],
    ['模板插值字面量', "await import(`../src/${'x'}.js`);"],
    ['字符串+无插值模板', "await import('../src/' + `x.js`);"],
    ['模板内拼接', "await import(`../src/${'x' + '.js'}`);"],
    ['括号表达式', "await import(('../src/' + 'x.js'));"],
    ['模板内嵌套模板', "await import(`../src/${`x`}.js`);"],
  ];
  for (const [label, code] of cases) {
    const r = analyzeTestRefs('test/sample.test.js', code, pathIndex, basenameIndex);
    assert.deepEqual([...r.hits], ['ts-src/x.ts'], `${label} 应精确命中 x，实际 ${JSON.stringify([...r.hits])}`);
    assert.equal(r.unresolvable.length, 0, `${label} 不应回退：${r.unresolvable}`);
  }
  const sel = selectTests({
    changedFiles: ['ts-src/x.ts'],
    tests: [...DEFAULT_SMOKE, 'test/const-fold.test.js'],
    readText: (t) => (t === 'test/const-fold.test.js' ? "await import('../src/' + 'x.js');\n" : ''),
  });
  assert.equal(sel.mode, 'affected');
  assert.ok(sel.selected.includes('test/const-fold.test.js'));
});

test('TA-26 动态 import 不可求值拼接/嵌套条件/未知函数一律 unresolvable 并回退全量', () => {
  const { pathIndex, basenameIndex } = makeIndexes(['ts-src/x.ts', 'ts-src/y.ts']);
  const cases = [
    ['变量拼接', "await import('../src/' + name + '.js');", /动态 import 参数无法静态确定/],
    ['模板嵌套条件', "await import(`../src/${cond ? 'a' : 'b'}.js`);", /动态 import 模板插值无法静态确定/],
    ['括号嵌套条件模板', "await import((`../src/${cond ? 'a' : 'b'}.js`));", /动态 import 模板插值无法静态确定/],
    ['顶层条件表达式', "await import(cond ? '../src/x.js' : '../src/y.js');", /动态 import 参数无法静态确定/],
    ['未知函数调用', 'await import(getPath());', /动态 import 参数无法静态确定/],
    ['数组 join 调用', "await import(['../src','x.js'].join('/'));", /动态 import 参数无法静态确定/],
    ['深度超限括号', `await import(${'('.repeat(40)}'../src/x.js'${')'.repeat(40)});`, /动态 import 参数无法静态确定/],
    ['长度超限表达式', `await import('../src/' + '${'a'.repeat(5000)}');`, /动态 import 参数无法静态确定/],
  ];
  for (const [label, code, re] of cases) {
    const refs = analyzeTestRefs('test/sample.test.js', code, pathIndex, basenameIndex);
    assert.ok(refs.unresolvable.length > 0, `${label} 应记 unresolvable`);
    assert.match(refs.unresolvable[0], re, `${label} 原因应可 grep：${refs.unresolvable[0]}`);
    const r = selectTests({
      changedFiles: ['ts-src/x.ts'],
      tests: [...DEFAULT_SMOKE, 'test/dyn.test.js'],
      readText: (t) => (t === 'test/dyn.test.js' ? code : ''),
    });
    assert.equal(r.mode, 'full', `${label} 应回退全量`);
    assert.equal(r.full, true);
    assert.match(r.reason, /full fallback: unresolvable dynamic path ref/);
  }
});

test('TA-27 字面量命中与不可求值拼接并存仍全量回退；简单标识符插值沿用保守超集', () => {
  const mixed = selectTests({
    changedFiles: ['ts-src/x.ts'],
    tests: [...DEFAULT_SMOKE, 'test/lit.test.js', 'test/dyn-concat.test.js'],
    readText: (t) => {
      if (t === 'test/lit.test.js') return "await import('../src/x.js');\n";
      if (t === 'test/dyn-concat.test.js') return "await import('../src/' + name + '.js');\n";
      return '';
    },
  });
  assert.equal(mixed.mode, 'full');
  assert.equal(mixed.full, true);
  assert.match(mixed.reason, /unresolvable dynamic path ref/);
  assert.ok(mixed.reason.includes('test/dyn-concat.test.js'));

  const { pathIndex, basenameIndex } = makeIndexes(['ts-src/x.ts', 'ts-src/y.ts']);
  const simple = analyzeTestRefs('test/sample.test.js', 'await import(`../${dir}/x.js`);', pathIndex, basenameIndex);
  assert.ok(simple.hits.has('ts-src/x.ts'));
  assert.equal(simple.unresolvable.length, 0, '简单标识符插值沿用 037 保守超集，不触发全量回退');
});

test('TA-28 缓存参数不改 URL 路径；未绑定和被重写的 URL 仍回退', () => {
  const tests = ['test/a.test.js', 'test/b.test.js'];
  const select = code => selectTests({ tests, changedFiles: ['src/x.js'], readText: file => file === tests[0] ? code : '' });
  for (const code of [
    "const u = new URL('../src/x.js', import.meta.url); u.searchParams.set('v', Date.now()); await import(u.href);",
    "await import('../src/x.js?t=' + Date.now());",
  ]) {
    const r = select(code);
    assert.equal(r.mode, 'affected', r.reason);
    assert.deepEqual(r.selected, [tests[0]]);
  }
  for (const code of ['import(u.href)', "const u = new URL('../src/x.js', import.meta.url); u.pathname = pick(); import(u.href);"]) {
    assert.equal(select(code).mode, 'full');
  }
});

test('TA-29 删除源码旧路径仍命中，动态读盘保守包含使用者，静态拼接通用名精确命中', () => {
  const texts = [
    "fs.readFileSync('src/deep/' + 'index.js')",
    "await fs.promises.readFile(resolve(root, folder, name))",
    "await import('../src/deep/index.js')",
    "fs.readFileSync('src/other/index.js')",
  ];
  const tests = texts.map((_, i) => 'test/r' + i + '.test.js');
  const result = selectTests({ tests, changedFiles: ['ts-src/deep/index.ts'], readText: f => texts[tests.indexOf(f)] });
  assert.equal(result.mode, 'affected');
  assert.deepEqual(result.selected, tests.slice(0, 3));
});

test('TA-30 未知配置和清单回退全集；读测试失败不能返回残缺集合', () => {
  for (const file of ['src/manifest.json', 'tsconfig.build.json', '.github/workflows/ci.yml', 'plugins/a/manifest.json', 'unknown.ini']) {
    assert.deepEqual(selectTests({ tests: UNIVERSE, changedFiles: [file] }).selected, [...UNIVERSE].sort());
  }
  const orphan = selectTests({ tests: UNIVERSE, changedFiles: ['src/orphan.js'], readText, expandSources: files => files });
  assert.equal(orphan.mode, 'full', '没有可追踪的引用不能只跑 smoke');
  const r = selectTests({ tests: UNIVERSE, changedFiles: ['src/x.js'], readText: () => { throw Error('fixture missing'); } });
  assert.equal(r.mode, 'full');
  assert.match(r.reason, /fixture missing/);
});

test('TA-31 真实 git 删除、间接导入和失效清单：不漏转导出，不对空全集报绿', () => {
  const dir = makeIsolatedRepo('ta-delete-');
  try {
    for (const sub of ['src', 'test']) fs.mkdirSync(path.join(dir, sub));
    const put = (name, code) => fs.writeFileSync(path.join(dir, name), code);
    put('src/removed.js', 'export const name = 1;');
    put('src/consumer.js', "export * from './removed.js';");
    put('src/cycle.js', "export * from './consumer.js';");
    fs.appendFileSync(path.join(dir, 'src/consumer.js'), "export * from './cycle.js';");
    put('test/consumer.test.js', "import '../src/consumer.js'");
    put('test/cycle.test.js', "import '../src/cycle.js'");
    put('test/unrelated.test.js', "import 'node:test'");
    gitIn(dir, ['add', '.']);
    gitIn(dir, ['commit', '-qm', 'base']);
    fs.unlinkSync(path.join(dir, 'src/removed.js'));
    const cli = runScriptCli(dir, ['--base', 'HEAD', '--list']);
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /mode=affected/);
    assert.match(cli.stdout, /test\/consumer\.test\.js/);
    assert.match(cli.stdout, /test\/cycle\.test\.js/);
    assert.doesNotMatch(cli.stdout, /test\/unrelated\.test\.js/);
    fs.unlinkSync(path.join(dir, 'test/consumer.test.js'));
    fs.unlinkSync(path.join(dir, 'test/cycle.test.js'));
    fs.unlinkSync(path.join(dir, 'test/unrelated.test.js'));
    assert.equal(runScriptCli(dir, ['--full']).status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('TA-32 读盘参数里嵌套的动态导入仍会触发全量回退', () => {
  const tests = ['test/read.test.js', 'test/other.test.js'];
  const code = 'fs.readFile((await import /* nested */ (unknown)).path)';
  const r = selectTests({ tests, changedFiles: ['src/x.js'], readText: file => file === tests[0] ? code : '' });
  assert.equal(r.mode, 'full');
  assert.match(r.reason, /unresolvable dynamic path ref in test\/read/);
  assert.deepEqual(r.selected, [...tests].sort());
});
