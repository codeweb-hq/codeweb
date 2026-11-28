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
//    else the server's project default (CLAUDE_PROJECT_DIR, a cwd outside its install directory, or
//    the first adopted codeweb_map target; lib/mcp-project.mjs), plus CODEWEB_ALLOW_PATHS
//    (path-delimiter separated) as the opt-in.
//
// 3. Writes never follow a symlink (SEC-06). Git preserves committed symlinks, so a cloned repo can
//    plant `.codeweb -> ~/somewhere` or `.codeweb/history.jsonl -> ~/.bashrc`. ensureWorkspace
//    vets the workspace before a map; safeWrite / safeRemove / atomicWrite vet every write.
// 4. Provenance (SEC-02): the hooks and the MCP server serve a workspace only when THIS machine
//    built it. Writing graph.json (or the scan cache) records an HMAC of its bytes in the untracked
//    `.codeweb/.origin`, keyed by a per-user secret in ~/.codeweb/key. A committed .codeweb/ has no
//    matching .origin, so it is foreign: the agent gets a rebuild notice and nothing from it.
// 5. Agent text (SEC-02/SEC-03): every repo-derived string a hook puts in agent context goes
//    through agentText — control characters escaped, odd names quoted, every value capped — so a
//    file name holding "\n[codeweb] ..." cannot forge a line in codeweb's voice.
//
// The pattern generalizes lib/evidence-store.mjs: realpath the anchor, refuse symlinks, check
// containment. The read-side helpers are synchronous, never throw, and return null (or a problem
// sentence) for "refused". The write-side helpers (safeWrite, safeRemove, atomicWrite) throw an
// Error naming the refused path, so a caller's existing best-effort catch keeps working.

import { realpathSync, readFileSync, lstatSync, readlinkSync, readdirSync, mkdirSync, statSync, writeFileSync, renameSync, rmSync, openSync, fstatSync, writeSync, closeSync, linkSync, constants } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { SCAN_CACHE_NAME } from './common.mjs';

/** realpath, or null when the path does not exist or cannot be resolved. */
export function realpathOrNull(p) {
  try { return realpathSync.native(p); } catch { return null; }
}

/** True when `child` is `parent` or below it. Both must already be absolute and resolved. */
export function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const readlinkOrNull = (p) => { try { return readlinkSync(p); } catch { return null; } };

/**
 * Resolve `p` (relative to `root` when relative) through symlinks and return the real absolute
 * path when it lies inside realpath(root), else null. `p` may not exist yet (an output directory):
 * the nearest existing ancestor is realpath'd and the missing tail appended. A dangling symlink
 * on the way has no realpath, but a write through it lands where it points, so it is followed
 * (bounded) and the containment check applies to its target.
 */
