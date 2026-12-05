#!/usr/bin/env node
// QA-09: fail when a test file that SPEC.md cites executed 0 tests in this run.
//
//   node tests/_spec-census.mjs <census.json> [--spec SPEC.md]
//
// <census.json> comes from tests/_census-reporter.mjs. A cited file missing from the census
// counts as 0 executed (it did not load, or the glob missed it). Exit 0 = every cited file ran
// at least one test; exit 1 = at least one did not; exit 2 = usage or unreadable input.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Unique, sorted `tests/….test.mjs` paths cited in the SPEC text. An AC line whose status is not
 *  `built` (next, dropped) names a test that does not exist yet or no longer applies, so it is not
 *  a floor; every other line, AC or prose, is. */
export function citedTestFiles(specText) {
  const floors = specText.split('\n')
    .filter((line) => !/\|\s*status:\s*(?!built\b)[a-z]+\s*$/.test(line))
    .flatMap((line) => line.match(/tests\/[A-Za-z0-9_./-]+\.test\.mjs/g) || []);
  return [...new Set(floors)].sort();
}

/** Cited files whose census row shows no executed test (absent rows count as 0). */
export function zeroExecuted(cited, census) {
  return cited.filter((f) => !(census[f]?.executed > 0));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const specAt = args.indexOf('--spec');
  const spec = specAt >= 0 ? args.splice(specAt, 2)[1] : resolve(fileURLToPath(import.meta.url), '../../SPEC.md');
  if (args.length !== 1 || !spec) { console.error('usage: _spec-census.mjs <census.json> [--spec SPEC.md]'); process.exit(2); }
  let census, cited;
  try {
    census = JSON.parse(readFileSync(args[0], 'utf8'));
    cited = citedTestFiles(readFileSync(spec, 'utf8'));
  } catch (e) { console.error(`spec census: ${e.message}`); process.exit(2); }
  const zero = zeroExecuted(cited, census);
  for (const f of cited) {
    const row = census[f] || { executed: 0, skipped: 0 };
    console.log(`${zero.includes(f) ? 'ZERO' : 'ok  '}  ${String(row.executed).padStart(4)} run  ${String(row.skipped).padStart(3)} skip  ${f}`);
  }
  if (zero.length) {
    console.error(`spec census: ${zero.length} SPEC-cited test file(s) executed 0 tests: ${zero.join(', ')}`);
    process.exit(1);
  }
  console.log(`spec census: all ${cited.length} SPEC-cited test files executed tests`);
}
