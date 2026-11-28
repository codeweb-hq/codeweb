// splitIdent's acronym rule used /([A-Z]+)([A-Z][a-z])/g, which backtracks quadratically on long
// uppercase runs: a 200k-char MCP codeweb_find query held the in-process server for ~37 s (and
// ~25 min at 2 MB), queueing every request behind it. The rule is now a linear lookahead; these
// tests pin that its output is identical and that it stays linear.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { splitIdent } from '../scripts/lib/find-core.mjs';
import { SCRIPTS } from './helpers.mjs';

// The previous implementation, verbatim, as the equivalence oracle.
const oldSplitIdent = (s) => String(s)
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  .toLowerCase()
  .split(/[^a-z0-9]+/)
  .filter(Boolean);

test('splitIdent: identical to the old split on every identifier in the repo', () => {
  const ids = new Set(['parseHTTPResponse', 'XMLHttpRequest', 'getURLForID', 'ABCDef', 'AbCDeFGh', 'ABcDe', 'IOError', 'snake_case_ID', 'kebab-ID-x', 'v2API', 'HTTP2Server', '']);
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(mjs|js)$/.test(e.name)) for (const m of readFileSync(p, 'utf8').matchAll(/[A-Za-z_$][\w$]*/g)) ids.add(m[0]);
    }
  };
  walk(SCRIPTS);
  assert.ok(ids.size > 2000, `corpus size ${ids.size}`);
  const diffs = [...ids].filter((id) => JSON.stringify(splitIdent(id)) !== JSON.stringify(oldSplitIdent(id)));
  assert.deepEqual(diffs.slice(0, 10), []);
});

test('splitIdent: identical to the old split on random strings (property test)', () => {
  let seed = 4242;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const alphabet = 'AAABBCabbc019_-. /:';
  for (let i = 0; i < 20000; i++) {
    const len = Math.floor(rand() * 24);
    let s = '';
    for (let j = 0; j < len; j++) s += alphabet[Math.floor(rand() * alphabet.length)];
    assert.deepEqual(splitIdent(s), oldSplitIdent(s), JSON.stringify(s));
  }
});

// QA-07: no wall-clock budget, and no in-process run either: node:test cannot interrupt a
// synchronous test, so a quadratic regression run in-process would hang the suite instead of
// failing. The 2M-char inputs run in a child that is killed after 20 s. The linear split takes
// about 10 ms there; the old quadratic regex took 610 ms at 40k chars and about 25 minutes at 2M,
// so a kill means the regression is back. This is a hang guard with a huge margin, not a budget.
test('splitIdent: linear on long uppercase runs (2M chars finish in a child killed at 20 s)', () => {
  const child = [
    `import { splitIdent } from ${JSON.stringify(pathToFileURL(join(SCRIPTS, 'lib', 'find-core.mjs')).href)};`,
    "for (const s of ['A'.repeat(2_000_000), 'AB'.repeat(1_000_000) + 'c', ('ABC'.repeat(1000) + 'd').repeat(600)]) {",
    "  if (!Array.isArray(splitIdent(s))) process.exit(3);",
    '}',
  ].join('\n');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', child], { encoding: 'utf8', timeout: 20_000 });
  assert.notEqual(r.signal, 'SIGTERM', 'splitIdent did not finish 2M chars within 20 s: the quadratic acronym regex is back');
  assert.equal(r.status, 0, r.stderr);
});
