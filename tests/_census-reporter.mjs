// node:test reporter: per-file executed/skipped counts as one JSON object (QA-09).
//   node --test --test-reporter=tap --test-reporter-destination=stdout \
//        --test-reporter=./tests/_census-reporter.mjs --test-reporter-destination=census.json …
// Keys are cwd-relative POSIX paths. A file outside the cwd (the suite run from another directory,
// QA-21) is keyed relative to this repo's root instead, so the SPEC census still finds it. A test
// counts as executed when it ran (pass or fail), and as skipped when it was skipped or todo. Suites are not counted, only the tests inside them.

import { relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function key(file) {
  if (!isAbsolute(file)) return file.split('\\').join('/');
  const fromCwd = relative(process.cwd(), file); // cwd-ok: cwd-relative keys are this reporter's contract
  const rel = fromCwd.startsWith('..') || isAbsolute(fromCwd) ? relative(ROOT, file) : fromCwd;
  return rel.split('\\').join('/');
}

export default async function* censusReporter(source) {
  const census = {};
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (!data.file || data.details?.type === 'suite') continue;
    const file = key(data.file);
    const row = census[file] ||= { executed: 0, skipped: 0 };
    if (data.skip !== undefined || data.todo !== undefined) row.skipped++;
    else row.executed++;
  }
  const sorted = Object.fromEntries(Object.keys(census).sort().map((k) => [k, census[k]]));
  yield `${JSON.stringify(sorted, null, 2)}\n`;
}
