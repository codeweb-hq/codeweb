// QA-01: end-to-end tests for bench/corpus-smoke.mjs. They drive the real script offline against
// tiny local git repos standing in for the corpus (pin check, diagnostic budget, self-diff, no-op
// gate, the gate-pass switch). Each case runs the full pipeline and ci-gate (20-40 s in all), so
// this file sits outside the tests/**/*.test.mjs glob that every edit runs. The corpus-smoke CI
// job runs it before the real smoke:  node --test bench/corpus-smoke.e2e.mjs
// The fast unit tests of the same decisions are in tests/corpus-smoke.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runNode, tmpDir, cleanup, writeTree, PLUGIN_ROOT, fixtureGitIdentity } from '../tests/helpers.mjs';

const SMOKE = join(PLUGIN_ROOT, 'bench', 'corpus-smoke.mjs');
const hasGit = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const skip = hasGit ? false : 'git not available';

const CLEAN = {
  'src/a.js': 'export function a() {\n  return 1;\n}\n',
  'src/b.js': "import { a } from './a.js';\nexport function b() {\n  return a() + 1;\n}\n",
};
// One known extraction limit: a declaration after a statement on the same line.
const INCOMPLETE = {
  'src/a.js': 'export function a() {\n  return 1;\n}\nconst x = a(); function b() { return a(); }\nexport function c() {\n  return b() + x;\n}\n',
};

function gitRepo(dir, files) {
  const git = (...args) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  mkdirSync(dir, { recursive: true });
  git('init', '-q');
  const id = fixtureGitIdentity();
  git('config', 'user.email', id.email);
  git('config', 'user.name', id.name);
  git('config', 'commit.gpgsign', 'false');
  writeTree(dir, files);
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  return git('rev-parse', 'HEAD');
}

// A corpus dir with the given {name: files} repos, a manifest pinning each at its HEAD.
function corpus(repos) {
  const root = tmpDir('codeweb-smoke-');
  const manifest = Object.entries(repos).map(([name, files]) => ({
    name, url: `https://example.invalid/${name}.git`, sha: gitRepo(join(root, 'corpus', name), files),
  }));
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest));
  return { root, manifest };
}

const smoke = (root, extra = [], env = {}) => runNode(SMOKE, [
  '--corpus-dir', join(root, 'corpus'), '--manifest', join(root, 'manifest.json'),
  '--budgets', join(root, 'budgets.json'), ...extra,
], { env: { CORPUS_EXPECT_GATE_PASS: '1', GITHUB_STEP_SUMMARY: '', ...env } });

test('corpus-smoke: a clean pinned repo passes every assertion', { skip }, () => {
  const { root } = corpus({ clean: CLEAN });
  try {
    const w = smoke(root, ['--write-budgets']);
    assert.equal(w.status, 0, w.stdout + w.stderr);
    const budgets = JSON.parse(readFileSync(join(root, 'budgets.json'), 'utf8'));
    assert.equal(budgets.repos.clean.diagnosticCount, 0);
    const r = smoke(root);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /\| clean \|.*\| 0 \| 0 \| pass \|/, r.stdout);
  } finally { cleanup(root); }
});

// SPEC AC-41 (T2.3): completeness is scoped to the change, so a no-op change on a repo with known
// diagnostics passes; before, any diagnostic made self-diff and the gate exit 2. Strict mode
// therefore passes here. The strict-mode FAIL path for a non-zero exit is unit-tested through
// rowResult in tests/corpus-smoke.test.mjs.
test('corpus-smoke: an incomplete repo passes a no-op change even when gate pass is expected', { skip }, () => {
  const { root } = corpus({ partial: INCOMPLETE });
  try {
    assert.equal(smoke(root, ['--write-budgets']).status, 0);
    const strict = smoke(root);
    assert.equal(strict.status, 0, `a no-op change must not block on pre-existing diagnostics:\n${strict.stdout}${strict.stderr}`);
    assert.match(strict.stdout, /\| partial \|.*\| incomplete \|.*\| 0 \| 0 \| pass \|/, strict.stdout);
    const informative = smoke(root, [], { CORPUS_EXPECT_GATE_PASS: '0' });
    assert.equal(informative.status, 0, informative.stdout + informative.stderr);
    assert.match(informative.stdout, /\| partial \|.*\| 0 \| 0 \| pass \|/, informative.stdout);
  } finally { cleanup(root); }
});

test('corpus-smoke: a diagnostic budget breach fails even in informative mode', { skip }, () => {
  const { root } = corpus({ partial: INCOMPLETE });
  try {
    assert.equal(smoke(root, ['--write-budgets']).status, 0);
    const budgets = JSON.parse(readFileSync(join(root, 'budgets.json'), 'utf8'));
    budgets.repos.partial.diagnosticCount = 0;
    budgets.repos.partial.sampleByCode = {};
    writeFileSync(join(root, 'budgets.json'), JSON.stringify(budgets));
    const r = smoke(root, [], { CORPUS_EXPECT_GATE_PASS: '0' });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /1 diagnostics > budget 0/);
  } finally { cleanup(root); }
});

test('corpus-smoke: a checkout off its manifest pin, or a budget from another pin, fails', { skip }, () => {
  const { root, manifest } = corpus({ clean: CLEAN });
  try {
    assert.equal(smoke(root, ['--write-budgets']).status, 0);
    const budgets = JSON.parse(readFileSync(join(root, 'budgets.json'), 'utf8'));
    budgets.repos.clean.sha = '0'.repeat(40);
    writeFileSync(join(root, 'budgets.json'), JSON.stringify(budgets));
    const stale = smoke(root);
    assert.equal(stale.status, 1, stale.stdout + stale.stderr);
    assert.match(stale.stdout + stale.stderr, /budget was measured at 0{7}/);

    writeFileSync(join(root, 'manifest.json'), JSON.stringify([{ ...manifest[0], sha: 'f'.repeat(40) }]));
    const off = smoke(root);
    assert.equal(off.status, 2, off.stdout + off.stderr);
    assert.match(off.stdout + off.stderr, /not at its pinned/);
  } finally { cleanup(root); }
});
