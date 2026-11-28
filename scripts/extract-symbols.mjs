#!/usr/bin/env node
// codeweb symbol extractor: emits {nodes, edges} JSON conforming to the graph schema
// (skills/codebase-anatomy/references/graph-schema.md).
//
// Strategy (hybrid engine, in code):
//   - Symbol discovery prefers universal-ctags (`ctags --output-format=json`) when installed;
//     otherwise a built-in regex scanner handles JS/TS and Python.
//   - Call edges are derived by scanning call sites and mapping each to the enclosing symbol —
//     this works with or without ctags.
//   - Read-only: it never executes the target. The only child processes are `ctags`/`rg`,
//     which statically inspect files already on disk.
//
// Usage:
//   node extract-symbols.mjs <path> [--out fragment.json] [--no-ctags]

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, realpathSync } from 'node:fs';
import * as nativeFs from 'node:fs';
import { relative, resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url'; // finding #40 (T-40.3): main-guard idiom (the hooks' verbatim compare)
import { isTestFile } from './lib/graph-ops.mjs'; // F4/v7: test predicate (shared, one truth)
import { atomicWrite, parseArgs, sameFile } from './lib/cli.mjs'; // finding 3: cache/fragment writes are rename-atomic (hooks + refresh read them concurrently)
import { SRC_RE } from './lib/common.mjs'; // discovery scope shared with hooks
import { scanSymbols, bodyEnd, parseSignature, DYNAMIC_RE } from './lib/lang-rules.mjs'; // finding 25: pure per-language rules
import { langOf, langOfPath, isJsTs as isJsTsPath } from './lib/languages.mjs'; // ENG-26: the one extension -> language table
import { createImportResolver, defaultExportOf, importCandidates } from './lib/import-resolve.mjs'; // finding 25: cross-file name binding, one place; finding #11: shared specifier-candidate list
import { cyclomatic, nestingDepth } from './lib/complexity.mjs'; // F4: per-symbol complexity/nesting
import { sameLineDeclarations, extractionAnalysis } from './lib/analysis-completeness.mjs';
import { maskJs, maskPy, maskRuby } from './lib/masking.mjs'; // comment/string/regex-literal blanking (one truth, shared with codemod's rewrite gate)
import { scanStaticUsages } from './lib/static-usages.mjs';
import { createOwnerStack } from './lib/enclosing.mjs'; // finding #21: live open-class stack (property-pinned identical to the linear scan)
import { createEdgeDeriver, idFile, markPublicApi, resolveTypedIntents } from './lib/edge-derive.mjs'; // finding #40: per-file derivation factory + pub-API walk + typed-intent resolution; idFile (id->file split) is its one truth, imported back
import { sha1 } from './lib/hash.mjs'; // one truth — codeweb's own gate flagged the duplicate on this branch
import { ExtractError, toolExists, loadRoleFor, listFiles, createPkgOf } from './lib/extract-discover.mjs'; // ENG-26 stage: discover
import { createCtags, createAstTier } from './lib/extract-engines.mjs'; // ENG-26: optional ctags + tree-sitter accelerators
import { openScanCache, decodeEntryEdges, writeScanCache } from './lib/extract-cache.mjs'; // ENG-26: scan cache load/intern/write
import { createMaskCache, scanFiles } from './lib/extract-scan.mjs'; // ENG-26 stage: scan
import { indexSymbols, scanReExports, computeSignatures, bindImports } from './lib/extract-bind.mjs'; // ENG-26 stage: bind

// Shared discovery vocabulary; evidence snapshots select the fallback walk explicitly.
export { EXTRACTION_SKIP } from './lib/common.mjs';
export { EXTRACTION_MANIFESTS } from './lib/extract-discover.mjs';

