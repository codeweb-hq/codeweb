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

// OPS-22: the old `test` job re-ran a subset (ubuntu, Node 22, npm test + consistency). The gate
// now requires the repo's FULL CI (ci.yml: os x node matrix, no-AST, bench, consistency + site
// freshness; check.yml: scripts/check) to be green for the exact commit being released.
test('release.yml: publish needs the CI gate, which requires green ci and check runs for the release commit', () => {
  assert.match(release, /^\s*needs:\s*gate\s*$/m, 'publish must declare needs: gate');
  assert.match(release, /release-steps\.mjs ci-green/, 'the gate job runs the full-CI check');
  assert.match(release, /--sha "\$\{?SHA\}?"/, 'the check is keyed on the resolved release commit');
  assert.match(release, /actions: read/, 'reading workflow runs needs actions: read');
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

// npm's trusted-publishing guidance: never use a dependency cache in a release build. A poisoned
// cache entry would otherwise reach the job that holds the publish credential and pushes to main.
test('release.yml: no setup-node block restores a dependency cache', () => {
  const blocks = release.split(/uses:\s*actions\/setup-node@v4/).slice(1);
  assert.ok(blocks.length > 0, 'release.yml sets up Node');
  blocks.forEach((b, i) => {
    const head = b.split(/\n\s*- /)[0];
    assert.doesNotMatch(head, /\bcache:/, `release.yml: setup-node block ${i + 1} must not restore a cache`);
  });
});

test('release.yml: the publish job enforces Node >= 22.14.0 and names the trusted-publisher mismatch error', () => {
  // docs.npmjs.com/trusted-publishers: OIDC publishing needs npm 11.5.1+ AND Node 22.14.0+, and a
  // publisher that does not match fails with "Unable to authenticate" (ENEEDAUTH).
  assert.match(release, /22\.14\.0/, 'the job checks the Node floor');
  assert.match(release, /ENEEDAUTH/, 'a failed publish names the mismatch error');
  assert.match(release, /OPERATOR-ACTIONS\.md section 0/, 'and points at the setup steps');
});

test('release.yml: a dispatch that reuses an existing tag publishes from the tag commit, not main', () => {
  // OPS-11: re-dispatching 0.16.1 from main's tip (4 ledger commits ahead) would have packed
  // main's tree under the 0.16.1 version. The gate resolves an existing tag to its commit; the
  // publish job checks out exactly that commit, and CI is checked for that same commit.
  assert.match(release, /git rev-parse "v\$\{?VERSION\}?\^\{commit\}"/, 'an existing tag resolves to its commit');
  assert.match(release, /ref: \$\{\{ needs\.gate\.outputs\.sha \}\}/, 'publish checks out the resolved release commit');
  const checkoutAt = release.indexOf('needs.gate.outputs.sha }}');
  const guardAt = release.indexOf('Verify version matches package.json');
  const publishAt = release.indexOf('npm publish --provenance');
  assert.ok(checkoutAt !== -1 && checkoutAt < guardAt, 'the release-commit checkout happens before the package.json version guard');
  assert.ok(checkoutAt < publishAt, 'the release-commit checkout happens before npm publish');
});

// ---- OPS-09 / OPS-26 / OPS-23 / UX-02: announce only what was verified ------------------------

test('release.yml: draft release, attach .vsix, npm publish, verify npm view, then mark Latest', () => {
  // OPS-09: v0.16.1 went "Latest" on GitHub 16 s before npm failed. The release now stays a
  // draft until npm serves the version.
  const steps = [
    ['draft release', release.search(/gh release create "\$TAG"[^\n]*\\\n(?:[^\n]*\\\n)*[^\n]*--draft/)],
    ['.vsix upload', release.indexOf('gh release upload')],
    ['npm publish', release.indexOf('npm publish --provenance')],
    ['npm view verify', release.indexOf('Verify npm serves the version')],
    ['mark Latest', release.indexOf('--draft=false')],
  ];
  for (const [name, at] of steps) assert.ok(at !== -1, `${name} step is missing`);
  for (let i = 1; i < steps.length; i++) {
    assert.ok(steps[i - 1][1] < steps[i][1], `${steps[i - 1][0]} must come before ${steps[i][0]}`);
  }
  assert.match(release, /--draft=false --latest\b/, 'a stable release is marked Latest only at the end');
});

test('release.yml: a missing publish credential fails the job; no green "prep only" path', () => {
  // OPS-26: the old step printed a notice and exited 0 when the token was missing.
  assert.doesNotMatch(release, /prep only/i);
  assert.match(release, /ACTIONS_ID_TOKEN_REQUEST_URL/, 'the job checks the OIDC credential is present before publishing');
  const oidcAt = release.indexOf('ACTIONS_ID_TOKEN_REQUEST_URL');
  const failAt = release.indexOf('exit 1', oidcAt);
  assert.ok(failAt !== -1 && failAt - oidcAt < 400, 'a missing OIDC credential exits 1');
});

test('release.yml: a prerelease publishes to the npm next tag, never latest', () => {
  assert.match(release, /release-steps\.mjs dist-tag/, 'the gate computes the dist-tag');
  assert.match(release, /npm publish --provenance --access public --tag "\$DIST_TAG"/, 'every publish names its dist-tag');
});

test('release.yml: the site stamp is written after npm verifies, then Pages rebuilds from the push', () => {
  // UX-02: the live quickstart pinned 0.16.1, which npm never had. The site now stamps the
  // published version, written by this job only after npm serves it.
  const siteAt = release.search(/^ {2}site:\s*$/m);
  assert.ok(siteAt !== -1, 'a site job exists');
  const site = release.slice(siteAt);
  assert.match(site, /needs:\s*\[gate, publish\]/, 'the site job runs only after a verified publish');
  const viewAt = site.search(/npm view "\$PKG@\$VERSION" version/);
  const stampAt = site.indexOf('release-steps.mjs stamp-site');
  const buildAt = site.indexOf('node site/build.mjs');
  const pushAt = site.indexOf('git push');
  assert.ok(viewAt !== -1 && viewAt < stampAt && stampAt < buildAt && buildAt < pushAt,
    'order: npm view (fails if empty) -> stamp -> site build -> push to main (Pages rebuilds)');
});

test('ci.yml: the site version stamp must exist on npm before the site build', () => {
  const at = ci.indexOf('published-version.json');
  assert.ok(at !== -1, 'ci reads the site stamp');
  assert.ok(at < ci.indexOf('node site/build.mjs'), 'the npm check runs before the site build');
  assert.match(ci, /npm view "\$N@\$V" version/);
});

// ---- finding #3: CI breadth (matrix), AST tier can't silently un-test itself, gate sees deps ---

test('ci.yml: the test job runs an os x node matrix', () => {
  assert.match(ci, /strategy:/);
  assert.match(ci, /matrix:/);
});

// Count-free on purpose: EVERY setup-node block in the CI workflows, present and future, must
// enable the npm cache — a new block without it fails here without touching a count.
test('every actions/setup-node block in the CI workflows enables the npm cache', () => {
  for (const [name, text] of [['ci.yml', ci], ['codeweb-gate.yml', gate]]) {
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
