import { readFileSync } from 'node:fs';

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

function addCases(history, failures, slow, cases) {
  for (const { file, line, column, name, ms, failed } of cases) {
    const id = [file, line, column, name].join(':');
    if (!history.has(id)) history.set(id, { pass: 0, fail: 0 });
    history.get(id)[failed ? 'fail' : 'pass']++;
    if (failed) failures.push(id);
    slow.push({ file, line, name, ms });
  }
}

function addCounts(counts, result) {
  for (const key of Object.keys(counts)) counts[key] += result.counts?.[key] ?? 0;
  // A crash, empty file or hard timeout can precede the node:test summary.
  if (result.info.status === 'passed' || result.counts?.failed || result.counts?.cancelled) return;
  counts.tests++;
  counts.topLevel++;
  counts.failed++;
}

export function roundReport(results, history, wallMs) {
  const counts = { tests: 0, failed: 0, passed: 0, cancelled: 0, skipped: 0, todo: 0, topLevel: 0, suites: 0 };
  const slow = [];
  const failures = [];
  const files = results.map(r => r.info);
  for (const result of results) {
    addCounts(counts, result);
    const previous = failures.length;
    addCases(history, failures, slow, result.cases);
    if (result.info.status !== 'passed' && previous === failures.length) failures.push(result.info.file);
  }
  return {
    ok: counts.tests > 0 && !failures.length, counts, wallMs, failures, files,
    timings: Object.fromEntries(files.map(({ file, ms }) => [file, ms])),
    fileProcessesMeasured: files.length, slowest: slow.sort((a, b) => b.ms - a.ms).slice(0, 20),
  };
}

export function suiteReport(options, runs, history) {
  const timings = Object.fromEntries(options.files.map(file => [
    file, Math.round(runs.reduce((sum, r) => sum + r.timings[file], 0) / runs.length),
  ]));
  const flakes = [...history].filter(([, x]) => x.fail && x.pass).map(([id, x]) => ({ id, ...x }));
  return {
    node: process.version, zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    jobs: options.jobs, shard: options.shard, fileTimeout: options.fileTimeout,
    ok: runs.every(r => r.ok), timings, runs, flakes,
  };
}
