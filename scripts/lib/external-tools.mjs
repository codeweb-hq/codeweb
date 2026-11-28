// The one place codeweb starts git and ctags. Both read configuration from the repository they
// run over, and some of that configuration runs commands or changes results:
//  - git runs commands named in the repo's own config. A repo shipped as an archive with its
//    `.git/` carries that config (SEC-20). Command-line-scope config overrides every config file,
//    so each call turns off:
//      core.fsmonitor           run by `status`
//      core.hooksPath           hooks such as `post-checkout` on `worktree add`; pointed at an
//                               empty private directory, so no hook can be found
//      log.showSignature        makes `log` run gpg.program on any commit with a gpgsig header
//      submodule.recurse        would carry checkouts into submodules, whose config we never read
//      filter.<name>.*          clean (`status`, `diff`) and smudge/process (checkout);
//                               driver names are discovered per repo, see filterNames(), and
//                               worktrees are checked out through addWorktree()
//    The overrides travel in GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n (git 2.31+),
//    which keep key and value apart. `-c key=value` splits at the first `=`, and a driver name is
//    repo text: `-c filter.a=b.clean=` sets key `filter.a`, leaving driver `a=b` live.
//    Submodule config (.git/modules/<n>/config) is out of reach here; callers that let git look
//    into submodule work trees (`status`, `diff`) pass --ignore-submodules=dirty.
//  - universal-ctags loads `./.ctags.d/*.ctags` from its working directory, which can add
//    excludes or regex kinds and hide or forge symbols (SEC-23). `--options=NONE` must be the
//    first argument and turns off every option file and the environment; running from an empty
//    directory outside the target is the second belt. Callers pass absolute file paths.
// tests/no-shell.test.mjs fails if any shipped script spawns git or ctags anywhere else.

import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

let emptyDir = null;
/** An empty private directory: ctags' cwd and git's hooks directory. Removed at exit. */
function isolatedDir() {
  if (emptyDir) return emptyDir;
  emptyDir = mkdtempSync(join(tmpdir(), 'codeweb-tool-cwd-'));
  process.once('exit', () => { try { rmSync(emptyDir, { recursive: true, force: true }); } catch { /* best-effort */ } });
  return emptyDir;
}

const basePairs = () => [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', isolatedDir()],
  ['log.showSignature', 'false'],
  ['submodule.recurse', 'false'],
];

let versionCache;
/** [major, minor] of the git on PATH, or null when it cannot be read. */
function gitVersion() {
  if (versionCache !== undefined) return versionCache;
  const m = /(\d+)\.(\d+)/.exec(spawnSync('git', ['--version'], { encoding: 'utf8' }).stdout || '');
  versionCache = m ? [Number(m[1]), Number(m[2])] : null;
  return versionCache;
}

/**
 * How to hand config `pairs` to git: { args, env }. git >= 2.31 reads GIT_CONFIG_COUNT/KEY_n/VALUE_n,
 * appended after any entries `env` already carries. Older git (or an unreadable version) gets
 * `-c key=value`, which is only safe for keys without `=`; any such key throws instead.
 */
export function configTransport(version, pairs, env) {
  if (version && (version[0] > 2 || (version[0] === 2 && version[1] >= 31))) {
    const start = Number(env.GIT_CONFIG_COUNT) || 0;
    const out = { ...env, GIT_CONFIG_COUNT: String(start + pairs.length) };
    pairs.forEach(([key, value], i) => { out[`GIT_CONFIG_KEY_${start + i}`] = key; out[`GIT_CONFIG_VALUE_${start + i}`] = value; });
    return { args: [], env: out };
  }
  if (pairs.some(([key]) => key.includes('='))) {
    throw new Error(`[codeweb] refusing to run git: the repository configures a filter driver whose name contains "=", which git ${version ? version.join('.') : '(unknown version)'} cannot override safely. Install git 2.31 or newer.`);
  }
  return { args: pairs.flatMap(([key, value]) => ['-c', `${key}=${value}`]), env };
}

// The directory git will treat as the repo: options.cwd, then each leading `-C <dir>` in turn.
function gitDir(args, options) {
  let dir = resolve(options?.cwd || process.cwd());
  for (let i = 0; i < args.length && String(args[i]).startsWith('-'); i++) {
    if (args[i] === '-C') dir = resolve(dir, args[++i]);
    else if (args[i] === '-c') i++;
  }
  return dir;
}

