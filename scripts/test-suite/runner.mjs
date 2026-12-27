import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { sandbox } from './environment.mjs';
import { fileResult, roundReport, suiteReport } from './results.mjs';
import { processTrees } from './trees.mjs';

const reporter = new URL('./reporter.mjs', import.meta.url).href;
const elapsed = start => Math.max(1, Math.round(performance.now() - start));

async function inSandbox(root, run) {
  const box = sandbox(root);
  try {
    return await run(box);
  } finally {
    box.dispose();
  }
}

function launch(ctx, env, file) {
  const { trees, root, timeout } = ctx;
  const args = [...trees.args, '--test', '--experimental-test-isolation=none',
    '--test-timeout=' + timeout, '--test-reporter=' + reporter, file];
  if (process.platform === 'win32') env.SUITE_GATE = '1';
  return spawn(process.execPath, args, { ...trees.options, cwd: root, env });
}

function watch({ fileTimeout, signal }, { label, start }) {
  const { promise: interrupt, resolve } = Promise.withResolvers();
  const abort = () => resolve({ reason: 'interrupted' });
  const log = event => console.error(`${label} ${event} elapsed=${elapsed(start)}ms limit=${fileTimeout}ms`);
  const interval = Math.min(15000, Math.ceil(fileTimeout / 2));
  signal.addEventListener('abort', abort, { once: true });
  const heartbeat = setInterval(log, interval, 'running');
  const timer = setTimeout(() => {
    log('hard-timeout');
    resolve({ reason: 'timeout' });
  }, Math.max(1, fileTimeout - elapsed(start)));
  return {
    interrupt,
    dispose() {
      clearInterval(heartbeat);
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    },
  };
}

async function waitForExit(exited, label) {
  const { promise: deadline, reject } = Promise.withResolvers();
  const error = Error(label + ' process tree did not exit after termination');
  const timer = setTimeout(reject, 5000, error);
  try {
    return await Promise.race([exited, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function monitor(ctx, task, exited) {
  const clock = watch(ctx, task);
  try {
    const closeTree = await ctx.trees.attach(task.child);
    const result = await Promise.race([exited, clock.interrupt]);
    return { closeTree, result };
  } finally {
    clock.dispose();
  }
}

async function supervise(ctx, task) {
  const { child, label } = task;
  const exited = once(child, 'exit').then(([code, signal]) => ({ code, signal }),
    error => ({ reason: 'spawn-error', error: error.message }));
  if (!child.pid) return exited;
  try {
    const { closeTree, result } = await monitor(ctx, task, exited);
    // Even an already-exited root may have left descendants holding inherited pipes.
    await closeTree();
    return { ...await waitForExit(exited, label), ...result };
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
}

async function runFile(ctx, file, box) {
  const label = `[suite] shard=${ctx.shard} run=${ctx.round} file=${file}`;
  const resultPath = join(box.root, 'result.json');
  const start = performance.now();
  console.log(label + ' start');
  const child = launch(ctx, { ...box.env, SUITE_RESULT: resultPath }, file);
  const exit = await supervise(ctx, { child, label, start });
  const result = fileResult(file, resultPath, exit, elapsed(start));
  const { status, ms, code, signal } = result.info;
  console.log(`${label} end status=${status} ms=${ms} code=${code} signal=${signal}`);
  return result;
}

// Workers share one iterator. Store by plan index, regardless of completion order.
async function worker(ctx, queue, results) {
  for (const [index, file] of queue) {
    ctx.signal.throwIfAborted();
    results[index] = await inSandbox(ctx.root, box => runFile(ctx, file, box));
  }
}

async function runFiles(ctx) {
  const results = [];
  const queue = ctx.files.entries();
  const length = Math.min(ctx.jobs, ctx.files.length);
  const workers = Array.from({ length }, () => worker(ctx, queue, results));
  try {
    await Promise.all(workers);
    ctx.signal.throwIfAborted();
    return results;
  } catch (error) {
    ctx.controller.abort(error);
    await Promise.allSettled(workers);
    throw error;
  }
}

async function runRound(ctx, history) {
  const start = performance.now();
  const results = await runFiles(ctx);
  const report = roundReport(results, history, elapsed(start));
  printTotals(report);
  console.log(`[suite] shard=${ctx.shard} run=${ctx.round} wallMs=${report.wallMs}`, JSON.stringify(report.counts));
  return report;
}

function printTotals({ counts, wallMs }) {
  const { tests, suites, passed: pass, failed: fail, cancelled, skipped, todo } = counts;
  const totals = { tests, suites, pass, fail, cancelled, skipped, todo, duration_ms: wallMs };
  for (const [key, value] of Object.entries(totals)) console.log(`ℹ ${key} ${value}`);
}

async function runRounds(ctx) {
  const history = new Map();
  const runs = [];
  for (let round = 1; round <= ctx.repeat; round++) {
    runs.push(await runRound({ ...ctx, round }, history));
  }
  return suiteReport(ctx, runs, history);
}

async function runWithTrees(ctx, env) {
  const trees = await processTrees(env);
  try {
    return await runRounds({ ...ctx, trees });
  } finally {
    await trees.close();
  }
}

export function executeSuite(options, root, controller) {
  const ctx = { ...options, root, controller, signal: controller.signal };
  return inSandbox(root, box => runWithTrees(ctx, box.env));
}
