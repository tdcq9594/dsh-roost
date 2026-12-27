import { writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { Readable } from 'node:stream';
import { spec } from 'node:test/reporters';

const outcomes = new Set(['test:pass', 'test:fail']);
const totalMessage = /^(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) [\d.]+$/;

function recordCase(cases, { type, data }) {
  if (data.skip || data.todo) return;
  const { file, line, column, name, details } = data;
  cases.push({
    file: file ? relative(process.cwd(), file).replaceAll('\\', '/') : '(runner)',
    line, column, name, ms: details.duration_ms, failed: type === 'test:fail',
  });
}

// Keep stdout available for ordinary output, including assertion diagnostics.
// Only the parent prints totals. The machine report never parses console text.
async function* collect(events) {
  const cases = [];
  const destination = process.env.SUITE_RESULT;
  for await (const event of events) {
    if (outcomes.has(event.type)) recordCase(cases, event);
    if (event.type === 'test:summary') {
      const { success, counts } = event.data;
      writeFileSync(destination, JSON.stringify({ success, counts, cases }));
    }
    if (!isTotal(event)) yield event;
  }
}

function isTotal({ type, data }) {
  if (type !== 'test:diagnostic') return false;
  return data.nesting === 0 && totalMessage.test(data.message);
}

export default async function* report(events) {
  yield* Readable.from(collect(events)).compose(spec);
}
