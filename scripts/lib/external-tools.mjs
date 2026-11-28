// The one place codeweb starts git and ctags. Both read configuration from the repository they
// run over, and some of that configuration runs commands or changes results:
//  - git runs `core.fsmonitor` on `status` and hooks such as `post-checkout` on `worktree add`.
//    A repo shipped as an archive with its `.git/` carries both (SEC-20). Command-line `-c`
//    overrides every config file, so each call disables them; os.devNull is a hooks directory
//    that can never contain a hook, on every platform.
//  - universal-ctags loads `./.ctags.d/*.ctags` from its working directory, which can add
//    excludes or regex kinds and hide or forge symbols (SEC-23). `--options=NONE` must be the
//    first argument and turns off every option file and the environment; running from an empty
//    directory outside the target is the second belt. Callers pass absolute file paths.
// tests/no-shell.test.mjs fails if any shipped script spawns git or ctags anywhere else.

import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, devNull } from 'node:os';
import { join } from 'node:path';

export const GIT_SAFE_CONFIG = ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`];

/** spawnSync('git', ...) with repo-configured commands disabled. Same return shape. */
export function spawnGit(args, options) {
  return spawnSync('git', [...GIT_SAFE_CONFIG, ...args], options);
}

/** execFileSync('git', ...) with repo-configured commands disabled. Throws like execFileSync. */
export function execGit(args, options) {
  return execFileSync('git', [...GIT_SAFE_CONFIG, ...args], options);
}

let emptyDir = null;
/** An empty private directory for tools that read config from their cwd. Removed at exit. */
function isolatedCwd() {
  if (emptyDir) return emptyDir;
  emptyDir = mkdtempSync(join(tmpdir(), 'codeweb-tool-cwd-'));
  process.once('exit', () => { try { rmSync(emptyDir, { recursive: true, force: true }); } catch { /* best-effort */ } });
  return emptyDir;
}

/** execFileSync('ctags', ...) with option files off and an empty cwd. Throws like execFileSync. */
export function execCtags(args, options = {}) {
  return execFileSync('ctags', ['--options=NONE', ...args], { ...options, cwd: isolatedCwd() });
}

/** spawnSync('ctags', ...) with option files off and an empty cwd. Same return shape. */
export function spawnCtags(args, options = {}) {
  return spawnSync('ctags', ['--options=NONE', ...args], { ...options, cwd: isolatedCwd() });
}
