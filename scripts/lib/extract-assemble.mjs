// Extractor stage 5, ASSEMBLE (ENG-26): the fragment (meta + nodes + edges), the empty-map guard,
// the scan-cache write-back, and the one-line banner. Moved verbatim from runExtract.

import { join } from 'node:path';
import { extractionAnalysis, analysisSummary } from './analysis-completeness.mjs';
import { LOC_CAP } from './extract-scan.mjs';
import { langOf, TYPED_DISPATCH_KEYS } from './languages.mjs';
import { ExtractError } from './extract-discover.mjs';
import { writeScanCache } from './extract-cache.mjs';
import { grammarStamp } from './ts-engine.mjs';

export function assemble(run) {
  const { opts, root, files, nodes, edges, sources, dynamicFiles, analysisParts, useCtags, ast, newCache, jsonMappedCount, astGrammarsUsed } = run;
  const { statSync } = run.fs;
  // meta — the single source of truth for the target. `root` (absolute, forward-slashed) + each
  // node's relative `file` path reconstruct any source file, so downstream stages (overlap/confirm
  // body-reading, report header) read the target from here instead of re-hardcoding it.
  const rootFwd = root.replace(/\\/g, '/').replace(/\/+$/, '');
  const targetLabel = opts.target || rootFwd.split('/').slice(-2).join('/') || rootFwd;
  const languages = [...new Set([...files.map(langOf), ...(jsonMappedCount ? ['json'] : [])])].sort(); // 'json' only when the map holds json nodes
  const locCappedCount = nodes.filter((n) => n.locCapped).length;
  const fragment = {
    meta: {
      root: rootFwd, target: targetLabel, engine: useCtags ? 'ctags' : 'regex',
      // additive: only present when the tree-sitter tier owns complexity for this run, so the
      // default (regex) output is byte-identical to before. Pins the grammar version for determinism.
      // Stamped from the PROBE (identical string to the loaded engine's — pinned by test L4) so a
      // warm run that never initializes the engine emits the same meta as a cold one (Spec A).
      ...(opts.engine !== 'regex' && ast.probe.ts && !ast.loadFailed ? { complexityEngine: ast.probe.tsVersion } : {}),
      // ENG-29: every grammar the map relied on, with its source, ABI and digest prefix, plus the
      // runtime. Like complexityEngine it derives from the probe and the file set, never from what
      // loaded this run, so warm and cold runs stamp identically.
      ...(opts.engine !== 'regex' && astGrammarsUsed.size && !ast.loadFailed
        ? { astEngine: { runtime: ast.probe.runtime, grammars: Object.fromEntries([...astGrammarsUsed].sort().map((k) => [k, grammarStamp(k)])) } }
        : {}),
      // CLI-26: which codeweb and scanner built this map, so doctor can name version skew.
      codewebVersion: run.codewebVersion, scannerVersion: run.scannerVersion,
      languages, symbols: nodes.length,
      analysis: extractionAnalysis(analysisParts),
      ...(locCappedCount ? { locCapped: locCappedCount } : {}),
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
  // #1: files existed but nothing was extractable — same honesty rule as the zero-file guard.
  // (A `<module>` pseudo-node only exists where module-level code does something, so config-only
  // trees can land here.) Guarded before any artifact/cache write so a failed run leaves nothing.
  if (nodes.length === 0 && !opts.allowEmpty) {
    throw new ExtractError(1, `[extract] 0 symbols found in ${files.length} supported file(s) under ${root} — the files parsed but defined no functions, classes, or methods.\n` +
      '[extract]   is this the right directory? Pass --allow-empty to proceed with an empty map.' +
      (fragment.meta.analysis.status === 'incomplete' ? `\n[extract] analysis incomplete: ${JSON.stringify(analysisSummary(fragment.meta.analysis))}` : ''));
  }
  if (newCache && !ast.loadFailed && run.cacheDirty) writeScanCache(opts.cache, newCache, run);
  return { fragment, banner: bannerOf(run, fragment) };
}

// Dispatch note + banner report from the PROBE (what tier owns the run) plus the live load state:
// `ast: loaded` (initialized this run) / `ast: idle` (available, nothing needed a parse — the warm
// path Spec A exists for) / `ast: off` (regex opt-out, unavailable, or load failure).
function bannerOf(run, fragment) {
  const { opts, files, nodes, edges, useCtags, ast, typedLangsSeen, importEdgeCount, jsonMappedCount, ambiguousDropped, shortNameDropped, unresolvedDropped,
    dispatchEdgeCount, dispatchDropped, typedWired, typedDropped, scanCount, edgedCount, edgeFiles } = run;
  const astProbe = ast.probe;
  const astAvailable = opts.engine !== 'regex' && Object.entries(astProbe).some(([k, v]) => k !== 'tsVersion' && v === true);
  const typedLangs = TYPED_DISPATCH_KEYS.filter((k) => typedLangsSeen.has(k)); // the table's typedDispatch rows: ruby has no static types — self/implicit dispatch only; C has no receivers at all (its tier resolves function-pointer tables, counted as dispatch edges)
  const dispatchNote = astAvailable
    ? `; wired ${dispatchEdgeCount} dispatch edge(s)${dispatchDropped ? `, dropped ${dispatchDropped} (missing endpoint)` : ''}` +
      (typedLangs.length ? `; typed-dispatch (${typedLangs.join('+')}) ${typedWired} wired${typedDropped ? `, ${typedDropped} dropped (ambiguous/absent)` : ''}` : '')
    : '';
  const astState = ast.loadedThisRun ? 'loaded' : (!astAvailable || ast.loadFailed) ? 'off' : 'idle';
  const banner = `[extract] ${nodes.length} symbols, ${edges.length} edges (${edges.length - importEdgeCount} call + ${importEdgeCount} import) from ${files.length} files${jsonMappedCount ? ` (+${jsonMappedCount} json)` : ''} (${useCtags ? 'ctags' : 'regex'}${opts.engine !== 'regex' && astProbe.ts ? '+tree-sitter' : ''} engine); dropped ${ambiguousDropped} ambiguous bare-call edges (${shortNameDropped} short-name)${unresolvedDropped ? `, ${unresolvedDropped} unresolved (no import or package evidence)` : ''}${dispatchNote}; scanned ${scanCount}/${files.length} file(s); edged ${edgedCount}/${edgeFiles.length}${opts.cache ? ' (cache on)' : ''}; ast: ${astState}`;
  const locCapBanner = fragment.meta.locCapped ? `\n[extract] capped ${fragment.meta.locCapped} symbol span(s) at ${LOC_CAP} lines; node.locCapped keeps each true span.` : '';
  // CLI-28: under run.mjs (CODEWEB_QUIET_ANALYSIS=1) the run reports completeness once, in its result.
  const diagnosticBanner = fragment.meta.analysis.status === 'incomplete' && process.env.CODEWEB_QUIET_ANALYSIS !== '1'
    ? `\n[extract] analysis incomplete: ${fragment.meta.analysis.diagnosticCount} known extraction limitation(s); inspect meta.analysis.diagnostics (file/line/column/evidence).` : '';
  return banner + locCapBanner + diagnosticBanner;
}
