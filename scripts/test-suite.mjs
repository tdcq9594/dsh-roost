#!/usr/bin/env node
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { availableParallelism } from 'node:os';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listTests, DEFAULT_TIMEOUT } from './test-affected.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
// D6 首次采样的重文件（毫秒，已扣除修掉的等待）。本机报告可覆盖，新增文件不会被过滤。
const SEED = {
  'test/routes.test.js': 23800, 'test/sandbox.test.js': 13300,
  'test/nav-tab-rename.test.js': 10300, 'test/test-affected.test.js': 8900,
  'test/setup.test.js': 8900, 'test/sandbox-dsh.test.js': 8600,
  'test/ext-market-update-all.test.js': 8300, 'test/client-market-008.test.js': 7200,
  'test/upstream.test.js': 6300, 'test/delegation-live-eligibility.test.js': 6000,
  'test/memory.test.js': 5700, 'test/bg-timer-b3a.test.js': 5600,
  'test/memory-review-wiring.test.js': 5600, 'test/ext-worker.test.js': 5300,
  'test/memory-browse-semantic.test.js': 5300, 'test/delegation-wiring.test.js': 5100,
};

function positive(value, key) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error(key + ' 需要正整数');
  return Number(value);
}

// Longest processing time first. Sort the inputs so identical manifests give identical shards.
export function partition(files, count, timings = {}) {
  if (!Number.isInteger(count) || count < 1 || count > files.length) throw Error('分片数必须在 1 和文件数之间');
  const shards = Array.from({ length: count }, () => ({ files: [], ms: 0 }));
  const weighted = [...files].sort().map(file => {
    const ms = timings[file] ?? SEED[file] ?? 500;
    if (!Number.isFinite(ms) || ms <= 0) throw Error('无效耗时：' + file);
    return { file, ms };
  });
  for (const { file, ms } of weighted.sort((a, b) => b.ms - a.ms)) {
    const shard = shards.reduce((a, b) => a.ms <= b.ms ? a : b);
    shard.files.push(file);
    shard.ms += ms;
  }
  return shards;
}

export function plan(argv, all) {
  const { values: opts, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    jobs: { type: 'string' }, shard: { type: 'string' }, timings: { type: 'string' },
    report: { type: 'string' }, repeat: { type: 'string' }, list: { type: 'boolean' },
  } });
  const jobs = positive(opts.jobs ?? Math.max(1, Math.min(8, availableParallelism() - 1)), '--jobs');
  const repeat = positive(opts.repeat ?? 1, '--repeat');
  const shard = opts.shard ?? '1/1';
  if (!/^\d+\/\d+$/.test(shard)) throw Error('--shard 需要 i/n');
  const [index, count] = shard.split('/').map(n => positive(n, '--shard'));
  if (index > count) throw Error('--shard 序号越界');
  const files = positionals.length ? [...new Set(positionals.map(p => p.replaceAll('\\', '/')))] : all;
  for (const file of files) if (!all.includes(file)) throw Error('未知测试文件：' + file);
  const timings = opts.timings ? JSON.parse(readFileSync(opts.timings, 'utf8')).timings : {};
  if (!timings || Array.isArray(timings) || typeof timings !== 'object') throw Error('报告缺少 timings');
  const selected = partition(files, count, timings)[index - 1];
  return { ...selected, jobs, repeat, shard, list: opts.list, report: opts.report, timeout: DEFAULT_TIMEOUT };
}

function relative(file) {
  return path.relative(ROOT, file).replaceAll('\\', '/');
}

// Durations of file processes include startup and teardown. Older Node 22 can lack
// test:complete for file wrappers, so fall back to the sum of top-level case durations.
async function oneRun({ files, jobs, timeout }, history) {
  const start = performance.now();
  const walls = new Map();
  const sums = new Map();
  const slow = [];
  const failures = [];
  let summary;
  const stream = run({ files: files.map(file => path.join(ROOT, file)), concurrency: jobs, timeout });
  stream.on('test:complete', d => {
    if (d.file && d.line === 1 && d.column === 1 && path.resolve(d.name) === d.file) {
      walls.set(relative(d.file), d.details.duration_ms);
    }
  });
  function record(d, failed) {
    const file = d.file ? relative(d.file) : '(runner)';
    const ms = d.details.duration_ms;
    if (!d.nesting) sums.set(file, (sums.get(file) ?? 0) + ms);
    if (d.todo || d.skip) return;
    const id = [file, d.line, d.column, d.name].join(':');
    if (!history.has(id)) history.set(id, { pass: 0, fail: 0 });
    history.get(id)[failed ? 'fail' : 'pass']++;
    if (failed) failures.push(id);
    slow.push({ file, line: d.line, name: d.name, ms });
  }
  stream.on('test:pass', d => record(d, false));
  stream.on('test:fail', d => record(d, true));
  stream.on('test:summary', d => { if (!d.file) summary = d; });
  for await (const chunk of stream.compose(spec)) process.stdout.write(chunk);
  const timings = {};
  for (const file of files) timings[file] = Math.max(1, Math.round(walls.get(file) ?? sums.get(file) ?? 1));
  return {
    ok: summary?.success === true && summary.counts.tests > 0 && !failures.length,
    counts: summary?.counts, wallMs: Math.round(performance.now() - start), timings,
    fileProcessesMeasured: walls.size, failures, slowest: slow.sort((a, b) => b.ms - a.ms).slice(0, 20),
  };
}

export async function execute(options) {
  const history = new Map();
  const runs = [];
  for (let i = 0; i < options.repeat; i++) runs.push(await oneRun(options, history));
  const timings = Object.fromEntries(options.files.map(file => [
    file, Math.round(runs.reduce((sum, r) => sum + r.timings[file], 0) / runs.length),
  ]));
  const flakes = [...history].filter(([, x]) => x.fail && x.pass).map(([id, x]) => ({ id, ...x }));
  return {
    node: process.version, zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    jobs: options.jobs, shard: options.shard, ok: runs.every(r => r.ok), timings, runs, flakes,
  };
}

async function main() {
  const options = plan(process.argv.slice(2), listTests(ROOT));
  const { jobs, shard, files, timeout, repeat } = options;
  console.log(`[suite] shard=${shard} files=${files.length} jobs=${jobs} timeout=${timeout} repeat=${repeat}`);
  if (options.list) return console.log(files.join('\n'));
  const report = await execute(options);
  if (options.report) writeFileSync(options.report, JSON.stringify(report, null, 2) + '\n');
  console.log(`[suite] runs=${repeat} flakes=${report.flakes.length} ok=${report.ok}`);
  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(e); process.exitCode = 2; });
}
