// Distribution hardening for the gate Action: what a stranger copies out of our docs must pin a
// released tag, and the counter that watches gate adoption must never fail silently.
//
// Two regression classes, both already shipped once:
//   1. Copy-paste examples floated on `@main`, and the ones that did pin rotted at v0.12.0 while
//      v0.13.0 shipped — a moving ref changes a consumer's verdict semantics under them, and a
//      stale one sends them to superseded engine code. The pins are now version-synced, so this
//      file asserts they equal the shipped version rather than a hardcoded string.
//   2. `gateReposExternal` fail-softed to null on ANY API error with no signal — the Teams demand
//      counter could read "unknown" forever and nobody would know. The status must be observable.
//
// T5.2 (OPS-07, SEC-07, OPS-35): the Action used to clone codeweb `main` into the consumer's CI,
// so `uses: …@v0.16.1` pinned only the YAML. It now runs the engine from its own checkout
// ($GITHUB_ACTION_PATH/../../..), which the runner downloads at the pinned ref. `codeweb-ref` is
// an explicit override that warns, and the Action leaves the consumer's Node alone when it is new
// enough.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { PLUGIN_ROOT, tmpDir, cleanup } from './helpers.mjs';

const read = (p) => readFileSync(join(PLUGIN_ROOT, p), 'utf8');
const VERSION = JSON.parse(read('package.json')).version;
const TAG = `v${VERSION}`;
const ACTION = '.github/actions/codeweb-gate/action.yml';

// The surfaces a consumer copies from: the contract's grep scope (README.md docs/ .github/) plus
// site/content, which is the AUTHORED source for the built docs/*.html pages.
const SCAN_ROOTS = ['README.md', 'docs', '.github', 'site/content'];
const TEXT_EXT = /\.(md|ya?ml|html)$/;

function walk(rel) {
  const abs = join(PLUGIN_ROOT, rel);
  if (statSync(abs).isFile()) return TEXT_EXT.test(rel) ? [rel] : [];
  return readdirSync(abs).flatMap((entry) => walk(join(rel, entry)));
}

const FILES = SCAN_ROOTS.flatMap(walk).map((p) => relative('.', p).split('\\').join('/'));

// YAML examples inside the site's <pre><code> blocks end at a closing tag, and the reference
// docs write the input in YAML flow form (`{ codeweb-ref: v1.2.3 }`) — strip both so the value
// captured is the ref itself, never markup or a delimiter.
const refValue = (raw) => raw.replace(/<[^>]*>?.*$/, '').replace(/[,}\]]+$/, '');

/** Every `codeweb-ref:` occurrence, classified. A bare `codeweb-ref:` with nothing after the
 *  colon is the action's input DECLARATION; anything else sets a value a consumer would copy. */
function codewebRefUses() {
  const hits = [];
  for (const file of FILES) {
    read(file).split('\n').forEach((line, i) => {
      const m = /codeweb-ref:[ \t]*(\S*)/.exec(line);
      if (!m) return;
      const value = refValue(m[1]);
      hits.push({ file, line: i + 1, value, text: line.trim(), declaration: value === '' });
    });
  }
  return hits;
}

/** Every `…/codeweb-gate@<ref>` usage example — the Action ref itself, distinct from the input. */
function actionRefUses() {
  const hits = [];
  for (const file of FILES) {
    read(file).split('\n').forEach((line, i) => {
      const m = /codeweb-gate@(\S+)/.exec(line);
      if (m) hits.push({ file, line: i + 1, value: refValue(m[1]), text: line.trim() });
    });
  }
  return hits;
}

// ---- the examples pin, and they pin the version that actually shipped -------------------------

test('no copy-paste example sets codeweb-ref: the Action ref alone pins the engine', () => {
  // Setting codeweb-ref now swaps the engine for a fresh clone and prints a warning, so an example
  // that sets it would teach every adopter to trigger that path.
  const uses = codewebRefUses().filter((h) => !h.declaration);
  assert.deepEqual(uses.map((h) => `${h.file}:${h.line} ${h.text}`), [],
    'examples must not set codeweb-ref; it is an override, not part of the normal setup');
});