export function confinePath(root, p, hops = 0) {
  const realRoot = realpathOrNull(root);
  if (!realRoot || typeof p !== 'string' || !p) return null;
  let probe = resolve(realRoot, p);
  const tail = [];
  let real = realpathOrNull(probe);
  while (real === null) {
    const link = readlinkOrNull(probe);
    if (link !== null) {
      if (hops >= 40) return null;
      const from = realpathOrNull(dirname(probe)) ?? dirname(probe);
      return confinePath(realRoot, join(resolve(from, link), ...tail), hops + 1);
    }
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
 * when there are any, else cwd (the server passes its project default, or null for none); plus every absolute CODEWEB_ALLOW_PATHS entry that exists. A cwd
 * that is "/" or the home directory is NOT allowed implicitly (broadImplicitRoot): the user must
 * declare roots or opt in explicitly. A relative CODEWEB_ALLOW_PATHS entry is ignored with one
 * stderr note: it would resolve against whatever cwd the server happens to start in.
 */
export function allowedRoots({ clientRoots = null, cwd = process.cwd(), env = process.env, home = homedir() } = {}) {
  const asPath = (r) => { try { return String(r).startsWith('file:') ? fileURLToPath(r) : String(r); } catch { return null; } };
  // cwd null: no implicit root (the MCP server passes its project default, which may be unknown).
  const base = clientRoots && clientRoots.length ? clientRoots.map(asPath) : (!cwd || broadImplicitRoot(cwd, { home }) ? [] : [cwd]);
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

// ---- writes (SEC-06) -----------------------------------------------------------------------------

const lstatOrNull = (p) => { try { return lstatSync(p); } catch { return null; } };
const linkRefusal = (p, what = 'it') => new Error(`refusing to write ${p}: ${what} is a symbolic link, and codeweb never writes through links (a cloned repo can commit one that points outside it). Remove the link and run again.`);

/**
 * The refusal sentence for a workspace path that is a symlink, or null when it is not one. Used by
 * ensureWorkspace and by codeweb_map, whose `out` an agent chooses (so it gets the default rule).
 */
export function symlinkedWorkspaceProblem(ws) {
  if (!lstatOrNull(ws)?.isSymbolicLink()) return null;
  return `the workspace ${ws} is a symbolic link (to ${readlinkOrNull(ws)}). codeweb writes its map only into a real .codeweb directory inside the target, so it will not write through the link.`;
}

/**
 * Vet a map workspace before anything is written into it. Returns { ws, problem }: ws is the
 * directory to write into (null when refused), problem a sentence naming why.
 * Default case (the workspace is <target>/.codeweb): the entry must be a real directory, not a
 * symlink, its realpath must sit inside realpath(target), and it may not hold a symlink entry.
 * A missing directory is created (its parent, the target, already exists).
 * explicitOutDir: the user named the directory, so a symlink to a directory is their choice; the
 * real path is returned so later writes never pass through the link. A planted symlink ENTRY is
 * refused either way: no writer may follow one.
 */
export function ensureWorkspace(ws, { explicitOutDir = false, target = dirname(resolve(ws)) } = {}) {
  ws = resolve(ws);
  let st = lstatOrNull(ws); // lstat: a dangling link is present (and refused below), not missing
  if (!st && !explicitOutDir) {
    try { mkdirSync(ws); } catch (e) { if (e.code !== 'EEXIST') return { ws: null, problem: `cannot create the workspace ${ws}: ${e.message}` }; }
    st = lstatOrNull(ws);
  } else if (!st && explicitOutDir) {
    try { mkdirSync(ws, { recursive: true }); } catch (e) { return { ws: null, problem: `cannot create the output directory ${ws}: ${e.message}` }; }
    st = lstatOrNull(ws);
  }
  if (!st) return { ws: null, problem: `cannot create the workspace ${ws}` };
  if (st.isSymbolicLink()) {
    if (!explicitOutDir) return { ws: null, problem: `${symlinkedWorkspaceProblem(ws)} Remove it and map again, or pass --out-dir to choose a directory yourself.` };
    let real = null;
    try { if (statSync(ws).isDirectory()) real = realpathOrNull(ws); } catch { /* dangling */ }
    if (!real) return { ws: null, problem: `the output directory ${ws} is a symbolic link that does not lead to a directory, so codeweb will not write through it.` };
    ws = real;
  } else if (!st.isDirectory()) {
    return { ws: null, problem: `the ${explicitOutDir ? 'output directory' : 'workspace'} ${ws} is not a directory. Move the file away or pass --out-dir to choose another directory.` };
  }
  if (!explicitOutDir) {
    const realTarget = realpathOrNull(target);
    const realWs = realpathOrNull(ws);
    if (!realTarget || !realWs || !isInside(realTarget, realWs)) return { ws: null, problem: `the workspace ${ws} resolves outside the target ${target}, so codeweb will not write into it.` };
  }
  let entries = [];
  try { entries = readdirSync(ws, { withFileTypes: true }); } catch (e) { return { ws: null, problem: `cannot read the workspace ${ws}: ${e.message}` }; }
  const link = entries.find((e) => e.isSymbolicLink());
  if (link) return { ws: null, problem: `the workspace ${ws} contains ${link.name}, which is a symbolic link (to ${readlinkOrNull(join(ws, link.name))}). codeweb never writes through links (a cloned repo can commit one that points outside it). Remove it and map again.` };
  return { ws, problem: null };
}

/** The absolute path of `name` in `ws`; throws when the name is not one plain file name or ws is a
 *  symlinked .codeweb. */
function workspaceLeaf(ws, name, verb = 'write') {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || basename(name) !== name || /[\\/]/.test(name)) {
    throw new Error(`refusing to ${verb} ${JSON.stringify(name)} in ${ws}: a workspace file name is one plain name, with no directory part`);
  }
  // The auto-discovered workspace name is the one a clone can plant. Other directories reach here
  // only because the user named them (--out-dir is passed on as its real path by run.mjs).
  if (basename(ws) === '.codeweb' && lstatOrNull(ws)?.isSymbolicLink()) throw linkRefusal(ws, 'the .codeweb workspace');
  return join(ws, name);
}

/**
 * Crash-safe artifact write: serialize to a same-directory temp file, then rename over the target.
 * rename(2) is atomic on POSIX (and effectively so on NTFS), so a concurrent reader sees the OLD
 * bytes or the NEW bytes — never a truncated half-write. Motivated by a reproduced corruption
 * (perf-quality finding 3): the MCP server SIGTERMs its refresh child at 60s, and an in-place
 * writeFileSync of a multi-MB graph.json killed mid-write left a workspace every query tool died
 * on — which the stage memo then preserved. Every graph/fragment/sidecar writer goes through here.
 * The temp name is pid-suffixed (concurrent writers can't collide); on rename failure the temp is
 * removed and the error rethrown.
 * SEC-06: nothing is followed. A symlinked destination is refused (lstat, not stat: stat followed
 * a link to a special file and wrote through it). The predictable temp name is cleared first and
 * created with O_EXCL, which fails rather than following a link planted at that name.
 */
export function atomicWrite(path, data) {
  // A rename REPLACES the target inode — correct for regular files, destructive for special ones
  // (renaming over /dev/null would swap the device node for a regular file). A special file that
  // is not a link gets a plain write-through instead.
  const st = lstatOrNull(path);
  if (st?.isSymbolicLink()) throw linkRefusal(path);
  if (st && !st.isFile()) { writeFileSync(path, data); return; }
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true }); // a stale temp, or a planted link (rm removes the link, never its target)
  writeFileSync(tmp, data, { flag: 'wx' });
  try { renameSync(tmp, path); }
  catch (e) { try { rmSync(tmp, { force: true }); } catch { /* best-effort */ } throw e; }
}

