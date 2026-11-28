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

// ---- OPS-10 / OPS-11: npm trusted publishing, and a reused tag publishes its own commit ---------

// The npm CLI version the publish job installs, parsed from its exact `npm@X.Y.Z` pin.
const npmPin = () => {
  const m = release.match(/npm (?:install|i) -g npm@(\d+)\.(\d+)\.(\d+)/);
  return m ? m.slice(1).map(Number) : null;
};

test('release.yml: npm publishes through trusted publishing — no token, npm >= 11.5.1, OIDC kept', () => {
  // OPS-10: the 0.16.1 E404 was an expired NPM_TOKEN. Trusted publishing (OIDC) has no secret to
  // expire, so no token may reach the publish step, from a secret or from setup-node.
  assert.doesNotMatch(release, /NODE_AUTH_TOKEN/, 'no NODE_AUTH_TOKEN anywhere in the release workflow');
  assert.doesNotMatch(release, /secrets\.NPM_TOKEN/, 'the expired-token secret is no longer read');
  assert.doesNotMatch(release, /registry-url:/, "setup-node's registry-url writes a token placeholder into .npmrc; OIDC needs none");
  const pin = npmPin();
  assert.ok(pin, 'the publish job installs an exact npm@X.Y.Z (the runner npm 10 cannot do trusted publishing)');
  const [maj, min, pat] = pin;
  assert.ok(maj > 11 || (maj === 11 && (min > 5 || (min === 5 && pat >= 1))), `npm ${pin.join('.')} is older than 11.5.1`);
  assert.match(release, /id-token: write/, 'OIDC needs id-token: write');
  assert.match(release, /npm publish --provenance --access public/);
});

test('release.yml: a dispatch that reuses an existing tag publishes from the tag commit, not main', () => {
  // OPS-11: re-dispatching 0.16.1 from main's tip (4 ledger commits ahead) would have packed
  // main's tree under the 0.16.1 version.
  assert.match(release, /git checkout --detach "v\$\{?VERSION\}?\^\{commit\}"/, 'an existing tag is checked out before packing');
  const checkoutAt = release.search(/git checkout --detach "v/);
  const guardAt = release.indexOf('Verify version matches package.json');
  const publishAt = release.indexOf('npm publish --provenance');
  assert.ok(checkoutAt !== -1 && checkoutAt < guardAt, 'the tag checkout happens before the package.json version guard');
  assert.ok(checkoutAt < publishAt, 'the tag checkout happens before npm publish');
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

// ---- finding #5: the committed site must equal a fresh build --------------------------------

test('ci.yml: committed docs/ is gated fresh after the site build', () => {
  assert.match(ci, /git diff --exit-code -- docs/);
  assert.match(ci, /git status --porcelain -- docs/, 'untracked new outputs must fail the gate too');
});
