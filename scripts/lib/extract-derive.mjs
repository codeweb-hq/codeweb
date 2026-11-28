// Extractor stage 4, DERIVE (ENG-26): the edges. Per-file call/ref edges (replayed from the cache
// when the landscape signatures allow), then the import + re-export edges, the JSON config tier's
// staleness stamps, and the tree-sitter dispatch and typed-receiver edges. Moved verbatim from
// runExtract. Appends `<module>` nodes to run.nodes and json stamps to run.sources.

import { isTestFile } from './graph-ops.mjs'; // F4/v7: test predicate (shared, one truth)
import { createEdgeDeriver, idFile, resolveTypedIntents } from './edge-derive.mjs'; // finding #40: per-file derivation factory + typed-intent resolution
import { decodeEntryEdges } from './extract-cache.mjs';
import { sha1 } from './hash.mjs';
import { langOfPath } from './languages.mjs';

export function deriveEdges(run) {
  const { opts, input, files, jsonFiles, rel, nodes, nodeIdSet, fileSyms, byName, pkgOf, crateOf, roleFor, resolver, closureLocalIds, kindById,
    newCache, oldCache, rulesSig, symbolSig, bindSig, pkgSig, rexSig, rexStable, deltaDirty, bindReplayed, textOf, maskedOnce,
    aliasByFile, nsAliasByFile, classAliasByFile, externalByFile, namespaceOnlyByFile, evidenceByFile, importEdges, reExportEdges,
    sources, dispatchByFile, typedIntentsByFile } = run;
  const { readFileSync, statSync } = run.fs;

  // ---- derive call edges (F9: incremental, per-file, cacheable) ------------------------------
  const LEGACY_FALLBACK = !input && !!process.env.CODEWEB_LEGACY_FALLBACK; // A/B only outside fixed snapshot profile

  // finding #40 (WS-H T-40.1): per-file edge derivation moved VERBATIM into lib/edge-derive.mjs's
  // createEdgeDeriver factory. Free-vars re-derived against the CURRENT engine (not the spec-time
  // table): injected ctx = byName, pkgOf, roleFor (#10 ref role-gate), resolveFileMember (resolver
  // method), closureLocalIds (WS-D-review magnet fix), legacyFallback (the env read stays here);
  // KEYWORDS/parseSignature/isTestFile/buildInnermostIndex are the lib's own pure-module imports.
  // The edge loop below (cache replay/record) + #17 delta/dirty-label computation stay orchestration.
  const { deriveFileEdges } = createEdgeDeriver({ byName, pkgOf, crateOf, roleFor, resolveFileMember: resolver.resolveFileMember, closureLocalIds, legacyFallback: LEGACY_FALLBACK, kindById });

  const edges = [];
  let ambiguousDropped = 0, shortNameDropped = 0, unresolvedDropped = 0, edgedCount = 0;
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
      result = { edges: decodeEntryEdges(prev), hasModule: !!prev.hasModule, ambiguous: prev.ambiguous || 0, short: prev.short || 0, unresolved: prev.unresolved || 0, cand: prev.cand, analysis: prev.edgeAnalysis || { count: 0, diagnostics: [] } }; // reuse (#19: decode fresh objects)
    } else {
      // finding 10: text + mask only on the derive path — an edge-cache hit never touches the file
      const text = textOf(f, rec);
      const mask = langOfPath(r)?.mask;
      const lines = (mask ? maskedOnce(r, mask, text) : text).split(/\r?\n/); // no calls from docstrings/comments/strings
      result = deriveFileEdges(r, lines, rec.ranges, aliasByFile.get(f), nsAliasByFile.get(f), classAliasByFile.get(f), externalByFile.get(f), namespaceOnlyByFile.get(f), evidenceByFile.get(f));
      edgedCount++;
    }
    if (cacheEntry) { cacheEntry.edges = result.edges; cacheEntry.hasModule = result.hasModule; cacheEntry.ambiguous = result.ambiguous; cacheEntry.short = result.short; cacheEntry.unresolved = result.unresolved; cacheEntry.edgeAnalysis = result.analysis; if (result.cand) cacheEntry.cand = result.cand; }
    if (result.analysis) run.analysisParts.push(result.analysis);
    if (result.hasModule && !nodeIdSet.has(r + ':<module>')) {
      nodes.push({ id: r + ':<module>', label: '<module>', kind: 'module', file: r, line: 1, loc: 1, exports: false, domain: '', summary: '', role: roleFor(r) });
      nodeIdSet.add(r + ':<module>');
    }
    for (const e of result.edges) edges.push(e);
    ambiguousDropped += result.ambiguous;
    shortNameDropped += result.short;
    unresolvedDropped += result.unresolved || 0;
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
  const typed = resolveTypedIntents({ intentsByFile: typedIntentsByFile, nodeIdSet, existingTriKeys: edgeTriKeys });
  for (const e of typed.edges) edges.push(e);

  return {
    edges, edgeFiles, ambiguousDropped, shortNameDropped, unresolvedDropped, edgedCount, importEdgeCount, jsonMappedCount,
    dispatchEdgeCount, dispatchDropped, typedWired: typed.wired, typedDropped: typed.dropped,
  };
}
