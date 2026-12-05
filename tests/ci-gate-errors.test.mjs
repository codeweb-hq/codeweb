// QA-27: ci-gate's error paths. Coverage showed the graph-build failure, the --md write failure,
// the --on-incomplete check and every fail-closed guard on the diff child untested. A setup or
// analysis failure must exit 2 and clean up after itself; it must never print a verdict, and a
// best-effort --md failure must never change one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runNode, script, SCRIPTS, tmpDir, cleanup, writeTree, fixtureGitIdentity } from './helpers.mjs';

const hasGit = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const skip = hasGit ? false : 'git not available';

function repoWithBase() {
  const repo = tmpDir('codeweb-gateerr-');
  const git = (...args) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r;
  };
  git('init', '-q');
  const identity = fixtureGitIdentity();
  git('config', 'user.email', identity.email);
  git('config', 'user.name', identity.name);
  git('config', 'commit.gpgsign', 'false');
  writeTree(repo, { 'src/a.js': 'export function a(x) {\n  return x + 1;\n}\n' });
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  return { repo, base: git('rev-parse', 'HEAD').stdout.trim(), git };
}

// The gate's scratch space goes to a private temp dir, so a test can prove it was removed.
function privateTmp() {
  const dir = tmpDir('codeweb-gatetmp-');
  return { dir, env: { TMPDIR: dir, TMP: dir, TEMP: dir } };
}

test('ci-gate: a working-tree graph build failure exits 2 and forwards the pipeline\'s own reason', { skip }, () => {
  const { repo, base } = repoWithBase();
  const tmp = privateTmp();
  try {
    const r = runNode(script('ci-gate.mjs'), ['--base', base, '--repo', repo, '--target', 'no-such-dir'], { env: tmp.env });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /gate error: graph build failed for "after" \(exit 2\)/);
    assert.match(r.stderr, /target not found/, 'the child stderr tail is forwarded, not swallowed');
    assert.equal(r.stdout, '', 'no verdict is printed');
    assert.deepEqual(readdirSync(tmp.dir), [], 'the scratch dir is removed');
  } finally { cleanup(repo); cleanup(tmp.dir); }
});

test('ci-gate: a base graph build failure exits 2 and removes the base worktree', { skip }, () => {
  const { repo, base, git } = repoWithBase();
  const tmp = privateTmp();
  try {
    // The target exists in the working tree only, so the BEFORE build (at the base ref) fails.
    writeTree(repo, { 'pkg/b.js': 'export function b() {\n  return 2;\n}\n' });
    const r = runNode(script('ci-gate.mjs'), ['--base', base, '--repo', repo, '--target', 'pkg'], { env: tmp.env });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /gate error: graph build failed for "before"/);
    assert.equal(r.stdout, '');
    const worktrees = git('worktree', 'list', '--porcelain').stdout.match(/^worktree /gm) || [];
    assert.equal(worktrees.length, 1, 'only the main worktree remains');
    assert.deepEqual(readdirSync(tmp.dir), [], 'the scratch dir is removed');
  } finally { cleanup(repo); cleanup(tmp.dir); }
});

test('ci-gate: a --md write failure is reported and leaves the verdict alone', { skip }, () => {
  const { repo, base } = repoWithBase();
  const unwritable = tmpDir('codeweb-gatemd-'); // a directory: writeFileSync fails on it
  try {
    const r = runNode(script('ci-gate.mjs'), ['--base', base, '--repo', repo, '--target', 'src', '--md', unwritable]);
    assert.equal(r.status, 0, `an unchanged tree still passes:\n${r.stderr}`);
    assert.match(r.stderr, /gate comment not written:/);
    assert.ok(r.stdout.length > 0, 'the digest still reaches stdout');
  } finally { cleanup(repo); cleanup(unwritable); }
});

test('ci-gate: --on-incomplete and CODEWEB_ON_INCOMPLETE accept only warn or fail', () => {
  const flag = runNode(script('ci-gate.mjs'), ['--base', 'HEAD', '--on-incomplete', 'sometimes']);
  assert.equal(flag.status, 2);
  assert.match(flag.stderr, /must be warn or fail \(got "sometimes"\)/);
  const env = runNode(script('ci-gate.mjs'), ['--base', 'HEAD'], { env: { CODEWEB_ON_INCOMPLETE: 'loud' } });
  assert.equal(env.status, 2);
  assert.match(env.stderr, /must be warn or fail \(got "loud"\)/);
});

// The gate trusts no exit code alone: a diff child that crashes, prints no JSON, or prints JSON
// that breaks the verdict contract must fail closed (exit 2), never pass. A copy of scripts/ with a
// stub diff.mjs stands in for each broken child.
const BROKEN_DIFFS = [
  ['exits outside 0-2', 'process.exit(3);', /diff analysis did not complete \(exit 3\)/],
  ['prints no JSON', 'console.log("all good"); process.exit(0);', /diff analysis returned no valid JSON verdict/],
  ['breaks the verdict contract', 'console.log(JSON.stringify({ ok: true, regressions: [] })); process.exit(0);', /incomplete or inconsistent verdict/],
];
for (const [label, body, message] of BROKEN_DIFFS) {
  test(`ci-gate: a diff child that ${label} fails closed with exit 2`, { skip }, () => {
    const { repo, base } = repoWithBase();
    const copy = tmpDir('codeweb-gatestub-');
    try {
      cpSync(SCRIPTS, join(copy, 'scripts'), { recursive: true });
      writeFileSync(join(copy, 'scripts', 'diff.mjs'), `${body}\n`);
      const r = runNode(join(copy, 'scripts', 'ci-gate.mjs'), ['--base', base, '--repo', repo, '--target', 'src']);
      assert.equal(r.status, 2, `${label}: ${r.stderr}`);
      assert.match(r.stderr, message);
      assert.equal(r.stdout, '', 'no verdict is printed');
    } finally { cleanup(repo); cleanup(copy); }
  });
}
