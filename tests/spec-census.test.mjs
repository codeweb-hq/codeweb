// QA-09: SPEC.md floors judgment-shaped output on named test files (golden, gate-verdict, AC
// pins). A cited file that skips every test is a floor that never runs, and the old skip
// ceiling hid it. The census reporter records executed/skipped counts per file during the
// normal suite run; the census check fails when any SPEC-cited file executed 0 tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { PLUGIN_ROOT, TESTS_DIR, tmpDir, cleanup, writeTree, runNode, readJSON } from './helpers.mjs';
import { citedTestFiles, zeroExecuted } from './_spec-census.mjs';

const CHECK = join(TESTS_DIR, '_spec-census.mjs');
const REPORTER = join(TESTS_DIR, '_census-reporter.mjs');

test('census: SPEC.md citations resolve to the judgment-floor test files', () => {
  const cited = citedTestFiles(readFileSync(join(PLUGIN_ROOT, 'SPEC.md'), 'utf8'));
  assert.ok(cited.includes('tests/golden-ecc-scripts.test.mjs'), 'golden suite is cited');
  assert.ok(cited.includes('tests/gate-verdict.test.mjs'), 'gate-verdict suite is cited');
  assert.deepEqual(cited, [...new Set(cited)].sort(), 'unique and sorted');
  assert.ok(cited.every((f) => /^tests\/[^\s`]+\.test\.mjs$/.test(f)), 'only test-file paths');
});

test('census: an AC that is not built yet (status next|dropped) does not cite a floor', () => {
  const spec = [
    '- **AC-1** — runs | check: `node --test tests/built.test.mjs` | status: built',
    '- **AC-2** — later | check: `node --test tests/later.test.mjs` | status: next',
    '- **AC-3** — gone | check: `node --test tests/gone.test.mjs` | status: dropped',
    'Judgment floor: `tests/prose.test.mjs`.',
  ].join('\n');
  assert.deepEqual(citedTestFiles(spec), ['tests/built.test.mjs', 'tests/prose.test.mjs']);
});

test('census: a cited file with only skips, or absent from the run, counts as 0 executed', () => {
  const census = {
    'tests/a.test.mjs': { executed: 2, skipped: 0 },
    'tests/b.test.mjs': { executed: 0, skipped: 3 },
  };
  assert.deepEqual(zeroExecuted(['tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs'], census),
    ['tests/b.test.mjs', 'tests/c.test.mjs']);
});

// QA-21: the suite may run from another directory. A test file outside the cwd is keyed relative to
// this repo's root, so the SPEC census (which reads repo-relative citations) still finds it.
test('census: a run from another cwd keys the repo test files repo-relative', () => {
  const dir = tmpDir('codeweb-census-cwd-');
  try {
    const out = join(dir, 'census.json');
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, ['--test', `--test-reporter=${REPORTER}`, `--test-reporter-destination=${out}`,
      join(TESTS_DIR, 'hooks-config.test.mjs')], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(Object.keys(readJSON(out)), ['tests/hooks-config.test.mjs']);
  } finally { cleanup(dir); }
});

test('census: reporter + check flag an all-skipped cited file end to end', () => {
  const dir = tmpDir('codeweb-census-');
  try {
    writeTree(dir, {
      'tests/runs.test.mjs': "import { test } from 'node:test';\ntest('one', () => {});\ntest('two', { skip: 'x' }, () => {});\n",
      'tests/skips.test.mjs': "import { test } from 'node:test';\ntest('gone', { skip: 'absent' }, () => {});\n",
      'SPEC.md': 'Floor: `tests/runs.test.mjs` and `tests/skips.test.mjs`.\n',
    });
    const out = join(dir, 'census.json');
    // NODE_TEST_CONTEXT marks a child of the outer runner, which then ignores --test-reporter.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, ['--test', `--test-reporter=${REPORTER}`, `--test-reporter-destination=${out}`,
      'tests/runs.test.mjs', 'tests/skips.test.mjs'], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const census = readJSON(out);
    assert.deepEqual(census['tests/runs.test.mjs'], { executed: 1, skipped: 1 });
    assert.deepEqual(census['tests/skips.test.mjs'], { executed: 0, skipped: 1 });

    const bad = runNode(CHECK, [out, '--spec', join(dir, 'SPEC.md')]);
    assert.equal(bad.status, 1, `check must fail on the all-skipped file:\n${bad.stdout}${bad.stderr}`);
    assert.match(bad.stdout + bad.stderr, /tests\/skips\.test\.mjs/);

    writeFileSync(join(dir, 'SPEC.md'), 'Floor: `tests/runs.test.mjs`.\n');
    const ok = runNode(CHECK, [out, '--spec', join(dir, 'SPEC.md')]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  } finally { cleanup(dir); }
});
