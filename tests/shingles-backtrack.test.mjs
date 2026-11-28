// The tokenize() string-literal matcher must be LINEAR on adversarial input. The previous
// pattern `(['"`])(?:\\.|(?!\1).)*\1` let the regex engine re-partition backslash/char runs and
// went exponential on unterminated-quote content — a lone apostrophe in a large real-world body
// (TypeScript's testRunner fixtures) hung the entire overlap stage at 100% CPU. Found by the
// Spec B scale test; the fix consumes each char exactly one way (escape pair XOR non-backslash).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { tokenize, shingles, jaccard } from '../scripts/lib/shingles.mjs';
import { SCRIPTS } from './helpers.mjs';

// QA-07: no wall-clock budget, and no in-process run: node:test cannot interrupt a synchronous
// test, so an exponential regression run in-process would hang the suite instead of failing. The
// input is an unterminated quote followed by `a\` pairs, which the old pattern can split many
// ways (as one escape or as two plain characters). Its cost roughly triples with every two more
// pairs (270 ms at 22 pairs, ~17 s at 30), so 100k pairs never finish; the current matcher
// consumes each char one way and handles them in milliseconds. The child is killed after 20 s, so
// a kill means the regression is back. This is a hang guard with a huge margin, not a budget.
test('unterminated quotes tokenize in linear time, not exponential (child killed at 20 s)', () => {
  const child = [
    `import { tokenize } from ${JSON.stringify(pathToFileURL(join(SCRIPTS, 'lib', 'shingles.mjs')).href)};`,
    "const evil = \"'\" + 'a\\\\'.repeat(100_000) + '\\n' + 'alpha beta gamma '.repeat(5000);",
    'if (tokenize(evil).length <= 10000) process.exit(3); // the tail must still tokenize',
  ].join('\n');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', child], { encoding: 'utf8', timeout: 20_000 });
  assert.notEqual(r.signal, 'SIGTERM', 'tokenize did not finish within 20 s: the exponential string-literal pattern is back');
  assert.equal(r.status, 0, r.stderr);
});

test('string collapsing semantics are unchanged', () => {
  assert.deepEqual(tokenize('const s = "hello world"; call(s);'), ['s', '=', 'str', ';', 'call', '(', 's', ')', ';']);
  assert.deepEqual(tokenize("const t = 'a\\'b';"), ['t', '=', 'str', ';'], 'escaped quotes stay inside the literal');
  assert.deepEqual(tokenize('const u = `tpl ${x}`;').slice(0, 3), ['u', '=', 'str'], 'templates collapse');
  const a = shingles('function f() { return g(1) + h(2); }');
  const b = shingles('function f() { return g(1) + h(2); }');
  assert.equal(jaccard(a, b), 1, 'identical bodies still score 1');
});