/**
 * THE workspace writer (SEC-06): write (or with { append: true }, append) `data` to the file
 * `name` inside workspace `ws`. Refuses a symlinked .codeweb workspace, a name with a directory
 * part, and a symlink leaf. Whole-file writes are atomicWrite (its rename replaces a hard link
 * rather than writing through it); appends open with O_NOFOLLOW so a link swapped in after the
 * lstat still fails (Windows has no O_NOFOLLOW: there the lstat check alone guards appends), and
 * refuse a file with more than one hard link. Throws an Error naming the refused path.
 */
export function safeWrite(ws, name, data, { append = false, origin = ORIGIN_FILES.has(name) ? 'keep' : null } = {}) {
  const p = workspaceLeaf(ws, name);
  if (!append) {
    // SEC-02: decide BEFORE the write whether this machine vouches for the new bytes (see recordOrigin).
    const vouch = origin === 'adopt' || (origin === 'keep' && verifyOrigin(ws, name));
    atomicWrite(p, data); // atomicWrite refuses a symlink leaf itself
    if (origin) recordOrigin(ws, name, vouch, { bytes: data });
    return;
  }
  // Only links are refused: git cannot commit a device or FIFO.
  if (lstatOrNull(p)?.isSymbolicLink()) throw linkRefusal(p, name);
  const fd = openSync(p, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW || 0), 0o666);
  try {
    // A hard link is a second name for one file, so an append through it lands wherever the other
    // name lives. Checked on the open descriptor: what is counted is what gets written.
    const links = fstatSync(fd).nlink;
    if (links > 1) throw new Error(`refusing to append to ${p}: the file has ${links} hard links, so the write could land in a file outside this directory. Remove it and run again.`);
    writeSync(fd, data);
  } finally { closeSync(fd); }
}

