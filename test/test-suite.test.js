import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, globSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stopChild, tempDir, waitFor } from './fixtures.js';
import { plan, partition } from '../scripts/test-suite.mjs';
import { killGroup } from '../scripts/test-suite/trees.mjs';
import { listTests } from '../scripts/test-affected.mjs';

test('并行默认覆盖原 glob 全集，保留 120s 超时和显式 4 路复现', () => {
  const all = listTests(process.cwd());
  const selected = plan([], all);
  assert.equal(selected.timeout, 120000);
  assert.equal(selected.fileTimeout, 120000);
  assert.equal(plan(['--file-timeout', '2000'], all).timeout, 120000);
  assert.ok(selected.jobs > 0 && selected.jobs <= 8);
  assert.equal(plan(['--jobs', '4'], all).jobs, 4);
  assert.deepEqual([...selected.files].sort(), globSync('test/**/*.test.js').map(p => p.replaceAll('\\', '/')).sort());
});

test('分片确定性、无重漏、重文件分开；报告过期也不漏新文件', () => {
  const files = ['a', 'b', 'c', 'd', 'new'];
  const costs = { a: 900, b: 800, c: 700, d: 600, removed: 8000 };
  const shards = partition(files, 3, costs);
  assert.deepEqual(partition([...files].reverse(), 3, costs), shards);
  assert.deepEqual(shards.flatMap(s => s.files).sort(), files);
  assert.deepEqual(shards.map(s => s.files[0]), ['a', 'b', 'c']);
  assert.deepEqual(shards.map(s => s.ms), [900, 1300, 1300]);
  assert.throws(() => partition(files, 1, { a: -2 }), /无效耗时/);
});

test('分片和压力参数拒绝空集、未知文件、越界片号和非法并行度', () => {
  for (const args of [['--shard', '0/2'], ['--shard', '3/2'], ['--shard', '1/3'],
    ['--shard', 'x'], ['--repeat', '-1'], ['--jobs', '0'], ['unknown.js'],
    ['--file-timeout', '0'], ['--file-timeout', '2147483648']]) {
    assert.throws(() => plan(args, ['a', 'b']));
  }
  assert.throws(() => plan([], []));
});

test('POSIX 只终止独立进程组，拒绝危险组号，仅忽略已退出的组', () => {
  const calls = [];
  const send = (...args) => calls.push(args);
  for (const pid of [0, 1, -23, undefined, NaN]) assert.throws(() => killGroup(pid, send), /Invalid/);
  killGroup(42, send);
  assert.deepEqual(calls, [[-42, 'SIGKILL']]);
  const fail = code => () => { throw Object.assign(Error(code), { code }); };
  assert.doesNotThrow(() => killGroup(42, fail('ESRCH')));
  assert.throws(() => killGroup(42, fail('EPERM')), /EPERM/);
});

function suiteCopy(t) {
  const cwd = tempDir(t);
  for (const dir of ['scripts', 'test']) mkdirSync(join(cwd, dir));
  for (const name of ['test-suite.mjs', 'test-affected.mjs']) {
    copyFileSync(join('scripts', name), join(cwd, 'scripts', name));
  }
  // Copy just the runner files, without inheriting directory metadata.
  const helpers = 'scripts/test-suite';
  mkdirSync(join(cwd, helpers));
  for (const name of readdirSync(helpers)) copyFileSync(join(helpers, name), join(cwd, helpers, name));
  return cwd;
}

function runSuite(cwd, args, env = process.env) {
  const options = { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 30000 };
  const child = spawnSync(process.execPath, ['scripts/test-suite.mjs', ...args, '--report', 'report.json'], options);
  assert.ifError(child.error);
  return child;
}

test('独立子进程首轮失败次轮通过：记录 flake，整体仍非零；报告可再分片', (t) => {
  const cwd = suiteCopy(t);
  writeFileSync(join(cwd, 'test', 'flaky.test.js'), `
    const fs = require('node:fs');
    require('node:test')('flaky fixture', () => {
      if (fs.existsSync('marker')) return;
      fs.writeFileSync('marker', '1');
      throw Error('expected first failure');
    });`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('NODE_TEST')));
  const child = runSuite(cwd, ['--repeat', '2'], env);
  assert.equal(child.status, 1, child.stdout + child.stderr);
  const report = JSON.parse(readFileSync(join(cwd, 'report.json'), 'utf8'));
  assert.deepEqual(report.runs.map(r => r.ok), [false, true]);
  assert.equal(report.ok, false);
  assert.equal(report.flakes.length, 1);
  assert.equal(report.flakes[0].fail, 1);
  assert.equal(report.flakes[0].pass, 1);
  assert.match(report.flakes[0].id, /flaky fixture/);
  assert.equal(plan(['--timings', join(cwd, 'report.json')], ['test/flaky.test.js']).ms, report.timings['test/flaky.test.js']);
});

function isolationFixture(cwd, name) {
  writeFileSync(join(cwd, 'test', name + '.test.js'), `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const test = require('node:test');
    test('isolation', () => {
      const e = process.env;
      assert.equal(e.TZ, 'UTC');
      assert.equal(e.DSH_ROOST_DATA, undefined);
      assert.equal(e.DSH_ROOST_DEBOUNCER_OFFLINE, '1');
      assert.equal(e.QQ_APP_ID, undefined);
      assert.equal(e.HOME, e.USERPROFILE);
      assert.equal(e.TEMP, e.TMP);
      assert.equal(e.TEMP, e.TMPDIR);
      assert.equal(e.npm_config_offline, 'true');
      assert.equal(require('node:path').dirname(e.PSModuleAnalysisCachePath), e.XDG_CACHE_HOME);
      const dirs = [e.HOME, e.TEMP, e.APPDATA, e.LOCALAPPDATA, e.ROOST_LAUNCHER_DIR, e.npm_config_cache];
      assert.ok(dirs.every(p => fs.existsSync(p) && p !== process.cwd()));
      fs.appendFileSync('${name}.jsonl', JSON.stringify(dirs) + '\\n');
    });
    test.skip('fixture skip', () => {});
    test.todo('fixture todo');
  `);
}

