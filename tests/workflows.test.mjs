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
  assert.match(release, /--draft=false --latest="\$GH_LATEST"/, 'Latest is set only at the end, and only when the guard allows it');
});

// Verifier finding on T0.2: re-dispatching an OLDER version (a notes repair for 0.16.1 after
// 0.17.0 ships, or a patch on an older line) must not move GitHub Latest or npm `latest` back to
// it. Inline shell, because the publish job runs at the tag commit where release-steps.mjs may
// not exist.
test('release.yml: Latest only moves forward, on GitHub and on npm', () => {
  const at = release.indexOf('Decide whether this release becomes Latest');
  assert.ok(at !== -1, 'a decide step exists');
  const step = release.slice(at, release.indexOf('\n      - ', at + 1));
  assert.match(step, /releases\/latest/, 'reads the current GitHub Latest release');
  assert.match(step, /dist-tags\.latest/, "reads npm's current latest");
  assert.match(step, /sort -V/, 'compares versions, not strings');
  assert.match(step, /HTTP 404/, 'only a missing Latest release counts as "none"; other API errors fail closed');
  assert.match(step, /E404/, 'only a missing npm package counts as "none"; other npm errors fail closed');
  assert.match(step, /NPM_TAG="latest-/, 'an older-line patch publishes under latest-X.Y, not latest');
  assert.match(step, /GH_LATEST=false/, 'an older version is published without the Latest badge');
  assert.ok(at < release.indexOf('npm publish --provenance'), 'the decision is made before npm publish');
  assert.match(release, /--latest="\$GH_LATEST"/, 'the final edit applies the decision');
  assert.doesNotMatch(release, /--draft=false --latest\s*$/m, 'no unconditional --latest remains');
});

test('release.yml: release runs never overlap', () => {
  // A second run for the same version could demote a release the first run just published.
  // One group for every run: a tag push and a dispatch for the same version name it differently
  // (refs/tags/v0.16.1 vs 0.16.1), so a per-version group would not serialize them.
  assert.match(release, /^concurrency:\s*\n\s+group: release\s*\n\s+cancel-in-progress: false/m);
});

test('release.yml: a dispatch without a tag releases the version-bump commit, not a bot commit on top', () => {
  // CI never runs on bot commits (ledger, site stamp), so tagging main's tip would fail the gate.
  // Environments that cannot push tags have no other way to release the bump commit.
  const gateJob = release.slice(release.search(/^ {2}gate:/m), release.search(/^ {2}publish:/m));
  assert.match(gateJob, /release-steps\.mjs bump-commit "\$VERSION"/);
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
  assert.match(release, /npm publish --provenance --access public --tag "\$NPM_TAG"/, 'every publish names its dist-tag');
  assert.match(release, /if \[ "\$PRERELEASE" = "true" \]; then\s*\n\s*NPM_TAG=next/, 'a prerelease always gets next');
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
  // A lost push race must rebuild docs/ from the new main, not rebase a build of the old tree.
  assert.doesNotMatch(site, /pull --rebase/);
  assert.match(site, /git reset --hard FETCH_HEAD/);
  const loopAt = site.search(/for attempt in/);
  assert.ok(loopAt !== -1 && loopAt < stampAt && loopAt < buildAt, 'stamp and build run inside the retry loop');
  // PLG-10 (T5.5): stamp-site also moves the plugin's npm pin; the same commit must carry it.
  assert.match(site, /git add [^\n]*\.claude-plugin\/marketplace\.json/, 'the site commit carries the plugin pin');
  // T5.5: only a version the publish job tagged npm `latest` may move the stamp and the pin. An
  // older-line patch (latest-X.Y) must not, even when a failed site job left the stamp behind.
  const publishJob = release.slice(release.search(/^ {2}publish:\s*$/m), siteAt);
  assert.match(publishJob, /outputs:\s*\n\s*npm_tag:\s*\$\{\{\s*steps\.latest\.outputs\.npm_tag\s*\}\}/, 'publish exposes its npm dist-tag');
  assert.match(site, /if:[^\n]*needs\.publish\.outputs\.npm_tag == 'latest'/, 'the site job runs only for a version tagged latest');
  assert.doesNotMatch(site, /stamp-site[^\n]*--npm-latest/, 'in CI stamp-site asks npm for dist-tags.latest itself');
});

test('ci.yml: the site version stamp must exist on npm before the site build', () => {
  const at = ci.indexOf('published-version.json');
  assert.ok(at !== -1, 'ci reads the site stamp');
  assert.ok(at < ci.indexOf('node site/build.mjs'), 'the npm check runs before the site build');
  assert.match(ci, /npm view "\$N@\$V" version/);
  // A registry hiccup is not a missing version: retry it, and say which one failed.
  const step = ci.slice(ci.indexOf('Site version stamp is published on npm'), ci.indexOf('name: Build site'));
  assert.match(step, /for attempt in 1 2 3/, 'retries npm view');
  assert.match(step, /E404/, 'a missing version fails at once');
  assert.match(step, /network/i, 'exhausted retries fail with a network message');
});

// ---- finding #3: CI breadth (matrix), AST tier can't silently un-test itself, gate sees deps ---

test('ci.yml: the test job runs an os x node matrix', () => {
  assert.match(ci, /strategy:/);
  assert.match(ci, /matrix:/);
});

// QA-25: macOS (the likely majority platform for Claude Code users) was never tested, and
// setup-node '22' installs the newest 22.x, so the engines floor was an untested claim. The floor
// leg's version is derived from package.json, so raising `engines` moves the leg with it.
test('ci.yml: the test matrix covers macOS and the exact package.json engines floor', () => {
  const t = job(ci, 'test');
  const os = /^\s+os:\s*\[([^\]]*)\]/m.exec(t);
  assert.ok(os, 'the matrix lists its operating systems inline');
  assert.ok(os[1].split(',').map((s) => s.trim()).includes('macos-latest'), 'macos-latest is a matrix os');
  const engines = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8')).engines.node;
  const m = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(engines);
  assert.ok(m, `engines.node is a plain >= floor (got "${engines}")`);
  const floor = `${m[1]}.${m[2] || 0}.${m[3] || 0}`;
  assert.match(t, new RegExp(`- os: ubuntu-latest\\n\\s+node: '${floor.replace(/\./g, '\\.')}'`), `an ubuntu leg runs Node ${floor} exactly`);
  assert.match(t, /- os: macos-latest\n\s+skip_ceiling: \d+/, 'the macOS leg names its own skip ceiling');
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

// QA-27: coverage of the shipped modules is measured with Node's built-in coverage (zero deps)
// over the full suite, with the AST tier installed (without it ts-engine.mjs reads 39% lines),
// and held to tests/coverage-floors.json.
test('ci.yml: a coverage job measures the shipped modules and holds the committed floors', () => {
  const c = job(ci, 'coverage');
  assert.match(c, /npm ci\s*\n/, 'installs the optional AST tier');
  assert.doesNotMatch(c, /--omit=optional/);
  assert.match(c, /await import\('web-tree-sitter'\)/, 'proves the tier installed before measuring');
  assert.match(c, /--experimental-test-coverage/);
  assert.match(c, /--test-reporter=lcov --test-reporter-destination="\$RUNNER_TEMP\/lcov\.info"/);
  assert.match(c, /"tests\/\*\*\/\*\.test\.mjs"/, 'the whole suite, not a subset');
  assert.match(c, /node tests\/_coverage-floor\.mjs "\$RUNNER_TEMP\/lcov\.info"/);
});

test('ci.yml: the bench job installs a pinned typescript and proves the compiler-graded test ran', () => {
  const b = job(ci, 'bench');
  assert.match(b, /npm install --no-save[^\n]*typescript@\d+\.\d+\.\d+/, 'exact pin, never saved to package.json');
  assert.match(b, /\^ok \[0-9\]\+ - bench: compiler-graded mode/);
  assert.match(b, /# SKIP/, 'a skipped-but-printed TAP line must not count');
  assert.ok(!/npm install[^\n]*typescript/.test(job(ci, 'test')), 'typescript stays out of the product test matrix');
});

// PR #106's first CI run: Node 22.0.0 (the engines floor) rejects top-level await in a plain
// `node -e` script, so the AST probe failed on that leg, and the omit-optional probe, which must
// fail when the engine is absent, would fail for the wrong reason and pass vacuously.
const probesNeedModuleEval = (yml) => yml.split('\n')
  .filter((l) => /node\b[^\n]*-e\s+["']await import\(/.test(l) && !/--input-type=module/.test(l));
test('ci.yml: every top-level-await probe runs as a module, so it works on Node 22.0.0', () => {
  const ci = readFileSync(join(PLUGIN_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.deepEqual(probesNeedModuleEval(ci), [], 'use node --input-type=module -e for await');
});
