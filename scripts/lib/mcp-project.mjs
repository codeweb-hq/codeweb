// project — which directory a no-argument MCP call means (T6.2: PLG-02, MCP-17).
//
// The server's own working directory is a poor guess: a Codex plugin starts it in the plugin
// cache, so a cwd-based `codeweb_map {}` mapped codeweb itself. In order, the project is:
//   1. the client's first file:// MCP root (roots/list, refreshed on roots/list_changed);
//   2. CLAUDE_PROJECT_DIR (Claude Code sets it; Codex 0.172 sets no project variable and declares
//      no roots, so a Codex plugin server has neither);
//   3. the server cwd, but only when it is outside the server's install directory;
//   4. the directory the session adopted: with none of the above (Codex 0.172 today), the first
//      codeweb_map with an explicit absolute target adopts it when it is a real project
//      directory (adoptionProblem). It is confined to exactly like a declared root, and a
//      different target later is refused rather than widening the session.
// With none of these the project is unknown and callers must say so, never fall back to cwd.

import { readdirSync, statSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isInside, realpathOrNull } from './trust.mjs';

/** The installed package root (the directory holding package.json, bin/, scripts/). */
export const INSTALL_DIR = realpathOrNull(join(dirname(fileURLToPath(import.meta.url)), '..', '..'));

/**
 * Local paths from a roots/list result's `roots`: file:// URIs only, decoded with fileURLToPath
 * (percent-encoding, and drive letters on Windows). Other schemes and malformed entries are skipped.
 */
export function rootPaths(roots) {
  if (!Array.isArray(roots)) return [];
  const out = [];
  for (const r of roots) {
    const uri = r && typeof r.uri === 'string' ? r.uri : null;
    if (!uri || !uri.startsWith('file:')) continue;
    try { out.push(fileURLToPath(uri)); } catch { /* not a local file URI on this platform */ }
  }
  return out;
}

/** True when `p` is the install directory or below it (both sides realpath'd; lexical fallback). */
export function insideInstall(p, installDir = INSTALL_DIR) {
  if (!p || !installDir) return false;
  return isInside(installDir, realpathOrNull(p) || p);
}

/**
 * The project default: { dir, source } where source is 'roots' | 'CLAUDE_PROJECT_DIR' | 'cwd' |
 * 'adopted', or { dir: null } when the project is unknown.
 */
export function projectDefault({ roots = [], env = process.env, cwd = process.cwd(), installDir = INSTALL_DIR, adopted = null } = {}) {
  if (roots && roots.length) return { dir: roots[0], source: 'roots' };
  if (env.CLAUDE_PROJECT_DIR) return { dir: env.CLAUDE_PROJECT_DIR, source: 'CLAUDE_PROJECT_DIR' };
  if (cwd && !insideInstall(cwd, installDir)) return { dir: cwd, source: 'cwd' };
  if (adopted) return { dir: adopted, source: 'adopted' };
  return { dir: null, source: null };
}

// What makes a directory a project worth adopting: a checkout (.git directory, or the .git file
// of a worktree or submodule) or a recognized manifest.
const PROJECT_MARKERS = ['.git', 'package.json', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'pom.xml', 'Gemfile', 'composer.json'];
const isProjectDir = (dir) => PROJECT_MARKERS.some((m) => existsSync(join(dir, m)))
  || (() => { try { return readdirSync(dir).some((f) => f.endsWith('.csproj')); } catch { return false; } })();

/**
 * Whether an explicit codeweb_map target may become the session's project when nothing else
 * names one. Returns { root } (its realpath) or { problem }: it must be an absolute path to an
 * existing project directory that is not the filesystem root, does not contain the home
 * directory or codeweb's install directory, and is not inside the install directory.
 */
export function adoptionProblem(target, { installDir = INSTALL_DIR, home = homedir() } = {}) {
  if (typeof target !== 'string' || !isAbsolute(target)) return { problem: unknownProjectProblem({ installDir }) };
  const real = realpathOrNull(target);
  let isDir = false;
  try { isDir = !!real && statSync(real).isDirectory(); } catch { /* absent */ }
  if (!isDir) return { problem: `target ${target} is not an existing directory. Pass target: <absolute project path> to codeweb_map.` };
  const why = 'codeweb adopts a target as this session\'s project only when it is one project directory';
  if (dirname(real) === real) return { problem: `target ${target} is the filesystem root; ${why}. Pass target: <absolute project path> to codeweb_map.` };
  const realHome = home ? realpathOrNull(home) : null;
  if (realHome === real) return { problem: `target ${target} is your home directory; ${why}. Pass target: <absolute project path> to codeweb_map.` };
  if (realHome && isInside(real, realHome)) return { problem: `target ${target} contains your home directory; ${why}. Pass target: <absolute project path> to codeweb_map.` };
  const self = installDirProblem(real, { installDir });
  if (self) return { problem: self };
  if (installDir && isInside(real, installDir)) return { problem: `target ${target} contains codeweb's own install directory (${installDir}); ${why}. Pass target: <absolute project path> to codeweb_map.` };
  if (!isProjectDir(real)) return { problem: `target ${target} has no .git or project manifest (package.json, pyproject.toml, go.mod, Cargo.toml, pom.xml, *.csproj, Gemfile, composer.json); ${why}. Pass the project's root directory as target.` };
  return { root: real };
}

/** The refusal for a no-target map whose project (cwd or CLAUDE_PROJECT_DIR) is "/" or the home directory. */
export function broadProjectProblem(dir, source) {
  return `this session's project (${dir}, from ${source}) is the filesystem root or your home directory, so codeweb will not map it with no target. Declare MCP roots in your client, or pass target as the absolute path of one project directory (listed in CODEWEB_ALLOW_PATHS).`;
}

/** The refusal when a session that adopted `root` is asked to reach outside it. */
export function adoptedConflictProblem(name, path, root) {
  return `${name} ${path} is outside this session's project (${root}, adopted from the first codeweb_map target). codeweb will not switch or widen the session: restart the MCP server (a new session) to work on another project, or have your client declare MCP roots, or list the directory in CODEWEB_ALLOW_PATHS.`;
}

/**
 * A sentence refusing `path` (the map target or output) when it is inside the install directory,
 * or null. The one exception: the client itself declared a project inside the install directory
 * (a codeweb developer whose root or CLAUDE_PROJECT_DIR is the codeweb checkout). A cwd guess
 * never qualifies, and neither does a declared root that merely contains the install (a home dir).
 */
export function installDirProblem(path, { declared = [], installDir = INSTALL_DIR, name = 'target' } = {}) {
  if (!insideInstall(path, installDir)) return null;
  if (declared.some((d) => insideInstall(d, installDir))) return null;
  return `${name} ${path} is inside codeweb's own install directory (${installDir}), so codeweb will not map it: that would describe codeweb, not your project. Pass target as the absolute path of your project.`;
}

/**
 * The refusal for a call that needs a project when none is known. Codex 0.172 plugins hit this:
 * Codex declares no roots, sets no project variable, and starts plugin servers in the plugin root.
 */
export function unknownProjectProblem({ cwd = process.cwd(), installDir = INSTALL_DIR } = {}) {
  return `codeweb cannot tell which project this session is in: the client declared no MCP roots, CLAUDE_PROJECT_DIR is unset, and the server is running from its own install directory (${insideInstall(cwd, installDir) ? cwd : installDir}). pass target: <absolute project path> to codeweb_map. The first such call makes that directory this session's project (it must hold .git or a project manifest such as package.json); later calls can then omit target and graph.`;
}