test('the codeweb-ref input is declared only in action.yml, as an override with no default branch', () => {
  const declarations = codewebRefUses().filter((h) => h.declaration);
  assert.deepEqual(declarations.map((h) => h.file), [ACTION],
    'only the action manifest declares the input; every other mention sets a value');

  const yml = read(ACTION);
  assert.doesNotMatch(yml, /default:\s*'main'/, "no input may default to the moving 'main' branch (SEC-07)");
  const block = yml.slice(yml.indexOf('codeweb-ref:'), yml.indexOf('history:'));
  assert.match(block, /default: ''/, 'unset by default: the engine comes from the Action checkout');
  assert.match(block, /[Oo]verride/, 'the description says it overrides the pinned engine');
  assert.match(block, /warning/, 'the description says setting it prints a warning');
  assert.match(block, /[Pp]in the Action to a release tag/, 'the description keeps the pinning guidance');
  assert.match(block, new RegExp(TAG.replace('.', '\\.')), `the description's example tag tracks the shipped ${TAG}`);
});

// ---- the engine runs from the pinned Action checkout (OPS-07, SEC-07) --------------------------

/** The body of one composite step: its `run: |` script, dedented. */
function stepRun(name) {
  const step = stepBlock(name);
  const run = step.split('      run: |\n')[1];
  assert.ok(run, `step "${name}" has a run: | script`);
  return run.split('\n').map((line) => line.replace(/^ {8}/, '')).join('\n');
}
function stepBlock(name) {
  const yml = read(ACTION);
  const at = yml.indexOf(`    - name: ${name}\n`);
  assert.ok(at >= 0, `action.yml has a step named "${name}"`);
  const rest = yml.slice(at + 1);
  const next = rest.indexOf('\n    - name:');
  return next < 0 ? rest : rest.slice(0, next);
}