// F0: bump when scanSymbols/ctagsSymbols OUTPUT or the cache format changes — invalidates stale caches.
// v2: nodes carry complexity/maxDepth (F4) + the cache holds per-file edge lists + a symbol signature (F9).
// v3: namespace/default-import member-access resolution (util.merge() / new Default()) -> new call edges.
// v4: Python docstrings/comments masked before symbol+edge scan -> drops phantom symbols/edges.
// v5: opt-in tree-sitter engine owns JS/TS method nodes (class-qualified ids) + dispatch edges.
// v6: methods carry an owner (class / Rust impl type / Go receiver) -> owner-qualified ids
//     (`file:Type.method`) in EVERY tier, ending same-file same-name id collisions.
// v7: nodes carry a `role` (product|test|fixture|example|bench|generated); bodyEnd scans MASKED
//     lines (multi-line templates/comments can no longer desync brace matching); class-field arrow
//     methods discovered; bare-identifier arguments become `ref` edges (not fabricated `call`s);
//     bare-name resolution is package-scoped (no more cross-package name-collision edges).
// v8: Java + C# discovery (class/interface/enum/record/struct + methods with owner-qualified ids,
//     visibility-as-export, C# base-list inherit edges); pom.xml/build.gradle/.csproj join the
//     package-boundary manifests.
// v9: tree-sitter tier default-on when installed (dispatch recall); export-star re-export chains
//     resolve (barrel files no longer swallow edges).
// v13: maskJs lexes regex literals (perf-quality finding 1) — extents/edges cached by v12 are stale.
// v14: round-2 truth fixes (#8 template frames, #9 spread/IIFE, #12 accessor ids, #13 Ruby
// heredoc/PHP #, #14 Python f-strings, #15 crash belts) change cached syms/ast.tsr/edges.
// Ladder (orchestrator-reconciled, monotonic by build order): WS-B took 13 -> 14; WS-C took
// 14 -> 15; WS-D took 15 -> 16; the WS-D review takes 16 -> 17.
// v16: round-2 cache-format change (#19: edge tuples interned per entry as ids+[from,to,kind]
// triples, `syms` dropped — nodes/ranges are the one stored copy) plus #17's additive name-delta
// fields (cand/bindCand/bindDeps/pyrex, cache-top pkgSig).
// v18: JSON config tier — .json files join the resolution universe (relSet + fileSig) and
// imported ones become <module> nodes; import candidates gained .json/index.json, so v17 caches
// embed pre-json resolution verdicts and must not replay.
// v19: C++ joins as a first-class language (charter non-goal 8 as amended by A2). SRC_RE gained
// six extensions, so a v18 cache's fileSig was computed over a file set that EXCLUDED every C++
// file; its cached binds/edges embed resolution verdicts taken without them. Derivation moved too
// (a C++ `p->m()` is now gated as a member call instead of resolving by bare name), which is
// exactly the class of change the ladder exists to invalidate.
// v20: C joins on the same rule (second grammar source, amendment A2). SRC_RE gained `.c`/`.h`, so
// a v19 cache's fileSig again spans a file set that excluded them — and `.h` in particular changes
// what EXISTING C++ files resolve to, because a quoted `#include "x.h"` had no candidate before.
// v21: COD-9 cached declaration diagnostics; invalidate unqualified old caches.
// v22: multiline control-head regex masking in diagnostic scanning.
const SCANNER_VERSION = 25; // Python async def symbols (issue #104); builds on aligned JSX definitions, lexical scopes, callable aliases and export surfaces.
// the bare-name fallback excludes closure-local targets (closureLocalIds), and symbolSig annotates
// eligibility so a nesting flip invalidates cached edges. A previous-version cache is discarded at
// load (one cold rebuild, never a crash) — the read gate below only accepts an exact version match.

// idFile (id -> file split) is defined+exported by lib/edge-derive.mjs and imported above — one
// truth shared with the edge deriver that keys on it most.

const USAGE = 'usage: extract-symbols.mjs <path> [--out f.json] [--target label] [--cache f.json] [--full] [--allow-empty] [--no-ctags] [--engine regex|tree-sitter]';
// finding #40 (WS-H T-40.3): argv parsing, ALL process exits, and the --out/stdout writes live in
// main() + the guard at EOF; runExtract(opts) is a pure engine call whose IMPORT is side-effect-free
// (the precondition for #18b's in-process hook and the deep fix for #6's spawn-bound trials).
// Guard-path exits become ExtractError throws with byte-identical message text — main() prints+exits.

