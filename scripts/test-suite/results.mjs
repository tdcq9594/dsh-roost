import { readFileSync } from 'node:fs';

const emptyCounts = { tests: 0, failed: 0, passed: 0, cancelled: 0, skipped: 0, todo: 0, topLevel: 0, suites: 0 };

function loadResult(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return { cases: [], error: error.code ?? 'invalid result' };
  }
}

function statusOf(exit, result) {
  if (exit.reason) return exit.reason;
  if (result.error) return 'missing-summary';
  if (!result.counts?.tests) return 'empty';
  if (exit.code !== 0 || !result.success) return 'failed';
  return 'passed';
}

export function fileResult(file, path, exit, ms) {
  const result = loadResult(path);
  const status = statusOf(exit, result);
  const detail = exit.error ?? result.error;
  const info = { file, status, ms, code: exit.code, signal: exit.signal, detail };
  return { ...result, info };
}

function recordCases({ cases, info }, history, slow) {
  const failures = [];
  for (const { file, line, column, name, ms, failed } of cases) {
    const id = [file, line, column, name].join(':');
    const tally = history.get(id) ?? { pass: 0, fail: 0 };
    if (failed) {
      tally.fail++;
      failures.push(id);
    } else {
      tally.pass++;
    }
    history.set(id, tally);
    slow.push({ file, line, name, ms });
  }
  // A file-level failure may have no corresponding test:fail event.
  if (!failures.length && info.status !== 'passed') failures.push(info.file);
  return failures;
}

function addCounts(totals, result) {
  const counts = { ...emptyCounts, ...result.counts };
  for (const key of Object.keys(totals)) totals[key] += counts[key];
  // Count a missing file failure once, without duplicating node:test's own counts.
  if (result.info.status === 'passed') return;
  if (counts.failed || counts.cancelled) return;
  totals.tests++;
  totals.topLevel++;
  totals.failed++;
}

export function roundReport(results, history, wallMs) {
  const counts = { ...emptyCounts };
  const slow = [];
  for (const result of results) addCounts(counts, result);
  const files = results.map(result => result.info);
  const failures = results.flatMap(result => recordCases(result, history, slow));
  const timings = Object.fromEntries(files.map(({ file, ms }) => [file, ms]));
  const slowest = slow.sort((a, b) => b.ms - a.ms).slice(0, 20);
  return {
    ok: counts.tests > 0 && !failures.length, counts, wallMs, failures, files,
    timings, fileProcessesMeasured: files.length, slowest,
  };
}

function averageTimings(files, runs) {
  const timings = {};
  for (const file of files) {
    const sum = runs.reduce((total, run) => total + run.timings[file], 0);
    timings[file] = Math.round(sum / runs.length);
  }
  return timings;
}

export function suiteReport(options, runs, history) {
  const timings = averageTimings(options.files, runs);
  const flakes = [...history].filter(([, x]) => x.fail && x.pass).map(([id, x]) => ({ id, ...x }));
  return {
    node: process.version, zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    jobs: options.jobs, shard: options.shard, fileTimeout: options.fileTimeout,
    ok: runs.every(r => r.ok), timings, runs, flakes,
  };
}