/** A bin dir holding fake executables, so a step's script runs without touching the network. */
function fakeBin(dir, tools) {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  for (const [name, body] of Object.entries(tools)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return bin;
}

function runStep(name, dir, env) {
  const out = join(dir, `output-${Math.random().toString(36).slice(2)}`);
  writeFileSync(out, '');
  const r = spawnSync(BASH, ['-e', '-c', stepRun(name)], { encoding: 'utf8', env: { GITHUB_OUTPUT: out, ...env } });
  const outputs = Object.fromEntries(readFileSync(out, 'utf8').trim().split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
  return { ...r, outputs };
}

const bashTest = { skip: spawnSync('bash', ['--version']).status === 0 ? false : 'bash not available' };
// Absolute path, so a step can run under a PATH that holds only fake tools.
const BASH = spawnSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim() || 'bash';

test('t5_2 OPS-07: with no codeweb-ref the engine is the Action checkout and nothing is cloned', bashTest, () => {
  const dir = tmpDir('codeweb-action-path-');
  try {
    const gitLog = join(dir, 'git.log');
    const bin = fakeBin(dir, { git: `echo "git $*" >> "${gitLog}"; exit 0` });
    const r = runStep('Locate codeweb', dir, {
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_ACTION_PATH: join(PLUGIN_ROOT, '.github', 'actions', 'codeweb-gate'),
      RUNNER_TEMP: dir,
      CODEWEB_REF: '',
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(realpathSync(r.outputs.root), realpathSync(PLUGIN_ROOT), 'root resolves to the repo the Action lives in');
    assert.ok(existsSync(join(r.outputs.root, 'scripts', 'ci-gate.mjs')));
    assert.equal(existsSync(gitLog), false, 'no git command runs: the pinned checkout is used as is');
    assert.doesNotMatch(r.stdout, /::warning::/);
  } finally { cleanup(dir); }
});

test('t5_2 OPS-07: an explicit codeweb-ref still works, and warns that it bypasses the pin', bashTest, () => {
  const dir = tmpDir('codeweb-action-ref-');
  try {
    const gitLog = join(dir, 'git.log');
    const bin = fakeBin(dir, { git: `echo "git $*" >> "${gitLog}"; exit 0` });
    const r = runStep('Locate codeweb', dir, {
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_ACTION_PATH: join(PLUGIN_ROOT, '.github', 'actions', 'codeweb-gate'),
      RUNNER_TEMP: dir,
      CODEWEB_REF: 'v0.0.1',
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /::warning::codeweb-ref is set/, 'the override announces itself in the run log');
    assert.match(readFileSync(gitLog, 'utf8'), /git clone .*--branch v0\.0\.1 /, 'the override clones the requested ref');
    assert.equal(r.outputs.root, join(dir, 'codeweb'));
  } finally { cleanup(dir); }
});

test('t5_2 SEC-07: the gate and the comment both run code from the located engine root', () => {
  const yml = read(ACTION);
  assert.match(yml, /\$GITHUB_ACTION_PATH\/\.\.\/\.\.\/\.\./, 'the engine root is resolved from GITHUB_ACTION_PATH');
  const [override, pinned] = stepRun('Locate codeweb').split('\nelse\n');
  assert.match(override, /git clone/, 'the clone lives in the codeweb-ref branch');
  assert.ok(pinned, 'the step has a no-override branch');
  assert.doesNotMatch(pinned, /\bgit\b/, 'the default branch runs no git command');
  assert.doesNotMatch(yml, /- name: Fetch codeweb/, 'the unconditional clone step is gone');
  const gate = stepBlock('Run regression gate');
  assert.match(gate, /CODEWEB_ROOT: \$\{\{ steps\.engine\.outputs\.root \}\}/);
  assert.match(gate, /node "\$CODEWEB_ROOT\/scripts\/ci-gate\.mjs"/);
  const comment = stepBlock('Post structural review comment');
  assert.match(comment, /CODEWEB_ROOT: \$\{\{ steps\.engine\.outputs\.root \}\}/,
    'github-script gets the root through env: inside a nested uses: step GITHUB_ACTION_PATH is github-script\'s own path');
});

test('t5_2 T1.7: the comment script loads gate-sticky from the Action checkout and posts the digest', async () => {
  const yml = read(ACTION);
  const body = yml.split('        script: |\n')[1].split('\n    - name:')[0]
    .split('\n').map((line) => line.replace(/^ {10}/, '')).join('\n');
  const dir = tmpDir('codeweb-action-script-');
  const saved = { ...process.env };
  try {
    writeFileSync(join(dir, 'codeweb-gate.md'), '<!-- codeweb-gate --><!-- codeweb-gate:target=src -->\n## codeweb gate\n');
    Object.assign(process.env, { RUNNER_TEMP: dir, CODEWEB_ROOT: PLUGIN_ROOT, CODEWEB_TARGET: 'src', GITHUB_WORKSPACE: dir });
    const created = [];
    const warnings = [];
    const github = {
      rest: { issues: { listComments: async () => ({ data: [] }), createComment: async ({ body: b }) => { created.push(b); }, updateComment: async () => {} } },
      paginate: async () => [],
    };
    const core = { info() {}, warning: (m) => warnings.push(m) };
    const context = { repo: { owner: 'acme', repo: 'project' }, issue: { number: 7 }, payload: {} };
    const AsyncFunction = (async () => {}).constructor;
    await new AsyncFunction('require', 'github', 'context', 'core', body)(createRequire(import.meta.url), github, context, core);
    assert.deepEqual(warnings, [], 'the module import must succeed from the located root');
    assert.equal(created.length, 1);
    assert.match(created[0], /codeweb-gate:target=src/);
  } finally {
    for (const k of ['RUNNER_TEMP', 'CODEWEB_ROOT', 'CODEWEB_TARGET', 'GITHUB_WORKSPACE']) {
      if (k in saved) process.env[k] = saved[k]; else delete process.env[k];
    }
    cleanup(dir);
  }
});

test('t5_2 SEC-07: codeweb-ref is validated before it is echoed or reaches git', bashTest, () => {
  const dir = tmpDir('codeweb-action-badref-');
  try {
    for (const ref of ['--upload-pack=touch /tmp/pwned', 'v1;id', 'v1 v2', '-v1', 'main\n::error::x']) {
      const gitLog = join(dir, 'git.log');
      const bin = fakeBin(dir, { git: `echo "git $*" >> "${gitLog}"; exit 0` });
      const r = runStep('Locate codeweb', dir, {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_ACTION_PATH: join(PLUGIN_ROOT, '.github', 'actions', 'codeweb-gate'),
        RUNNER_TEMP: dir,
        CODEWEB_REF: ref,
      });
      assert.notEqual(r.status, 0, `${JSON.stringify(ref)} must be rejected`);
      assert.match(r.stdout, /::error::codeweb-ref must be/, `${JSON.stringify(ref)}: names the rule`);
      assert.equal(existsSync(gitLog), false, `${JSON.stringify(ref)}: git never runs`);
      assert.ok(!r.stdout.includes(ref), `${JSON.stringify(ref)}: a rejected ref is never echoed`);
    }
  } finally { cleanup(dir); }
});

test('t5_2: the engine root keeps the runner\'s native path (no pwd), so Windows github-script can import from it', () => {
  const run = stepRun('Locate codeweb');
  assert.match(run, /root="\$GITHUB_ACTION_PATH\/\.\.\/\.\.\/\.\."/);
  assert.doesNotMatch(run, /\bpwd\b/, 'pwd turns D:\\a\\… into /d/a/… under Git Bash, which Node cannot import from');
});

// v0.16.1 and earlier Action releases still default codeweb-ref to main and clone it. The docs
// pin v0.16.1 and go live at merge, before the release that ships the pinned-checkout Action, so
// they carry a caveat until then. Once package.json moves past 0.16.1, the caveat must go.
const CAVEAT = /Action releases up to v0\.16\.1 still clone codeweb `main` unless you also set `codeweb-ref` to the same tag/;
const pastLastCloningRelease = (() => {
  const [a, b, c] = VERSION.split(/[.-]/).map(Number);
  return a > 0 || b > 16 || (b === 16 && c > 1);
})();

test('t5_2: docs carry the v0.16.1 cloning caveat until the release that ships this Action, then drop it', () => {
  // site/content/product.html is the authored page and docs/product.html is the built Pages copy.
  for (const file of ['docs/ci-gate.md', 'README.md', 'site/content/product.html', 'docs/product.html']) {
    const has = CAVEAT.test(read(file).replace(/<\/?code>/g, '`'));
    if (pastLastCloningRelease) {
      assert.equal(has, false, `${file}: ${TAG} ships the pinned-checkout Action, so remove the v0.16.1 cloning caveat`);
    } else {
      assert.equal(has, true, `${file}: while the docs pin ${TAG}, warn that it still clones main without codeweb-ref`);
    }
  }
});

// ---- the consumer's Node version is left alone (OPS-35) ----------------------------------------

test('t5_2 OPS-35: setup-node runs only when the job has no Node >= 22', bashTest, () => {
  const dir = tmpDir('codeweb-action-node-');
  try {
    const cases = [['24', 'true'], ['22', 'true'], ['20', 'false'], ['18', 'false'], [null, 'false']];
    for (const [major, ready] of cases) {
      const tools = major ? { node: `case "$1" in -p) echo ${major};; --version) echo v${major}.1.0;; esac` } : {};
      const bin = fakeBin(join(dir, String(major)), tools);
      const r = runStep('Check Node', dir, { PATH: bin });
      assert.equal(r.status, 0, `${major}: ${r.stdout}${r.stderr}`);
      assert.equal(r.outputs.ready, ready, `Node ${major ?? 'missing'} → ready=${ready}`);
      if (ready === 'false') assert.match(r.stdout, /::notice::.*the job's Node is missing or older than 22/, 'installing Node 22 is announced, since later steps will see it');
    }
  } finally { cleanup(dir); }
  const setup = stepBlock('Set up Node');
  assert.match(setup, /if: steps\.node\.outputs\.ready != 'true'/, 'setup-node is conditional');
  assert.match(setup, /uses: actions\/setup-node@/);
  const yml = read(ACTION);
  assert.equal((yml.match(/actions\/setup-node@/g) || []).length, 1, 'no other, unconditional setup-node step');
});

test('t5_2: docs/ci-gate.md explains the pinned engine, the override warning, and the Node policy', () => {
  const docs = read('docs/ci-gate.md');
  assert.doesNotMatch(docs, /defaults to `main`/, 'the old main default is no longer documented');
  assert.match(docs, /`codeweb-ref`[^\n]*override/i, 'codeweb-ref is described as an override');
  assert.match(docs, /Node 22/, 'the Node policy is documented');
});

test('every codeweb-gate@ usage example pins a release tag, never @main', () => {
  const uses = actionRefUses();
  assert.ok(uses.length > 0, 'the docs must show how to reference the Action');
  const bad = uses.filter((h) => h.value !== TAG);
  assert.deepEqual(bad.map((h) => `${h.file}:${h.line} ${h.text}`), [],
    `every Action ref must pin ${TAG}`);
});

test('the pinned tag is a released version, not an unreleased bump', () => {
  // CHANGELOG is the release receipt: a pin may only name a version that has a dated section.
  const changelog = read('CHANGELOG.md');
  assert.match(changelog, new RegExp(`\\[${VERSION.replace(/\./g, '\\.')}\\]`),
    `${TAG} must appear in CHANGELOG.md before docs send strangers to it`);
});

test('the doc pins are version-synced, so a release cannot leave them behind', () => {
  // The rot this closes: docs sat on v0.12.0 through the whole v0.13.0 release because nothing
  // rewrote them. syncTargets now owns every pinned surface.
  const utils = read('scripts/release-utils.mjs');
  const synced = utils.slice(utils.indexOf('export function syncTargets'));
  for (const file of ['docs/ci-gate.md', 'docs/reference.md', 'site/content/product.html', ACTION]) {
    assert.ok(synced.includes(file), `syncTargets must own ${file} so its pin rolls with the release`);
  }
});

// ---- the adoption counter is observable, not silently null ------------------------------------

test('the ledger records gateReposExternal and surfaces WHY when it cannot', () => {
  const wf = read('.github/workflows/acquisition-ledger.yml');
  // T11.2 moved the row computation out of inline workflow JS into the tested buildLedgerRow.
  assert.match(wf, /render-acquisition\.mjs row/, 'the workflow builds the row with the renderer');
  assert.match(read('scripts/render-acquisition.mjs'), /gateReposExternal:/, 'the Teams demand signal is computed');
  assert.match(wf, /search\/code/, 'from public code search, per REVENUE §2');
  // The silent-null bug: `curl -sf … || echo '{}'` swallowed the status, so an unusable
  // credential looked identical to a genuine zero-adoption reading.
  assert.match(wf, /%\{http_code\}/, 'the search response status must be captured, not swallowed');
  assert.match(wf, /::warning::/, 'a failed search must announce itself in the run log');
  assert.doesNotMatch(wf, /curl -sf[^\n]*search\/code/, 'the -f swallow-the-status form must be gone');
  // curl -w already prints 000 on a transport failure, so an `|| echo '000'` fallback concatenates
  // a second one and the warning reads "HTTP 000000" — a status that does not exist.
  assert.doesNotMatch(wf, /\|\|\s*echo\s*'000'/,
    'the transport-failure fallback must replace the status, not append a second one');
});

test('the ledger accepts an operator-supplied search credential, gated like every other secret', () => {
  const wf = read('.github/workflows/acquisition-ledger.yml');
  // Global code search rejects the Actions installation token; the repo's established escape
  // hatch for that class is an optional secret that no-ops when absent (NPM_TOKEN pattern).
  assert.match(wf, /secrets\.CODE_SEARCH_TOKEN/, 'an optional PAT overrides the installation token');
  assert.match(wf, /github\.token/, 'and it still falls back to the built-in token');
});

test('the newest ledger row carries the gateReposExternal field', () => {
  const rows = read('bench/acquisition-ledger.jsonl').trim().split('\n');
  const newest = JSON.parse(rows[rows.length - 1]);
  assert.ok('gateReposExternal' in newest,
    'the newest snapshot must carry the field (number, or null when the search was unavailable)');
  const v = newest.gateReposExternal;
  assert.ok(v === null || Number.isInteger(v), `gateReposExternal must be an integer or null, got ${v}`);
});