export async function runExtract(opts = {}) {
  // An input adapter is private immutable analysis, never a cache/output transport.
  // Ordinary callers continue using the exact native filesystem and discovery paths.
  const input = opts.input;
  if (input && (opts.engine !== 'regex' || opts.ctags !== false || opts.cache || opts.out)) {
    throw new ExtractError(2, 'snapshot input requires regex, ctags:false, no cache or output');
  }
  const { readFileSync, existsSync, readdirSync, statSync } = input || nativeFs;
  // Defaults == today's CLI defaults (ctags on, engine from CODEWEB_ENGINE) so engineMode / cache
  // namespace / SCANNER_VERSION match — a warm cache the CLI wrote is reused by an in-process call.
  opts = { path: null, out: null, ctags: true, target: null, cache: null, full: false, allowEmpty: false, engine: process.env.CODEWEB_ENGINE || null, ...opts };
  // finding #7: an unknown engine must not silently enable the AST tier — loud (exit 2 via main);
  // catches CODEWEB_ENGINE garbage too (same default). 'ts' stays a valid tree-sitter alias.
  if (opts.engine && !['regex', 'tree-sitter', 'ts'].includes(opts.engine)) {
    throw new ExtractError(2, `[extract] unknown --engine "${opts.engine}" (valid: regex, tree-sitter)`);
  }
  if (!opts.path) throw new ExtractError(2, USAGE);
  const root = resolve(opts.path);

const roleFor = loadRoleFor(root, { readFileSync, existsSync }); // Spec E: the target's codeweb.rules.json role overrides
if (!existsSync(root)) throw new ExtractError(1, `[extract] not found: ${root}`);

const rel = (f) => relative(root, f).replace(/\\/g, '/');
const pkgOf = createPkgOf(root, { existsSync, readdirSync });

const maskedOnce = createMaskCache(); // finding 8: one mask per file per language

const useCtags = opts.ctags && toolExists('ctags');
const { src: files, json: jsonFiles } = listFiles(root, input, { readdirSync, statSync });

// #1 (IMPROVEMENTS.md): an empty scan must not masquerade as a successful map. If the target has
// no supported source at all, say what was looked for and where, and stop — a green run over
// nothing is the kind of silent lie the rest of the pipeline is engineered against.
// `--allow-empty` keeps intentionally-sparse targets (CI skeletons, new repos) workable.
const SUPPORTED_EXTS = SRC_RE.source.match(/\(([^)]+)\)/)[1].split('|').map((e) => `.${e}`);
if (files.length === 0 && !opts.allowEmpty) {
  // ACTIVATION A6: the two real escapes lead — wrong directory (most common) and non-native
  // language (the agent fallback exists precisely for this). --allow-empty is the niche one.
  throw new ExtractError(1, `[extract] no supported source files under ${root}\n` +
    `[extract]   looked for: ${SUPPORTED_EXTS.join(' ')} (node_modules, dist, vendor and friends are skipped)\n` +
    '[extract]   wrong directory? Point at the code root. Non-native language? In Claude Code, the\n' +
    '[extract]   /codeweb command falls back to agent-based mapping — no extractor needed.\n' +
    '[extract]   (Intentionally sparse target? --allow-empty writes an empty map.)');
}

const ast = createAstTier(opts.engine); // optional tree-sitter tiers: probed now, loaded lazily (lib/extract-engines.mjs)

