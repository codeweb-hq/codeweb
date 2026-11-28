// The one place codeweb starts git and ctags. Both read configuration from the repository they
// run over, and some of that configuration runs commands or changes results:
//  - git runs commands named in the repo's own config. A repo shipped as an archive with its
//    `.git/` carries that config (SEC-20). Command-line `-c` overrides every config file, so
//    each call turns off:
//      core.fsmonitor           run by `status`
//      core.hooksPath           hooks such as `post-checkout` on `worktree add`; pointed at an
//                               empty private directory, so no hook can be found
//      log.showSignature        makes `log` run gpg.program on any commit with a gpgsig header
//      filter.<name>.*          clean (`status`, `diff`) and smudge/process (`worktree add`);
//                               driver names are discovered per repo, see filterOverrides()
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

const baseGitConfig = () => [
  '-c', 'core.fsmonitor=false',
  '-c', `core.hooksPath=${isolatedDir()}`,
  '-c', 'log.showSignature=false',
];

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
// Discovery runs with the base overrides already applied; git config itself runs no filters.
const filterCache = new Map(); // repo dir -> override argv
function filterOverrides(dir) {
  if (filterCache.has(dir)) return filterCache.get(dir);
  let names = [];
  try {
    const r = spawnSync('git', [...baseGitConfig(), 'config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$'],
      { cwd: dir, encoding: 'utf8' });
    if (r.status === 0) {
      names = [...new Set(r.stdout.split(/\r?\n/).filter(Boolean)
        .map((key) => key.slice('filter.'.length, key.lastIndexOf('.'))))];
    }
  } catch { /* no git or no dir: the real call reports it */ }
  const out = names.flatMap((n) => ['clean', 'smudge', 'process', 'required']
    .flatMap((k) => ['-c', `filter.${n}.${k}=${k === 'required' ? 'false' : ''}`]));
  filterCache.set(dir, out);
  return out;
}

const safeGitArgs = (args, options) => [...baseGitConfig(), ...filterOverrides(gitDir(args, options)), ...args];

/** spawnSync('git', ...) with repo-configured commands disabled. Same return shape. */
export function spawnGit(args, options) {
  return spawnSync('git', safeGitArgs(args, options), options);
}

/** execFileSync('git', ...) with repo-configured commands disabled. Throws like execFileSync. */
export function execGit(args, options) {
  return execFileSync('git', safeGitArgs(args, options), options);
}

/** execFileSync('ctags', ...) with option files off and an empty cwd. Throws like execFileSync. */
export function execCtags(args, options = {}) {
  return execFileSync('ctags', ['--options=NONE', ...args], { ...options, cwd: isolatedDir() });
}

/** spawnSync('ctags', ...) with option files off and an empty cwd. Same return shape. */
export function spawnCtags(args, options = {}) {
  return spawnSync('ctags', ['--options=NONE', ...args], { ...options, cwd: isolatedDir() });
}
