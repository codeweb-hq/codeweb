// codeweb shared CLI harness — the one place stdout/exit/graph-loading plumbing lives.
// Motivated by codeweb's own overlap finding ("CLI scaffolding hand-rolled across N scripts") and by
// a real output-corruption bug: `process.stdout.write(big); process.exit(0)` silently drops
// everything past the OS pipe buffer (~64KB) because exit() discards queued async writes. Every
// emitter below ends the process NATURALLY (process.exitCode + event-loop drain), which is the
// documented Node way to guarantee a full flush. stderr messages are small (< pipe buffer), so
// die() may still hard-exit.

import { readFileSync, existsSync, statSync, realpathSync } from 'node:fs';
import { resolve, dirname, join, basename } from 'node:path';
import { homedir } from 'node:os';
import { normalizeGraph } from './graph-ops.mjs';
import { sha1 } from './hash.mjs';
import { confinedRead, confinedReader, confinedStatter, trustGraphRoot, realpathOrNull } from './trust.mjs'; // MCP-06/SEC-01: graph data never picks what gets read
// SEC-06: the crash-safe writer lives with the other write guards; re-exported for its importers.
export { atomicWrite } from './trust.mjs';
import { npxCommand } from './client-setup.mjs'; // CLI-22: the no-map remedy names a version
// finding 24: the pure helpers live in lib/common.mjs (no EPIPE side effect); re-exported
// here so every existing importer keeps working unchanged.
export { SRC_RE, SCAN_CACHE_NAME, sign, capList } from './common.mjs';

// A consumer like `| head -1` closes the pipe early; without a handler Node dies on EPIPE with a
// stack trace. Treat it as a normal end-of-output.
process.stdout.on('error', (e) => { if (e && e.code === 'EPIPE') process.exit(0); throw e; });

/** stderr + immediate exit. Only for SMALL diagnostic messages (they fit the pipe buffer). */
export function die(msg, code = 2) {
  console.error(speakUsage(msg)); // CLI-08: a usage line in any error names the command the user typed
  process.exit(code);
}

/**
 * THE flag loop (finding 24). Twenty-five scripts hand-rolled `for (let i = 0; i < argv.length…)`
 * with three different unknown-flag policies — run.mjs rejected unknown flags (the documented #5
 * convention, adopted after `--help` silently became a target path), while trend/build-report
 * still swallowed them as positionals. One loop, one policy:
 *   - unknown flag  -> die(2) with the usage (never a silent positional),
 *   - --help / -h   -> print usage, exit 0 (every CLI answers --help, including the 11 that didn't),
 *   - value flags   -> next token; a missing or (for numbers) non-numeric value dies with the flag named.
 *   - `--`          -> end of options: every later token is positional, even `--write` or `--help`.
 * spec: { usage, flags: { name: { type: 'bool'|'string'|'number'|'float'|'pair', default? } } }.
 * 'pair' consumes TWO tokens (reading-order's `--scope <kind> <value>`) -> [v1, v2].
 * Returns { opts, pos } — opts keyed by the flag name (sans dashes), pos = positional tokens.
 */
