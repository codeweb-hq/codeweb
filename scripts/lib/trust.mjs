// trust — where codeweb may read and write. Two rules, one module (MCP-06/SEC-01, MCP-09/SEC-11).
//
// 1. A graph.json is DATA. A cloned repo can commit .codeweb/graph.json, so its meta.root and
//    node.file values must not choose which files get read. The trusted root comes from where the
//    graph sits: <dir>/.codeweb/graph.json maps <dir> (or a directory inside it, the explicit map
//    target `--out-dir .codeweb -- src`). meta.root is accepted only inside that root. A graph
//    outside a .codeweb directory (an explicit --out-dir) has no location to derive from: the CLI
//    trusts it, because the user named it; the MCP server confines it to the allowed roots.
//    Every source read then goes through confinedRead: no absolute paths, no `..`, no symlinks.
// 2. MCP path arguments resolve inside an ALLOWED ROOT: the client's roots when it declared any,
//    else the server cwd, plus CODEWEB_ALLOW_PATHS (path-delimiter separated) as the opt-in.
//
// The pattern generalizes lib/evidence-store.mjs: realpath the anchor, refuse symlinks, check
// containment. Everything here is synchronous, never throws, and returns null (or a problem
// sentence) for "refused".

import { realpathSync, readFileSync, lstatSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

/** realpath, or null when the path does not exist or cannot be resolved. */
export function realpathOrNull(p) {
  try { return realpathSync.native(p); } catch { return null; }
}

/** True when `child` is `parent` or below it. Both must already be absolute and resolved. */
export function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Resolve `p` (relative to `root` when relative) through symlinks and return the real absolute
 * path when it lies inside realpath(root), else null. `p` may not exist yet (an output directory):
 * the nearest existing ancestor is realpath'd and the missing tail appended.
 */
export function confinePath(root, p) {
  const realRoot = realpathOrNull(root);
  if (!realRoot || typeof p !== 'string' || !p) return null;
  let probe = resolve(realRoot, p);
  const tail = [];
  let real = realpathOrNull(probe);
  while (real === null) {
    const parent = dirname(probe);
    if (parent === probe) return null;
    tail.unshift(basename(probe));
    probe = parent;
    real = realpathOrNull(probe);
  }
  const full = tail.length ? join(real, ...tail) : real;
  return isInside(realRoot, full) ? full : null;
}

/**
 * The strict source-file rule: `rel` is a relative path that stays below the root and reaches its
 * file without passing through a symlink (realpath must equal the plain join). Returns the
 * absolute path, or null when refused or absent. Pass `{ real: true }` when `root` is already a
 * realpath (staleness sweeps call this once per stamped file).
 */
export function confinedSourcePath(root, rel, { real = false } = {}) {
  const realRoot = real ? root : realpathOrNull(root);
  if (!realRoot || typeof rel !== 'string' || !rel || isAbsolute(rel)) return null;
  const lexical = resolve(realRoot, rel);
  if (lexical === realRoot || !isInside(realRoot, lexical)) return null;
  return realpathOrNull(lexical) === lexical ? lexical : null;
}

/** A reader bound to one root: rel -> utf8 text, or null when refused or unreadable. */
export function confinedReader(root) {
  const realRoot = root ? realpathOrNull(root) : null;
  return (rel) => {
    if (!realRoot) return null;
    const path = confinedSourcePath(realRoot, rel, { real: true });
    if (!path) return null;
    try { return readFileSync(path, 'utf8'); } catch { return null; }
  };
}

/**
 * The staleness-sweep form of the same rule, cheap enough for thousands of stamps: rel -> the
 * lstat of an in-root entry reached without a symlink; null when refused (escape or symlink);
 * undefined when absent. Each directory is realpath'd once per statter, and the entry itself is
 * lstat'd, so the sweep costs one syscall per stamp as before.
 */
export function confinedStatter(root) {
  const realRoot = root ? realpathOrNull(root) : null;
  // resolve() output is normalized, so a plain prefix test is the containment check here.
  const prefix = realRoot && (realRoot.endsWith(sep) ? realRoot : realRoot + sep);
  const dirIsReal = new Map(); // dir -> true (no symlink on the way) | false (symlink) | undefined (absent)
  return (rel) => {
    if (!realRoot || typeof rel !== 'string' || !rel || isAbsolute(rel)) return null;
    const lexical = resolve(realRoot, rel);
    if (!lexical.startsWith(prefix)) return null;
    const dir = dirname(lexical);
    if (!dirIsReal.has(dir)) { const r = realpathOrNull(dir); dirIsReal.set(dir, r === null ? undefined : r === dir); }
    const ok = dirIsReal.get(dir);
    if (ok === undefined) return undefined;
    if (!ok) return null;
    let st;
    try { st = lstatSync(lexical); } catch { return undefined; }
    return st.isSymbolicLink() ? null : st;
  };
}

/** Read one source file under `root` (see confinedSourcePath). utf8 text, or null. */
export function confinedRead(root, rel) {
  return confinedReader(root)(rel);
}

/**
 * True when an absolute path has no "." or ".." segment and no trailing separator (the filesystem
 * root itself excepted). Separator-agnostic: maps record forward slashes on every platform.
 */
export function isNormalizedPath(p) {
  if (typeof p !== 'string' || !p) return false;
  if (p.split(/[\\/]/).some((seg) => seg === '.' || seg === '..')) return false;
  return !/[\\/]$/.test(p) || dirname(p) === p;
}

/**
 * The root a graph's location vouches for: the parent of the .codeweb directory it sits in
 * (realpath'd), or null when the graph is not inside a .codeweb directory. The lexical name is
 * checked first so a committed `.codeweb` symlink cannot rename its way out of the rule.
 */
export function workspaceRootOf(graphPath) {
  const dir = dirname(resolve(graphPath));
  if (basename(dir) === '.codeweb') return realpathOrNull(dirname(dir));
  const realDir = realpathOrNull(dir);
  return realDir && basename(realDir) === '.codeweb' ? dirname(realDir) : null;
}

/**
 * Decide whether a graph's meta.root may be used for source reads.
 * Returns { root, problem }. root is the ONLY value a reader may use: the recorded meta.root once
 * it is verified (an absolute path whose realpath lies inside the trusted root), else null.
 * problem is a sentence naming why a recorded root was refused, or null. A root that is absent or
 * not on disk gives root null with no problem: it reads nothing, and the MCP server keeps serving
 * structural answers from it (missing source is not an attack). A relative or non-string root is
 * refused outright: relative paths would resolve against whatever cwd the reader has.
 * allowedRoots: the MCP server's allowed roots. Given, a graph outside a .codeweb directory must
 * keep its meta.root inside one of them; omitted (the CLI), such a graph is trusted.
 */
export function checkGraphRoot(graphPath, graph, { allowedRoots = null } = {}) {
  const recorded = graph?.meta?.root;
  if (recorded == null || recorded === '') return { root: null, problem: null };
  const rebuild = 'Rebuild the map with codeweb_map (or /codeweb).';
  if (typeof recorded !== 'string') return { root: null, problem: `graph meta.root is not a path, so codeweb will not read source through it. ${rebuild}` };
  if (!isAbsolute(recorded)) return { root: null, problem: `graph meta.root (${recorded}) is a relative path, so codeweb will not read source through it: a map records the absolute directory it describes. ${rebuild}` };
  // The recorded string is what readers join onto, so it must already be normalized. The kernel
  // resolves `..` AFTER following symlinks while join/resolve treat it as text: with an in-repo
  // symlink, "<ws>/link/../.." can realpath inside the workspace yet join to its parent.
  if (!isNormalizedPath(recorded)) return { root: null, problem: `graph meta.root (${recorded}) is not a normalized path (it has a "." or ".." segment or a trailing separator), so codeweb will not read source through it. ${rebuild}` };
  const realRecorded = realpathOrNull(recorded);
  if (!realRecorded) return { root: null, problem: null };
  const ws = workspaceRootOf(graphPath);
  if (ws) {
    if (isInside(ws, realRecorded)) return { root: recorded, problem: null };
    return { root: null, problem: `graph meta.root (${recorded}) is outside the workspace this graph belongs to (${ws}). A graph at <dir>/.codeweb/graph.json may only describe <dir> or a directory inside it, so codeweb will not read source through it. ${rebuild}` };
  }
  if (!allowedRoots) return { root: recorded, problem: null };
  if (allowedRoots.some((r) => isInside(r, realRecorded))) return { root: recorded, problem: null };
  return { root: null, problem: `graph meta.root (${recorded}) is outside the allowed roots (${allowedRoots.join(', ')}), so codeweb will not read source through it. ${OPT_IN}` };
}

/**
 * Apply checkGraphRoot to a loaded graph IN MEMORY: meta.root is ALWAYS replaced by the verified
 * root (or null), so no recorded value reaches a reader unchecked — sourceReader, checkStaleness,
 * codemod --write, churn, evidence capture and review's git cwd all see the checked value. A
 * refusal's reason rides on the graph as a non-enumerable property (never serialized) and is
 * returned. A script that writes the graph back must not persist this copy (loadGraph trustRoot).
 */
export function trustGraphRoot(graph, graphPath, opts = {}) {
  const { root, problem } = checkGraphRoot(graphPath, graph, opts);
  if (graph?.meta && 'root' in graph.meta) graph.meta.root = root;
  if (problem && graph) Object.defineProperty(graph, 'rootProblem', { value: problem, enumerable: false, configurable: true, writable: true });
  return problem;
}

const OPT_IN = `To allow a directory, add its absolute path to CODEWEB_ALLOW_PATHS (separated by "${delimiter}") in the MCP server's environment.`;

/**
 * A working directory too broad to allow without asking: the filesystem root or the user's home
 * directory. Returns its realpath, or null when `cwd` is narrower.
 */
export function broadImplicitRoot(cwd = process.cwd(), { home = homedir() } = {}) {
  const real = realpathOrNull(cwd);
  if (!real) return null;
  if (dirname(real) === real) return real;
  return home && realpathOrNull(home) === real ? real : null;
}

const warnedEntries = new Set();
/**
 * The MCP server's allowed roots, realpath'd: the client's declared roots (paths or file:// URIs)
 * when there are any, else cwd; plus every absolute CODEWEB_ALLOW_PATHS entry that exists. A cwd
 * that is "/" or the home directory is NOT allowed implicitly (broadImplicitRoot): the user must
 * declare roots or opt in explicitly. A relative CODEWEB_ALLOW_PATHS entry is ignored with one
 * stderr note: it would resolve against whatever cwd the server happens to start in.
 */
export function allowedRoots({ clientRoots = null, cwd = process.cwd(), env = process.env, home = homedir() } = {}) {
  const asPath = (r) => { try { return String(r).startsWith('file:') ? fileURLToPath(r) : String(r); } catch { return null; } };
  const base = clientRoots && clientRoots.length ? clientRoots.map(asPath) : (broadImplicitRoot(cwd, { home }) ? [] : [cwd]);
  const extra = String(env.CODEWEB_ALLOW_PATHS || '').split(delimiter).filter(Boolean).filter((entry) => {
    if (isAbsolute(entry)) return true;
    if (!warnedEntries.has(entry)) {
      warnedEntries.add(entry);
      try { process.stderr.write(`[codeweb] ignoring relative CODEWEB_ALLOW_PATHS entry "${entry}": list absolute paths\n`); } catch { /* stderr closed */ }
    }
    return false;
  });
  return [...new Set([...base, ...extra].filter(Boolean).map(realpathOrNull).filter(Boolean))];
}

/**
 * Confine one path argument (relative to cwd) to the allowed roots. Returns { path } — the
 * normalized absolute path to use (no `..` left, so what is opened is what was checked) — or
 * { problem } naming the argument and how to opt in. Never reads the file. broadCwd: the
 * broadImplicitRoot verdict, so the refusal can say why cwd itself is not allowed.
 */
export function confineToRoots(p, roots, { cwd = process.cwd(), name = 'path', broadCwd = null } = {}) {
  const abs = resolve(cwd, p);
  if (roots.some((r) => confinePath(r, abs))) return { path: abs };
  const why = broadCwd ? ` The server's working directory (${broadCwd}) is the filesystem root or your home directory, which codeweb does not allow implicitly. Declare MCP roots in your client, or list the project directory in CODEWEB_ALLOW_PATHS.` : '';
  return { problem: `${name} path ${abs} is outside the allowed roots (${roots.join(', ') || 'none'}).${why} ${OPT_IN}` };
}

/** stats.json may be written only beside a graph.json inside a real (non-symlink) .codeweb directory. */
export function isStatsWorkspace(graphPath) {
  if (!graphPath || basename(graphPath) !== 'graph.json') return false;
  const dir = dirname(resolve(graphPath));
  if (basename(dir) !== '.codeweb') return false;
  try { const st = lstatSync(dir); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; }
}
