#!/usr/bin/env node
import { executeSuite } from './test-suite/runner.mjs';
import { availableParallelism } from 'node:os';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listTests, DEFAULT_TIMEOUT } from './test-affected.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SIGNAL_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129, SIGBREAK: 131 };
const MAX_TIMER_MS = 2 ** 31 - 1;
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
  const n = Number(value);
  if (!Number.isSafeInteger(n) || !/^[1-9]\d*$/.test(value)) throw Error(key + ' 需要正整数');
  return n;
}

function weight(file, timings) {
  const estimate = SEED[file] ?? 500;
  const ms = timings[file] ?? estimate;
  if (!Number.isFinite(ms) || ms <= 0) throw Error('无效耗时：' + file);
  return { file, ms };
}

// Break ties by path, then by the original shard order.
const lighterShard = (first, next) => first.ms <= next.ms ? first : next;

function schedule(files, timings) {
  const weighted = [...files].sort().map(file => weight(file, timings));
  return weighted.sort((a, b) => b.ms - a.ms);
}

export function partition(files, count, timings = {}) {
  const validCount = Number.isInteger(count) && count >= 1;
  if (!validCount || count > files.length) throw Error('分片数必须在 1 和文件数之间');
  const shards = Array.from({ length: count }, () => ({ files: [], ms: 0 }));
  for (const { file, ms } of schedule(files, timings)) {
    const shard = shards.reduce(lighterShard);
    shard.files.push(file);
    shard.ms += ms;
  }
  return shards;
}

function readTimings(file) {
  if (!file) return {};
  const timings = JSON.parse(readFileSync(file, 'utf8'))?.timings;
  if (Object.prototype.toString.call(timings) !== '[object Object]') throw Error('报告缺少 timings');
  return timings;
}

function selectFiles(positionals, all) {
  if (!positionals.length) return all;
  const known = new Set(all);
  const files = [...new Set(positionals.map(p => p.replaceAll('\\', '/')))];
  const unknown = files.find(file => !known.has(file));
  if (unknown !== undefined) throw Error('未知测试文件：' + unknown);
  return files;
}

function selectShard(shard, files, timings) {
  if (!/^\d+\/\d+$/.test(shard)) throw Error('--shard 需要 i/n');
  const [index, count] = shard.split('/').map(n => positive(n, '--shard'));
  if (index > count) throw Error('--shard 序号越界');
  return partition(files, count, timings)[index - 1];
}

const cli = {
  jobs: { type: 'string', default: String(Math.max(1, Math.min(8, availableParallelism() - 1))) },
  shard: { type: 'string', default: '1/1' },
  repeat: { type: 'string', default: '1' },
  'file-timeout': { type: 'string', default: String(DEFAULT_TIMEOUT) },
  timings: { type: 'string' }, report: { type: 'string' }, list: { type: 'boolean' },
};

export function plan(argv, all) {
  const { values: opts, positionals } = parseArgs({ args: argv, allowPositionals: true, options: cli });
  const { shard, list, report } = opts;
  const jobs = positive(opts.jobs, '--jobs');
  const repeat = positive(opts.repeat, '--repeat');
  const fileTimeout = positive(opts['file-timeout'], '--file-timeout');
  if (fileTimeout > MAX_TIMER_MS) throw Error('--file-timeout 超出计时器范围');
  const files = selectFiles(positionals, all);
  const selected = selectShard(shard, files, readTimings(opts.timings));
  return { ...selected, jobs, repeat, shard, list, report, timeout: DEFAULT_TIMEOUT, fileTimeout };
}

export async function execute(options) {
  const controller = new AbortController();
  const stop = signal => controller.abort(Object.assign(new Error(signal), { signal }));
  const signals = Object.keys(SIGNAL_CODES);
  for (const signal of signals) process.on(signal, stop);
  try {
    return await executeSuite({ fileTimeout: options.timeout, ...options }, ROOT, controller);
  } finally {
    for (const signal of signals) process.off(signal, stop);
  }
}

async function main() {
  const options = plan(process.argv.slice(2), listTests(ROOT));
  const { jobs, shard, files, timeout, repeat } = options;
  console.log(`[suite] shard=${shard} files=${files.length} jobs=${jobs} timeout=${timeout} repeat=${repeat}`);
  if (options.list) return console.log(files.join('\n'));
  console.log(`[suite] isolation=per-file offline=true file-timeout=${options.fileTimeout}ms`);
  const report = await execute(options);
  if (options.report) writeFileSync(options.report, JSON.stringify(report, null, 2) + '\n');
  console.log(`[suite] runs=${repeat} flakes=${report.flakes.length} ok=${report.ok}`);
  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error('[suite]', error);
    process.exitCode = SIGNAL_CODES[error.signal] ?? 2;
  });
}