/**
 * SEC-06 + SEC-02 docs for safeWrite's `origin` option (graph.json and the scan cache default to
 * 'keep'; other names to null, which skips provenance entirely):
 *   'adopt' — this process built the bytes from source or from inputs it verified: vouch for them.
 *   'keep'  — a rewrite of the file already there (overlap, coverage, refresh): vouch only when the
 *             file being replaced was itself vouched for, so a rewrite never launders a foreign map.
 *   'drop'  — the bytes come from somewhere unverified: remove any earlier vouch for this name.
 */
/** safeWrite for callers holding a full path: the directory is the workspace, the base name the file. */
export function safeWritePath(path, data, opts) {
  const abs = resolve(path);
  safeWrite(dirname(abs), basename(abs), data, opts);
}

/** Remove a workspace file (a missing one is fine). Same refusals as safeWrite, except that a
 *  symlink leaf is removed itself (unlink never touches a link's target). */
export function safeRemove(ws, name) {
  rmSync(workspaceLeaf(ws, name, 'remove'), { force: true });
}

// ---- provenance (SEC-02) -------------------------------------------------------------------------
//
// The question a hook or the MCP server asks before serving a workspace: did this machine build
// it? A repository can commit `.codeweb/` (the workspace .gitignore whitelists memory files, so a
// committed directory looks normal), and everything in it is attacker text. codeweb answers with
// an HMAC-SHA256 over each vouched file's bytes, keyed by a per-user secret that never leaves the
// home directory (~/.codeweb/key, created 0600 on first use). The MACs live in `.codeweb/.origin`,
// which the workspace .gitignore (`*`) keeps untracked; a committed one cannot match because its
// author does not hold this user's key. A .codeweb copied from another machine (or another user)
// is foreign too, and a re-map makes it local. A stat MAC (size, mtime, inode, device) is the
// fast path, so a session start or an edit does not re-hash a multi-MB graph; any stat change
// falls back to hashing the bytes.

export const ORIGIN_NAME = '.origin';
// The files a stamp may vouch for by default: the graph every surface reads, and the extractor's
// scan cache (keyed by content hash, so a committed one could seed forged symbols into a fresh map).
const ORIGIN_FILES = new Set(['graph.json', SCAN_CACHE_NAME]);
const KEY_RE = /^[0-9a-f]{64}$/;

/** What the hooks say, and all they say, about a foreign workspace. One line. */
export const FOREIGN_NOTICE = '[codeweb] found a .codeweb/ not built on this machine (it may have come with the repository), so codeweb ignores it; run codeweb_map (or /codeweb) to rebuild it here.';

/** The MCP server's refusal for a foreign graph: what happened, why, and the one next step. */
export function foreignGraphProblem(graphPath) {
  return `the map at ${graphPath} was not built on this machine (no matching ${ORIGIN_NAME} beside it), so codeweb will not answer from it: a cloned repository can commit a .codeweb/ holding planted text. Run codeweb_map to rebuild the map here (seconds), then call this tool again.`;
}

/**
 * The per-user HMAC key and what is wrong with it. Returns { key, path, problem, warning }:
 * key — 32 bytes, or null; problem — a sentence naming why there is no usable key (null when
 * there is one, or when there is none yet and `create` is false); warning — a sentence about a
 * usable key that others could read or that another user owns.
 * Creation is race-free across processes: the secret is written whole to a private temp file in
 * ~/.codeweb, then hard-linked to `key`. EEXIST means another process won; its key is read. A
 * file system without hard links falls back to an exclusive create, and readers retry briefly
 * while the winner finishes writing. A key that is a symlink or not 64 hex characters is refused
 * rather than repaired.
 */
