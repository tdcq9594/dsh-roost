import { writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { Readable } from 'node:stream';
import { spec } from 'node:test/reporters';

function caseResult({ file, line, column, name, details }, failed) {
  return {
    file: file ? relative(process.cwd(), file).replaceAll('\\', '/') : '(runner)',
    line, column, name, ms: details.duration_ms, failed,
  };
}

// Keep stdout available for ordinary output, including assertion diagnostics.
// Only the parent prints totals. The machine report never parses console text.
async function* collect(events) {
  const cases = [];
  const destination = process.env.SUITE_RESULT;
  for await (const event of events) {
    const { type, data } = event;
    if (type === 'test:summary') {
      writeFileSync(destination, JSON.stringify({ success: data.success, counts: data.counts, cases }));
    }
    if (type === 'test:pass' || type === 'test:fail') {
      if (!data.skip && !data.todo) cases.push(caseResult(data, type === 'test:fail'));
    }
    if (type === 'test:diagnostic' && isTotal(data)) continue;
    yield event;
  }
}

function isTotal({ nesting, message }) {
  return nesting === 0 && /^(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) [\d.]+$/.test(message);
}

export default async function* report(events) {
  yield* Readable.from(collect(events)).compose(spec);
}