const engineMode = (useCtags ? 'ctags' : 'regex') + (opts.engine !== 'regex' && ast.probe.ts ? '+ts' : '');
const { rulesSig, fileSig, oldCache, newCache, stampTier } = openScanCache({ opts, root, rel, files, jsonFiles, scannerVersion: SCANNER_VERSION, engineMode, fs: { readFileSync } });
const ctagsSymbols = createCtags(files, () => oldCache == null);
// finding 18: skip the cache write-back when NOTHING changed — a no-change hook/refresh run
// carried every entry verbatim, then re-stringified and re-wrote the multi-MB cache anyway.
// Dirty when any file took the read path, any per-file product was (re)computed rather than
// replayed, or any signature moved.
// `run` carries the state the extracted stages share; cacheDirty is set by any stage that
// (re)computes a cached product.
const run = { opts, fs: { readFileSync, statSync }, root, files, jsonFiles, rel, roleFor, pkgOf, maskedOnce, useCtags, ctagsSymbols, ast, oldCache, newCache, stampTier, rulesSig, fileSig, cacheDirty: !oldCache };
Object.assign(run, await scanFiles(run));
const { nodes, fileSyms, dispatchByFile, typedLangsSeen, typedIntentsByFile, sources, dynamicFiles, analysisParts, scanCount } = run;

// Stage 3, bind: symbol indexes, re-export tables, the landscape signatures, import bindings.
Object.assign(run, indexSymbols(run));
Object.assign(run, scanReExports(run));
Object.assign(run, computeSignatures(run));
Object.assign(run, bindImports(run));
const { textOf, byName, absByRel, nodeIdSet, kindById, resolver, reExportEdges, closureLocalIds, symbolSig, pkgSig, rexSig, rexStable, bindSig, deltaDirty, bindReplayed,
  aliasByFile, nsAliasByFile, namespaceOnlyByFile, classAliasByFile, externalByFile, importEdges } = run;

// ---- derive call edges (F9: incremental, per-file, cacheable) ------------------------------
const LEGACY_FALLBACK = !input && !!process.env.CODEWEB_LEGACY_FALLBACK; // A/B only outside fixed snapshot profile

// finding #40 (WS-H T-40.1): per-file edge derivation moved VERBATIM into lib/edge-derive.mjs's
// createEdgeDeriver factory. Free-vars re-derived against the CURRENT engine (not the spec-time
// table): injected ctx = byName, pkgOf, roleFor (#10 ref role-gate), resolveFileMember (resolver
// method), closureLocalIds (WS-D-review magnet fix), legacyFallback (the env read stays here);
// KEYWORDS/parseSignature/isTestFile/buildInnermostIndex are the lib's own pure-module imports.
// The edge loop below (cache replay/record) + #17 delta/dirty-label computation stay orchestration.
const { deriveFileEdges } = createEdgeDeriver({ byName, pkgOf, roleFor, resolveFileMember: resolver.resolveFileMember, closureLocalIds, legacyFallback: LEGACY_FALLBACK, kindById });

