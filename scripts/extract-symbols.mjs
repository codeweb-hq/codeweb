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

import { readFileSync, statSync } from 'node:fs';
import * as nativeFs from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url'; // finding #40 (T-40.3): main-guard idiom (the hooks' verbatim compare)
import { parseArgs, sameFile } from './lib/cli.mjs';
import { SRC_EXTS } from './lib/languages.mjs'; // the extensions discovery looks for (SRC_RE is built from the same list)
import { sha1 } from './lib/hash.mjs'; // one truth — codeweb's own gate flagged the duplicate on this branch
// ENG-26: runExtract is the orchestrator; each stage is its own module (lib/extract-*.mjs), and
// every per-language decision reads the one table in lib/languages.mjs.
import { ExtractError, loadRoleFor, listFiles, createPkgOf, createCrateOf } from './lib/extract-discover.mjs'; // stage 1: discover
import { createCtags, createAstTier, ctagsAvailable } from './lib/extract-engines.mjs'; // optional ctags + tree-sitter accelerators
import { openScanCache } from './lib/extract-cache.mjs'; // scan cache load (signatures, stamp tier)
import { createMaskCache, scanFiles } from './lib/extract-scan.mjs'; // stage 2: per-file symbol discovery
import { indexSymbols, scanReExports, computeSignatures, bindImports } from './lib/extract-bind.mjs'; // stage 3: cross-file binding
import { deriveEdges } from './lib/extract-derive.mjs'; // stage 4: edges
import { assemble } from './lib/extract-assemble.mjs'; // stage 5: fragment, cache write-back, banner
import { safeWritePath, stampOrigin, workspaceIsLocal } from './lib/trust.mjs'; // finding 3 + SEC-06: fragment writes are rename-atomic and never follow a symlink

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
// v27: T3.1 (ENG-31, ENG-03) — the cross-file bare-name fallback needs evidence in the calling file
// (import, star import, package visibility), stays in the caller's language family, never reaches
// another owner's method, skips builtins, and `.d.ts` files make no calls. Cached edges and binds
// (the bind now records `ev`) embed the old verdicts and must not replay.
export const SCANNER_VERSION = 27; // evidence-gated bare-name fallback (T3.1); builds on the per-file uncapped diagnostic index (AC-41) and reported loc caps (ENG-28); builds on Python async def symbols (issue #104), aligned JSX definitions, lexical scopes, callable aliases and export surfaces.
// the bare-name fallback excludes closure-local targets (closureLocalIds), and symbolSig annotates
// eligibility so a nesting flip invalidates cached edges. A previous-version cache is discarded at
// load (one cold rebuild, never a crash) — the read gate (lib/extract-cache.mjs) only accepts an exact
// version match.
// CLI-26: the package version stamped into graph.meta beside the scanner version.
const CODEWEB_VERSION = (() => { try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch { return null; } })();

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
  // Every stage reads the filesystem through these four (the snapshot adapter's, or node:fs).
  const { readFileSync, existsSync, readdirSync, statSync } = input || nativeFs;
  const fs = { readFileSync, existsSync, readdirSync, statSync };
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

  // ---- stage 1: discover ----
  const roleFor = loadRoleFor(root, fs); // Spec E: the target's codeweb.rules.json role overrides
  if (!existsSync(root)) throw new ExtractError(1, `[extract] not found: ${root}`);
  const rel = (f) => relative(root, f).replace(/\\/g, '/');
  const useCtags = opts.ctags && ctagsAvailable();
  const { src: files, json: jsonFiles } = listFiles(root, input, fs);

  // #1 (IMPROVEMENTS.md): an empty scan must not masquerade as a successful map. If the target has
  // no supported source at all, say what was looked for and where, and stop — a green run over
  // nothing is the kind of silent lie the rest of the pipeline is engineered against.
  // `--allow-empty` keeps intentionally-sparse targets (CI skeletons, new repos) workable.
  const SUPPORTED_EXTS = SRC_EXTS.map((e) => `.${e}`);
  if (files.length === 0 && !opts.allowEmpty) {
    // ACTIVATION A6: the two real escapes lead — wrong directory (most common) and non-native
    // language (the agent fallback exists precisely for this). --allow-empty is the niche one.
    throw new ExtractError(1, `[extract] no supported source files under ${root}\n` +
      `[extract]   looked for: ${SUPPORTED_EXTS.join(' ')} (node_modules, dist, vendor and friends are skipped)\n` +
      '[extract]   wrong directory? Point at the code root. Non-native language? In Claude Code, the\n' +
      '[extract]   /codeweb command falls back to agent-based mapping — no extractor needed.\n' +
      '[extract]   (Intentionally sparse target? --allow-empty writes an empty map.)');
  }

  const ast = createAstTier(opts.engine); // tree-sitter tiers: probed now, loaded lazily per file
  // ENG-29: the `+ts` namespace carries the runtime + grammar-set digest, so a grammar or runtime bump
  // starts cold instead of replaying AST products another grammar produced.
  const engineMode = (useCtags ? 'ctags' : 'regex') + (opts.engine !== 'regex' && ast.probe.ts ? `+ts@${ast.probe.astDigest}` : '');
  const cache = openScanCache({ opts, root, rel, files, jsonFiles, scannerVersion: SCANNER_VERSION, engineMode, fs });

  // `run` is the state the stages share. Each stage reads what it needs from it and returns the
  // products it adds, merged in stage order. finding 18: cacheDirty skips the cache write-back
  // when NOTHING changed — a no-change hook/refresh run carried every entry verbatim, then
  // re-stringified and re-wrote the multi-MB cache anyway. It turns true when any file takes the
  // read path, any per-file product is (re)computed rather than replayed, or any signature moves.
  const run = {
    opts, input, fs, root, rel, roleFor, files, jsonFiles, useCtags, ast, ...cache,
    scannerVersion: SCANNER_VERSION, codewebVersion: CODEWEB_VERSION,
    pkgOf: createPkgOf(root, fs),
    crateOf: createCrateOf(root, fs), // T3.1: a Rust package's own crate name is `crate` to its tests/examples
    maskedOnce: createMaskCache(), // finding 8: one mask per file per language
    ctagsSymbols: createCtags(files, () => cache.oldCache == null),
    cacheDirty: !cache.oldCache,
  };
  Object.assign(run, await scanFiles(run));      // stage 2: nodes, ranges, stamps, dispatch products
  Object.assign(run, indexSymbols(run));         // stage 3: bind
  Object.assign(run, scanReExports(run));
  Object.assign(run, computeSignatures(run));
  Object.assign(run, bindImports(run));
  Object.assign(run, deriveEdges(run));          // stage 4: edges
  return assemble(run);                          // stage 5: { fragment, banner }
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
    // SEC-02: the output is built here from source (and a scan cache this machine vouched for), so
    // it is this machine's; identical bytes already on disk are vouched for as they stand.
    if (!unchanged) safeWritePath(outPath, json, { origin: 'adopt' });
    else if (!workspaceIsLocal(outPath)) stampOrigin(dirname(outPath), basename(outPath));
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
