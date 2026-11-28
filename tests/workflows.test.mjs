// Round-2 WS-A: text-level invariants over the CI/release workflow files. Deliberately regex-on-
// text, not YAML-parsed: the regression class these pin is finding #1's — gates silently DROPPED
// from workflow files (round 1's #29-#32 vanished without anything noticing). An exact-text pin
// fails loudly the moment a gate line disappears in a refactor. Behavior proof is CI itself:
// ci.yml/codeweb-gate.yml run on the PR; release.yml fires at the next real tag/dispatch.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLUGIN_ROOT } from './helpers.mjs';

const wf = (name) => readFileSync(join(PLUGIN_ROOT, '.github', 'workflows', name), 'utf8');
const release = wf('release.yml');
const ci = wf('ci.yml');
const gate = wf('codeweb-gate.yml');

// ---- finding #2: the release path runs the suite, guards dispatch, pins its toolchain ----------

test('release.yml: publish needs the test job — no publish path skips the suite', () => {
  assert.match(release, /^\s*needs:\s*test\s*$/m, 'publish must declare needs: test');
  assert.match(release, /npm test/, 'a release job step must run the suite');
  assert.match(release, /check-consistency/, 'a release job step must run the consistency gate');
});

test('release.yml: dispatched refs must be ancestors of origin/main, checked before tag creation', () => {
  assert.match(release, /merge-base --is-ancestor HEAD origin\/main/);
  assert.match(release, /fetch-depth: 0/, 'merge-base needs history; depth 0 materializes origin/main');
  const guardAt = release.indexOf('merge-base --is-ancestor');
  const tagAt = release.indexOf('Create tag');
  assert.ok(guardAt !== -1 && tagAt !== -1 && guardAt < tagAt, 'ancestor guard must sit before tag creation');
});

test('release.yml: vsce is exact-pinned, never @latest, and no Marketplace publish exists', () => {
  assert.equal((release.match(/@vscode\/vsce@3\.9\.2/g) || []).length, 1, 'the .vsix package call site carries the exact pin');
  assert.ok(!release.includes('vsce@latest'), 'no call site may float on @latest');
  // CHARTER non-goal 6: the auto-publish step (keyed on VSCE_PAT presence) is gone — a secret
  // must not be able to override a standing instruction. The .vsix package step remains.
  assert.ok(!/vsce[^\n]*\bpublish\b/.test(release), 'no vsce publish call site (non-goal 6)');
  assert.match(release, /non-goal 6/, 'the removal is recorded where the step lived');
});

// ---- finding #3: CI breadth (matrix), AST tier can't silently un-test itself, gate sees deps ---

test('ci.yml: the test job runs an os x node matrix', () => {
  assert.match(ci, /strategy:/);
  assert.match(ci, /matrix:/);
});

// Count-free on purpose: EVERY setup-node block, in every workflow, present and future, must
// enable the npm cache — a new block without it fails here without touching a count.
test('every actions/setup-node block across all three workflows enables the npm cache', () => {
  for (const [name, text] of [['release.yml', release], ['ci.yml', ci], ['codeweb-gate.yml', gate]]) {
    const blocks = text.split(/uses:\s*actions\/setup-node@v4/).slice(1);
    assert.ok(blocks.length > 0, `${name} has at least one setup-node block`);
    blocks.forEach((b, i) => {
      const head = b.split(/\n\s*- /)[0]; // the `with:` block, up to the next step
      assert.ok(/cache:\s*'npm'/.test(head), `${name}: setup-node block ${i + 1} missing cache: 'npm'`);
    });
  }
});