const edges = [];
let ambiguousDropped = 0, shortNameDropped = 0, edgedCount = 0;
// Every successfully-read file derives edges — NOT only files with discovered symbols. A test file
// whose only "functions" are anonymous callbacks (`test('…', () => { foo() })`) discovers zero
// symbols; excluding it dropped its module-scope call to `foo` entirely, so the imported prod symbol
// got no `test` edge (the blast-radius coveringTests signal). With empty ranges, enclosing() returns
// null and the call is correctly attributed to the file's <module> (created on demand).
const edgeFiles = files.filter((f) => fileSyms.has(f));
// Edge cache valid iff the symbol set AND the role rules are unchanged: finding #10 made edge
// derivation role-DEPENDENT (the ref role gate's verdicts are baked into cached edges), and a
// rules-file role flip changes no node id — symbolSig alone would replay stamp-era verdicts
// indefinitely. Mirrors the stamp tier's rulesSig gate ("a rules change invalidates wholesale").
// finding #17: rexStable joins the gate — a re-export retarget changes no node id either, and the
// stale-replay it caused (IE `rex` op, REX-FLIP test) was reachable pre-#17.
const reuseEdges = !opts.full && oldCache && oldCache.symbolSig === symbolSig && oldCache.rulesSig === rulesSig && rexStable;
for (const f of edgeFiles) {
  const rec = fileSyms.get(f);
  const r = rel(f);
  const cacheEntry = newCache && newCache.files[r]; // carries the content hash from discovery
  const prev = (reuseEdges || deltaDirty) && oldCache.files[r];
  // finding #17 (T-17.2): under a name delta, F's cached edges replay iff — three conjuncts, the
  // third is the hardening — (1) F's content hash is unchanged (below), (2) cand(F) ∩ dirty = ∅,
  // and (3) F's BIND replayed this run. The pair alone is unsound: `import { foo as bar }` holds
  // `bar` in cand while dirty holds `foo`, and member calls `u.merge()` never reach addEdge — both
  // ride the bind rule (bindCand + dep hashes), which precedes this loop. No-import files hold
  // vacuously (empty deps; their bind replays whenever their stamp holds).
  const deltaOk = reuseEdges
    || (deltaDirty && prev && prev.cand && !prev.cand.some((n) => deltaDirty.has(n)) && bindReplayed.has(r));
  let result;
  if (prev && cacheEntry && prev.hash === cacheEntry.hash && prev.edges && prev.ids && deltaOk) {
    result = { edges: decodeEntryEdges(prev), hasModule: !!prev.hasModule, ambiguous: prev.ambiguous || 0, short: prev.short || 0, cand: prev.cand, analysis: prev.edgeAnalysis || { count: 0, diagnostics: [] } }; // reuse (#19: decode fresh objects)
  } else {
    // finding 10: text + mask only on the derive path — an edge-cache hit never touches the file
    const text = textOf(f, rec);
    const mask = langOfPath(r)?.mask;
    const lines = (mask ? maskedOnce(r, mask, text) : text).split(/\r?\n/); // no calls from docstrings/comments/strings
    result = deriveFileEdges(r, lines, rec.ranges, aliasByFile.get(f), nsAliasByFile.get(f), classAliasByFile.get(f), externalByFile.get(f), namespaceOnlyByFile.get(f));
    edgedCount++;
  }
  if (cacheEntry) { cacheEntry.edges = result.edges; cacheEntry.hasModule = result.hasModule; cacheEntry.ambiguous = result.ambiguous; cacheEntry.short = result.short; cacheEntry.edgeAnalysis = result.analysis; if (result.cand) cacheEntry.cand = result.cand; }
  if (result.analysis) analysisParts.push(result.analysis);
  if (result.hasModule && !nodeIdSet.has(r + ':<module>')) {
    nodes.push({ id: r + ':<module>', label: '<module>', kind: 'module', file: r, line: 1, loc: 1, exports: false, domain: '', summary: '', role: roleFor(r) });
    nodeIdSet.add(r + ':<module>');
  }
  for (const e of result.edges) edges.push(e);
  ambiguousDropped += result.ambiguous;
  shortNameDropped += result.short;
}
if (newCache) { newCache.symbolSig = symbolSig; newCache.bindSig = bindSig; newCache.pkgSig = pkgSig; if (rexSig != null) newCache.rexSig = rexSig; }

// ---- append import edges (file anchor -> imported symbol) ----
// Deduped against the call edges by (from,to): caller ids are file-local, so this set has no
// cross-file collisions and matches the original single-edgeSet behaviour exactly.
let importEdgeCount = 0;
const edgeKeys = new Set(edges.filter(e => e.kind !== 'ref').map((e) => e.from + ' ' + e.to));
// A coarse module-import edge (namespace/default/side) targets the imported file's <module> node,
// created on demand here so a symbol-less barrel still gets a node. This keeps the file-level "imports
// this module" signal (fileCycles/coupling unchanged — same file-pair) without polluting a symbol.
const ensureModuleNode = (id) => {
  if (nodeIdSet.has(id)) return;
  nodes.push({ id, label: '<module>', kind: 'module', file: idFile(id), line: 1, loc: 1, exports: false, domain: '', summary: '', role: roleFor(idFile(id)) });
  nodeIdSet.add(id);
};
for (const [a, b] of [...importEdges, ...reExportEdges]) {
  if (a.endsWith(':<module>')) ensureModuleNode(a); // a symbol-less barrel still gets its node
  if (b.endsWith(':<module>')) ensureModuleNode(b);
  if (!nodeIdSet.has(a) || !nodeIdSet.has(b) || a === b) continue;
  const key = a + ' ' + b;
  if (edgeKeys.has(key)) continue;
  edgeKeys.add(key);
  const ik = (isTestFile(idFile(a)) && !isTestFile(idFile(b))) ? 'test' : 'import';
  edges.push({ from: a, to: b, kind: ik, weight: 1 });
  if (ik === 'import') importEdgeCount++;
}

