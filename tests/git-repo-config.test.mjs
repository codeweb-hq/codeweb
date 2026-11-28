// SEC-20: a repository's own git config must not run commands when codeweb drives git over it.
// A repo obtained as an archive that includes `.git/` carries `core.fsmonitor` (run by
// `git status`), hooks (`post-checkout` runs on `git worktree add`), filter drivers and
// `log.showSignature` + `gpg.program`. Every shipped git call goes through
// scripts/lib/external-tools.mjs, which overrides all of them on the command line.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { runNode, script, tmpDir, cleanup, writeTree, fixtureGitIdentity } from './helpers.mjs';
import { reviewGitHunks } from '../scripts/lib/change-review.mjs';
import { churnFromGit } from '../scripts/lib/churn.mjs';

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

// Filter drivers: `.git/config` names a command, `.git/info/attributes` applies it. clean runs
// when git hashes a stat-dirty work-tree file (`status`, `diff` against the work tree); smudge
// runs on checkout (`worktree add`). required=true is set too: emptying a required driver
// without also clearing `required` makes git fail instead of passing content through.
function filterRepo() {
  const f = hostileRepo();
  const gitC = (...args) => {
    const r = spawnSync('git', ['-C', f.repo, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  f.cleanMark = join(f.marks, 'PWN_clean');
  f.smudgeMark = join(f.marks, 'PWN_smudge');
  writeTree(f.repo, { '.git/info/attributes': '*.js filter=evil\n' });
  gitC('config', 'filter.evil.clean', `touch '${f.cleanMark}'; cat`);
  gitC('config', 'filter.evil.smudge', `touch '${f.smudgeMark}'; cat`);
  gitC('config', 'filter.evil.required', 'true');
  // Same bytes, new mtime: git must re-hash the files, which runs the clean filter.
  const later = new Date(Date.now() + 5000);
  for (const name of ['a.js', 'b.js']) utimesSync(join(f.repo, 'src', name), later, later);
  return f;
}

test('ci-gate runs no filter driver from the repo (status: clean, worktree add: smudge)', { skip: SKIP }, () => {
  const f = filterRepo();
  try {
    const r = runNode(script('ci-gate.mjs'), ['--base', f.base, '--repo', f.repo, '--target', 'src']);
    assert.ok([0, 1].includes(r.status), `gate did not complete:\n${r.stderr}`);
    assert.equal(existsSync(f.cleanMark), false, 'clean filter ran');
    assert.equal(existsSync(f.smudgeMark), false, 'smudge filter ran');
  } finally {
    cleanup(f.repo); cleanup(f.marks);
  }
});

test('trend --git runs no smudge filter from the repo', { skip: SKIP }, () => {
  const f = filterRepo();
  try {
    const r = runNode(script('trend.mjs'), ['--git', f.repo, '--last', '2', '--focus', 'src', '--json']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).snapshots.every((s) => !s.error), true, `a commit failed: ${r.stdout}`);
    assert.equal(existsSync(f.smudgeMark), false, 'smudge filter ran');
  } finally {
    cleanup(f.repo); cleanup(f.marks);
  }
});

test('review --range (git diff) runs no clean filter from the repo', { skip: SKIP }, () => {
  const f = filterRepo();
  try {
    writeTree(f.repo, { 'src/a.js': SRC.replace('* 2', '* 3') });
    const hunks = reviewGitHunks('HEAD', join(f.repo, 'src'));
    assert.ok(hunks.length >= 1, 'the diff still sees the edit');
    assert.equal(existsSync(f.cleanMark), false, 'clean filter ran');
  } finally {
    cleanup(f.repo); cleanup(f.marks);
  }
});

// log.showSignature=true in the repo makes `git log` run gpg.program on any commit that has a
// gpgsig header, and an archive can carry a hand-made one. churn runs `git log`.
test('churn\'s git log runs no gpg.program from the repo', { skip: SKIP }, () => {
  const f = hostileRepo();
  try {
    const gitC = (args, input) => {
      const r = spawnSync('git', ['-C', f.repo, ...args], { encoding: 'utf8', input });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
      return r.stdout.trim();
    };
    const tree = gitC(['rev-parse', 'HEAD^{tree}']);
    const head = gitC(['rev-parse', 'HEAD']);
    const signed = gitC(['hash-object', '-t', 'commit', '-w', '--stdin'], [
      `tree ${tree}`, `parent ${head}`,
      'author A <a@example.invalid> 1700000000 +0000', 'committer A <a@example.invalid> 1700000000 +0000',
      'gpgsig -----BEGIN PGP SIGNATURE-----', ' ', ' -----END PGP SIGNATURE-----', '', 'signed', '',
    ].join('\n'));
    gitC(['update-ref', 'HEAD', signed]);
    const gpgMark = join(f.marks, 'PWN_gpg');
    writeTree(f.marks, { 'gpg.sh': `#!/bin/sh\ntouch '${gpgMark}'\nexit 1\n` });
    chmodSync(join(f.marks, 'gpg.sh'), 0o755);
    gitC(['config', 'gpg.program', join(f.marks, 'gpg.sh')]);
    gitC(['config', 'log.showSignature', 'true']);

    const counts = churnFromGit(f.repo);
    assert.equal(counts['src/a.js'], 1, 'churn still counts history');
    assert.equal(existsSync(gpgMark), false, 'gpg.program ran');
  } finally {
    cleanup(f.repo); cleanup(f.marks);
  }
});