test('ci.yml: post-install AST probe + skip ceiling — an install hiccup cannot green-skip the AST tier', () => {
  assert.match(ci, /web-tree-sitter/, 'the import probe must name the engine');
  // Node 22 emits the TAP summary (`# skipped N`); Node 24's runner emits the spec-style summary
  // (`ℹ skipped N`) — the node-24 leg was silently ceiling-open (S=0) until both were parsed.
  assert.match(ci, /\(#\|ℹ\) skipped/, 'both TAP (node 22) and spec-style (node 24) skip summaries must be parsed');
});

test('ci.yml: a no-optional-deps job exercises the regex fallback for real', () => {
  assert.match(ci, /--omit=optional/, 'the job must install without the optional AST tier');
  assert.match(ci, /tee "\$RUNNER_TEMP\/test\.log"/, 'the test log must actually be captured (the grep needs it)');
  assert.match(ci, /graceful fallback/, 'the fallback-equivalence test must be asserted to have run');
  assert.match(ci, /# SKIP/, 'the grep must exclude skipped-but-printed TAP lines');
});

test('codeweb-gate.yml: the structural self-gate installs deps (AST-aware, not regex-blind)', () => {
  assert.match(gate, /npm ci/);
});

// T1.7 (SEC-16, OPS-15): the self-gate posts through the same tested sticky module as the Action,
// so a planted marker comment can neither be edited nor make the step error.
test('codeweb-gate.yml: the sticky comment goes through the shared module with author check and pagination', () => {
  assert.match(gate, /'scripts', 'lib', 'gate-sticky\.mjs'/);
  assert.match(gate, /syncGateComment\(/);
  assert.match(gate, /target: 'scripts'/);
  assert.match(gate, /CODEWEB_HEAD_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  assert.doesNotMatch(gate, /comments\.find\(\(c\) => c\.body && c\.body\.includes\(marker\)\)/, 'no author-blind marker scan');
});

// T1.7: the self-gate runs PR code, so it must keep the fork-safe pull_request trigger (read-only
// token for forks). pull_request_target or workflow_run would hand PR code a write token.
test('codeweb-gate.yml: stays on pull_request, never pull_request_target or workflow_run', () => {
  assert.match(gate, /^on:\n  pull_request:\n/m);
  assert.doesNotMatch(gate, /pull_request_target|workflow_run/);
});

// ---- finding #5: the committed site must equal a fresh build --------------------------------

test('ci.yml: committed docs/ is gated fresh after the site build', () => {
  assert.match(ci, /git diff --exit-code -- docs/);
  assert.match(ci, /git status --porcelain -- docs/, 'untracked new outputs must fail the gate too');
});

// ---- QA-01 / QA-09: real-repo corpus job, SPEC-cited tests must run, compiler-graded bench ----

const job = (text, name) => {
  const at = text.search(new RegExp(`^  ${name}:\\s*$`, 'm'));
  assert.ok(at !== -1, `job ${name} exists`);
  const rest = text.slice(at + 1);
  const next = rest.search(/^ {2}[a-z][\w-]*:\s*$/m);
  return next === -1 ? rest : rest.slice(0, next);
};

test('ci.yml: corpus-smoke clones the pinned corpus, caches it by manifest SHA, and runs the smoke', () => {
  const smoke = job(ci, 'corpus-smoke');
  assert.match(smoke, /uses:\s*actions\/cache@v4/);
  assert.match(smoke, /key:\s*corpus-\$\{\{\s*hashFiles\('bench\/corpus\.manifest\.json'\)\s*\}\}/, 'cache key changes exactly when a pin changes');
  assert.match(smoke, /bash bench\/corpus\/clone-corpus\.sh/);
  assert.match(smoke, /node bench\/corpus-smoke\.mjs/);
  const e2eAt = smoke.indexOf('node --test bench/corpus-smoke.e2e.mjs');
  assert.ok(e2eAt !== -1 && e2eAt < smoke.indexOf('node bench/corpus-smoke.mjs'), 'the script\'s e2e tests run before the real smoke');
  assert.match(smoke, /CORPUS_EXPECT_GATE_PASS:\s*'[01]'/, 'the gate-pass switch is explicit in the job');
  assert.match(smoke, /web-tree-sitter/, 'budgets were measured with the AST tier; the job must have it');
});

test('ci.yml: the test job fails when a SPEC-cited test file executes 0 tests', () => {
  const t = job(ci, 'test');
  assert.match(t, /--test-reporter=\.\/tests\/_census-reporter\.mjs/);
  assert.match(t, /node tests\/_spec-census\.mjs "\$RUNNER_TEMP\/census\.json"/);
});

test('ci.yml: the bench job installs a pinned typescript and proves the compiler-graded test ran', () => {
  const b = job(ci, 'bench');
  assert.match(b, /npm install --no-save[^\n]*typescript@\d+\.\d+\.\d+/, 'exact pin, never saved to package.json');
  assert.match(b, /\^ok \[0-9\]\+ - bench: compiler-graded mode/);
  assert.match(b, /# SKIP/, 'a skipped-but-printed TAP line must not count');
  assert.ok(!/npm install[^\n]*typescript/.test(job(ci, 'test')), 'typescript stays out of the product test matrix');
});