// ---- JSON config tier: stamp imported .json files into meta.sources -------------------------
// Imported .json files got their <module> nodes above (created on demand — an orphan json file
// never becomes a node). Stamp each mapped one into meta.sources so staleness tracking covers
// config edits and deletions exactly like source files; `dirs` below inherits their directories.
// This stamp pass is the ONLY place a json file's bytes are touched — hashed for the verify
// tier, never parsed (file-level support: no symbols, no grammar).
let jsonMappedCount = 0;
for (const jf of jsonFiles) {
  const r = rel(jf);
  if (!nodeIdSet.has(r + ':<module>')) continue;
  jsonMappedCount++;
  let pre = null, text = null, post = null;
  try { pre = statSync(jf); } catch { pre = null; }
  try { text = readFileSync(jf, 'utf8'); } catch { text = null; }
  try { post = statSync(jf); } catch { post = null; }
  if (pre && post && text != null && pre.size === post.size && pre.mtimeMs === post.mtimeMs) {
    sources[r] = { s: post.size, m: Math.round(post.mtimeMs), h: sha1(text) };
  } else {
    // fail-STALE, same contract as the source-file read path: a file that won't hold still (or
    // can't be read) carries a never-fresh stamp so checkStaleness always flags it.
    sources[r] = { s: -1, m: 0, ...(text != null ? { h: sha1(text) } : {}) };
  }
}

// ---- append dynamic-dispatch call edges (tree-sitter engine: this.m() + typed-receiver x.m()) ----
// The member-call edges the regex engine deliberately drops. Endpoints are guarded against the final
// node set; deduped by (from,to,kind) so a dispatch `call` can coexist with a `ref`/`import` of the
// same pair but never duplicates an identical edge. Iterate the already-sorted edgeFiles so the
// appended order is deterministic. A test-file caller reclassifies to `test`, matching call edges.
let dispatchEdgeCount = 0, dispatchDropped = 0;
const edgeTriKeys = new Set(edges.map((e) => e.from + '\t' + e.to + '\t' + e.kind));
for (const f of edgeFiles) {
  const disp = dispatchByFile.get(f);
  if (!disp) continue;
  for (const d of disp) {
    if (d.from === d.to || !nodeIdSet.has(d.from) || !nodeIdSet.has(d.to)) { dispatchDropped++; continue; }
    const kind = (isTestFile(idFile(d.from)) && !isTestFile(idFile(d.to))) ? 'test' : 'call';
    const key = d.from + '\t' + d.to + '\t' + kind;
    if (edgeTriKeys.has(key)) continue;
    edgeTriKeys.add(key);
    edges.push({ from: d.from, to: d.to, kind, weight: 1 });
    dispatchEdgeCount++;
  }
}

// Typed-receiver dispatch (Java/C#): resolve each {from, recvType, method} intent against the
// WHOLE graph — the receiver's class must resolve to exactly ONE file, and the qualified method
// must be a real node. Anything ambiguous or absent is dropped and counted, never guessed (the
// same precision contract every dispatch tier honors).
// finding #40 (T-40.2): typed-receiver resolution is lib/edge-derive.resolveTypedIntents — moving
// it here also clears #40's named shadowing smells (`rel` loop-var vs the rel() fn; `files` local
// vs the global). Tri-keys are appended to the caller-owned edgeTriKeys; edges pushed in order.
const _typed = resolveTypedIntents({ intentsByFile: typedIntentsByFile, nodeIdSet, existingTriKeys: edgeTriKeys });
for (const e of _typed.edges) edges.push(e);
const typedWired = _typed.wired, typedDropped = _typed.dropped;

