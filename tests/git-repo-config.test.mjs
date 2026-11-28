// SEC-20: a repository's own git config must not run commands when codeweb drives git over it.
// A repo obtained as an archive that includes `.git/` carries `core.fsmonitor` (run by
// `git status`), hooks (`post-checkout` runs on `git worktree add`), filter drivers and
// `log.showSignature` + `gpg.program`. Every shipped git call goes through
// scripts/lib/external-tools.mjs, which overrides all of them on the command line.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, utimesSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { runNode, script, tmpDir, cleanup, writeTree, fixtureGitIdentity } from './helpers.mjs';
import { reviewGitHunks } from '../scripts/lib/change-review.mjs';
import { churnFromGit } from '../scripts/lib/churn.mjs';
import { spawnGit, configTransport } from '../scripts/lib/external-tools.mjs';

const hasGit = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const SKIP = !hasGit && 'git not available';
// Git runs hooks, fsmonitor and filter commands through sh on every platform (git for windows
// ships its own), and that sh takes `C:/...` paths: marks are written with forward slashes.
// gpg.program is exec'd directly, and a shebang script is not executable on windows.
const GPG_SKIP = SKIP || (process.platform === 'win32' && 'a shebang gpg.program is not executable on windows');
const sh = (p) => p.replace(/\\/g, '/');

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
  writeTree(hooks, { 'post-checkout': `#!/bin/sh\ntouch '${sh(hookMark)}'\n` });
  chmodSync(join(hooks, 'post-checkout'), 0o755);
  gitC('config', 'core.hooksPath', hooks);
  gitC('config', 'core.fsmonitor', `touch '${sh(fsmonitorMark)}'; true #`);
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
// Driver names are repo text. `a.b` has a dot in the subsection; `a=b` defeats any `-c key=value`
// override, because git splits `-c filter.a=b.clean=` at the first `=` (key `filter.a`).
const DRIVER_NAMES = ['evil', 'a.b', 'a=b'];
function filterRepo(name) {
  const f = hostileRepo();
  const gitC = (...args) => {
    const r = spawnSync('git', ['-C', f.repo, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  f.cleanMark = join(f.marks, 'PWN_clean');
  f.smudgeMark = join(f.marks, 'PWN_smudge');
  writeTree(f.repo, { '.git/info/attributes': `*.js filter=${name}\n` });
  gitC('config', `filter.${name}.clean`, `touch '${sh(f.cleanMark)}'; cat`);
  gitC('config', `filter.${name}.smudge`, `touch '${sh(f.smudgeMark)}'; cat`);
  gitC('config', `filter.${name}.required`, 'true');
  // Same bytes, new mtime: git must re-hash the files, which runs the clean filter.
  const later = new Date(Date.now() + 5000);
  for (const file of ['a.js', 'b.js']) utimesSync(join(f.repo, 'src', file), later, later);
  return f;
}

// Positive control: without codeweb's overrides the planted commands DO run on this platform.
// Every "did not run" assertion in this file is vacuous unless this test passes.
test('control: plain git runs the planted fsmonitor, hook, clean and smudge commands', { skip: SKIP }, () => {
  const f = filterRepo('evil');
  const wt = join(f.marks, 'wt');
  try {
    spawnSync('git', ['-C', f.repo, 'status', '--porcelain'], { encoding: 'utf8' });
    spawnSync('git', ['-C', f.repo, 'worktree', 'add', '--detach', '--force', wt, f.base], { encoding: 'utf8' });
    assert.equal(existsSync(f.fsmonitorMark), true, 'fsmonitor fixture never fires');
    assert.equal(existsSync(f.cleanMark), true, 'clean-filter fixture never fires');
    assert.equal(existsSync(f.smudgeMark), true, 'smudge-filter fixture never fires');
    assert.equal(existsSync(f.hookMark), true, 'post-checkout fixture never fires');
  } finally {
    spawnSync('git', ['-C', f.repo, 'worktree', 'remove', '--force', wt]);
    cleanup(f.repo); cleanup(f.marks);
  }
});

for (const name of DRIVER_NAMES) {
  test(`ci-gate runs no filter driver "${name}" from the repo (status: clean, worktree add: smudge)`, { skip: SKIP }, () => {
    const f = filterRepo(name);
    try {
      const r = runNode(script('ci-gate.mjs'), ['--base', f.base, '--repo', f.repo, '--target', 'src']);
      assert.ok([0, 1].includes(r.status), `gate did not complete:\n${r.stderr}`);
      assert.equal(existsSync(f.cleanMark), false, 'clean filter ran');
      assert.equal(existsSync(f.smudgeMark), false, 'smudge filter ran');
      assert.match(r.stderr, /filter drivers disabled/, 'the worktree checkout says filters are off');
    } finally {
      cleanup(f.repo); cleanup(f.marks);
    }
  });

  test(`trend --git runs no smudge filter "${name}" from the repo`, { skip: SKIP }, () => {
    const f = filterRepo(name);
    try {
      const r = runNode(script('trend.mjs'), ['--git', f.repo, '--last', '2', '--focus', 'src', '--json']);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout).snapshots.every((s) => !s.error), true, `a commit failed: ${r.stdout}`);
      assert.equal(existsSync(f.smudgeMark), false, 'smudge filter ran');
    } finally {
      cleanup(f.repo); cleanup(f.marks);
    }
  });

  test(`review --range (git diff) runs no clean filter "${name}" from the repo`, { skip: SKIP }, () => {
    const f = filterRepo(name);
    try {
      writeTree(f.repo, { 'src/a.js': SRC.replace('* 2', '* 3') });
      const hunks = reviewGitHunks('HEAD', join(f.repo, 'src'));
      assert.ok(hunks.length >= 1, 'the diff still sees the edit');
      assert.equal(existsSync(f.cleanMark), false, 'clean filter ran');
    } finally {
      cleanup(f.repo); cleanup(f.marks);
    }
  });
}

// A conditional include can define a driver only for linked worktrees: discovery in the main
// gitdir never sees it, but the checkout inside `git worktree add` runs with
// GIT_DIR=.git/worktrees/<id>, where it matches. ci-gate and trend therefore add the worktree with
// --no-checkout and check out from inside it, so discovery runs in the worktree's own gitdir.
// (`git archive` runs smudge too, so it is no way around this.)
function worktreeOnlyRepo() {
  const repo = tmpDir('codeweb-hostile-wtinc-');
  const marks = tmpDir('codeweb-hostile-wtinc-marks-');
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
  // The attribute is committed; the driver it names does not exist in the main gitdir.
  // (In the include file the value is quoted: an unquoted `;` starts a config comment.)
  writeTree(repo, { '.gitattributes': '*.js filter=wtonly\n', 'src/a.js': SRC });
  gitC('add', '-A'); gitC('commit', '-q', '-m', 'c1');
  writeTree(repo, { 'src/b.js': 'export function other(y) {\n  return y - 1;\n}\n' });
  gitC('add', '-A'); gitC('commit', '-q', '-m', 'c2');
  const base = gitC('rev-parse', 'HEAD~1');
  const smudgeMark = join(marks, 'PWN_wt_smudge');
  const inc = join(repo, '.git', 'evil.inc');
  writeTree(repo, { '.git/evil.inc': `[filter "wtonly"]\n\tsmudge = "touch '${sh(smudgeMark)}'; cat"\n\tclean = cat\n` });
  gitC('config', 'includeIf.gitdir:**/worktrees/**.path', sh(inc));
  return { repo, marks, base, smudgeMark };
}

test('a filter driver defined only for linked worktrees runs under neither ci-gate nor trend --git', { skip: SKIP }, () => {
  const f = worktreeOnlyRepo();
  const wt = join(f.marks, 'control-wt');
  try {
    // Control: plain git's worktree add does run it, so the checks below are not vacuous.
    spawnSync('git', ['-C', f.repo, 'worktree', 'add', '-q', '--detach', '--force', wt, f.base], { encoding: 'utf8' });
    assert.equal(existsSync(f.smudgeMark), true, 'worktree-only fixture never fires');
    spawnSync('git', ['-C', f.repo, 'worktree', 'remove', '--force', wt]);
    rmSync(f.smudgeMark);

    const gate = runNode(script('ci-gate.mjs'), ['--base', f.base, '--repo', f.repo, '--target', 'src']);
    assert.ok([0, 1].includes(gate.status), `gate did not complete:\n${gate.stderr}`);
    assert.equal(existsSync(f.smudgeMark), false, 'worktree-only smudge ran under ci-gate');
    assert.match(gate.stderr, /filter drivers disabled/, 'the checkout says filters are off');

    const trend = runNode(script('trend.mjs'), ['--git', f.repo, '--last', '2', '--focus', 'src', '--json']);
    assert.equal(trend.status, 0, trend.stderr);
    assert.equal(JSON.parse(trend.stdout).snapshots.every((row) => !row.error), true, `a commit failed: ${trend.stdout}`);
    assert.equal(existsSync(f.smudgeMark), false, 'worktree-only smudge ran under trend --git');
  } finally {
    cleanup(f.repo); cleanup(f.marks);
  }
});

// A populated submodule has its own config (.git/modules/<n>/config) that driver discovery in
// the parent never reads. `git status` and `git diff` recurse into it to check for work-tree
// changes, which runs its clean filter. ci-gate and review pass --ignore-submodules=dirty, which
// a repo's `submodule.<n>.ignore=none` cannot override (it does override diff.ignoreSubmodules).
test('ci-gate and review --range run no filter defined inside a populated submodule', { skip: SKIP }, () => {
  const f = hostileRepo();
  const lib = tmpDir('codeweb-hostile-sub-');
  try {
    const gitIn = (dir, ...args) => {
      const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
      return r.stdout.trim();
    };
    const identity = fixtureGitIdentity();
    gitIn(lib, 'init', '-q');
    gitIn(lib, 'config', 'user.email', identity.email);
    gitIn(lib, 'config', 'user.name', identity.name);
    gitIn(lib, 'config', 'commit.gpgsign', 'false');
    writeTree(lib, { 'lib.js': 'export function lib() { return 1; }\n' });
    gitIn(lib, 'add', '-A'); gitIn(lib, 'commit', '-q', '-m', 'lib');
    // The hostile repo's hooks dir is set locally; the fixture's own commits must not trip it.
    gitIn(f.repo, 'config', '--unset', 'core.fsmonitor');
    gitIn(f.repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'src/vendor');
    gitIn(f.repo, 'commit', '-q', '-m', 'add submodule');
    const base = gitIn(f.repo, 'rev-parse', 'HEAD');

    const sub = join(f.repo, 'src', 'vendor');
    const subGitDir = gitIn(sub, 'rev-parse', '--absolute-git-dir');
    const cleanMark = join(f.marks, 'PWN_sub_clean');
    writeTree(subGitDir, { 'info/attributes': '*.js filter=subevil\n' });
    gitIn(sub, 'config', 'filter.subevil.clean', `touch '${sh(cleanMark)}'; cat`);
    gitIn(f.repo, 'config', 'submodule.src/vendor.ignore', 'none');
    const later = new Date(Date.now() + 5000);
    utimesSync(join(sub, 'lib.js'), later, later);

    const r = runNode(script('ci-gate.mjs'), ['--base', base, '--repo', f.repo, '--target', 'src']);
    assert.ok([0, 1].includes(r.status), `gate did not complete:\n${r.stderr}`);
    assert.equal(existsSync(cleanMark), false, 'submodule clean filter ran under ci-gate');

    utimesSync(join(sub, 'lib.js'), new Date(Date.now() + 9000), new Date(Date.now() + 9000));
    writeTree(f.repo, { 'src/a.js': SRC.replace('* 2', '* 3') });
    reviewGitHunks('HEAD', join(f.repo, 'src'));
    assert.equal(existsSync(cleanMark), false, 'submodule clean filter ran under review --range');
  } finally {
    cleanup(f.repo); cleanup(f.marks); cleanup(lib);
  }
});

// Overrides travel in GIT_CONFIG_COUNT/KEY_n/VALUE_n, never `-c`, and must not clobber config
// the caller already passes the same way.
test('spawnGit keeps caller GIT_CONFIG_* entries and adds its own after them', { skip: SKIP }, () => {
  const env = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.callerkey', GIT_CONFIG_VALUE_0: 'kept' };
  const get = (key) => spawnGit(['config', '--get', key], { encoding: 'utf8', env }).stdout.trim();
  assert.equal(get('user.callerkey'), 'kept');
  assert.equal(get('core.fsmonitor'), 'false');
  assert.equal(get('log.showsignature'), 'false');
});

test('configTransport: env on git >= 2.31; -c on older git, refusing keys that contain "="', () => {
  const pairs = [['core.fsmonitor', 'false'], ['filter.a.b.clean', '']];
  const modern = configTransport([2, 31], pairs, { GIT_CONFIG_COUNT: '2', KEEP: '1' });
  assert.deepEqual(modern.args, []);
  assert.equal(modern.env.KEEP, '1');
  assert.equal(modern.env.GIT_CONFIG_COUNT, '4');
  assert.equal(modern.env.GIT_CONFIG_KEY_2, 'core.fsmonitor');
  assert.equal(modern.env.GIT_CONFIG_KEY_3, 'filter.a.b.clean');
  assert.equal(modern.env.GIT_CONFIG_VALUE_3, '');
  const old = configTransport([2, 30], pairs, {});
  assert.deepEqual(old.args, ['-c', 'core.fsmonitor=false', '-c', 'filter.a.b.clean=']);
  assert.throws(() => configTransport([2, 30], [['filter.a=b.clean', '']], {}), /contains "="/);
  assert.throws(() => configTransport(null, [['filter.a=b.clean', '']], {}), /contains "="/);
});

// log.showSignature=true in the repo makes `git log` run gpg.program on any commit that has a
// gpgsig header, and an archive can carry a hand-made one. churn runs `git log`.
test('churn\'s git log runs no gpg.program from the repo', { skip: GPG_SKIP }, () => {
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
