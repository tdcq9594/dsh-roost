import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { globSync } from 'node:fs';
import { tempDir } from './fixtures.js';
import { plan, partition } from '../scripts/test-suite.mjs';
import { listTests } from '../scripts/test-affected.mjs';

test('并行默认覆盖原 glob 全集，保留 120s 超时和显式 4 路复现', () => {
  const all = listTests(process.cwd());
  const selected = plan([], all);
  assert.equal(selected.timeout, 120000);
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
    ['--shard', 'x'], ['--repeat', '-1'], ['--jobs', '0'], ['unknown.js']]) {
    assert.throws(() => plan(args, ['a', 'b']));
  }
  assert.throws(() => plan([], []));
});

test('独立子进程首轮失败次轮通过：记录 flake，整体仍非零；报告可再分片', (t) => {
  const cwd = tempDir(t);
  for (const dir of ['scripts', 'test']) mkdirSync(join(cwd, dir));
  for (const name of ['test-suite.mjs', 'test-affected.mjs']) {
    copyFileSync(join('scripts', name), join(cwd, 'scripts', name));
  }
  writeFileSync(join(cwd, 'test', 'flaky.test.js'), `
    const fs = require('node:fs');
    require('node:test')('flaky fixture', () => {
      if (fs.existsSync('marker')) return;
      fs.writeFileSync('marker', '1');
      throw Error('expected first failure');
    });`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('NODE_TEST')));
  const child = spawnSync(process.execPath, ['scripts/test-suite.mjs', '--repeat', '2', '--report', 'report.json'],
    { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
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