// meta — the single source of truth for the target. `root` (absolute, forward-slashed) + each
// node's relative `file` path reconstruct any source file, so downstream stages (overlap/confirm
// body-reading, report header) read the target from here instead of re-hardcoding it.
const rootFwd = root.replace(/\\/g, '/').replace(/\/+$/, '');
const targetLabel = opts.target || rootFwd.split('/').slice(-2).join('/') || rootFwd;
const languages = [...new Set([...files.map(langOf), ...(jsonMappedCount ? ['json'] : [])])].sort(); // 'json' only when the map holds json nodes
const fragment = {
  meta: {
    root: rootFwd, target: targetLabel, engine: useCtags ? 'ctags' : 'regex',
    // additive: only present when the tree-sitter tier owns complexity for this run, so the
    // default (regex) output is byte-identical to before. Pins the grammar version for determinism.
    // Stamped from the PROBE (identical string to the loaded engine's — pinned by test L4) so a
    // warm run that never initializes the engine emits the same meta as a cold one (Spec A).
    ...(opts.engine !== 'regex' && ast.probe.ts && !ast.loadFailed ? { complexityEngine: ast.probe.tsVersion } : {}),
    languages, symbols: nodes.length,
    analysis: extractionAnalysis(analysisParts),
    sources, // per-file {s: size, m: mtimeMs, h: sha1} staleness stamps (h powers the verify tier — finding 4)
    // files with dynamic-dispatch patterns — the honest asterisk on every "0 callers" answer
    ...(dynamicFiles.length ? { dynamic: { files: dynamicFiles.length, sample: dynamicFiles.slice(0, 3) } } : {}),
    // per-DIRECTORY mtime stamps: adding/deleting a file touches its directory, so NEW files (which
    // per-file stamps cannot see) still flip the staleness check.
    dirs: Object.fromEntries([...new Set(Object.keys(sources).map((r) => (r.includes('/') ? r.slice(0, r.lastIndexOf('/')) : '.')))].sort().map((d) => {
      try { return [d, Math.round(statSync(join(root, d)).mtimeMs)]; } catch { return [d, 0]; }
    })),
  },
  nodes, edges,
};
// #1: files existed but nothing was extractable — same honesty rule as the zero-file guard above.
// (A `<module>` pseudo-node only exists where module-level code does something, so config-only
// trees can land here.) Guarded before any artifact/cache write so a failed run leaves nothing.
if (nodes.length === 0 && !opts.allowEmpty) {
  throw new ExtractError(1, `[extract] 0 symbols found in ${files.length} supported file(s) under ${root} — the files parsed but defined no functions, classes, or methods.\n` +
    '[extract]   is this the right directory? Pass --allow-empty to proceed with an empty map.' +
    (fragment.meta.analysis.status === 'incomplete' ? `\n[extract] analysis incomplete: ${JSON.stringify(fragment.meta.analysis)}` : ''));
}
if (newCache && !ast.loadFailed && run.cacheDirty) writeScanCache(opts.cache, newCache, { absByRel, fileSyms, resolver });
// Dispatch note + banner report from the PROBE (what tier owns the run) plus the live load state:
// `ast: loaded` (initialized this run) / `ast: idle` (available, nothing needed a parse — the warm
// path Spec A exists for) / `ast: off` (regex opt-out, unavailable, or load failure).
const astAvailable = opts.engine !== 'regex' && Object.entries(ast.probe).some(([k, v]) => k !== 'tsVersion' && v === true);
const typedLangs = ['java', 'csharp', 'python', 'go', 'rust', 'php', 'cpp'].filter((k) => typedLangsSeen.has(k)); // ruby has no static types — self/implicit dispatch only; C has no receivers at all (its tier resolves function-pointer tables, counted as dispatch edges)
const dispatchNote = astAvailable
  ? `; wired ${dispatchEdgeCount} dispatch edge(s)${dispatchDropped ? `, dropped ${dispatchDropped} (missing endpoint)` : ''}` +
    (typedLangs.length ? `; typed-dispatch (${typedLangs.join('+')}) ${typedWired} wired${typedDropped ? `, ${typedDropped} dropped (ambiguous/absent)` : ''}` : '')
  : '';
