// QA-07, CLI-32: the default suite runs in the PostToolUse hook, at pre-commit and in CI, usually
// on a busy machine. Every timing assertion in it flaked under load (and one failed main CI), so
// red stopped meaning "this change broke something". Timing and scaling measurements live in
// bench/tests/ (run by the CI bench job via `npm run test:bench`); the default suite asserts
// outcomes and deterministic counts only. This guard keeps a new elapsed-time measurement from
// sneaking back into tests/.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const TESTS = fileURLToPath(new URL('.', import.meta.url));
const SELF = basename(fileURLToPath(import.meta.url));

function testFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'fixtures' && e.name !== 'harness') out.push(...testFiles(p)); }
    else if (e.name.endsWith('.test.mjs') || e.name === 'helpers.mjs') out.push(p);
  }
  return out;
}

// Each pattern reads a clock in order to measure an interval. Timestamps (an mtime in the future,
// a map "30 days old") are fine: they set up state, they do not time the code under test.
const CLOCK_READS = [
  [/\bperformance\.now\(/, 'performance.now call'],
  [/\bprocess\.hrtime\b/, 'process.hrtime'],
  [/\b(?:Date|performance)\.now\(\)\s*-\s*[A-Za-z_$]/, 'clock subtraction (elapsed time)'],
];

test('the default suite measures no elapsed time (timing lives in bench/tests/)', () => {
  const offenders = [];
  for (const file of testFiles(TESTS)) {
    if (basename(file) === SELF) continue;
    const src = readFileSync(file, 'utf8');
    for (const [re, what] of CLOCK_READS) {
      if (re.test(src)) offenders.push(`${relative(TESTS, file)}: ${what}`);
    }
  }
  assert.deepEqual(offenders, [], `move these timing checks to bench/tests/ or assert a deterministic count instead:\n  ${offenders.join('\n  ')}`);
});
