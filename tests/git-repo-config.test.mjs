// SEC-20: a repository's own git config must not run commands when codeweb drives git over it.
// A repo obtained as an archive that includes `.git/` carries `core.fsmonitor` (run by
// `git status`) and hooks (`post-checkout` runs on `git worktree add`). Every shipped git call
// goes through scripts/lib/external-tools.mjs, which overrides both on the command line.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { runNode, script, tmpDir, cleanup, writeTree, fixtureGitIdentity } from './helpers.mjs';

const hasGit = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
// The planted commands are sh scripts; git for windows runs them too, but `touch` paths and
// chmod semantics differ there. The override itself is platform-neutral (os.devNull).
const SKIP = !hasGit ? 'git not available' : process.platform === 'win32' && 'planted sh hooks are unix-only';

const SRC = 'export function compute(x) {\n  return x * 2 + 1;\n}\n';

// A committed repo whose LOCAL config runs a command from fsmonitor and from a post-checkout
// hook. Local config is set after the fixture commits so only codeweb's own git calls can
// trigger it. core.hooksPath is local so a user-level hooksPath cannot mask the reproduction.
function hostileRepo() {
  const repo = tmpDir('codeweb-hostile-git-');
  const marks = tmpDir('codeweb-hostile-marks-');
  const gitC = (...args) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  gitC('init', '-q');
  const identity = fixtureGitIdentity();
  gitC('config', 'user.email', identity.email);
  gitC('config', 'user.name', identity.name);
  gitC('config', 'commit.gpgsign', 'false');
  writeTree(repo, { 'src/a.js': SRC });
  gitC('add', '-A'); gitC('commit', '-q', '-m', 'c1');
  writeTree(repo, { 'src/b.js': 'export function other(y) {\n  return y - 1;\n}\n' });
  gitC('add', '-A'); gitC('commit', '-q', '-m', 'c2');
  const base = gitC('rev-parse', 'HEAD~1');

  const fsmonitorMark = join(marks, 'PWN_fsmonitor');
  const hookMark = join(marks, 'PWN_post_checkout');
  const hooks = join(repo, 'evil-hooks');
  writeTree(hooks, { 'post-checkout': `#!/bin/sh\ntouch '${hookMark}'\n` });
  chmodSync(join(hooks, 'post-checkout'), 0o755);
  gitC('config', 'core.hooksPath', hooks);
  gitC('config', 'core.fsmonitor', `touch '${fsmonitorMark}'; true #`);
  return { repo, marks, base, fsmonitorMark, hookMark };
}

test('ci-gate runs neither the repo\'s core.fsmonitor nor its post-checkout hook', { skip: SKIP }, () => {
  const f = hostileRepo();
  try {
    const r = runNode(script('ci-gate.mjs'), ['--base', f.base, '--repo', f.repo, '--target', 'src']);
    assert.ok([0, 1].includes(r.status), `gate did not complete:\n${r.stderr}`);
    assert.equal(existsSync(f.fsmonitorMark), false, 'core.fsmonitor ran');
    assert.equal(existsSync(f.hookMark), false, 'post-checkout hook ran');
  } finally {
    cleanup(f.repo); cleanup(f.marks);
  }
});

test('trend --git does not run the repo\'s post-checkout hook', { skip: SKIP }, () => {
  const f = hostileRepo();
  try {
    const r = runNode(script('trend.mjs'), ['--git', f.repo, '--last', '2', '--focus', 'src', '--json']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).snapshots.length, 2, 'both commits were charted');
    assert.equal(existsSync(f.hookMark), false, 'post-checkout hook ran');
    assert.equal(existsSync(f.fsmonitorMark), false, 'core.fsmonitor ran');
  } finally {
    cleanup(f.repo); cleanup(f.marks);
  }
});