test('并行与重复轮次各用独立目录，清掉业务变量和外部缓存，保留时区和跳过计数', t => {
  const cwd = suiteCopy(t);
  const env = { ...process.env, TZ: 'UTC', DSH_ROOST_DATA: cwd, DSH_ROOST_DEBOUNCER_OFFLINE: '0', ROOST_LAUNCHER_DIR: cwd, QQ_APP_ID: 'dummy' };
  for (const name of ['a', 'b']) isolationFixture(cwd, name);
  const child = runSuite(cwd, ['--repeat', '2', '--jobs', '2'], env);
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.equal(existsSync(join(cwd, 'Microsoft')), false);
  const dirs = ['a', 'b'].flatMap(name => readFileSync(join(cwd, name + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse));
  assert.equal(new Set(dirs.flat()).size, 24);
  assert.ok(dirs.flat().every(p => !existsSync(dirname(p))));
  const report = JSON.parse(readFileSync(join(cwd, 'report.json'), 'utf8'));
  assert.equal(report.zone, 'UTC');
  for (const { counts } of report.runs) {
    assert.equal(counts.tests, 6);
    assert.equal(counts.passed, 2);
    assert.equal(counts.skipped, 2);
    assert.equal(counts.todo, 2);
  }
});

function treeFixture(cwd, name, action) {
  const grandchild = `
    require('node:fs').writeFileSync('${name}.json', JSON.stringify([process.ppid, process.pid]));
    setTimeout(() => {}, 20000);`;
  const descendant = `
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}],
      { windowsHide: true, stdio: 'inherit' });`;
  writeFileSync(join(cwd, 'test', name + '.test.js'), `
    const fs = require('node:fs');
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}],
      { windowsHide: true, stdio: 'inherit' });
    fs.writeFileSync('${name}.home', process.env.HOME);
    const poll = setInterval(() => {
      if (!fs.existsSync('${name}.json')) return;
      clearInterval(poll);
      ${action}
    }, 10);`);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    if (process.platform !== 'linux') return true;
    return !/\) Z /.test(readFileSync('/proc/' + pid + '/stat', 'utf8'));
  } catch (error) {
    if (['ESRCH', 'ENOENT'].includes(error.code)) return false;
    throw error;
  }
}

async function checkTrees(cwd) {
  for (const name of ['crash', 'hang']) {
    const pids = JSON.parse(readFileSync(join(cwd, name + '.json'), 'utf8'));
    assert.equal(pids.length, 2);
    await waitFor(() => pids.every(pid => !alive(pid)), 3000, name + ' descendants');
    const home = readFileSync(join(cwd, name + '.home'), 'utf8');
    assert.equal(existsSync(dirname(home)), false);
  }
}

function shardFixtures(cwd) {
  // Equal weights alternate in sorted order. All of shard 1 must remain untouched.
  for (const name of ['aa', 'dd', 'ii', 'xx']) {
    writeFileSync(join(cwd, 'test', name + '.test.js'), "throw Error('wrong shard');");
  }
  treeFixture(cwd, 'crash', 'process.exit(9);');
  treeFixture(cwd, 'hang', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);');
  writeFileSync(join(cwd, 'test/zero.test.js'), 'process.exit(0);');
  writeFileSync(join(cwd, 'test/ok.test.js'), "require('node:test')('next', () => {});");
}

function checkReport(cwd) {
  const { shard, runs: [run] } = JSON.parse(readFileSync(join(cwd, 'report.json'), 'utf8'));
  assert.equal(shard, '2/2');
  assert.equal(run.ok, false);
  assert.equal(run.files[0].code, 9);
  assert.deepEqual(run.files.map(f => f.status), ['missing-summary', 'timeout', 'passed', 'missing-summary']);
  assert.equal(run.fileProcessesMeasured, 4);
  assert.equal(run.counts.passed, 1);
  assert.equal(run.counts.failed, 3);
  assert.equal(run.failures.length, 3);
  assert.ok(run.timings['test/hang.test.js'] < 15000);
}

test('分片异常退出及事件循环卡死会回收整棵子树，后续文件可执行，外部兄弟进程存活', async t => {
  const cwd = suiteCopy(t);
  const sibling = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { windowsHide: true });
  t.after(() => stopChild(sibling));
  shardFixtures(cwd);
  const child = runSuite(cwd, ['--shard', '2/2', '--jobs', '1', '--file-timeout', '4000']);
  assert.equal(child.status, 1, child.stdout + child.stderr);
  assert.match(child.stderr, /shard=2\/2 run=1 file=test\/hang.test.js running elapsed=/);
  assert.match(child.stderr, /shard=2\/2 run=1 file=test\/hang.test.js hard-timeout/);
  assert.match(child.stdout, /file=test\/ok.test.js end status=passed/);
  assert.doesNotMatch(child.stdout, /wrong shard/);
  checkReport(cwd);
  await checkTrees(cwd);
  assert.ok(alive(sibling.pid));
});