export function originKeyStatus({ home = homedir(), create = false } = {}) {
  const dir = home ? join(home, '.codeweb') : null;
  const p = dir ? join(dir, 'key') : null;
  if (!p) return { key: null, path: null, problem: 'there is no home directory to keep the key in', warning: null };
  const read = () => {
    const st = lstatOrNull(p);
    if (!st) return { state: 'absent' };
    if (!st.isFile()) return { state: 'bad', why: `${p} is not a regular file` };
    const text = readFileSync(p, 'utf8').trim();
    if (!KEY_RE.test(text)) return { state: 'bad', why: `${p} does not hold a 64-character hex key; delete it and codeweb makes a new one` };
    const mine = typeof process.getuid !== 'function' || st.uid === process.getuid();
    const open = process.platform !== 'win32' && (st.mode & 0o077) !== 0;
    const warning = !mine ? `${p} is owned by another user` : open ? `${p} is readable by other users; run chmod 600 on it` : null;
    return { state: 'ok', key: Buffer.from(text, 'hex'), warning };
  };
  const settle = (r) => (r.state === 'ok' ? { key: r.key, path: p, problem: null, warning: r.warning }
    : { key: null, path: p, problem: r.state === 'bad' ? r.why : (create ? `codeweb could not create ${p}` : null), warning: null });
  // A key another process is still writing (the no-hard-link fallback) reads as 'bad' briefly.
  const readSettled = () => {
    let r;
    for (let i = 0; i < 20; i++) {
      try { r = read(); } catch (e) { r = { state: 'bad', why: `cannot read ${p}: ${e.code || e.message}` }; }
      if (r.state !== 'bad' || !create) return r;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    return r;
  };
  let r = readSettled();
  if (r.state !== 'absent' || !create) return settle(r);
  const tmp = join(dir, `key.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(tmp, randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
    try { linkSync(tmp, p); }
    catch (e) {
      if (e.code === 'EEXIST') { /* another process won the race: use its key */ }
      else if (['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'].includes(e.code)) {
        try { writeFileSync(p, readFileSync(tmp), { flag: 'wx', mode: 0o600 }); } catch (e2) { if (e2.code !== 'EEXIST') throw e2; }
      } else throw e;
    }
  } catch (e) {
    return { key: null, path: p, problem: `codeweb could not create its key at ${p} (${e.code || e.message})`, warning: null };
  } finally { try { rmSync(tmp, { force: true }); } catch { /* best-effort */ } }
  return settle(readSettled());
}

/** The per-user HMAC key (32 bytes), or null (see originKeyStatus). */
export function originKey(opts) {
  return originKeyStatus(opts).key;
}

/**
 * The sentence a hook or the MCP server shows when codeweb cannot keep a key at all (an
 * unwritable home), so a map can never be vouched for: calling it foreign would send the agent
 * to codeweb_map in a loop. Creates the key when it can. null when a key exists or was created.
 */
export function keyUnavailableProblem(opts) {
  const { problem } = originKeyStatus({ ...opts, create: true });
  return problem ? `${problem}, so it cannot tell a map built on this machine from one that came with the repository, and it ignores .codeweb/ until the key can be written.` : null;
}

const macOf = (key, name, bytes) => createHmac('sha256', key).update(`codeweb-origin-v1\0${name}\0`).update(bytes).digest('hex');
const statMacOf = (key, name, st, mac) => createHmac('sha256', key).update(`codeweb-origin-stat-v2\0${name}\0${st.size}\0${st.mtimeMs}\0${st.ctimeMs}\0${st.ino}\0${st.dev}\0${mac}`).digest('hex');
const sameHex = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function readOrigin(ws) {
  const p = join(ws, ORIGIN_NAME);
  const st = lstatOrNull(p);
  if (!st || !st.isFile()) return null;
  try {
    const doc = JSON.parse(readFileSync(p, 'utf8'));
    return doc && doc.version === 1 && doc.files && typeof doc.files === 'object' ? doc : null;
  } catch { return null; }
}

/** True when `<ws>/<name>` is a regular file whose bytes this user's key vouched for. Never throws. */
export function verifyOrigin(ws, name, { home = homedir() } = {}) {
  try {
    const key = originKey({ home });
    if (!key) return false;
    const rec = readOrigin(ws)?.files;
    const entry = rec && Object.hasOwn(rec, name) ? rec[name] : null;
    if (!entry || typeof entry.mac !== 'string') return false;
    const p = join(ws, name);
    const st = lstatOrNull(p);
    if (!st || !st.isFile()) return false;
    if (sameHex(entry.stat, statMacOf(key, name, st, entry.mac))) return true;
    return sameHex(entry.mac, macOf(key, name, readFileSync(p)));
  } catch { return false; }
}

/** verifyOrigin for a full path (graph.json, a snapshot, a cache file). */
export function workspaceIsLocal(filePath, opts) {
  if (!filePath) return false;
  const abs = resolve(filePath);
  return verifyOrigin(dirname(abs), basename(abs), opts);
}

/**
 * Record (vouch = true) or withdraw (false) this machine's vouch for `<ws>/<name>` in .origin.
 * Best-effort: provenance must never fail a map, so every error is swallowed (the file then reads
 * as foreign, and the next map tries again). Returns true when the vouch was recorded.
 */
export function recordOrigin(ws, name, vouch, { home = homedir(), bytes = null } = {}) {
  try {
    const doc = readOrigin(ws) || { version: 1, files: {} };
    const files = Object.assign(Object.create(null), doc.files);
    delete files[name];
    let ok = false;
    if (vouch) {
      const key = originKey({ home, create: true });
      const p = join(ws, name);
      const st = key && lstatOrNull(p);
      if (st && st.isFile()) {
        const mac = macOf(key, name, bytes ?? readFileSync(p)); // the bytes just written, when the caller has them
        files[name] = { mac, stat: statMacOf(key, name, lstatSync(p), mac) };
        ok = true;
      }
    } else if (!Object.hasOwn(doc.files, name)) return false; // nothing to withdraw
    safeWrite(ws, ORIGIN_NAME, JSON.stringify({ version: 1, files }) + '\n', { origin: null });
    return ok;
  } catch { return false; }
}

/** The explicit adoption step: vouch for the file as it is now (tests, and a user's own import). */
export function stampOrigin(ws, name, opts) {
  return recordOrigin(resolve(ws), name, true, opts);
}

// ---- agent text (SEC-02, SEC-03) -----------------------------------------------------------------

/** The default cap, in characters, for one repo-derived value in agent context. */
export const AGENT_TEXT_MAX = 120;
// Every control (Cc), format (Cf), line-separator (Zl) and paragraph-separator (Zp) character,
// plus variation selectors and the Mongolian free variation selectors: anything that can start a
// new line, reorder what a reader sees, or carry text a human cannot see while a model reads it
// (Unicode tag characters U+E0000-E007F are format characters; variation selectors are not).
const UNSAFE_CHAR = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{E0000}-\u{E007F}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}᠋-᠏]/gu;
// A name or path made only of these needs no quotes: it cannot hide a boundary.
const PLAIN_NAME = /^[\p{L}\p{N}_.\/@:+\-#$~,=()<>[\]{}!*&%^|']+$/u;
const escapeChar = (c) => {
  if (c === '\n') return '\\n';
  if (c === '\r') return '\\r';
  if (c === '\t') return '\\t';
  const cp = c.codePointAt(0);
  return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`;
};

/**
 * Render one repo-derived value (a file name, symbol label, domain summary, map target...) for
 * agent context: the result is always ONE line of at most `max` characters (plus quotes).
 * Control and invisible characters are replaced by visible escapes (\n, \u202e). quote: 'auto'
 * (the default, for names and paths) wraps the value in double quotes, escaping " and \, unless
 * it is a plain name; true always quotes; false never quotes (free text inside codeweb's own
 * sentence). Over the cap, the value is cut at a character boundary and ends in "…".
 * null and undefined render as ''.
 */
export function agentText(value, { max = AGENT_TEXT_MAX, quote = 'auto' } = {}) {
  if (value == null) return '';
  const raw = String(value);
  const q = quote === true || (quote === 'auto' && !PLAIN_NAME.test(raw));
  let s = q ? raw.replace(/["\\]/g, (c) => `\\${c}`) : raw;
  s = s.replace(UNSAFE_CHAR, escapeChar);
  const chars = [...s];
  if (chars.length > max) {
    s = chars.slice(0, Math.max(0, max - 1)).join('').replace(/\\(u(\{[0-9a-f]*|[0-9a-f]{0,3}))?$/, '') + '…';
  }
  return q ? `"${s}"` : s;
}