// CLI review "first fix": the parser coaches instead of walling. Levenshtein for did-you-mean —
// tiny inputs (flag names/arg keys), plain DP. Exported: the MCP layer's unknown-argument
// near-miss (API F4) uses the same tier — one implementation, per codeweb's own gate.
export function editDistance(a, b) {
  const m = a.length, n = b.length;
  const row = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = row[0]; row[0] = i;
    for (let j = 1; j <= n; j++) {
      const cur = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[n];
}
const nearestFlag = (name, flags) => {
  const cands = [...Object.keys(flags), 'help'];
  let best = null, bestD = Infinity;
  for (const c of cands) {
    const d = editDistance(name.toLowerCase(), c);
    if (d < bestD) { best = c; bestD = d; }
  }
  return bestD <= 2 || (best && best.startsWith(name)) ? best : null;
};
// Usage strings name the script file; when invoked through a bin wrapper (codeweb-query,
// codeweb-diff), say the name the user actually typed. CLI-08: under `codeweb <subcommand>` the
// package entry records the subcommand, so `codeweb gate --help` says `usage: codeweb gate …`
// rather than a bare `codeweb …` that would map a directory if copied.
let subcommand = null;
export function setSubcommand(name) { subcommand = name; }
export function speakUsage(usage) {
  const invoked = subcommand ? `codeweb ${subcommand}` : basename(process.argv[1] || '').replace(/\.mjs$/, '');
  if (!invoked.startsWith('codeweb')) return usage;
  return String(usage).replace(/^usage: \S+\.mjs/gm, `usage: ${invoked}`);
}

export function parseArgs(argv, spec) {
  const flags = spec.flags || {};
  const opts = {};
  for (const [k, f] of Object.entries(flags)) if (f.default !== undefined) opts[k] = f.default;
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    let t = argv[i];
    // MCP-01: POSIX end-of-options. Everything after the first bare `--` is positional, so a
    // caller-chosen value (the MCP server puts graph/symbol/query here) can never become a flag.
    // A `--` consumed as a flag's value (argv[++i] below) never reaches this check.
    if (t === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (t === '--help' || t === '-h') { console.log(speakUsage(spec.usage)); process.exit(0); }
    if (t.startsWith('-') && t !== '-') {
      // accept --flag=value (the convention every other CLI taught people)
      let inline;
      const eq = t.indexOf('=');
      if (eq > 1) { inline = t.slice(eq + 1); t = t.slice(0, eq); }
      const name = t.replace(/^--?/, '');
      const f = flags[name];
      if (!f) {
        const near = nearestFlag(name, flags);
        die(`unknown flag: ${t}${near ? ` (did you mean --${near}?)` : ''}\n${speakUsage(spec.usage)}`, 2);
      }
      if (f.type === 'bool') {
        if (inline !== undefined) {
          if (inline !== 'true' && inline !== 'false') die(`flag ${t} is a switch — use ${t} or ${t}=false\n${speakUsage(spec.usage)}`, 2);
          opts[name] = inline === 'true';
        } else opts[name] = true;
        continue;
      }
      const v = inline !== undefined ? inline : argv[++i];
      if (v === undefined) die(`flag ${t} needs a value\n${speakUsage(spec.usage)}`, 2);
      if (f.type === 'number' || f.type === 'float') {
        const n = f.type === 'float' ? parseFloat(v) : parseInt(v, 10);
        if (Number.isNaN(n)) die(`flag ${t} needs a number (got "${v}")\n${speakUsage(spec.usage)}`, 2);
        // FORMS F14c: flags can declare a floor (min: 0 on limits/offsets) — a negative limit
        // silently minted empty pages with a nextOffset:0 loop instead of an error.
        if (f.min !== undefined && n < f.min) die(`flag ${t} must be >= ${f.min} (got ${v})\n${speakUsage(spec.usage)}`, 2);
        opts[name] = n;
      } else if (f.type === 'pair') {
        const v2 = argv[++i];
        if (v2 === undefined) die(`flag ${t} needs two values\n${speakUsage(spec.usage)}`, 2);
        opts[name] = [v, v2];
      } else opts[name] = v;
    } else pos.push(t);
  }
  return { opts, pos };
}

/**
 * CLI-14: a TCP port as typed on the command line: a whole decimal number from 0 to 65535, else
 * null. parseInt read `1.5` as 1, and an out-of-range number made server.listen throw a RangeError
 * that no 'error' handler sees, so callers refuse with one line before doing any work.
 */
export function parsePort(v) {
  return /^\d{1,5}$/.test(String(v)) && Number(v) <= 65535 ? Number(v) : null;
}
export const PORT_RANGE_HINT = 'must be a whole number from 0 to 65535';

/** Set the exit code WITHOUT killing pending stdout writes. Callers must fall off the end. */
export function finish(code = 0) {
  process.exitCode = code;
}

/** Write a JSON payload (any size) to stdout, flush-safe. Ends the turn via finish(code). */
export function emitJson(payload, code = 0) {
  process.stdout.write(JSON.stringify(payload) + '\n');
  finish(code);
}

/** Write pre-rendered text lines (any size) to stdout, flush-safe. */
export function emitText(text, code = 0) {
  process.stdout.write(text.endsWith('\n') || text === '' ? text : text + '\n');
  finish(code);
}

/** The one missing-graph message: the CLI dies with it, and the MCP server's pre-spawn graph
 *  check (MCP-01) returns it verbatim so both transports say the same thing. */
export const graphNotFound = (abs) => `graph not found: ${abs} — build it first (run /codeweb, or: ${npxCommand()} <target>)`;

// A codeweb graph names its nodes or carries meta. Legacy maps may omit edges, meta, or (sparse
// maps) every collection but meta, so those stay readable (AC-35 R01/R04); `{}`, a package.json
// or any other JSON with neither is not a map.
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isGraphShaped = (g) => isPlainObject(g) && (Array.isArray(g.nodes) || isPlainObject(g.meta));

/**
 * CLI-20: one positional grammar for graph tools. The leading graph argument is optional: pos[0]
 * is the graph only when more positionals follow than the tool's own operands need AND (for a tool
 * with operands) it names one: ends in .json, or is an existing file. Otherwise loadGraph walks up.
 * `operands` is how many positionals the tool needs after the graph (find takes words: Infinity).
 * Anything past graph + operands dies (exit 2) instead of being silently ignored.
 * Returns { graph: string|null, rest: string[] }.
 */
export function splitGraphArg(pos, { operands = 0, usage = '' } = {}) {
  const namesGraph = (p) => /\.json$/i.test(p) || (() => { try { return statSync(p).isFile(); } catch { return false; } })();
  const minOperands = operands === Infinity ? 1 : operands;
  // A graph-only tool takes its one positional as the graph as given, so a typo still reads
  // "graph not found: <path>" rather than "unexpected argument".
  const hasGraph = pos.length > minOperands && (operands === 0 || namesGraph(pos[0]));
  const graph = hasGraph ? pos[0] : null;
  const rest = hasGraph ? pos.slice(1) : pos;
  if (rest.length > operands) rejectExtra(rest.slice(operands), usage);
  return { graph, rest };
}

/** CLI-20: die (exit 2) when a tool got more positionals than it takes. */
export function rejectExtra(extra, usage = '') {
  if (!extra.length) return;
  die(`unexpected argument${extra.length > 1 ? 's' : ''}: ${extra.join(' ')}${usage ? `\n${usage}` : ''}`, 2);
}

// CLI-28: the incomplete-analysis notice prints once per process (review/diff load two or three
// graphs). run.mjs sets CODEWEB_QUIET_ANALYSIS=1 for its stages and prints the notice once itself;
// a tool whose own output already states it passes analysisNotice:false.
let analysisNoticed = false;
/**
 * Resolve the graph path from an explicit arg, the CODEWEB_WS workspace, or — #5 — the nearest
 * `.codeweb/graph.json` above the cwd (the same walk-up the hooks and MCP server already use, via
 * findTarget below). Auto-discovery says which graph it picked (stderr), so a surprising choice is
 * visible. Dies with the shared, actionable message on absence/corruption. Returns { graph, abs }.
 * trustRoot (default true) applies the meta.root rule (lib/trust.mjs) in memory. A script that
 * writes the graph back to disk and never reads source passes false, so a refused root is not
 * persisted as null.
 */
export function loadGraph(pathArg, { usage = null, trustRoot = true, analysisNotice = true } = {}) {
  let graphPath = pathArg || (process.env.CODEWEB_WS ? `${process.env.CODEWEB_WS}/graph.json` : null);
  if (!graphPath) {
    const near = nearestWorkspace(process.cwd());
    if (near) {
      graphPath = near.path;
      console.error(`[codeweb] using ${near.path} (nearest .codeweb above cwd)`);
    }
  }
  if (!graphPath) {
    // ERRORS R1: 20 tools passed {usage} here and REPLACED the shared cause+remedy with a bare
    // usage wall — syntax-blame for an environment problem. Append, never substitute.
    die([
      `no map found — checked the graph argument, CODEWEB_WS, and every .codeweb/ above ${process.cwd()}.`,
      `map this repo first: ${npxCommand()} <repo root>   (in Claude Code: /codeweb)`,
      `then: ${speakUsage(usage || 'usage: <graph.json> [flags]')}`,
    ].join('\n'), 2);
  }
  const abs = resolve(graphPath);
  if (!existsSync(abs)) die(graphNotFound(abs), 2);
  let raw;
  try { raw = JSON.parse(readFileSync(abs, 'utf8')); }
  catch (e) { die(`invalid JSON in ${abs}: ${e.message}`, 2); }
  // CLI-19: normalizeGraph fills missing collections for legacy maps, so `{}` or a package.json
  // used to answer "0 findings", exit 0. Refuse JSON that is not a map at all. The shape is read
  // before normalizeGraph fills it in; a malformed map still reports "invalid graph" first.
  const shaped = isGraphShaped(raw);
  let graph;
  try { graph = normalizeGraph(raw); }
  catch (e) { die(`invalid graph in ${abs}: ${e.message}`, 2); }
  if (!shaped) die(`not a codeweb graph: ${abs} (expected nodes, edges and meta)`, 2);
  if (graph.meta?.analysis?.status === 'incomplete' && analysisNotice && !analysisNoticed && process.env.CODEWEB_QUIET_ANALYSIS !== '1') {
    analysisNoticed = true;
    console.error('[codeweb] analysis incomplete — inspect graph.meta.analysis.diagnostics; calls near those locations may be missing; gates block only when a diagnostic touches the change.');
  }
  // MCP-06/SEC-01: meta.root is untrusted data. A refused root is nulled in memory, so every
  // reader downstream answers "source unavailable" instead of reading where the file pointed.
  const rootProblem = trustRoot ? trustGraphRoot(graph, abs) : null;
  if (rootProblem) console.error(`[codeweb] ${rootProblem}`);
  return { graph, abs };
}

// #6 (IMPROVEMENTS.md): manifest-declared entrypoints — files a HOST invokes without a code edge.
// deadcode's "safe to delete" tier listed the VS Code extension's activate/deactivate (package.json
// `main`) and hook scripts (hooks.json commands) on codeweb's own map; anything a manifest names is
// review-tier, never safe. Sources: every package.json beside mapped files (main/bin/exports),
// hooks/hooks.json, .claude-plugin/plugin.json (path-ish tokens). Fail-open: unreadable/absent
// manifests contribute nothing. Returns Map<relFile, manifestRelPath>.
export function manifestEntryFiles(root, relFiles) {
  const entries = new Map();
  if (!root || !existsSync(root)) return entries;
  const relSet = new Set(relFiles);
  const claim = (p, manifest, baseDir) => {
    if (typeof p !== 'string' || !p) return;
    const clean = p.replace(/^\.\//, '').replace(/\$\{[A-Z_]+\}\//g, '');
    for (const cand of [clean, baseDir ? `${baseDir}/${clean}` : null]) {
      if (cand && relSet.has(cand) && !entries.has(cand)) entries.set(cand, manifest);
    }
  };
  const dirs = new Set(['']);
  for (const f of relFiles) { let d = f; while (d.includes('/')) { d = d.slice(0, d.lastIndexOf('/')); dirs.add(d); } }
  // MCP-06/SEC-01: the directories come from node.file (graph data), so every manifest read goes
  // through confinedRead — a "../x" directory or a symlinked manifest reads as absent.
  for (const d of dirs) {
    const manifest = d ? `${d}/package.json` : 'package.json';
    const text = confinedRead(root, manifest);
    if (text == null) continue;
    try {
      const pj = JSON.parse(text);
      claim(pj.main, manifest, d);
      const binVals = typeof pj.bin === 'string' ? [pj.bin] : Object.values(pj.bin || {});
      for (const v of binVals) claim(v, manifest, d);
      const flatExports = (x) => (typeof x === 'string' ? [x] : x && typeof x === 'object' ? Object.values(x).flatMap(flatExports) : []);
      for (const v of flatExports(pj.exports)) claim(v, manifest, d);
    } catch { /* fail-open */ }
  }
  // Plugin surfaces reference scripts by path inside command strings — extract path-ish tokens.
  for (const manifest of ['hooks/hooks.json', '.claude-plugin/plugin.json']) {
    const text = confinedRead(root, manifest);
    if (text == null) continue;
    try {
      for (const m of text.matchAll(/[\w@${}./-]+\.(?:mjs|cjs|js)/g)) claim(m[0], manifest, null);
    } catch { /* fail-open */ }
  }
  return entries;
}

// THE .codeweb walk-up (Spec E, finished by D3b): walk from a directory toward the nearest
// workspace holding `.codeweb/<filename>`. Previously restated four ways (findTarget here, twice
// in mcp-server, once in session-brief) — codeweb's own campaign flagged the original pair; this
// is the one answer to "which graph am I talking to".
// SEC-02: the walk stops at the repository root (the nearest directory holding a `.git` directory
// or file). It used to climb 40 levels, so a stray ~/.codeweb or a /tmp/.codeweb on a shared host
// applied to every unmapped repo below it. Outside a repository it climbs only through directories
// the current user owns, and never into the home directory from below it (~/.codeweb holds
// codeweb's own key and stamps; it maps the home directory only when you start there).
// Home is matched by identity, not spelling: the MCP server's cwd is a realpath (/private/tmp/...)
// while HOME may be spelled through a symlink (/tmp/..., a symlinked home), and the reverse.
function homeMatcher(home) {
  if (!home) return () => false;
  const spelled = resolve(home);
  const real = realpathOrNull(spelled) || spelled;
  return (dir) => dir === spelled || dir === real || realpathOrNull(dir) === real;
}

export function walkBoundary(startDir, { home = homedir(), uid = process.getuid?.() } = {}) {
  const start = resolve(startDir);
  for (let dir = start, i = 0; i < 40; i++) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const isHome = homeMatcher(home);
  let last = start;
  for (let dir = dirname(start), i = 0; i < 40 && dir !== last; i++) {
    if (isHome(dir)) break;
    if (uid != null) { try { if (statSync(dir).uid !== uid) break; } catch { break; } }
    last = dir;
    dir = dirname(dir);
  }
  return last;
}

export function nearestWorkspace(startDir, filename = 'graph.json', { home = homedir() } = {}) {
  const start = resolve(startDir);
  const isHome = homeMatcher(home);
  let dir = start;
  const stop = walkBoundary(dir, { home });
  for (let i = 0; i < 40; i++) {
    const path = join(dir, '.codeweb', filename);
    // ~/.codeweb is codeweb's own state directory (key, stamps). It is a workspace only when the
    // walk starts at home: a home directory under git (dotfiles) is a repository root, and its
    // .codeweb must not apply to every project below it.
    if ((dir === start || !isHome(dir)) && existsSync(path)) return { root: dir, path };
    const parent = dirname(dir);
    if (dir === stop || parent === dir) break;
    dir = parent;
  }
  return null;
}

// Walk up from a FILE to the nearest mapped workspace — the hooks' shape ({root, baseline}).
export function findTarget(filePath) {
  const ws = nearestWorkspace(dirname(resolve(filePath)));
  return ws ? { root: ws.root, baseline: ws.path } : null;
}

// Entry guards must work through filesystem aliases (including macOS /var and
// /tmp). Importing a handler still never runs its stdin/main path.
export function sameFile(a, b) {
  const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  return real(a) === real(b);
}

/**
 * Cached, best-effort source access for a graph's target (meta.root) — THE body reader
 * (context-pack, find-similar, diff rename-matching all read node spans; the logic lives once).
 * bodyOf(node) = the exact source lines [line, line+loc-1], or null when unreadable.
 */
export function sourceReader(root) {
  const available = !!root && existsSync(root);
  const cache = new Map();
  // MCP-06/SEC-01: every body read is confined to realpath(root) — no absolute or `..` file
  // paths, no symlink traversal (lib/trust.mjs confinedRead). A refused file reads as absent.
  const read = confinedReader(available ? root : null);
  const linesOf = (rel) => {
    if (!available) return null;
    if (!cache.has(rel)) { const text = read(rel); cache.set(rel, text == null ? null : text.split(/\r?\n/)); }
    return cache.get(rel);
  };
  const bodyOf = (n) => {
    const lines = n && linesOf(n.file);
    if (!lines) return null;
    return lines.slice(n.line - 1, n.line - 1 + (n.loc || 1)).join('\n');
  };
  return { available, linesOf, bodyOf };
}

/**
 * Staleness check against the extractor's per-file stamps (meta.sources: {rel: {s,m,h}}). Returns
 * null when the graph matches disk (or has no stamps/root); else { count, files: [up to 8 rels] }.
 * stat-only by default — a few ms even on thousands of files. New files can't be detected without
 * a walk (documented); changed + deleted are.
 *
 * verify tier (finding 4): mtime+size stamps are bypassed by mtime-preserving content changes
 * (rsync -a, tar -x, git-restore-mtime, SOURCE_DATE_EPOCH builds) — the graph reads fresh while
 * its edges describe old bytes. Pass {verify:true} — or set CODEWEB_VERIFY_FRESHNESS=1 once for
 * those workflows — to additionally sha1-compare content where the stat matches (reads every
 * stamped file; keep it opt-in).
 */
export function checkStaleness(graph, { verify = process.env.CODEWEB_VERIFY_FRESHNESS === '1' } = {}) {
  const root = graph?.meta?.root, sources = graph?.meta?.sources;
  if (!root || !sources || !existsSync(root)) return null;
  // MCP-06/SEC-01: stamps are graph data too. Each stat goes through the confined rule
  // (lib/trust.mjs confinedStatter); a stamp that points outside the root or through a symlink is
  // skipped — never stat'd and never reported, so an in-tree symlink does not read as stale forever.
  const statOf = confinedStatter(root);
  const read = confinedReader(root);
  const stale = [];
  for (const [relPath, st] of Object.entries(sources)) {
    const cur = statOf(relPath);
    if (cur === null) continue;
    if (cur === undefined) stale.push(relPath + ' (deleted)');
    else if (cur.size !== st.s || Math.round(cur.mtimeMs) !== st.m) stale.push(relPath);
    else if (verify && st.h) {
      const text = read(relPath);
      if (text == null) stale.push(relPath + ' (deleted)');
      else if (sha1(text) !== st.h) stale.push(relPath + ' (content changed, stamp preserved)'); // utf8 decode matches the extractor's hashing exactly
    }
    if (stale.length >= 64) break; // enough to know it's stale; don't stat forever
  }
  // directory stamps catch NEW files (a created file touches its directory's mtime)
  for (const [relDir, m] of Object.entries(graph?.meta?.dirs || {})) {
    if (stale.length >= 64) break;
    let cur;
    if (relDir === '.') { try { cur = statSync(root); } catch { cur = undefined; } }
    else cur = statOf(relDir);
    if (cur === null) continue;
    if (cur === undefined) stale.push(relDir + '/ (dir deleted)');
    else if (Math.round(cur.mtimeMs) !== m) stale.push(relDir + '/ (dir changed — new/removed files)');
  }
  return stale.length ? { count: stale.length, files: stale.slice(0, 8) } : null;
}