const anyAstLoaded = ast.loadedThisRun;
const astState = anyAstLoaded ? 'loaded' : (!astAvailable || ast.loadFailed) ? 'off' : 'idle';
const banner = `[extract] ${nodes.length} symbols, ${edges.length} edges (${edges.length - importEdgeCount} call + ${importEdgeCount} import) from ${files.length} files${jsonMappedCount ? ` (+${jsonMappedCount} json)` : ''} (${useCtags ? 'ctags' : 'regex'}${opts.engine !== 'regex' && ast.probe.ts ? '+tree-sitter' : ''} engine); dropped ${ambiguousDropped} ambiguous bare-call edges (${shortNameDropped} short-name)${dispatchNote}; scanned ${scanCount}/${files.length} file(s); edged ${edgedCount}/${edgeFiles.length}${opts.cache ? ' (cache on)' : ''}; ast: ${astState}`;
  const diagnosticBanner = fragment.meta.analysis.status === 'incomplete'
    ? `\n[extract] analysis incomplete: ${fragment.meta.analysis.diagnosticCount} known extraction limitation(s); inspect meta.analysis.diagnostics (file/line/column/evidence).` : '';
  return { fragment, banner: banner + diagnosticBanner };
}

// ---- CLI front door: argv parse, --out/stdout write, exit codes (the ONLY process-lifecycle owner) ----
async function main() {
  const { opts: flags, pos } = parseArgs(process.argv.slice(2), {
    usage: USAGE,
    flags: {
      out: { type: 'string', default: null },
      target: { type: 'string', default: null },
      cache: { type: 'string', default: null },       // F0: per-file scan cache (incremental freshness)
      full: { type: 'bool', default: false },         // F9: ignore the edge cache, derive all edges from scratch
      'no-ctags': { type: 'bool', default: false },
      'allow-empty': { type: 'bool', default: false }, // intentionally-sparse targets: skip the empty-map guard
      engine: { type: 'string', default: process.env.CODEWEB_ENGINE || null }, // optional tree-sitter tier (exact cyclomatic); default regex
    },
  });
  const opts = { path: pos[0] ?? null, out: flags.out, ctags: !flags['no-ctags'], target: flags.target, cache: flags.cache, full: flags.full, allowEmpty: flags['allow-empty'], engine: flags.engine };
  let result;
  try { result = await runExtract(opts); }
  catch (e) { if (e instanceof ExtractError) { console.error(e.message); process.exit(e.code); } throw e; }
  const { fragment, banner } = result;
  // finding #19 (T-19.2): `--out` writes COMPACT JSON and an unchanged fragment is never rewritten
  // (out-file exists ∧ sizes equal ∧ sha1 old === sha1 new ⇔ identical bytes) -> skip the write,
  // banner gains `(unchanged)`. Stdout path unchanged. This is CLI I/O — never reached at import.
  if (opts.out) {
    const outPath = resolve(opts.out);
    const json = JSON.stringify(fragment);
    let unchanged = false;
    try {
      const prev = statSync(outPath);
      if (prev.size === Buffer.byteLength(json)) unchanged = sha1(readFileSync(outPath, 'utf8')) === sha1(json);
    } catch { /* absent/unreadable -> write */ }
    if (!unchanged) atomicWrite(outPath, json);
    console.error(banner + (unchanged ? ' (unchanged)' : '') + ` -> ${opts.out}`);
  } else { process.stdout.write(JSON.stringify(fragment)); console.error(banner); }
}

// Execute the CLI ONLY when run directly — the repo's proven guard idiom (post-edit-diff.mjs:79,
// pre-edit-impact.mjs, session-brief.mjs use it verbatim). Both sides are resolved through
// realpath: a LEXICAL compare silently skips main() whenever the caller reaches this script through
// a symlink (macOS `/tmp` -> `/private/tmp` is the everyday case), so the process exits 0 having
// written nothing. Falls back to the lexical form when a path cannot be realpath'd (deleted or
// unreadable), which is the pre-existing behavior.
if (process.argv[1] && sameFile(process.argv[1], fileURLToPath(import.meta.url))) {
  main();
}
