import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { sandbox } from './environment.mjs';
import { fileResult, roundReport, suiteReport } from './results.mjs';
import { processTrees } from './trees.mjs';

const reporter = new URL('./reporter.mjs', import.meta.url).href;
const elapsed = start => Math.max(1, Math.round(performance.now() - start));

function launch(ctx, env, file) {
  const { trees, root, timeout } = ctx;
  const args = [...trees.args, '--test', '--experimental-test-isolation=none',
    '--test-timeout=' + timeout, '--test-reporter=' + reporter, file];
  if (process.platform === 'win32') env.SUITE_GATE = '1';
  return spawn(process.execPath, args, { ...trees.options, cwd: root, env });
}

function watch(ctx, label, start) {
  const { fileTimeout, signal } = ctx;
  const { promise: interrupt, resolve } = Promise.withResolvers();
  const abort = () => resolve({ reason: 'interrupted' });
  signal.addEventListener('abort', abort, { once: true });
  const heartbeat = setInterval(() => {
    console.error(`${label} running elapsed=${elapsed(start)}ms limit=${fileTimeout}ms`);
  }, Math.min(15000, Math.ceil(fileTimeout / 2)));
  const timer = setTimeout(() => {
    console.error(`${label} hard-timeout elapsed=${elapsed(start)}ms limit=${fileTimeout}ms`);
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
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Error(label + ' process tree did not exit after termination'));
    }, 5000);
  });
  try {
    return await Promise.race([exited, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function monitor(child, ctx, label, start, exited) {
  const clock = watch(ctx, label, start);
  try {
    const closeTree = await ctx.trees.attach(child);
    const result = await Promise.race([exited, clock.interrupt]);
    return { closeTree, result };
  } finally {
    clock.dispose();
  }
}

async function supervise(child, ctx, label, start) {
  const exited = once(child, 'exit').then(([code, signal]) => ({ code, signal }),
    error => ({ reason: 'spawn-error', error: error.message }));
  if (!child.pid) return exited;
  try {
    const { closeTree, result } = await monitor(child, ctx, label, start, exited);
    // Even an already-exited root may have left descendants holding inherited pipes.
    await closeTree();
    return { ...await waitForExit(exited, label), ...result };
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
}

async function runFile(ctx, file) {
  const label = `[suite] shard=${ctx.shard} run=${ctx.round} file=${file}`;
  const box = sandbox(ctx.root);
  const resultPath = join(box.root, 'result.json');
  const start = performance.now();
  try {
    console.log(label + ' start');
    const child = launch(ctx, { ...box.env, SUITE_RESULT: resultPath }, file);
    const exit = await supervise(child, ctx, label, start);
    const result = fileResult(file, resultPath, exit, elapsed(start));
    console.log(`${label} end status=${result.info.status} ms=${result.info.ms} code=${exit.code} signal=${exit.signal}`);
    return result;
  } finally {
    box.dispose();
  }
}

async function runRound(ctx, history) {
  const start = performance.now();
  const results = [];
  const queue = ctx.files.entries();
  async function worker() {
    for (const [index, file] of queue) {
      ctx.signal.throwIfAborted();
      results[index] = await runFile(ctx, file);
    }
  }
  const workers = Array.from({ length: Math.min(ctx.jobs, ctx.files.length) }, worker);
  try {
    await Promise.all(workers);
    ctx.signal.throwIfAborted();
  } catch (error) {
    ctx.controller.abort(error);
    await Promise.allSettled(workers);
    throw error;
  }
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

export async function executeSuite(options, root, controller) {
  const box = sandbox(root);
  try {
    const trees = await processTrees(box.env);
    try {
      return await runRounds({ ...options, root, controller, signal: controller.signal, trees });
    } finally {
      await trees.close();
    }
  } finally {
    box.dispose();
  }
}
