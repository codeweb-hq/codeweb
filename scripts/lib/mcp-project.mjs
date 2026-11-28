// project — which directory a no-argument MCP call means (T6.2: PLG-02, MCP-17).
//
// The server's own working directory is a poor guess: a Codex plugin starts it in the plugin
// cache, so a cwd-based `codeweb_map {}` mapped codeweb itself. In order, the project is:
//   1. the client's first file:// MCP root (roots/list, refreshed on roots/list_changed);
//   2. CLAUDE_PROJECT_DIR (Claude Code sets it), then CODEX_PROJECT_DIR (Codex 0.172 sets no
//      project variable; this is an operator override);
//   3. the server cwd, but only when it is outside the server's install directory.
// With none of these the project is unknown and callers must say so, never fall back to cwd.

import { dirname, join } from 'node:path';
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
 * The project default: { dir, source } where source is 'roots' | 'CLAUDE_PROJECT_DIR' |
 * 'CODEX_PROJECT_DIR' | 'cwd', or { dir: null } when the project is unknown.
 */
export function projectDefault({ roots = [], env = process.env, cwd = process.cwd(), installDir = INSTALL_DIR } = {}) {
  if (roots && roots.length) return { dir: roots[0], source: 'roots' };
  for (const name of ['CLAUDE_PROJECT_DIR', 'CODEX_PROJECT_DIR']) if (env[name]) return { dir: env[name], source: name };
  if (cwd && !insideInstall(cwd, installDir)) return { dir: cwd, source: 'cwd' };
  return { dir: null, source: null };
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
 * The refusal for a no-argument call when the project is unknown. Codex 0.172 plugins hit this:
 * Codex declares no roots, sets no project variable, and starts plugin servers in the plugin root.
 */
export function unknownProjectProblem({ cwd = process.cwd(), installDir = INSTALL_DIR } = {}) {
  return `codeweb cannot tell which project this session is in: the client declared no MCP roots, CLAUDE_PROJECT_DIR and CODEX_PROJECT_DIR are unset, and the server is running from its own install directory (${insideInstall(cwd, installDir) ? cwd : installDir}). Pass target as the absolute path of your project (codeweb_map), or graph as <project>/.codeweb/graph.json; list that directory in CODEWEB_ALLOW_PATHS in the server's environment. Or register the standalone server, which starts in your project: npx -y @ghostlygawd/codeweb setup --client codex.`;
}