// Filter drivers have no global off switch, and `--attr-source` does not cover
// .git/info/attributes, so each configured driver is emptied by name. An emptied driver that is
// also `required` makes git fail instead of passing content through, hence required=false.
// Discovery runs with the base overrides applied; git config itself runs no filters.
const filterCache = new Map(); // repo dir -> driver names
function filterNames(dir, env) {
  if (filterCache.has(dir)) return filterCache.get(dir);
  let names = [];
  try {
    const t = configTransport(gitVersion(), basePairs(), env);
    const r = spawnSync('git', [...t.args, 'config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$'],
      { cwd: dir, encoding: 'utf8', env: t.env });
    if (r.status === 0) {
      names = [...new Set(r.stdout.split(/\r?\n/).filter(Boolean)
        .map((key) => key.slice('filter.'.length, key.lastIndexOf('.'))))];
    }
  } catch { /* no git or no dir: the real call reports it */ }
  filterCache.set(dir, names);
  return names;
}

function safeGit(args, options = {}) {
  const dir = gitDir(args, options);
  const env = options.env || process.env;
  const names = filterNames(dir, env);
  const pairs = [...basePairs(), ...names.flatMap((n) => [
    [`filter.${n}.clean`, ''], [`filter.${n}.smudge`, ''], [`filter.${n}.process`, ''], [`filter.${n}.required`, 'false'],
  ])];
  const t = configTransport(gitVersion(), pairs, env);
  return { args: [...t.args, ...args], options: { ...options, env: t.env } };
}

/** spawnSync('git', ...) with repo-configured commands disabled. Same return shape; a refusal
 *  (old git, unsafe driver name) comes back as a failed result with the reason in stderr. */
export function spawnGit(args, options) {
  let s;
  try { s = safeGit(args, options); }
  catch (e) { return { pid: 0, output: [], stdout: '', stderr: e.message, status: 128, signal: null, error: e }; }
  return spawnSync('git', s.args, s.options);
}

/** execFileSync('git', ...) with repo-configured commands disabled. Throws like execFileSync. */
export function execGit(args, options) {
  const s = safeGit(args, options);
  return execFileSync('git', s.args, s.options);
}

const noticed = new Set();
/**
 * Materialize `ref` as a detached worktree at `wt`. Returns the failing spawnSync result, or the
 * checkout's. Config can differ per worktree (`includeIf "gitdir:**\/worktrees/**"`), and a plain
 * `worktree add` checks out under the NEW worktree's gitdir, where filterNames() never looked. So
 * add with --no-checkout, then check out from inside the worktree: discovery then reads the
 * worktree's own config and empties every driver it can see.
 */
export function addWorktree(repo, wt, ref, options = {}) {
  const add = spawnGit(['-C', repo, 'worktree', 'add', '--no-checkout', '--detach', '--force', wt, ref], { encoding: 'utf8', ...options });
  if (add.status !== 0) return add;
  const head = spawnGit(['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8', ...options });
  if (head.status !== 0) return head;
  // A checkout with drivers off differs from the user's own: say so once per repo. Count only;
  // driver names are repo text and never printed.
  const names = filterNames(resolve(wt), options.env || process.env);
  if (names.length && !noticed.has(resolve(repo))) {
    noticed.add(resolve(repo));
    const lfs = names.includes('lfs') ? ', including git-lfs; LFS-tracked files map as pointer files' : '';
    console.error(`[codeweb] git filter drivers disabled for this checkout (${names.length}${lfs})`);
  }
  return spawnGit(['-C', wt, 'checkout', '-q', '--force', '--detach', head.stdout.trim()], { encoding: 'utf8', ...options });
}

/** execFileSync('ctags', ...) with option files off and an empty cwd. Throws like execFileSync. */
export function execCtags(args, options = {}) {
  return execFileSync('ctags', ['--options=NONE', ...args], { ...options, cwd: isolatedDir() });
}

/** spawnSync('ctags', ...) with option files off and an empty cwd. Same return shape. */
export function spawnCtags(args, options = {}) {
  return spawnSync('ctags', ['--options=NONE', ...args], { ...options, cwd: isolatedDir() });
}
